import { randomUUID } from 'node:crypto';
import {
  sameDEntryAccountVm,
  type DEntryAccountHostKey,
  type DEntryAccountVm,
  type RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryCutoverAdmission,
  readDEntryUpgradeQueue,
  readDEntryUpgradeQueueBlockers,
  readDEntryUpgradePredecessor,
  readDEntryUpgradeBatch,
  getDatabase,
  hasUnfinishedDEntryA2Writes,
  hasUnfinishedDEntryHostToolOperations,
  requireCurrentPlatformAdmin,
  withOwnedPersonVmAuthorityTransaction,
  type DEntryAccountHostStore,
} from '@allrice/database';
import {
  PersonVmError,
  PersonVmUpgradeBlocked,
  type MicrosandboxPersonVm,
  type PersonVmBinding,
  type PersonVmAdmissionHost,
  type PersonVmEgressReceipt,
  type PersonVmService,
  type PersonVmStore,
} from '@allrice/person-vm';
import { readNativeScheduleObservations } from '../../native-schedule-observation.js';
import type { StageAAccountControlPort } from '../../native-web/account-runtime.js';
import type { BusinessTransaction } from '../production-dentry-business.js';
import type { AccountCrashStopAuthority } from './account-crash-recovery.js';
import {
  joinAccountUpgradeReads,
  withAccountUpgradeDatabase,
  sampleAccountUpgrade,
} from './account-upgrade-read.js';
import {
  trackAccountUpgradeStop,
  rememberAccountUpgradeLease,
} from './account-upgrade-receipt.js';

/** This Worker owns every account dispatcher installed by its Person VM Host.
 * Fence new claims synchronously, then join admissions that crossed the gate.
 * Existing native offers and observers retain their original attempt and can
 * settle while the gate is closed. */
const claims = new Set<Promise<unknown>>();
let frozen = false;

export const accountUpgradeAdmission = {
  get frozen() {
    return frozen;
  },
  run<T>(start: () => Promise<T>): Promise<T | undefined> {
    if (frozen) return Promise.resolve(undefined);
    const admission = Promise.resolve().then(start);
    claims.add(admission);
    const settle = () => claims.delete(admission);
    void admission.then(settle, settle);
    return admission;
  },
  freeze() {
    if (frozen) throw Error('ACCOUNT_UPGRADE_ADMISSION_ALREADY_FROZEN');
    frozen = true;
    return {
      joined: Promise.allSettled([...claims]),
      resume() {
        frozen = false;
      },
    };
  },
};

const unknown = () => new PersonVmError('ACTIVITY_UNKNOWN');

type DrainEvidence = { owner?: string; joined?: boolean };

function readAccountUpgradeSnapshot<T>(
  database: ReturnType<typeof getDatabase>,
  host: DEntryAccountHostKey,
  signal: AbortSignal,
  evidence: DrainEvidence,
  readQueue: (tx: BusinessTransaction) => Promise<T>,
) {
  return withAccountUpgradeDatabase(database, signal, (sql) =>
    sql.begin('isolation level repeatable read read only', async (tx) => {
      if (evidence.owner) {
        const [lease] = await tx`select 1 from person_virtual_machines
          where person_id=${host.personId} and organization_id=${host.organizationId}
            and vm_id=${host.vmId} and instance_id=${host.instanceId}
            and lease_epoch=${host.leaseEpoch} and phase='running' and disk_retained
            and lease_owner=${evidence.owner} and lease_expires_at>clock_timestamp()`;
        if (!lease) throw unknown();
      }
      const queue = await readQueue(tx);
      const writes = await hasUnfinishedDEntryA2Writes(host, tx);
      const tools = await hasUnfinishedDEntryHostToolOperations(host, tx);
      return { ...queue, writes, tools };
    }),
  );
}

/** The maintenance snapshot includes retained items and pending team returns. */
export function readAccountUpgradeBlockers(
  database: ReturnType<typeof getDatabase>,
  host: DEntryAccountHostKey,
  signal: AbortSignal,
  evidence: DrainEvidence = {},
) {
  return readAccountUpgradeSnapshot(database, host, signal, evidence, (tx) =>
    readDEntryUpgradeQueue(tx, host, evidence.joined),
  );
}

