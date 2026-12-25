import { createHash, randomUUID } from 'node:crypto';
import type { TransactionSql } from 'postgres';
import {
  ContentOwnershipSchema,
  WorkbenchFileSchema,
  WorkbenchFileUploadSchema,
  WorkbenchDeliverablesFilterSchema,
  WorkbenchDeliverablesCatalogSchema,
  WorkbenchFileFavoriteSchema,
  PanelWriteReceiptQuerySchema,
  PanelWriteReceiptSchema,
  type WorkbenchDeliverable,
  type ContentPrincipal,
  UuidSchema,
  type RequestContext,
  type StorageObject,
  type StoragePort,
  type WorkbenchFile,
  type AuthorizedDeliverableResource,
} from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import { brandMediaAiObject } from './brand-media/account-root.ts';
import { lockWorkspaceStorageQuota } from './core/storage-quota.ts';
import {
  abandonStorageMetadata,
  createStorageMetadata,
  DataAccessError,
  getStoredFile,
  markStorageReady,
} from './data.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { isPlatformAdmin } from './platform-authority.ts';
import {
  completeReferenceUpload,
  getReferenceFile,
  listReferenceRevisions,
  prepareReferenceUpload,
  referenceLibraryOptions,
  referenceSourceAccess,
  readPublishableWorkbenchArtifacts,
  readDeliverableReferenceRevisions,
} from './reference-library.ts';
import {
  businessDeliverablePredicate,
  personalWorkbenchOrigins,
} from './workbench-file-personal.ts';
import { assertWorkbenchSession } from './artifact-review.ts';
import { readOwnedReferencePublications } from './reference-publication-projections.ts';
import {
  employeeDisplayAccentSql,
  personalInstanceNameSql,
} from './employees/employee-instance-policy.ts';
import { allocateWorkbenchFileName } from './workbench-file-name.ts';
import {
  readWorkbenchFilePolicy,
  readWorkbenchFilePolicies,
  workbenchFileAccess,
  scienceReceiptSchemaReady,
  workbenchOriginFileAccess,
  type FilePolicyDatabase,
} from './workbench-file-access.ts';

export {
  isQuotableReferenceSource,
  isWorkbenchFileQuotable,
  quotableWorkbenchFileIds,
  type QuotableWorkbenchFileInput,
} from './workbench-file-quotable.ts';

export class WorkbenchFileError extends Error {
  constructor(
    readonly code:
      | 'version_conflict'
      | 'request_conflict'
      | 'invalid_file'
      | 'upload_expired',
    message: string,
  ) {
    super(message);
  }
}
const digest = (value: string | Uint8Array) =>
  `sha256:${createHash('sha256').update(value).digest('hex')}`;

export async function readWorkbenchUploadReceipt(
  contextInput: RequestContext,
  input: unknown,
) {
  const value = PanelWriteReceiptQuerySchema.parse(input);
  const context = scoped(contextInput, value.workspaceId);
  if (value.operation !== 'upload' || !(await readContentPrincipal(context)))
    throw new DataAccessError('authorization_denied');
  const [row] =
    await getDatabase()`select p.object_id,p.upload_digest,(o.state='ready') ready
    from allrice_workbench_file_policies p join allrice_storage_objects o on o.id=p.object_id
    where p.organization_id=${context.organizationId} and p.workspace_id=${value.workspaceId}
      and p.owner_id=${context.actor.id} and o.owner_id=${context.actor.id}
      and p.upload_request_id=${value.requestId}`;
  return PanelWriteReceiptSchema.parse({
    requestId: value.requestId,
    operation: value.operation,
    status: row ? 'recorded' : 'unknown',
    inputDigest: row?.upload_digest ?? null,
    result: row ? { objectId: row.object_id } : null,
    ready: row?.ready ?? null,
  });
}
type Facts = {
  id: string;
  organization_id: string;
  workspace_id: string;
  owner_id: string;
  object_key: string;
  checksum: StorageObject['checksum'];
  media_type: string;
  size_bytes: number | string;
  retention_until: Date | null;
  deleted_at: Date | null;
  immutable: boolean;
  visibility: 'private' | 'workspace' | 'organization';
  category: string;
  created_at: Date;
  file_name: string;
  series_id: string | null;
  artifact_id: string | null;
  business_deliverable: boolean | null;
  artifact_version: number | null;
  artifact_session_id: string | null;
  artifact_session_owner: string | null;
  source_id: string | null;
  source_ownership: unknown;
  legacy_company_asset_id: string | null;
};
function scoped(context: RequestContext, workspaceId: string): RequestContext {
  if (context.actor.type !== 'user')
    throw new DataAccessError('authentication_required');
  UuidSchema.parse(workspaceId);
  if (context.workspaceId && context.workspaceId !== workspaceId)
    throw new DataAccessError('authorization_denied');
  return { ...context, workspaceId };
}
function workbenchFileFacts(sql: FilePolicyDatabase) {
  return sql`
    select o.*,coalesce(d.file_name,f.file_name,p.file_name,r.file_name,'未命名文件') as file_name,
      d.series_id,d.id as artifact_id,d.version as artifact_version,d.business_deliverable,
      d.session_id as artifact_session_id,d.session_owner as artifact_session_owner,
      r.source_id,r.ownership as source_ownership,r.legacy_company_asset_id
    from allrice_storage_objects o
    join allrice_workspaces w on w.id=o.workspace_id and w.archived_at is null
    left join allrice_workbench_file_policies p on p.object_id=o.id
    left join lateral (select dv.*,s.owner_id as session_owner,${businessDeliverablePredicate(sql)} as business_deliverable from allrice_deliverable_versions dv
      left join allrice_workbench_artifacts a on a.version_id=dv.id
      left join allrice_chat_sessions s on s.id=dv.session_id where dv.object_id=o.id order by dv.version desc limit 1) d on true
    left join lateral (select file_name from allrice_file_references where object_id=o.id order by created_at desc limit 1) f on true
    left join lateral (select kr.file_name,s.id as source_id,s.ownership,s.legacy_company_asset_id
      from allrice_knowledge_revisions kr join allrice_knowledge_sources s on s.id=kr.knowledge_source_id
      where kr.file_object_id=o.id and s.ownership is not null and kr.status='published'
      order by kr.revision desc limit 1) r on true
  `;
}
async function facts(objectId: string, sql: FilePolicyDatabase) {
  const [row] = await sql<Facts[]>`
    ${workbenchFileFacts(sql)}
    where o.id=${UuidSchema.parse(objectId)} and o.state='ready' and o.deleted_at is null and (o.retention_until is null or o.retention_until>clock_timestamp())
  `;
  if (!row) throw new DataAccessError('not_found');
  return row;
}
function object(row: Facts): StorageObject {
  return {
    id: row.id,
    organizationId: row.organization_id,
    workspaceId: row.workspace_id,
    ownerId: row.owner_id,
    key: row.object_key as StorageObject['key'],
    checksum: row.checksum,
    mediaType: row.media_type,
    sizeBytes: Number(row.size_bytes),
    immutable: row.immutable,
    retentionUntil: row.retention_until?.toISOString() ?? null,
    deletedAt: row.deleted_at?.toISOString() ?? null,
  };
}

