import type { ResourcePrincipal } from './resource-principal.ts';
import { randomUUID } from 'node:crypto';

import {
  ObjectKeySchema,
  StorageCategorySchema,
  UuidSchema,
  VisibilitySchema,
  authorizeResource,
  makeObjectKey,
  type RequestContext,
  type SignedAccessGrant,
  type StorageObject,
  type Visibility,
} from '@allrice/contracts';
import { z } from 'zod';
import type { TransactionSql } from 'postgres';

import { DataAccessError } from './data-access-error.ts';
import { getDatabase } from './core/client.ts';
import { lockWorkspaceStorageQuota } from './core/storage-quota.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import {
  readOrdinaryReadyStorageObject,
  scienceReceiptSchemaReady,
  workbenchOriginFileAccess,
  type StorageObjectRow,
} from './workbench-file-access.ts';

const CreateStorageMetadataSchema = z
  .object({
    id: UuidSchema,
    workspaceId: UuidSchema,
    category: StorageCategorySchema,
    mediaType: z.string().min(1).max(255),
    sizeBytes: z.number().int().nonnegative(),
    checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    visibility: VisibilitySchema,
    retentionUntil: z.string().datetime({ offset: true }).nullable(),
    immutable: z.boolean(),
  })
  .strict();

export interface StoredFile {
  object: StorageObject;
  category: z.infer<typeof StorageCategorySchema>;
  visibility: Visibility;
  state: StorageObjectRow['state'];
  createdAt: string;
}

export { DataAccessError } from './data-access-error.ts';

function actorId(context: ResourcePrincipal) {
  if (context.actor.type !== 'user') {
    throw new DataAccessError('authentication_required');
  }
  return context.actor.id;
}

function hasWorkspaceMembership(
  context: ResourcePrincipal,
  workspaceId: string,
) {
  return context.memberships.some(
    (membership) =>
      membership.active &&
      membership.userId === actorId(context) &&
      membership.organizationId === context.organizationId &&
      (membership.workspaceId === null ||
        membership.workspaceId === workspaceId),
  );
}

function mapStoredFile(row: StorageObjectRow): StoredFile {
  const object: StorageObject = {
    id: row.id,
    organizationId: row.organization_id,
    workspaceId: row.workspace_id,
    ownerId: row.owner_id,
    key: ObjectKeySchema.parse(row.object_key),
    checksum: row.checksum as StorageObject['checksum'],
    mediaType: row.media_type,
    sizeBytes: Number(row.size_bytes),
    retentionUntil: row.retention_until?.toISOString() ?? null,
    deletedAt: row.deleted_at?.toISOString() ?? null,
    immutable: row.immutable,
  };
  return {
    object,
    category: StorageCategorySchema.parse(row.category),
    visibility: row.visibility,
    state: row.state,
    createdAt: row.created_at.toISOString(),
  };
}

function authorizeFile(
  context: ResourcePrincipal,
  row: StorageObjectRow,
  action: 'resource:read' | 'resource:delete',
) {
  const decision = authorizeResource(
    {
      type: 'storage_object',
      id: row.id,
      organizationId: row.organization_id,
      workspaceId: row.workspace_id,
      ownerId: row.owner_id,
      visibility: row.visibility,
      archivedAt: row.deleted_at?.toISOString() ?? null,
    },
    action,
    context,
  );
  if (!decision.allowed) throw new DataAccessError('authorization_denied');
}

async function audit(
  input: {
    context: ResourcePrincipal;
    workspaceId: string;
    action: string;
    resourceId: string;
    decision: 'allowed' | 'denied' | 'recorded';
    reason: string;
  },
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
) {
  await sql`
    insert into allrice_audit_events (
      organization_id, workspace_id, actor_id, action, resource_type,
      resource_id, decision, reason, request_id
    ) values (
      ${input.context.organizationId}, ${input.workspaceId},
      ${actorId(input.context)}, ${input.action}, 'storage_object',
      ${input.resourceId}, ${input.decision}, ${input.reason},
      ${input.context.requestId}
    )
  `;
}

