import { DEntryTaskQueueCursorSchema, UuidSchema } from '@allrice/contracts';
import {
  createDEntryTaskQueue,
  DataAccessError,
  IdentityError,
} from '@allrice/database';
import { sameOriginBrowserWrite } from '../../../../../lib/identity/request-origin';
import { getRequestContext } from '../../../../../lib/identity/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'private, no-store' };
const errorResponse = (status: number, code: string) =>
  Response.json({ error: { code } }, { status, headers });

async function handle(request: Request, cancel: boolean) {
  if (cancel && !sameOriginBrowserWrite(request))
    return errorResponse(403, 'forbidden');
  try {
    const context = await getRequestContext(request);
    if (!context || context.actor.type !== 'user')
      return errorResponse(401, 'login_required');
    if (
      request.headers.get('x-allrice-expected-viewer-id') !==
        context.actor.id ||
      request.headers.get('x-allrice-expected-session-id') !==
        context.sessionId ||
      request.headers.get('x-allrice-expected-organization-id') !==
        context.organizationId ||
      request.headers.get('x-allrice-expected-workspace-id') !==
        (context.workspaceId ?? '')
    )
      return errorResponse(409, 'identity_changed');

    const params = new URL(request.url).searchParams;
    if (cancel) {
      const id = UuidSchema.safeParse(params.get('id'));
      if (!id.success) return errorResponse(400, 'invalid_id');
      const outcome = await createDEntryTaskQueue().cancel(context, id.data);
      return Response.json({ outcome }, { headers });
    }
    const after = DEntryTaskQueueCursorSchema.nullable().safeParse(
      params.get('after'),
    );
    if (!after.success) return errorResponse(400, 'invalid_cursor');
    const thread = UuidSchema.nullable().safeParse(params.get('threadId'));
    if (!thread.success) return errorResponse(400, 'invalid_thread');
    const queue = await createDEntryTaskQueue().read(
      context,
      after.data ?? undefined,
      thread.data ?? undefined,
    );
    return Response.json(queue, { headers });
  } catch (error) {
    if (error instanceof IdentityError) return errorResponse(403, 'forbidden');
    if (error instanceof DataAccessError) {
      if (error.code === 'not_found') return errorResponse(404, 'not_found');
      return errorResponse(403, 'forbidden');
    }
    return errorResponse(503, 'queue_unavailable');
  }
}

export const GET = (request: Request) => handle(request, false);
export const DELETE = (request: Request) => handle(request, true);
