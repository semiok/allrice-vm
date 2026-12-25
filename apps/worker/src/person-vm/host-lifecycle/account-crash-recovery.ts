import {
  activeDEntryA2Write,
  dEntryHostToolOperationOrigins,
  readDEntryUpgradeBatch,
  readDEntryUpgradeQueue,
} from '@allrice/database';
import {
  PersonVmError,
  sameVmBinding,
  type PersonVmStorageProvider,
  type PersonVmBinding,
  type PersonVmEgressReceipt,
  type PostgresPersonVmStore,
} from '@allrice/person-vm';
import type { BusinessTransaction } from '../production-dentry-business.js';
import {
  assertNoPreviousWorker,
  withPreviousGatewayFenced,
} from '../production-upgrade-fence.js';

/** Pin current caller authority and cutover on the crash publication transaction. */
export type AccountCrashStopAuthority = (
  signal: AbortSignal,
  tx: BusinessTransaction,
  deferDenialAudit: (record: () => Promise<void>) => void,
) => Promise<void>;

export function accountGatewayReceipt(
  binding: PersonVmBinding,
  row: {
    egressReceipt: PersonVmEgressReceipt | null;
    gatewayPorts: readonly number[];
  },
) {
  const receipt = row.egressReceipt;
  const [port] = row.gatewayPorts;
  if (
    !receipt?.binding ||
    !sameVmBinding(binding, receipt.binding) ||
    typeof receipt.bindingId !== 'string' ||
    !receipt.bindingId ||
    row.gatewayPorts.length !== 1 ||
    port === undefined ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !Array.isArray(receipt.gatewayPorts) ||
    receipt.gatewayPorts.length !== 1 ||
    receipt.gatewayPorts[0] !== port
  )
    throw new PersonVmError('EGRESS_BINDING_INVALID');
  return receipt;
}

/** Confirm only a running account whose exact disk is already detached. No
 * attach, stop command or durable lease is needed to publish the crash. */
export function createAccountCrashRecovery(input: {
  store: Pick<PostgresPersonVmStore, 'withRunningGatewayFence'>;
  disk: Pick<
    PersonVmStorageProvider['runtime'],
    'inspectMount' | 'verifyDeletionDetached'
  >;
  diskRoot: string;
  nativeBinary: string;
  listenAddress: string | undefined;
  hasLocalOwner(binding: PersonVmBinding): boolean;
}) {
  return async (
    binding: PersonVmBinding,
    requestId: string,
    signal: AbortSignal,
    authorize: AccountCrashStopAuthority,
  ): Promise<boolean> => {
    if (input.hasLocalOwner(binding)) return false;
    const denialAudits: (() => Promise<void>)[] = [];
    try {
      return await input.store.withRunningGatewayFence(
        binding,
        signal,
        async (row, scope) => {
          if (input.hasLocalOwner(binding)) return false;
          const disk = { vmId: binding.vmId, tier: row.diskTier };
          // `absent` here includes the PR-9D image/volume/key attestation.
          const mount = await input.disk.inspectMount(disk, scope.signal);
          if (mount.state === 'attached') return false;
          if (mount.state !== 'absent')
            throw new PersonVmError('ACTIVITY_UNKNOWN');
          const receipt = accountGatewayReceipt(binding, row);
          if (!input.listenAddress)
            throw new PersonVmError('EGRESS_UNAVAILABLE');
          return withPreviousGatewayFenced(
            input.listenAddress,
            receipt.gatewayPorts,
            scope.signal,
            async () => {
              await input.disk.verifyDeletionDetached(disk, scope.signal);
              await assertNoPreviousWorker(input.diskRoot, scope.signal, {
                vmId: binding.vmId,
                nativeBinary: input.nativeBinary,
              });
              if (input.hasLocalOwner(binding))
                throw new PersonVmError('ACTIVITY_UNKNOWN');
              await scope.recordDetachedCrash(
                requestId,
                (tx) =>
                  authorize(scope.signal, tx, (record) =>
                    denialAudits.push(record),
                  ),
                async (tx) => {
                  const [host] = await tx<
                    { generation: string; phase: 'running' | 'stopped' }[]
                  >`select generation, phase
                    from allrice_d_entry_account_hosts where person_id=${binding.personId}
                      and organization_id=${binding.organizationId} and vm_id=${binding.vmId}
                      and instance_id=${binding.instanceId} and lease_epoch=${binding.leaseEpoch}
                      and (phase='running' or (phase='stopped' and stop_receipt is not null))
                    for update nowait`;
                  if (!host) throw new PersonVmError('ACTIVITY_UNKNOWN');
                  if (host.phase === 'stopped') {
                    // A prior Guest join can stop A3 before physical cleanup.
                    // Keep its receipt and check work across the retained VM,
                    // including writes and tools from older Host generations.
                    const [effect] = await tx`
                      select 1 from allrice_d_entry_a2_write_operations w
                      where organization_id=${binding.organizationId} and person_id=${binding.personId}
                        and vm_id=${binding.vmId} and ${activeDEntryA2Write(tx, 'w')}
                      union all
                      select 1 ${dEntryHostToolOperationOrigins(tx, binding)}
                      limit 1`;
                    if (effect) throw new PersonVmError('ACTIVITY_UNKNOWN');
                    const { tasks } = await readDEntryUpgradeQueue(tx, {
                      ...binding,
                      generation: host.generation,
                    });
                    if (
                      tasks.some(
                        ({ disposition }) =>
                          disposition === 'active' ||
                          disposition === 'unconfirmed',
                      )
                    )
                      throw new PersonVmError('ACTIVITY_UNKNOWN');
                    return;
                  }
                  const { blocker } = await readDEntryUpgradeBatch(tx, [
                    binding,
                  ]);
                  if (blocker) throw new PersonVmError('ACTIVITY_UNKNOWN');
                  const [stopped] =
                    await tx`update allrice_d_entry_account_hosts
                    set phase='stopped',stop_reason='crash',stop_receipt=${requestId}
                    where person_id=${binding.personId} and generation=${host.generation}
                    returning person_id`;
                  if (!stopped) throw new PersonVmError('LEASE_LOST');
                },
              );
              return true;
            },
          );
        },
      );
    } catch (cause) {
      if (
        cause &&
        typeof cause === 'object' &&
        'code' in cause &&
        cause.code === '55P03'
      )
        throw new PersonVmError('ACTIVITY_UNKNOWN', { cause });
      throw cause;
    } finally {
      const outcomes = await Promise.allSettled(
        denialAudits.map((record) => Promise.resolve().then(record)),
      );
      if (outcomes.some(({ status }) => status === 'rejected'))
        console.error(
          '[person-vm] deferred crash recovery denial audit failed',
          {
            personId: binding.personId,
          },
        );
    }
  };
}
