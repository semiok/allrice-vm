import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import {
  sameDEntryAccountVm,
  type DEntryAccountHostKey,
} from '@allrice/contracts';
import {
  createDedicatedDatabase,
  createDEntryTaskQueue,
  getDatabase,
  hasUnfinishedDEntryA2Writes,
  hasUnfinishedDEntryHostToolOperations,
  runDEntryCutoverWrite,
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
  const active = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
  active.throwIfAborted();
  const sql = createDedicatedDatabase(getDatabase(), {
    max: 3,
    lockTimeoutMs: 500,
    statementTimeoutMs: 1500,
  });
  let ending: Promise<void> | undefined;
  const end = () => (ending ??= sql.end({ timeout: 0 }));
  const abort = addAbortListener(active, () => void end().catch(() => {}));
  const probes = [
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
  ] as const;
  try {
    const [tasks, unfinished, tools] = await Promise.all(probes);
    active.throwIfAborted();
    if (!tasks || tasks.uncertain) throw unknown();
    if (tasks.active || tasks.queued || unfinished || tools)
      throw new PersonVmError('VM_ACTIVE');
  } finally {
    abort[Symbol.dispose]();
    try {
      await end();
    } finally {
      await Promise.allSettled(probes);
    }
  }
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
      if (!sample.quiet || sample.revision !== census.revision) throw unknown();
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
  withDispatchAuthority(
    signal: AbortSignal,
    work: (active: AbortSignal) => Promise<void>,
  ): Promise<void>;
  assertNoCommittedWake(signal: AbortSignal): Promise<void>;
}) {
  const requestId = randomUUID();
  return trackAccountUpgradeStop(input.binding, requestId, () =>
    runDEntryCutoverWrite('account', input.signal, (assertRelease) =>
      input.vm.stopRunningForUpgrade(
        input.binding,
        requestId,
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
              await input.withDispatchAuthority(checking, async (locked) => {
                await request.assertStopCurrent(locked);
                // The caller can cancel until dispatch. After that, the physical
                // stop owns the join, egress retirement and disk detach receipt.
                await stop(physical);
              });
            },
          };
        },
      ),
    ),
  );
}
