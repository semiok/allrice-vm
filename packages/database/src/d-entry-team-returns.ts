import { createHash } from 'node:crypto';
import type {
  DEntryAccountHostKey,
  DEntryTaskQueueState,
  RequestContext,
} from '@allrice/contracts';
import type { Sql, TransactionSql } from 'postgres';

export type DEntryTeamReturn = {
  runId: string;
  workspaceId: string;
  employeeInstanceId: string;
  threadId: string;
  nativeSessionId: string;
  loginSessionId: string;
  members: {
    id: string;
    workspaceId: string;
    employeeInstanceId: string;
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
 * The lead's original successful receipt closes the fan-out. Child admission
 * holds a shared lock on that lead row while it is running, so no more members
 * can be admitted once this query can see its terminal state.
 */
export function readDEntryTeamReturns(
  sql: Sql | TransactionSql,
  host: DEntryAccountHostKey,
  runId?: string,
) {
  return sql<DEntryTeamReturn[]>`
    select lead.id as "runId", lead.workspace_id as "workspaceId",
      lead.employee_instance_id as "employeeInstanceId", lead.thread_id as "threadId",
      lead.native_session_id as "nativeSessionId", lead.login_session_id as "loginSessionId",
      jsonb_agg(jsonb_build_object(
        'id', member.id, 'workspaceId', member.workspace_id,
        'employeeInstanceId', member.employee_instance_id, 'state', member.state
      ) order by member.position) as members
    from allrice_d_entry_task_queue lead
    join allrice_sessions login on login.id=lead.login_session_id and login.user_id=lead.person_id
    join allrice_chat_sessions thread on thread.id=lead.thread_id and thread.owner_id=lead.person_id
      and thread.organization_id=lead.organization_id and thread.workspace_id=lead.workspace_id
      and thread.employee_instance_id=lead.employee_instance_id and thread.archived_at is null
      and thread.visibility='private' and thread.execution_generation='4.0'
    join allrice_employee_instances employee on employee.id=lead.employee_instance_id
      and employee.owner_id=lead.person_id and employee.organization_id=lead.organization_id
      and employee.workspace_id=lead.workspace_id and employee.archived_at is null
    join allrice_d_entry_task_queue member on member.person_id=lead.person_id
      and member.organization_id=lead.organization_id and member.vm_id=lead.vm_id
      and member.source='delegation' and member.employee_instance_id<>lead.employee_instance_id
      and member.login_session_id=lead.login_session_id
      and member.input->'delegation'->>'runId'=lead.id::text
      and member.input->'delegation'->>'nativeSessionId'=lead.native_session_id
    where lead.person_id=${host.personId} and lead.organization_id=${host.organizationId}
      and lead.vm_id=${host.vmId} and lead.source='prompt' and lead.state='succeeded'
      and lead.native_message_id is not null
      and login.revoked_at is null and login.expires_at>clock_timestamp()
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
      and bool_or(member.input->>'teamReturnVersion'='1')
    order by lead.position`;
}
