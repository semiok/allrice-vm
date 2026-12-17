import { accountUpgradeAdmission } from '../person-vm/host-lifecycle/account-upgrade-drain.js';
import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  AccountAntCollabState,
  DEntryAccountHostKey,
  DEntryAdmittedTeamIntent,
  DEntryDraftModel,
  DEntryEmployeeSessionBinding,
  DEntryTaskEnqueue,
  DEntryTaskSteer,
  RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryAccountHostWriter,
  assertDEntryCutoverOpen,
  createDEntryTaskQueue,
  DataAccessError,
  databaseErrorCode,
  DEntryAccountHostFenceError,
  DEntryDraftPromptConflict,
  getDatabase,
  readDEntryTeamReturns,
  subscribeDEntryScopedChanges,
  subscribeDEntryTaskWakeups,
  withDatabaseShortReadProjection,
  type DEntryAccountHostStore,
  type DEntryTeamReturn,
} from '@allrice/database';
import { withTeamTaskRootPreference } from '@allrice/database/team-task-plugin';
import { DEntryTaskEnqueueSchema } from '@allrice/contracts';
import {
  createLinkedAbortSignal,
  PersonVmError,
  postgresShortReadErrorCode,
} from '@allrice/person-vm';
import { clientRequestSchema } from '@deepseek-ai/dsh-client-connection';
import { z } from 'zod';
import { parseDEntryNativeInvocation } from '../d-entry/native-invocation.js';
import {
  createProductionDEntryBusiness,
  type AccountBusinessProof,
} from '../person-vm/production-dentry-business.js';
import {
  accountTaskDatabaseUnavailable,
  createEmployeeTaskDispatcher,
} from './employee-task-queue.js';
import { waitForPromptFact } from './prompt-observation.js';

const idleReconciliationMs = 5_000;
const nativeReconciliationMs = 1_000;
const receiptReconciliationMs = 2_000;
const promptReceiptWaitMs = 5_000;
const teamReturnRetryMinMs = 4_000;
const teamReturnRetryMaxMs = 120_000;

export function nextTeamReturnRetry(previousMs = 0) {
  return Math.min(
    teamReturnRetryMaxMs,
    Math.max(teamReturnRetryMinMs, previousMs * 2),
  );
}

function createTaskWake() {
  let revision = 0;
  let notify: (() => void) | undefined;
  return {
    snapshot: () => revision,
    pulse() {
      revision += 1;
      notify?.();
    },
    async wait(previous: number, ms: number | undefined, signal: AbortSignal) {
      signal.throwIfAborted();
      if (previous !== revision || (ms !== undefined && ms <= 0)) return;
      await new Promise<void>((resolve, reject) => {
        const finish = () => {
          clearTimeout(timer);
          abort[Symbol.dispose]();
          notify = undefined;
        };
        notify = () => {
          finish();
          resolve();
        };
        const timer =
          ms === undefined ? undefined : setTimeout(notify, ms).unref();
        const abort = addAbortListener(signal, () => {
          finish();
          reject(signal.reason);
        });
      });
    },
  };
}

const denied = () => new DataAccessError('authorization_denied');
const prompt = z.object({
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
});

type NativeTaskPorts = Omit<
  Parameters<typeof createEmployeeTaskDispatcher>[0],
  'host' | 'queue' | 'lifetime' | 'scheduleAuthority' | 'onUncertainDispatch'
>;

export function retryableAccountQueueConnection(error: unknown): boolean {
  if (postgresShortReadErrorCode(error)) return true;
  if (
    error instanceof AggregateError &&
    error.message === 'D_ENTRY_TASK_SETTLEMENT_FAILED'
  )
    return retryableAccountQueueConnection(error.errors[1]);
  if (
    !(error instanceof Error) ||
    !('code' in error) ||
    typeof error.code !== 'string'
  )
    return false;
  return (
    error.code.startsWith('08') ||
    [
      '57P01',
      '57P02',
      '57P03',
      'CONNECTION_CLOSED',
      'CONNECT_TIMEOUT',
      'ECONNRESET',
      'ECONNREFUSED',
      'EPIPE',
      'ETIMEDOUT',
    ].includes(error.code)
  );
}

