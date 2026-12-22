import { accountNativePromptRequestId } from '../native-inbox-facts.mjs';
import { randomUUID } from 'node:crypto';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type * as NativeSchedule from '@deepseek-ai/dsh-schedule';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type {} from '@deepseek-ai/dsh-goal';
import type {} from '@deepseek-ai/dsh-subagent';
import type {
  ScheduleCatalogEntry,
  ScheduleListRequest,
} from '@deepseek-ai/dsh-schedule';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { accountEmployeeToolUnavailable as unavailable } from './native-proof.js';
import type { AccountScheduleWrite } from '../account-host/wire.js';

import { isFixedSessionSchedule } from './schedule-wire.js';
import { type AccountToolTurn } from './turn-facts.js';

export type AccountEmployeeWriteObservation = Readonly<{
  register(
    nativeSessionId: string,
    operationId: string,
    signal: AbortSignal,
  ): Promise<void>;
  registerSchedule?(
    nativeSessionId: string,
    operationId: string,
    schedule: AccountScheduleWrite,
    signal: AbortSignal,
  ): Promise<number>;
  discard?(nativeSessionId: string, operationId: string): Promise<void>;
  finish(nativeSessionId: string, operationId: string): Promise<void>;
}>;

const scheduleMutations = ['schedule_create', 'schedule_edit'] as const;
type ScheduleMutation = (typeof scheduleMutations)[number];
const scheduleTools = [...scheduleMutations, 'schedule_list'] as const;
export type ScheduleListFormat = Pick<
  typeof NativeSchedule,
  'DEFAULT_LIST_LIMIT' | 'MAX_LIST_LIMIT' | 'formatScheduleLocalTime'
>;

export function usesAccountScheduleDefinition(
  name: string,
  listFormat: ScheduleListFormat | undefined,
) {
  return (
    isScheduleMutation(name) ||
    (name === 'schedule_list' && listFormat !== undefined)
  );
}

function isOwnSchedule(entry: ScheduleCatalogEntry, sessionId: string) {
  return (
    isFixedSessionSchedule(entry) &&
    entry.target.sessionId === sessionId &&
    (!entry.lastDelivery || entry.lastDelivery.targetSessionId === sessionId)
  );
}

async function ownSchedulePage(
  service: Context['schedule'],
  format: ScheduleListFormat,
  sessionId: string,
  args: ScheduleListRequest,
) {
  const { active, limit = format.DEFAULT_LIST_LIMIT, offset = 0 } = args;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > format.MAX_LIST_LIMIT ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    return {
      code: 'invalid_rule',
      message: `limit must be 1-${format.MAX_LIST_LIMIT} and offset must be a non-negative integer.`,
    };
  const owned = (await service.catalog()).filter(
    (row) =>
      isOwnSchedule(row, sessionId) &&
      (active === undefined || active === (row.status === 'active')),
  );
  const items = owned.slice(offset, offset + limit).map((row) => {
    const { lastDelivery, ...record } = row;
    for (const field of [
      'involvedSessionIds',
      'createdAt',
      'executionActive',
      'deliveryFloorEndsAt',
    ])
      Reflect.deleteProperty(record, field);
    return {
      ...record,
      scheduledAtLocal: format.formatScheduleLocalTime(row, row.scheduledAt),
      ...(lastDelivery && {
        lastDelivery: {
          scheduledAt: lastDelivery.scheduledAt,
          deliveredAt: lastDelivery.deliveredAt,
          targetSessionId: lastDelivery.targetSessionId,
        },
      }),
    };
  });
  return { items, shown: items.length, total: owned.length, limit, offset };
}

export function isScheduleMutation(name: string): name is ScheduleMutation {
  return scheduleMutations.some((mutation) => mutation === name);
}

const nativeScheduleRejections = new Set([
  'invalid_prompt',
  'invalid_selector',
  'invalid_rule',
  'invalid_time_zone',
  'not_future',
  'time_out_of_range',
  'frequency_too_high',
  'subagent_session',
  'schedule_not_found',
  'schedule_conflict',
]);

export function committedScheduleId(
  value: unknown,
  name: ScheduleMutation,
  expected: string | undefined,
) {
  if (
    value &&
    typeof value === 'object' &&
    !('code' in value) &&
    'id' in value &&
    typeof value.id === 'string' &&
    value.id.length &&
    (name === 'schedule_create' || value.id === expected)
  )
    return value.id;
}

export function keepsAccountScheduleTarget(
  name: ScheduleMutation,
  args: unknown,
): boolean {
  if (!args || typeof args !== 'object') return false;
  const target = 'target' in args ? args.target : undefined;
  return name === 'schedule_create'
    ? target === 'this_session'
    : target === undefined;
}

