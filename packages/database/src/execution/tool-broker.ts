import { randomUUID } from 'node:crypto';
import type { TransactionSql } from 'postgres';

import {
  ArtifactSourceFileSchema,
  DeliverableVersionSchema,
  DeliveryFormatSchema,
  ObjectKeySchema,
  UuidSchema,
  authorizeExecution,
  makeObjectKey,
  type DeliveryFormat,
  type OfficeDeliveryReceipt,
  type ArtifactSourceFile,
  type ExecutionContext,
  type RequestContext,
  type StorageObject,
  type Visibility,
} from '@allrice/contracts';

import { DataAccessError } from '../data.ts';
import {
  accountBrandMediaRoot,
  brandMediaAiObject,
} from '../brand-media/account-root.ts';
import { parseOfficeDeliveryReceiptForObject } from '../office-delivery-receipt.ts';
import { getDatabase } from '../core/client.ts';
import {
  readDerivedOrigins,
  scienceReceiptSchemaReady,
} from '../workbench-file-access.ts';
import { dEntryDerivedExportObject } from '../d-entry-file-protection.ts';
import { lockWorkspaceStorageQuota } from '../core/storage-quota.ts';
import {
  assertDEntryOperationLease,
  type DEntryOperationLease,
} from '../d-entry-operation-lease.ts';
import { withDEntryToolOperationPolicy } from '../d-entry-tool-operation.ts';
import type { DEntryDataAction } from '../d-entry-data-action.ts';
import {
  getCompanyMaterialForExecution,
  recordCompanyDerivation,
} from '../company-run-assets.ts';
import { CompanyAssetError } from '../company-assets.ts';
import { resolveWorkspaceId } from '../workspace/service.ts';
import { allocateWorkbenchFileName } from '../workbench-file-name.ts';

interface ResourceRow {
  id: string;
  organization_id: string;
  workspace_id: string;
  owner_id: string;
  visibility: Visibility;
}

function authorizeRead(
  context: ExecutionContext,
  type: 'storage_object' | 'chat_session',
  row: ResourceRow,
) {
  const decision = authorizeExecution(
    {
      type,
      id: row.id,
      organizationId: row.organization_id,
      workspaceId: row.workspace_id,
      ownerId: row.owner_id,
      visibility: row.visibility,
      archivedAt: null,
    },
    'resource:read',
    context,
  );
  if (!decision.allowed) throw new DataAccessError('authorization_denied');
}

export async function recordToolBrokerAudit(input: {
  context: ExecutionContext;
  toolName: string;
  resourceId?: string;
  decision?: 'allowed' | 'denied';
  reason?: string;
  metadata?: Record<string, unknown>;
}) {
  const sql = getDatabase();
  await sql`
    insert into allrice_audit_events (
      organization_id, workspace_id, actor_id, action, resource_type,
      resource_id, decision, reason, request_id, metadata
    ) values (
      ${input.context.organizationId}, ${input.context.workspaceId},
      ${input.context.policySnapshot.subjectId}, 'tool.execute', 'tool_broker',
      ${input.resourceId ?? null}, ${input.decision ?? 'allowed'},
      ${input.reason ?? 'frozen_policy_authorized'}, null,
      ${sql.json({
        executionId: input.context.executionId,
        runId: input.context.runId,
        toolName: input.toolName,
        ...input.metadata,
      })}
    )
  `;
}

