import { cookies } from 'next/headers';
import { NextRequest } from 'next/server';
import type { RequestContext } from '@allrice/contracts';

import {
  readAuthenticatedSession,
  readAccountDisabledLogin,
  authenticatePlatformSession,
  DataAccessError,
  type getDatabase,
  IdentityError,
  isPlatformAdmin,
  withQueuedDatabaseRead,
} from '@allrice/database';

import {
  isUnifiedPortalHost,
  isPlatformAdminPortalPath,
  isSinglePortalHost,
  portalAuthEnabled,
  resolvePortal,
  portalAccountKind,
} from '../portal/config';
import {
  portalSessionCookieName,
  verifyPortalSession,
} from '../portal/session';

import {
  browserSessionCookieName,
  deploymentPortal,
  productionPortalOrigin,
} from '../../server/portal-hosts.mjs';

export { browserSessionCookieName as sessionCookieName };

export const sessionCookieOptions = () => ({
  httpOnly: true,
  // OAuth uses a top-level GET callback with single-use state bound to this user.
  sameSite: 'lax' as const,
  secure:
    !!deploymentPortal() ||
    (process.env.NODE_ENV === 'production' &&
      process.env.ALLRICE_PORTAL_SECURE_COOKIE !== '0'),
  path: '/',
});

type RequestTarget = Pick<RequestContext, 'organizationId' | 'workspaceId'>;
const sharedPortalPaths = new Set([
  '/api/v1/auth/session',
  '/api/v1/auth/password',
  '/api/v1/auth/logout',
  '/api/v1/references',
  '/api/v1/bridge/client/macos-arm64',
  '/api/v1/model-pool',
  '/api/v1/saas/capabilities',
]);

/** Capture only credentials from the original request. The returned function
 * always checks current authority, including after a response starts streaming. */
export function bindRequestContext(
  request: Request,
  reportAccountDisabled = false,
) {
  const headers = new Headers(request.headers);
  const pathname = new URL(request.url).pathname;
  const cookieStore = new NextRequest(request.url, { headers }).cookies;
  const token = cookieStore.get(browserSessionCookieName())?.value;
  const portalToken = cookieStore.get(portalSessionCookieName)?.value;
  return (target?: RequestTarget) =>
    authenticateRequest(
      headers,
      pathname,
      token,
      portalToken,
      target,
      undefined,
      reportAccountDisabled,
    );
}

/** target is an authoritative server-side resource scope, never request input. */
export async function getRequestContext(
  request: Request,
  target?: RequestTarget,
  signal?: AbortSignal,
  reportAccountDisabled = false,
  db?: ReturnType<typeof getDatabase>,
) {
  const cookieStore = await cookies();
  const scopedSettings =
    request.headers.get('x-allrice-settings-scope') === '1';
  try {
    const context = await authenticateRequest(
      request.headers,
      new URL(request.url).pathname,
      cookieStore.get(browserSessionCookieName())?.value,
      cookieStore.get(portalSessionCookieName)?.value,
      target,
      signal,
      reportAccountDisabled,
      db,
    );
    if (!scopedSettings || !context) return context;
    const workspace = request.headers.get('x-allrice-workspace-id');
    // These preconditions apply to the cookie identity selected by this request.
    if (
      context.actor.type !== 'user' ||
      context.sessionId !==
        request.headers.get('x-allrice-expected-session-id') ||
      context.actor.id !==
        request.headers.get('x-allrice-expected-viewer-id') ||
      (workspace !== null && workspace !== context.workspaceId)
    )
      return null;
    return context;
  } catch (error) {
    if (
      scopedSettings &&
      !(signal?.aborted && error === signal.reason) &&
      error instanceof IdentityError &&
      error.code !== 'account_disabled'
    )
      return null;
    throw error;
  }
}

async function authenticateRequest(
  headers: Headers,
  pathname: string,
  token: string | undefined,
  portalToken: string | undefined,
  target?: RequestTarget,
  signal?: AbortSignal,
  reportAccountDisabled = false,
  db?: ReturnType<typeof getDatabase>,
) {
  signal?.throwIfAborted();
  if (!token) return null;
  const read = <T>(authenticate: () => Promise<T>) =>
    signal ? withQueuedDatabaseRead(signal, authenticate) : authenticate();
  const checkAccountDisabled = async (personId?: string) => {
    if (!reportAccountDisabled) return null;
    const login = await readAccountDisabledLogin({ token, personId }, db);
    if (!login) return null;
    const expected = headers
      .get('x-allrice-expected-session-id')
      ?.toLowerCase();
    if (expected && expected !== login) return null;
    throw new IdentityError('account_disabled', login);
  };
  const host = headers.get('host');
  if (deploymentPortal() && !productionPortalOrigin(host)) return null;
  if (portalAuthEnabled() && !isUnifiedPortalHost(host)) {
    const portal = resolvePortal(host);
    if (!portal) return null;
    const portalSession = verifyPortalSession(portalToken, portal);
    if (!portalSession) return null;
    if (
      target &&
      (target.organizationId !== portalSession.organizationId ||
        target.workspaceId !== portalSession.workspaceId)
    )
      return null;
    return read(async () => {
      const context =
        portal.kind === 'platform_admin'
          ? await authenticatePlatformSession(token, undefined, db)
          : await readAuthenticatedSession(
              token,
              {
                organizationId: portalSession.organizationId,
                workspaceId: portalSession.workspaceId,
              },
              'employee',
              db,
            );
      if (!context) return checkAccountDisabled(portalSession.subject);
      if (
        context.actor.type !== 'user' ||
        context.actor.id !== portalSession.subject
      )
        return null;
      const admin = await isPlatformAdmin(context, db);
      return admin === (portal.kind === 'platform_admin') ? context : null;
    });
  }
  const single = isSinglePortalHost(host);
  const kind = portalAccountKind(
    host,
    single && isPlatformAdminPortalPath(pathname),
  );
  return read(async () => {
    if (
      single &&
      !target &&
      (sharedPortalPaths.has(pathname) ||
        pathname.startsWith('/api/v1/references/'))
    ) {
      const platform = await authenticatePlatformSession(token, undefined, db);
      if (platform) return platform;
    }
    const context =
      kind === 'platform_admin'
        ? await authenticatePlatformSession(token, undefined, db)
        : await readAuthenticatedSession(
            token,
            {
              organizationId:
                headers.get('x-allrice-organization-id') ??
                target?.organizationId,
              workspaceId:
                headers.get('x-allrice-workspace-id') ??
                target?.workspaceId ??
                undefined,
            },
            kind === 'employee' ? 'employee' : undefined,
            db,
          );
    if (!context) return checkAccountDisabled();
    if (kind) {
      const admin = await isPlatformAdmin(context, db);
      if (admin !== (kind === 'platform_admin')) return null;
    }
    if (
      context &&
      target &&
      (context.organizationId !== target.organizationId ||
        context.workspaceId !== target.workspaceId)
    )
      return null;
    return context;
  });
}

/**
 * Require an authenticated tenant context while preserving the exact context
 * resolution rules used by getRequestContext.
 */
export async function requireRequestContext(
  request: Request,
  reportAccountDisabled = false,
) {
  const context = await getRequestContext(
    request,
    undefined,
    undefined,
    reportAccountDisabled,
  );
  if (!context) throw new DataAccessError('authentication_required');
  return context;
}
