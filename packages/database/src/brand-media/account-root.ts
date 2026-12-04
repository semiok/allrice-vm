import type { Sql, TransactionSql } from 'postgres';

export const brandMediaAiDeliveryPrefix = 'brand-media:ai-delivery:';
export const brandMediaAiDeliveryPattern = brandMediaAiDeliveryPrefix + '%';

export function brandMediaAiObject(
  sql: Sql | TransactionSql,
  table: 'o' | 'object',
) {
  const object = sql(table);
  return sql`exists (
    select 1 from allrice_deliverable_versions v
    join allrice_workbench_artifacts a on a.version_id=v.id
      and a.organization_id=v.organization_id and a.workspace_id=v.workspace_id and a.owner_id=v.owner_id
    where v.object_id=${object}.id and v.organization_id=${object}.organization_id
      and v.workspace_id=${object}.workspace_id and v.owner_id=${object}.owner_id
      and a.request_id like ${brandMediaAiDeliveryPattern}
  )`;
}

/** Existing account directory queries use s for the business Session. */
export function accountBrandMediaRoot(sql: Sql | TransactionSql) {
  return sql`exists (
    select 1 from allrice_audit_events marker
    where marker.organization_id=s.organization_id and marker.workspace_id=s.workspace_id
      and marker.actor_id=s.owner_id and marker.resource_id=s.id
      and marker.resource_type='chat_session' and marker.action='session.brand_media.prepare'
  )`;
}
