import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  DEntryGoalCloseReceiptSchema,
  DEntryGoalMutationReceiptSchema,
  DEntryGoalRoundReceiptSchema,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionBinding,
  type DEntryGoalMutation,
  type DEntryGoalScope,
  type RequestContext,
} from '@allrice/contracts';
import {
  type createDEntryTaskQueue,
  DataAccessError,
  DEntryAccountHostLeaseBusy,
  type DEntryGoalActivation,
} from '@allrice/database';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import { z } from 'zod';

const denied = () => new DataAccessError('authorization_denied');
type Queue = ReturnType<typeof createDEntryTaskQueue>;
type GoalRef = Readonly<{ id: string; revision: number }>;
type Close = 'natural' | 'pause' | 'revoke';
type GoalResult = { value: JsonValue; commandResult?: JsonValue };
type Invoke = (
  command: string,
  args: object,
  signal: AbortSignal,
) => Promise<unknown>;

const mutationReply = z.strictObject({
  receipt: DEntryGoalMutationReceiptSchema,
  value: z.json(),
  commandResult: z.json().optional(),
});
const closeReply = z.strictObject({
  receipt: DEntryGoalCloseReceiptSchema,
  value: z.json(),
  commandResult: z.json().optional(),
});
const roundReply = z
  .strictObject({ receipt: DEntryGoalRoundReceiptSchema })
  .nullable();
const closedGoalValue = z.object({
  id: z.string(),
  revision: z.number().int().positive(),
  activation: z.literal('disarmed'),
  phase: z.enum(['paused', 'complete', 'blocked']),
});

function matchesPauseSuccessor(value: JsonValue, expected: GoalRef) {
  const parsed = closedGoalValue.safeParse(value);
  return parsed.success &&
    parsed.data.id === expected.id &&
    parsed.data.revision === expected.revision + 1
    ? parsed.data.phase
    : undefined;
}

async function waitForGoalLease<T>(
  signal: AbortSignal,
  operation: () => Promise<T>,
) {
  for (;;) {
    signal.throwIfAborted();
    try {
      const value = await operation();
      signal.throwIfAborted();
      return value;
    } catch (error) {
      if (!(error instanceof DEntryAccountHostLeaseBusy)) throw error;
      await delay(100, undefined, { signal });
    }
  }
}

/** One orchestrator per A3 Host. Network calls never run inside an A3 writer
 * callback. The durable reservation and native one-shot permit bracket writes
 * even if the HTTP caller, Worker, or Guest disappears between the two. */
