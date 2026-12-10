import { addAbortListener } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { sameDEntryIdentity } from '@allrice/contracts';
import type {
  createDEntryAuthorityFeed,
  readPersonVmDiskPreparationRoster,
  readPersonVmDiskPreparationTarget,
} from '@allrice/database';
import {
  createLinkedAbortSignal,
  PersonVmError,
  type DiskPoolRefill,
  type PersonVmDiskPreparationPort,
  type PersonVmDiskPreparationTarget,
} from '@allrice/person-vm';

const pageSize = 16;
const scanMs = 15_000;
const minimumSweepSpacingMs = 1_000;
const initialRetryMs = 1_000;
const maxRetryMs = 30_000;
const eligibilityTables = new Set([
  'allrice_settings',
  'allrice_users',
  'allrice_memberships',
  'allrice_organizations',
  'allrice_workspaces',
  'allrice_employee_instances',
  'allrice_employee_assignments',
  'allrice_employees',
  'allrice_platform_employee_tenant_assignments',
  'allrice_employee_version_sources',
  'allrice_platform_employee_revisions',
]);

type Feed = Pick<
  ReturnType<typeof createDEntryAuthorityFeed>,
  'subscribe' | 'close'
>;
type PreparationEvent =
  | 'capacity-deferred'
  | 'organization-conflict'
  | 'predecessor-unverified'
  | 'version-source-unverified'
  | 'cleanup-incomplete'
  | 'prepare-failed'
  | 'source-unavailable';
type Retry = { failures: number; notBefore: number };

function matchesTarget(
  previous: PersonVmDiskPreparationTarget,
  current: PersonVmDiskPreparationTarget | null,
) {
  return (
    current !== null &&
    current.policyRevision === previous.policyRevision &&
    current.platformRevisionId === previous.platformRevisionId &&
    sameDEntryIdentity(
      { ...current, threadId: null },
      { ...previous, threadId: null },
    )
  );
}

function vmError<Code extends PersonVmError['code']>(
  error: unknown,
  code: Code,
): error is PersonVmError & { code: Code } {
  return error instanceof PersonVmError && error.code === code;
}

export class ProductionAccountDiskPoolPauseFailed extends PersonVmError {
  constructor(cause: unknown) {
    super('CLEANUP_INCOMPLETE', { cause });
  }
}

/** Stock for the first account open is anonymous. Refill needs no employee
 * roster, personal lease, or authority LISTEN connection. */
