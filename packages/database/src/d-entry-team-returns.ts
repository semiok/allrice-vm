import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readBuiltInDelegationEvidence } from '@allrice/contracts';
import type {
  DEntryAccountHostKey,
  DEntryEmployeeSessionBinding,
  DEntryTeamReturnToolAuthority,
  DEntryAdmittedTeamIntent,
  BuiltInDelegationEvidence,
  DEntryTaskQueueState,
  DEntryTeamReturnAuthorization,
  RequestContext,
} from '@allrice/contracts';
import type { ISql, TransactionSql } from 'postgres';
import {
  lockTeamTaskEmployee,
  matchesDEntryTeamAuthorization,
  teamTaskPluginSettingKey,
} from './team-task-plugin.ts';
import { RuntimePolicyError } from './runtime-policy-digest.ts';

export type DEntryTeamReturn = {
  runId: string;
  workspaceId: string;
  employeeInstanceId: string;
  threadId: string;
  nativeSessionId: string;
  loginSessionId: string;
  authorization: DEntryTeamReturnAuthorization;
  admittedTeamIntent?: DEntryAdmittedTeamIntent | null;
  builtInDelegation?: BuiltInDelegationEvidence | null;
  members: {
    id: string;
    workspaceId: string;
    employeeInstanceId: string;
    threadId: string;
    nativeSessionId: string;
    requestId?: string;
    messageId?: string | null;
    description: string | null;
    returnFileProofIds?: string[] | null;
    authorization: DEntryTeamReturnAuthorization | null;
    state: Extract<DEntryTaskQueueState, 'succeeded' | 'failed' | 'cancelled'>;
  }[];
};

export function dEntryTeamReturnRequestId(runId: string) {
  // Reuse the native 64-hex delegation inbox and recovery receipt format.
  return createHash('sha256')
    .update(JSON.stringify(['allrice-team-return', runId]))
    .digest('hex');
}

export function dEntryTeamReturnContext(
  host: DEntryAccountHostKey,
  delivery: DEntryTeamReturn,
): RequestContext {
  return {
    requestId: delivery.runId,
    actor: { type: 'user', id: host.personId },
    organizationId: host.organizationId,
    workspaceId: delivery.workspaceId,
    sessionId: delivery.loginSessionId,
    authenticatedAt: new Date().toISOString(),
    memberships: [],
  };
}

/**
 * The lead's original terminal receipt closes the fan-out. Child admission
 * holds a shared lock on that lead row while it is running, so no more members
 * can be admitted once this query can see its terminal state.
 */
