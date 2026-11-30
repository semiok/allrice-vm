import { setTimeout as delay } from 'node:timers/promises';
import {
  sameDEntryEmployeeSessionTarget,
  type DEntryAccountHostKey,
  type DEntryAccountVm,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { readCurrentPersonVmWakeEmployee } from './capabilities/person-vm-scheduled-wake.ts';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data.ts';
import { readDEntryEmployeeSessionOrigin } from './d-entry-employee-session.ts';
import { EmployeeAccessBusyError } from './employees/employee-access-cancellation.ts';

export type DEntryA2RevocationScope = { organizationId: string } & (
  | { kind: 'instance'; workspaceId: string; employeeInstanceId: string }
  | { kind: 'assignment'; workspaceId: string; employeeId: string }
  | { kind: 'member'; workspaceId: string | null; personId: string }
);

function denied(): never {
  throw new DataAccessError('authorization_denied');
}

function orderingKey(organizationId: string) {
  return `allrice-d-entry-a2-write:${organizationId.toLowerCase()}`;
}

async function currentWriteTarget(
  tx: TransactionSql,
  binding: DEntryEmployeeSessionBinding,
) {
  // A mutator can hold its original business row locks before it freezes.
  // Read current authority without row locks, after the shared ordering lock.
  await tx`select pg_advisory_xact_lock_shared(hashtextextended(${orderingKey(binding.organizationId)}, 0))`;
  const origin = await readDEntryEmployeeSessionOrigin(binding, tx);
  if (
    !origin ||
    !sameDEntryEmployeeSessionTarget(binding, origin.binding) ||
    origin.binding.parentNativeSessionId !== binding.parentNativeSessionId ||
    origin.binding.preset.agentPreset !== binding.preset.agentPreset ||
    origin.binding.preset.employeeVersionId !==
      binding.preset.employeeVersionId ||
    origin.binding.preset.employeeRevision !== binding.preset.employeeRevision
  )
    return denied();
  const employee = await readCurrentPersonVmWakeEmployee(
    tx,
    binding,
    binding.employeeInstanceId,
  );
  if (employee?.workspaceId !== binding.workspaceId) return denied();

  const [target] = await tx<{ employee_id: string }[]>`
    select a.employee_id from allrice_chat_sessions s
    join allrice_employee_instances i on i.id=s.employee_instance_id
      and i.organization_id=s.organization_id and i.workspace_id=s.workspace_id
      and i.owner_id=s.owner_id and i.archived_at is null
    join allrice_employee_assignments a on a.id=i.assignment_id
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
      and a.user_id=i.owner_id and a.active
    where s.id=${binding.threadId} and s.organization_id=${binding.organizationId}
      and s.workspace_id=${binding.workspaceId} and s.owner_id=${binding.personId}
      and s.employee_instance_id=${binding.employeeInstanceId}
      and s.archived_at is null and s.visibility='private' and s.execution_generation='4.0'`;
  if (!target) return denied();

  const [frozen] = await tx`select 1 from allrice_d_entry_a2_revocation_freezes
    where organization_id=${binding.organizationId}
    and (
      (scope_kind='instance' and workspace_id=${binding.workspaceId}
        and subject_id=${binding.employeeInstanceId})
      or (scope_kind='assignment' and workspace_id=${binding.workspaceId}
        and subject_id=${target.employee_id})
      or (scope_kind='member' and subject_id=${binding.personId}
        and (workspace_id is null or workspace_id=${binding.workspaceId}))
    )`;
  if (frozen) return denied();
  return target.employee_id;
}

export async function assertDEntryA2WriteOpen(
  tx: TransactionSql,
  binding: DEntryEmployeeSessionBinding,
): Promise<void> {
  await currentWriteTarget(tx, binding);
}

function physicalScope(
  tx: ReturnType<typeof getDatabase> | TransactionSql,
  vm: DEntryAccountVm,
) {
  return tx`organization_id=${vm.organizationId} and person_id=${vm.personId}
    and vm_id=${vm.vmId} and instance_id=${vm.instanceId} and lease_epoch=${vm.leaseEpoch}`;
}

function hostScope(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  jobId: string,
) {
  return tx`${physicalScope(tx, host)} and generation=${host.generation} and job_id=${jobId}`;
}

/** Missing completion evidence is work. An account Host restart on the same
 * physical VM does not make its predecessor's registered writes disappear. */
export async function hasUnfinishedDEntryA2Writes(
  binding: DEntryAccountVm,
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
): Promise<boolean> {
  const [open] = await sql`select 1 from allrice_d_entry_a2_write_operations
    where ${physicalScope(sql, binding)} and finished_at is null limit 1`;
  return Boolean(open);
}

/** The caller holds the A3 writer (physical and Host rows) through commit.
 * Registration is write-ahead. Only a newly committed row permits a spawn. */
export async function recordDEntryA2Write(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  jobId: string,
  binding: DEntryEmployeeSessionBinding,
  operationId: string,
): Promise<void> {
  if (
    host.organizationId !== binding.organizationId ||
    host.personId !== binding.personId ||
    host.vmId !== binding.vmId
  )
    return denied();
  const employeeId = await currentWriteTarget(tx, binding);
  const [accepted] = await tx`insert into allrice_d_entry_a2_write_operations
      (operation_id,organization_id,workspace_id,person_id,employee_instance_id,employee_id,
        vm_id,instance_id,lease_epoch,generation,job_id,native_session_id)
    select ${operationId},${binding.organizationId},${binding.workspaceId},${binding.personId},
      ${binding.employeeInstanceId},${employeeId},${host.vmId},${host.instanceId},${host.leaseEpoch},
      ${host.generation},${jobId},${binding.nativeSessionId}
    from allrice_d_entry_account_hosts where ${hostScope(tx, host, jobId)} and phase='running'
    on conflict (operation_id) do nothing returning operation_id`;
  if (!accepted) return denied();
}

/** Safe to repeat with the original receipt after business or Host revocation.
 * The transport must have authenticated the original Guest namespace join. */
export async function finishDEntryA2Write(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  jobId: string,
  nativeSessionId: string,
  operationId: string,
): Promise<void> {
  const [finished] = await tx`update allrice_d_entry_a2_write_operations
    set finished_at=coalesce(finished_at, clock_timestamp()),
      completion_kind=coalesce(completion_kind, 'guest-joined')
    where operation_id=${operationId} and native_session_id=${nativeSessionId}
      and ${hostScope(tx, host, jobId)}
    returning operation_id`;
  if (!finished) return denied();
}

/** A3 verifies the latest acknowledged Host and positive physical stop
 * under lock. A VM stop also ends namespaces from any of its prior jobs.
 * Their original job and generation remain on the registration. */
export async function settleDEntryA2WritesAfterVmStop(
  tx: TransactionSql,
  vm: DEntryAccountVm,
  receiptId: string,
) {
  await tx`update allrice_d_entry_a2_write_operations
    set finished_at=clock_timestamp(),completion_kind='vm-stopped',stop_receipt=${receiptId}
    where ${physicalScope(tx, vm)} and finished_at is null`;
}

function subject(scope: DEntryA2RevocationScope) {
  switch (scope.kind) {
    case 'instance':
      return scope.employeeInstanceId;
    case 'assignment':
      return scope.employeeId;
    case 'member':
      return scope.personId;
  }
}

async function hasOpenWrites(
  tx: TransactionSql,
  scope: DEntryA2RevocationScope,
) {
  const matches =
    scope.kind === 'instance'
      ? tx`workspace_id=${scope.workspaceId} and employee_instance_id=${scope.employeeInstanceId}`
      : scope.kind === 'assignment'
        ? tx`workspace_id=${scope.workspaceId} and employee_id=${scope.employeeId}`
        : tx`person_id=${scope.personId}
            and (${scope.workspaceId}::uuid is null or workspace_id=${scope.workspaceId})`;
  const [open] = await tx`select 1 from allrice_d_entry_a2_write_operations
    where organization_id=${scope.organizationId} and finished_at is null and ${matches} limit 1`;
  return Boolean(open);
}

async function orderRevocation(
  tx: TransactionSql,
  scope: DEntryA2RevocationScope,
) {
  await tx`select pg_advisory_xact_lock(hashtextextended(${orderingKey(scope.organizationId)}, 0))`;
}

async function releaseFreeze(
  tx: TransactionSql,
  scope: DEntryA2RevocationScope,
) {
  await tx`delete from allrice_d_entry_a2_revocation_freezes
    where organization_id=${scope.organizationId} and scope_kind=${scope.kind}
      and workspace_id is not distinct from ${scope.workspaceId}::uuid
      and subject_id=${subject(scope)}`;
}

const mutationScopes = new WeakMap<TransactionSql, DEntryA2RevocationScope[]>();

class PendingA2WriteDrain extends Error {
  constructor(readonly scope: DEntryA2RevocationScope) {
    super('A2 write drain pending');
  }
}

/** Call after the original authorization and CAS, before any business writes.
 * Its caller must use withDEntryA2RevocationDrain to commit a pending freeze. */
export async function requireDEntryA2RevocationDrain(
  tx: TransactionSql,
  scope: DEntryA2RevocationScope,
): Promise<void> {
  const scopes = mutationScopes.get(tx);
  if (!scopes) throw new Error('A2 write drain transaction required');
  await orderRevocation(tx, scope);
  if (await hasOpenWrites(tx, scope)) {
    await tx`insert into allrice_d_entry_a2_revocation_freezes
      (organization_id,scope_kind,workspace_id,subject_id)
      values (${scope.organizationId},${scope.kind},${scope.workspaceId},${subject(scope)})
      on conflict do nothing`;
    throw new PendingA2WriteDrain(scope);
  }
  scopes.push(scope);
}

type DrainAttempt<T> =
  | { type: 'committed'; value: T }
  | { type: 'pending'; scope: DEntryA2RevocationScope };

type TransactionRunner = <T>(
  operation: (tx: TransactionSql) => Promise<{ value: T }>,
) => Promise<{ value: T }>;

/** Wait without a transaction. The final attempt repeats the full mutation
 * authorization and commits the business change and matching thaw together. */
export async function withDEntryA2RevocationDrain<T>(
  run: TransactionRunner,
  mutate: (tx: TransactionSql) => Promise<T>,
): Promise<T> {
  const deadline = performance.now() + 2_500;
  const committedFreezes = new Map<string, DEntryA2RevocationScope>();
  for (;;) {
    let outcome: DrainAttempt<T>;
    let mutationFailure: { error: unknown } | undefined;
    try {
      ({ value: outcome } = await run<DrainAttempt<T>>(async (tx) => {
        const scopes: DEntryA2RevocationScope[] = [];
        mutationFailure = undefined;
        mutationScopes.set(tx, scopes);
        try {
          const value = await mutate(tx);
          for (const scope of scopes) await releaseFreeze(tx, scope);
          return { value: { type: 'committed', value } };
        } catch (error) {
          if (error instanceof PendingA2WriteDrain)
            return { value: { type: 'pending', scope: error.scope } };
          mutationFailure = { error };
          throw error;
        } finally {
          mutationScopes.delete(tx);
        }
      }));
    } catch (error) {
      // Only a definite callback failure can end this attempt. A transaction
      // or COMMIT of unknown outcome cannot release the old marker.
      if (mutationFailure && Object.is(error, mutationFailure.error)) {
        for (const scope of committedFreezes.values()) {
          try {
            await run(async (tx) => {
              await orderRevocation(tx, scope);
              if (!(await hasOpenWrites(tx, scope)))
                await releaseFreeze(tx, scope);
              return { value: undefined };
            });
          } catch {
            console.warn('[d-entry-a2] revocation freeze cleanup unconfirmed');
          }
        }
      }
      throw error;
    }
    if (outcome.type === 'committed') return outcome.value;
    const { scope } = outcome;
    const address = [
      scope.organizationId,
      scope.kind,
      scope.workspaceId,
      subject(scope),
    ];
    committedFreezes.set(JSON.stringify(address), scope);
    do {
      if (performance.now() >= deadline) throw new EmployeeAccessBusyError();
      await delay(50);
    } while (
      (await run(async (tx) => ({ value: await hasOpenWrites(tx, scope) })))
        .value
    );
  }
}