export async function listToolBrokerFiles(
  context: ExecutionContext,
  limit: number,
) {
  if (!context.workspaceId) throw new DataAccessError('authorization_denied');
  const sql = getDatabase();
  const scienceReceipts = await scienceReceiptSchemaReady(sql);
  const rows = await sql<
    (ResourceRow & {
      file_name: string;
      checksum: string;
      media_type: string;
      size_bytes: number | string;
      category: 'uploads' | 'exports';
      deliverable_version: number | null;
      created_at: Date;
    })[]
  >`
    select o.id, o.organization_id, o.workspace_id, o.owner_id, o.visibility,
      coalesce(deliverable.file_name, max(f.file_name), '未命名文件') as file_name,
      o.media_type, o.checksum, o.size_bytes, o.category,
      deliverable.version as deliverable_version, o.created_at
    from allrice_storage_objects o
    left join allrice_file_references f on f.object_id = o.id
    left join lateral (
      select version.file_name, version.version
      from allrice_deliverable_versions version
      where version.object_id = o.id
      order by version.version desc
      limit 1
    ) deliverable on true
    where o.organization_id = ${context.organizationId}
      and o.workspace_id = ${context.workspaceId}
      and o.category in ('uploads', 'exports') and o.state = 'ready'
      and not ${brandMediaAiObject(sql, 'o')}
      and not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_knowledge_revisions retained where retained.file_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_materials m where m.object_id=o.id)
      and not exists(select 1 from allrice_company_run_assets r where r.material_object_id=o.id)
      ${scienceReceipts ? sql`and not exists(select 1 from allrice_science_delivery_receipts s where s.organization_id=o.organization_id and s.workspace_id=o.workspace_id and s.draft_object_id=o.id and s.deliverable_version_id is null)` : sql``}
      and (o.owner_id = ${context.policySnapshot.subjectId}
        or o.visibility <> 'private')
    group by o.id, deliverable.file_name, deliverable.version
    order by o.created_at desc
    limit ${Math.min(Math.max(limit, 1), 50)}
  `;
  const selected = await sql<
    { material_object_id: string; created_at: Date }[]
  >`
    select a.material_object_id,m.created_at from allrice_company_run_assets a
    join allrice_company_asset_materials m on m.object_id=a.material_object_id
    where a.run_id=${context.runId} and a.organization_id=${context.organizationId} and a.workspace_id=${context.workspaceId}
      and a.owner_id=${context.policySnapshot.subjectId} and a.kind='template' order by a.asset_id`;
  const companyFiles = [];
  for (const row of selected) {
    try {
      const file = await getCompanyMaterialForExecution(
        context,
        row.material_object_id,
        sql,
      );
      if (file)
        companyFiles.push({
          id: file.object.id,
          fileName: file.fileName,
          mediaType: file.object.mediaType,
          checksum: file.object.checksum,
          sizeBytes: file.object.sizeBytes,
          visibility: file.visibility,
          category: 'uploads' as const,
          deliverableVersion: null,
          createdAt: row.created_at.toISOString(),
        });
    } catch (error) {
      if (!(
        error instanceof CompanyAssetError && error.code === 'asset_unavailable'
      ))
        throw error;
    }
  }
  return [
    ...companyFiles,
    ...rows.map((row) => {
      authorizeRead(context, 'storage_object', row);
      return {
        id: row.id,
        fileName: row.file_name,
        mediaType: row.media_type,
        checksum: row.checksum,
        sizeBytes: Number(row.size_bytes),
        visibility: row.visibility,
        category: row.category,
        deliverableVersion: row.deliverable_version,
        createdAt: row.created_at.toISOString(),
      };
    }),
  ].slice(0, Math.min(Math.max(limit, 1), 50));
}

export async function getToolBrokerFile(
  context: ExecutionContext,
  objectIdInput: string,
  database: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
) {
  if (!context.workspaceId) throw new DataAccessError('authorization_denied');
  const sql = database;
  const company = await getCompanyMaterialForExecution(
    context,
    objectIdInput,
    sql,
  );
  if (company) return company;
  const scienceReceipts = await scienceReceiptSchemaReady(sql);
  const rows = await sql<
    (ResourceRow & {
      file_name: string;
      object_key: string;
      checksum: string;
      media_type: string;
      size_bytes: number | string;
      retention_until: Date | null;
      deleted_at: Date | null;
      immutable: boolean;
      artifact_version_id: string | null;
      artifact_version: number | null;
    })[]
  >`
    select o.id, o.organization_id, o.workspace_id, o.owner_id, o.visibility,
      coalesce(deliverable.file_name, max(f.file_name), '未命名文件') as file_name,
      o.object_key, o.checksum, o.media_type, o.size_bytes,
      o.retention_until, o.deleted_at, o.immutable,
      deliverable.id as artifact_version_id, deliverable.version as artifact_version
    from allrice_storage_objects o
    left join allrice_file_references f on f.object_id = o.id
    left join lateral (
      select v.id, v.version, v.file_name from allrice_deliverable_versions v
      where v.object_id=o.id and v.organization_id=o.organization_id
        and v.workspace_id=o.workspace_id
      order by v.version desc limit 1
    ) deliverable on true
    where o.id = ${UuidSchema.parse(objectIdInput)}
      and o.organization_id = ${context.organizationId}
      and o.workspace_id = ${context.workspaceId} and o.state = 'ready'
      and not ${brandMediaAiObject(sql, 'o')}
      and not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_knowledge_revisions retained where retained.file_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_materials m where m.object_id=o.id)
      and not exists(select 1 from allrice_company_run_assets r where r.material_object_id=o.id)
      ${scienceReceipts ? sql`and not exists(select 1 from allrice_science_delivery_receipts s where s.organization_id=o.organization_id and s.workspace_id=o.workspace_id and s.draft_object_id=o.id and s.deliverable_version_id is null)` : sql``}
    group by o.id, deliverable.id, deliverable.version, deliverable.file_name
  `;
  const row = rows[0];
  if (!row) throw new DataAccessError('not_found');
  authorizeRead(context, 'storage_object', row);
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
    fileName: row.file_name,
    visibility: row.visibility,
    artifactVersionId: row.artifact_version_id ?? null,
    artifactVersion: row.artifact_version ?? null,
  };
}