export function readDEntryTeamReturns(
  sql: ISql,
  host: DEntryAccountHostKey,
  runId?: string,
  scan?: { deferredRunIds?: readonly string[]; limit: number },
) {
  const deferredRunIds = scan?.deferredRunIds ?? [];
  return sql<DEntryTeamReturn[]>`
    select lead.id as "runId", lead.workspace_id as "workspaceId",
      lead.employee_instance_id as "employeeInstanceId", lead.thread_id as "threadId",
      lead.native_session_id as "nativeSessionId", lead.login_session_id as "loginSessionId",
      lead.input->'admittedTeamIntent' as "admittedTeamIntent",
      lead.input->'builtInDelegation' as "builtInDelegation",
      (array_agg(member.input->'teamReturnAuthorization' order by member.position desc)
        filter (where member.input ? 'teamReturnAuthorization'))[1] as authorization,
      jsonb_agg(jsonb_build_object(
        'id', member.id, 'workspaceId', member.workspace_id,
        'employeeInstanceId', member.employee_instance_id, 'state', member.state,
        'nativeSessionId', member.native_session_id, 'threadId', member.thread_id,
        'requestId', member.request_id, 'messageId', member.native_message_id,
        'description', member.input->'request'->'content'->0->>'text',
        'authorization', member.input->'teamReturnAuthorization'
      ) || case when member.input ? 'returnFileProofIds'
        then jsonb_build_object('returnFileProofIds',member.input->'returnFileProofIds')
        else '{}'::jsonb end order by member.position) as members
    from allrice_d_entry_task_queue lead
    left join allrice_settings plugin on plugin.scope_type='user' and plugin.scope_id=lead.person_id
      and plugin.key=${teamTaskPluginSettingKey(host)} and plugin.value->>'installed'='true'
    join allrice_sessions login on login.id=lead.login_session_id and login.user_id=lead.person_id
    join allrice_chat_sessions thread on thread.id=lead.thread_id and thread.owner_id=lead.person_id
      and thread.organization_id=lead.organization_id and thread.workspace_id=lead.workspace_id
      and thread.employee_instance_id=lead.employee_instance_id and thread.archived_at is null
      and thread.visibility='private' and thread.execution_generation='4.0'
    join allrice_employee_instances employee on employee.id=lead.employee_instance_id
      and employee.owner_id=lead.person_id and employee.organization_id=lead.organization_id
      and employee.workspace_id=lead.workspace_id and employee.archived_at is null
    join allrice_employee_assignments assignment on assignment.id=employee.assignment_id
      and assignment.organization_id=lead.organization_id and assignment.workspace_id=lead.workspace_id
      and assignment.user_id=lead.person_id and assignment.active
    join allrice_employees definition on definition.id=assignment.employee_id
      and definition.organization_id=lead.organization_id and definition.workspace_id=lead.workspace_id
      and definition.status='active'
    join allrice_d_entry_task_queue member on member.person_id=lead.person_id
      and member.organization_id=lead.organization_id and member.vm_id=lead.vm_id
      and member.source='delegation' and member.employee_instance_id<>lead.employee_instance_id
      and member.login_session_id=lead.login_session_id
      and member.input->'delegation'->>'runId'=lead.id::text
      and member.input->'delegation'->>'nativeSessionId'=lead.native_session_id
      and (
        (lead.input->'builtInDelegation'->>'kind'='built-in'
          and member.input->'teamReturnAuthorization'->>'kind'='built-in'
          and not (lead.input ? 'admittedTeamIntent'))
        or (not (lead.input ? 'builtInDelegation')
          and plugin.value is not null
          and member.input->'teamReturnAuthorization'->>'kind' is distinct from 'built-in'
          and (not (lead.input ? 'admittedTeamIntent') or (
            lead.input->'admittedTeamIntent'->>'enabled'='true'
            and lead.input->'admittedTeamIntent'->>'rootSessionId'=lead.native_session_id
            and lead.input->'admittedTeamIntent'->>'grantEpoch'=member.input->'teamReturnAuthorization'->>'grantEpoch'
            and lead.input->'admittedTeamIntent'->>'preferenceRevision'=member.input->'teamReturnAuthorization'->>'preferenceRevision'
          )))
      )
    where lead.person_id=${host.personId} and lead.organization_id=${host.organizationId}
      and lead.vm_id=${host.vmId} and lead.source='prompt'
      and (lead.state='succeeded' or (lead.state='failed' and exists (
        select 1 from allrice_runs r where r.id=lead.id and r.state='failed'
          and r.owner_id=lead.person_id and r.organization_id=lead.organization_id
          and r.workspace_id=lead.workspace_id
      )))
      and lead.input->>'teamReturnDismissed' is distinct from 'true'
      ${deferredRunIds.length ? sql`and not (lead.id=any(${deferredRunIds}::uuid[]))` : sql``}
      and lead.native_message_id is not null
      and login.revoked_at is null and login.expires_at>clock_timestamp()
      and not exists(
        select 1 from allrice_platform_employee_tenant_assignments withdrawn
        where withdrawn.organization_id=lead.organization_id and withdrawn.workspace_id=lead.workspace_id
          and withdrawn.tenant_employee_id=definition.id and not withdrawn.active
      )
      ${
        runId
          ? sql`and lead.id=${runId}`
          : sql`and not exists (
              select 1 from allrice_d_entry_task_queue returned
              where returned.person_id=lead.person_id and returned.organization_id=lead.organization_id
                  and returned.source='delegation' and returned.native_session_id=lead.native_session_id
                  and returned.input->'delegation'->>'runId'=lead.id::text
                  and returned.input->>'teamReturnToLead'='true'
            )`
      }
    group by lead.id
    having bool_and(member.state in ('succeeded','failed','cancelled'))
      and bool_or(member.input ? 'teamReturnAuthorization' and
        (member.input->'teamReturnAuthorization'->>'kind'='built-in' or plugin.value->'grants' @> jsonb_build_array(jsonb_build_object(
          'workspaceId', lead.workspace_id,
          'employeeInstanceId', lead.employee_instance_id,
          'epoch', member.input->'teamReturnAuthorization'->>'grantEpoch'
        ))))
    order by lead.position
    ${scan ? sql`limit ${scan.limit}` : sql``}`;
}

/** Bind the current lead address to the terminal prompt and the live grant.
 * The caller already holds the Host, before taking the current Run lock. */
export async function lockDEntryTeamReturnToolDelivery(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  binding: DEntryEmployeeSessionBinding,
  loginSessionId: string,
  proof: DEntryTeamReturnToolAuthority,
) {
  const denied = () =>
    new RuntimePolicyError('d_entry_tool_authority_unavailable');
  if (binding.parentNativeSessionId !== null) throw denied();
  // Use the normal Team mutation order before pinning the grant or task.
  if (
    proof.authorization.kind !== 'built-in' &&
    !(await lockTeamTaskEmployee(tx, binding))
  )
    throw denied();
  if (
    !(await matchesDEntryTeamAuthorization(
      tx,
      binding,
      proof.authorization,
      true,
    ))
  )
    throw denied();
  const [lead] = await tx<
    { id: string; requestId: string; input: Record<string, unknown> }[]
  >`select id, request_id as "requestId", input from allrice_d_entry_task_queue
    where id=${proof.issuer.runId}
      and person_id=${binding.personId} and organization_id=${binding.organizationId}
      and workspace_id=${binding.workspaceId} and employee_instance_id=${binding.employeeInstanceId}
      and thread_id=${binding.threadId} and native_session_id=${binding.nativeSessionId}
      and vm_id=${binding.vmId} and login_session_id=${loginSessionId}
      and source='prompt' and state in ('succeeded','failed')
      and native_receipt_id is not null
      and input->>'teamReturnDismissed' is distinct from 'true' for share`;
  if (
    !lead ||
    (proof.authorization.kind === 'built-in' &&
      !readBuiltInDelegationEvidence(lead.input, binding, {
        ...lead,
        loginSessionId,
      }))
  )
    throw denied();
  const [delivery] = await readDEntryTeamReturns(tx, host, proof.issuer.runId);
  if (
    !delivery ||
    delivery.threadId !== binding.threadId ||
    delivery.workspaceId !== binding.workspaceId ||
    delivery.employeeInstanceId !== binding.employeeInstanceId ||
    delivery.nativeSessionId !== binding.nativeSessionId ||
    delivery.loginSessionId !== loginSessionId ||
    !isDeepStrictEqual(delivery.authorization, proof.authorization)
  )
    throw denied();
  return delivery;
}
