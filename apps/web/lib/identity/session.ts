import { cookies } from 'next/headers';
import type { RequestContext } from '@allrice/contracts';

import {
  authenticateSession,
  authenticatePlatformSession,
  DataAccessError,
  isPlatformAdmin,
} from '@allrice/database';

import {
  isUnifiedPortalHost,
  portalAuthEnabled,
  resolvePortal,
  portalAccountKind,
} from '../portal/config';
import {
  portalSessionCookieName,
  verifyPortalSession,
} from '../portal/session';

export const sessionCookieName = 'allrice_session';

export const sessionCookieOptions = {
  httpOnly: true,
  // OAuth uses a top-level GET callback with single-use state bound to this user.
  sameSite: 'lax' as const,
  secure:
    process.env.NODE_ENV === 'production' &&
    process.env.ALLRICE_PORTAL_SECURE_COOKIE !== '0',
  path: '/',
};

type RequestTarget = Pick<RequestContext, 'organizationId' | 'workspaceId'>;

/** Capture only credentials from the original request. The returned function
 * always checks current authority, including after a response starts streaming. */
export async function bindRequestContext(request: Request) {
  const cookieStore = await cookies();
  const token = cookieStore.get(sessionCookieName)?.value;
  const portalToken = cookieStore.get(portalSessionCookieName)?.value;
  return (target?: RequestTarget) =>
    authenticateRequest(request, token, portalToken, target);
}

/** target is an authoritative server-side resource scope, never request input. */
export async function getRequestContext(
  request: Request,
  target?: RequestTarget,
) {
  return (await bindRequestContext(request))(target);
}

async function authenticateRequest(
  request: Request,
  token: string | undefined,
  portalToken: string | undefined,
  target?: RequestTarget,
) {
  if (!token) return null;
  if (
    portalAuthEnabled() &&
    !isUnifiedPortalHost(request.headers.get('host'))
  ) {
    const portal = resolvePortal(request.headers.get('host'));
    if (!portal) return null;
    const portalSession = verifyPortalSession(portalToken, portal);
    if (!portalSession) return null;
    if (
      target &&
      (target.organizationId !== portalSession.organizationId ||
        target.workspaceId !== portalSession.workspaceId)
    )
      return null;
    const context =
      portal.kind === 'platform_admin'
        ? await authenticatePlatformSession(token)
        : await authenticateSession(
            token,
            {
              organizationId: portalSession.organizationId,
              workspaceId: portalSession.workspaceId,
            },
            'employee',
          );
    if (
      context?.actor.type !== 'user' ||
      context.actor.id !== portalSession.subject
    )
      return null;
    const admin = await isPlatformAdmin(context);
    return admin === (portal.kind === 'platform_admin') ? context : null;
  }
  const kind = portalAccountKind(request.headers.get('host'));
  const context =
    kind === 'platform_admin'
      ? await authenticatePlatformSession(token)
      : await authenticateSession(
          token,
          {
            organizationId:
              request.headers.get('x-allrice-organization-id') ??
              target?.organizationId,
            workspaceId:
              request.headers.get('x-allrice-workspace-id') ??
              target?.workspaceId ??
              undefined,
          },
          kind === 'employee' ? 'employee' : undefined,
        );
  if (context && kind) {
    const admin = await isPlatformAdmin(context);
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
}

/**
 * Require an authenticated tenant context while preserving the exact context
 * resolution rules used by getRequestContext.
 */
export async function requireRequestContext(request: Request) {
  const context = await getRequestContext(request);
  if (!context) throw new DataAccessError('authentication_required');
  return context;
}
