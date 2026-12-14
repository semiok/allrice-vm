import { randomUUID } from 'node:crypto';
import {
  sameDEntryAccountVm,
  type DEntryAccountHostKey,
  type RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryCutoverAdmission,
  createDEntryTaskQueue,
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
  type PersonVmService,
  type PersonVmStore,
} from '@allrice/person-vm';
import type { StageAAccountControlPort } from '../../native-web/account-runtime.js';
import type { BusinessTransaction } from '../production-dentry-business.js';
import {
  joinAccountUpgradeReads,
  withAccountUpgradeDatabase,
  sampleAccountUpgrade,
} from './account-upgrade-read.js';
import {
  trackAccountUpgradeStop,
  rememberAccountUpgradeLease,
} from './account-upgrade-receipt.js';

const unknown = () => new PersonVmError('ACTIVITY_UNKNOWN');

async function readActivity(
  host: DEntryAccountHostKey,
  owner: string,
  signal: AbortSignal,
) {
  await withAccountUpgradeDatabase(
    getDatabase(),
    signal,
    async (sql) => {
      const [tasks, unfinished, tools] = await joinAccountUpgradeReads([
        createDEntryTaskQueue(sql).readHostActivity(host, owner),
        sql.begin('read only', async (tx) => {
          if (await hasUnfinishedDEntryA2Writes(host, tx)) return true;
          const [pending] =
            await tx`select 1 from allrice_d_entry_account_execution_fences
        where person_id=${host.personId} and organization_id=${host.organizationId}
          and vm_id=${host.vmId} and stage<>'finished' and superseded_by is null
          and (generation=${host.generation} or recovery is distinct from 'finished') limit 1`;
          return Boolean(pending);
        }),
        hasUnfinishedDEntryHostToolOperations(host, sql),
      ] as const);
      if (!tasks || tasks.uncertain) throw unknown();
      if (unfinished || tools)
        throw new PersonVmUpgradeBlocked('VM_ACTIVE', 'PENDING_DELIVERY');
      if (tasks.active || tasks.queued) throw new PersonVmError('VM_ACTIVE');
    },
    3,
  );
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
}): NonNullable<
  ConstructorParameters<typeof PersonVmService>[0]['upgradeActivity']
> {
  function assertCurrent(host: DEntryAccountHostKey, revision: number) {
    if (!input.native.idleSampleCurrent?.(host, revision)) throw unknown();
  }

  const predecessor = input.predecessor;
  return {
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
          await readActivity(host, owner, signal);
          await scope.assertCurrent();
          rememberAccountUpgradeLease(binding, owner);
          return {
            sourceId: host.generation,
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
    observe(binding, signal) {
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
        await readActivity(host, owner, signal);

        // The native control reads the exact job's sessions, PTYs, team work and
        // schedule catalog using its read-only physical-lease authority.
        const census = await readNative(host, signal, { owner });
        if (!census.quiet) throw unknown();
        // Native reads activity before the catalog. A once schedule may leave
        // that catalog inactive just after delivering into a native session.
        // Read activity again after proving the catalog has no enabled entry.
        const sample = await readNative(host, signal, { owner });
        signal.throwIfAborted();
        if (!sample.quiet || sample.revision !== census.revision)
          throw unknown();
        assertCurrent(host, sample.revision);
        rememberAccountUpgradeLease(binding, owner);
        const at = new Date().toISOString();
        return {
          activity: {
            binding,
            state: 'known',
            observedAt: at,
            activeTurns: 0,
            activeJobs: 0,
            activeSubtasks: 0,
            pendingApprovals: 0,
          },
          coverage: {
            state: 'sampled',
            cursor: {
              sourceId: host.generation,
              revision: String(sample.revision),
            },
            from: at,
            through: at,
            idleSince: at,
          },
          activeScheduleDeliveries: 0,
          scheduleFingerprints: [],
        };
      });
    },
    assertSampleCurrent(binding, cursor, signal) {
      signal.throwIfAborted();
      assertCurrent(
        { ...binding, generation: cursor.sourceId },
        Number(cursor.revision),
      );
    },
  };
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
}) {
  const requestId = randomUUID();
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
          return {
            // The final Account Host sample must prove there are no enabled
            // schedules. A committed legacy wake still belongs to its owner.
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
      );
    }),
  );
}