function readAccountDrainBlockers(
  host: DEntryAccountHostKey,
  signal: AbortSignal,
  evidence: DrainEvidence,
) {
  return readAccountUpgradeSnapshot(
    getDatabase(),
    host,
    signal,
    evidence,
    async (tx) => ({
      tasks: await readDEntryUpgradeQueueBlockers(tx, host, evidence.joined),
    }),
  );
}

type PredecessorPermitRecovery = NonNullable<
  Parameters<PersonVmService['stopRunningForUpgrade']>[6]
>;
type PermitInventory = Parameters<PredecessorPermitRecovery['verify']>[4];

export async function verifyAccountPermitRecovery(input: {
  tx: BusinessTransaction;
  binding: PersonVmBinding;
  proof:
    | Parameters<PredecessorPermitRecovery['verify']>[2]
    | { kind: 'recorded-stop' | 'detached'; receiptId: string };
  permitInventory: PermitInventory;
  requestId: string;
  generation?: string;
  assertAuthority(): Promise<unknown>;
}) {
  const { tx, binding, proof, permitInventory, requestId, generation } = input;
  if (
    proof.kind === 'job-joined' &&
    generation &&
    proof.generation !== generation
  )
    throw unknown();
  const { host, stopReceipt, providerUnjoined, writeBlocker } =
    await readDEntryUpgradePredecessor(tx, binding, {
      generation: proof.kind === 'job-joined' ? proof.generation : generation,
      jobId: proof.kind === 'job-joined' ? proof.jobId : undefined,
      ...(proof.kind === 'recorded-stop' && { recordedStop: true }),
    });
  if (providerUnjoined || writeBlocker === 'unconfirmed')
    throw new PersonVmUpgradeBlocked(
      'ACTIVITY_UNKNOWN',
      'PREDECESSOR_ACTIVITY_UNCONFIRMED',
    );

  assertQueueCanDrain(
    {
      tasks: await readDEntryUpgradeQueueBlockers(tx, host, true),
      writes: writeBlocker === 'active',
      tools: await hasUnfinishedDEntryHostToolOperations(host, tx),
    },
    'PREDECESSOR_ACTIVE',
  );
  await input.assertAuthority();
  if (!permitInventory.length) return;
  await tx`insert into allrice_audit_events
    (organization_id, action, resource_type, resource_id, decision, reason, request_id, metadata)
    values (${host.organizationId}, 'person_vm.admission.reclaim-predecessor', 'person_vm',
      ${host.vmId}, 'recorded', ${proof.kind}, ${requestId}, ${tx.json({
        host,
        receiptId: stopReceipt ?? proof.receiptId,
        permits: [...permitInventory],
      })})`;
}

function assertQueueCanDrain(
  activity: Awaited<ReturnType<typeof readAccountDrainBlockers>>,
  phase: 'CURRENT_ACTIVE' | 'PREDECESSOR_ACTIVE' = 'CURRENT_ACTIVE',
) {
  if (activity.tasks.some(({ disposition }) => disposition === 'unconfirmed'))
    throw new PersonVmUpgradeBlocked('ACTIVITY_UNKNOWN', 'PENDING_DELIVERY');
  if (activity.tasks.some(({ disposition }) => disposition === 'active'))
    throw new PersonVmUpgradeBlocked('VM_ACTIVE', phase);
  if (activity.writes || activity.tools)
    throw new PersonVmUpgradeBlocked('VM_ACTIVE', phase);
}

/** Sample the whole durable roster before asking each exact Guest to prove
 * physical quiet. Neither this scan nor the wait owns a physical stop lease. */
export async function readAccountUpgradeBatch(
  database: ReturnType<typeof getDatabase>,
  signal: AbortSignal,
  running: readonly DEntryAccountVm[] | null,
) {
  const { blocker, hosts } = await withAccountUpgradeDatabase(
    database,
    signal,
    (sql) =>
      sql.begin('read only', async (tx) => readDEntryUpgradeBatch(tx, running)),
  );
  if (blocker === 'unconfirmed')
    throw new PersonVmUpgradeBlocked('ACTIVITY_UNKNOWN', 'PENDING_DELIVERY');
  if (blocker === 'active')
    throw new PersonVmUpgradeBlocked('VM_ACTIVE', 'CURRENT_ACTIVE');
  return hosts;
}

