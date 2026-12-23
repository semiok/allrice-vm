import type { Sql, TransactionSql } from 'postgres';

/** Native receipt witness shared by first-prompt recovery and history. */
export function nativePromptAccepted(
  tx: Sql | TransactionSql,
  { matchAcceptance = false }: { matchAcceptance?: boolean } = {},
) {
  // Resume can clear the current attempt receipt. The execution fence
  // keeps the original message and cursor for that same ticket.
  return tx`(
    (q.native_attempt_id is not null and q.native_receipt_id is not null
      and q.native_message_id is not null and q.native_cursor is not null)
    or (q.native_operation='resume' and exists (
      select 1 from allrice_d_entry_account_execution_fences f
      where f.person_id=q.person_id and f.organization_id=q.organization_id
        and f.vm_id=q.vm_id and f.native_session_id=q.native_session_id
        and f.execution_id=q.id and f.message_id is not null and f.cursor is not null
        ${matchAcceptance ? tx`and f.message_id=q.native_message_id and f.cursor=q.native_cursor` : tx``}
    ))
  ) is true`;
}

/** Drafts begin in the browser. A real session allocated by the first-send
 * chain only enters history once the native Host accepted a prompt. */
export function accountDraftThreadBirth(
  sql: Sql | TransactionSql,
  loginSessionId?: string,
) {
  return sql`exists (
    select 1 from allrice_audit_events e
    where e.organization_id=s.organization_id and e.occurred_at=s.created_at
      and e.workspace_id=s.workspace_id and e.actor_id=s.owner_id and e.resource_id=s.id
      and e.resource_type='chat_session' and e.action='session.account.initialize'
      and e.reason='draft_first_prompt'
      ${loginSessionId ? sql`and e.metadata->>'loginSessionId'=${loginSessionId}` : sql``}
  )`;
}

export function accountThreadAwaitingFirstPrompt(sql: Sql | TransactionSql) {
  return sql`(${accountDraftThreadBirth(sql)} and not exists (
    select 1 from allrice_d_entry_task_queue q
    where q.thread_id=s.id and q.organization_id=s.organization_id
      and q.workspace_id=s.workspace_id and q.person_id=s.owner_id
      and q.employee_instance_id=s.employee_instance_id and q.source='prompt'
      and not (q.input ? 'brandMediaAi')
      and q.input->'request'->>'requestId'=q.request_id
      and jsonb_typeof(q.input->'request'->'content')='array'
      and q.input->'request'->'content'<>'[]'::jsonb
      and ${nativePromptAccepted(sql)}
  ))`;
}
