import type { Fragment, Sql, TransactionSql } from 'postgres';

export const delegatedExportRequestSuffix = ':delegated-sources';

export function dEntryDerivedExportObject(
  tx: Sql | TransactionSql,
  objectId: Fragment,
) {
  return tx`exists (
    select from allrice_deliverable_versions dv
    join allrice_workbench_artifacts a on a.version_id=dv.id
      and a.organization_id=dv.organization_id and a.workspace_id=dv.workspace_id
      and a.owner_id=dv.owner_id
    where dv.object_id=${objectId}
      and a.request_id like ${'d-entry-data:%' + delegatedExportRequestSuffix}
  )`;
}

export const returnFileSource = {
  source: 'dsh-native-tool-operation-v1',
  kind: 'return-document',
} as const;

export function privateStorageObjectPredicate(
  tx: Sql | TransactionSql,
  objectId: Fragment,
) {
  return tx`not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=${objectId})
    and not exists(select 1 from allrice_knowledge_revisions r where r.file_object_id=${objectId})
    and not exists(select 1 from allrice_company_asset_materials m where m.object_id=${objectId})
    and not exists(select 1 from allrice_company_run_assets r where r.material_object_id=${objectId})`;
}