/** Recheck the exact source inside the publication transaction. The share lock
 * keeps deletion/checksum/visibility changes from racing registration. */
export async function assertToolBrokerSourceFile(
  tx: TransactionSql,
  context: ExecutionContext,
  sourceInput: ArtifactSourceFile,
  sessionId?: string,
  requestedParentObjectId?: string,
  outputFormat?: DeliveryFormat,
) {
  const source = ArtifactSourceFileSchema.parse(sourceInput);
  const scienceReceipts = await scienceReceiptSchemaReady(tx);
  const [row] = await tx<
    (ResourceRow & { checksum: string; media_type: string })[]
  >`
    select id, organization_id, workspace_id, owner_id, visibility, checksum, media_type
    from allrice_storage_objects o
    where id=${source.objectId} and organization_id=${context.organizationId}
      and workspace_id=${context.workspaceId ?? null} and state='ready'
      and not ${brandMediaAiObject(tx, 'o')}
      and not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_knowledge_revisions retained where retained.file_object_id=o.id)
      ${scienceReceipts ? tx`and not exists(select 1 from allrice_science_delivery_receipts s where s.organization_id=o.organization_id and s.workspace_id=o.workspace_id and s.draft_object_id=o.id and s.deliverable_version_id is null)` : tx``}
    for share of o
  `;
  if (!row) throw new DataAccessError('not_found');
  authorizeRead(context, 'storage_object', row);
  if (row.checksum !== source.checksum) throw new Error('source_file_changed');
  const company = await getCompanyMaterialForExecution(
    context,
    source.objectId,
    tx,
  );
  if (company)
    return {
      source,
      parentObjectId: undefined,
      derivation: true,
      companyTemplate: true,
    };
  const [version] = await tx<{ object_id: string; format: DeliveryFormat }[]>`
    select object_id,format from allrice_deliverable_versions
    where object_id=${source.objectId} and organization_id=${context.organizationId}
      and workspace_id=${context.workspaceId ?? null}
      and owner_id=${context.policySnapshot.subjectId} and session_id=${sessionId ?? null}
  `;
  // Conversion sources retain provenance, while a different file format starts
  // its own series. The explicit same-format parent is checked by registration.
  const derivation =
    !!outputFormat &&
    (version
      ? version.format !== outputFormat
      : outputFormat === 'pdf' && row.media_type !== 'application/pdf');
  // A user may download a version and upload the identical file for editing.
  // Retain the upload as the real source while continuing the explicitly chosen
  // current-session version. Never attach an unrelated or changed upload by name.
  const [reuploadedParent] =
    !version && !derivation && requestedParentObjectId && sessionId
      ? await tx<{ object_id: string }[]>`
          select v.object_id from allrice_deliverable_versions v
          join allrice_storage_objects o on o.id=v.object_id
          where v.object_id=${UuidSchema.parse(requestedParentObjectId)}
            and v.organization_id=${context.organizationId}
            and v.workspace_id=${context.workspaceId ?? null}
            and v.owner_id=${context.policySnapshot.subjectId}
            and v.session_id=${sessionId} and o.state='ready'
            and o.checksum=${source.checksum} and o.media_type=${row.media_type}
            and (${outputFormat ?? null}::text is null or v.format=${outputFormat ?? null}) for share of o`
      : [];
  return {
    source,
    companyTemplate: false,
    parentObjectId: derivation
      ? undefined
      : (version?.object_id ?? reuploadedParent?.object_id),
    derivation,
  };
}