/** Resolves a file without revealing the original private conversation. */
export async function readWorkbenchFile(
  context: RequestContext,
  objectId: string,
  sql: FilePolicyDatabase = getDatabase(),
) {
  const principal = await readContentPrincipal(context, sql);
  if (!principal) throw new DataAccessError('authorization_denied');
  const row = await facts(objectId, sql);
  if (
    !row.source_id &&
    !(await workbenchOriginFileAccess(context, objectId, sql)).canRead
  )
    throw new DataAccessError('not_found');
  if (row.source_id) {
    const [binding] = await sql<{ origin_object_id: string }[]>`
      select origin_object_id from allrice_workbench_reference_bindings
      where source_id=${row.source_id} and organization_id=${context.organizationId}`;
    // Retained bytes are only available through the governed reference. They
    // must never acquire an independent file policy that outlives its origin.
    if (binding && binding.origin_object_id !== row.id)
      throw new DataAccessError('not_found');
  }
  const policy = await workbenchFileAccess(context, objectId, sql);
  let canMaintain = false;
  if (policy) {
    if (!policy.canRead) throw new DataAccessError('not_found');
    canMaintain = policy.canMaintain;
  } else if (row.source_id) {
    const source = await referenceSourceAccess(context, row.source_id, sql);
    if (source.source.status !== 'active')
      throw new DataAccessError('not_found');
    canMaintain =
      source.access.canMaintain &&
      source.ownership.scope !== 'platform' &&
      !source.legacy;
  } else {
    await getStoredFile(context, objectId, sql, 'brand-media');
    canMaintain =
      principal.writable &&
      (row.owner_id === principal.userId ||
        principal.maintenanceLevel === 'company');
  }
  return {
    row,
    object: object(row),
    policy: policy?.policy ?? null,
    departments: policy?.departments ?? [],
    canMaintain,
  };
}

/** Check the portal account and file ACL in the same current snapshot. */
export function readWorkbenchFileForPortal(
  context: RequestContext,
  objectId: string,
  accountKind: 'employee' | 'platform_admin',
) {
  return getDatabase().begin('isolation level repeatable read', async (tx) => {
    if (
      (await isPlatformAdmin(context, tx)) !==
      (accountKind === 'platform_admin')
    )
      throw new DataAccessError('authorization_denied');
    return readWorkbenchFile(context, objectId, tx);
  });
}

async function auditFile(
  context: RequestContext,
  objectId: string,
  workspaceId: string,
  action: string,
  revision: number,
  sql: FilePolicyDatabase,
) {
  await sql`insert into allrice_audit_events
    (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id)
    values (${context.organizationId},${workspaceId},${context.actor.id},${action},'storage_object',${objectId},'allowed',${'file_policy_revision_' + revision},${context.requestId})`;
}

