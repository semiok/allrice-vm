import { AsyncLocalStorage } from 'node:async_hooks';
import {
  withBoundedPersonVmWakeAuthorityRead,
  withOwnedPersonVmAuthorityTransaction,
  type getDatabase,
} from '@allrice/database';
import {
  PersonVmError,
  PostgresPersonVmStore,
  sameVmBinding,
  type PersonDisk,
  type PersonVmBinding,
  type PersonVmDiskPort,
  type PersonVmLeaseFencePort,
} from '@allrice/person-vm';

const detachAction = 'stop.account-upgrade-detach';
const stop = new AsyncLocalStorage<{
  binding: PersonVmBinding;
  requestId: string | undefined;
  active: boolean;
  owner?: string;
}>();
type Sql = ReturnType<typeof getDatabase>;
type VmLease = Parameters<Parameters<PostgresPersonVmStore['recover']>[2]>[0];

export function isAccountUpgradeStop() {
  return stop.getStore()?.active === true;
}

export async function trackAccountUpgradeStop<T>(
  binding: PersonVmBinding,
  requestId: string | undefined,
  work: () => Promise<T>,
) {
  const scope: NonNullable<ReturnType<typeof stop.getStore>> = {
    binding,
    requestId,
    active: true,
  };
  try {
    return await stop.run(scope, work);
  } finally {
    scope.active = false;
    delete scope.owner;
  }
}

export function rememberAccountUpgradeLease(
  binding: PersonVmBinding,
  owner: string,
) {
  const scope = stop.getStore();
  if (scope?.active && sameVmBinding(scope.binding, binding))
    scope.owner = owner;
}

/** The shared stop records native join before retiring egress and detaching.
 * Record the joined detach before control returns to its terminal row save. */
export function withAccountUpgradeDetachReceipt(
  disk: PersonVmDiskPort,
  database: () => Sql,
): PersonVmDiskPort {
  const detach: PersonVmDiskPort['detach'] = async (
    target,
    signal,
    onDetached,
  ) => {
    await disk.detach(target, signal, onDetached);
    const scope = stop.getStore();
    if (!scope?.owner || !scope.requestId || scope.binding.vmId !== target.vmId)
      return;
    const { binding, owner, requestId } = scope;
    await withOwnedPersonVmAuthorityTransaction(
      database(),
      'isolation level read committed',
      signal,
      async (tx, active) => {
        await tx`set local statement_timeout = '1500ms'`;
        active.throwIfAborted();
        const [checkpoint] = await tx`insert into person_vm_audit
          (vm_id,person_id,organization_id,request_id,action,result,lease_epoch)
          select vm.vm_id,vm.person_id,vm.organization_id,vm.lease_owner,${detachAction},'succeeded',vm.lease_epoch
          from person_virtual_machines vm
          cross join lateral (
            select request_id,result from person_vm_audit a
            where a.person_id=vm.person_id and a.organization_id=vm.organization_id
              and a.vm_id=vm.vm_id and a.lease_epoch=vm.lease_epoch
              and a.action='stop.idle-dispatch' order by a.id desc limit 1
          ) joined
          where vm.person_id=${binding.personId} and vm.organization_id=${binding.organizationId}
            and vm.vm_id=${binding.vmId} and vm.instance_id=${binding.instanceId}
            and vm.lease_epoch=${binding.leaseEpoch} and vm.lease_owner=${owner}
            and vm.disk_retained and vm.disk_tier=${target.tier}
            and joined.request_id=${requestId} and joined.result='succeeded'
          returning id`;
        if (!checkpoint) throw new PersonVmError('LEASE_LOST');
      },
    );
  };
  return new Proxy(disk, {
    get(target, key) {
      if (key === 'detach') return detach;
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function createAccountUpgradeLeaseFence(
  database: Sql,
  verifyDetached: (disk: PersonDisk, active: AbortSignal) => Promise<unknown>,
): PersonVmLeaseFencePort {
  return {
    async confirmSettled(owner, signal) {
      // The store holds its advisory mutex. A receipt from another lease or
      // an orphan with native join only cannot authorize this takeover.
      const row = await withBoundedPersonVmWakeAuthorityRead(
        database,
        signal,
        async (tx) => {
          const [row] = await tx<
            { disk_tier: PersonDisk['tier'] }[]
          >`select vm.disk_tier
          from person_virtual_machines vm
          where vm.person_id=${owner.personId} and vm.vm_id=${owner.vmId}
            and vm.lease_epoch=${owner.leaseEpoch} and vm.lease_owner=${owner.ownerToken}
            and vm.disk_retained and vm.native_created and vm.phase<>'deleted'
            and exists (select 1 from person_vm_audit a
              where a.vm_id=vm.vm_id and a.person_id=vm.person_id
                and a.organization_id=vm.organization_id and a.lease_epoch=vm.lease_epoch
                and a.request_id=vm.lease_owner and a.action=${detachAction} and a.result='succeeded')`;
          return row;
        },
      );
      if (!row) throw new PersonVmError('LEASE_CONFLICT');
      await verifyDetached({ vmId: owner.vmId, tier: row.disk_tier }, signal);
      signal.throwIfAborted();
    },
  };
}

/** The store has proved the prior owner settled before running this callback.
 * Both local and cross-process recovery of a joined stop use the new lease
 * token for any detach receipt. */
export class AccountUpgradeVmStore extends PostgresPersonVmStore {
  private async replayJoinedStop<T>(
    lease: VmLease,
    work: (lease: VmLease) => Promise<T>,
  ) {
    const row = lease.row;
    const owner = lease.ownerToken;
    if (!owner || !row?.instanceId) return work(lease);
    const binding = { ...row, instanceId: row.instanceId };
    const attempt = await lease.idleStopReceipt?.(binding);
    if (!attempt) return work(lease);
    return trackAccountUpgradeStop(binding, attempt.requestId, () => {
      rememberAccountUpgradeLease(binding, owner);
      return work(lease);
    });
  }

  override withLease<T>(
    personId: string,
    options: Parameters<PostgresPersonVmStore['withLease']>[1],
    work: (lease: VmLease) => Promise<T>,
  ) {
    // The previous owner may have released normally after an incomplete
    // detach. Maintenance can replay its join under a regular new lease.
    const scope = stop.getStore();
    return super.withLease(
      personId,
      options,
      scope?.active && scope.binding.personId === personId
        ? (lease) => this.replayJoinedStop(lease, work)
        : work,
    );
  }

  override recover<T>(
    personId: string,
    options: Parameters<PostgresPersonVmStore['recover']>[1],
    work: (lease: VmLease) => Promise<T>,
  ) {
    return super.recover(personId, options, (lease) =>
      this.replayJoinedStop(lease, work),
    );
  }
}
