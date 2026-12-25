import { recordThreadDiagnostic } from '@allrice/database/thread-diagnostics';
import { createPersonVmStartupTimingScope } from '@allrice/person-vm';
import { dEntryStartupTiming } from '../d-entry/startup-timing.js';
import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { sameDEntryAccountHost, UuidSchema } from '@allrice/contracts';
import type { createAccountUpgradeActivity } from './host-lifecycle/account-upgrade-drain.js';
import {
  accountScheduleWakeRef,
  assertDEntryCutoverOpen,
  readAccountScheduleWakeRoster,
  createPostgresNativeScheduleObservationLedger,
  createPostgresPersonVmScheduledWakeStore,
  readCompletePersonVmWakeRoster,
  withBoundedPersonVmWakeAuthorityRead,
  readPersonNativeWebRosterInTransaction,
  readPersonVmWakeRoster,
  getDatabase,
  type ScheduledWakeClaim,
} from '@allrice/database';
import {
  PersonVmError,
  PersonVmUpgradeBlocked,
  sameVmBinding,
  type PersonVmIdleStopRequest,
  type PersonVmBinding,
  type PersonVmScheduledIdleAuthority,
  type PersonVmService,
  type PersonVmWebRoster,
} from '@allrice/person-vm';
import type {
  AssignedNativeWebCatalog,
  createAssignedNativeWebStartup,
} from '../native-web/composition.js';
import {
  readNativeScheduleObservations,
  type NativeScheduleObservationBatch,
} from '../native-schedule-observation.js';
import {
  createPersonVmScheduledWake,
  DEFAULT_SCHEDULE_WAKE_LEAD_MS,
  type PrepareStopWithWakeResult,
} from './scheduled-wake.js';

type WakeOptions = Parameters<typeof createPersonVmScheduledWake>[0];
type CapturedProfile = Awaited<
  ReturnType<WakeOptions['capture']>
>['profiles'][number];

export type PersonVmWakePreparation = PersonVmIdleStopRequest;

/** Internal authorization and retained startup, independent of login. */
export type ProductionScheduledWakeSource = Readonly<{
  leadMs?: number;
  assertDeliverable(
    preparation: PersonVmWakePreparation,
    profiles: readonly Readonly<{
      origin: CapturedProfile['origin'];
      batch: NativeScheduleObservationBatch;
    }>[],
    signal: AbortSignal,
  ): Promise<void>;
  start: WakeOptions['start'];
}>;

type WakeStore = ReturnType<typeof createPostgresPersonVmScheduledWakeStore>;
function claimAuthority(
  store: WakeStore,
  claim: ScheduledWakeClaim,
  assertClaim: () => Promise<boolean>,
): Parameters<PersonVmService['startRetainedForSchedule']>[2] {
  return {
    async readStartup(active, transaction) {
      active.throwIfAborted();
      const read = async () =>
        transaction || (await assertClaim())
          ? store.readClaimStartup(claim, transaction)
          : null;
      const startup = await read().catch((cause) => {
        throw new PersonVmError('RUNTIME_NOT_READY', { cause });
      });
      active.throwIfAborted();
      if (!startup) throw new PersonVmError('AUTHORIZATION_DENIED');
      return startup;
    },
    async withCurrentAuthority(digest, active, work, transaction) {
      active.throwIfAborted();
      const completed = await store.withClaimAuthority(
        claim,
        active,
        async (startup, dispatchSignal) => {
          if (startup.digest !== digest)
            throw new PersonVmError('AUTHORIZATION_DENIED');
          return { result: await work(dispatchSignal) };
        },
        transaction,
      );
      if (!completed) throw new PersonVmError('AUTHORIZATION_DENIED');
      return completed.result;
    },
  };
}

export function createProductionRetainedWake(
  store: WakeStore,
): NonNullable<
  ConstructorParameters<typeof PersonVmService>[0]['retainedWake']