export async function uploadWorkbenchFile(
  contextInput: RequestContext,
  input: unknown,
  storage: StoragePort,
  qualification?: {
    signal: AbortSignal;
    current(transaction?: TransactionSql): Promise<void>;
    discardInterrupted?(error: unknown): boolean | Promise<boolean>;
  },
) {
  const value = WorkbenchFileUploadSchema.parse(input),
    context = scoped(contextInput, value.workspaceId);
  if (
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value.contentBase64) ||
    value.contentBase64.length % 4 !== 0
  )
    throw new WorkbenchFileError(
      'invalid_file',
      '文件内容未通过检查，请重新选择文件。',
    );
  const bytes = Buffer.from(value.contentBase64, 'base64'),
    checksum = digest(bytes);
  const requestDigest = digest(
    JSON.stringify({
      ...value,
      contentBase64: checksum,
      ...(qualification?.discardInterrupted ? { qualifiedUpload: true } : {}),
    }),
  );
  const db = getDatabase();
  const uploadKey =
    context.organizationId + '/' + context.actor.id + '/' + value.requestId;
  const prepared = await db.begin(async (tx) => {
    await lockWorkspaceStorageQuota(
      tx,
      context.organizationId,
      value.workspaceId,
    );
    if (!(await readContentPrincipal(context, tx, true))?.writable)
      throw new DataAccessError('authorization_denied');
    await qualification?.current(tx);
    await tx`select pg_advisory_xact_lock(hashtextextended(${uploadKey},0))`;
    const [existing] = await tx<
      { object_id: string; upload_digest: string; state: string }[]
    >`
      select p.object_id,p.upload_digest,o.state from allrice_workbench_file_policies p
      join allrice_storage_objects o on o.id=p.object_id
      where p.organization_id=${context.organizationId} and p.owner_id=${context.actor.id} and p.upload_request_id=${value.requestId}`;
    if (existing) {
      if (existing.upload_digest !== requestDigest)
        throw new WorkbenchFileError(
          'request_conflict',
          '同一个上传请求包含了不同文件，请重新发起。',
        );
      return {
        objectId: existing.object_id,
        ready: existing.state === 'ready',
      };
    }
    const id = randomUUID();
    const fileName = await allocateWorkbenchFileName(
      tx,
      {
        organizationId: context.organizationId,
        workspaceId: value.workspaceId,
        ownerId: context.actor.id,
      },
      id,
      value.fileName,
    );
    await createStorageMetadata(
      context,
      {
        id,
        workspaceId: value.workspaceId,
        category: 'uploads',
        mediaType: value.mediaType,
        sizeBytes: bytes.byteLength,
        checksum,
        visibility: 'private',
        retentionUntil: null,
        immutable: true,
      },
      tx,
    );
    await tx`insert into allrice_workbench_file_policies
      (object_id,organization_id,workspace_id,owner_id,file_name,scope,department_ids,upload_request_id,upload_digest)
      values (${id},${context.organizationId},${value.workspaceId},${context.actor.id},${fileName},'personal','{}',${value.requestId},${requestDigest})`;
    await auditFile(
      context,
      id,
      value.workspaceId,
      qualification?.discardInterrupted
        ? 'workbench.file.upload.scoped'
        : 'workbench.file.upload',
      1,
      tx,
    );
    return { objectId: id, ready: false };
  });
  if (prepared.ready) return { objectId: prepared.objectId };

  const store = (file: Facts) =>
    storage.put(object(file), new Blob([new Uint8Array(bytes)]).stream());
  const finish = async (tx: TransactionSql) => {
    await qualification?.current(tx);
    const access = await workbenchFileAccess(
      context,
      prepared.objectId,
      tx,
      true,
    );
    if (!access?.canMaintain) throw new DataAccessError('authorization_denied');
    const [current] =
      await tx`select state from allrice_storage_objects where id=${prepared.objectId} for update`;
    if (qualification?.discardInterrupted) await qualification.current(tx);
    qualification?.signal.throwIfAborted();
    if (current?.state === 'pending')
      await markStorageReady(context, prepared.objectId, tx);
    else if (current?.state !== 'ready') throw new DataAccessError('not_found');
  };
  const [file] = await db<
    (Facts & { state: 'pending' | 'ready' | 'deleted' })[]
  >`select * from allrice_storage_objects
      where id=${prepared.objectId} and organization_id=${context.organizationId}
        and workspace_id=${value.workspaceId} and owner_id=${context.actor.id}`;
  const abandoned = async () => {
    const file = await db.begin(async (tx) => {
      const [row] = await tx<(Facts & { state: string })[]>`
        select * from allrice_storage_objects where id=${prepared.objectId}
          and organization_id=${context.organizationId}
          and workspace_id=${value.workspaceId} and owner_id=${context.actor.id}
        for update`;
      if (!row || row.state === 'ready') return;
      if (row.state === 'pending')
        await abandonStorageMetadata(context, prepared.objectId, tx);
      return object(row);
    });
    if (!file) return;
    const tombstone = {
      ...file,
      immutable: false,
      deletedAt: file.deletedAt ?? new Date().toISOString(),
    };
    // Retry transient deletion failures. The tombstone also lets a later
    // replay of this upload clean up the same key after storage recovers.
    await storage.delete(tombstone).catch(() => storage.delete(tombstone));
  };
  if (qualification?.discardInterrupted && file?.state === 'ready')
    return { objectId: prepared.objectId };
  const unavailable = new WorkbenchFileError(
    qualification?.discardInterrupted ? 'upload_expired' : 'invalid_file',
    '该上传已不可继续，请重新发起。',
  );
  if (file?.state !== 'pending') {
    if (qualification?.discardInterrupted && file?.state === 'deleted')
      await abandoned();
    throw unavailable;
  }

  // Identical retries only copy the bytes for this request digest. A late
  // writer encountering a tombstone repeats deletion after its copy settles.
  // Storage I/O runs without occupying a PostgreSQL connection.
  try {
    await qualification?.current();
    qualification?.signal.throwIfAborted();
    await store(file);
    qualification?.signal.throwIfAborted();
    await db.begin(finish);
  } catch (error) {
    if (
      qualification?.discardInterrupted &&
      ((await qualification.discardInterrupted(error)) ||
        (error instanceof DataAccessError && error.code === 'not_found'))
    ) {
      try {
        await abandoned();
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          'Workbench upload cleanup failed',
          { cause: error },
        );
      }
    }
    throw error;
  }
  return { objectId: prepared.objectId };
}

