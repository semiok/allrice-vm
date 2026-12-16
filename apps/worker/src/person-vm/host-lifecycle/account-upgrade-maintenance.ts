import {
  sameDEntryAccountVm,
  type DEntryAccountHostStop,
  type RequestContext,
} from '@allrice/contracts';
import {
  createDEntryAccountHostStore,
  hasUnfinishedDEntryA2Writes,
  hasUnfinishedDEntryHostToolOperations,
  readDEntryUpgradeQueue,
  requireCurrentPlatformAdmin,
  type getDatabase,
} from '@allrice/database';
import {
  PersonVmError,
  type PersonVmAdmissionHost,
  type PersonVmBinding,
  type PersonVmStore,
} from '@allrice/person-vm';
import type { BusinessTransaction } from '../production-dentry-business.js';
import {
  readAccountUpgradeBlockers,
  verifyAccountPermitRecovery,
  withAccountUpgradeAuthority,
} from './account-upgrade-drain.js';
import { withAccountUpgradeDatabase } from './account-upgrade-read.js';

export const upgradeMaintenanceOperations = [
  'inspect-upgrade-blockers',
  'reconcile-upgrade-blockers',
  'handoff-confirmed-inactive',
] as const;
export type UpgradeMaintenanceRequest = Readonly<{
  operation: (typeof upgradeMaintenanceOperations)[number];
  bootId: string;
  personId: string;
  vmId: string;
  generation: string;
}>;

export async function reclaimStoppedAccountPermits(
  database: ReturnType<typeof getDatabase>,
  admission: Pick<PersonVmAdmissionHost, 'recoverFencedPredecessorPermits'>,
  tx: BusinessTransaction,
  context: RequestContext,
  proof: DEntryAccountHostStop,
  signal: AbortSignal,
) {
  if (proof.kind !== 'vm-stopped') throw new PersonVmError('ACTIVITY_UNKNOWN');
  return withAccountUpgradeAuthority(
    database,
    context,
    signal,
    (active) =>
      admission.recoverFencedPredecessorPermits(
        proof.host,
        { leaseOwner: null, egressReceipt: null },
        tx,
        active,
        (permitInventory) =>
          verifyAccountPermitRecovery({
            tx,
            binding: proof.host,
            proof: { kind: 'recorded-stop', receiptId: proof.receiptId },
            permitInventory,
            requestId: context.requestId,
            generation: proof.host.generation,
            async assertAuthority() {
              await requireCurrentPlatformAdmin(context, tx, false);
              active.throwIfAborted();
            },
          }),
      ),
    tx,
  );
}