export async function createStorageMetadata(
  context: ResourcePrincipal,
  input: unknown,
  database: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
) {
  const metadata = CreateStorageMetadataSchema.parse(input);
  const owner = actorId(context);
  if (!hasWorkspaceMembership(context, metadata.workspaceId)) {
    throw new DataAccessError('authorization_denied');
  }
  const key = makeObjectKey({
    organizationId: context.organizationId,
    workspaceId: metadata.workspaceId,
    ownerId: owner,
    category: metadata.category,
    objectId: metadata.id,
  });
  const create = async (transaction: TransactionSql) => {
    await lockWorkspaceStorageQuota(
      transaction,
      context.organizationId,
      metadata.workspaceId,
    );
    const workspaces = await transaction<{ id: string }[]>`
      select id from allrice_workspaces
      where organization_id = ${context.organizationId}
        and id = ${metadata.workspaceId}
        and archived_at is null
    `;
    if (!workspaces[0]) throw new DataAccessError('authorization_denied');
    const quotas = await transaction<
      { limit_bytes: number | string | null; used_bytes: number | string }[]
    >`
      select
        q.limit_bytes as limit_bytes,
        coalesce(sum(o.size_bytes) filter (where o.state <> 'deleted'), 0) as used_bytes
      from allrice_workspaces w
      left join allrice_storage_quotas q
        on q.organization_id = w.organization_id and q.workspace_id = w.id
      left join allrice_storage_objects o
        on o.organization_id = w.organization_id and o.workspace_id = w.id
      where w.organization_id = ${context.organizationId}
        and w.id = ${metadata.workspaceId}
      group by q.limit_bytes
    `;
    const quota = quotas[0];
    if (
      !quota ||
      (quota.limit_bytes !== null &&
        Number(quota.used_bytes) + metadata.sizeBytes >
          Number(quota.limit_bytes))
    ) {
      throw new DataAccessError('quota_exceeded');
    }
    const rows = await transaction<StorageObjectRow[]>`
      insert into allrice_storage_objects (
        id, organization_id, workspace_id, owner_id, object_key, category,
        media_type, size_bytes, checksum, visibility, retention_until, immutable
      ) values (
        ${metadata.id}, ${context.organizationId}, ${metadata.workspaceId},
        ${owner}, ${key}, ${metadata.category}, ${metadata.mediaType},
        ${metadata.sizeBytes}, ${metadata.checksum}, ${metadata.visibility},
        ${metadata.retentionUntil}, ${metadata.immutable}
      )
      returning *
    `;
    return rows[0];
  };
  const row =
    'begin' in database ? await database.begin(create) : await create(database);
  if (!row) throw new Error('storage metadata creation failed');
  await audit(
    {
      context,
      workspaceId: metadata.workspaceId,
      action: 'storage.create',
      resourceId: metadata.id,
      decision: 'allowed',
      reason: 'owner_with_workspace_membership',
    },
    database,
  );
  return mapStoredFile(row);
}

export async function markStorageReady(
  context: ResourcePrincipal,
  objectId: string,
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
) {
  const rows = await sql<StorageObjectRow[]>`
    update allrice_storage_objects
    set state = 'ready', updated_at = now()
    where id = ${UuidSchema.parse(objectId)}
      and organization_id = ${context.organizationId}
      and owner_id = ${actorId(context)}
      and state = 'pending'
    returning *
  `;
  const row = rows[0];
  if (!row) throw new DataAccessError('not_found');
  return mapStoredFile(row);
}

export async function abandonStorageMetadata(
  context: RequestContext,
  objectId: string,
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
) {
  await sql`
    update allrice_storage_objects
    set state = 'deleted', deleted_at = now(), updated_at = now()
    where id = ${UuidSchema.parse(objectId)}
      and organization_id = ${context.organizationId}
      and owner_id = ${actorId(context)}
      and state = 'pending'
  `;
}

async function readAuthorizedStoredFile(
  context: ResourcePrincipal,
  objectId: string,
  sql: ReturnType<typeof getDatabase> | TransactionSql,
  purpose?: 'brand-media',
) {
  const row = await readOrdinaryReadyStorageObject(
    context,
    objectId,
    sql,
    purpose,
  );
  if (!row) throw new DataAccessError('not_found');
  let derivedDeadline: number | undefined;
  try {
    const access = await workbenchOriginFileAccess(context, row.id, sql);
    if (!access.canRead) throw new DataAccessError('authorization_denied');
    derivedDeadline = access.derivedDeadline;
  } catch (error) {
    await audit(
      {
        context,
        workspaceId: row.workspace_id,
        action: 'storage.read',
        resourceId: row.id,
        decision: 'denied',
        reason: 'resource_policy_denied',
      },
      sql,
    );
    throw error;
  }
  return { file: mapStoredFile(row), derivedDeadline };
}

export async function getStoredFile(
  context: ResourcePrincipal,
  objectId: string,
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
  purpose?: 'brand-media',
) {
  const { file } = await readAuthorizedStoredFile(
    context,
    objectId,
    sql,
    purpose,
  );
  return file;
}

export async function getStoredFileForDownload(
  context: ResourcePrincipal,
  objectId: string,
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
) {
  const { file, derivedDeadline } = await readAuthorizedStoredFile(
    context,
    objectId,
    sql,
  );
  return {
    object: file.object,
    derived: derivedDeadline !== undefined,
    derivedDeadline,
  };
}

export async function prepareStorageDelete(
  context: RequestContext,
  objectId: string,
) {
  const sql = getDatabase();
  const scienceReceipts = await scienceReceiptSchemaReady(sql);
  const rows = await sql<StorageObjectRow[]>`
    select * from allrice_storage_objects
    where id = ${UuidSchema.parse(objectId)}
      and organization_id = ${context.organizationId}
      and (${context.workspaceId}::uuid is null or workspace_id = ${context.workspaceId})
      and state = 'ready'
      and not exists(select 1 from allrice_deliverable_versions d where d.object_id=allrice_storage_objects.id)
      and not exists(select 1 from allrice_knowledge_revisions retained where retained.file_object_id=allrice_storage_objects.id)
      ${scienceReceipts ? sql`and not exists(select 1 from allrice_science_delivery_receipts s where s.organization_id=allrice_storage_objects.organization_id and s.workspace_id=allrice_storage_objects.workspace_id and s.draft_object_id=allrice_storage_objects.id)` : sql``}
  `;
  const row = rows[0];
  if (!row) throw new DataAccessError('not_found');
  authorizeFile(context, row, 'resource:delete');
  return mapStoredFile(row);
}