/** Reservation binds current authority atomically; byte copying holds no DB transaction. */
async function snapshotFile(
  context: RequestContext,
  file: Awaited<ReturnType<typeof readWorkbenchFile>>,
  requestId: string,
  storage: StoragePort,
  options?: {
    source: AuthorizedDeliverableResource;
    signal: AbortSignal;
    requireCurrentAccess(transaction?: TransactionSql): Promise<void>;
  },
) {
  await options?.requireCurrentAccess();
  if (file.row.legacy_company_asset_id)
    throw new WorkbenchFileError(
      'invalid_file',
      '请通过已发布资料的原入口使用这个固定版本。',
    );
  const existingSource = file.policy?.reference_source_id ?? file.row.source_id;
  if (existingSource) {
    const revisions = await listReferenceRevisions(
      context,
      context.workspaceId!,
      existingSource,
    );
    const exact = revisions.find(
      (reference) =>
        reference.status === 'active' &&
        reference.checksum === file.object.checksum,
    );
    if (exact) {
      const existing = await getReferenceFile(
        context,
        context.workspaceId!,
        exact.revisionId,
      );
      return {
        sourceId: exact.sourceId,
        revisionId: exact.revisionId,
        object: existing.object,
        alreadyReady: true,
      };
    }
  }
  if (file.object.sizeBytes > 50 * 1024 * 1024)
    throw new WorkbenchFileError(
      'invalid_file',
      '这个文件超过长期参考的上传容量，请先拆分资料。',
    );
  if (
    options &&
    (options.source.source.objectId !== file.object.id ||
      options.source.source.checksum !== file.object.checksum ||
      options.source.sizeBytes !== file.object.sizeBytes)
  )
    throw new DataAccessError('not_found');
  const bytes = new Uint8Array(
    await new Response(
      options
        ? await options.source.open(options.signal)
        : await storage.get(file.object),
    ).arrayBuffer(),
  );
  await options?.requireCurrentAccess();
  if (
    bytes.byteLength !== file.object.sizeBytes ||
    digest(bytes) !== file.object.checksum
  )
    throw new WorkbenchFileError(
      'invalid_file',
      '文件内容校验未通过，请重新读取。',
    );
  const prepared = await prepareReferenceUpload(
    context,
    {
      workspaceId: context.workspaceId!,
      requestId,
      scope: 'personal',
      fileName: file.row.file_name.slice(0, 160),
      purpose: '',
      mediaType: file.object.mediaType,
      contentBase64: Buffer.from(bytes).toString('base64'),
    },
    { originObjectId: file.object.id },
    options ? { qualification: options } : undefined,
  );
  await options?.requireCurrentAccess();
  if (!prepared.alreadyReady) {
    await storage.put(
      prepared.object,
      new Blob([new Uint8Array(prepared.bytes)]).stream(),
    );
    await options?.requireCurrentAccess();
    await completeReferenceUpload(
      context,
      context.workspaceId!,
      prepared.revisionId,
      options,
    );
  }
  return prepared;
}

/** Prepare an exact, permission-bound reference. Processing status remains
 * truthful; the client selects it only after the existing processor is ready. */
export async function captureWorkbenchFileReference(
  contextInput: RequestContext,
  workspaceId: string,
  objectId: string,
  requestId: string,
  storage: StoragePort,
  options?: {
    source: AuthorizedDeliverableResource;
    signal: AbortSignal;
    requireCurrentAccess(transaction?: TransactionSql): Promise<void>;
  },
) {
  const context = scoped(contextInput, workspaceId);
  UuidSchema.parse(requestId);
  const file = options
    ? await readPersonalWorkbenchFile(context, objectId)
    : await readWorkbenchFile(context, objectId);
  const copy = await snapshotFile(context, file, requestId, storage, options);
  const references = await listReferenceRevisions(
    context,
    workspaceId,
    copy.sourceId,
  );
  const reference = references.find((r) => r.revisionId === copy.revisionId);
  if (!reference) throw new DataAccessError('not_found');
  await options?.requireCurrentAccess();
  return reference;
}

/** Owner primitive for one eligible original, without loading directory
 * presentation, employee filters or reference-publication projections. */
export async function readPersonalWorkbenchFile(
  contextInput: RequestContext,
  objectIdInput: string,
) {
  if (!contextInput.workspaceId)
    throw new DataAccessError('authorization_denied');
  const context = scoped(contextInput, contextInput.workspaceId);
  const objectId = UuidSchema.parse(objectIdInput);
  const db = getDatabase();
  const [eligible] = await db<{ id: string }[]>`
    with ${personalWorkbenchOrigins(db, {
      organizationId: context.organizationId,
      workspaceId: context.workspaceId!,
      ownerId: context.actor.id,
    })} select id from origins where id=${objectId}`;
  if (!eligible) throw new DataAccessError('not_found');
  const file = await readWorkbenchFile(context, objectId);
  if (file.object.ownerId !== context.actor.id)
    throw new DataAccessError('not_found');
  return file;
}

