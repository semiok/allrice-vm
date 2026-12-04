import type { Sql, TransactionSql } from 'postgres';

/** Existing account directory queries use s for the business Session. */
export function accountBrandMediaRoot(sql: Sql | TransactionSql) {
  return sql`exists (
    select 1 from allrice_audit_events marker
    where marker.organization_id=s.organization_id and marker.workspace_id=s.workspace_id
      and marker.actor_id=s.owner_id and marker.resource_id=s.id
      and marker.resource_type='chat_session' and marker.action='session.brand_media.prepare'
  )`;
}