export function startProductionAccountDiskPoolRefill(input: {
  lifetime: AbortSignal;
  refill(signal: AbortSignal): Promise<DiskPoolRefill>;
  inForeground(
    work: () => Promise<DiskPoolRefill>,
    options?: { skipCooldown?: boolean },
  ): Promise<DiskPoolRefill>;
  checkRefillSettled(signal: AbortSignal): Promise<boolean>;
  observe(event: 'prepare-failed' | 'cleanup-incomplete'): void;
}) {
  const stop = new AbortController();
  const signal = AbortSignal.any([input.lifetime, stop.signal]);
  let paused = false;
  let requested = true;
  let wake: (() => void) | undefined;
  let current: Promise<DiskPoolRefill> | undefined;
  let failedClose: { error: unknown } | undefined;
  let unverifiedProbe: AbortSignal | undefined;
  let pendingPause: { task: Promise<void>; finished: AbortSignal } | undefined;
  async function waitForPause(finished: AbortSignal, wait: AbortSignal) {
    wait.throwIfAborted();
    if (!finished.aborted) {
      await new Promise<void>((resolve) => {
        const done = addAbortListener(finished, finish);
        const abort = addAbortListener(wait, finish);
        function finish() {
          done[Symbol.dispose]();
          abort[Symbol.dispose]();
          resolve();
        }
      });
    }
    wait.throwIfAborted();
  }
  function assertCleanupConfirmed() {
    if (failedClose) throw failedClose.error;
  }
  async function refill() {
    try {
      return await input.refill(signal);
    } catch (error) {
      if (
        signal.aborted &&
        (error === signal.reason ||
          (error instanceof Error &&
            error.name === 'AbortError' &&
            error.cause === signal.reason))
      )
        return 'settled' as const;
      if (signal.aborted || vmError(error, 'CLEANUP_INCOMPLETE')) {
        failedClose = { error };
        throw error;
      }
      input.observe('prepare-failed');
      return 'retry' as const;
    }
  }
  async function park(timeout?: number) {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        wake = undefined;
        if (timer) clearTimeout(timer);
        abort[Symbol.dispose]();
        resolve();
      };
      const abort = addAbortListener(signal, finish);
      const timer =
        timeout === undefined ? undefined : setTimeout(finish, timeout).unref();
      wake = finish;
    });
  }
  function requestRefill() {
    requested = true;
    wake?.();
  }
  const work = (async () => {
    while (!signal.aborted && !failedClose) {
      // Reopening foreground work cannot reopen refill while a probe owns
      // its SQL session or while the last stock observation is unconfirmed.
      if (paused || pendingPause || unverifiedProbe || !requested) {
        await park();
        continue;
      }
      requested = false;
      current = refill();
      let result: DiskPoolRefill;
      try {
        result = await current;
      } finally {
        current = undefined;
      }
      if (result === 'settled') continue;
      if (result === 'retry' && !requested && !paused) await park(scanMs);
      requested = true;
    }
  })();
  void work.catch(() => input.observe('cleanup-incomplete'));
  return {
    async pause(wait: AbortSignal, options?: { skipCooldown?: boolean }) {
      wait.throwIfAborted();
      paused = true;
      wake?.();
      // Only the pending probe owns work. An expired retry stops listening
      // without appending another operation behind that probe.
      while (pendingPause) await waitForPause(pendingPause.finished, wait);
      assertCleanupConfirmed();
      signal.throwIfAborted();
      const refill = current;
      const finished = new AbortController();
      unverifiedProbe = finished.signal;
      const settling = (async () => {
        // Yield at the same checkpoints as a first account open. Keep this
        // request alive through detach and ledger settlement, even if the
        // maintenance caller times out. Aborting APFS create after the key
        // write could leave a disk without the receipt needed to retire it.
        // Maintenance pause always bypasses user cooldown (Opus P1-6).
        if (refill)
          await input.inForeground(() => refill, {
            skipCooldown: options?.skipCooldown ?? true,
          });
        wait.throwIfAborted();
        assertCleanupConfirmed();
        const settled = await input
          .checkRefillSettled(wait)
          .catch((error: unknown) => {
            if (
              vmError(error, 'CLEANUP_INCOMPLETE') &&
              !(wait.aborted && error === wait.reason)
            ) {
              failedClose = { error };
            }
            throw error;
          });
        if (!settled) throw new PersonVmError('CLEANUP_INCOMPLETE');
      })().finally(() => {
        pendingPause = undefined;
        finished.abort();
      });
      pendingPause = { task: settling, finished: finished.signal };
      void settling.catch(() => {});
      await waitForPause(finished.signal, wait);
      await settling;
      wait.throwIfAborted();
      if (unverifiedProbe === finished.signal) {
        unverifiedProbe = undefined;
        wake?.();
      }
    },
    requestRefill,
    resume() {
      paused = false;
      requestRefill();
    },
    async close() {
      stop.abort();
      const [refill] = await Promise.allSettled([work, pendingPause?.task]);
      if (refill.status === 'rejected') throw refill.reason;
      assertCleanupConfirmed();
    },
  };
}

/** The Host owns this scanner. Its only mutating dependency is the offline
 * disk port, which must acquire the existing per-person physical lease. */
