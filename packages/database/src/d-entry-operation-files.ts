import { StorageObjectSchema, UuidSchema } from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { RuntimePolicyError } from './runtime-policy-digest.ts';

/** Cloud input objects must belong to the admitted thread. A private object
 * from another employee is not authorized by possession of its ID or digest. */
export async function readDEntryOperationInputFile(
  tx: TransactionSql,
  scope: {
    organizationId: string;
    workspaceId: string;
    personId: string;
    threadId: string;
  },
  input: { objectId: string; checksum?: string },
) {
  const [row] = await tx<
    {
      id: string;
      object_key: string;
      media_type: string;
      size_bytes: string;
      checksum: string;
      retention_until: Date | null;
      immutable: boolean;
    }[]
  >`
    select o.id,o.object_key,o.media_type,o.size_bytes,o.checksum,o.retention_until,o.immutable
    from allrice_storage_objects o
    join allrice_chat_sessions s on s.id=${scope.threadId}
      and s.organization_id=o.organization_id and s.workspace_id=o.workspace_id
      and s.owner_id=o.owner_id and s.archived_at is null and s.execution_generation='4.0'
    where o.id=${UuidSchema.parse(input.objectId)} and o.organization_id=${scope.organizationId}
      and o.workspace_id=${scope.workspaceId} and o.owner_id=${scope.personId}
      and o.state='ready' and o.deleted_at is null and o.immutable
      and (${input.checksum ?? null}::text is null or o.checksum=${input.checksum ?? null})
      and (o.retention_until is null or o.retention_until>clock_timestamp())
      and (
        (o.category='uploads' and exists (
          select 1 from allrice_file_references ref where ref.object_id=o.id
            and ref.session_id=s.id and ref.owner_id=o.owner_id
            and ref.organization_id=o.organization_id and ref.workspace_id=o.workspace_id for share
        ))
        or exists (
          select 1 from allrice_deliverable_versions v
          where v.object_id=o.id and v.session_id=s.id and v.owner_id=o.owner_id
            and v.organization_id=o.organization_id and v.workspace_id=o.workspace_id
            and v.platform_test_run_id is null for share
        )
      )
      and not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_knowledge_revisions r where r.file_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_materials m where m.object_id=o.id)
      and not exists(select 1 from allrice_company_run_assets r where r.material_object_id=o.id)
    for share of o,s`;
  if (!row) throw new RuntimePolicyError('cloud_input_not_authorized');
  return StorageObjectSchema.parse({
    id: row.id,
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    ownerId: scope.personId,
    key: row.object_key,
    mediaType: row.media_type,
    sizeBytes: Number(row.size_bytes),
    checksum: row.checksum,
    retentionUntil: row.retention_until?.toISOString() ?? null,
    deletedAt: null,
    immutable: row.immutable,
  });
}