type DeliverableFilter = ReturnType<
  typeof WorkbenchDeliverablesFilterSchema.parse
>;
type DeliverableCandidate = {
  id: string;
  category: WorkbenchDeliverable['category'];
  sources: WorkbenchDeliverable['sources'];
  favorite: boolean;
};

function deliverableDirectory(
  db: TransactionSql,
  context: RequestContext,
  filter: DeliverableFilter,
) {
  return db`with ${personalWorkbenchOrigins(db, { organizationId: context.organizationId, workspaceId: filter.workspaceId, ownerId: context.actor.id }, { objectId: filter.objectId })}, source_ids as (
    select b.object_id,b.session_id from business b join origins o on o.id=b.object_id
    union select r.object_id,r.session_id from allrice_file_references r join origins o on o.id=r.object_id and o.category='upload'
      where r.owner_id=${context.actor.id}
  ), sources as (
    select r.object_id,s.id as session_id,s.title as session_title,s.employee_assignment_id,s.updated_at as session_updated_at,
      coalesce(s.employee_instance_id,s.employee_assignment_id) as employee_instance_id,
      coalesce(case when ${personalInstanceNameSql(db)} then i.profile->>'name' end,v.name) as employee_name,
      ${employeeDisplayAccentSql(db)} as accent
    from source_ids r join allrice_chat_sessions s on s.id=r.session_id
      and s.organization_id=${context.organizationId} and s.workspace_id=${filter.workspaceId} and s.owner_id=${context.actor.id}
    join allrice_employee_versions v on v.id=s.employee_version_id
    left join allrice_employee_instances i on i.id=coalesce(s.employee_instance_id,s.employee_assignment_id)
      and i.organization_id=s.organization_id and i.workspace_id=s.workspace_id and i.owner_id=${context.actor.id}
  ), eligible as (
    select o.*,exists(select 1 from allrice_workbench_file_favorites f where f.organization_id=${context.organizationId}
      and f.workspace_id=${filter.workspaceId} and f.user_id=${context.actor.id} and f.object_id=o.id) as favorite,
      coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'sessionId',s.session_id,'sessionTitle',s.session_title,'employeeAssignmentId',s.employee_assignment_id,
      'employeeInstanceId',s.employee_instance_id,'employeeName',s.employee_name,'accentColor',s.accent)) order by s.session_id)
      from sources s where s.object_id=o.id),'[]'::jsonb) as sources
    from origins o
  ), filtered as (
    select * from eligible e where (${filter.category}='all' or e.category=${filter.category} or (${filter.category}='favorite' and e.favorite))
      and (${filter.category}='favorite' or ${filter.employeeInstanceId ?? null}::uuid is null or exists(select 1 from sources s
        where s.object_id=e.id and s.employee_instance_id=${filter.employeeInstanceId ?? null}::uuid))
      and position(lower(${filter.query}) in lower(e.file_name))>0
  )`;
}

async function projectDeliverablePage(
  tx: TransactionSql,
  context: RequestContext,
  principal: ContentPrincipal,
  candidates: readonly DeliverableCandidate[],
): Promise<WorkbenchDeliverable[]> {
  if (!candidates.length) return [];
  const ids = candidates.map((row) => row.id);
  const records = await tx<Facts[]>`
    /* workbench deliverable facts */
    ${workbenchFileFacts(tx)}
    where o.id=any(${ids}::uuid[]) and o.organization_id=${context.organizationId}
      and o.workspace_id=${context.workspaceId} and o.owner_id=${principal.userId}
      and o.state='ready' and o.deleted_at is null and (o.retention_until is null or o.retention_until>clock_timestamp())
      and r.source_id is null
  `;
  const policies = await readWorkbenchFilePolicies(
    tx,
    principal,
    records.map((row) => row.id),
  );
  const files = new Map(
    records
      .filter((row) => policies.get(row.id)?.canRead !== false)
      .map((row) => [row.id, row]),
  );
  const publishable = await readPublishableWorkbenchArtifacts(
    tx,
    context,
    principal.writable
      ? [...files.values()].flatMap((file) =>
          file.artifact_id ? [file.artifact_id] : [],
        )
      : [],
  );
  const publications = await readOwnedReferencePublications(
    context,
    [...files.keys()],
    tx,
    principal,
  );
  const sourceIds = new Set<string>();
  for (const id of files.keys()) {
    const policy = policies.get(id)?.policy;
    if (policy?.reference_enabled && policy.reference_source_id)
      sourceIds.add(policy.reference_source_id);
  }
  const references = await readDeliverableReferenceRevisions(
    tx,
    context,
    principal,
    [...sourceIds],
  );
  const bySource = new Map(
    references.map((reference) => [reference.sourceId, reference]),
  );

  return candidates.flatMap((candidate) => {
    const row = files.get(candidate.id);
    if (!row) return [];
    const access = policies.get(row.id);
    const policy = access?.policy;
    return [
      {
        objectId: row.id,
        workspaceId: context.workspaceId!,
        fileName: row.file_name,
        mediaType: row.media_type,
        checksum: row.checksum,
        sizeBytes: Number(row.size_bytes),
        createdAt: row.created_at.toISOString(),
        ownedByMe: true,
        canMaintain: access?.canMaintain ?? principal.writable,
        revision: policy?.revision ?? 0,
        sharing: {
          scope: policy?.scope ?? 'personal',
          departmentIds: policy?.department_ids ?? [],
          departmentNames:
            access?.departments.map((department) => department.name) ?? [],
        },
        category: candidate.category,
        sessionIds: candidate.sources.map((source) => source.sessionId),
        artifact:
          candidate.category === 'artifact' &&
          row.artifact_id &&
          row.artifact_session_id
            ? {
                id: row.artifact_id,
                sessionId: row.artifact_session_id,
                version: row.artifact_version!,
              }
            : null,
        origin:
          candidate.category === 'artifact'
            ? 'business-deliverable'
            : 'user-upload',
        sources: candidate.sources,
        favorite: candidate.favorite,
        canPublishReference:
          principal.writable &&
          (row.artifact_id
            ? publishable.has(row.artifact_id)
            : candidate.category === 'upload'),
        publication: publications.get(row.id) ?? null,
        isReference: policy?.reference_enabled ?? false,
        reference:
          policy?.reference_enabled && policy.reference_source_id
            ? (bySource.get(policy.reference_source_id) ?? null)
            : null,
      },
    ];
  });
}

