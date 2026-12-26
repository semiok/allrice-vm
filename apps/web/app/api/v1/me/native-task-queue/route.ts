import {
  D_ENTRY_TASK_EDIT_MAX_BYTES,
  DEntryPromptRequestIdSchema,
  DEntryTaskEditRequestSchema,
  DEntryTaskQueueCursorSchema,
  type RequestContext,
  UuidSchema,
} from '@allrice/contracts';
import {
  bindDEntryResourceHttpPublication,
  createDEntryTaskQueue,
  DataAccessError,
  IdentityError,
} from '@allrice/database';
import { sameOriginBrowserWrite } from '../../../../../lib/identity/request-origin';
import {
  extractPgConcurrencyError,
  retryPgConcurrency,
} from '../../../../../lib/execution/responses';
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

function protectPromptReceipt(
  context: RequestContext,
  workspaceId: string,
  employeeInstanceId: string,
  threadId: string,
  committedWrite?: true,
) {
  if (
    !bindDEntryResourceHttpPublication(
      context,
      {
        workspaceId,
        sources: [{ employeeInstanceId, threadId }],
      },
      committedWrite,
    )
  )
    throw new DataAccessError('authorization_denied');
}

async function handle(
  request: Request,
  action: 'read' | 'cancel' | 'edit' | 'skip' | 'retire-unrecorded',
) {
  if (action !== 'read' && !sameOriginBrowserWrite(request))
    return errorResponse(403, 'forbidden');
  try {
    const context =
      action === 'skip' || action === 'retire-unrecorded'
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

    const retryOptions = {
      delaysMs: [40, 100] as const,
      signal: request.signal,
    };
    const params = new URL(request.url).searchParams;
    const includeTextDigest = params.get('includeTextDigest') === '1';
    const proofEmployee = includeTextDigest
      ? UuidSchema.safeParse(params.get('employeeInstanceId')).data
      : undefined;
    if (includeTextDigest && (!proofEmployee || !context.workspaceId))
      return errorResponse(400, 'invalid_prompt_receipt');
    const receiptOptions = includeTextDigest ? { includeTextDigest: true } : {};
    if (action === 'retire-unrecorded') {
      const thread = UuidSchema.safeParse(params.get('threadId'));
      const prompt = DEntryPromptRequestIdSchema.safeParse(
        params.get('requestId'),
      );
      if (!thread.success || !prompt.success)
        return errorResponse(400, 'invalid_prompt_receipt');
      if (proofEmployee && context.workspaceId)
        protectPromptReceipt(
          context,
          context.workspaceId,
          proofEmployee,
          thread.data,
          true,
        );
      const queue = createDEntryTaskQueue();
      await retryPgConcurrency(
        () => queue.retireUnrecordedPrompt(context, thread.data, prompt.data),
        retryOptions,
      );
      const receipt = await retryPgConcurrency(
        () =>
          queue.readPromptReceipt(
            context,
            thread.data,
            prompt.data,
            receiptOptions,
          ),
        retryOptions,
      );
      return Response.json({ receipt }, { headers });
    }
    if (action !== 'read') {
      const id = UuidSchema.safeParse(params.get('id'));
      if (!id.success) return errorResponse(400, 'invalid_id');
      if (action === 'skip') {
        const thread = UuidSchema.safeParse(params.get('threadId'));
        if (!thread.success) return errorResponse(400, 'invalid_thread');
        const outcome = await retryPgConcurrency(
          () =>
            createDEntryTaskQueue().skipUncertain(
              context,
              id.data,
              thread.data,
            ),
          retryOptions,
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
        const outcome = await retryPgConcurrency(
          () =>
            createDEntryTaskQueue().editQueued(
              context,
              id.data,
              parsed.data.text,
            ),
          retryOptions,
        );
        return Response.json({ outcome }, { headers });
      }
      const lead = UuidSchema.nullable().safeParse(params.get('teamThreadId'));
      if (!lead.success) return errorResponse(400, 'invalid_thread');
      const outcome = await retryPgConcurrency(
        () =>
          lead.data
            ? createDEntryTaskQueue().cancel(context, id.data, lead.data)
            : createDEntryTaskQueue().cancel(context, id.data),
        retryOptions,
      );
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
    const prompt = DEntryPromptRequestIdSchema.nullable().safeParse(
      params.get('requestId'),
    );
    if (
      !prompt.success ||
      (prompt.data && (!thread.data || after.data || skip.data))
    )
      return errorResponse(400, 'invalid_prompt_receipt');
    const requestId = prompt.data;
    const threadId = thread.data;
    if (requestId && threadId) {
      if (proofEmployee && context.workspaceId)
        protectPromptReceipt(
          context,
          context.workspaceId,
          proofEmployee,
          threadId,
        );
      const receipt = await retryPgConcurrency(
        () =>
          queue.readPromptReceipt(context, threadId, requestId, receiptOptions),
        retryOptions,
      );
      return Response.json({ receipt }, { headers });
    }
    const readArgs = [
      context,
      after.data ?? undefined,
      thread.data ?? undefined,
    ] as const;
    const view = await retryPgConcurrency(
      () =>
        skip.data
          ? queue.read(...readArgs, skip.data)
          : queue.read(...readArgs),
      retryOptions,
    );
    return Response.json(view, { headers });
  } catch (error) {
    if (error instanceof IdentityError) return errorResponse(403, 'forbidden');
    if (error instanceof DataAccessError) {
      if (error.code === 'not_found') return errorResponse(404, 'not_found');
      return errorResponse(403, 'forbidden');
    }
    const pg = extractPgConcurrencyError(error);
    if (pg) {
      console.warn('Native task queue hit PostgreSQL concurrency error', {
        action,
        sqlState: pg.code,
        ...(pg.constraintName ? { constraintName: pg.constraintName } : {}),
        ...(pg.tableName ? { tableName: pg.tableName } : {}),
      });
      // Keep HTTP 503 (never 409) because useNativeTaskQueue treats 409 as
      // identity_changed / permanent permission withdrawal.
      return Response.json(
        {
          error: {
            code: pg.code === '23505' ? 'queue_conflict' : 'queue_busy',
            message:
              pg.code === '23505'
                ? '任务状态刚刚发生变化，请刷新后重试。'
                : '任务队列正在并发更新，请稍后重试。',
            retryable: true,
          },
        },
        { status: 503, headers: { ...headers, 'Retry-After': '1' } },
      );
    }
    return errorResponse(503, 'queue_unavailable', {
      message: '任务队列暂时不可用，请稍后重试。',
      retryable: true,
    });
  }
}

export const GET = (request: Request) => handle(request, 'read');
export const DELETE = (request: Request) => handle(request, 'cancel');
export const PATCH = (request: Request) => handle(request, 'edit');
export const POST = (request: Request) =>
  handle(
    request,
    new URL(request.url).searchParams.get('action') === 'retire-unrecorded'
      ? 'retire-unrecorded'
      : 'skip',
  );