> {
  return {
    read: store.readRetainedWake,
    async claim(binding, digest, ownerToken, signal, withTransaction) {
      const claim = await store.claimRetainedWake(
        binding,
        digest,
        ownerToken,
        signal,
        withTransaction,
      );
      return {
        ...claimAuthority(store, claim, () => store.isCurrent(claim)),
        async finish(result, transaction) {
          if (result === 'not-started') {
            await store.releaseUnusedClaim(claim, transaction);
            return;
          }
          const settled = await store.settle(
            claim,
            result === 'ready'
              ? { state: 'ready' }
              : { state: 'unknown', reason: 'START_UNCONFIRMED' },
            transaction,
          );
          if (result === 'ready' && !settled)
            throw new PersonVmError('LEASE_LOST');
        },
      };
    },
  };
}

export function createProductionScheduledWakeSource(
  vm: Pick<PersonVmService, 'startRetainedForSchedule'>,
  employeeMaxRunning: number,
  db = getDatabase(),
  lane: 'account' | 'legacy' = 'legacy',
): ProductionScheduledWakeSource {
  const store = createPostgresPersonVmScheduledWakeStore(db, lane);
  return {
    async assertDeliverable({ binding }, profiles, signal) {
      signal.throwIfAborted();
      const scheduledEmployees = profiles.filter(({ batch }) =>
        batch.items.some(({ status }) => status === 'active'),
      ).length;
      await db.begin(
        'isolation level repeatable read read only',
        async (tx) => {
          const roster = await readPersonVmWakeRoster(
            tx,
            binding,
            profiles.map(({ origin }) => origin),
          );
          if (!roster) throw new PersonVmError('AUTHORIZATION_DENIED');
          const [physical] = await tx<
            { verified_web_slot_capacity: number | null }[]
          >`
            select verified_web_slot_capacity from person_virtual_machines
            where person_id=${binding.personId} and organization_id=${binding.organizationId}
              and vm_id=${binding.vmId} and instance_id=${binding.instanceId}
              and lease_epoch=${binding.leaseEpoch} and phase='running'`;
          if (
            !physical?.verified_web_slot_capacity ||
            scheduledEmployees >
              Math.min(employeeMaxRunning, physical.verified_web_slot_capacity)
          )
            throw new PersonVmError('RUNTIME_NOT_READY');
        },
      );
      signal.throwIfAborted();
    },
    async start(claim, assertClaim, signal) {
      const timing = dEntryStartupTiming('scheduled-wake', (report) => {
        recordThreadDiagnostic({
          key: claim.claimId,
          scope: claim,
          source: 'startup',
          status: report.outcome === 'ready' ? 'observed' : 'failed',
          code:
            report.outcome === 'ready'
              ? 'STARTUP_READY'
              : (report.failureCode ?? 'STARTUP_FAILED'),
          durationMs: report.elapsedMs,
          phases: report.phases,
        });
      });
      const scope = createPersonVmStartupTimingScope(timing.observePersonVm);
      try {
        await scope.run(() =>
          vm.startRetainedForSchedule(
            claim,
            claim.claimId,
            claimAuthority(store, claim, assertClaim),
            signal,
          ),
        );
        timing.ready();
        return 'ready';
      } catch (error) {
        if (!signal.aborted) timing.fail('start', error);
        if (error instanceof PersonVmError) {
          if (error.code === 'AUTHORIZATION_DENIED') return 'denied';
          if (error.code === 'LEASE_LOST') return 'stale';
          if (
            error.code === 'LEASE_CONFLICT' ||
            error.code === 'RUNTIME_NOT_READY'
          )
            return 'not-started';
        }
        return 'unknown';
      } finally {
        scope.close();
      }
    },
  };
}

