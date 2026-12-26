import { cookies } from 'next/headers';
import { browserLoginReceiptCookie } from '../../../../../lib/d-entry/auth-authority-broadcast';

import {
  ensureBootstrapPortalPrincipal,
  getLegacyPortalAccount,
  getPlatformPortalAccount,
  initializeAccountLogin,
  isPlatformAdmin,
  login,
  revokeSession,
} from '@allrice/database';

import {
  sessionCookieName,
  sessionCookieOptions,
} from '../../../../../lib/identity/session';
import {
  apiProblem,
  authenticationRequiredProblem,
} from '../../../../../lib/api-error-response';
import { identityErrorResponse } from '../../../../../lib/identity/responses';
import { sameOriginBrowserWrite } from '../../../../../lib/identity/request-origin';
import {
  portalAuthEnabled,
  isUnifiedPortalHost,
  resolvePortal,
  portalAccountKind,
} from '../../../../../lib/portal/config';
import {
  deploymentPortal,
  productionPortalOrigin,
} from '../../../../../server/portal-hosts.mjs';
import {
  createPortalSession,
  portalSessionCookieName,
  portalSessionCookieOptions,
  verifyPortalCredentials,
} from '../../../../../lib/portal/session';

export const runtime = 'nodejs';

async function replaceBrowserSession() {
  const store = await cookies();
  const previous = store.get(sessionCookieName())?.value;
  // Replacing a browser login must also fence live pages in its other tabs.
  const revokedLoginSessionId = previous
    ? await revokeSession(previous)
    : undefined;
  return { store, revokedLoginSessionId };
}

function setBrowserLogin(
  store: Awaited<ReturnType<typeof cookies>>,
  session: { token: string; id: string; expiresAt: string },
) {
  const options = {
    ...sessionCookieOptions(),
    expires: new Date(session.expiresAt),
  };
  store.set(sessionCookieName(), session.token, options);
  // Same-response receipt for pages that have not hydrated or heard a
  // broadcast yet. The opaque login ID never authenticates a request.
  store.set(browserLoginReceiptCookie, session.id, {
    ...options,
    httpOnly: false,
  });
}

export async function POST(request: Request) {
  try {
    const host = request.headers.get('host');
    if (deploymentPortal() && !productionPortalOrigin(host))
      return apiProblem({
        status: 421,
        code: 'AUTHORIZATION_DENIED',
        message: 'Unknown AllRice portal host',
        retryable: false,
      });
    if (!sameOriginBrowserWrite(request))
      return apiProblem({
        status: 403,
        code: 'AUTHORIZATION_DENIED',
        message: '请求来源无效',
        retryable: false,
      });
    if (
      request.headers
        .get('content-type')
        ?.split(';')[0]
        ?.trim()
        .toLowerCase() !== 'application/json'
    )
      return apiProblem({
        status: 415,
        code: 'VALIDATION_FAILED',
        message: '登录请求必须使用 application/json',
        retryable: false,
      });
    const adminView = new URL(request.url).searchParams.get('view') === 'admin';
    const accountKind = portalAccountKind(host, adminView);
    if (
      portalAuthEnabled() &&
      !isUnifiedPortalHost(request.headers.get('host'))
    ) {
      const portal = resolvePortal(request.headers.get('host'));
      if (!portal)
        return apiProblem({
          status: 421,
          code: 'AUTHORIZATION_DENIED',
          message: 'Unknown AllRice portal host',
          retryable: false,
        });
      const input = (await request.json()) as {
        username?: unknown;
        password?: unknown;
      };
      const readAccount = () =>
        portal.kind === 'platform_admin'
          ? getPlatformPortalAccount(portal.principal)
          : getLegacyPortalAccount(portal.principal);
      let account = await readAccount();
      if (!account?.username) {
        if (!verifyPortalCredentials(portal, input.username, input.password))
          return authenticationRequiredProblem('Authentication failed');
        const principal = await ensureBootstrapPortalPrincipal(
          portal.principal,
        );
        await initializeAccountLogin({
          userId: principal.user.id,
          username: portal.username,
          password: String(input.password),
        });
        account = await readAccount();
      }
      if (!account)
        return authenticationRequiredProblem('Authentication failed');
      const result = await login(input, portal.principal.email, accountKind);
      const databaseSession = result.session;
      const portalSession = createPortalSession({
        portal,
        subject: result.user.id,
        organizationId: account.organization_id,
        workspaceId: account.workspace_id,
      });
      const { store: cookieStore, revokedLoginSessionId } =
        await replaceBrowserSession();
      setBrowserLogin(cookieStore, databaseSession);
      cookieStore.set(portalSessionCookieName, portalSession.value, {
        ...portalSessionCookieOptions,
        expires: portalSession.expiresAt,
      });
      return Response.json({
        user: result.user,
        portal: { key: portal.key, kind: portal.kind },
        sessionId: databaseSession.id,
        homePath: portal.homePath,
        revoked: revokedLoginSessionId,
      });
    }
    const result = await login(await request.json(), undefined, accountKind);
    const admin = accountKind
      ? accountKind === 'platform_admin'
      : await isPlatformAdmin({ actor: { type: 'user', id: result.user.id } });
    const { store, revokedLoginSessionId } = await replaceBrowserSession();
    setBrowserLogin(store, result.session);
    return Response.json({
      user: result.user,
      sessionId: result.session.id,
      homePath: admin ? '/runtime-console' : '/',
      revoked: revokedLoginSessionId,
    });
  } catch (error) {
    return identityErrorResponse(error);
  }
}
