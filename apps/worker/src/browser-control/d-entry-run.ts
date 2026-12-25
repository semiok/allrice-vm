import { recordThreadDiagnostic } from '@allrice/database/thread-diagnostics';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  cancelDEntryBrowserRunBeforeStart,
  cloudStableId,
  createRuntimePolicyAdmission,
  finishDEntryBrowserRun,
  getDatabase,
  requestRuntimeActionApproval,
  reserveDEntryBrowserRun,
  retrySqlTransaction,
  runtimePolicyDigest,
  subscribeDEntryScopedChanges,
  subscribeDEntryTaskWakeups,
  withRetryableTransaction,
  type createDEntryBrowserRun,
} from '@allrice/database';
import {
  browserOriginAllowed,
  sidebarBrowserEnabled,
  type RuntimeOperationSignal,
} from '@allrice/contracts';
import { inFlightHeartbeat } from '../cloud-runner/service-diagnostics.js';
import { runManagedBrowserTask } from '../managed-browser.js';
import { journalDEntryBrowserStartCancellation } from './sidebar-recovery.js';
export async function dEntryBrowserApprovalClosed(
  db: ReturnType<typeof getDatabase>,
  operationId: string,
) {
  const [approval] = await db`select id from allrice_approval_requests
    where resource_id=${operationId} and resource_type='runtime_operation'
      and (status='rejected' or runtime_expires_at<=clock_timestamp()
        or runtime_revoked_at is not null)`;
  return Boolean(approval);
}

type BrowserOperation = Awaited<ReturnType<typeof createDEntryBrowserRun>>;
type Capacity = NonNullable<
  Awaited<ReturnType<typeof reserveDEntryBrowserRun>>
>;

/** Replay of an already-dispatched finite call cannot start a second Chromium.
 * The ledger grants one physical start; closure uses its private token. */
export function runDEntryBrowserOperation(
  op: BrowserOperation,
  signal: AbortSignal,
  db = getDatabase(),
  backend = runManagedBrowserTask,
  publication?: Pick<
    Parameters<
      typeof runDEntryBrowserPhysicalOperation<
        Awaited<ReturnType<typeof runManagedBrowserTask>>
      >
    >[3],
    'preparePublication' | 'publish'
  >,
) {
  return runDEntryBrowserPhysicalOperation(op, signal, db, {
    ...publication,
    run: async ({ capacity, signal, deadline, onStarting, onClosed }) => {
      const { args, profile } = capacity;
      return backend(
        {
          startUrl: args.url,
          allowedDomains: [new URL(args.url).hostname],
          steps: args.steps,
          captureScreenshot: args.captureScreenshot,
          maxCharacters: args.maxCharacters,
          navigationTimeoutMs: Math.max(1, deadline),
          signal,
        },
        {},
        {
          assertRequest: (url) => {
            signal.throwIfAborted();
            if (!browserOriginAllowed(url, profile))
              throw Error('BROWSER_ORIGIN_DENIED');
          },
          onStarting,
          onClosed,
        },
      );
    },
  });
}

