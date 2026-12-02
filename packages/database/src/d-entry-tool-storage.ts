import type { StorageObject, StoragePort } from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { readArtifactBytes } from './artifact-review.ts';
import { RuntimePolicyError } from './runtime-policy-digest.ts';

const unavailable = () =>
  new RuntimePolicyError('d_entry_tool_storage_unavailable');

/** Called under the workspace quota lock and live operation authority. The
 * committed pending row charges the bytes and gives the existing native
 * delivery sweeper custody before any data leaves the renderer. */
export async function reserveDEntryToolStorage(
  tx: TransactionSql,
  object: StorageObject,
  category: 'exports' | 'uploads' = 'exports',
) {
  const { organizationId, workspaceId, ownerId } = object;
  const [existing] = await tx<{ id: string; matches: boolean }[]>`
    select id,(owner_id=${ownerId} and object_key=${object.key} and category=${category}
      and media_type=${object.mediaType} and size_bytes=${object.sizeBytes} and checksum=${object.checksum}
      and visibility='private' and immutable and state in ('pending','ready') and deleted_at is null) as matches
    from allrice_storage_objects where id=${object.id}
      and organization_id=${organizationId} and workspace_id=${workspaceId} for update`;
  if (existing) {
    if (!existing.matches) throw unavailable();
    return;
  }
  const [budget] = await tx<{ available: boolean }[]>`
    select (q.limit_bytes is null or q.limit_bytes - coalesce(sum(o.size_bytes) filter (where o.state<>'deleted'),0)>=${object.sizeBytes}) as available
    from allrice_workspaces w left join allrice_storage_quotas q
      on q.organization_id=w.organization_id and q.workspace_id=w.id
    left join allrice_storage_objects o on o.organization_id=w.organization_id and o.workspace_id=w.id
    where w.organization_id=${organizationId} and w.id=${workspaceId} and w.archived_at is null
    group by q.limit_bytes`;
  if (!budget?.available) throw new RuntimePolicyError('quota_exceeded');
  await tx`insert into allrice_storage_objects
    (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,visibility,immutable)
    values(${object.id},${organizationId},${workspaceId},${ownerId},${object.key},${category},${object.mediaType},
      ${object.sizeBytes},${object.checksum},'private',true)`;
  await tx`insert into allrice_audit_events
    (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason)
    values(${organizationId},${workspaceId},${ownerId},${category === 'uploads' ? 'workbench.file.upload.scoped' : 'artifact.native_delivery.reserve'},'storage_object',
      ${object.id},'allowed','d_entry_vocational_tool')`;
}

export async function writeDEntryToolStorage(
  storage: StoragePort,
  object: StorageObject,
  bytes: Uint8Array,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (await storage.exists(object)) {
    const saved = await readArtifactBytes(storage, object, object.sizeBytes);
    if (!saved.equals(bytes)) throw unavailable();
  } else {
    await storage.put(object, new Blob([Uint8Array.from(bytes)]).stream());
  }
  signal.throwIfAborted();
}

/** The caller must reauthorize inside the publishing transaction. */
export async function promoteDEntryToolStorage(
  tx: TransactionSql,
  object: StorageObject,
  category: 'exports' | 'uploads' = 'exports',
) {
  const [row] =
    await tx`update allrice_storage_objects set state='ready',updated_at=clock_timestamp()
    where id=${object.id} and organization_id=${object.organizationId} and workspace_id=${object.workspaceId}
      and owner_id=${object.ownerId} and object_key=${object.key} and category=${category}
      and media_type=${object.mediaType} and size_bytes=${object.sizeBytes} and checksum=${object.checksum}
      and state='pending' and visibility='private' and immutable and deleted_at is null returning id`;
  if (!row) throw unavailable();
}