/** Personal directory and exact file metadata share one authorization snapshot. */
export async function readWorkbenchDeliverables(
  contextInput: RequestContext,
  input: unknown,
) {
  const filter = WorkbenchDeliverablesFilterSchema.parse(input);
  const context = scoped(contextInput, filter.workspaceId);
  return getDatabase().begin(
    'isolation level repeatable read read only',
    async (tx) => {
      const principal = await readContentPrincipal(context, tx);
      if (!principal) throw new DataAccessError('authorization_denied');
      const directory = deliverableDirectory(tx, context, filter);
      if (filter.objectId) {
        if (filter.cursor) throw new DataAccessError('not_found');
        const rows = await tx<
          DeliverableCandidate[]
        >`${directory} select * from filtered`;
        const files = await projectDeliverablePage(
          tx,
          context,
          principal,
          rows,
        );
        if (!files.length) throw new DataAccessError('not_found');
        return WorkbenchDeliverablesCatalogSchema.parse({
          viewerId: principal.userId,
          files,
          employees: [],
          nextCursor: null,
        });
      }
      if (filter.cursor) {
        const [cursor] =
          await tx`${directory} select id from filtered where id=${filter.cursor}`;
        if (!cursor) throw new DataAccessError('not_found');
      }
      const rows = await tx<DeliverableCandidate[]>`${directory}
      select * from filtered where (${filter.cursor ?? null}::uuid is null or
        (created_at,id)<((select created_at from filtered where id=${filter.cursor ?? null}::uuid),${filter.cursor ?? null}::uuid))
      order by created_at desc,id desc limit 51`;
      const employees = await tx<{ id: string; name: string }[]>`${directory}
      select id,name from (select distinct on(employee_instance_id) employee_instance_id as id,employee_name as name
        from sources order by employee_instance_id,session_updated_at desc,session_id desc) names order by name,id`;
      const files = await projectDeliverablePage(
        tx,
        context,
        principal,
        rows.slice(0, 50),
      );
      return WorkbenchDeliverablesCatalogSchema.parse({
        viewerId: principal.userId,
        files,
        employees,
        nextCursor: rows.length > 50 ? rows[49]!.id : null,
      });
    },
  );
}

/** The badge observes the same first page as the unfiltered owner directory. */
export async function readWorkbenchDeliverableIds(
  contextInput: RequestContext,
  workspaceId: string,
) {
  const context = scoped(contextInput, workspaceId);
  return getDatabase().begin(
    'isolation level repeatable read read only',
    async (tx) => {
      const principal = await readContentPrincipal(context, tx);
      if (!principal) throw new DataAccessError('authorization_denied');
      const rows = await tx<{ id: string }[]>`with ${personalWorkbenchOrigins(
        tx,
        {
          organizationId: context.organizationId,
          workspaceId,
          ownerId: principal.userId,
        },
        {},
      )}
      select id from origins order by created_at desc,id desc limit 50`;
      const ids = rows.map((row) => row.id);
      if (!ids.length) return ids;
      const policies = await readWorkbenchFilePolicies(tx, principal, ids);
      return ids.filter((id) => policies.get(id)?.canRead !== false);
    },
  );
}