export function startProductionDiskPreprovision(input: {
  lifetime: AbortSignal;
  openFeed(): Feed;
  readRoster: typeof readPersonVmDiskPreparationRoster;
  readTarget: typeof readPersonVmDiskPreparationTarget;
  foregroundBusy(personId: string, signal: AbortSignal): Promise<boolean>;
  refill?(signal: AbortSignal): Promise<void>;
  availableBytes(signal: AbortSignal): Promise<bigint>;
  minimumFreeBytes: number;
  reserveBytes: number;
  port: PersonVmDiskPreparationPort;
  observe(event: PreparationEvent): void;
}) {
  const closing = new AbortController();
  const lifetime = AbortSignal.any([input.lifetime, closing.signal]);
  const retry = new Map<string, Retry>();
  const minimumFree =
    BigInt(input.minimumFreeBytes) + BigInt(input.reserveBytes);
  const lowCapacity = Error('DISK_PREPARATION_CAPACITY_UNAVAILABLE');

  function defer(personId: string, failed: boolean) {
    const failures = failed
      ? Math.min((retry.get(personId)?.failures ?? 0) + 1, 6)
      : 0;
    const delay = failed
      ? Math.min(initialRetryMs * 2 ** (failures - 1), maxRetryMs)
      : scanMs;
    retry.set(personId, {
      failures,
      notBefore:
        performance.now() + delay + Math.floor(Math.random() * initialRetryMs),
    });
  }

  async function scan(feed: Feed) {
    const disconnected = new AbortController();
    using subscription = createLinkedAbortSignal([
      lifetime,
      disconnected.signal,
    ]);
    const signal = subscription.signal;
    let waiting: AbortController | undefined;
    let attempt: { personId: string; recheck(): void } | undefined;
    let hinted = false;
    let nextSweep = 0;
    let qualificationCleanupFailure: PersonVmError | undefined;
    using starting = createLinkedAbortSignal([signal], { timeoutMs: 6_000 });
    const startup = starting.signal;
    startup.throwIfAborted();
    // pg can leave connect() pending after an early end(). On abort let
    // the owner join feed.close(), which closes the socket and seals admission.
    let stopSetup!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      stopSetup = () => reject(startup.reason);
    });
    startup.addEventListener('abort', stopSetup, { once: true });
    const unsubscribe = await Promise.race([
      feed.subscribe(
        {
          changed(change) {
            // The admission feed also echoes our own physical lease updates.
            // Existing physical lease and admission guards belong to the port.
            if (!eligibilityTables.has(change.table)) return;
            const personId =
              change.personId ??
              (change.table === 'allrice_users' ? change.id : null);
            if (!personId || attempt?.personId === personId) attempt?.recheck();
            hinted = true;
            waiting?.abort();
          },
          lost: (error) => disconnected.abort(error),
        },
        startup,
      ),
      cancelled,
    ]).finally(() => startup.removeEventListener('abort', stopSetup));
    startup.throwIfAborted();

    async function readSource<T>(active: AbortSignal, read: () => Promise<T>) {
      try {
        return await read();
      } catch (error) {
        if (vmError(error, 'CLEANUP_INCOMPLETE')) {
          // A recheck can still be joining its SQL connection after the
          // feed or caller aborts. That abort cannot certify socket closure.
          qualificationCleanupFailure ??= error;
          disconnected.abort(error);
        } else if (
          !active.aborted &&
          !vmError(error, 'ORGANIZATION_CONFLICT')
        ) {
          disconnected.abort(error);
        }
        throw error;
      }
    }

    async function prepare(personId: string) {
      if ((retry.get(personId)?.notBefore ?? 0) > performance.now()) return;
      const cancel = new AbortController();
      using preparation = createLinkedAbortSignal([signal, cancel.signal]);
      const active = preparation.signal;
      let rechecking: Promise<void> | undefined;
      let recheckRequested = false;
      const guards = new Set<Promise<void>>();
      const trackGuard = (check: () => Promise<void>) => () => {
        const pending = check();
        guards.add(pending);
        const settled = () => guards.delete(pending);
        void pending.then(settled, settled);
        return pending;
      };
      try {
        const readTarget = async () => {
          const result = await readSource(active, () =>
            input.readTarget(personId, active),
          );
          active.throwIfAborted();
          if (result === 'version-source-unverified') {
            input.observe(result);
            defer(personId, true);
            cancel.abort(Error('DISK_PREPARATION_AUTHORITY_CHANGED'));
            throw active.reason;
          }
          return result;
        };
        const target = await readTarget();
        active.throwIfAborted();
        if (!target) {
          retry.delete(personId);
          return;
        }
        const busy = await readSource(active, () =>
          input.foregroundBusy(personId, active),
        );
        active.throwIfAborted();
        if (busy) {
          defer(personId, false);
          return;
        }
        const assertCurrent = async () => {
          active.throwIfAborted();
          const current = await readTarget();
          active.throwIfAborted();
          if (!matchesTarget(target, current)) {
            cancel.abort(Error('DISK_PREPARATION_AUTHORITY_CHANGED'));
            active.throwIfAborted();
          }
        };
        const assertCapacity = async () => {
          active.throwIfAborted();
          const available = await input.availableBytes(active);
          active.throwIfAborted();
          if (available < minimumFree) throw lowCapacity;
        };
        attempt = {
          personId,
          recheck() {
            recheckRequested = true;
            rechecking ??= Promise.resolve().then(async () => {
              try {
                while (recheckRequested && !active.aborted) {
                  recheckRequested = false;
                  await assertCurrent();
                }
              } catch (error) {
                if (!active.aborted) cancel.abort(error);
              } finally {
                rechecking = undefined;
              }
            });
          },
        };
        await assertCapacity();
        await assertCurrent();
        active.throwIfAborted();
        const outcome = await input.port.prepare(target, {
          signal: active,
          assertCurrent: trackGuard(assertCurrent),
          assertCapacity: trackGuard(assertCapacity),
        });
        active.throwIfAborted();
        if (outcome === 'predecessor-unverified') input.observe(outcome);
        defer(personId, outcome === 'predecessor-unverified');
      } catch (error) {
        if (vmError(error, 'CLEANUP_INCOMPLETE')) throw error;
        if (signal.aborted) throw signal.reason;
        if (!active.aborted) {
          input.observe(
            error === lowCapacity
              ? 'capacity-deferred'
              : vmError(error, 'ORGANIZATION_CONFLICT')
                ? 'organization-conflict'
                : 'prepare-failed',
          );
          defer(personId, true);
        }
      } finally {
        cancel.abort();
        attempt = undefined;
        await rechecking;
        await Promise.allSettled(guards);
      }
    }

    try {
      while (!signal.aborted) {
        const delay = nextSweep - performance.now();
        if (delay > 0) await sleep(delay, undefined, { signal, ref: false });
        signal.throwIfAborted();
        hinted = false;
        try {
          await input.refill?.(signal);
        } catch (error) {
          if (signal.aborted || vmError(error, 'CLEANUP_INCOMPLETE'))
            throw error;
          input.observe('prepare-failed');
        }
        const seen = new Set<string>();
        const roster = await input.readRoster(signal);
        signal.throwIfAborted();
        let offset: number | null = 0;
        do {
          const page = roster.page(offset, pageSize);
          for (const personId of page.personIds) {
            signal.throwIfAborted();
            seen.add(personId);
            await prepare(personId);
          }
          offset = page.nextOffset;
          if (offset !== null)
            await sleep(0, undefined, { signal, ref: false });
        } while (offset !== null);
        for (const personId of retry.keys()) {
          if (!seen.has(personId)) retry.delete(personId);
        }
        nextSweep = performance.now() + minimumSweepSpacingMs;
        if (hinted) continue;
        waiting = new AbortController();
        try {
          using sleepScope = createLinkedAbortSignal([signal, waiting.signal]);
          await sleep(scanMs, undefined, {
            signal: sleepScope.signal,
            ref: false,
          });
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          if (!waiting.signal.aborted) throw error;
        } finally {
          waiting = undefined;
        }
      }
      signal.throwIfAborted();
    } catch (error) {
      throw qualificationCleanupFailure ?? error;
    } finally {
      unsubscribe();
    }
  }

  const work = (async () => {
    while (!lifetime.aborted) {
      let feed: Feed | undefined;
      let cleanupFailure: PersonVmError | undefined;
      let sourceFailed = false;
      try {
        feed = input.openFeed();
        await scan(feed);
      } catch (error) {
        if (vmError(error, 'CLEANUP_INCOMPLETE')) cleanupFailure = error;
        else sourceFailed = true;
      }
      // A feed that cannot be closed must not be replaced by an extra owner.
      try {
        await feed?.close();
      } catch (error) {
        if (cleanupFailure)
          throw new AggregateError(
            [cleanupFailure, error],
            'DISK_PREPARATION_CLOSE_INCOMPLETE',
          );
        throw error;
      }
      if (cleanupFailure) throw cleanupFailure;
      if (!lifetime.aborted && sourceFailed)
        input.observe('source-unavailable');
      if (!lifetime.aborted)
        await sleep(initialRetryMs, undefined, {
          signal: lifetime,
          ref: false,
        }).catch((error: unknown) => {
          if (!lifetime.aborted) throw error;
        });
    }
  })();
  void work.catch(() => input.observe('cleanup-incomplete'));

  return {
    close() {
      closing.abort();
      return work;
    },
  };
}