export function createToolBrokerExportObject(input: {
  context: Pick<ExecutionContext, 'organizationId' | 'workspaceId'> & {
    policySnapshot: Pick<ExecutionContext['policySnapshot'], 'subjectId'>;
  };
  mediaType: string;
  sizeBytes: number;
  checksum: StorageObject['checksum'];
}) {
  if (!input.context.workspaceId) {
    throw new DataAccessError('authorization_denied');
  }
  const objectId = randomUUID();
  const ownerId = input.context.policySnapshot.subjectId;
  return {
    id: objectId,
    organizationId: input.context.organizationId,
    workspaceId: input.context.workspaceId,
    ownerId,
    key: makeObjectKey({
      organizationId: input.context.organizationId,
      workspaceId: input.context.workspaceId,
      ownerId,
      category: 'exports',
      objectId,
    }),
    checksum: input.checksum,
    mediaType: input.mediaType,
    sizeBytes: input.sizeBytes,
    retentionUntil: null,
    deletedAt: null,
    immutable: false,
  } satisfies StorageObject;
}

/** A revision relationship is narrower than read access to a file. Callers may
 * check before execution, but publication must repeat it under its transaction. */
export async function assertToolBrokerExportParent(
  input: {
    context: Pick<ExecutionContext, 'organizationId' | 'workspaceId'> & {
      policySnapshot: Pick<ExecutionContext['policySnapshot'], 'subjectId'>;
    };
    sessionId?: string;
    platformTestRunId?: string;
    parentObjectId: string;
    format: DeliveryFormat;
  },
  database: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
  lock = false,
) {
  if (!input.context.workspaceId)
    throw new DataAccessError('authorization_denied');
  const [parent] = await database<
    { id: string; object_id: string; series_id: string }[]
  >`
    select version.id, version.object_id, version.series_id
    from allrice_deliverable_versions version
    join allrice_storage_objects object on object.id = version.object_id
    where version.object_id = ${UuidSchema.parse(input.parentObjectId)}
      and version.organization_id = ${input.context.organizationId}
      and version.workspace_id = ${input.context.workspaceId}
      and version.owner_id = ${input.context.policySnapshot.subjectId}
      and version.session_id is not distinct from ${input.sessionId ?? null}::uuid
      and version.platform_test_run_id is not distinct from ${input.platformTestRunId ?? null}::uuid
      and version.format = ${input.format}
      and object.state = 'ready'
    ${lock ? database`for update of version` : database``}
  `;
  if (!parent) throw new DataAccessError('not_found');
  return parent;
}

/** Native Run publications require the A5 operation publisher. A generic
 * file registration cannot establish a native turn's execution authority. */
export async function assertLegacyToolBrokerExportAvailable(
  context: ExecutionContext,
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
) {
  const [native] = await sql`
    select id from allrice_runs
    where id=${context.runId} and execution_spec->>'generation'='4.0'
    for share`;
  if (native) throw new DataAccessError('authorization_denied');
}

type RegisterToolBrokerExportInput = {
  context: ExecutionContext;
  sessionId?: string;
  platformTestRunId?: string;
  parentObjectId?: string;
  sourceFile?: ArtifactSourceFile;
  officeReceipt?: OfficeDeliveryReceipt;
  fileName: string;
  format: DeliveryFormat;
  changeSummary?: string;
  object: StorageObject;
  /** Internal publisher mode; model tool arguments never select it. */
  storageMode?: 'existing_ready';
  /** Existing personal-delivery classification, selected only by trusted publishers. */
  namePolicy?: 'personal-deliverable';
};

export async function registerToolBrokerExport(
  input: RegisterToolBrokerExportInput,
  database: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
) {
  return registerScopedToolExport(input, database, { context: input.context });
}