export function createAccountGoalRuntime({
  host,
  queue,
  invoke,
  lifetime,
}: {
  host: DEntryAccountHostKey;
  queue: Queue;
  invoke: Invoke;
  lifetime: AbortSignal;
}) {
  const closes = new Map<
    string,
    {
      disposition: Close;
      line?: string;
      result: Promise<GoalResult | undefined>;
    }
  >();
  const pending = new Map<string, Set<symbol>>();
  const clearing = new Set<string>();
  const mutating = new Map<string, number>();
  const starts = new Map<
    string,
    {
      admitted: Promise<boolean>;
      receipt?: z.infer<typeof DEntryGoalMutationReceiptSchema>;
    }
  >();
  const requestKey = (id: string, login: string, request: string) =>
    JSON.stringify([id, login, request]);

  async function exact(scope: DEntryGoalScope, signal: AbortSignal) {
    signal.throwIfAborted();
    const activations = await queue.listGoalActivations(host, {
      nativeSessionId: scope.nativeSessionId,
    });
    const activation = activations.find((row) =>
      isDeepStrictEqual(row.scope, scope),
    );
    if (!activation) throw denied();
    return activation;
  }

  async function close(
    activation: DEntryGoalActivation,
    disposition: Close,
    signal: AbortSignal,
    expected?: GoalRef,
    line?: string,
    requireMissingMutation = false,
    intentSignal?: AbortSignal,
  ) {
    const scope = activation.scope;
    if (
      expected &&
      (activation.mutation?.goalId !== expected.id ||
        activation.mutation.revision !== expected.revision)
    )
      throw denied();
    const prior = closes.get(scope.executionId);
    if (prior) {
      if (disposition === 'natural') return prior.result;
      // Revocation must fence the execution and reach the same Guest even
      // when a natural join has already started and is waiting on children.
      if (disposition !== 'revoke' || prior.disposition !== 'natural') {
        const result = await prior.result.catch(() => undefined);
        if (
          result &&
          prior.disposition === 'natural' &&
          disposition === 'pause' &&
          expected
        ) {
          const phase = matchesPauseSuccessor(result.value, expected);
          if (phase === 'complete' || phase === 'blocked')
            return { value: result.value };
        }
        if (
          result !== undefined &&
          prior.disposition === disposition &&
          prior.line === line
        )
          return result;
      }
    }
    signal.throwIfAborted();
    const closing = (async () => {
      const pause =
        disposition === 'pause' && expected
          ? { expected, ...(line && { line }) }
          : undefined;
      intentSignal?.throwIfAborted();
      if (
        disposition !== 'natural' &&
        !(await queue.fenceGoalClose(
          host,
          activation,
          pause,
          requireMissingMutation,
          ...(intentSignal ? ([intentSignal] as const) : []),
        ))
      )
        throw denied();
      const raw = await invoke(
        'goal-close',
        {
          scope,
          disposition,
          ...(expected && { expected }),
          ...(line && { line }),
        },
        signal,
      );
      if (raw === null && disposition === 'natural') return;
      const { receipt, value, commandResult } = closeReply.parse(raw);
      if (!isDeepStrictEqual(receipt.scope, scope)) throw denied();
      if (pause && !matchesPauseSuccessor(value, pause.expected))
        throw denied();
      // settleGoal persists positive evidence even while A5 is still
      // settling; the observer will recheck that evidence without re-playing.
      if (
        (await queue.settleGoal(host, activation, receipt, disposition)) ===
        'unverified'
      )
        throw denied();
      starts.delete(scope.executionId);
      return { value, commandResult };
    })();
    closes.set(scope.executionId, { disposition, line, result: closing });
    try {
      return await closing;
    } finally {
      if (closes.get(scope.executionId)?.result === closing)
        closes.delete(scope.executionId);
    }
  }

  return {
    async clear(
      binding: DEntryEmployeeSessionBinding,
      expected: GoalRef,
      line: string,
      signal: AbortSignal,
      authorize: (
        active: AbortSignal,
        verify: (
          tx: NonNullable<Parameters<Queue['listGoalActivations']>[2]>,
        ) => Promise<void>,
      ) => Promise<void>,
      selection: AbortSignal,
    ) {
      const active = AbortSignal.any([signal, lifetime]);
      const sessionId = binding.nativeSessionId;
      if (clearing.has(sessionId) || mutating.has(sessionId)) throw denied();
      clearing.add(sessionId);
      try {
        await authorize(active, async (transaction) => {
          const tasks = await queue.listGoalActivations(
            host,
            { nativeSessionId: sessionId, previousGenerations: true },
            transaction,
          );
          if (tasks.length) throw denied();
        });
        // The short authority transaction has committed and released PG locks.
        // Commit the selected root to this authenticated clear before invoking
        // the Guest. Later navigation cannot change the accepted operation.
        selection.throwIfAborted();
        active.throwIfAborted();
        return await invoke(
          'goal-clear',
          { id: sessionId, expected, line },
          active,
        );
      } finally {
        clearing.delete(sessionId);
      }
    },
    async mutate(
      context: RequestContext,
      binding: DEntryEmployeeSessionBinding,
      requestId: string,
      mutation: DEntryGoalMutation,
      signal: AbortSignal,
      line?: string,
      approve?: (value: JsonValue) => void,
    ) {
      const active = AbortSignal.any([signal, lifetime]);
      const sessionId = binding.nativeSessionId;
      if (clearing.has(sessionId)) throw denied();
      mutating.set(sessionId, (mutating.get(sessionId) ?? 0) + 1);
      const key = requestKey(sessionId, context.sessionId, requestId);
      const operation = Symbol();
      const inFlight = pending.get(key) ?? new Set<symbol>();
      inFlight.add(operation);
      pending.set(key, inFlight);
      try {
        const activation = await queue.reserveGoal(
          host,
          context,
          binding,
          { requestId, mutation },
          active,
        );
        if (!activation) throw denied();
        const { scope } = activation;
        if (starts.has(scope.executionId)) throw denied();
        let decide!: (admitted: boolean) => void;
        const start: NonNullable<ReturnType<typeof starts.get>> = {
          admitted: new Promise<boolean>((resolve) => {
            decide = resolve;
          }),
        };
        starts.set(scope.executionId, start);
        let result: z.infer<typeof mutationReply>;
        try {
          active.throwIfAborted();
          const raw = await invoke(
            'goal-mutate',
            { scope, mutation, ...(line && { line }) },
            active,
          );
          active.throwIfAborted();
          result = mutationReply.parse(raw);
          if (
            (line !== undefined && result.commandResult === undefined) ||
            !isDeepStrictEqual(result.receipt.scope, scope) ||
            !isDeepStrictEqual(start.receipt, result.receipt) ||
            // Only the immutable receipt CAS is retried. The native
            // mutation above keeps its original one-shot permit.
            !(await waitForGoalLease(active, () =>
              queue.recordGoalMutation(
                host,
                activation,
                result.receipt,
                active,
              ),
            ))
          )
            throw denied();
          if (
            !(await waitForGoalLease(active, () =>
              queue.readGoalActivationCurrent(host, activation, active),
            ))
          )
            throw denied();
          approve?.(line === undefined ? result.value : result.commandResult!);
          active.throwIfAborted();
          decide(true);
        } catch (error) {
          // A lost response can hide a durable mutation. Join in the original
          // Guest before releasing its already committed ticket.
          decide(false);
          starts.delete(scope.executionId);
          if (!lifetime.aborted)
            await close(activation, 'revoke', lifetime).catch(() => {});
          throw error;
        }
        return line === undefined ? result.value : result.commandResult;
      } finally {
        const remaining = (mutating.get(sessionId) ?? 1) - 1;
        if (remaining <= 0) mutating.delete(sessionId);
        else mutating.set(sessionId, remaining);
        inFlight.delete(operation);
        if (!inFlight.size) pending.delete(key);
      }
    },
    async authorize(
      scope: DEntryGoalScope,
      mutation: DEntryGoalMutation,
      signal: AbortSignal,
    ) {
      const row = await exact(scope, signal);
      if (!isDeepStrictEqual(row.request, mutation)) throw denied();
      await queue.assertGoalActivationCurrent(host, row, signal);
    },
    async authorizeRound(scope: DEntryGoalScope, signal: AbortSignal) {
      const start = starts.get(scope.executionId);
      if (!start || !(await start.admitted)) throw denied();
      const row = await exact(scope, signal);
      if (
        !row.mutation ||
        !(await queue.readGoalActivationCurrent(host, row, signal))
      )
        throw denied();
    },
    async recordMutation(
      scope: DEntryGoalScope,
      receipt: z.infer<typeof DEntryGoalMutationReceiptSchema>,
      signal: AbortSignal,
    ) {
      await waitForGoalLease(signal, () => exact(scope, signal));
      if (!isDeepStrictEqual(receipt.scope, scope)) throw denied();
      // The reverse callback proves what the Guest wrote. It cannot admit a
      // round while the creating request is still in flight. After a lost
      // reply, only the joined close may persist that mutation as evidence.
      const start = starts.get(scope.executionId);
      if (!start) return;
      if (start.receipt && !isDeepStrictEqual(start.receipt, receipt))
        throw denied();
      start.receipt = receipt;
    },
    async pause(
      context: RequestContext,
      binding: DEntryEmployeeSessionBinding,
      expected: GoalRef,
      signal: AbortSignal,
      line?: string,
      selection?: AbortSignal,
    ) {
      const intentSignal = selection
        ? AbortSignal.any([signal, selection])
        : signal;
      intentSignal.throwIfAborted();
      const [ticket] = await queue.listGoalActivations(host, {
        nativeSessionId: binding.nativeSessionId,
      });
      if (
        !ticket ||
        ticket.scope.employeeInstanceId !== binding.employeeInstanceId ||
        ticket.scope.loginSessionId !== context.sessionId ||
        !(ticket.pause
          ? isDeepStrictEqual(ticket.pause.expected, expected) &&
            ticket.pause.line === line
          : await queue.readGoalActivationCurrent(host, ticket, intentSignal))
      )
        throw denied();
      const result = await close(
        ticket,
        'pause',
        lifetime,
        expected,
        line,
        false,
        ticket.pause ? undefined : intentSignal,
      );
      signal.throwIfAborted();
      if (!result || (line !== undefined && result.commandResult === undefined))
        throw denied();
      return line === undefined ? result.value : result.commandResult;
    },
    async observe(signal: AbortSignal, enabled: boolean) {
      const work = await queue.readGoalWorkHint(host, signal);
      if (work.retired) await queue.settleRetiredGoals(host, signal);
      if (!work.active) return;
      const tasks = await queue.listGoalActivations(host);
      await Promise.allSettled(
        tasks.map(async (task) => {
          signal.throwIfAborted();
          if (task.pause) {
            await close(
              task,
              'pause',
              signal,
              task.pause.expected,
              task.pause.line,
            );
            return;
          }
          const current =
            enabled &&
            (await queue.readGoalActivationCurrent(host, task, signal));
          const key = requestKey(
            task.scope.nativeSessionId,
            task.scope.loginSessionId,
            task.requestId,
          );
          if (current && pending.has(key)) return;
          const admitted =
            current && (await starts.get(task.scope.executionId)?.admitted);
          // A successor can see a committed ticket that never reached the
          // Guest. An explicit close gives the original Guest a tombstone
          // before it proves that no late mutation can still start.
          await close(
            task,
            admitted && task.mutation ? 'natural' : 'revoke',
            signal,
            undefined,
            undefined,
            current && !task.mutation,
          );
        }),
      );
      signal.throwIfAborted();
    },
    async readRound(
      id: string,
      attempt: {
        kind: 'assistant' | 'compaction';
        goalId: string;
        revision: number;
        round: number;
        messageId: string;
        cursor: number;
        nativeTurn: number;
        nativeTurnStartSequence: number;
        nativeAttemptId: string;
        nativeAttemptCursor: number;
        nativeInstanceId: string;
      },
      signal: AbortSignal,
    ) {
      const reply = roundReply.parse(
        await invoke(
          'goal-round',
          {
            id,
            kind: attempt.kind,
            nativeAttemptId: attempt.nativeAttemptId,
            cursor: attempt.nativeAttemptCursor,
            turn: attempt.nativeTurn,
          },
          signal,
        ),
      );
      if (!reply) return null;
      const { receipt } = reply;
      if (
        receipt.scope.nativeSessionId !== id ||
        receipt.goalId !== attempt.goalId ||
        receipt.revision !== attempt.revision ||
        receipt.round !== attempt.round ||
        receipt.messageId !== attempt.messageId ||
        receipt.cursor !== attempt.cursor ||
        receipt.nativeTurn !== attempt.nativeTurn ||
        receipt.nativeTurnStartSequence !== attempt.nativeTurnStartSequence
      )
        throw denied();
      const start = starts.get(receipt.scope.executionId);
      if (!start || !(await start.admitted)) throw denied();
      const ticket = await exact(receipt.scope, signal);
      if (!(await queue.recordGoalRound(host, ticket, receipt, signal)))
        throw denied();
      return {
        ...receipt,
        nativeAttemptId: attempt.nativeAttemptId,
        nativeAttemptCursor: attempt.nativeAttemptCursor,
        nativeInstanceId: attempt.nativeInstanceId,
      };
    },
  };
}
