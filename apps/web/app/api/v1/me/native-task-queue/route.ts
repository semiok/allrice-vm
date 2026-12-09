import {
  D_ENTRY_TASK_EDIT_MAX_BYTES,
  DEntryTaskEditRequestSchema,
  DEntryTaskQueueCursorSchema,
  UuidSchema,
} from '@allrice/contracts';
import {
  createDEntryTaskQueue,
  DataAccessError,
  IdentityError,
} from '@allrice/database';
import { sameOriginBrowserWrite } from '../../../../../lib/identity/request-origin';
import {
  bindRequestContext,
  getRequestContext,
} from '../../../../../lib/identity/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'private, no-store' };
const editBodyLimit = D_ENTRY_TASK_EDIT_MAX_BYTES * 6 + 64;
const errorResponse = (
  status: number,
  code: string,
  details?: Record<string, unknown>,
) => Response.json({ error: { code, ...details } }, { status, headers });

async function readEditBody(request: Request): Promise<unknown> {
  const contentLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > editBodyLimit) {
    await request.body?.cancel().catch(() => {});
    return null;
  }
  const body = request.body;
  if (!body) return null;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done)
        return JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(
            Buffer.concat(chunks, bytes),
          ),
        ) as unknown;
      bytes += chunk.value.byteLength;
      if (bytes > editBodyLimit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(chunk.value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function handle(
  request: Request,
  action: 'read' | 'cancel' | 'edit' | 'skip',
) {
  if (action !== 'read' && !sameOriginBrowserWrite(request))
    return errorResponse(403, 'forbidden');
  try {
    const context =
      action === 'skip'
        ? await bindRequestContext(request)()
        : await getRequestContext(request);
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
    if (action !== 'read') {
      const id = UuidSchema.safeParse(params.get('id'));
      if (!id.success) return errorResponse(400, 'invalid_id');
      if (action === 'skip') {
        const thread = UuidSchema.safeParse(params.get('threadId'));
        if (!thread.success) return errorResponse(400, 'invalid_thread');
        const outcome = await createDEntryTaskQueue().skipUncertain(
          context,
          id.data,
          thread.data,
        );
        return Response.json(
          { outcome },
          { headers, status: outcome === 'requested' ? 202 : 200 },
        );
      }
      if (action === 'edit') {
        const body = await readEditBody(request);
        const parsed = DEntryTaskEditRequestSchema.safeParse(body);
        if (!parsed.success)
          return errorResponse(400, 'invalid_text', {
            field: 'text',
            maxBytes: D_ENTRY_TASK_EDIT_MAX_BYTES,
          });
        const outcome = await createDEntryTaskQueue().editQueued(
          context,
          id.data,
          parsed.data.text,
        );
        return Response.json({ outcome }, { headers });
      }
      const outcome = await createDEntryTaskQueue().cancel(context, id.data);
      return Response.json({ outcome }, { headers });
    }
    const after = DEntryTaskQueueCursorSchema.nullable().safeParse(
      params.get('after'),
    );
    if (!after.success) return errorResponse(400, 'invalid_cursor');
    const thread = UuidSchema.nullable().safeParse(params.get('threadId'));
    if (!thread.success) return errorResponse(400, 'invalid_thread');
    const skip = UuidSchema.nullable().safeParse(params.get('skipTaskId'));
    if (!skip.success || (skip.data && (!thread.data || after.data)))
      return errorResponse(400, 'invalid_skip_task');
    const queue = createDEntryTaskQueue();
    const readArgs = [
      context,
      after.data ?? undefined,
      thread.data ?? undefined,
    ] as const;
    const view = await (skip.data
      ? queue.read(...readArgs, skip.data)
      : queue.read(...readArgs));
    return Response.json(view, { headers });
  } catch (error) {
    if (error instanceof IdentityError) return errorResponse(403, 'forbidden');
    if (error instanceof DataAccessError) {
      if (error.code === 'not_found') return errorResponse(404, 'not_found');
      return errorResponse(403, 'forbidden');
    }
    return errorResponse(503, 'queue_unavailable');
  }
}

export const GET = (request: Request) => handle(request, 'read');
export const DELETE = (request: Request) => handle(request, 'cancel');
export const PATCH = (request: Request) => handle(request, 'edit');
export const POST = (request: Request) => handle(request, 'skip');