/** Internal operation publisher. The caller holds the same consumed approval
 * and exact backend output in this transaction before registering the file. */
export function registerDEntryToolExport(
  input: Omit<
    RegisterToolBrokerExportInput,
    'context' | 'sessionId' | 'platformTestRunId' | 'sourceFile'
  >,
  lease: DEntryOperationLease,
  tx: TransactionSql,
) {
  const { task, requestedBy } = lease.binding;
  if (!task.chatSessionId || requestedBy.type !== 'user')
    throw new DataAccessError('authorization_denied');
  return registerScopedToolExport(
    { ...input, sessionId: task.chatSessionId },
    tx,
    {
      lease,
      context: {
        organizationId: task.scope.organizationId,
        workspaceId: task.scope.workspaceId,
        policySnapshot: { subjectId: requestedBy.id },
        runId: task.runId,
      },
    },
  );
}

/** Only the already authorized, SQL-only native publication transaction calls
 * this writer. Its withDEntryDataAction fence remains held through commit. */
export function registerDEntryDataExport(
  input: Omit<
    RegisterToolBrokerExportInput,
    'context' | 'sessionId' | 'platformTestRunId' | 'sourceFile'
  >,
  authority: DEntryDataAction,
  tx: TransactionSql,
) {
  const { organizationId, workspaceId, personId, threadId } =
    authority.claim.session;
  return registerScopedToolExport({ ...input, sessionId: threadId }, tx, {
    dataOnly: true,
    context: {
      organizationId,
      workspaceId,
      policySnapshot: { subjectId: personId },
      runId: authority.runId,
    },
  });
}

type ExportScope = {
  organizationId: string;
  workspaceId: string | null;
  policySnapshot: { subjectId: string };
  runId: string;
};