export async function setWorkbenchFileFavorite(
  contextInput: RequestContext,
  objectIdInput: string,
  input: unknown,
  qualification?: {
    signal: AbortSignal;
    current(tx: TransactionSql): Promise<void>;
  },
) {
  const value = WorkbenchFileFavoriteSchema.parse(input);
  const context = scoped(contextInput, contextInput.workspaceId!);
  const objectId = UuidSchema.parse(objectIdInput);
  return getDatabase().begin(async (tx) => {
    if (!(await readContentPrincipal(context, tx, true)))
      throw new DataAccessError('authorization_denied');
    await qualification?.current(tx);
    const [locked] = await tx`
      select id from allrice_storage_objects
      where id=${objectId} and organization_id=${context.organizationId}
        and workspace_id=${context.workspaceId!} and owner_id=${context.actor.id}
        and state='ready' and deleted_at is null
        and (retention_until is null or retention_until>clock_timestamp())
      for share
    `;
    if (!locked) throw new DataAccessError('not_found');
    const [eligible] = await tx<
      { id: string }[]
    >`with ${personalWorkbenchOrigins(tx, {
      organizationId: context.organizationId,
      workspaceId: context.workspaceId!,
      ownerId: context.actor.id,
    })} select id from origins where id=${objectId}`;
    if (!eligible) throw new DataAccessError('not_found');
    const file = await readWorkbenchFile(context, objectId, tx);
    if (file.object.ownerId !== context.actor.id)
      throw new DataAccessError('not_found');
    qualification?.signal.throwIfAborted();
    if (value.favorite)
      await tx`insert into allrice_workbench_file_favorites(organization_id,workspace_id,user_id,object_id)
        values(${context.organizationId},${context.workspaceId!},${context.actor.id},${objectId}) on conflict do nothing`;
    else
      await tx`delete from allrice_workbench_file_favorites where organization_id=${context.organizationId}
        and workspace_id=${context.workspaceId!} and user_id=${context.actor.id} and object_id=${objectId}`;
    return { viewerId: context.actor.id, objectId, favorite: value.favorite };
  });
}

