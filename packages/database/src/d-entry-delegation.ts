import { createHash } from 'node:crypto';
import {
  DEntryDelegationOriginSchema,
  type DEntryAccountHostKey,
  type DEntryDelegationOrigin,
  type RequestContext,
} from '@allrice/contracts';
import type { Sql, TransactionSql } from 'postgres';
import { readContentPrincipal } from './content-maintenance.ts';
import { DataAccessError } from './data.ts';
import { readDEntryEmployeeSessionOrigin } from './d-entry-employee-session.ts';
import { getEmployeeInstance } from './employees/employee-instances.ts';

/** Retries of one delivery can have different native call IDs. Both the
 * queue key and provisional thread identify the same task in the source Run. */
export function dEntryDelegationDeliveryIds(
  runId: string,
  employeeInstanceId: string,
  instructions: string,
) {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'allrice-delegation',
        runId,
        employeeInstanceId,
        instructions.trim(),
      ]),
    )
    .digest();
  const requestId = digest.toString('hex');
  digest[6] = (digest[6]! & 0x0f) | 0x80;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.toString('hex', 0, 16);
  const operationId = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
  return { requestId, operationId };
}

/** Only a genuine human turn on the issuing generation can submit work. The
 * accepted task subsequently lives under the recipient and the original login. */
export async function requireDEntryDelegationIssuer(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  input: DEntryDelegationOrigin,
  phase: 'issue' | 'dispatch' = 'issue',
) {
  const origin = DEntryDelegationOriginSchema.parse(input);
  const [row] = await tx<{ workspace_id: string; login_session_id: string }[]>`
    select q.workspace_id, q.login_session_id
    from allrice_d_entry_task_queue q
    join allrice_d_entry_business_run_origins b on b.run_id=q.id
    join allrice_runs r on r.id=q.id
    join allrice_chat_sessions s on s.id=q.thread_id
    join allrice_employee_instances i on i.id=q.employee_instance_id
    join allrice_employee_assignments a on a.id=i.assignment_id
    join allrice_employees e on e.id=a.employee_id
    where q.id=${origin.runId} and q.native_session_id=${origin.nativeSessionId}
      and q.person_id=${host.personId} and q.organization_id=${host.organizationId}
      and q.vm_id=${host.vmId} and q.source='prompt'
      and q.native_message_id is not null
      and (${phase === 'dispatch'} or (q.state='running' and r.state='running'
        and q.claim_generation=${host.generation} and q.native_generation=${host.generation}
        and q.claim_instance_id=${host.instanceId} and q.claim_epoch=${host.leaseEpoch}))
      and i.owner_id=q.person_id and i.organization_id=q.organization_id
      and i.workspace_id=q.workspace_id and i.archived_at is null
      and a.user_id=q.person_id and a.organization_id=q.organization_id
      and a.workspace_id=q.workspace_id and a.active
      and e.organization_id=q.organization_id and e.workspace_id=q.workspace_id and e.status='active'
      and r.organization_id=q.organization_id and r.owner_id=q.person_id
      and r.workspace_id=q.workspace_id
      and s.organization_id=q.organization_id and s.workspace_id=q.workspace_id
      and s.owner_id=q.person_id and s.employee_instance_id=q.employee_instance_id
      and s.archived_at is null and s.visibility='private' and s.execution_generation='4.0'
      and b.origin->'source'->>'kind'='human'
      and b.origin->'source'->>'loginSessionId'=q.login_session_id::text
      and b.origin->'employee'->>'rootNativeSessionId'=q.native_session_id
      and b.origin->'employee'->'session'->>'employeeInstanceId'=q.employee_instance_id::text
      and b.origin->'employee'->'session'->>'threadId'=q.thread_id::text
    for share of q,r,b,s,i,a,e`;
  if (!row) throw new DataAccessError('authorization_denied');
  const context: RequestContext = {
    actor: { type: 'user', id: host.personId },
    requestId: origin.runId,
    sessionId: row.login_session_id,
    organizationId: host.organizationId,
    workspaceId: row.workspace_id,
    memberships: [],
    authenticatedAt: new Date().toISOString(),
  };
  const native = await readDEntryEmployeeSessionOrigin(
    { ...host, nativeSessionId: origin.nativeSessionId },
    tx,
  );
  if (
    !native ||
    native.binding.parentNativeSessionId !== null ||
    native.binding.workspaceId !== row.workspace_id ||
    !(await readContentPrincipal(context, tx, true))?.writable
  )
    throw new DataAccessError('authorization_denied');
  await getEmployeeInstance(context, native.binding.employeeInstanceId, tx);
  return { context, binding: native.binding };
}

/** The account directory uses alias s for its chat Session row. The private
 * provisional thread may be retried, but only an A4 receipt publishes it. */
export function accountDelegationPublished(sql: Sql | TransactionSql) {
  return sql`(
    not exists (
      select 1 from allrice_audit_events marker
      where marker.organization_id=s.organization_id and marker.workspace_id=s.workspace_id
        and marker.actor_id=s.owner_id and marker.resource_id=s.id
        and marker.action='session.delegation.prepare' and marker.resource_type='chat_session'
    ) or exists (
      select 1 from allrice_d_entry_task_queue q
      where q.organization_id=s.organization_id and q.workspace_id=s.workspace_id
        and q.person_id=s.owner_id and q.thread_id=s.id
        and q.employee_instance_id=s.employee_instance_id and q.source='delegation'
    )
  )`;
}
