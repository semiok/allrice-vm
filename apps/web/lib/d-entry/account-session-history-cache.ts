import { z } from 'zod';

const sessionLimit = 20;
const byteLimit = 4 * 1024 * 1024;
const responseLimit = 256 * 1024;
const denialLimit = 16 * 1024;

export type AccountSessionHistoryScope = Readonly<{
  loginIdentity: string;
  organizationId: string;
  personId: string;
  workspaceId: string;
  employeeInstanceId: string;
  employeeVersion: string;
  sessionVersion: string;
  threadId: string;
  nativeSessionId: string;
  hostGeneration: string;
  authorizationGeneration: number;
}>;

const seq = z.int().nonnegative();
export const accountHistoryPageRequest = z.strictObject({
  address: z.strictObject({
    kind: z.literal('session'),
    sessionId: z.string().min(1),
  }),
  throughSeq: seq,
  beforeSeq: seq,
  maxMessages: seq.optional(),
  turnWindow: z.strictObject({ minMessages: seq, minTurns: seq }).optional(),
});

const textBlock = z.strictObject({ type: z.literal('text'), text: z.string() });
const userMessage = z.strictObject({
  id: z.string(),
  role: z.literal('user'),
  content: z.array(textBlock),
  source: z.strictObject({
    kind: z.literal('user'),
    rpcId: z.string().optional(),
    clientTimeZone: z.string().optional(),
  }),
});
const assistantMessage = z.strictObject({
  id: z.string(),
  role: z.literal('assistant'),
  content: z.array(textBlock),
  source: z.strictObject({
    kind: z.literal('model'),
    provider: z.string(),
    model: z.string(),
  }),
});
const turn = z.strictObject({ turn: seq });
const step = turn.extend({ step: seq });
const textChunks = z.strictObject({
  type: z.literal('text-chunks'),
  time0: z.number(),
  index: seq,
  dt: z.array(z.number()),
  texts: z.array(z.string()),
});
const event = z.strictObject({ seq, time: z.number() });
const pageEvent = z.discriminatedUnion('type', [
  event.extend({ type: z.literal('turn/start'), data: turn }),
  event.extend({
    type: z.literal('turn/end'),
    data: turn.extend({
      reason: z.strictObject({ kind: z.literal('completed') }),
    }),
  }),
  event.extend({ type: z.literal('step/start'), data: step }),
  event.extend({ type: z.literal('step/end'), data: step }),
  event.extend({
    type: z.literal('agent/inbox/spliced'),
    data: z.strictObject({
      target: z.enum(['next-turn', 'next-step']),
      start: seq,
      removedCount: seq,
      inserted: z.tuple([]),
    }),
  }),
  event.extend({
    type: z.literal('user/message'),
    surfaceOp: z.literal('append'),
    data: userMessage,
  }),
  event.extend({
    type: z.literal('assistant/message'),
    surfaceOp: z.literal('append'),
    data: step.extend({
      message: assistantMessage,
      stream: z.array(textChunks),
      usage: z
        .strictObject({
          inputTokens: z.number(),
          outputTokens: z.number(),
          totalTokens: z.number().optional(),
          cacheReadTokens: z.number().optional(),
          cacheWriteTokens: z.number().optional(),
          reasoningTokens: z.number().optional(),
        })
        .optional(),
    }),
  }),
]);
const readOnlyPage = z.strictObject({
  cursor: seq,
  records: z.array(
    z.strictObject({ type: z.literal('event'), event: pageEvent }),
  ),
  hasMore: z.boolean(),
});
const pageReply = z.strictObject({
  type: z.literal('server-response'),
  rpcId: z.string(),
  result: z.strictObject({ ok: z.literal(true), value: readOnlyPage }),
});
const deniedReply = z.object({
  type: z.literal('server-response'),
  rpcId: z.string(),
  result: z.object({
    ok: z.literal(false),
    error: z.object({
      code: z.enum([
        'gateway/forbidden',
        'session/not-found',
        'remote-access/denied',
      ]),
    }),
  }),
});

