import type { StorageObject, StoragePort } from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { readArtifactBytes } from './artifact-review.ts';
import { RuntimePolicyError } from './runtime-policy-digest.ts';

const unavailable = () =>
  new RuntimePolicyError('d_entry_tool_storage_unavailable');

type Category = 'exports' | 'uploads';

function storageRows(tx: TransactionSql, objects: readonly StorageObject[]) {
  return tx`jsonb_to_recordset(${tx.json(
    objects.map((object) => ({
      id: object.id,
      object_key: object.key,
      media_type: object.mediaType,
      size_bytes: object.sizeBytes,
      checksum: object.checksum,
    })),
  )}::jsonb)
    as r(id uuid,object_key text,media_type text,size_bytes bigint,checksum text)`;
}

export function reserveDEntryToolStorage(
  tx: TransactionSql,
  object: StorageObject,
  category: Category = 'exports',
) {
  return reserveDEntryToolStorageBatch(tx, [object], category);
}

/** The workspace quota lock protects both the aggregate and the pending
 * rows. Existing exact reservations are already included in used bytes. */
export async function reserveDEntryToolStorageBatch(
  tx: TransactionSql,
  objects: readonly StorageObject[],
  category: Category,
) {
  const first = objects[0];
  if (!first) return;
  const { organizationId, workspaceId, ownerId } = first;
  const existing = await tx<{ id: string; matches: boolean }[]>`
    select o.id,(o.owner_id=${ownerId} and o.object_key=r.object_key and o.category=${category}
      and o.media_type=r.media_type and o.size_bytes=r.size_bytes and o.checksum=r.checksum
      and o.visibility='private' and o.immutable and o.state in ('pending','ready') and o.deleted_at is null) as matches
    from ${storageRows(tx, objects)}
    join allrice_storage_objects o on o.id=r.id
      and o.organization_id=${organizationId} and o.workspace_id=${workspaceId}
    order by o.id for update of o`;
  if (existing.some(({ matches }) => !matches)) throw unavailable();
  const reserved = new Set(existing.map(({ id }) => id));
  const pending = objects.filter(({ id }) => !reserved.has(id));
  if (!pending.length) return;
  const bytes = pending.reduce((sum, object) => sum + object.sizeBytes, 0);
  const [budget] = await tx<{ available: boolean }[]>`
    select (q.limit_bytes is null or q.limit_bytes - coalesce(sum(o.size_bytes) filter (where o.state<>'deleted'),0)>=${bytes}) as available
    from allrice_workspaces w left join allrice_storage_quotas q
      on q.organization_id=w.organization_id and q.workspace_id=w.id
    left join allrice_storage_objects o on o.organization_id=w.organization_id and o.workspace_id=w.id
    where w.organization_id=${organizationId} and w.id=${workspaceId} and w.archived_at is null
    group by q.limit_bytes`;
  if (!budget?.available) throw new RuntimePolicyError('quota_exceeded');
  await tx`with inserted as (
    insert into allrice_storage_objects
      (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,visibility,immutable)
    select id,${organizationId},${workspaceId},${ownerId},object_key,${category},media_type,size_bytes,checksum,'private',true
    from ${storageRows(tx, pending)} order by id
    returning id
  )
  insert into allrice_audit_events
    (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason)
  select ${organizationId},${workspaceId},${ownerId},
    ${category === 'uploads' ? 'workbench.file.upload.scoped' : 'artifact.native_delivery.reserve'},
    'storage_object',id,'allowed','d_entry_vocational_tool' from inserted`;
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
export function promoteDEntryToolStorage(
  tx: TransactionSql,
  object: StorageObject,
  category: Category = 'exports',
) {
  return promoteDEntryToolStorageBatch(tx, [object], category);
}

export async function promoteDEntryToolStorageBatch(
  tx: TransactionSql,
  objects: readonly StorageObject[],
  category: Category,
) {
  const first = objects[0];
  if (!first) return;
  const { organizationId, workspaceId, ownerId } = first;
  const updated = await tx`with checked as materialized (
    select o.id from ${storageRows(tx, objects)}
    join allrice_storage_objects o on o.id=r.id
      and o.organization_id=${organizationId} and o.workspace_id=${workspaceId}
      and o.owner_id=${ownerId} and o.object_key=r.object_key and o.category=${category}
      and o.media_type=r.media_type and o.size_bytes=r.size_bytes and o.checksum=r.checksum
      and o.state='pending' and o.visibility='private' and o.immutable and o.deleted_at is null
    order by o.id for update of o
  )
  update allrice_storage_objects o set state='ready',updated_at=clock_timestamp()
    from checked where o.id=checked.id returning o.id`;
  if (updated.length !== objects.length) throw unavailable();
}
