import {
  accountDisabledCode,
  formatSseCursor,
  ChatFlowEventEnvelopeSchema,
  isTerminalRunStatus,
  parseSseCursor,
  type RequestContext,
  type RunEvent,
} from '@allrice/contracts';
import {
  bindDEntryResourceHttpPublication,
  DataAccessError,
  type DEntryAccountPublicationSource,
  IdentityError,
  publishCurrentDEntryLogins,
  readAccountDisabledLogin,
  QueueError,
  getRunForRead,
  getDatabase,
  listRunEvents,
  subscribeChatFlowWakeups,
  subscribeDEntryAccountRouteChanges,
} from '@allrice/database';

import { executionErrorResponse } from '../../../../../../lib/execution/responses';
import { bindRequestContext } from '../../../../../../lib/identity/session';
import { chatFlowRealtimeEnabled } from '../../../../../../lib/chatflow/rollout';
import { incrementChatFlowMetric } from '../../../../../../lib/chatflow/metrics';
import { createChatFlowWaiter } from '../../../../../../lib/chatflow/waiter';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function chatFlowEnvelope(input: {
  event: RunEvent;
  context: RequestContext;
  workspaceId: string;
}) {
  const payload =
    input.event.payload !== null &&
    typeof input.event.payload === 'object' &&
    !Array.isArray(input.event.payload)
      ? (input.event.payload as Record<string, unknown>)
      : { value: input.event.payload };
  const source = payload.source;
  const generation = payload.generation;
  const sourceEventId = payload.sourceEventId;
  const sourceEventType = payload.sourceEventType;
  const sourceOccurredAt = payload.sourceOccurredAt;
  const nativePayload = payload.nativePayload;
  return ChatFlowEventEnvelopeSchema.parse({
    schemaVersion: 3,
    eventId: input.event.eventId,
    organizationId: input.context.organizationId,
    workspaceId: input.workspaceId,
    conversationId:
      typeof payload.conversationId === 'string'
        ? payload.conversationId
        : null,
    runId: input.event.runId,
    generation:
      typeof generation === 'number' && Number.isInteger(generation)
        ? generation
        : null,
    cursor: formatSseCursor({
      runId: input.event.runId,
      sequence: input.event.sequence,
    }),
    sequence: input.event.sequence,
    harness: source === 'codex' || source === 'dsh' ? source : null,
    type: input.event.type,
    occurredAt: input.event.occurredAt,
    sourceEvent:
      typeof sourceEventId === 'string' &&
      typeof sourceEventType === 'string' &&
      typeof sourceOccurredAt === 'string'
        ? {
            id: sourceEventId,
            type: sourceEventType,
            occurredAt: sourceOccurredAt,
            payload:
              nativePayload !== null &&
              typeof nativePayload === 'object' &&
              !Array.isArray(nativePayload)
                ? (nativePayload as Record<string, unknown>)
                : {},
          }
        : null,
    payload,
  });
}

function encodedEvent(
  event: RunEvent,
  context: RequestContext,
  workspaceId: string,
) {
  const data = chatFlowEnvelope({ event, context, workspaceId });
  return [
    `id: ${formatSseCursor({ runId: event.runId, sequence: event.sequence })}`,
    'event: chatflow-event',
    `data: ${JSON.stringify(data)}`,
    '',
    '',
  ].join('\n');
}