export async function readWorkbenchFileCatalog(
  contextInput: RequestContext,
  input: {
    workspaceId: string;
    sessionId?: string | null;
    scope?: string;
    query?: string;
  },
) {
  const context = scoped(contextInput, input.workspaceId),
    db = getDatabase();
  const principal = await readContentPrincipal(context);
  if (!principal) throw new DataAccessError('authorization_denied');
  if (input.sessionId)
    await db.begin((tx) =>
      assertWorkbenchSession(tx, context, input.sessionId!, false, false),
    );
  const options = await referenceLibraryOptions(context, input.workspaceId);
  const pattern = '%' + (input.query ?? '').slice(0, 200) + '%';
  const scienceReceipts = await scienceReceiptSchemaReady(db);
  const rows = await db<{ id: string }[]>`
    select o.id from allrice_storage_objects o
    left join lateral (select series_id,file_name,version from allrice_deliverable_versions where object_id=o.id order by version desc limit 1) d on true
    left join allrice_workbench_file_policies p on p.object_id=o.id or (d.series_id is not null and p.series_id=d.series_id)
    left join lateral (select file_name from allrice_file_references where object_id=o.id order by created_at desc limit 1) f on true
    where o.organization_id=${context.organizationId} and o.state='ready' and o.deleted_at is null and (o.category in ('uploads','exports') or (o.category='artifacts' and d.series_id is not null))
      and o.workspace_id=${input.workspaceId} and o.owner_id=${context.actor.id}
      and not ${brandMediaAiObject(db, 'o')}
      and (${input.scope !== 'my'} or o.owner_id=${context.actor.id})
      and (${input.scope !== 'current'} or exists(select 1 from allrice_file_references f where f.object_id=o.id and f.session_id=${input.sessionId ?? null})
        or exists(select 1 from allrice_deliverable_versions v where v.object_id=o.id and v.session_id=${input.sessionId ?? null}))
      and (${input.scope !== 'departments'} or p.scope='departments')
      and (${input.scope !== 'company'} or p.scope='company' or (p.object_id is null and o.visibility='organization'))
      and coalesce(d.file_name,f.file_name,p.file_name,'未命名文件') ilike ${pattern}
      and not exists(select 1 from allrice_knowledge_revisions r where r.file_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_materials m where m.object_id=o.id)
      and not exists(select 1 from allrice_company_run_assets r where r.material_object_id=o.id)
      ${scienceReceipts ? db`and not exists(select 1 from allrice_science_delivery_receipts s where s.organization_id=o.organization_id and s.workspace_id=o.workspace_id and s.draft_object_id=o.id and s.deliverable_version_id is null)` : db``}
      and (d.series_id is null or not exists(select 1 from allrice_deliverable_versions newer
        join allrice_storage_objects ready on ready.id=newer.object_id and ready.state='ready' and ready.deleted_at is null
        where newer.series_id=d.series_id and newer.version>d.version))
    order by o.created_at desc,o.id limit 201`;
  const references = await listReferenceRevisions(
    context,
    input.workspaceId,
    undefined,
    true,
  );
  const candidates = new Map(
    rows.map((row) => [row.id, null as WorkbenchFile['reference']]),
  );
  const referenceBySource = new Map(references.map((r) => [r.sourceId, r]));
  for (const ref of references) {
    if (
      ref.status !== 'active' ||
      !ref.fileName
        .toLocaleLowerCase()
        .includes((input.query ?? '').toLocaleLowerCase())
    )
      continue;
    try {
      const file = await getReferenceFile(
        context,
        input.workspaceId,
        ref.revisionId,
      );
      const [binding] = await db<
        { origin_object_id: string }[]
      >`select origin_object_id from allrice_workbench_reference_bindings where source_id=${ref.sourceId}`;
      const id = binding?.origin_object_id ?? file.object.id;
      const policy = await readWorkbenchFilePolicy(id, db);
      if (binding && policy?.reference_source_id !== ref.sourceId) continue;
      if (binding) {
        const origin = await readWorkbenchFile(context, id);
        if (origin.row.series_id) {
          const [latest] = await db<
            { object_id: string }[]
          >`select v.object_id from allrice_deliverable_versions v
            join allrice_storage_objects o on o.id=v.object_id and o.state='ready' and o.deleted_at is null
            where v.series_id=${origin.row.series_id} order by v.version desc limit 1`;
          if (latest) {
            candidates.set(latest.object_id, ref);
            continue;
          }
        }
      }
      candidates.set(id, ref);
    } catch (error) {
      if (error instanceof DataAccessError) continue;
      throw error;
    }
  }
  const result: WorkbenchFile[] = [];
  for (const [objectId, reference] of candidates) {
    try {
      const file = await readWorkbenchFile(context, objectId),
        p = file.policy;
      const [associated] = input.sessionId
        ? await db<{ present: boolean }[]>`
        select exists(select 1 from allrice_file_references where object_id=${objectId} and session_id=${input.sessionId}
          union all select 1 from allrice_deliverable_versions where object_id=${objectId} and session_id=${input.sessionId}) as present`
        : [];
      const ownership = file.row.source_ownership
        ? ContentOwnershipSchema.parse(file.row.source_ownership)
        : reference?.ownership;
      const scope =
        p?.scope ??
        (ownership?.scope === 'platform'
          ? 'platform'
          : ownership?.scope === 'company'
            ? 'company'
            : ownership?.scope === 'department'
              ? 'departments'
              : file.row.visibility === 'organization'
                ? 'company'
                : file.row.visibility === 'workspace'
                  ? 'workspace'
                  : 'personal');
      const departmentIds =
        p?.department_ids ??
        (ownership?.scope === 'department' ? [ownership.departmentId] : []);
      const departmentRows = departmentIds.length
        ? await db<
            { id: string; name: string }[]
          >`select id,name from allrice_departments where id in ${db(departmentIds)} and organization_id=${context.organizationId} and archived_at is null order by name`
        : [];
      const owned = file.row.owner_id === context.actor.id;
      if (input.scope === 'current' && !associated?.present) continue;
      if (input.scope === 'my' && !owned) continue;
      if (input.scope === 'departments' && scope !== 'departments') continue;
      if (input.scope === 'company' && scope !== 'company') continue;
      const isReference = p ? p.reference_enabled : !!reference;
      result.push(
        WorkbenchFileSchema.parse({
          objectId,
          workspaceId: file.object.workspaceId,
          fileName: file.row.file_name,
          mediaType: file.object.mediaType,
          checksum: file.object.checksum,
          sizeBytes: file.object.sizeBytes,
          createdAt: file.row.created_at.toISOString(),
          ownedByMe: owned,
          canMaintain: file.canMaintain,
          revision: p?.revision ?? 0,
          sharing: {
            scope,
            departmentIds,
            departmentNames: departmentRows.map((d) => d.name),
          },
          category:
            file.row.artifact_id && file.row.business_deliverable
              ? 'artifact'
              : file.row.source_id
                ? 'reference'
                : 'upload',
          sessionIds:
            associated?.present && input.sessionId ? [input.sessionId] : [],
          artifact:
            file.row.artifact_id &&
            file.row.business_deliverable &&
            file.row.artifact_session_id &&
            file.row.artifact_session_owner === context.actor.id
              ? {
                  id: file.row.artifact_id,
                  sessionId: file.row.artifact_session_id,
                  version: file.row.artifact_version,
                }
              : null,
          isReference,
          reference: isReference
            ? p?.reference_source_id
              ? (referenceBySource.get(p.reference_source_id) ?? null)
              : reference
            : null,
        }),
      );
    } catch (error) {
      if (error instanceof DataAccessError) continue;
      throw error;
    }
  }
  result.sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) ||
      b.objectId.localeCompare(a.objectId),
  );
  return {
    files: result.slice(0, 200),
    truncated: rows.length > 200 || result.length > 200,
    options: {
      writable: options.writable,
      maintenanceLevel: options.maintenanceLevel,
      departmentId: options.departmentId,
      departments: options.departments,
    },
  };
}

/** A file-only history deliberately omits private Session/Run/owner metadata. */
export async function listWorkbenchFileVersions(
  context: RequestContext,
  objectId: string,
) {
  const file = await readWorkbenchFile(context, objectId),
    db = getDatabase();
  if (!file.row.series_id) return [];
  const rows = await db<
    {
      id: string;
      object_id: string;
      file_name: string;
      version: number;
      created_at: Date;
    }[]
  >`
    select v.id,v.object_id,v.file_name,v.version,v.created_at from allrice_deliverable_versions v
    join allrice_storage_objects o on o.id=v.object_id and o.state='ready' and o.deleted_at is null
    where v.series_id=${file.row.series_id} and v.organization_id=${context.organizationId}
    order by v.version desc limit 200`;
  const result = [];
  for (const row of rows) {
    try {
      await readWorkbenchFile(context, row.object_id);
      result.push({
        id: row.id,
        objectId: row.object_id,
        fileName: row.file_name,
        version: row.version,
        createdAt: row.created_at.toISOString(),
      });
    } catch (error) {
      if (!(error instanceof DataAccessError)) throw error;
    }
  }
  return result;
}