/** Native pages with tool data, control objects, replay state or attachments
 * stay on the authorized RPC path. Bound the copy even for a large response. */
export async function inspectAccountHistoryReply(
  response: Response,
  rpcId: string,
  signal: AbortSignal,
  request?: z.infer<typeof accountHistoryPageRequest>,
) {
  if (response.status === 403 || response.status === 404)
    return { kind: 'denied' } as const;
  if (
    response.status !== 200 ||
    !response.headers.get('content-type')?.startsWith('application/json') ||
    !response.body ||
    signal.aborted
  )
    return;
  const reader = response.clone().body!.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const bytes = new Uint8Array(request ? responseLimit : denialLimit);
    let used = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (signal.aborted) return;
      if (done) break;
      if (used + value.length > bytes.length) {
        cancel();
        return;
      }
      bytes.set(value, used);
      used += value.length;
    }
    const decoded: unknown = JSON.parse(
      new TextDecoder().decode(bytes.subarray(0, used)),
    );
    const denied = deniedReply.safeParse(decoded);
    if (denied.success && denied.data.rpcId === rpcId)
      return { kind: 'denied' } as const;
    if (!request) return;
    const parsed = pageReply.safeParse(decoded);
    if (!parsed.success || parsed.data.rpcId !== rpcId) return;
    const { value } = parsed.data.result;
    const end = Math.min(value.cursor + 1, request.beforeSeq);
    const start = end - value.records.length;
    if (
      value.cursor !== request.throughSeq ||
      start < 0 ||
      (end > 0 && !value.records.length) ||
      value.hasMore !== start > 0 ||
      value.records.some(({ event }, index) => event.seq !== start + index)
    )
      return;
    return {
      kind: 'page',
      result: JSON.stringify(parsed.data.result),
    } as const;
  } catch {
    return;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export function createAccountSessionHistoryCache() {
  type Session = {
    scope: AccountSessionHistoryScope;
    pages: Map<string, { result: string; bytes: number }>;
    bytes: number;
  };
  const sessions = new Map<string, Session>();
  let bytes = 0;
  const key = (scope: AccountSessionHistoryScope) =>
    JSON.stringify([
      scope.loginIdentity,
      scope.organizationId,
      scope.personId,
      scope.workspaceId,
      scope.employeeInstanceId,
      scope.employeeVersion,
      scope.sessionVersion,
      scope.threadId,
      scope.nativeSessionId,
      scope.hostGeneration,
      scope.authorizationGeneration,
    ]);

  function drop(id: string, session: Session) {
    if (sessions.delete(id)) bytes -= session.bytes;
  }

  return {
    get(scope: AccountSessionHistoryScope, page: string) {
      const id = key(scope);
      const session = sessions.get(id);
      const entry = session?.pages.get(page);
      if (!session || !entry) return;
      sessions.delete(id);
      sessions.set(id, session);
      return entry.result;
    },
    put(scope: AccountSessionHistoryScope, page: string, result: string) {
      const id = key(scope);
      let session = sessions.get(id);
      // UTF-16 storage and both lookup keys count toward the memory budget.
      const size = 2 * (page.length + result.length);
      if (size + 2 * id.length > byteLimit) return;
      if (!session) {
        session = { scope, pages: new Map(), bytes: 2 * id.length };
        bytes += session.bytes;
      }
      const replaced = session.pages.get(page)?.bytes ?? 0;
      session.pages.set(page, { result, bytes: size });
      session.bytes += size - replaced;
      bytes += size - replaced;
      sessions.delete(id);
      sessions.set(id, session);
      while (bytes > byteLimit || sessions.size > sessionLimit) {
        const [oldest, entry] = sessions.entries().next().value!;
        drop(oldest, entry);
      }
    },
    removeWhere(match: (scope: AccountSessionHistoryScope) => boolean) {
      for (const [id, session] of sessions)
        if (match(session.scope)) drop(id, session);
    },
    clear() {
      sessions.clear();
      bytes = 0;
    },
  };
}