/** The stock scheduler calls the supplied signal at its persistence boundary,
 * after any FIFO and storage waits. This per-call signal reaches it from
 * inside the registered tool body, after the registry fuses cancellation. */
export async function runAccountScheduleMutation(input: {
  name: ScheduleMutation;
  nativeSessionId: string;
  schedule: AccountScheduleWrite;
  expectedScheduleId?: string | undefined;
  writes: Required<
    Pick<
      AccountEmployeeWriteObservation,
      'registerSchedule' | 'discard' | 'finish'
    >
  >;
  signal: AbortSignal;
  assertOccurrence(): void;
  execute(signal: AbortSignal): Promise<unknown>;
}) {
  const { nativeSessionId, schedule, writes, signal } = input;
  const operationId = randomUUID();
  const discard = () =>
    writes.discard(nativeSessionId, operationId).catch(() => {
      console.warn(
        '[d-entry-a2] unstarted schedule receipt delivery unconfirmed',
      );
    });
  input.assertOccurrence();
  signal.throwIfAborted();
  let reachedWrite = false;
  let value: unknown;
  try {
    const deadline = await writes.registerSchedule(
      nativeSessionId,
      operationId,
      schedule,
      signal,
    );
    signal.throwIfAborted();
    const guarded = AbortSignal.any([signal]);
    const assertStart = () => {
      signal.throwIfAborted();
      input.assertOccurrence();
      if (!Number.isFinite(deadline) || performance.now() >= deadline)
        throw Error(unavailable);
    };
    assertStart();
    Object.defineProperty(guarded, 'throwIfAborted', {
      value() {
        assertStart();
        reachedWrite = true;
      },
    });
    value = await input.execute(guarded);
  } catch (error) {
    if (!reachedWrite) await discard();
    throw error;
  }
  if (committedScheduleId(value, input.name, input.expectedScheduleId)) {
    // The native result carries the schedule ID into the durable journal.
    // A lost settlement ACK is retried without changing that tool result.
    await writes.finish(nativeSessionId, operationId).catch(() => {
      console.warn('[d-entry-a2] schedule write receipt delivery unconfirmed');
    });
  } else if (!reachedWrite) {
    await discard();
  } else if (
    value &&
    typeof value === 'object' &&
    'code' in value &&
    typeof value.code === 'string' &&
    nativeScheduleRejections.has(value.code)
  ) {
    await writes.finish(nativeSessionId, operationId);
  }
  return value;
}

export function createAccountScheduleMutationQueue() {
  let tail = Promise.resolve();
  return (input: Parameters<typeof runAccountScheduleMutation>[0]) => {
    // DSH serializes the durable schedule writes. Join the previous account
    // mutation before opening another A2 window that would wait on that FIFO.
    const mutation = tail.then(() => runAccountScheduleMutation(input));
    tail = mutation.then(
      () => {},
      () => {},
    );
    return mutation;
  };
}

