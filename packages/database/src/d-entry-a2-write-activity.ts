import type { ISql } from 'postgres';
import { mcpDispatchCutoff } from './mcp-services/dispatch-cutoff.ts';

/** MCP provider dispatches have a bounded lifetime and an exact receipt.
 * Other registered writes still need physical completion evidence. */
export function activeDEntryA2Write(sql: ISql, tableAlias: string) {
  const row = sql(tableAlias);
  return sql`${row}.finished_at is null and not exists (
    select 1 from allrice_user_mcp_operation_receipts receipt
    where receipt.id=${row}.operation_id and receipt.organization_id=${row}.organization_id
      and receipt.workspace_id=${row}.workspace_id and receipt.person_id=${row}.person_id
      and receipt.employee_instance_id=${row}.employee_instance_id
      and receipt.native_session_id=${row}.native_session_id
      and (receipt.outcome <> 'dispatching'
        or receipt.created_at <= ${mcpDispatchCutoff(sql)})
  )`;
}