export function createAccountUpgradeMaintenance(input: {
  database: ReturnType<typeof getDatabase>;
  vm: Pick<PersonVmStore, 'read'>;
  admission: Pick<
    PersonVmAdmissionHost,
    'recoverJoinedPermits' | 'recoverFencedPredecessorPermits'
  >;
  recoverPredecessor(
    context: RequestContext,
    host: PersonVmBinding & { generation: string },
    signal: AbortSignal,
  ): Promise<void>;
  withPredecessorFence(
    binding: PersonVmBinding,
    ports: readonly number[],
    signal: AbortSignal,
    work: () => Promise<boolean>,
  ): Promise<boolean>;
}) {
  const { database } = input;
  return async (
    context: RequestContext,
    target: UpgradeMaintenanceRequest,
    signal: AbortSignal,
    publish: (result: object) => void,
  ) => {
    await withAccountUpgradeDatabase(database, signal, (sql) =>
      requireCurrentPlatformAdmin(context, sql, false),
    );
    const account = createDEntryAccountHostStore(database);
    async function inspect() {
      const host = await withAccountUpgradeDatabase(database, signal, (sql) =>
        createDEntryAccountHostStore(sql).read(target.personId),
      );
      if (
        host?.key.vmId !== target.vmId ||
        host.key.generation !== target.generation
      )
        throw new PersonVmError('LEASE_LOST');
      const physical = await input.vm.read(host.key.personId, signal);
      const stopped =
        physical?.instanceId &&
        !physical.leaseOwner &&
        !physical.egressReceipt &&
        (physical.phase === 'stopped' || physical.phase === 'cold') &&
        sameDEntryAccountVm(
          { ...physical, instanceId: physical.instanceId },
          host.key,
        );
      const proof = stopped
        ? await withAccountUpgradeDatabase(database, signal, (sql) =>
            createDEntryAccountHostStore(sql).readPhysicalStop(host.key),
          )
        : null;
      const blockers = await readAccountUpgradeBlockers(
        database,
        host.key,
        signal,
        { joined: Boolean(proof) },
      );
      const permits = await withAccountUpgradeDatabase(
        database,
        signal,
        async (sql) =>
          (
            await sql`select 1 from person_vm_admission_permits
          where person_id=${target.personId} limit 1`
          ).length > 0,
      );
      return {
        host: {
          ...host.key,
          phase: host.phase,
          jobId: host.jobId,
          stopId: host.stopId,
        },
        physical: physical && {
          phase: physical.phase,
          vmId: physical.vmId,
          instanceId: physical.instanceId,
          leaseEpoch: physical.leaseEpoch,
          leaseOccupied: Boolean(physical.leaseOwner),
          diskRetained: physical.diskRetained,
          gatewayPorts: physical.gatewayPorts,
        },
        proof,
        blockers: { ...blockers, permits },
      };
    }
    const audit = (
      tx: BusinessTransaction,
      phase: string,
      data: Record<string, unknown>,
    ) => tx`insert into allrice_audit_events
      (organization_id, actor_id, action, resource_type, resource_id, decision, reason, request_id, metadata)
      values (${context.organizationId},${context.actor.id},${'person_vm.' + target.operation},
        'person_vm',${target.vmId},'recorded',${phase},${context.requestId},
        ${tx.json({ target, ...data })})`;
    function withTarget<T>(run: (tx: BusinessTransaction) => Promise<T>) {
      return withAccountUpgradeDatabase(database, signal, (sql) =>
        sql.begin(async (tx) => {
          // Serialize publication with revocation and the exact VM/Host.
          // The socket callback buffers the response without waiting on I/O.
          await requireCurrentPlatformAdmin(context, tx);
          const [vm] = await tx`select 1 from person_virtual_machines
            where person_id=${target.personId} and vm_id=${target.vmId} for share`;
          if (!vm) throw new PersonVmError('LEASE_LOST');
          const [row] = await tx`select 1 from person_virtual_machines vm
            join allrice_d_entry_account_hosts host using (person_id,organization_id,vm_id)
            where host.person_id=${target.personId} and host.vm_id=${target.vmId}
              and host.generation=${target.generation}
              and vm.instance_id=host.instance_id and vm.lease_epoch=host.lease_epoch
            for share of host`;
          if (!row) throw new PersonVmError('LEASE_LOST');
          signal.throwIfAborted();
          return run(tx);
        }),
      );
    }
    let before: Awaited<ReturnType<typeof inspect>> | undefined;
    let after: typeof before;
    try {
      before = await inspect();
      const sampled = before;
      if (target.operation === 'inspect-upgrade-blockers') {
        await withTarget((tx) =>
          audit(tx, 'inspected', { before, after: before }),
        );
        await withTarget(async () => publish(sampled));
        return;
      }
      await withTarget((tx) => audit(tx, 'started', { before }));
      await input.admission.recoverJoinedPermits(target.personId, signal, true);
      let current = await inspect();
      if (!current.proof) {
        await input.recoverPredecessor(context, current.host, signal);
        current = await inspect();
      }
      const { proof, blockers, physical } = current;
      if (!proof) throw new PersonVmError('ACTIVITY_UNKNOWN');
      const host = proof.host;
      const confirm = () =>
        account.confirmStopped(proof, {
          async authorize(tx) {
            if (blockers.permits)
              await reclaimStoppedAccountPermits(
                database,
                input.admission,
                tx,
                context,
                proof,
                signal,
              );
            else await requireCurrentPlatformAdmin(context, tx);
          },
          async verify(tx) {
            // The existing path already locked the exact VM and A3 records.
            await requireCurrentPlatformAdmin(context, tx, false);
            signal.throwIfAborted();
            const [stopped] = await tx`select 1 from person_virtual_machines
            where person_id=${host.personId} and organization_id=${host.organizationId}
              and vm_id=${host.vmId} and instance_id=${host.instanceId} and lease_epoch=${host.leaseEpoch}
              and phase in ('stopped','cold') and lease_owner is null and egress_receipt is null`;
            if (!stopped) throw new PersonVmError('LEASE_LOST');
            const [permit] = await tx`select 1 from person_vm_admission_permits
            where person_id=${host.personId} limit 1`;
            if (permit) throw new PersonVmError('ACTIVITY_UNKNOWN');
            if (target.operation === 'handoff-confirmed-inactive') {
              const { tasks } = await readDEntryUpgradeQueue(tx, host, true);
              if (
                tasks.some(
                  ({ disposition }) =>
                    disposition === 'active' || disposition === 'unconfirmed',
                ) ||
                (await hasUnfinishedDEntryA2Writes(host, tx)) ||
                (await hasUnfinishedDEntryHostToolOperations(host, tx))
              )
                throw new PersonVmError('ACTIVITY_UNKNOWN');
            }
          },
          async confirm(tx) {
            const queue = await readDEntryUpgradeQueue(tx, host, true);
            const writes = await hasUnfinishedDEntryA2Writes(host, tx);
            const tools = await hasUnfinishedDEntryHostToolOperations(host, tx);
            after = {
              ...current,
              host: { ...current.host, phase: 'stopped' },
              blockers: { ...queue, writes, tools, permits: false },
            };
            // Commit the before/after audit with the A3 stop confirmation.
            await audit(tx, 'completed', {
              before,
              after,
              action: 'confirmStopped',
            });
          },
        });
      const confirmed = blockers.permits
        ? await input.withPredecessorFence(
            host,
            physical?.gatewayPorts ?? [],
            signal,
            confirm,
          )
        : await confirm();
      if (!confirmed || !after) throw new PersonVmError('LEASE_LOST');
      const result = after;
      await withTarget(async () => publish(result));
    } catch (error) {
      // The request may have disconnected or lost authority after its audit
      // started. The already verified actor owns this append-only outcome.
      const current = signal.aborted ? null : await inspect().catch(() => null);
      await withAccountUpgradeDatabase(
        database,
        AbortSignal.timeout(2500),
        (sql) =>
          sql.begin(async (tx) => {
            await audit(tx, before ? 'unconfirmed' : 'target_unconfirmed', {
              before: before ?? null,
              after: after ?? current,
              code:
                error instanceof PersonVmError
                  ? error.code
                  : signal.aborted
                    ? 'REQUEST_ENDED'
                    : 'RECONCILIATION_UNCONFIRMED',
            });
          }),
      );
      throw error;
    }
  };
}