async function streamEvents(input: {
  controller: ReadableStreamDefaultController<Uint8Array>;
  request: Request;
  context: RequestContext;
  workspaceId: string;
  runId: string;
  initialEvents: RunEvent[];
  publishAtHttpSink: boolean;
  afterSequence: number;
  preferNotify: boolean;
  reauthorize: () => Promise<RequestContext | null>;
}) {
  const encoder = new TextEncoder();
  let sequence = input.afterSequence;
  let pending = input.initialEvents;
  let lastHeartbeat = Date.now();
  const loginSessionId = input.context.sessionId!;
  const login = { loginSessionId, personId: input.context.actor.id };
  const waiter = createChatFlowWaiter();
  let unsubscribe: (() => void) | null = null;
  let unsubscribeAuthority: (() => void) | undefined;
  let checkAuthority = false;
  let notifyActive = false;
  try {
    const recheck = () => {
      checkAuthority = true;
      waiter.signal();
    };
    const authority = await subscribeDEntryAccountRouteChanges(
      input.request.signal,
      (change) => {
        if (
          (change.table === 'allrice_users' && change.id === login.personId) ||
          (change.table === 'allrice_sessions' && change.id === loginSessionId)
        )
          recheck();
      },
      recheck,
    ).catch(() => undefined);
    unsubscribeAuthority = authority?.close;
    // Cover a commit after GET authenticated and before the listener attached.
    checkAuthority = true;
    if (input.preferNotify) {
      try {
        unsubscribe = await subscribeChatFlowWakeups(
          getDatabase(),
          input.runId,
          () => {
            incrementChatFlowMetric('wakeups');
            waiter.signal();
          },
        );
        notifyActive = true;
        incrementChatFlowMetric('postgresNotifyConnections');
      } catch (error) {
        incrementChatFlowMetric('notifyFallbacks');
        console.error(
          '[ChatFlow] PostgreSQL notification subscription failed',
          {
            runId: input.runId,
            message: error instanceof Error ? error.message : 'unknown error',
          },
        );
      }
    }
    if (!notifyActive) incrementChatFlowMetric('pollingConnections');
    while (!input.request.signal.aborted) {
      const reauthorize = checkAuthority || pending.length > 0;
      checkAuthority = false;
      const context = reauthorize ? await input.reauthorize() : input.context;
      if (!context) break;
      const run = await getRunForRead(context, input.workspaceId, input.runId);
      if (input.request.signal.aborted) break;
      if (pending.length) {
        const batch = encoder.encode(
          pending
            .map((event) => encodedEvent(event, context, input.workspaceId))
            .join(''),
        );
        if (input.publishAtHttpSink) input.controller.enqueue(batch);
        else {
          let delivered = false;
          await publishCurrentDEntryLogins(
            [login],
            input.request.signal,
            (current) => {
              if (!current.has(loginSessionId)) return;
              input.controller.enqueue(batch);
              delivered = true;
            },
          );
          if (!delivered) {
            if (await readAccountDisabledLogin(login))
              throw new IdentityError('account_disabled', loginSessionId);
            break;
          }
        }
        sequence = pending.at(-1)!.sequence;
        incrementChatFlowMetric('eventsDelivered', pending.length);
      }
      const nextEvents = await listRunEvents(
        context,
        input.workspaceId,
        input.runId,
        sequence,
      );
      if (nextEvents.length > 0) {
        pending = nextEvents;
        continue;
      }
      if (isTerminalRunStatus(run.status)) break;
      if (Date.now() - lastHeartbeat >= 15_000) {
        if (!(await input.reauthorize())) break;
        input.controller.enqueue(encoder.encode(': heartbeat\n\n'));
        lastHeartbeat = Date.now();
      }
      if (notifyActive) {
        const wakeup = await waiter.wait(5_000, input.request.signal);
        if (wakeup === 'aborted') break;
        if (wakeup === 'timeout') incrementChatFlowMetric('safetyPolls');
      } else {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      pending = await listRunEvents(
        context,
        input.workspaceId,
        input.runId,
        sequence,
      );
    }
    input.controller.close();
  } catch (error) {
    if (!input.request.signal.aborted) {
      const disabled =
        error instanceof IdentityError && error.code === 'account_disabled'
          ? error.loginSessionId
          : error instanceof DataAccessError
            ? await readAccountDisabledLogin(login).catch(() => undefined)
            : undefined;
      if (input.request.signal.aborted) return;
      if (disabled === loginSessionId) {
        input.controller.enqueue(
          encoder.encode(
            'event: account-disabled\ndata: ' +
              JSON.stringify({ code: accountDisabledCode, loginSessionId }) +
              '\n\n',
          ),
        );
        input.controller.close();
      } else input.controller.error(error);
    }
  } finally {
    unsubscribe?.();
    unsubscribeAuthority?.();
  }
}

export async function GET(
  request: Request,
  route: { params: Promise<{ id: string }> },
) {
  try {
    const authenticate = bindRequestContext(request, true);
    const context = await authenticate();
    if (!context?.sessionId || context.actor.type !== 'user')
      throw new DataAccessError('authentication_required');
    const workspaceId = new URL(request.url).searchParams.get('workspaceId');
    if (!workspaceId) throw new DataAccessError('not_found');
    const { id } = await route.params;
    const sources: DEntryAccountPublicationSource[] = [];
    const run = await getRunForRead(context, workspaceId, id, (source) =>
      sources.push(source),
    );
    const login = {
      loginSessionId: context.sessionId,
      personId: context.actor.id,
    };
    const publishAtHttpSink = bindDEntryResourceHttpPublication(context, {
      workspaceId,
      runId: id,
      ...('generation' in run && {
        requireExecution: true as const,
        sources,
      }),
    });
    const lastEventId = request.headers.get('last-event-id');
    let afterSequence = -1;
    if (lastEventId) {
      try {
        const cursor = parseSseCursor(lastEventId);
        if (cursor.runId !== id) throw new QueueError('cursor_invalid');
        afterSequence = cursor.sequence;
      } catch (error) {
        if (error instanceof QueueError) throw error;
        throw new QueueError('cursor_invalid');
      }
    }
    const initialEvents = await listRunEvents(
      context,
      workspaceId,
      id,
      afterSequence,
    );
    const harness = initialEvents
      .map((event) =>
        event.payload && typeof event.payload === 'object'
          ? (event.payload as { source?: unknown }).source
          : null,
      )
      .find((source) => source === 'codex' || source === 'dsh');
    const preferNotify = chatFlowRealtimeEnabled({
      organizationId: context.organizationId,
      workspaceId,
      harness: harness === 'codex' || harness === 'dsh' ? harness : null,
    });
    if (
      new URL(request.url).searchParams.get('format') === 'json' ||
      request.headers.get('accept')?.includes('application/json')
    ) {
      const events = initialEvents.map((event) =>
        chatFlowEnvelope({ event, context, workspaceId }),
      );
      if (!publishAtHttpSink) {
        let live = false;
        await publishCurrentDEntryLogins([login], request.signal, (current) => {
          live = current.has(login.loginSessionId);
        });
        if (!live) {
          if (await readAccountDisabledLogin(login))
            throw new IdentityError('account_disabled', login.loginSessionId);
          throw new DataAccessError('authentication_required');
        }
      }
      return Response.json(
        { events },
        {
          headers: { 'cache-control': 'private, no-store, no-transform' },
        },
      );
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        void streamEvents({
          controller,
          request,
          context,
          workspaceId,
          runId: id,
          initialEvents,
          publishAtHttpSink,
          afterSequence,
          preferNotify,
          async reauthorize() {
            const current = await authenticate();
            return !request.signal.aborted &&
              current !== null &&
              current.sessionId === context.sessionId &&
              current.actor.type === context.actor.type &&
              current.actor.id === context.actor.id &&
              current.organizationId === context.organizationId &&
              current.workspaceId === context.workspaceId
              ? current
              : null;
          },
        });
      },
    });
    incrementChatFlowMetric('connections');
    if (lastEventId) incrementChatFlowMetric('reconnects');
    return new Response(stream, {
      headers: {
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'content-type': 'text/event-stream; charset=utf-8',
        'x-accel-buffering': 'no',
        'x-allrice-chatflow-version': '3',
        'x-allrice-chatflow-event-contract': 'chatflow-native-v3',
        'x-allrice-chatflow-transport': preferNotify
          ? 'postgres-notify'
          : 'polling',
      },
    });
  } catch (error) {
    return executionErrorResponse(error);
  }
}