export async function runDEntryBrowserPhysicalOperation<Result>(
  op: BrowserOperation,
  signal: AbortSignal,
  db: ReturnType<typeof getDatabase>,
  physical: {
    run(input: {
      capacity: Capacity;
      signal: AbortSignal;
      deadline: number;
      leaseToken: string;
      onStarting(): void;
      onClosed(): void;
      assertCurrent(): Promise<void>;
    }): Promise<Result>;
    preparePublication?(result: Result, signal: AbortSignal): Promise<void>;
    publish?: (
      result: Result,
      tx: Parameters<
        NonNullable<Parameters<typeof finishDEntryBrowserRun>[5]>
      >[0],
    ) => ReturnType<NonNullable<Parameters<typeof finishDEntryBrowserRun>[5]>>;
  },
) {
  const { binding } = op.snapshot;
  const { scope } = binding.task;
  const { operationId } = binding.attempt;
  const authorityLost = new AbortController();
  const lifetime = AbortSignal.any([
    signal,
    authorityLost.signal,
    AbortSignal.timeout(
      Math.max(1, Date.parse(op.claim.expiresAt) - Date.now()),
    ),
  ]);
  const stop = () => authorityLost.abort(Error('BROWSER_AUTHORITY_LOST'));
  const pending = new Set<Promise<void>>();
  const admit = createRuntimePolicyAdmission(op.ledger.policyOptions);
  const assertCurrent = inFlightHeartbeat(async () => {
    lifetime.throwIfAborted();
    await withRetryableTransaction(
      db,
      async (transaction) => {
        await transaction`set local lock_timeout='500ms'`;
        // Admission pins the root before the policy, grant and browser rows.
        await admit({ transaction, binding, phase: 'replay', now: new Date() });
        const [live] =
          await transaction`select id from allrice_runtime_operations
        where id=${operationId} and run_id=${binding.task.runId}
          and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
          and snapshot->'binding'=${transaction.json(binding)}
          and snapshot->>'cancelRequestId' is null
          and snapshot->>'status' in ('ready','waiting_user','dispatched','running')`;
        if (!live) throw Error('BROWSER_AUTHORITY_LOST');
      },
      {
        site: 'd-entry-browser-assert-current',
        retryLockTimeout: true,
        signal: lifetime,
      },
    );
    lifetime.throwIfAborted();
  });
  const cancel = (onlyUnleased = false) =>
    op.ledger.cancelDEntryOperation(
      scope,
      operationId,
      randomUUID(),
      undefined,
      {
        onlyUnleased,
      },
    );
  let subscription:
    Awaited<ReturnType<typeof subscribeDEntryScopedChanges>> | undefined;
  let unsubscribe: (() => Promise<void>) | undefined;
  let leaseAcquired = false;
  let startCleanupHandled = false;
  try {
    lifetime.throwIfAborted();
    subscription = await subscribeDEntryScopedChanges(
      op.claim.session,
      op.claim.loginSessionId,
      lifetime,
      () => {
        const current = assertCurrent().catch(stop);
        pending.add(current);
        void current.finally(() => pending.delete(current));
      },
      stop,
      op.claim.session.threadId,
      true,
      false,
      undefined,
      undefined,
      {
        grantId: binding.execution.grantId,
        targetId: binding.execution.targetId,
      },
    );
    if (op.snapshot.status === 'waiting_user')
      await requestRuntimeActionApproval(
        op.ledger.policyOptions,
        binding,
        undefined,
        db,
      );
    const lease = await (async () => {
      while (true) {
        lifetime.throwIfAborted();
        try {
          return await op.ledger.dispatch({
            scope,
            operationId,
            leaseOwner: op.workerId,
            leaseMs: 15_000,
          });
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !['approval_required', 'approval_invalid_or_stale'].includes(
              error.message,
            )
          )
            throw error;
          if (await dEntryBrowserApprovalClosed(db, operationId))
            throw Error('BROWSER_APPROVAL_CLOSED');
          await delay(250, undefined, { signal: lifetime });
        }
      }
    })();
    leaseAcquired = true;
    const receipt = {
      scope,
      operationId,
      leaseToken: lease.leaseToken,
      attempt: binding.attempt,
    };
    const started = await op.ledger
      .startOperation({
        ...receipt,
        receiptId: cloudStableId(operationId + ':start'),
      })
      .catch(async (error: unknown) => {
        startCleanupHandled = true;
        try {
          await cancelDEntryBrowserRunBeforeStart(op, lease.leaseToken, db);
        } catch (cleanupError) {
          await journalDEntryBrowserStartCancellation(
            op,
            lease.leaseToken,
          ).catch((journalError: unknown) => {
            throw new AggregateError(
              [error, cleanupError, journalError],
              'BROWSER_START_CANCELLATION_UNAVAILABLE',
            );
          });
        }
        throw error;
      });
    if (!started.mayExecute) throw Error('BROWSER_ATTEMPT_ALREADY_STARTED');
    let result: Result | undefined;
    let closed = true;
    let outcome: 'succeeded' | 'failed' | 'canceled' | 'unknown';
    const keepLease = inFlightHeartbeat(async () => {
      lifetime.throwIfAborted();
      await retrySqlTransaction(
        () => op.ledger.heartbeat({ ...receipt, leaseMs: 15_000 }),
        {
          site: 'd-entry-browser-heartbeat',
          retryLockTimeout: true,
          signal: lifetime,
        },
      );
    });
    const sidebar = sidebarBrowserEnabled();
    const monitor = setInterval(
      () => {
        const current = keepLease().catch(stop);
        pending.add(current);
        void current.finally(() => pending.delete(current));
      },
      sidebar ? 1_000 : 250,
    );
    monitor.unref();
    let changed = new AbortController();
    const wake = () => changed.abort();
    unsubscribe = sidebar
      ? subscribeDEntryTaskWakeups(op.claim.session.personId, {
          receive: wake,
          rescan: wake,
        })
      : undefined;
    try {
      let capacity;
      let quotaWaitSince: number | undefined;
      do {
        lifetime.throwIfAborted();
        changed = new AbortController();
        await keepLease();
        try {
          let full = false;
          capacity = await reserveDEntryBrowserRun(
            op,
            lease.leaseToken,
            db,
            () => {
              full = true;
            },
          );
          if (sidebar && full && quotaWaitSince === undefined) {
            quotaWaitSince = performance.now();
            recordThreadDiagnostic({
              key: operationId,
              scope: op.claim.session,
              source: 'browser',
              status: 'observed',
              code: 'BROWSER_QUOTA_WAIT',
            });
          }
        } catch (error) {
          if (
            !error ||
            typeof error !== 'object' ||
            !('code' in error) ||
            !['55P03', '40001'].includes(String(error.code))
          )
            throw error;
        }
        if (!capacity) {
          await delay(sidebar ? 2_000 : 300, undefined, {
            signal: AbortSignal.any([lifetime, changed.signal]),
          }).catch((error: unknown) => {
            if (!changed.signal.aborted) throw error;
          });
        }
      } while (!capacity);
      if (quotaWaitSince !== undefined) {
        recordThreadDiagnostic({
          key: operationId,
          scope: op.claim.session,
          source: 'browser',
          status: 'recovered',
          code: 'BROWSER_QUOTA_WAIT',
          durationMs: performance.now() - quotaWaitSince,
        });
      }
      const deadline = Date.parse(capacity.deadlineAt) - Date.now();
      const execution = AbortSignal.any([
        lifetime,
        AbortSignal.timeout(Math.max(1, deadline)),
      ]);
      result = await physical.run({
        capacity,
        signal: execution,
        deadline,
        leaseToken: lease.leaseToken,
        assertCurrent,
        onStarting: () => {
          closed = false;
        },
        onClosed: () => {
          closed = true;
        },
      });
      if (!closed) throw Error('BROWSER_CLOSE_UNCONFIRMED');
      await physical.preparePublication?.(result, execution);
      await op.ledger.heartbeat({ ...receipt, leaseMs: 15_000 });
      execution.throwIfAborted();
      outcome = 'succeeded';
    } catch (error) {
      outcome = closed ? (lifetime.aborted ? 'canceled' : 'failed') : 'unknown';
      if (sidebar && outcome !== 'canceled') {
        recordThreadDiagnostic({
          key: operationId,
          scope: op.claim.session,
          source: 'browser',
          status: outcome,
          code:
            error instanceof Error && error.message === 'BROWSER_LOGIN_REQUIRED'
              ? 'BROWSER_LOGIN_REQUIRED'
              : 'BROWSER_START_FAILED',
        });
      }
    } finally {
      clearInterval(monitor);
      subscription.close();
      await Promise.all(pending);
    }
    if (outcome === 'succeeded' && lifetime.aborted) outcome = 'canceled';
    if (outcome === 'canceled') await cancel();
    const evidence = {
      id: cloudStableId(operationId + ':browser-evidence'),
      recordedAt: new Date().toISOString(),
      digest: runtimePolicyDigest({ outcome, closed }),
    };
    const event: RuntimeOperationSignal =
      outcome === 'unknown'
        ? { type: 'operation.uncertain', reason: 'receipt_missing' }
        : outcome === 'canceled'
          ? { type: 'operation.stopped', effects: 'none', evidence }
          : {
              type: 'operation.outcome',
              result: { status: outcome, effects: 'none', evidence },
            };
    const sealed = {
      ...receipt,
      receiptId: cloudStableId(operationId + ':browser-outcome'),
      signal: event,
      evidence: { physicallyStopped: closed, outcome },
    };
    const recorded = await finishDEntryBrowserRun(
      op,
      lease.leaseToken,
      outcome,
      sealed,
      db,
      result !== undefined && physical.publish
        ? (tx) => physical.publish!(result!, tx)
        : undefined,
    );
    if (
      recorded.disposition !== 'applied' ||
      outcome !== 'succeeded' ||
      recorded.snapshot.status !== 'succeeded'
    )
      return {
        operationId,
        status: recorded.snapshot.status,
        physicallyStopped: closed,
      };
    lifetime.throwIfAborted();
    return {
      operationId,
      status: 'succeeded' as const,
      physicallyStopped: true,
      result,
    };
  } catch (error) {
    // Before dispatch returns, only an unleased operation can be settled here.
    if (!startCleanupHandled && (!leaseAcquired || lifetime.aborted))
      await cancel(!leaseAcquired);
    throw error;
  } finally {
    subscription?.close();
    await Promise.all(pending);
    await unsubscribe?.();
  }
}