function retryableAccountObservation(error: unknown): boolean {
  if (
    error instanceof AggregateError &&
    (error.message === 'D_ENTRY_TASK_OBSERVATION_FAILED' ||
      error.message === 'D_ENTRY_TASK_SETTLEMENT_FAILED')
  )
    return (
      error.errors.length > 0 && error.errors.every(retryableAccountObservation)
    );
  return (
    error instanceof DEntryAccountHostFenceError ||
    retryableAccountQueueConnection(error) ||
    accountTaskDatabaseUnavailable(error) ||
    ['55P03', '57014'].includes(databaseErrorCode(error) ?? '')
  );
}

export function promptAcceptanceRpcResult(
  receipt: {
    nativeAccepted: boolean;
    nativeNotAccepted?: true;
    state: string;
  },
  locator?: { taskId: string; requestId: string },
) {
  if (receipt.nativeAccepted)
    return { ok: true as const, value: { accepted: true as const } };
  if (receipt.state === 'cancelled')
    return {
      ok: false as const,
      error: {
        code: 'gateway/cancelled',
        message: 'ENTRY_TASK_CANCELLED',
        details: {},
      },
    };
  if (receipt.state === 'uncertain')
    return {
      ok: false as const,
      error: {
        code: 'gateway/unavailable',
        message:
          '暂时无法确认本次任务是否已开始，请在原会话的任务队列核对运行状态。',
        details: { state: 'uncertain', ...locator },
      },
    };
  if (receipt.state === 'failed')
    return {
      ok: false as const,
      error: {
        code: 'gateway/unavailable',
        message: receipt.nativeNotAccepted
          ? 'ENTRY_PROMPT_NOT_ACCEPTED'
          : 'ENTRY_ACTION_UNAVAILABLE',
        details: {},
      },
    };
  return undefined;
}

/** One dispatcher per authenticated A3 generation. The Guest supplies native
 * evidence and inbox operations. A5 uses the same writer for Run attribution. */
