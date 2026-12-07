import { DataAccessError } from '@allrice/database';
import type { RequestContext } from '@allrice/contracts';
import { NextRequest } from 'next/server';
import {
  isUnifiedPortalHost,
  portalAccountKind,
  portalAuthEnabled,
  resolvePortal,
} from '../portal/config';
import {
  portalSessionCookieName,
  verifyPortalSession,
} from '../portal/session';

/** Only the signed tenant login contributes a deadline to a navigation. The
 * browser cannot supply this field in either public request body. */
export function brandMediaPortalDeadline(
  request: Request,
  context: RequestContext,
  workspaceId: string | null | undefined,
) {
  const host = request.headers.get('host');
  if (!portalAuthEnabled() || isUnifiedPortalHost(host)) return undefined;
  const portal = resolvePortal(host);
  const token = new NextRequest(request.url, {
    headers: request.headers,
  }).cookies.get(portalSessionCookieName)?.value;
  const signed = portal && verifyPortalSession(token, portal);
  if (!signed) throw new DataAccessError('authentication_required');
  if (
    signed.subject !== context.actor.id ||
    signed.organizationId !== context.organizationId ||
    signed.workspaceId !== workspaceId
  )
    throw new DataAccessError('authorization_denied');
  return signed.expiresAt * 1000;
}

export function browserAccountPublication(
  request: Request,
  context: RequestContext,
  workspaceId = context.workspaceId,
) {
  return {
    portalExpiresAt: brandMediaPortalDeadline(request, context, workspaceId),
    accountKind: portalAccountKind(request.headers.get('host')),
  };
}
