import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import type {
  DEntryAccountHostKey,
  DEntryAccountHostStop,
} from '@allrice/contracts';
import {
  createDedicatedDatabase,
  createDEntryAccountHostStore,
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
  type PersonVmLeaseOwner,
  type PersonVmLeaseFencePort,
  type PersonVmSqlFactory,
} from '@allrice/person-vm';
import type { BusinessTransaction } from '../production-dentry-business.js';
import { withAccountUpgradeDatabase } from './account-upgrade-read.js';

const detachAction = 'stop.account-upgrade-detach';
const sqlLimits = { max: 1, lockTimeoutMs: 500, statementTimeoutMs: 1500 };
const sqlJoinMs = 2500;
const stop = new AsyncLocalStorage<{
  binding: PersonVmBinding;
  requestId: string | undefined;
  active: boolean;
  owner?: string;
}>();
type Sql = ReturnType<typeof getDatabase>;
type VmLease = Parameters<Parameters<PostgresPersonVmStore['recover']>[2]>[0];
type UpgradeLeaseConnection = {
  client: Sql;
  signal: AbortSignal;
  opened: boolean;
  predecessorFailure?: unknown;
  detachedPredecessor?: {
    readonly binding: PersonVmBinding;
    readonly owner: string;
    readonly tier: PersonDisk['tier'];
  };
};
const claimingLease = new AsyncLocalStorage<UpgradeLeaseConnection>();
export function openAccountPhysicalSql(database: Sql) {
  const claim = claimingLease.getStore();
  if (!claim || claim.opened)
    return createDedicatedDatabase(
      database,
      isAccountUpgradeStop() ? sqlLimits : undefined,
    );
  claim.opened = true;
  return claim.client;
}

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
    options,
  ) => {
    await disk.detach(target, signal, onDetached, options);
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

class AccountRecoveryDiskMounted extends PersonVmError {
  constructor() {
    super('CLEANUP_INCOMPLETE');
  }
}

export function createAccountUpgradeLeaseFence(
  database: Sql,
  readMount: (
    disk: PersonDisk,
    active: AbortSignal,
  ) => Promise<'absent' | 'attached' | 'unknown'>,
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
            {
              disk_tier: PersonDisk['tier'];
              instance_id: string | null;
              organization_id: string;
            }[]
          >`select vm.disk_tier, vm.instance_id, vm.organization_id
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
      if (!row?.instance_id) throw new PersonVmError('LEASE_CONFLICT');
      const mount = await readMount(
        { vmId: owner.vmId, tier: row.disk_tier },
        signal,
      );
      signal.throwIfAborted();
      if (mount === 'attached') throw new AccountRecoveryDiskMounted();
      if (mount !== 'absent') throw new PersonVmError('ACTIVITY_UNKNOWN');
      const claim = claimingLease.getStore();
      if (claim)
        claim.detachedPredecessor = {
          binding: {
            personId: owner.personId,
            vmId: owner.vmId,
            organizationId: row.organization_id,
            instanceId: row.instance_id,
            leaseEpoch: owner.leaseEpoch,
          },
          owner: owner.ownerToken,
          tier: row.disk_tier,
        };
    },
  };
}

/** Find an A3 confirmation by its exact terminal binding even after the
 * physical lease has cleared. Physical publication and A3 are separate commits. */
export async function reconcileAccountUpgradeReceipts(
  database: Sql,
  signal: AbortSignal,
  recovery?: {
    withFence(
      binding: PersonVmBinding,
      ports: readonly number[],
      signal: AbortSignal,
      work: () => Promise<boolean>,
    ): Promise<boolean>;
    reclaim(
      tx: BusinessTransaction,
      proof: DEntryAccountHostStop,
    ): Promise<void>;
  },
) {
  type PendingHost = DEntryAccountHostKey & {
    owner: string | null;
    ports: number[];
    permits: boolean;
  };
  const pending = await withAccountUpgradeDatabase(
    database,
    signal,
    (sql) => sql<PendingHost[]>`select
        host.person_id as "personId",host.organization_id as "organizationId",
        host.vm_id as "vmId",host.instance_id as "instanceId",
        host.lease_epoch as "leaseEpoch",host.generation,vm.lease_owner as owner,
        vm.gateway_ports as ports, exists (
          select 1 from person_vm_admission_permits permit where permit.person_id=vm.person_id
        ) as permits
      from allrice_d_entry_account_hosts host
      join person_virtual_machines vm using (person_id,organization_id,vm_id)
      where vm.disk_retained and (
        (vm.instance_id=host.instance_id and vm.lease_epoch=host.lease_epoch
          and vm.phase in ('stopped','cold') and vm.stopped_at is not null and vm.egress_receipt is null
          and (host.phase<>'stopped' or (${recovery !== undefined} and exists (
            select 1 from person_vm_admission_permits permit where permit.person_id=vm.person_id
          ))))
        or (host.phase<>'stopped' and vm.lease_epoch>host.lease_epoch
          and vm.instance_id is distinct from host.instance_id)
      ) order by host.person_id`,
  );
  const failures: unknown[] = [];
  for (const { owner, ports, permits, ...row } of pending) {
    signal.throwIfAborted();
    const host = { ...row, leaseEpoch: Number(row.leaseEpoch) };
    try {
      if (owner) throw new PersonVmError('LEASE_CONFLICT');
      if (permits && !recovery) continue;
      const proof = await withAccountUpgradeDatabase(database, signal, (sql) =>
        createDEntryAccountHostStore(sql).readPhysicalStop(host),
      );
      if (!proof)
        throw new PersonVmError(
          permits ? 'ACTIVITY_UNKNOWN' : 'CLEANUP_INCOMPLETE',
        );
      const confirm = () =>
        withAccountUpgradeDatabase(database, signal, (sql) =>
          createDEntryAccountHostStore(sql).confirmStopped(
            proof,
            permits && recovery
              ? {
                  authorize: (tx) => recovery.reclaim(tx, proof),
                  async verify() {
                    signal.throwIfAborted();
                  },
                  async confirm() {},
                }
              : undefined,
          ),
        );
      const confirmed =
        permits && recovery
          ? await recovery.withFence(host, ports, signal, confirm)
          : await confirm();
      if (!confirmed) throw new PersonVmError('CLEANUP_INCOMPLETE');
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new PersonVmError(
      failures.some(
        (error) =>
          error instanceof PersonVmError && error.code === 'ACTIVITY_UNKNOWN',
      )
        ? 'ACTIVITY_UNKNOWN'
        : 'CLEANUP_INCOMPLETE',
      { cause: new AggregateError(failures) },
    );
  if (recovery) {
    const [remaining] = await withAccountUpgradeDatabase(
      database,
      signal,
      (sql) =>
        sql`select 1 from person_vm_admission_permits permit
        join person_virtual_machines vm using (person_id)
        where vm.phase in ('stopped','cold') limit 1`,
    );
    if (remaining) throw new PersonVmError('ACTIVITY_UNKNOWN');
  }
}

/** The store has proved the prior owner settled before running this callback.
 * Both local and cross-process recovery of a joined stop use the new lease
 * token for any detach receipt. */
export class AccountUpgradeVmStore extends PostgresPersonVmStore {
  constructor(
    private readonly openAccountSql: PersonVmSqlFactory,
    private readonly upgradeFence?: PersonVmLeaseFencePort,
    capacity?: ConstructorParameters<typeof PostgresPersonVmStore>[2],
  ) {
    super(
      openAccountSql,
      upgradeFence && {
        async confirmSettled(owner, signal) {
          const connection = claimingLease.getStore();
          if (!connection) return upgradeFence.confirmSettled(owner, signal);
          signal.throwIfAborted();
          const detached = connection.detachedPredecessor;
          if (
            !detached ||
            detached.owner !== owner.ownerToken ||
            detached.binding.personId !== owner.personId ||
            detached.binding.vmId !== owner.vmId ||
            detached.binding.leaseEpoch !== owner.leaseEpoch
          )
            throw new PersonVmError('LEASE_CONFLICT', {
              cause: connection.predecessorFailure,
            });
        },
      },
      capacity,
    );
  }

  private async withBoundedClaim<T>(
    run: (work: (lease: VmLease) => Promise<T>) => Promise<T>,
    work: (lease: VmLease) => Promise<T>,
  ) {
    const client = claimingLease.exit(this.openAccountSql);
    const connection = { options: { ...client.options } };
    const disconnected = new AbortController();
    const claim: UpgradeLeaseConnection = {
      client,
      signal: disconnected.signal,
      opened: false,
    };
    const onclose = client.options.onclose;
    client.options.onclose = (id) => {
      if (!claim.opened) {
        disconnected.abort(new PersonVmError('LEASE_LOST'));
        void client.end({ timeout: 0 }).catch(() => {});
      }
      onclose?.(id);
    };
    const setup = AbortSignal.timeout(sqlJoinMs);
    const abort = addAbortListener(
      setup,
      () => void client.end({ timeout: 0 }).catch(() => {}),
    );
    let release: ReturnType<typeof addAbortListener> | undefined;
    let joiningRelease: Promise<void> | undefined;
    try {
      const [backend] = await client<{ pid: number; started: string }[]>`select
        pid, extract(epoch from backend_start)::text as started
        from pg_stat_activity where pid=pg_backend_pid()`;
      if (!backend) throw new PersonVmError('PROVIDER_FAILED');
      const releaseName = 'allrice-drain:' + randomUUID();
      const joinRelease = async () => {
        try {
          await withAccountUpgradeDatabase(
            connection,
            AbortSignal.timeout(sqlJoinMs),
            async (sql) => {
              const [session] = await sql<{ joined: boolean }[]>`select
                case when application_name=${releaseName}
                  then pg_terminate_backend(pid, 1000) else false end as joined
                from pg_stat_activity
                where pid=${backend.pid} and extract(epoch from backend_start)::text=${backend.started}
                  and usename=current_user and datname=current_database()`;
              if (session && !session.joined)
                throw new PersonVmError('CLEANUP_INCOMPLETE');
            },
          );
        } finally {
          await client.end({ timeout: 0 });
        }
      };
      setup.throwIfAborted();
      claim.signal.throwIfAborted();
      abort[Symbol.dispose]();
      return await claimingLease.run(claim, () =>
        run(async (lease) => {
          if (!claim.opened) throw new PersonVmError('PROVIDER_FAILED');
          try {
            return await work(lease);
          } finally {
            if (!lease.signal.aborted) {
              await client`select set_config('lock_timeout', '0', false),
                set_config('statement_timeout', '0', false),
                set_config('client_connection_check_interval', '100ms', false),
                set_config('application_name', ${releaseName}, false)`;
              // The physical callback has joined. If the release stalls, join
              // just this SQL backend, including its server-side advisory lock.
              release = addAbortListener(AbortSignal.timeout(sqlJoinMs), () => {
                joiningRelease = joinRelease();
                void joiningRelease.catch(() => {});
              });
            }
          }
        }),
      );
    } catch (cause) {
      if (
        cause &&
        typeof cause === 'object' &&
        'code' in cause &&
        (cause.code === '55P03' || cause.code === '57014')
      )
        throw new PersonVmError('LEASE_CONFLICT', { cause });
      throw cause;
    } finally {
      abort[Symbol.dispose]();
      release?.[Symbol.dispose]();
      await joiningRelease;
      await client.end({ timeout: 0 });
    }
  }
  private async replayJoinedStop<T>(
    lease: VmLease,
    work: (lease: VmLease) => Promise<T>,
  ) {
    const row = lease.row;
    const owner = lease.ownerToken;
    if (!owner || !row?.instanceId) return work(lease);
    const binding = { ...row, instanceId: row.instanceId };
    const attempt = await lease.idleStopReceipt?.(binding);
    if (!attempt) {
      if (
        isAccountUpgradeStop() &&
        (await lease.hasUnjoinedIdleStop?.(binding))
      )
        throw new PersonVmError('CLEANUP_INCOMPLETE');
      return work(lease);
    }
    return trackAccountUpgradeStop(binding, attempt.requestId, () => {
      rememberAccountUpgradeLease(binding, owner);
      return work(lease);
    });
  }

  override withLease<T>(
    personId: string,
    options: Parameters<PostgresPersonVmStore['withLease']>[1],
    work: (lease: VmLease) => Promise<T>,
  ): Promise<T> {
    // The previous owner may have released normally after an incomplete
    // detach. Maintenance can replay its join under a regular new lease.
    const scope = stop.getStore();
    if (
      options.readOnlyInspection ||
      !scope?.active ||
      scope.binding.personId !== personId
    )
      return super.withLease(personId, options, work);
    return this.withBoundedClaim<T>(
      (joined) =>
        super.withLease<T>(
          personId,
          {
            ...options,
            // The store still requires its own joined-session proof for the
            // previous token. An unknown native join is checked separately.
            localEntryRecovery: options.localEntryRecovery ?? scope.binding,
          },
          joined,
        ),
      (lease) => this.replayJoinedStop(lease, work),
    );
  }

  override recover<T>(
    personId: string,
    options: Parameters<PostgresPersonVmStore['recover']>[1],
    work: (lease: VmLease) => Promise<T>,
  ): Promise<T> {
    const replay = (lease: VmLease) => this.replayJoinedStop(lease, work);
    if (!isAccountUpgradeStop())
      return super.recover<T>(personId, options, replay);
    return this.withBoundedClaim<T>(async (joined) => {
      const connection = claimingLease.getStore();
      if (!connection) throw new PersonVmError('LEASE_LOST');
      const { client } = connection;
      const signal = AbortSignal.any([options.signal, connection.signal]);
      const recovery = { ...options, signal };
      signal.throwIfAborted();
      // The base store reenters this session lock and closes the one client
      // after settlement. Neither the proof nor the prior owner can change
      // via another VM lifecycle operation while we prepare the claim.
      const [gate] = await client<{ locked: boolean }[]>`select
        pg_try_advisory_lock(hashtextextended(${'person-vm:' + personId.toLowerCase()},0)) as locked`;
      if (!gate?.locked) throw new PersonVmError('LEASE_CONFLICT');
      const [prior] = await client<
        (PersonVmLeaseOwner & { expiresAt: Date | null })[]
      >`select
          vm.person_id as "personId",vm.vm_id as "vmId",
          vm.lease_owner as "ownerToken",vm.lease_epoch as "leaseEpoch",
          vm.lease_expires_at as "expiresAt"
        from person_virtual_machines vm
        where vm.person_id=${personId}
          and vm.lease_owner is not null
          and exists (select 1 from person_vm_audit a
            where a.vm_id=vm.vm_id and a.person_id=vm.person_id
              and a.organization_id=vm.organization_id and a.lease_epoch=vm.lease_epoch
              and a.request_id=vm.lease_owner and a.action=${detachAction}
              and a.result='succeeded')`;
      if (prior) {
        if (!prior.expiresAt || prior.expiresAt > options.now())
          throw new PersonVmError('LEASE_CONFLICT');
        if (!this.upgradeFence) throw new PersonVmError('LEASE_CONFLICT');
        try {
          await this.upgradeFence.confirmSettled(
            { ...prior, leaseEpoch: Number(prior.leaseEpoch) },
            signal,
          );
        } catch (cause) {
          signal.throwIfAborted();
          if (!(cause instanceof AccountRecoveryDiskMounted)) throw cause;
          connection.predecessorFailure = cause;
        }
      }
      signal.throwIfAborted();
      const predecessor = connection.detachedPredecessor;
      // An earlier replay may already have mounted the disk. The store can
      // still use its own settlement proof, using its ordinary autocommit
      // claim. A different Worker must pass the verified detach fence.
      if (!predecessor) return super.recover<T>(personId, recovery, joined);

      // Claim the new token and transfer the verified detached state in one
      // transaction. Lock the rows and tables up front, so a claim conflict
      // returns its original PG error before entering the store's cleanup.
      await client.unsafe('begin');
      await client`lock table person_virtual_machines, person_vm_audit in row exclusive mode`;
      const [locked] = await client`select 1 from person_virtual_machines
        where person_id=${personId} and lease_owner=${predecessor.owner} for update`;
      if (!locked) throw new PersonVmError('LEASE_CONFLICT');
      signal.throwIfAborted();
      return super.recover<T>(personId, recovery, async (lease) => {
        try {
          const row = lease.row;
          const owner = lease.ownerToken;
          if (
            !row?.instanceId ||
            !owner ||
            predecessor.owner === owner ||
            predecessor.tier !== row.diskTier ||
            !sameVmBinding(predecessor.binding, {
              ...row,
              instanceId: row.instanceId,
            })
          )
            throw new PersonVmError('LEASE_LOST');
          await lease.audit(row, {
            requestId: owner,
            action: detachAction,
            result: 'succeeded',
          });
          await client.unsafe('commit');
        } catch (cause) {
          if (!lease.signal.aborted) await client.unsafe('rollback');
          throw cause;
        }
        return joined(lease);
      });
    }, replay);
  }
}