export function createAccountTaskRuntime(input: {
  host: DEntryAccountHostKey;
  lifetime: AbortSignal;
  store: DEntryAccountHostStore;
  ports: NativeTaskPorts;
  businessProof: AccountBusinessProof;
  onTaskWake?(taskId?: string): void;
  observeGoalWork?(signal: AbortSignal): Promise<void>;
  reconcilePendingSteers?(signal: AbortSignal): Promise<boolean>;
  steerQueued?(
    context: RequestContext,
    taskId: string,
    threadId: string,
    signal: AbortSignal,
  ): Promise<DEntryTaskSteer>;
  resolveTeamReturn?(
    delivery: DEntryTeamReturn,
    signal: AbortSignal,
  ): Promise<{
    text: string;
    grantEpoch: string;
    disclosedMemberIds: string[];
    confirmPreference: (signal: AbortSignal) => Promise<boolean>;
  } | null>;
  readTeamIntent?(
    binding: DEntryEmployeeSessionBinding,
    signal: AbortSignal,
  ): Promise<DEntryAdmittedTeamIntent>;
  authorizePrompt(
    context: RequestContext,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<DEntryEmployeeSessionBinding>;
}) {
  const closing = new AbortController();
  const lifetime = createLinkedAbortSignal([
    input.lifetime,
    closing.signal,
  ]).signal;
  const db = getDatabase();
  const queue = createDEntryTaskQueue(db, input.store, {
    requireCutover: true,
  });
  const business = createProductionDEntryBusiness({
    host: input.host,
    lifetime,
    session: input.ports.sessionNative,
    proof: input.businessProof,
    async assertHostCurrent(signal, tx) {
      signal.throwIfAborted();
      try {
        if (tx) await assertDEntryAccountHostWriter(tx, input.host, true);
        else await input.store.withWriter(input.host, async () => {});
      } catch (error) {
        if (error instanceof DEntryAccountHostFenceError) throw denied();
        throw error;
      }
      signal.throwIfAborted();
    },
    withHostWriter: (operation, signal) =>
      input.store.withModelIssueWriter(input.host, operation, signal),
  });
  const dispatcher = createEmployeeTaskDispatcher({
    ...input.ports,
    scheduleAuthority: business.scheduleAuthority,
    host: input.host,
    lifetime,
    queue,
    onUncertainDispatch(task, error) {
      // The durable attempt still holds its slot. Keep the dispatcher alive
      // to observe its receipt and process other eligible work.
      console.warn('[person-vm] account task dispatch unconfirmed', {
        executionId: task.id,
        code:
          error instanceof PersonVmError
            ? error.code
            : 'NATIVE_DISPATCH_FAILED',
      });
    },
  });
  const dispatchWake = createTaskWake();
  const observationWake = createTaskWake();
  const receiptWake = createTaskWake();
  const observationTickets = new Set<string>();
  const nativeReads = new Map<string, Promise<void>>();
  const nativeOffers = new Set<Promise<void>>();
  let accepting = true;
  const admissions = new Set<Promise<unknown>>();
  async function admit<T>(work: () => Promise<T>) {
    if (!accepting) throw Error('D_ENTRY_TASK_ADMISSION_CLOSED');
    lifetime.throwIfAborted();
    const pending = work();
    admissions.add(pending);
    try {
      return await pending;
    } finally {
      admissions.delete(pending);
    }
  }
  const offerErrors: { cause: unknown }[] = [];
  let fullObservationAt = 0;
  let writes = Promise.resolve();
  function commit<T>(operation: () => Promise<T>) {
    const current = writes.then(operation);
    writes = current.then(
      () => {},
      () => {},
    );
    return current;
  }
  function write<T>(operation: () => Promise<T>) {
    return commit(() => {
      lifetime.throwIfAborted();
      return operation();
    });
  }
  const goalWake = createTaskWake();
  const teamWake = createTaskWake();
  const teamRetries = new Map<
    string,
    { at: number; delayMs: number; memberIds: Set<string> }
  >();
  let teamAuthorityRevision = 0;
  function wakeTeamReturns(taskId?: string) {
    for (const [runId, retry] of teamRetries) {
      if (!taskId || runId === taskId || retry.memberIds.has(taskId))
        teamRetries.delete(runId);
    }
    teamWake.pulse();
  }
  type Wake = ReturnType<typeof createTaskWake>;
  const receipts = new Map<string, Set<Wake>>();
  function pulseReceipts(ticket?: string) {
    if (ticket) {
      for (const wake of receipts.get(ticket) ?? []) wake.pulse();
    } else {
      for (const waiters of receipts.values())
        for (const wake of waiters) wake.pulse();
    }
  }
  function observeTicket(ticket: string) {
    observationTickets.add(ticket);
    if (!nativeReads.has(ticket)) observationWake.pulse();
  }
  const dispatchLane = {
    commit,
    start(ticket: string, offer: () => Promise<void>) {
      const pending = Promise.resolve()
        .then(offer)
        .catch((cause: unknown) => {
          offerErrors.push({ cause });
        })
        .finally(() => {
          nativeOffers.delete(pending);
          observeTicket(ticket);
          dispatchWake.pulse();
        });
      nativeOffers.add(pending);
    },
  };

  const detachFeed = subscribeDEntryTaskWakeups(input.host.personId, {
    receive({ kind, taskId }) {
      if (taskId) input.onTaskWake?.(taskId);
      if (kind === 'goal') {
        goalWake.pulse();
        return;
      }
      if (kind === 'retry') {
        // A resume preflight failure can commit its own no-intake proof.
        // Keep the native reconciliation cadence instead of immediately
        // replaying the same failing preflight on its own notification.
        fullObservationAt = Math.min(
          fullObservationAt,
          performance.now() + nativeReconciliationMs,
        );
        observationWake.pulse();
      } else if (taskId && (kind === 'observe' || kind === 'receipt')) {
        observeTicket(taskId);
      }
      dispatchWake.pulse();
      if (kind === 'settled') {
        wakeTeamReturns(taskId);
        fullObservationAt = 0;
        observationWake.pulse();
      }
      if (kind === 'receipt' || kind === 'settled') pulseReceipts(taskId);
    },
    rescan() {
      input.onTaskWake?.();
      fullObservationAt = 0;
      observationWake.pulse();
      dispatchWake.pulse();
      goalWake.pulse();
      wakeTeamReturns();
      pulseReceipts();
    },
  });
  const releaseFeed = addAbortListener(lifetime, () => {
    void detachFeed().catch(() => {}); // Explicit close joins this promise.
  });
  const dispatchDone = (async () => {
    let connectionBackoff = 200;
    let databaseUnavailable = false;
    try {
      while (!lifetime.aborted) {
        let readingHint = false;
        try {
          // Snapshot before the read so a commit concurrent with an empty
          // scan cannot be lost between the database and the wait.
          const revision = dispatchWake.snapshot();
          const failure = offerErrors.shift();
          if (failure) throw failure.cause;
          const started = performance.now();
          readingHint = true;
          if (accountUpgradeAdmission.frozen) {
            // The receipt/terminal observer remains live independently.
            if (dispatcher.hasUnoffered())
              await write(() => dispatcher.settleUnoffered());
            await dispatchWake.wait(revision, 200, lifetime);
            continue;
          }
          const hint = await queue.readDispatchHint(input.host, lifetime);
          readingHint = false;
          let deadline =
            hint.retryAfterMs === null ? Infinity : started + hint.retryAfterMs;
          const progressed =
            (hint.recover &&
              (await write(() =>
                accountUpgradeAdmission.run(() =>
                  dispatcher.recoverOne(lifetime, observeTicket),
                ),
              ))) ||
            ((hint.dispatch || dispatcher.hasUnoffered()) &&
              (await accountUpgradeAdmission.run(() =>
                dispatcher.dispatchOne(
                  lifetime,
                  (next) => {
                    deadline = next;
                  },
                  dispatchLane,
                ),
              )));
          if (!progressed)
            await dispatchWake.wait(
              revision,
              Math.min(idleReconciliationMs, deadline - performance.now()),
              lifetime,
            );
          connectionBackoff = 200;
          databaseUnavailable = false;
        } catch (error) {
          // The A3/A4 attempt survives a connection failure. Keep this
          // generation's observer available to read the durable native ACK.
          if (retryableAccountQueueConnection(error)) {
            await delay(connectionBackoff, undefined, {
              signal: lifetime,
              ref: false,
            });
            connectionBackoff = Math.min(connectionBackoff * 2, 5_000);
            continue;
          }
          // An idle inspection owns the physical lease before dispatch. It
          // can withdraw without retiring this native generation.
          if (error instanceof DEntryAccountHostFenceError) {
            await delay(200, undefined, { signal: lifetime, ref: false });
            continue;
          }
          const code = databaseErrorCode(error);
          if (
            accountTaskDatabaseUnavailable(error) ||
            (readingHint && (code === '55P03' || code === '57014'))
          ) {
            if (!databaseUnavailable)
              console.warn('[person-vm] account task database unavailable', {
                code,
              });
            databaseUnavailable = true;
            // Renew neither quota nor native effects while PG is unavailable.
            // The next pass reads the durable attempt before dispatching.
            await delay(200, undefined, { signal: lifetime, ref: false });
            continue;
          }
          // The dispatcher has joined and settled this known denial.
          if (!(
            error instanceof DataAccessError &&
            error.code === 'authorization_denied'
          ))
            throw error;
          await assertDEntryCutoverOpen('account');
        }
      }
    } catch (error) {
      if (!lifetime.aborted) {
        closing.abort(error);
        throw error;
      }
    } finally {
      await Promise.all(nativeOffers);
    }
  })();

  // Native reads do not hold the serialized writer. Their checked settlements
  // rejoin the same dispatch order, including a native checkpoint resume.
  let nativeFailure: { cause: unknown } | undefined;
  function observeTask(taskId: string, observe: () => Promise<void>) {
    if (lifetime.aborted || nativeFailure || nativeReads.has(taskId)) return;
    const pending = observe()
      .catch((error: unknown) => {
        if (
          lifetime.aborted ||
          nativeFailure ||
          retryableAccountObservation(error)
        )
          return;
        // Keep the retirement boundary: join the reads already in progress.
        nativeFailure = { cause: error };
        observationWake.pulse();
      })
      .finally(() => {
        nativeReads.delete(taskId);
        if (observationTickets.has(taskId)) observationWake.pulse();
      });
    nativeReads.set(taskId, pending);
  }
  const nativeObservation = (async () => {
    try {
      while (!lifetime.aborted && !nativeFailure) {
        const revision = observationWake.snapshot();
        const full = fullObservationAt <= performance.now();
        const tickets = [...observationTickets].filter(
          (ticket) => !nativeReads.has(ticket),
        );
        for (const ticket of tickets) observationTickets.delete(ticket);
        if (full || tickets.length) {
          if (full) fullObservationAt = Infinity;
          try {
            const wanted = full ? undefined : tickets;
            let observing = (await queue.hasActiveAttemptHint(
              input.host,
              lifetime,
              wanted,
            ))
              ? await dispatcher.observeRunning(
                  lifetime,
                  wanted,
                  write,
                  (taskId, observe) => {
                    // A directed scan will read this ticket after the pending
                    // hint. A full scan may already hold an older DB snapshot.
                    if (!full || !observationTickets.has(taskId))
                      observeTask(taskId, observe);
                  },
                )
              : dispatcher.hasUnoffered();
            if (full && input.reconcilePendingSteers) {
              const pendingSteers =
                await input.reconcilePendingSteers(lifetime);
              observing = observing || pendingSteers;
            }
            if (full || observing)
              fullObservationAt = Math.min(
                fullObservationAt,
                performance.now() +
                  (observing ? nativeReconciliationMs : idleReconciliationMs),
              );
          } catch (error) {
            if (!retryableAccountObservation(error)) throw error;
            fullObservationAt = Math.min(
              fullObservationAt,
              performance.now() + nativeReconciliationMs,
            );
          }
        }
        await observationWake.wait(
          revision,
          fullObservationAt - performance.now(),
          lifetime,
        );
      }
    } catch (error) {
      if (!lifetime.aborted) {
        closing.abort(error);
        throw error;
      }
    } finally {
      await Promise.all(nativeReads.values());
    }
    if (nativeFailure) throw nativeFailure.cause;
  })();

  const receiptObservation = (async () => {
    try {
      while (!lifetime.aborted) {
        const pending = receipts.size > 0;
        await receiptWake.wait(
          receiptWake.snapshot(),
          pending ? receiptReconciliationMs : undefined,
          lifetime,
        );
        if (!pending || !receipts.size) continue;
        const tickets = [...receipts.keys()];
        try {
          const stillWaiting = await queue.readWaitingPromptIds(
            input.host,
            tickets,
          );
          for (const ticket of tickets)
            if (!stillWaiting.has(ticket)) pulseReceipts(ticket);
        } catch (error) {
          if (!retryableAccountObservation(error)) throw error;
          // Keep waits attached to their original ticket through a PG outage.
        }
      }
    } catch (error) {
      if (!lifetime.aborted) throw error;
    }
  })();
  const loops = [dispatchDone, nativeObservation, receiptObservation].map(
    (loop) =>
      loop.catch((error: unknown) => {
        closing.abort(error);
        throw error;
      }),
  );
  const done = Promise.allSettled(loops).then((outcomes) => {
    const failed = outcomes.find((outcome) => outcome.status === 'rejected');
    if (failed) throw failed.reason;
  });
  const joined = done.catch(() => {});

  const observeGoalWork = input.observeGoalWork;
  const goalObservation = (async () => {
    if (!observeGoalWork) return;
    while (!lifetime.aborted) {
      const revision = goalWake.snapshot();
      try {
        await observeGoalWork(lifetime);
      } catch (error) {
        if (
          !lifetime.aborted &&
          !(error instanceof DEntryAccountHostFenceError)
        )
          throw error;
      }
      if (!lifetime.aborted)
        await goalWake
          .wait(revision, nativeReconciliationMs, lifetime)
          .catch((error: unknown) => {
            if (!lifetime.aborted) throw error;
          });
    }
  })();
  void goalObservation.catch((error: unknown) => closing.abort(error));

  // Native journal reads for completed team turns do not hold up the account
  // dispatcher. Both the observer and its native reads belong to this Host.
  const resolveTeamReturn = input.resolveTeamReturn;
  const teamObservation = (async () => {
    if (!resolveTeamReturn) return;
    let authority:
      Awaited<ReturnType<typeof subscribeDEntryScopedChanges>> | undefined;
    let scanDelay = 0;
    function pending(error: unknown, leadRunId?: string) {
      if (!lifetime.aborted && !(error instanceof DEntryAccountHostFenceError))
        console.warn('[person-vm] team return pending', {
          stage: leadRunId ? 'resolve-or-enqueue' : 'read-ready',
          leadRunId,
          code: databaseErrorCode(error) ?? 'TEAM_RETURN_UNCONFIRMED',
        });
    }
    try {
      while (!lifetime.aborted) {
        const revision = teamWake.snapshot();
        const now = performance.now();
        const deferred = [...teamRetries].flatMap(([runId, retry]) => {
          if (now - retry.at > teamReturnRetryMaxMs) teamRetries.delete(runId);
          return retry.at > now ? [runId] : [];
        });
        using scan = createLinkedAbortSignal([lifetime], { timeoutMs: 1500 });
        const ready = await withDatabaseShortReadProjection(
          scan.signal,
          (sql) =>
            readDEntryTeamReturns(sql, input.host, undefined, {
              deferredRunIds: deferred,
              limit: 16,
            }),
          getDatabase(),
        ).catch((error: unknown) => {
          pending(error);
          return undefined;
        });
        scanDelay = ready ? 0 : nextTeamReturnRetry(scanDelay);
        // The shared authority feed is a wake hint. Neither it nor the task
        // feed proves the resulting report is authorized for delivery.
        if (!authority && ready?.[0]) {
          const lead = ready[0];
          authority = await subscribeDEntryScopedChanges(
            {
              ...input.host,
              workspaceId: lead.workspaceId,
              employeeInstanceId: lead.employeeInstanceId,
            },
            lead.loginSessionId,
            lifetime,
            (change) => {
              // Ordinary permit churn is not a change in report authority.
              if (change?.table === 'person_virtual_machines') return;
              teamAuthorityRevision++;
              wakeTeamReturns();
            },
            () => {
              authority = undefined;
            },
            undefined,
            false,
            true,
            scan.signal,
          ).catch((error: unknown) => {
            pending(error);
            return undefined;
          });
        }
        for (const delivery of ready ?? []) {
          lifetime.throwIfAborted();
          const before = teamAuthorityRevision;
          try {
            using signalLink = createLinkedAbortSignal([lifetime], {
              timeoutMs: 10_000,
            });
            const signal = signalLink.signal;
            const result = await resolveTeamReturn(delivery, signal);
            if (result)
              await queue.enqueueTeamReturn(
                input.host,
                delivery,
                result.text,
                result.grantEpoch,
                result.disclosedMemberIds,
                result.confirmPreference,
                signal,
              );
            else
              await queue.dismissTeamReturn(input.host, delivery.runId, signal);
            teamRetries.delete(delivery.runId);
          } catch (error) {
            pending(error, delivery.runId);
            if (before === teamAuthorityRevision) {
              const delayMs = nextTeamReturnRetry(
                teamRetries.get(delivery.runId)?.delayMs,
              );
              teamRetries.set(delivery.runId, {
                at: performance.now() + delayMs,
                delayMs,
                memberIds: new Set(delivery.members.map(({ id }) => id)),
              });
            }
          }
        }
        const remaining = [...teamRetries.values()]
          .map(({ at }) => at - performance.now())
          .filter((ms) => ms > 0);
        await teamWake.wait(
          revision,
          scanDelay || Math.min(idleReconciliationMs, ...remaining),
          lifetime,
        );
      }
    } catch (error) {
      if (!lifetime.aborted) throw error;
    } finally {
      authority?.close();
    }
  })();
  void teamObservation.catch((error: unknown) => closing.abort(error));

  function address(sessionId: string) {
    const { organizationId, personId, vmId } = input.host;
    return { organizationId, personId, vmId, nativeSessionId: sessionId };
  }

  return {
    done,
    revoked: lifetime,
    stopAdmission() {
      accepting = false;
    },
    async drainAdmissions(signal: AbortSignal) {
      accepting = false;
      await waitForPromptFact(Promise.allSettled([...admissions]), signal);
    },
    business,
    finish: (...args: Parameters<typeof dispatcher.finish>) =>
      write(() => dispatcher.finish(...args)),
    async enqueueDelegation(
      sessionId: string,
      command: DEntryTaskEnqueue,
      signal: AbortSignal,
      authorizeIssuer: NonNullable<
        Parameters<
          ReturnType<typeof createDEntryTaskQueue>['enqueueDelegation']
        >[4]
      >,
    ) {
      using active = createLinkedAbortSignal([signal, lifetime]);
      return await admit(() =>
        queue.enqueueDelegation(
          input.host,
          address(sessionId),
          command,
          active.signal,
          authorizeIssuer,
        ),
      );
    },
    async close(caller?: AbortSignal) {
      using cleanup = caller
        ? undefined
        : createLinkedAbortSignal([], { timeoutMs: 10_000 });
      const signal = caller ?? cleanup!.signal;
      accepting = false;
      closing.abort();
      releaseFeed[Symbol.dispose]();
      // Join the revoked dispatcher and observers before disposal.
      try {
        signal.throwIfAborted();
        const [, goal, team, feed] = await waitForPromptFact(
          Promise.allSettled([
            joined,
            goalObservation,
            teamObservation,
            detachFeed(),
          ]),
          signal,
        );
        await waitForPromptFact(Promise.allSettled([...admissions]), signal);
        await waitForPromptFact(writes, signal);
        signal.throwIfAborted();
        await waitForPromptFact(
          dispatcher.flushDelegationEvidence(signal),
          signal,
        );
        if (goal.status === 'rejected') throw goal.reason;
        if (team.status === 'rejected') throw team.reason;
        if (feed.status === 'rejected') throw feed.reason;
      } catch (cause) {
        throw new PersonVmError('CLEANUP_INCOMPLETE', { cause });
      }
    },
    async enqueueSchedule(
      sessionId: string,
      command: DEntryTaskEnqueue,
      signal: AbortSignal,
    ) {
      using operation = createLinkedAbortSignal([signal, lifetime]);
      const active = operation.signal;
      return await admit(() =>
        queue.enqueueSchedule(
          address(sessionId),
          command,
          (tx, binding, occurrenceId) =>
            business.scheduleAuthority.authorizeQueuedSchedule(
              tx,
              binding,
              occurrenceId,
              active,
            ),
          active,
        ),
      );
    },
    async steerQueued(
      context: RequestContext,
      taskId: string,
      threadId: string,
      signal: AbortSignal,
    ): Promise<DEntryTaskSteer> {
      const steer = input.steerQueued;
      if (!steer) throw denied();
      using activeLink = createLinkedAbortSignal([signal, lifetime]);
      return await admit(() =>
        steer(context, taskId, threadId, activeLink.signal),
      );
    },
    async prompt(
      context: RequestContext,
      envelope: string,
      signal: AbortSignal,
      options?: {
        lookup?: { taskId?: string };
        deadline?: number;
        draftTeam?: AccountAntCollabState;
        draftModel?: DEntryDraftModel;
      },
    ) {
      using activeLink = createLinkedAbortSignal([signal, lifetime]);
      const active = activeLink.signal;
      const message = clientRequestSchema.parse(JSON.parse(envelope));
      if (message.method !== 'session/prompt') throw denied();
      const args = options?.lookup
        ? z
            .object({ args: z.strictObject({ request: prompt.strict() }) })
            .parse(message.payload).args
        : parseDEntryNativeInvocation(
            message.method,
            message.payload,
            'http',
            active,
          ).payload.args;
      const request = z.object({ request: prompt }).parse(args).request;
      const target = address(request.sessionId);
      const { requestId } = request;
      let taskId = options?.lookup?.taskId;
      if (!options?.lookup) {
        const task = await admit(async () => {
          const binding = await input.authorizePrompt(
            context,
            request.sessionId,
            active,
          );
          if (
            binding.organizationId !== target.organizationId ||
            binding.personId !== target.personId ||
            binding.vmId !== target.vmId ||
            binding.nativeSessionId !== target.nativeSessionId ||
            binding.parentNativeSessionId !== null
          )
            throw denied();
          const submitted = DEntryTaskEnqueueSchema.parse({
            requestId,
            input: args,
          });
          const enqueue = (
            admittedTeamIntent?: DEntryAdmittedTeamIntent,
            replayOnly = false,
          ) =>
            queue.enqueuePrompt(context, target, submitted, active, undefined, {
              guardFirstPrompt: true,
              admittedTeamIntent,
              ...(replayOnly || options?.draftTeam || options?.draftModel
                ? {
                    draft: {
                      team: options?.draftTeam,
                      model: options?.draftModel,
                      replayOnly,
                    },
                  }
                : {}),
            });
          const read = input.readTeamIntent;
          if (!read) return enqueue();
          return withTeamTaskRootPreference(
            binding,
            'readback',
            active,
            async () => {
              // An original ticket does not depend on the current toggle.
              if (
                await queue.readPromptAcceptance(
                  context,
                  target,
                  undefined,
                  requestId,
                  active,
                )
              )
                return enqueue(undefined, true);
              return enqueue(await read(binding, active));
            },
          );
        }).catch((error: unknown) => {
          if (!(error instanceof DEntryDraftPromptConflict)) throw error;
        });
        if (!task)
          return Response.json({
            type: 'server-response',
            rpcId: message.rpcId,
            result: {
              ok: false,
              error: {
                code: 'gateway/unavailable',
                message: 'ENTRY_PROMPT_NOT_ACCEPTED',
                details: {},
              },
            },
          });
        if (task.unresolvedFirstPrompt)
          return Response.json({
            type: 'server-response',
            rpcId: message.rpcId,
            result: {
              ok: false,
              error: {
                code: 'gateway/unavailable',
                message: 'ENTRY_INITIAL_PROMPT_UNRESOLVED',
                details: task.originalRequestId
                  ? { requestId: task.originalRequestId }
                  : {},
              },
            },
          });
        taskId = task.id;
      }
      // A detached HTTP wait leaves the durable ticket for the owner. An
      // early commit is covered by the first read, later commits by the feed.
      const pending = () =>
        Response.json({ taskId, requestId }, { status: 202 });
      const availableMs = (options?.deadline ?? Infinity) - performance.now();
      if (availableMs <= 0) return pending();
      using receiptWait = createLinkedAbortSignal([active], {
        timeoutMs: Math.max(
          1,
          Math.min(promptReceiptWaitMs, Math.floor(availableMs)),
        ),
      });
      const checking = receiptWait.signal;
      const wake = createTaskWake();
      let waiters: Set<Wake> | undefined;
      function subscribe(id: string) {
        const firstWaiter = receipts.size === 0;
        const registered = receipts.get(id) ?? new Set<Wake>();
        receipts.set(id, registered);
        registered.add(wake);
        if (firstWaiter) receiptWake.pulse();
        return registered;
      }
      try {
        // A ticket just returned by enqueue is ours to subscribe to before
        // reading. Reconnect lookups first prove the caller's access to it.
        if (!options?.lookup && taskId) waiters = subscribe(taskId);
        for (;;) {
          checking.throwIfAborted();
          const revision = wake.snapshot();
          const receipt = await waitForPromptFact(
            queue.readPromptAcceptance(
              context,
              target,
              taskId,
              requestId,
              checking,
            ),
            checking,
          );
          checking.throwIfAborted();
          if (!receipt) return pending();
          taskId ??= receipt.taskId;
          if (!taskId) throw denied();
          const result = promptAcceptanceRpcResult(receipt, {
            taskId,
            requestId,
          });
          if (result)
            return Response.json({
              type: 'server-response',
              rpcId: message.rpcId,
              result,
            });
          if (!waiters) {
            waiters = subscribe(taskId);
            // Re-read after subscribing to cover an acceptance committed
            // between discovery of the task and registration of this waiter.
            continue;
          }
          await wake.wait(revision, undefined, checking);
        }
      } catch (error) {
        active.throwIfAborted();
        if (error !== checking.reason && !retryableAccountObservation(error))
          throw error;
        return pending();
      } finally {
        if (waiters && taskId) {
          waiters.delete(wake);
          if (waiters.size === 0) receipts.delete(taskId);
          if (receipts.size === 0) receiptWake.pulse();
        }
      }
    },
  };
}