async function registerScopedToolExport(
  input: Omit<RegisterToolBrokerExportInput, 'context'>,
  database: ReturnType<typeof getDatabase> | TransactionSql,
  source:
    | { context: ExecutionContext }
    | {
        lease: DEntryOperationLease;
        context: ExportScope;
      }
    | { dataOnly: true; context: ExportScope },
) {
  const { context } = source;
  const lease = 'lease' in source ? source.lease : null;
  const legacy =
    'lease' in source || 'dataOnly' in source ? null : source.context;
  const {
    organizationId,
    workspaceId,
    policySnapshot: { subjectId: ownerId },
  } = context;
  if (!workspaceId) throw new DataAccessError('authorization_denied');
  if (
    input.object.organizationId !== organizationId ||
    input.object.workspaceId !== workspaceId ||
    input.object.ownerId !== ownerId
  ) {
    throw new DataAccessError('authorization_denied');
  }
  const officeReceipt = input.officeReceipt
    ? parseOfficeDeliveryReceiptForObject(input.officeReceipt, {
        format: input.format,
        checksum: input.object.checksum,
        mediaType: input.object.mediaType,
      })
    : undefined;
  const register = async (transaction: TransactionSql) => {
    // Transaction-owning publishers must already hold this before admission.
    await lockWorkspaceStorageQuota(transaction, organizationId, workspaceId);
    if (input.sessionId) {
      const sessions = await transaction<{ id: string }[]>`
        select id from allrice_chat_sessions
        where id = ${UuidSchema.parse(input.sessionId)}
          and organization_id = ${organizationId}
          and workspace_id = ${workspaceId}
          and owner_id = ${ownerId}
          and archived_at is null
        for update
      `;
      if (!sessions[0]) throw new DataAccessError('authorization_denied');
    } else if (input.platformTestRunId) {
      const tests = await transaction<{ id: string }[]>`
        select test.id
        from allrice_platform_employee_test_runs test
        join allrice_platform_employee_revisions revision
          on revision.id = test.revision_id
        where test.id = ${UuidSchema.parse(input.platformTestRunId)}
          and test.status = 'running'
          and revision.status = 'testing'
          and test.input ->> 'workspaceId' = ${workspaceId}
        for update of test
      `;
      if (!tests[0]) throw new DataAccessError('authorization_denied');
    } else {
      throw new DataAccessError('authorization_denied');
    }
    if (lease) {
      await assertDEntryOperationLease(transaction, lease);
      await withDEntryToolOperationPolicy(
        transaction,
        lease.binding,
        randomUUID(),
        async ({ claim }) => {
          const action = lease.binding.action;
          if (
            (action === 'cloud.process.execute' &&
              [
                'cloud.process.execute',
                'python.execute',
                'workspace.project',
              ].includes(claim.tool)) ||
            (action === 'workspace.reconciliation.export' &&
              claim.tool === action &&
              input.format === 'xlsx')
          )
            return;
          throw new DataAccessError('authorization_denied');
        },
      );
    } else if (legacy) {
      await assertLegacyToolBrokerExportAvailable(legacy, transaction);
    }
    const source =
      input.sourceFile && legacy
        ? await assertToolBrokerSourceFile(
            transaction,
            legacy,
            input.sourceFile,
            input.sessionId,
            input.parentObjectId,
            input.format,
          )
        : undefined;
    if (
      source &&
      !source.derivation &&
      input.parentObjectId &&
      input.parentObjectId !== source.parentObjectId
    )
      throw new Error('source_file_changed');
    const requestedParent = source?.companyTemplate
      ? undefined
      : (source?.parentObjectId ?? input.parentObjectId);
    const quotas = await transaction<
      { limit_bytes: number | string | null; used_bytes: number | string }[]
    >`
      select q.limit_bytes as limit_bytes,
        coalesce(sum(o.size_bytes) filter (where o.state <> 'deleted'), 0) as used_bytes
      from allrice_workspaces w
      left join allrice_storage_quotas q
        on q.organization_id = w.organization_id and q.workspace_id = w.id
      left join allrice_storage_objects o
        on o.organization_id = w.organization_id and o.workspace_id = w.id
      where w.organization_id = ${organizationId}
        and w.id = ${workspaceId}
      group by q.limit_bytes
    `;
    const quota = quotas[0];
    if (
      !quota ||
      (quota.limit_bytes !== null &&
        Number(quota.used_bytes) +
          (input.storageMode === 'existing_ready'
            ? 0
            : input.object.sizeBytes) >
          Number(quota.limit_bytes))
    ) {
      throw new DataAccessError('quota_exceeded');
    }
    if (input.storageMode === 'existing_ready') {
      const [existing] = await transaction<{ id: string }[]>`
        select id from allrice_storage_objects where id=${input.object.id}
          and organization_id=${organizationId} and workspace_id=${workspaceId} and owner_id=${ownerId}
          and object_key=${input.object.key} and media_type=${input.object.mediaType} and size_bytes=${input.object.sizeBytes}
          and checksum=${input.object.checksum} and immutable=${input.object.immutable} and immutable
          and visibility='private' and state='ready' and deleted_at is null
          and (retention_until is null or retention_until>clock_timestamp()) and category in ('artifacts','exports') for update`;
      if (!existing) throw new DataAccessError('authorization_denied');
      // Ready object category/key are immutable. Formal lineage retains the
      // original bytes and identity; only their expiry is promoted.
      await transaction`update allrice_storage_objects set retention_until=null,updated_at=clock_timestamp() where id=${existing.id}`;
    } else
      await transaction`
      insert into allrice_storage_objects (
        id, organization_id, workspace_id, owner_id, object_key, category,
        media_type, size_bytes, checksum, visibility, state, immutable
      ) values (
        ${input.object.id}, ${input.object.organizationId},
        ${input.object.workspaceId}, ${input.object.ownerId}, ${input.object.key},
        'exports', ${input.object.mediaType}, ${input.object.sizeBytes},
        ${input.object.checksum}, 'private', 'ready', ${input.object.immutable}
      )
    `;
    let seriesId: string = randomUUID();
    let versionNumber = 1;
    let parentVersionId: string | null = null;
    let parentObjectId: string | null = null;
    if (requestedParent) {
      const parent = await assertToolBrokerExportParent(
        {
          context,
          sessionId: input.sessionId,
          platformTestRunId: input.platformTestRunId,
          parentObjectId: requestedParent,
          format: input.format,
        },
        transaction,
        true,
      );
      seriesId = parent.series_id;
      parentVersionId = parent.id;
      parentObjectId = parent.object_id;
      await transaction`
        select pg_advisory_xact_lock(hashtextextended(${seriesId}, 0))
      `;
      const latest = await transaction<{ version: number }[]>`
        select max(version)::integer as version
        from allrice_deliverable_versions
        where series_id = ${seriesId}
      `;
      versionNumber = (latest[0]?.version ?? 0) + 1;
    }
    const fileName =
      input.namePolicy === 'personal-deliverable' && input.sessionId
        ? await allocateWorkbenchFileName(
            transaction,
            {
              organizationId: organizationId,
              workspaceId,
              ownerId,
            },
            input.object.id,
            input.fileName,
          )
        : input.fileName;
    const versions = await transaction<
      {
        id: string;
        series_id: string;
        version: number;
        created_at: Date;
      }[]
    >`
      insert into allrice_deliverable_versions (
        organization_id, workspace_id, owner_id, object_id, series_id,
        version, parent_version_id, session_id, platform_test_run_id,
        file_name, format, change_summary
      ) values (
        ${organizationId}, ${workspaceId}, ${ownerId},
        ${input.object.id}, ${seriesId}, ${versionNumber}, ${parentVersionId},
        ${input.sessionId ?? null}, ${input.platformTestRunId ?? null},
        ${fileName}, ${DeliveryFormatSchema.parse(input.format)},
        ${input.changeSummary?.trim() || null}
      )
      returning id, series_id, version, created_at
    `;
    if (input.sessionId) {
      await transaction`
        insert into allrice_file_references (
          organization_id, workspace_id, object_id, session_id, owner_id, file_name
        ) values (
          ${organizationId}, ${workspaceId}, ${input.object.id},
          ${input.sessionId}, ${ownerId}, ${fileName}
        )
        on conflict (object_id, session_id) do nothing
      `;
    }
    if (source)
      await transaction`
      insert into allrice_audit_events (organization_id, workspace_id, actor_id, action,
        resource_type, resource_id, decision, reason, metadata)
      values (${organizationId}, ${workspaceId}, ${ownerId}, 'artifact.source',
        'deliverable_version', ${versions[0]!.id}, 'recorded', ${source.derivation ? 'source_file_derivation' : 'source_file_copy'},
        ${transaction.json({ sourceFile: source.source, objectId: input.object.id, runId: context.runId })})
    `;
    if (source && legacy)
      await recordCompanyDerivation(
        transaction,
        legacy,
        source.source.objectId,
        versions[0]!.id,
      );
    if (officeReceipt) {
      await transaction`insert into allrice_audit_events(organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,metadata)
        values(${organizationId},${workspaceId},${ownerId},'artifact.office-quality','deliverable_version',${versions[0]!.id},'recorded','actual_exporter_receipt',${transaction.json({ objectId: input.object.id, checksum: input.object.checksum, runId: context.runId, receipt: officeReceipt })})`;
    }
    return {
      fileName,
      id: versions[0]!.id,
      seriesId: versions[0]!.series_id,
      version: versions[0]!.version,
      parentVersionId,
      parentObjectId,
      createdAt: versions[0]!.created_at.toISOString(),
    };
  };
  const version =
    'begin' in database
      ? await database.begin(register)
      : await register(database);
  return {
    objectId: input.object.id,
    ...version,
  };
}

