import { cookies } from 'next/headers';
import { z } from 'zod';
import {
  parseSidebarBrowserTarget,
  sidebarBrowserEnabled,
  sidebarBrowserSelection,
  UuidSchema,
} from '@allrice/contracts';
import {
  DataAccessError,
  manageSidebarBrowserLogins,
  readDEntrySidebarBrowser,
  requireDEntryNativeIdentity,
} from '@allrice/database';
import { bindRequestContext } from '../../../../../lib/identity/session';
import { sameOriginBrowserWrite } from '../../../../../lib/identity/request-origin';
import { resolvePortal } from '../../../../../lib/portal/config';
import {
  portalSessionCookieName,
  verifyPortalSession,
} from '../../../../../lib/portal/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'cache-control': 'private, no-store' };

async function selected(request: Request) {
  if (!sidebarBrowserEnabled()) throw new DataAccessError('not_found');
  const params = new URL(request.url).searchParams;
  const attaching = params.has('id');
  const target = attaching ? parseSidebarBrowserTarget(params) : undefined;
  const organizationId = UuidSchema.parse(params.get('organizationId'));
  const selection = sidebarBrowserSelection.parse({
    workspaceId: params.get('workspaceId'),
    employeeInstanceId: params.get('employeeInstanceId'),
    threadId: params.get('threadId'),
  });
  const context = await bindRequestContext(request)({
    organizationId,
    workspaceId: selection.workspaceId,
  });
  if (!context) throw new DataAccessError('authentication_required');
  const identity = await requireDEntryNativeIdentity(context, selection);
  return { context, identity, target, params };
}

function problem(error: unknown) {
  const status =
    error instanceof DataAccessError
      ? error.code === 'authentication_required'
        ? 401
        : 404
      : error instanceof z.ZodError || error instanceof SyntaxError
        ? 400
        : 503;
  return Response.json({ error: 'BROWSER_UNAVAILABLE' }, { status, headers });
}

export async function GET(request: Request) {
  try {
    const { context, identity, target, params } = await selected(request);
    if (params.get('view') === 'logins') {
      return Response.json(
        { logins: await manageSidebarBrowserLogins(context, { type: 'list' }) },
        { headers },
      );
    }
    const observed = await readDEntrySidebarBrowser(
      identity,
      context.sessionId,
      target,
    );
    if (target && !observed) throw new DataAccessError('not_found');
    const portal = resolvePortal(request.headers.get('host'));
    const session =
      target && portal
        ? verifyPortalSession(
            (await cookies()).get(portalSessionCookieName)?.value,
            portal,
          )
        : null;
    return Response.json(
      { view: observed?.view ?? null },
      {
        headers: {
          ...headers,
          ...(session && {
            'x-allrice-sidebar-portal-deadline': String(
              session.expiresAt * 1000,
            ),
          }),
        },
      },
    );
  } catch (error) {
    return problem(error);
  }
}

export async function POST(request: Request) {
  try {
    if (!sameOriginBrowserWrite(request))
      throw new DataAccessError('authorization_denied');
    const { context } = await selected(request);
    const size = Number(request.headers.get('content-length'));
    if (
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > 1024 ||
      !request.headers.get('content-type')?.startsWith('application/json')
    )
      return problem(new SyntaxError());
    const raw = await request.text();
    if (raw.length > 1024) return problem(new SyntaxError());
    const body = z
      .strictObject({ origin: z.string().max(512).nullable() })
      .parse(JSON.parse(raw));
    return Response.json(
      {
        logins: await manageSidebarBrowserLogins(context, {
          type: 'clear',
          origin: body.origin,
        }),
      },
      { headers },
    );
  } catch (error) {
    return problem(error);
  }
}
