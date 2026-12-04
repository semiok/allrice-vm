import { randomUUID } from 'node:crypto';
import {
  sameDEntryAccountVm,
  type DEntryAccountHostKey,
} from '@allrice/contracts';
import {
  createDEntryTaskQueue,
  getDatabase,
  hasUnfinishedDEntryA2Writes,
  hasUnfinishedDEntryHostToolOperations,
  runDEntryCutoverWrite,
  withBoundedPersonVmWakeAuthorityRead,
  type DEntryAccountHostStore,
} from '@allrice/database';
import {
  PersonVmError,
  type PersonVmBinding,
  type PersonVmNativeActivityPort,
  type PersonVmService,
  type PersonVmStore,
} from '@allrice/person-vm';
import type { StageAAccountControlPort } from '../../native-web/account-runtime.js';

const unknown = () => new PersonVmError('ACTIVITY_UNKNOWN');

/** Adapt the exact Account Host observation to the existing physical upgrade
 * stop. This is a point sample taken under the VM lease, not an idle window. */
export function createAccountUpgradeActivity(input: {
  vmStore: Pick<PersonVmStore, 'read'>;
  accountStore: Pick<DEntryAccountHostStore, 'read'>;
  native: Pick<
    StageAAccountControlPort,
    'readIdleSample' | 'idleSampleCurrent'
  >;
  assertBrowserQuiet(host: DEntryAccountHostKey): void;
}): Pick<PersonVmNativeActivityPort, 'observe' | 'assertSampleCurrent'> {
  function assertCurrent(host: DEntryAccountHostKey, revision: number) {
    input.assertBrowserQuiet(host);
    if (!input.native.idleSampleCurrent?.(host, revision)) throw unknown();
  }

  return {
    async observe(binding, signal) {
      const [physical, record] = await Promise.all([
        input.vmStore.read(binding.personId),
        input.accountStore.read(binding.personId),
      ]);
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
      input.assertBrowserQuiet(host);

      const db = getDatabase();
      const owner = physical.leaseOwner;
      const queue = createDEntryTaskQueue(db);
      const [tasks, unfinished, tools] = await Promise.all([
        queue.readHostActivity(host, owner),
        withBoundedPersonVmWakeAuthorityRead(db, signal, async (tx) => {
          if (await hasUnfinishedDEntryA2Writes(host, tx)) return true;
          const [pending] =
            await tx`select 1 from allrice_d_entry_account_execution_fences
            where person_id=${host.personId} and organization_id=${host.organizationId}
              and vm_id=${host.vmId} and stage<>'finished' and superseded_by is null limit 1`;
          return Boolean(pending);
        }),
        hasUnfinishedDEntryHostToolOperations(host, db),
      ]);
      signal.throwIfAborted();
      if (!tasks || tasks.uncertain) throw unknown();
      if (tasks.active || tasks.queued || unfinished || tools)
        throw new PersonVmError('VM_ACTIVE');

      // The native control reads the exact job's sessions, PTYs, team work and
      // schedule catalog using its read-only physical-lease authority.
      const sample = await readNative(host, signal, { owner });
      signal.throwIfAborted();
      if (!sample.quiet) throw unknown();
      assertCurrent(host, sample.revision);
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

export function stopAccountForUpgrade(input: {
  vm: Pick<PersonVmService, 'stopRunningForUpgrade'>;
  binding: PersonVmBinding;
  signal: AbortSignal;
  authorize(signal: AbortSignal): Promise<void>;
  assertNoCommittedWake(signal: AbortSignal): Promise<void>;
}) {
  return runDEntryCutoverWrite('account', input.signal, (assertRelease) =>
    input.vm.stopRunningForUpgrade(
      input.binding,
      randomUUID(),
      input.signal,
      async (active) => {
        await input.authorize(active);
        await assertRelease(active);
      },
      async (request, signal) => {
        await request.assertStopCurrent(signal);
        return {
          // The final Account Host sample must prove there are no enabled
          // schedules. A committed legacy wake still belongs to its owner.
          nextWakeAt: null,
          scheduleFingerprints: [],
          async dispatch(physical, stop) {
            const checking = AbortSignal.any([physical, signal]);
            await input.assertNoCommittedWake(checking);
            await request.assertStopCurrent(checking);
            // The caller can cancel until dispatch. After that, the physical
            // stop owns the join, egress retirement and disk detach receipt.
            await stop(physical);
          },
        };
      },
    ),
  );
}