function receiptId(planId: string, employeeInstanceId: string) {
  const bytes = createHash('sha256')
    .update('person-vm-scheduled-wake\0')
    .update(planId.toLowerCase() + employeeInstanceId.toLowerCase())
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

export function createProductionScheduledWake(input: {
  startup: Pick<
    ReturnType<typeof createAssignedNativeWebStartup>,
    'activityCatalogs'
  >;
  database: ReturnType<typeof getDatabase>;
  /** Without an existing coverage window for a newly opened owner, keep
   * future reminders on the running VM rather than staging a new wake plan. */
  openedActivityOwnerForStop?(binding: PersonVmBinding): boolean;
  source: ProductionScheduledWakeSource;
  lifetime: AbortSignal;
  admissionOpen?: () => boolean;
  minimumLeadMs?: number;
  account?: Pick<ReturnType<typeof createAccountUpgradeActivity>, 'observe'>;
}) {
  const stopped = new AbortController();
  const lifetime = AbortSignal.any([input.lifetime, stopped.signal]);
  const pending = new Set<Promise<unknown>>();
  const lane = input.account ? 'account' : 'legacy';
  const store = createPostgresPersonVmScheduledWakeStore(input.database, lane);
  const ledger = createPostgresNativeScheduleObservationLedger(input.database);
  let runner: Promise<void> | undefined;
  let tick: Promise<boolean> | undefined;
  let lastCompletedTick: number | undefined;
  let paused = false;
  let closing: Promise<void> | undefined;

  function recoveryReadyForMs() {
    if (lifetime.aborted || paused || lastCompletedTick === undefined) return 0;
    return Math.max(
      0,
      Math.floor(15_000 - (performance.now() - lastCompletedTick)),
    );
  }

  const sourceLeadMs = input.source.leadMs ?? DEFAULT_SCHEDULE_WAKE_LEAD_MS;
  if (!Number.isSafeInteger(sourceLeadMs) || sourceLeadMs < 0)
    throw new RangeError('SCHEDULE_WAKE_LEAD_INVALID');

  function options(capture: WakeOptions['capture']) {
    return {
      store,
      ledger,
      capture,
      start: input.source.start,
      leadMs: Math.max(input.minimumLeadMs ?? 0, sourceLeadMs),
    };
  }
  const wake = createPersonVmScheduledWake(
    options(async () => {
      throw new PersonVmError('AUTHORIZATION_DENIED');
    }),
  );

  async function prepare(
    request: PersonVmWakePreparation,
    signal: AbortSignal,
    captureFingerprints?: (ordered: readonly string[]) => void,
  ): Promise<PrepareStopWithWakeResult> {
    const { binding } = request;
    const context = 'context' in request ? request.context : undefined;
    const requestId =
      'context' in request ? request.context.requestId : request.requestId;
    if (
      (context &&
        (context.actor.type !== 'user' ||
          context.actor.id !== binding.personId ||
          context.organizationId !== binding.organizationId)) ||
      !UuidSchema.safeParse(requestId).success
    )
      return { blocked: true, reason: 'SCHEDULE_OBSERVATION_UNAVAILABLE' };

    const engine = createPersonVmScheduledWake(
      options(async (_, planId, active) => {
        async function readCatalogs(signal: AbortSignal) {
          signal.throwIfAborted();
          await request.assertStopCurrent(signal);
          const roster =
            'context' in request
              ? await withBoundedPersonVmWakeAuthorityRead(
                  input.database,
                  signal,
                  (tx, active) =>
                    readPersonNativeWebRosterInTransaction(
                      request.context,
                      tx,
                      active,
                    ),
                )
              : await withBoundedPersonVmWakeAuthorityRead(
                  input.database,
                  signal,
                  (tx, active) =>
                    readCompletePersonVmWakeRoster(
                      tx,
                      binding,
                      request.scheduledRoster.entries,
                      false,
                      active,
                    ),
                );
          signal.throwIfAborted();
          if (
            !roster ||
            (!('context' in request) &&
              roster.digest !== request.scheduledRoster.digest) ||
            roster.personId !== binding.personId ||
            roster.organizationId !== binding.organizationId ||
            roster.entries.length === 0
          )
            throw new PersonVmError('AUTHORIZATION_DENIED');
          const owners = input.startup.activityCatalogs(binding, signal);
          const byEmployee = new Map(
            owners.map((catalog) => [
              catalog.endpoint.employeeInstanceId,
              catalog,
            ]),
          );
          if (
            owners.length !== roster.entries.length ||
            byEmployee.size !== owners.length
          )
            throw new PersonVmError('AUTHORIZATION_DENIED');
          const catalogs = roster.entries.map((entry) => {
            const catalog = byEmployee.get(entry.employeeInstanceId);
            if (!catalog) throw new PersonVmError('AUTHORIZATION_DENIED');
            const exposed = catalog.endpoint;
            catalog.revoked.throwIfAborted();
            if (
              !sameVmBinding(catalog.receipt.binding, binding) ||
              exposed.workspaceId !== entry.workspaceId ||
              exposed.employeeVersionId !== entry.employeeVersionId ||
              exposed.employeeRevision !== entry.employeeRevision
            )
              throw new PersonVmError('AUTHORIZATION_DENIED');
            return catalog;
          });
          await request.assertStopCurrent(signal);
          signal.throwIfAborted();
          return catalogs;
        }

        const catalogs = await readCatalogs(active);
        function sameOwner(
          expected: AssignedNativeWebCatalog,
          current: AssignedNativeWebCatalog | undefined,
        ) {
          expected.revoked.throwIfAborted();
          return (
            current?.owner === expected.owner &&
            current?.bindingRef === expected.bindingRef &&
            current?.receipt === expected.receipt
          );
        }
        const profiles = catalogs.map(
          ({ endpoint, bindingRef, owner, revoked }) => ({
            origin: {
              ...binding,
              workspaceId: endpoint.workspaceId,
              employeeInstanceId: endpoint.employeeInstanceId,
              employeeRevision: endpoint.employeeRevision,
              employeeVersionId: endpoint.employeeVersionId,
              bindingRef,
            },
            receiptId: receiptId(planId, endpoint.employeeInstanceId),
            schedule: {
              catalog: () =>
                owner.readScheduleCatalog(
                  (signal) => request.assertStopCurrent(signal),
                  AbortSignal.any([active, revoked]),
                ),
            },
          }),
        );
        async function assertCurrent(signal: AbortSignal) {
          const current = await readCatalogs(signal);
          if (
            current.length !== catalogs.length ||
            catalogs.some(
              (catalog, index) => !sameOwner(catalog, current[index]),
            )
          )
            throw new PersonVmError('AUTHORIZATION_DENIED');
        }
        return {
          profiles,
          assertCurrent,
          async confirmObservations(batches, signal) {
            const results = await Promise.allSettled(
              profiles.map(({ schedule }) =>
                readNativeScheduleObservations(schedule, signal),
              ),
            );
            for (const [index, result] of results.entries()) {
              if (result.status === 'rejected') throw result.reason;
              if (result.value.fingerprint !== batches[index]?.fingerprint)
                throw new PersonVmError('ACTIVITY_UNKNOWN');
            }
            await assertCurrent(signal);
            captureFingerprints?.(
              batches.map(({ fingerprint }) => fingerprint),
            );
          },
          async assertDeliverable(batches, signal) {
            if (input.openedActivityOwnerForStop?.(binding))
              throw new PersonVmError('RUNTIME_NOT_READY');
            await input.source.assertDeliverable(
              request,
              profiles.map(({ origin }, index) => ({
                origin,
                batch: batches[index]!,
              })),
              signal,
            );
          },
        };
      }),
    );
    return engine.prepareStopWithWake(binding, requestId, signal);
  }

  const assertScheduledIdleCurrent: PersonVmScheduledIdleAuthority['assertCurrent'] =
    async (binding, expected, caller) => {
      const signal = AbortSignal.any([caller, lifetime]);
      signal.throwIfAborted();
      if (paused) throw new PersonVmError('RUNTIME_NOT_READY');
      const roster = await withBoundedPersonVmWakeAuthorityRead(
        input.database,
        signal,
        (tx, active) =>
          readCompletePersonVmWakeRoster(
            tx,
            binding,
            expected.entries,
            false,
            active,
          ),
      );
      signal.throwIfAborted();
      if (paused || roster?.digest !== expected.digest)
        throw new PersonVmError('AUTHORIZATION_DENIED');
    };

  function dispatchPreparedStop(isAvailable: () => boolean) {
    return async (
      binding: PersonVmBinding,
      roster: PersonVmWebRoster,
      requestId: string,
      caller: AbortSignal,
      stop: (active: AbortSignal) => Promise<void>,
      authorizeDispatch?: Parameters<typeof store.withPreparedStopAuthority>[5],
    ) => {
      const signal = AbortSignal.any([caller, lifetime]);
      signal.throwIfAborted();
      if (!isAvailable()) throw new PersonVmError('RUNTIME_NOT_READY');
      const dispatched = await store.withPreparedStopAuthority(
        binding,
        roster,
        requestId,
        signal,
        async (active) => {
          if (!isAvailable()) throw new PersonVmError('RUNTIME_NOT_READY');
          await stop(active);
        },
        authorizeDispatch,
      );
      if (!dispatched) throw new PersonVmError('AUTHORIZATION_DENIED');
    };
  }

  const dispatchScheduledIdleStop = dispatchPreparedStop(() => !paused);
  const dispatchUpgradeStop = dispatchPreparedStop(() => paused);

  function prepareOwnedStop(
    request: PersonVmWakePreparation,
    caller: AbortSignal,
    whilePaused: boolean,
    captureFingerprints?: (ordered: readonly string[]) => void,
  ): Promise<PrepareStopWithWakeResult> {
    const signal = AbortSignal.any([caller, lifetime]);
    signal.throwIfAborted();
    if (paused !== whilePaused)
      return Promise.resolve({
        blocked: true,
        reason: 'SCHEDULE_WAKE_UNAVAILABLE',
      });
    const operation = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return prepare(request, signal, captureFingerprints);
    });
    pending.add(operation);
    void operation.then(
      () => pending.delete(operation),
      () => pending.delete(operation),
    );
    return operation;
  }

  /** The Account Host owns one authenticated native catalog for all its
   * employees. Only published, currently authorized roots enter the ledger. */
  async function prepareAccountUpgradeStop(
    request: Parameters<
      Parameters<PersonVmService['stopRunningForUpgrade']>[4]
    >[0],
    caller: AbortSignal,
    authorize: NonNullable<
      Parameters<typeof store.withPreparedStopAuthority>[5]
    >,
  ): ReturnType<Parameters<PersonVmService['stopRunningForUpgrade']>[4]> {
    const uncertain = () =>
      new PersonVmUpgradeBlocked('ACTIVITY_UNKNOWN', 'PENDING_DELIVERY');
    const signal = AbortSignal.any([caller, lifetime]);
    if (!paused || !input.account) throw uncertain();
    const account = input.account;
    const { binding, requestId } = request;
    await request.assertStopCurrent(signal);
    const sample = await account.observe(binding, signal);
    const catalog = sample.catalog;
    if (!catalog || sample.scheduleFingerprints.length !== 1) throw uncertain();
    const activeItems = catalog.filter(({ status }) => status === 'active');
    const scheduleFingerprints = sample.scheduleFingerprints;
    if (!activeItems.length) {
      return {
        nextWakeAt: null,
        scheduleFingerprints,
        async dispatch(active, stop) {
          await request.assertStopCurrent(active);
          let joined: Promise<void> | undefined;
          const dispatch = async (tx: Parameters<typeof authorize>[0]) => {
            await authorize(tx, active);
            joined = stop(active);
            void joined.catch(() => {});
          };
          try {
            if (!request.withLeaseTransaction) throw uncertain();
            await request.withLeaseTransaction(dispatch);
          } finally {
            await joined;
          }
        },
      };
    }
    if (activeItems.some(({ target }) => target.kind !== 'session'))
      throw uncertain();
    const sessions = activeItems.map(({ target }) => {
      if (target.kind !== 'session') throw uncertain();
      return target.sessionId;
    });
    const census = await withBoundedPersonVmWakeAuthorityRead(
      input.database,
      signal,
      (tx) => readAccountScheduleWakeRoster(tx, binding, sessions),
    );
    if (!census) throw uncertain();
    const grouped = new Map<string, typeof activeItems>();
    for (const entry of activeItems) {
      if (entry.target.kind !== 'session') throw uncertain();
      const employee = census.roots.get(entry.target.sessionId);
      if (!employee) throw uncertain();
      const entries = grouped.get(employee.employeeInstanceId) ?? [];
      entries.push(entry);
      grouped.set(employee.employeeInstanceId, entries);
    }
    const engine = createPersonVmScheduledWake(
      options(async () => {
        const profiles = census.roster.entries.map((employee) => {
          const proof = census.proofs.get(employee.employeeInstanceId);
          if (!proof) throw uncertain();
          return {
            origin: {
              ...binding,
              ...employee,
              bindingRef:
                accountScheduleWakeRef + sample.host.generation + ':' + proof,
            },
            receiptId: receiptId(requestId, employee.employeeInstanceId),
            schedule: {
              catalog: async () => grouped.get(employee.employeeInstanceId)!,
            },
          };
        });
        return {
          profiles,
          assertCurrent: request.assertStopCurrent,
          async confirmObservations(_, active) {
            const current = await account.observe(binding, active);
            if (
              !sameDEntryAccountHost(current.host, sample.host) ||
              current.coverage.cursor.revision !==
                sample.coverage.cursor.revision ||
              current.scheduleFingerprints[0] !== scheduleFingerprints[0]
            )
              throw uncertain();
            await request.assertStopCurrent(active);
          },
          async assertDeliverable(batches, active) {
            await input.source.assertDeliverable(
              { ...request, scheduledRoster: census.roster },
              profiles.map(({ origin }, index) => ({
                origin,
                batch: batches[index]!,
              })),
              active,
            );
          },
        };
      }),
    );
    const plan = await engine.prepareStopWithWake(binding, requestId, signal);
    if (!('ok' in plan) || !plan.nextWakeAt) throw uncertain();
    return {
      nextWakeAt: plan.nextWakeAt,
      scheduleFingerprints,
      async dispatch(active, stop) {
        await request.assertStopCurrent(active);
        let joined: Promise<void> | undefined;
        try {
          const dispatched = await store.withPreparedStopAuthority(
            binding,
            census.roster,
            requestId,
            active,
            async (locked) => {
              locked.throwIfAborted();
              joined = stop(active);
              void joined.catch(() => {});
            },
            authorize,
            { sessions, proofs: census.proofs },
          );
          if (!dispatched) throw uncertain();
        } finally {
          await joined;
        }
      },
    };
  }

  return {
    assertScheduledIdleCurrent,
    prepareAccountUpgradeStop,
    nextCommittedWakeAt: store.nextCommittedWakeAt,
    dispatchScheduledIdleStop,
    dispatchUpgradeStop,
    prepareStopWithWake(request: PersonVmWakePreparation, caller: AbortSignal) {
      return prepareOwnedStop(request, caller, false);
    },
    async prepareUpgradeStop(
      request: Extract<PersonVmWakePreparation, { scheduledRoster: unknown }>,
      caller: AbortSignal,
    ) {
      let scheduleFingerprints: readonly string[] | undefined;
      const plan = await prepareOwnedStop(request, caller, true, (ordered) => {
        scheduleFingerprints = ordered;
      });
      if ('blocked' in plan) return plan;
      if (!scheduleFingerprints?.length)
        throw new PersonVmError('ACTIVITY_UNKNOWN');
      return { ...plan, scheduleFingerprints };
    },
    start() {
      lifetime.throwIfAborted();
      runner ??= (async () => {
        while (!lifetime.aborted) {
          if (!paused) {
            try {
              tick =
                (input.admissionOpen?.() ?? true)
                  ? wake.runDueOnce(lifetime)
                  : (async () => {
                      // Candidate health probes must never consume a claim while
                      // its signed installation gate is still closed.
                      await assertDEntryCutoverOpen(lane, lifetime);
                      await store.readUpgradeHandoff(lifetime);
                      return false;
                    })();
              await tick;
              lastCompletedTick = performance.now();
            } catch {
              lastCompletedTick = undefined;
              if (!lifetime.aborted)
                console.error('[person-vm] scheduled wake tick failed');
            } finally {
              tick = undefined;
            }
          }
          await sleep(5_000, undefined, { signal: lifetime, ref: false });
        }
      })().catch((error: unknown) => {
        if (!lifetime.aborted) throw error;
      });
      void runner.catch(() => {});
    },
    readyForRecovery: () => recoveryReadyForMs() > 0,
    recoveryReadyForMs,
    async pause(signal: AbortSignal) {
      signal.throwIfAborted();
      paused = true;
      const joined = Promise.allSettled([tick, ...pending]);
      await new Promise<void>((resolve, reject) => {
        const abort = addAbortListener(signal, () => reject(signal.reason));
        void joined.then(() => {
          abort[Symbol.dispose]();
          resolve();
        });
      });
      signal.throwIfAborted();
    },
    resume() {
      paused = false;
    },
    close() {
      if (closing) return closing;
      stopped.abort(new PersonVmError('RUNTIME_NOT_READY'));
      return (closing = Promise.allSettled([runner, ...pending]).then(
        () => {},
      ));
    },
  };
}