export function sampleActiveAccountUpgrade(
  native: Pick<StageAAccountControlPort, 'readIdleSample'>,
  host: DEntryAccountHostKey,
  signal: AbortSignal,
  scheduledHandoff?: true,
) {
  return sampleAccountUpgrade(signal, async () => {
    const sample = await native.readIdleSample?.(
      host,
      signal,
      undefined,
      scheduledHandoff,
    );
    if (sample?.busy)
      throw new PersonVmUpgradeBlocked('VM_ACTIVE', 'CURRENT_ACTIVE');
    if (!sample?.quiet) throw unknown();
  });
}

/** Adapt the exact Account Host observation to the existing physical upgrade
 * stop. This is a point sample taken under the VM lease, not an idle window. */
export function createAccountUpgradeActivity(input: {
  vmStore: Pick<PersonVmStore, 'read'>;
  accountStore: Pick<DEntryAccountHostStore, 'read'>;
  native: Pick<
    StageAAccountControlPort,
    'readIdleSample' | 'idleSampleCurrent'
  >;
  predecessor?: Pick<MicrosandboxPersonVm, 'inspectAccountGuestJob'>;
  scheduledHandoff?: true;
}) {
  function assertCurrent(host: DEntryAccountHostKey, revision: number) {
    if (!input.native.idleSampleCurrent?.(host, revision)) throw unknown();
  }

  const predecessor = input.predecessor;
  async function observe(binding: PersonVmBinding, signal: AbortSignal) {
    return sampleAccountUpgrade(signal, async () => {
      const [physical, record] = await joinAccountUpgradeReads([
        input.vmStore.read(binding.personId),
        input.accountStore.read(binding.personId),
      ] as const);
      signal.throwIfAborted();
      const readNative = input.native.readIdleSample;
      if (
        !readNative ||
        !physical?.instanceId ||
        !physical.leaseOwner ||
        physical.phase !== 'running' ||
        !physical.nativeCreated ||
        !physical.diskRetained ||
        !sameDEntryAccountVm(binding, {
          ...physical,
          instanceId: physical.instanceId,
        }) ||
        record?.phase !== 'running' ||
        !record.jobId ||
        !sameDEntryAccountVm(binding, record.key)
      )
        throw unknown();
      const { key: host } = record;

        const owner = physical.leaseOwner;
        assertQueueCanDrain(
          await readAccountDrainBlockers(host, signal, {
            owner,
          }),
        );

      // The native control reads the exact job's sessions, PTYs, team work and
      // schedule catalog using its read-only physical-lease authority.
      const census = await readNative(
        host,
        signal,
        { owner },
        input.scheduledHandoff,
      );
      const first = await observations(census.catalog, signal);
      if (census.busy)
        throw new PersonVmUpgradeBlocked('VM_ACTIVE', 'CURRENT_ACTIVE');
      if (!census.quiet) throw unknown();
      // An occurrence may leave the catalog after entering a Session's
      // inbox. Require two matching catalogs and a quiet Session census.
      const sample = await readNative(
        host,
        signal,
        { owner },
        input.scheduledHandoff,
      );
      const catalog = await observations(sample.catalog, signal);
      signal.throwIfAborted();
      if (sample.busy)
        throw new PersonVmUpgradeBlocked('VM_ACTIVE', 'CURRENT_ACTIVE');
      if (
        !sample.quiet ||
        sample.revision !== census.revision ||
        first?.fingerprint !== catalog?.fingerprint ||
        (input.scheduledHandoff && !catalog)
      )
        throw unknown();
      assertCurrent(host, sample.revision);
      rememberAccountUpgradeLease(binding, owner);
      const at = new Date().toISOString();
      return {
        host,
        catalog: sample.catalog,
        activity: {
          binding,
          state: 'known' as const,
          observedAt: at,
          activeTurns: 0,
          activeJobs: 0,
          activeSubtasks: 0,
          pendingApprovals: 0,
        },
        coverage: {
          state: 'sampled' as const,
          cursor: {
            sourceId: host.generation,
            revision: String(sample.revision),
          },
          from: at,
          through: at,
          idleSince: at,
        },
        activeScheduleDeliveries: 0,
        scheduleFingerprints: catalog ? [catalog.fingerprint] : [],
      };
    });
  }
  return {
    observe,
    ...(predecessor && {
      async observeJoinedPredecessor(scope, mount, owner) {
        const { binding, signal } = scope;
        return sampleAccountUpgrade(signal, async () => {
          await scope.assertCurrent();
          const record = await input.accountStore.read(binding.personId);
          if (
            !record?.jobId ||
            (record.phase !== 'running' && record.phase !== 'stopped') ||
            !sameDEntryAccountVm(binding, record.key)
          )
            throw unknown();
          const { key: host, jobId } = record;
          // An exact native wait receipt proves the predecessor's managed
          // Guest job joined. This probe never adopts the VM or opens egress.
          const { job, joined } = await predecessor.inspectAccountGuestJob(
            scope,
            jobId,
            mount,
          );
          if (job.state !== 'exited' || !joined) throw unknown();
          assertQueueCanDrain(
            await readAccountDrainBlockers(host, signal, {
              owner,
              joined: true,
            }),
            'PREDECESSOR_ACTIVE',
          );
          await scope.assertCurrent();
          rememberAccountUpgradeLease(binding, owner);
          return {
            sourceId: host.generation,
            jobId,
            receiptId: jobId,
            revision: JSON.stringify([
              jobId,
              job.runtimeBootId,
              job.pid,
              joined,
            ]),
          };
        });
      },
    }),
    assertSampleCurrent(binding, cursor, signal) {
      signal.throwIfAborted();
      assertCurrent(
        { ...binding, generation: cursor.sourceId },
        Number(cursor.revision),
      );
    },
  } satisfies NonNullable<
    ConstructorParameters<typeof PersonVmService>[0]['upgradeActivity']
  >;
}