interface DeliverableVersionRow {
  id: string;
  organization_id: string;
  workspace_id: string;
  owner_id: string;
  object_id: string;
  series_id: string;
  version: number;
  parent_version_id: string | null;
  parent_object_id: string | null;
  session_id: string | null;
  platform_test_run_id: string | null;
  file_name: string;
  format: string;
  change_summary: string | null;
  created_at: Date;
}

function mapDeliverableVersion(row: DeliverableVersionRow) {
  return DeliverableVersionSchema.parse({
    id: row.id,
    organizationId: row.organization_id,
    workspaceId: row.workspace_id,
    ownerId: row.owner_id,
    objectId: row.object_id,
    seriesId: row.series_id,
    version: row.version,
    parentVersionId: row.parent_version_id,
    parentObjectId: row.parent_object_id,
    sessionId: row.session_id,
    platformTestRunId: row.platform_test_run_id,
    fileName: row.file_name,
    format: row.format,
    changeSummary: row.change_summary,
    createdAt: row.created_at.toISOString(),
  });
}

export async function listDeliverableVersions(input: {
  context: RequestContext;
  workspaceId: string;
  objectId: string;
}) {
  if (input.context.actor.type !== 'user') {
    throw new DataAccessError('authentication_required');
  }
  const workspaceId = await resolveWorkspaceId(
    input.context,
    input.workspaceId,
  );
  const objectId = UuidSchema.parse(input.objectId);
  const sql = getDatabase();
  const anchors = await sql<
    {
      series_id: string;
      owner_id: string;
      visibility: Visibility;
      derived: boolean;
    }[]
  >`
    select version.series_id, version.owner_id, object.visibility,
      ${dEntryDerivedExportObject(sql, sql`object.id`)} as derived
    from allrice_deliverable_versions version
    join allrice_storage_objects object on object.id = version.object_id
    where version.object_id = ${objectId}
      and version.organization_id = ${input.context.organizationId}
      and version.workspace_id = ${workspaceId}
      and object.state = 'ready' and object.deleted_at is null
      and (object.retention_until is null or object.retention_until>clock_timestamp())
      and not ${brandMediaAiObject(sql, 'object')}
  `;
  const anchor = anchors[0];
  if (!anchor) throw new DataAccessError('not_found');
  if (
    anchor.owner_id !== input.context.actor.id &&
    anchor.visibility === 'private'
  ) {
    throw new DataAccessError('authorization_denied');
  }
  const rows = await sql<(DeliverableVersionRow & { derived: boolean })[]>`
    select version.*,
      parent.object_id as parent_object_id,
      ${dEntryDerivedExportObject(sql, sql`object.id`)} as derived
    from allrice_deliverable_versions version
    join allrice_storage_objects object on object.id = version.object_id
    left join allrice_deliverable_versions parent
      on parent.id = version.parent_version_id
    where version.organization_id = ${input.context.organizationId}
      and version.workspace_id = ${workspaceId}
      and version.series_id = ${anchor.series_id}
      and object.state = 'ready' and object.deleted_at is null
      and (object.retention_until is null or object.retention_until>clock_timestamp())
      and not ${brandMediaAiObject(sql, 'object')}
      and (
        version.owner_id = ${input.context.actor.id}
        or object.visibility <> 'private'
      )
    order by version.version desc
  `;
  const lineage = await readDerivedOrigins(
    sql,
    {
      organizationId: input.context.organizationId,
      personId: input.context.actor.id,
      workspaceId,
    },
    [
      ...(anchor.derived ? [objectId] : []),
      ...rows.flatMap(({ object_id, derived }) => (derived ? [object_id] : [])),
    ],
    false,
  );
  const now = Date.now();
  const current = (id: string) =>
    (lineage.allowed.get(id)?.deadline ?? -Infinity) > now;
  if (anchor.derived && !current(objectId))
    throw new DataAccessError('not_found');
  return rows
    .filter(({ derived, object_id }) => !derived || current(object_id))
    .map(mapDeliverableVersion);
}

export async function searchToolBrokerSessions(
  context: ExecutionContext,
  query: string,
  limit: number,
) {
  if (!context.workspaceId) throw new DataAccessError('authorization_denied');
  const sql = getDatabase();
  const pattern = `%${query.trim().slice(0, 500)}%`;
  const rows = await sql<(ResourceRow & { title: string; updated_at: Date })[]>`
    select id, organization_id, workspace_id, owner_id, visibility,
      title, updated_at
    from allrice_chat_sessions s
    where organization_id = ${context.organizationId}
      and workspace_id = ${context.workspaceId} and archived_at is null
      and not ${accountBrandMediaRoot(sql)}
      and (owner_id = ${context.policySnapshot.subjectId}
        or visibility <> 'private')
      and title ilike ${pattern}
    order by updated_at desc
    limit ${Math.min(Math.max(limit, 1), 20)}
  `;
  return rows.map((row) => {
    authorizeRead(context, 'chat_session', row);
    return {
      id: row.id,
      title: row.title,
      updatedAt: row.updated_at.toISOString(),
    };
  });
}
