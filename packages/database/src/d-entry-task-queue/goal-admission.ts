import { isDeepStrictEqual } from 'node:util';
import type { TransactionSql } from 'postgres';
import {
  DEntryGoalModelReceiptSchema,
  sameDEntryAccountHost,
  type DEntryEmployeeSessionBinding,
  type DEntryGoalModelReceipt,
  type DEntryGoalScope,
} from '@allrice/contracts';
import { readContentPrincipal } from '../content-maintenance.ts';
import { goalEvidence, splitGoalAttempt } from '../d-entry-goal-evidence.ts';
import { deny } from './errors.ts';
import { claim, hasGoalFirstAcceptance } from './receipts.ts';
import type { DEntryTaskHost, Row } from './types.ts';

export function exactGoalScope(tx: TransactionSql, scope: DEntryGoalScope) {
  const { host } = scope;
  return tx`q.id=${scope.executionId} and q.source='goal'
    and q.person_id=${host.personId} and q.organization_id=${host.organizationId}
    and q.vm_id=${host.vmId} and q.native_session_id=${scope.nativeSessionId}
    and q.employee_instance_id=${scope.employeeInstanceId} and q.login_session_id=${scope.loginSessionId}
    and q.native_attempt_id=${scope.attemptId} and q.native_operation='dispatch'
    and q.native_instance_id=${host.instanceId} and q.native_epoch=${host.leaseEpoch}
    and q.native_generation=${host.generation}`;
}

export function exactGoalClaim(tx: TransactionSql, scope: DEntryGoalScope) {
  return tx`q.claim_id=${scope.attemptId} and q.claim_generation=${scope.host.generation}
    and q.claim_instance_id=${scope.host.instanceId} and q.claim_epoch=${scope.host.leaseEpoch}`;
}

export async function assertGoalLogin(
  tx: TransactionSql,
  host: DEntryTaskHost,
  binding: DEntryEmployeeSessionBinding,
  loginSessionId: string,
) {
  if (
    binding.parentNativeSessionId !== null ||
    binding.personId !== host.personId ||
    binding.organizationId !== host.organizationId ||
    binding.vmId !== host.vmId
  )
    return deny();
  const [
    { readCurrentPersonVmWakeEmployee, readPersonVmWakeRoster },
    { assertDEntryA2WriteOpen },
  ] = await Promise.all([
    import('../capabilities/person-vm-scheduled-wake.ts'),
    import('../d-entry-a2-write-revocation.ts'),
  ]);
  await tx`set local lock_timeout = '500ms'`;
  await tx`set local statement_timeout = '1500ms'`;
  const context = {
    actor: { type: 'user', id: host.personId } as const,
    organizationId: host.organizationId,
    workspaceId: binding.workspaceId,
    sessionId: loginSessionId,
  };
  if (!(await readContentPrincipal(context, tx, true))?.writable) return deny();
  const employee = await readCurrentPersonVmWakeEmployee(
    tx,
    host,
    binding.employeeInstanceId,
  );
  if (
    employee?.workspaceId !== binding.workspaceId ||
    !(await readPersonVmWakeRoster(tx, host, [employee], 'dispatch'))
  )
    return deny();
  const [thread] = await tx`select id from allrice_chat_sessions
    where id=${binding.threadId} and organization_id=${binding.organizationId}
      and workspace_id=${binding.workspaceId} and owner_id=${binding.personId}
      and employee_instance_id=${binding.employeeInstanceId}
      and archived_at is null and visibility='private' and execution_generation='4.0'
    for share`;
  if (!thread) return deny();
  await assertDEntryA2WriteOpen(tx, binding);
}

export async function readGoalModelRow(
  tx: TransactionSql,
  host: DEntryTaskHost,
  binding: DEntryEmployeeSessionBinding,
  receipt: DEntryGoalModelReceipt,
  lockForRecord = false,
) {
  const { scope } = receipt;
  if (
    !sameDEntryAccountHost(host, scope.host) ||
    binding.parentNativeSessionId !== null ||
    binding.personId !== host.personId ||
    binding.organizationId !== host.organizationId ||
    binding.vmId !== host.vmId ||
    scope.nativeSessionId !== binding.nativeSessionId ||
    scope.employeeInstanceId !== binding.employeeInstanceId ||
    receipt.nativeAttemptCursor < receipt.cursor
  )
    return null;
  const [row] = await tx<Row[]>`select q.* from allrice_d_entry_task_queue q
    join allrice_d_entry_account_execution_fences f
      on f.person_id=q.person_id and f.organization_id=q.organization_id
      and f.execution_id=q.id and f.vm_id=q.vm_id and f.native_session_id=q.native_session_id
      and f.generation=q.claim_generation and f.message_id=q.native_message_id and f.cursor=q.native_cursor
    join allrice_d_entry_account_hosts h
      on h.person_id=q.person_id and h.organization_id=q.organization_id
      and h.vm_id=q.vm_id and h.generation=q.claim_generation
      and h.instance_id=q.claim_instance_id and h.lease_epoch=q.claim_epoch
    where ${exactGoalScope(tx, scope)} and ${exactGoalClaim(tx, scope)}
      and q.workspace_id=${binding.workspaceId} and q.thread_id=${binding.threadId}
      and q.state='running' and f.stage in ('accepted','streaming') and f.superseded_by is null
      and h.phase='running' and h.job_id=${receipt.nativeInstanceId}
    ${lockForRecord ? tx`for update of q for share of f,h` : tx`for share of q,f,h`}`;
  const evidence = row && goalEvidence.safeParse(row.input.goal).data;
  if (
    !row ||
    !evidence ||
    evidence.close ||
    !hasGoalFirstAcceptance(row, evidence)
  )
    return null;
  const { round, attempt } = splitGoalAttempt(receipt);
  if (!isDeepStrictEqual(evidence.rounds.at(-1), round)) return null;
  const recorded = evidence.modelAttempts.find(
    (entry) => entry.nativeAttemptId === attempt.nativeAttemptId,
  );
  if (recorded ? !isDeepStrictEqual(recorded, attempt) : !lockForRecord)
    return null;
  await assertGoalLogin(tx, host, binding, scope.loginSessionId);
  return { row, evidence, attempt, recorded };
}

/** Match the durable receipt for this exact native attempt in the A5 transaction. */
export async function readLockedDEntryGoalModelAdmission(
  tx: TransactionSql,
  host: DEntryTaskHost,
  binding: DEntryEmployeeSessionBinding,
  proof: DEntryGoalModelReceipt,
  requireCutover = false,
) {
  const receipt = DEntryGoalModelReceiptSchema.parse(proof);
  const { assertDEntryAccountHostWriter } =
    await import('../d-entry-account-host.ts');
  await assertDEntryAccountHostWriter(tx, host, requireCutover);
  const current = await readGoalModelRow(tx, host, binding, receipt);
  return current ? claim(current.row) : null;
}
