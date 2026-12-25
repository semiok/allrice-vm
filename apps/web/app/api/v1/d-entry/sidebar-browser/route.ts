import { z } from 'zod';
import { NextRequest } from 'next/server';
import {
  parseSidebarBrowserTarget,
  sidebarBrowserEnabled,
  sidebarBrowserSelection,
  UuidSchema,
} from '@allrice/contracts';
import {
  DataAccessError,
  IdentityError,
  browserControlEnabled,
  bindDEntryResourceHttpPublication,
  readDEntrySidebarBrowserStatus,
  clearSidebarBrowserLogins,
  listSidebarBrowserLogins,
  lockDEntrySidebarBrowserView,
  readDEntrySidebarBrowser,
  requireDEntryNativeIdentity,
} from '@allrice/database';
import { accountDisabledProblem } from '../../../../../lib/api-problem';
import { bindRequestContext } from '../../../../../lib/identity/session';
import { sameOriginBrowserWrite } from '../../../../../lib/identity/request-origin';
import {
  isUnifiedPortalHost,
  portalAccountKind,
  portalAuthEnabled,
  resolvePortal,
} from '../../../../../lib/portal/config';
import {
  portalSessionCookieName,
  verifyPortalSession,
} from '../../../../../lib/portal/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'cache-control': 'private, no-store' };

async function selected(
  request: Request,
  params = new URL(request.url).searchParams,
) {
  if (!sidebarBrowserEnabled()) throw new DataAccessError('not_found');
  const attaching = params.has('id');
  const target = attaching ? parseSidebarBrowserTarget(params) : undefined;
  const organizationId = UuidSchema.parse(params.get('organizationId'));
  const selection = sidebarBrowserSelection.parse({
    workspaceId: params.get('workspaceId'),
    employeeInstanceId: params.get('employeeInstanceId'),
    threadId: params.get('threadId'),
  });
  const context = await bindRequestContext(
    request,
    true,
  )({
    organizationId,
    workspaceId: selection.workspaceId,
  });
  if (!context) throw new DataAccessError('authentication_required');
  const identity = await requireDEntryNativeIdentity(context, selection);
  return { context, identity, target };
}

function problem(error: unknown) {
  if (error instanceof IdentityError && error.code === 'account_disabled')
    return accountDisabledProblem(error.loginSessionId);
  const status =
    error instanceof DataAccessError || error instanceof IdentityError
      ? error.code === 'authentication_required'
        ? 401
        : 404
      : error instanceof z.ZodError || error instanceof SyntaxError
        ? 400
        : 503;
  return Response.json({ error: 'BROWSER_UNAVAILABLE' }, { status, headers });
}

// The upgrade skips Next's request middleware. Read only the original portal
// cookie here; the Web and Worker authorize the login and browser independently.
export function HEAD(request: Request) {
  try {
    if (!sidebarBrowserEnabled() || !browserControlEnabled())
      throw new DataAccessError('not_found');
    const target = parseSidebarBrowserTarget(new URL(request.url).searchParams);
    const host = request.headers.get('host');
    const kind = portalAccountKind(host);
    const responseHeaders = new Headers(headers);
    if (kind) responseHeaders.set('x-allrice-sidebar-account-kind', kind);
    if (portalAuthEnabled() && !isUnifiedPortalHost(host)) {
      const portal = resolvePortal(host);
      const cookie = new NextRequest(request.url, {
        headers: request.headers,
      }).cookies.get(portalSessionCookieName)?.value;
      const session = portal && verifyPortalSession(cookie, portal);
      if (
        !session ||
        session.organizationId !== target.organizationId ||
        session.workspaceId !== target.workspaceId
      )
        throw new DataAccessError('not_found');
      responseHeaders.set('x-allrice-sidebar-portal-subject', session.subject);
      responseHeaders.set(
        'x-allrice-sidebar-portal-deadline',
        String(session.expiresAt * 1000),
      );
    }
    return new Response(null, { status: 204, headers: responseHeaders });
  } catch (error) {
    return new Response(null, { status: problem(error).status, headers });
  }
}

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const readingLogins = params.get('view') === 'logins';
    if (!readingLogins && !browserControlEnabled())
      throw new DataAccessError('not_found');
    const { context, identity, target } = await selected(request, params);
    if (readingLogins) {
      bindDEntryResourceHttpPublication(context, sidebarPublication(identity));
      return Response.json(
        { logins: await listSidebarBrowserLogins(context) },
        { headers },
      );
    }
    if (!target) {
      const { availability, view } = await readDEntrySidebarBrowserStatus(
        identity,
        context.sessionId,
      );
      if (availability === 'denied') throw new DataAccessError('not_found');
      if (availability === 'unavailable')
        return Response.json(
          { error: 'BROWSER_UNAVAILABLE' },
          { status: 503, headers },
        );
      bindDEntryResourceHttpPublication(context, {
        ...sidebarPublication(identity),
        ...(view && {
          lockResource: (tx) =>
            lockDEntrySidebarBrowserView(
              identity,
              context.sessionId,
              view,
              undefined,
              tx,
            ),
        }),
      });
      return Response.json({ view }, { headers });
    }
    const observed = await readDEntrySidebarBrowser(
      identity,
      context.sessionId,
      target,
    );
    if (!observed) throw new DataAccessError('not_found');
    bindDEntryResourceHttpPublication(context, {
      ...sidebarPublication(identity),
      lockResource: (tx) =>
        lockDEntrySidebarBrowserView(
          identity,
          context.sessionId,
          observed.view,
          target,
          tx,
        ),
    });
    return Response.json({ view: observed.view }, { headers });
  } catch (error) {
    return problem(error);
  }
}

function sidebarPublication(
  identity: Awaited<ReturnType<typeof selected>>['identity'],
) {
  return {
    workspaceId: identity.workspaceId,
    requireExecution: true as const,
    sources: [
      {
        employeeInstanceId: identity.employeeInstanceId,
        employeeRevision: identity.employeeRevision,
        employeeVersionId: identity.employeeVersionId,
        ...(identity.threadId && { threadId: identity.threadId }),
      },
    ],
  };
}

const loginBodyBytes = 1024;
async function readLoginBody(request: Request) {
  if (
    request.headers
      .get('content-type')
      ?.split(';', 1)[0]
      ?.trim()
      .toLowerCase() !== 'application/json' ||
    !request.body ||
    Number(request.headers.get('content-length')) > loginBodyBytes
  ) {
    await request.body?.cancel().catch(() => {});
    throw new SyntaxError();
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > loginBodyBytes) {
        await reader.cancel().catch(() => {});
        throw new SyntaxError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  let payload: string;
  try {
    payload = new TextDecoder('utf-8', { fatal: true }).decode(
      Buffer.concat(chunks, bytes),
    );
  } catch {
    throw new SyntaxError();
  }
  return z
    .strictObject({ origin: z.string().max(512).nullable() })
    .parse(JSON.parse(payload));
}

export async function POST(request: Request) {
  try {
    if (!sameOriginBrowserWrite(request))
      throw new DataAccessError('authorization_denied');
    const { context, identity } = await selected(request);
    const { origin } = await readLoginBody(request);
    const logins = await clearSidebarBrowserLogins(context, origin);
    bindDEntryResourceHttpPublication(
      context,
      sidebarPublication(identity),
      true,
    );
    return Response.json({ logins }, { headers });
  } catch (error) {
    return problem(error);
  }
}
