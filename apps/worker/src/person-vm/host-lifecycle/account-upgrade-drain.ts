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
  type PersonVmBinding,
  type PersonVmNativeActivityPort,
  type PersonVmService,
  type PersonVmStore,
} from '@allrice/person-vm';
import type { StageAAccountControlPort } from '../../native-web/account-runtime.js';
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
}): Pick<PersonVmNativeActivityPort, 'observe' | 'assertSampleCurrent'> {
  function assertCurrent(host: DEntryAccountHostKey, revision: number) {
    if (!input.native.idleSampleCurrent?.(host, revision)) throw unknown();
  }

  return {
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

export function withAccountUpgradeAuthority(
  database: ReturnType<typeof getDatabase>,
  context: RequestContext,
  signal: AbortSignal,
  dispatch: (active: AbortSignal) => Promise<void>,
) {
  return withOwnedPersonVmAuthorityTransaction(
    database,
    'isolation level read committed',
    signal,
    async (tx, active) => {
      await tx`set local statement_timeout = '2000ms'`;
      await assertDEntryCutoverAdmission(tx, 'account');
      await requireCurrentPlatformAdmin(context, tx);
      // The first read may have waited on an otherwise unchanged login row.
      await requireCurrentPlatformAdmin(context, tx, false);
      active.throwIfAborted();
      await dispatch(active);
    },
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
  authorize(signal: AbortSignal): Promise<void>;
  withDispatchAuthority(
    signal: AbortSignal,
    work: (active: AbortSignal) => Promise<void>,
  ): Promise<void>;
  assertNoCommittedWake(signal: AbortSignal): Promise<void>;
}) {
  const requestId = randomUUID();
  return input.withBrowserFence(input.binding, (closeBrowsers) =>
    trackAccountUpgradeStop(input.binding, requestId, () =>
      withOwnedPersonVmAuthorityTransaction(
        getDatabase(),
        'isolation level read committed',
        input.signal,
        async (tx, active) => {
          await tx`set local statement_timeout = '2000ms'`;
          await assertDEntryCutoverAdmission(tx, 'account');
          return input.vm.stopRunningForUpgrade(
            input.binding,
            requestId,
            active,
            async (checking) => {
              await input.authorize(checking);
              checking.throwIfAborted();
              await tx`select 1`;
              checking.throwIfAborted();
            },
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
                  await input
                    .assertNoCommittedWake(checking)
                    .catch((error: unknown) => {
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
                    });
                  await request.assertStopCurrent(checking);
                  await input.withDispatchAuthority(
                    checking,
                    async (locked) => {
                      locked.throwIfAborted();
                      // The caller can cancel until dispatch. After that, the
                      // physical stop owns join, egress retirement and detach.
                      await stop(physical);
                    },
                  );
                },
              };
            },
          );
        },
      ),
    ),
  );
}