function observations(
  catalog: Awaited<
    ReturnType<NonNullable<StageAAccountControlPort['readIdleSample']>>
  >['catalog'],
  signal: AbortSignal,
) {
  return (
    catalog &&
    readNativeScheduleObservations({ catalog: async () => catalog }, signal)
  );
}

function withAccountUpgradeCutover(
  database: typeof getDatabase,
  signal: AbortSignal,
  work?: (tx: BusinessTransaction, active: AbortSignal) => Promise<void>,
  transaction?: BusinessTransaction,
) {
  const verify = async (tx: BusinessTransaction, active: AbortSignal) => {
    if (!transaction) await tx`set local statement_timeout = '2000ms'`;
    await assertDEntryCutoverAdmission(tx, 'account', active);
    await work?.(tx, active);
    active.throwIfAborted();
  };
  return transaction
    ? verify(transaction, signal)
    : withOwnedPersonVmAuthorityTransaction(
        database(),
        'isolation level read committed',
        signal,
        verify,
      );
}

export function withAccountUpgradeAuthority(
  database: ReturnType<typeof getDatabase>,
  context: RequestContext,
  signal: AbortSignal,
  dispatch: (active: AbortSignal) => Promise<void>,
  transaction?: BusinessTransaction,
) {
  return withAccountUpgradeCutover(
    () => database,
    signal,
    async (tx, active) => {
      await requireCurrentPlatformAdmin(context, tx);
      // The first read may have waited on an otherwise unchanged login row.
      await requireCurrentPlatformAdmin(context, tx, false);
      active.throwIfAborted();
      await dispatch(active);
    },
    transaction,
  );
}

type PrepareUpgradeWake = Parameters<
  PersonVmService['stopRunningForUpgrade']
>[4];

