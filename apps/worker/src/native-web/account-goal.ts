import { z } from 'zod';
import type {
  DEntryEmployeeSessionBinding,
  RequestContext,
} from '@allrice/contracts';
import { D_ENTRY_GOAL_MAX_ROUNDS } from '@allrice/contracts';
import {
  DataAccessError,
  type DEntryTaskClaim,
  type DEntryTaskHost,
  type DEntryTaskNativeAcceptance,
  type createDEntryTaskQueue,
} from '@allrice/database';

const roundLimit = z.int().min(1).max(D_ENTRY_GOAL_MAX_ROUNDS);
const goalRef = z.strictObject({
  id: z.string().min(1),
  revision: z.int().positive(),
});
export const accountGoalMutation = z.discriminatedUnion('method', [
  z.strictObject({
    method: z.literal('goals/create'),
    objective: z.string().trim().min(1),
    maxGoalRounds: roundLimit.default(D_ENTRY_GOAL_MAX_ROUNDS),
  }),
  z.strictObject({
    method: z.literal('goals/resume'),
    ref: goalRef,
  }),
]);
type Mutation = z.output<typeof accountGoalMutation>;

type CurrentGoal = z.output<typeof goalRef> & {
  maxGoalRounds: number;
  roundsStarted: number;
};

export type GoalCloseProof = Readonly<{
  executionId: string;
  attemptId: string;
  generation: string;
  sessionId: string;
  receiptId: string;
  acceptance: DEntryTaskNativeAcceptance | null;
}>;

/** This internal port is issued only by a verified native Host generation.
 * Mutate is an atomic CAS against the state read inside the protected native
 * call. Its abort is a request, and the returned Promise is the call's join.
 * close follows the entire execution family and returns positive evidence
 * that the original activation is disarmed and there is no unsettled input. */
export interface AccountGoalNative {
  current(signal: AbortSignal): Promise<CurrentGoal | null>;
  mutate(
    command: Mutation,
    attempt: DEntryTaskClaim,
    signal: AbortSignal,
  ): Promise<z.output<typeof goalRef>>;
  close(attempt: DEntryTaskClaim, signal: AbortSignal): Promise<GoalCloseProof>;
}

type Queue = Pick<
  ReturnType<typeof createDEntryTaskQueue>,
  | 'reserveGoal'
  | 'fenceGoalClose'
  | 'finishGoalWithoutMessage'
  | 'terminal'
  | 'recordGoalMutation'
>;

const denied = () => new DataAccessError('authorization_denied');

/** A Goal activation differs from a prompt delivery: its mutation can be
 * durable before any native user message is accepted. Own that gap under the
 * original quota slot and join the same Guest before freeing it. */
export function createAccountGoalActivation(input: {
  host: DEntryTaskHost;
  binding: DEntryEmployeeSessionBinding;
  context: RequestContext;
  queue: Queue;
  native: AccountGoalNative;
  /** Execute inside the current A1 root/preset and login boundary. */
  withCurrent<T>(
    signal: AbortSignal,
    mutate: (active: AbortSignal) => Promise<T>,
  ): Promise<T>;
  revoked: AbortSignal;
}) {
  const stopping = new AbortController();
  const { host, binding, context, queue, native, revoked } = input;
  const active = AbortSignal.any([revoked, stopping.signal]);
  let starting: Promise<z.output<typeof goalRef>> | undefined;
  let task: DEntryTaskClaim | null = null;
  let joining: Promise<void> | undefined;

  async function drain() {
    if (!task) {
      await starting?.catch(() => {});
      if (!task) return;
    }
    const owned = task;
    // A concurrent native readback loses the write-side model grant here,
    // before we await either mutation settlement or the protected close.
    const fenced = await queue.fenceGoalClose(host, owned);
    await starting?.catch(() => {});
    if (!fenced) throw Error('D_ENTRY_GOAL_CLOSE_UNCONFIRMED');
    const proof = await native.close(owned, AbortSignal.timeout(15_000));
    if (
      proof.executionId !== owned.id ||
      proof.attemptId !== owned.attempt?.attemptId ||
      proof.generation !== host.generation ||
      proof.sessionId !== binding.nativeSessionId
    )
      throw Error('D_ENTRY_GOAL_CLOSE_UNCONFIRMED');
    const settled = proof.acceptance
      ? await queue.terminal(
          host,
          owned,
          'failed',
          proof.receiptId,
          proof.acceptance,
        )
      : await queue.finishGoalWithoutMessage(host, owned, proof.receiptId);
    if (!settled) throw Error('D_ENTRY_GOAL_CLOSE_UNCONFIRMED');
  }

  function close() {
    stopping.abort();
    revoked.removeEventListener('abort', retire);
    return (joining ??= drain());
  }
  function retire() {
    // The owner still receives the same completion from close(). Keep any
    // failed join fenced even if the document is already gone.
    void close().catch(() => {});
  }
  revoked.addEventListener('abort', retire, { once: true });

  return {
    start(command: unknown, requestId: string) {
      const parsed = accountGoalMutation.parse(command);
      active.throwIfAborted();
      if (starting || binding.parentNativeSessionId !== null) throw denied();
      starting = (async () => {
        task = await queue.reserveGoal(
          host,
          context,
          binding,
          {
            requestId,
            input: { method: parsed.method },
          },
          active,
        );
        if (!task) throw Error('D_ENTRY_GOAL_CAPACITY_UNAVAILABLE');
        const owned = task;
        const result = await input.withCurrent(active, async (signal) => {
          signal.throwIfAborted();
          if (parsed.method === 'goals/resume') {
            const current = await native.current(signal);
            if (
              current?.id !== parsed.ref.id ||
              current.revision !== parsed.ref.revision ||
              !roundLimit.safeParse(current.maxGoalRounds).success ||
              !Number.isSafeInteger(current.roundsStarted) ||
              current.roundsStarted < 0 ||
              current.roundsStarted >= current.maxGoalRounds
            )
              throw denied();
          }
          signal.throwIfAborted();
          return goalRef.parse(await native.mutate(parsed, owned, signal));
        });
        active.throwIfAborted();
        if (
          !(await queue.recordGoalMutation(host, owned, {
            goalId: result.id,
            revision: result.revision,
          }))
        )
          throw denied();
        return result;
      })();
      void starting.catch(retire);
      return starting;
    },
    close,
  };
}