export async function completeStorageDelete(
  context: RequestContext,
  objectId: string,
) {
  const sql = getDatabase();
  const scienceReceipts = await scienceReceiptSchemaReady(sql);
  const rows = await sql<StorageObjectRow[]>`
    update allrice_storage_objects
    set state = 'deleted', deleted_at = now(), updated_at = now()
    where id = ${UuidSchema.parse(objectId)}
      and organization_id = ${context.organizationId}
      and state = 'ready'
      and not exists(select 1 from allrice_deliverable_versions d where d.object_id=allrice_storage_objects.id)
      and not exists(select 1 from allrice_knowledge_revisions retained where retained.file_object_id=allrice_storage_objects.id)
      ${scienceReceipts ? sql`and not exists(select 1 from allrice_science_delivery_receipts s where s.organization_id=allrice_storage_objects.organization_id and s.workspace_id=allrice_storage_objects.workspace_id and s.draft_object_id=allrice_storage_objects.id)` : sql``}
    returning *
  `;
  const row = rows[0];
  if (!row) throw new DataAccessError('not_found');
  await sql`
    update allrice_storage_access_grants
    set revoked_at = now()
    where object_id = ${row.id} and revoked_at is null
  `;
  await sql.begin(async (transaction) => {
    await transaction`
      update allrice_memories
      set archived_at = now(), updated_at = now()
      where organization_id = ${context.organizationId}
        and workspace_id = ${row.workspace_id}
        and source_type = 'file'
        and source_id = ${row.id}
        and archived_at is null
      returning id
    `;
  });
  await audit({
    context,
    workspaceId: row.workspace_id,
    action: 'storage.delete',
    resourceId: row.id,
    decision: 'allowed',
    reason: 'resource_policy_allowed',
  });
}

export async function saveStorageGrant(
  context: RequestContext,
  grant: SignedAccessGrant,
) {
  if (grant.subjectId !== actorId(context)) {
    throw new DataAccessError('authorization_denied');
  }
  const file = await getStoredFile(context, grant.objectId);
  const sql = getDatabase();
  await sql`
    insert into allrice_storage_access_grants (
      nonce, object_id, subject_id, operation, expires_at
    ) values (
      ${grant.nonce}, ${grant.objectId}, ${grant.subjectId},
      ${grant.operation}, ${grant.expiresAt}
    )
  `;
  await audit({
    context,
    workspaceId: file.object.workspaceId,
    action: 'storage.sign',
    resourceId: file.object.id,
    decision: 'allowed',
    reason: 'resource_policy_allowed',
  });
}

export async function resolveStorageGrant(
  grant: SignedAccessGrant,
  authenticate: (
    target: Pick<StorageObject, 'organizationId' | 'workspaceId'>,
  ) => Promise<RequestContext | null>,
) {
  const sql = getDatabase();
  const scienceReceipts = await scienceReceiptSchemaReady(sql);
  const rows = await sql<StorageObjectRow[]>`
    select o.*
    from allrice_storage_access_grants g
    join allrice_storage_objects o on o.id = g.object_id
    where g.nonce = ${grant.nonce}
      and g.object_id = ${grant.objectId}
      and g.subject_id = ${grant.subjectId}
      and g.operation = ${grant.operation}
      and g.expires_at > now()
      and g.revoked_at is null
      and o.state = 'ready'
      and not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_knowledge_revisions retained where retained.file_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_materials m where m.object_id=o.id)
      and not exists(select 1 from allrice_company_run_assets r where r.material_object_id=o.id)
      ${scienceReceipts ? sql`and not exists(select 1 from allrice_science_delivery_receipts s where s.organization_id=o.organization_id and s.workspace_id=o.workspace_id and s.draft_object_id=o.id and s.deliverable_version_id is null)` : sql``}
  `;
  const row = rows[0];
  if (!row) throw new DataAccessError('grant_invalid');
  // The target comes from the validated grant's object, never browser headers.
  // Authentication keeps the host/portal boundary before selecting this scope.
  const context = await authenticate({
    organizationId: row.organization_id,
    workspaceId: row.workspace_id,
  });
  if (!context) throw new DataAccessError('authentication_required');
  if (
    context.actor.type !== 'user' ||
    !context.sessionId ||
    context.actor.id !== grant.subjectId ||
    context.actor.id !== row.owner_id ||
    context.organizationId !== row.organization_id ||
    context.workspaceId !== row.workspace_id ||
    !(await readContentPrincipal(context, sql))
  )
    throw new DataAccessError('grant_invalid');
  return getStoredFile(context, row.id, sql);
}

export function newStorageObjectId() {
  return randomUUID();
}