export function installAccountScheduleToolAuthority(
  ctx: Context,
  admitted: () => ReadonlyMap<string, ToolDefinition>,
  writes: Required<
    Pick<
      AccountEmployeeWriteObservation,
      'registerSchedule' | 'discard' | 'finish'
    >
  >,
  readToolTurn: ((sessionId: string) => AccountToolTurn) | undefined,
  listFormat?: ScheduleListFormat,
) {
  const enqueueScheduleMutation = createAccountScheduleMutationQueue();
  const definitions = new WeakMap<Agent, Map<string, ToolDefinition>>();
  const turns = new WeakMap<
    Agent['session'],
    {
      turn: number;
      start: number;
      source?: AccountScheduleWrite['source'];
      mixed: boolean;
      assistantStep?: number;
      calls: Map<string, number | null>;
    }
  >();
  ctx.on(
    'session/event',
    (session, event) => {
      if (event.type === 'turn/start') {
        turns.set(session, {
          turn: event.data.turn,
          start: event.seq,
          mixed: false,
          calls: new Map(),
        });
        return;
      }
      const turn = turns.get(session);
      if (!turn) return;
      if (event.type === 'turn/end') {
        turns.delete(session);
      } else if (event.type === 'user/message') {
        const { id: messageId, source } = event.data;
        const input = { messageId, cursor: event.seq };
        let proof: AccountScheduleWrite['source'] | undefined;
        if (
          source.kind === 'user' &&
          'rpcId' in source &&
          typeof source.rpcId === 'string' &&
          source.principal?.kind === 'allrice-d-entry' &&
          'scopeId' in source.principal &&
          typeof source.principal.scopeId === 'string'
        ) {
          proof = {
            ...input,
            kind: 'human',
            requestId: accountNativePromptRequestId(source) ?? source.rpcId,
            scopeId: source.principal.scopeId,
          };
        } else if (String(source.kind) === 'schedule') {
          proof = { ...input, kind: 'schedule' };
        } else if (source.kind === 'goal') {
          proof = {
            ...input,
            kind: 'goal',
            goalId: source.goalId,
            revision: source.revision,
            round: source.round,
            turn: turn.turn,
            turnStart: turn.start,
          };
        } else if (
          ['user', 'agent-message', 'subagent-settled'].includes(source.kind)
        ) {
          turn.mixed = true;
        }
        if (proof) {
          if (!turn.source) turn.source = proof;
          else if (turn.source.kind !== 'schedule' || proof.kind !== 'schedule')
            turn.mixed = true;
        }
      } else if (
        event.type === 'assistant/message' &&
        event.data.turn === turn.turn
      ) {
        turn.assistantStep = event.data.interrupted
          ? undefined
          : event.data.step;
        turn.calls.clear();
      } else if (
        event.type === 'tool/call' &&
        event.data.turn === turn.turn &&
        event.data.step === turn.assistantStep &&
        isScheduleMutation(event.data.name)
      ) {
        const { callId } = event.data;
        turn.calls.set(callId, turn.calls.has(callId) ? null : event.seq);
      }
    },
    { global: true },
  );
  ctx.on(
    'agent/created',
    async ({ agent }) => {
      if (agent.session.header.parentSession !== undefined) return undefined;
      const scoped = new Map<string, ToolDefinition>();
      definitions.set(agent, scoped);
      for (const name of scheduleTools) {
        if (!usesAccountScheduleDefinition(name, listFormat)) continue;
        const native = admitted().get(name);
        if (!native || ctx.tools.get(name, agent) !== native) continue;
        const definition: ToolDefinition = {
          ...native,
          async execute(args, exec) {
            if (name === 'schedule_list') {
              if (
                !listFormat ||
                !ctx.get('schedule') ||
                exec.agent !== agent ||
                exec.parent !== undefined
              )
                throw Error(unavailable);
              return ownSchedulePage(
                ctx.schedule,
                listFormat,
                agent.id,
                args as ScheduleListRequest,
              );
            }
            const turn = turns.get(agent.session);
            const source = turn?.source;
            const callCursor = turn?.calls.get(exec.callId);
            if (
              !turn ||
              !source ||
              callCursor == null ||
              exec.agent !== agent ||
              exec.parent !== undefined
            )
              throw Error(unavailable);
            const wanted =
              args &&
              typeof args === 'object' &&
              'id' in args &&
              typeof args.id === 'string'
                ? args.id
                : undefined;
            let nativeArgs = args;
            if (name === 'schedule_edit') {
              if (!wanted || !ctx.get('schedule')) throw Error(unavailable);
              const row = await ctx.schedule.view({
                id: wanted as ScheduleCatalogEntry['id'],
              });
              exec.signal.throwIfAborted();
              if ('code' in row || !isOwnSchedule(row, agent.id))
                return { id: wanted, code: 'schedule_not_found' };
              const edit = args as { expectedUpdatedAt?: string };
              if (
                edit.expectedUpdatedAt !== undefined &&
                edit.expectedUpdatedAt !== row.updatedAt
              )
                return { id: wanted, code: 'schedule_conflict' };
              // The native FIFO compares this revision before any durable edit.
              nativeArgs = {
                ...edit,
                expectedUpdatedAt: row.updatedAt ?? null,
              };
            }
            return enqueueScheduleMutation({
              name,
              nativeSessionId: agent.id,
              schedule: { source, callCursor },
              expectedScheduleId: wanted,
              writes,
              signal: exec.signal,
              assertOccurrence() {
                if (
                  turns.get(agent.session) !== turn ||
                  turn.mixed ||
                  turn.calls.get(exec.callId) !== callCursor ||
                  readToolTurn?.(agent.id) !== source.kind ||
                  ctx.agents.get(agent.id) !== agent ||
                  agent.status !== 'running' ||
                  admitted().get(name) !== native ||
                  ctx.tools.get(name, agent) !== definition
                )
                  throw Error(unavailable);
                if (source.kind === 'goal') {
                  const goal = ctx.get('goals')?.get(agent);
                  if (
                    goal?.activation !== 'armed' ||
                    goal.id !== source.goalId ||
                    goal.revision !== source.revision ||
                    goal.roundsStarted !== source.round
                  )
                    throw Error(unavailable);
                }
              },
              execute: (signal) =>
                native.execute(nativeArgs, { ...exec, signal }),
            });
          },
        };
        scoped.set(name, definition);
      }
      await agent.ctx.plugin({
        inject: ['tools'],
        apply(scope) {
          for (const definition of scoped.values())
            scope.tools.register(definition);
        },
      });
      return undefined;
    },
    { global: true },
  );
  return (agent: Agent, name: string) => definitions.get(agent)?.get(name);
}