export function stopAccountForUpgrade(input: {
  vm: Pick<PersonVmService, 'stopRunningForUpgrade'>;
  binding: PersonVmBinding;
  signal: AbortSignal;
  withBrowserFence(
    binding: PersonVmBinding,
    work: (closeBrowsers: () => void) => Promise<void>,
  ): Promise<void>;
  authorize(signal: AbortSignal, tx?: BusinessTransaction): Promise<void>;
  withDispatchAuthority(
    signal: AbortSignal,
    work: (active: AbortSignal) => Promise<void>,
    tx?: BusinessTransaction,
  ): Promise<void>;
  assertNoCommittedWake(signal: AbortSignal): Promise<void>;
  prepareWake?: PrepareUpgradeWake;
  predecessor?: { generation: string };
  admission?: Pick<PersonVmAdmissionHost, 'recoverFencedPredecessorPermits'>;
  recoverDetachedVm?(
    requestId: string,
    signal: AbortSignal,
    authorize: AccountCrashStopAuthority,
  ): Promise<boolean>;
}) {
  const requestId = randomUUID();
  let wake: ReturnType<PrepareUpgradeWake> | undefined;
  const { recoverDetachedVm, admission, predecessor } = input;
  const verify: PredecessorPermitRecovery['verify'] = (
    tx,
    binding,
    proof,
    requestId,
    permitInventory,
    active,
  ) =>
    verifyAccountPermitRecovery({
      tx,
      binding,
      proof,
      requestId,
      permitInventory,
      generation: predecessor?.generation,
      assertAuthority: () => input.authorize(active, tx),
    });
  const recordDetached = (
    tx: BusinessTransaction,
    active: AbortSignal,
    egressReceipt: PersonVmEgressReceipt,
  ) =>
    admission?.recoverFencedPredecessorPermits(
      input.binding,
      { leaseOwner: null, egressReceipt },
      tx,
      active,
      (permitInventory) =>
        verifyAccountPermitRecovery({
          tx,
          binding: input.binding,
          proof: { kind: 'detached', receiptId: requestId },
          permitInventory,
          requestId,
          generation: predecessor?.generation,
          assertAuthority: () => input.authorize(active, tx),
        }),
    );
  const authorize = (active: AbortSignal, transaction?: BusinessTransaction) =>
    withAccountUpgradeCutover(
      getDatabase,
      active,
      (tx, checking) => input.authorize(checking, tx),
      transaction,
    );
  return input.withBrowserFence(input.binding, (closeBrowsers) =>
    trackAccountUpgradeStop(input.binding, requestId, async () => {
      // Reject a closed/locked cutover before claiming the VM. This check
      // releases the transaction before the physical lease is acquired.
      await withAccountUpgradeCutover(getDatabase, input.signal);
      return input.vm.stopRunningForUpgrade(
        input.binding,
        requestId,
        input.signal,
        authorize,
        async (request, signal) => {
          await request.assertStopCurrent(signal);
          if (input.prepareWake && !predecessor) {
            wake ??= input.prepareWake(request, signal);
            return { ...(await wake), beforeStop: closeBrowsers };
          }
          return {
            nextWakeAt: null,
            scheduleFingerprints: [],
            beforeStop: closeBrowsers,
            async dispatch(physical, stop) {
              const checking = AbortSignal.any([physical, signal]);
              try {
                await input.assertNoCommittedWake(checking);
              } catch (error) {
                if (
                  error instanceof PersonVmError &&
                  error.code === 'ACTIVITY_UNKNOWN'
                )
                  throw new PersonVmUpgradeBlocked(
                    'ACTIVITY_UNKNOWN',
                    'PENDING_DELIVERY',
                    { cause: error },
                  );
                throw error;
              }
              await request.assertStopCurrent(checking);
              let joined: Promise<void> | undefined;
              const dispatch = (tx?: BusinessTransaction) =>
                input.withDispatchAuthority(
                  checking,
                  async (locked) => {
                    locked.throwIfAborted();
                    // Native dispatch starts synchronously under PG authority.
                    // The physical lease owns the command through join and detach.
                    joined = stop(physical);
                    void joined.catch(() => {});
                  },
                  tx,
                );
              try {
                if (request.withLeaseTransaction)
                  await request.withLeaseTransaction(dispatch);
                else await dispatch();
              } finally {
                await joined;
              }
            },
          };
        },
        recoverDetachedVm &&
          (async (signal, row) => {
            const receipt = row.egressReceipt;
            if (row.phase !== 'running' || row.leaseOwner || !receipt) return;
            if (
              await recoverDetachedVm(requestId, signal, (active, tx) =>
                input.withDispatchAuthority(
                  active,
                  async (locked) => {
                    await recordDetached(tx, locked, receipt);
                  },
                  tx,
                ),
              )
            ) {
              closeBrowsers();
              return 'stopped';
            }
          }),
        admission && {
          ...(predecessor && { predecessorOnly: true }),
          authorize: (active, tx) =>
            input.withDispatchAuthority(active, async () => {}, tx),
          verify,
        },
      );
    }),
  );
}
