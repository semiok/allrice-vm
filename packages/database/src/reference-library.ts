import {
  inspectReferenceImage,
  inspectReferenceArchive,
  referenceReadCapabilities,
} from './reference-image.ts';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type postgres from 'postgres';
import type { OrganizationSharedReader } from './organization-shared-reader.ts';
import {
  ContentOwnershipSchema,
  REFERENCE_UPLOAD_MAX_BYTES,
  ReferenceActionSchema,
  ReferenceRevisionSchema,
  ReferenceSelectionSchema,
  supportsEmployeeMaterialVisual,
  ReferenceUploadInputSchema,
  UuidSchema,
  MembershipSchema,
  DeliverableVersionSchema,
  ReferencePublishInputSchema,
  ReferencePublicationActionSchema,
  PanelWriteReceiptQuerySchema,
  PanelWriteReceiptSchema,
  type AuthorizedDeliverableResource,
  type ContentOwnership,
  type ContentPrincipal,
  type ReferenceRevision,
  type ReferenceUploadInput,
  type StoragePort,
  type RequestContext,
  type StorageObject,
  type ReferenceAudience,
} from '@allrice/contracts';
import {
  assertWorkbenchSession,
  readArtifact,
  readArtifactBytes,
} from './artifact-review.ts';
import { businessDeliverablePredicate } from './organization-dashboard.ts';
import { brandMediaAiObject } from './brand-media/account-root.ts';
import { isCommittedBrandMediaExportDeliverable } from './brand-media/export-record.ts';
import {
  accountRunRootScope,
  isDEntryNativeDeliveryAttempt,
} from './d-entry-native-execution.ts';
import { personalWorkbenchOrigins } from './workbench-file-personal.ts';
import { availableWorkbenchFileName } from './workbench-file-name.ts';
import { createAuthorizedFileResource } from './authorized-file-resource.ts';
import { getDatabase } from './core/client.ts';
import { isIndexableReferenceSource } from './reference-fulltext.ts';
import { isPlatformAdmin } from './providers/model-pool.ts';
import { lockWorkspaceStorageQuota } from './core/storage-quota.ts';
import { createStorageMetadata, DataAccessError } from './data.ts';
import {
  getContentAccess,
  readContentPrincipal,
  readContentOwnershipAccess,
  type ContentIdentity,
} from './content-maintenance.ts';
import {
  legacyReferenceAuthority,
  assertLegacyReferenceRevision,
  selectLegacyReferenceRevision,
} from './reference-company-templates.ts';
import {
  workbenchReferenceAccess,
  workbenchFileSchemaReady,
  workbenchOriginFileAccess,
  workbenchFileAccess,
  readDeliverableReferenceAccess,
  readWorkbenchFilePolicies,
  type WorkbenchFilePolicy,
} from './workbench-file-access.ts';

type Sql = ReturnType<typeof getDatabase> | postgres.TransactionSql;
type ReferenceWriteQualification = {
  signal?: AbortSignal;
  requireCurrentAccess(transaction: postgres.TransactionSql): Promise<void>;
};
export class ReferenceLibraryError extends Error {
  constructor(
    public readonly code:
      | 'version_conflict'
      | 'request_conflict'
      | 'invalid_content'
      | 'processing_busy'
      | 'source_unavailable',
  ) {
    super(code);
  }
}
interface SourceRow {
  id: string;
  organization_id: string;
  workspace_id: string;
  ownership: ContentOwnership;
  status: 'active' | 'archived';
  legacy_company_asset_id: string | null;
  publication_kind: 'file' | 'upload' | null;
  publication_origin_object_id: string | null;
  created_by: string;
}
interface FileRow {
  id: string;
  organization_id: string;
  workspace_id: string;
  owner_id: string;
  object_key: string;
  checksum: StorageObject['checksum'];
  media_type: string;
  size_bytes: number | string;
  state: string;
  retention_until: Date | null;
  deleted_at: Date | null;
  immutable: boolean;
}
export function referenceStorageObject(row: FileRow): StorageObject {
  return {
    id: row.id,
    organizationId: row.organization_id,
    workspaceId: row.workspace_id,
    ownerId: row.owner_id,
    key: row.object_key as StorageObject['key'],
    checksum: row.checksum,
    mediaType: row.media_type,
    sizeBytes: Number(row.size_bytes),
    retentionUntil: row.retention_until?.toISOString() ?? null,
    deletedAt: row.deleted_at?.toISOString() ?? null,
    immutable: row.immutable,
  };
}
function scoped<T extends ContentIdentity>(context: T, workspaceId: string) {
  if (context.actor.type !== 'user')
    throw new DataAccessError('authentication_required');
  if (context.workspaceId && context.workspaceId !== workspaceId)
    throw new DataAccessError('authorization_denied');
  return { ...context, workspaceId: UuidSchema.parse(workspaceId) };
}

/** Platform content stays in the administrator's actual control-plane namespace.
 * This is not an admin override for any tenant's private or shared content. */
async function platformReferenceMaintainer(context: ContentIdentity, sql: Sql) {
  if (
    !context.sessionId ||
    !context.workspaceId ||
    !(await isPlatformAdmin(context, sql))
  )
    return false;
  const [row] = await sql`select w.id from allrice_workspaces w
    join allrice_organizations o on o.id=w.organization_id and o.slug='allrice-platform' and o.archived_at is null
    where w.id=${context.workspaceId} and w.organization_id=${context.organizationId}
      and w.slug='control-plane' and w.archived_at is null`;
  return !!row;
}
async function referenceAccess(
  context: ContentIdentity,
  ownership: ContentOwnership,
  sql: Sql,
  maintain = false,
  lockRead = false,
) {
  const access = await getContentAccess(
    context,
    ownership,
    sql,
    maintain || lockRead,
  );
  if (
    ownership.scope === 'platform' &&
    access.canRead &&
    (await readContentPrincipal(context, sql))?.writable &&
    (await platformReferenceMaintainer(context, sql))
  )
    return {
      ...access,
      canMaintain: true,
      maintenanceReason: 'allowed' as const,
    };
  return access;
}

/** A single current-authority boundary for the new ownership model. Legacy
 * sources keep their existing workspace and immutable ACL checks. */
export async function referenceSourceAccess(
  context: ContentIdentity,
  sourceId: string,
  sql: Sql = getDatabase(),
  maintain = false,
  lockRead = false,
  allowLegacyProcessing = false,
  sharedReader?: OrganizationSharedReader,
) {
  if (sharedReader && (maintain || lockRead || allowLegacyProcessing))
    throw new DataAccessError('authorization_denied');
  if (maintain || lockRead) await readContentPrincipal(context, sql, true);
  const legacy = await legacyReferenceAuthority(
    sql,
    UuidSchema.parse(sourceId),
    maintain || lockRead,
  );
  // Publication controls (including private-draft protection) remain in the
  // existing company asset API, never a second set of Knowledge mutations.
  if (legacy && maintain && !allowLegacyProcessing)
    throw new DataAccessError('not_found');
  const boundAccess = !legacy
    ? await workbenchReferenceAccess(
        context,
        sourceId,
        sql,
        maintain || lockRead,
      )
    : null;
  const [s] = await sql<
    SourceRow[]
  >`select id,organization_id,workspace_id,ownership,status,legacy_company_asset_id,
      publication_kind,publication_origin_object_id,created_by
    from allrice_knowledge_sources where id=${UuidSchema.parse(sourceId)} and ownership is not null
    ${maintain ? sql`for update` : lockRead ? sql`for share` : sql``}`;
  if (!s) throw new DataAccessError('not_found');
  const ownership = ContentOwnershipSchema.parse(s.ownership);
  if (s.publication_kind) {
    const publication = await readPublicationPolicy(
      s.id,
      sql,
      maintain || lockRead,
    );
    if (!publication || s.status !== 'active')
      throw new DataAccessError('not_found');
    const policyAccess = await workbenchFileAccess(
      context,
      publication.object_id,
      sql,
      maintain || lockRead,
    );
    const access = sharedReader
      ? sharedReader.publicationAccess(
          s.organization_id,
          publicationAudience(publication),
          policyAccess?.departments.map((d) => d.id) ?? [],
        )
      : {
          canRead: policyAccess?.canRead ?? false,
          canMaintain: policyAccess?.canMaintain ?? false,
          readReason: 'allowed' as const,
          maintenanceReason: 'allowed' as const,
        };
    if (!access.canRead || (maintain && !access.canMaintain))
      throw new DataAccessError('not_found');
    return {
      source: s,
      ownership,
      access,
      legacy,
      publication,
      bound: false,
    };
  }
  const baseAccess = sharedReader
    ? sharedReader.access(ownership)
    : await referenceAccess(context, ownership, sql, maintain, lockRead);
  const access = boundAccess ? { ...baseAccess, ...boundAccess } : baseAccess;
  if (!access.canRead || (maintain && !access.canMaintain))
    throw new DataAccessError('not_found');
  return {
    source: s,
    ownership,
    access:
      legacy && !allowLegacyProcessing
        ? { ...access, canMaintain: false }
        : access,
    legacy,
    publication: null,
    bound: !!boundAccess,
  };
}

function publicationAudience(
  policy: Pick<WorkbenchFilePolicy, 'scope' | 'department_ids'>,
): ReferenceAudience {
  return { scope: policy.scope, departmentIds: policy.department_ids };
}

/** Editable publication metadata is separate from the immutable revision pin.
 * Older empty purposes used a display fallback; preserve the actual blank input
 * until an acknowledged edit replaces it in the source metadata. */
export async function readPublicationPurpose(sourceId: string, sql: Sql) {
  const [row] = await sql<
    { purpose: string }[]
  >`${selectPublicationPurpose(sql, sourceId)}`;
  return row?.purpose;
}

function selectPublicationPurpose(
  sql: Sql,
  sourceId: string | postgres.Fragment,
) {
  return sql`select case when exists (
      select 1 from allrice_knowledge_reference_actions a
      where a.source_id=s.id and a.input->>'action'='edit'
    ) then s.description else coalesce(r.request_input->>'purpose',r.description) end as purpose
    from allrice_knowledge_sources s
    join allrice_knowledge_revisions r on r.knowledge_source_id=s.id and r.status='published'
    where s.id=${sourceId} and s.publication_kind is not null
    order by r.revision desc limit 1`;
}

function selectPublicationPolicy(
  sql: Sql,
  sourceId: string | postgres.Fragment,
  lock = false,
) {
  return sql`select p.* from allrice_workbench_file_policies p
    join allrice_knowledge_revisions r on r.file_object_id=p.object_id and r.knowledge_source_id=p.reference_source_id
    where p.reference_source_id=${sourceId} ${lock ? sql`for share of p` : sql``}`;
}

async function readPublicationPolicy(sourceId: string, sql: Sql, lock = false) {
  const [policy] = await sql<
    WorkbenchFilePolicy[]
  >`${selectPublicationPolicy(sql, sourceId, lock)}`;
  return policy ?? null;
}

function selectReferenceSources(
  sql: Sql,
  organizationId: string,
  filter: postgres.Fragment,
) {
  return sql`select s.id,s.organization_id,s.workspace_id,s.ownership,s.status,s.legacy_company_asset_id,
    s.publication_kind,s.publication_origin_object_id,s.created_by from allrice_knowledge_sources s
    left join allrice_company_assets a on a.id=s.legacy_company_asset_id
    where s.ownership is not null and (s.organization_id=${organizationId} or s.ownership->>'scope'='platform')
    and (s.legacy_company_asset_id is null or a.state='published')
    and ${filter}
    order by s.updated_at desc,s.id`;
}

function selectReferenceRevisions(
  sql: Sql,
  sourceId: string | postgres.Fragment,
  active: boolean | postgres.Fragment,
  includeHistory: boolean,
) {
  return sql`select r.id,r.revision,r.file_name,r.description,r.created_at,r.artifact_snapshot,r.definition,r.checksum as manifest_digest,o.checksum,o.size_bytes,o.media_type,
      r.legacy_company_revision_id,cr.digest as company_digest,
      p.state,p.failure,o.state as file_state,
      (o.state='ready' and o.immutable and o.deleted_at is null and
        (o.retention_until is null or o.retention_until>clock_timestamp())) as file_available,
      (${active} and p.state='ready' and o.state='ready' and o.immutable and o.deleted_at is null
        and (o.retention_until is null or o.retention_until>clock_timestamp()) and exists(
          select 1 from allrice_knowledge_documents d where d.knowledge_revision_id=r.id and d.active
            and d.organization_id=r.organization_id and d.workspace_id=r.workspace_id
            and d.source_ref='file:'||o.id::text and d.checksum=o.checksum
            and d.full_text is not null and length(d.full_text)>0
            and d.full_text_locations is not null and d.full_text_metadata is not null)) as full_text_ready
      from allrice_knowledge_revisions r join allrice_storage_objects o on o.id=r.file_object_id
      join allrice_knowledge_processing p on p.revision_id=r.id
      left join allrice_company_assets a on a.id=r.legacy_company_asset_id
      left join allrice_company_asset_publications cp on cp.asset_id=a.id and cp.revision_id=r.legacy_company_revision_id
      left join allrice_company_asset_revisions cr on cr.id=cp.revision_id
      where r.knowledge_source_id=${sourceId} and r.status='published'
      and (r.legacy_company_revision_id is null or (a.state='published' and cp.revision_id is not null
        and (${includeHistory} or cp.revision_id=a.published_revision_id)))
      order by r.revision desc ${includeHistory ? sql`` : sql`limit 1`}`;
}

export function projectReferenceReadCapabilities(
  available: boolean,
  publication: boolean,
  r: postgres.Row,
  bound = false,
) {
  return referenceReadCapabilities({
    publication,
    bound,
    available,
    textReady: r.state === 'ready',
    definition: r.definition,
    checksum: r.checksum,
    sizeBytes: Number(r.size_bytes),
  });
}

export function projectReferenceRevision(
  s: SourceRow,
  r: postgres.Row,
  {
    ownership,
    bound,
    canMaintain,
    publication,
    purpose,
    publisherName,
  }: {
    ownership: ContentOwnership;
    bound: boolean;
    canMaintain: boolean;
    publication: Pick<
      WorkbenchFilePolicy,
      'scope' | 'department_ids' | 'revision'
    > | null;
    purpose?: string | null;
    publisherName?: string | null;
  },
): ReferenceRevision {
  const available = s.status === 'active' && r.file_available;
  const readCapabilities = projectReferenceReadCapabilities(
    available,
    !!publication,
    r,
    bound,
  );
  const original = {
    mediaType: r.media_type,
    sizeBytes: Number(r.size_bytes),
    readCapabilities,
  };
  return ReferenceRevisionSchema.parse({
    sourceId: s.id,
    revisionId: r.id,
    revision: r.revision,
    ownership,
    fileName: r.file_name,
    purpose: purpose ?? r.description,
    checksum: r.checksum,
    manifestDigest: r.manifest_digest,
    sizeBytes: Number(r.size_bytes),
    mediaType: r.media_type,
    status: s.status,
    processing: r.file_state === 'pending' ? 'uploading' : r.state,
    failure: r.failure,
    fullTextReady: r.full_text_ready,
    readCapabilities,
    canReference:
      Object.values(readCapabilities).some(Boolean) ||
      (!!publication && available && supportsEmployeeMaterialVisual(original)),
    canMaintain: !s.legacy_company_asset_id && !bound && canMaintain,
    canRetryProcessing:
      canMaintain &&
      (r.state !== 'unsupported' ||
        isIndexableReferenceSource({
          mediaType: r.media_type,
          sizeBytes: Number(r.size_bytes),
        })),
    createdAt: r.created_at.toISOString(),
    ...(publication
      ? {
          publication: {
            origin: s.publication_kind,
            publisherId: s.created_by,
            publisherName: publisherName ?? '',
            audience: publicationAudience(publication),
            audienceRevision: publication.revision,
          },
        }
      : {}),
    ...(s.legacy_company_asset_id
      ? {
          companyTemplate: {
            assetId: s.legacy_company_asset_id,
            revisionId: r.legacy_company_revision_id,
            digest: r.company_digest,
          },
        }
      : {}),
    origin:
      !publication && r.artifact_snapshot
        ? {
            fileName: r.artifact_snapshot.fileName,
            version: r.artifact_snapshot.version,
            checksum: r.artifact_snapshot.checksum,
          }
        : null,
  });
}

export async function listReferenceRevisions(
  contextInput: ContentIdentity,
  workspaceId: string,
  sourceId?: string,
  includeManagedFiles = false,
): Promise<ReferenceRevision[]> {
  const context = scoped(contextInput, workspaceId),
    sql = getDatabase();
  if (!(await readContentPrincipal(context, sql)))
    throw new DataAccessError('authorization_denied');
  const sources = await sql<SourceRow[]>`
    ${selectReferenceSources(sql, context.organizationId, sql`(${sourceId ?? null}::uuid is null or s.id=${sourceId ?? null})`)}
  `;
  const result: ReferenceRevision[] = [];
  for (const s of sources) {
    if (s.publication_kind && s.status !== 'active') continue;
    const publication = s.publication_kind
      ? await readPublicationPolicy(s.id, sql)
      : null;
    const ownership = ContentOwnershipSchema.parse(s.ownership),
      baseAccess = publication
        ? await workbenchFileAccess(context, publication.object_id, sql)
        : await referenceAccess(context, ownership, sql),
      boundAccess = !s.legacy_company_asset_id
        ? await workbenchReferenceAccess(context, s.id, sql)
        : null,
      access = boundAccess ? { ...baseAccess, ...boundAccess } : baseAccess;
    if (
      !access?.canRead ||
      (s.publication_kind && !publication) ||
      (s.status === 'archived' && !access.canMaintain)
    )
      continue;
    const [publisher] = publication
      ? await sql`select display_name from allrice_users where id=${s.created_by}`
      : [];
    const purpose = publication
      ? await readPublicationPurpose(s.id, sql)
      : undefined;
    if (
      !sourceId &&
      !includeManagedFiles &&
      (await workbenchFileSchemaReady(sql))
    ) {
      const [managed] =
        await sql`select b.source_id,p.reference_enabled,p.reference_source_id
        from allrice_workbench_reference_bindings b
        left join allrice_workbench_file_policies p on p.object_id=b.origin_object_id
          or p.series_id in (select d.series_id from allrice_deliverable_versions d where d.object_id=b.origin_object_id)
        where b.source_id=${s.id}`;
      if (
        managed &&
        (!managed.reference_enabled || managed.reference_source_id !== s.id)
      )
        continue;
    }

    const rows =
      await sql`${selectReferenceRevisions(sql, s.id, s.status === 'active', !!sourceId)}`;
    for (const row of rows)
      result.push(
        projectReferenceRevision(s, row, {
          ownership,
          bound: !!boundAccess,
          canMaintain: access.canMaintain,
          publication,
          purpose,
          publisherName: publisher?.display_name,
        }),
      );
  }
  return result;
}

type LinkedReferenceSource = SourceRow & {
  publication: WorkbenchFilePolicy | null;
  publisher_name: string | null;
  purpose: string | null;
};

/** Only sources already linked from the authorized deliverable page. Retained
 * revisions and their authority must be read from the directory's snapshot. */
export async function readDeliverableReferenceRevisions(
  tx: postgres.TransactionSql,
  context: ContentIdentity,
  principal: ContentPrincipal,
  sourceIds: readonly string[],
) {
  if (!sourceIds.length) return [];
  const sources = await tx<LinkedReferenceSource[]>`
    /* workbench deliverable reference sources */
    select requested.*,to_jsonb(p) as publication,u.display_name as publisher_name,pp.purpose
    from (${selectReferenceSources(
      tx,
      principal.organizationId,
      tx`s.id=any(${[...sourceIds]}::uuid[])
      and (s.publication_kind is null or s.status='active')`,
    )}) requested
    left join lateral (${selectPublicationPolicy(tx, tx`requested.id`)}) p on requested.publication_kind is not null
    left join allrice_users u on u.id=requested.created_by and p.object_id is not null
    left join lateral (${selectPublicationPurpose(tx, tx`requested.id`)}) pp on p.object_id is not null
  `;
  const ownerships = sources.map((s) =>
    ContentOwnershipSchema.parse(s.ownership),
  );
  const content = await readContentOwnershipAccess(tx, principal, ownerships);
  const maintainPlatform =
    principal.writable &&
    ownerships.some((ownership) => ownership.scope === 'platform') &&
    (await platformReferenceMaintainer(context, tx));
  const bound = await readDeliverableReferenceAccess(
    tx,
    principal,
    context.workspaceId!,
    sources
      .filter((s) => !s.publication_kind && !s.legacy_company_asset_id)
      .map((s) => s.id),
  );
  const policies = await readWorkbenchFilePolicies(
    tx,
    principal,
    sources.flatMap((s) => (s.publication ? [s.publication.object_id] : [])),
  );
  const authorized = new Map(
    sources.flatMap((source, index) => {
      if (source.publication_kind && !source.publication) return [];
      const ownership = ownerships[index]!;
      const boundAccess = bound.get(source.id);
      const access = source.publication
        ? policies.get(source.publication.object_id)
        : (boundAccess ?? content.get(ownership));
      const canMaintain =
        !!access?.canMaintain ||
        (!source.publication &&
          !boundAccess &&
          ownership.scope === 'platform' &&
          maintainPlatform);
      if (!access?.canRead || (source.status === 'archived' && !canMaintain))
        return [];
      return [
        [
          source.id,
          { source, ownership, bound: !!boundAccess, canMaintain },
        ] as const,
      ];
    }),
  );
  if (!authorized.size) return [];
  const revisions = await tx`
    /* workbench deliverable reference revisions */
    select s.id as source_id,r.*
    from allrice_knowledge_sources s
    join lateral (${selectReferenceRevisions(tx, tx`s.id`, tx`s.status='active'`, false)}) r on true
    where s.id=any(${[...authorized.keys()]}::uuid[])
  `;
  return revisions.map((row) => {
    const { source, ...access } = authorized.get(row.source_id)!;
    return projectReferenceRevision(source, row, {
      ...access,
      publication: source.publication,
      publisherName: source.publisher_name,
      purpose: source.purpose,
    });
  });
}

/** Metadata of exact retained revisions for an already authorized employee
 * details snapshot. Resolve policy and ownership in the same transaction. */
export async function readEmployeeReferenceSelections(
  tx: postgres.TransactionSql,
  context: ContentIdentity,
  principal: ContentPrincipal,
  revisionIds: readonly string[],
) {
  const rows = revisionIds.length
    ? await tx<
        (SourceRow & {
          revision_id: string;
          revision: number;
          file_name: string;
          description: string;
          definition: unknown;
          digest: string;
          checksum: string;
          size_bytes: number | string;
          text_ready: boolean;
          retention_until: Date | null;
          publication: WorkbenchFilePolicy | null;
        })[]
      >`
    select s.*,r.id as revision_id,r.revision,r.file_name,r.description,r.definition,
      r.checksum digest,o.checksum,o.size_bytes,o.retention_until,
      coalesce(p.state='ready',false) text_ready,
      to_jsonb(policy) as publication
    from allrice_knowledge_revisions r
    join allrice_knowledge_sources s on s.id=r.knowledge_source_id and s.status='active'
    join allrice_storage_objects o on o.id=r.file_object_id and o.state='ready'
      and o.immutable and o.deleted_at is null
      and (o.retention_until is null or o.retention_until>clock_timestamp())
    left join allrice_knowledge_processing p on p.revision_id=r.id
    left join lateral (${selectPublicationPolicy(tx, tx`s.id`)}) policy on s.publication_kind is not null
    where r.id=any(${[...revisionIds]}::uuid[]) and r.status='published' and s.ownership is not null
      and (s.organization_id=${principal.organizationId}
        or (s.publication_kind is null and s.ownership->>'scope'='platform'))
      and (s.legacy_company_asset_id is null or (
        exists(select 1 from allrice_company_assets a where a.id=s.legacy_company_asset_id
          and a.kind='template' and a.state='published')
        and exists(${selectLegacyReferenceRevision(tx, tx`r.id`, tx`s.legacy_company_asset_id`)})
      ))
  `
    : [];
  const ownerships = rows.map((row) =>
    ContentOwnershipSchema.parse(row.ownership),
  );
  const access = await readContentOwnershipAccess(tx, principal, ownerships);
  const platformMaintenance =
    principal.writable &&
    ownerships.some((ownership) => ownership.scope === 'platform') &&
    (await platformReferenceMaintainer(context, tx));
  const bound = await readDeliverableReferenceAccess(
    tx,
    principal,
    context.workspaceId!,
    rows
      .filter((row) => !row.publication_kind && !row.legacy_company_asset_id)
      .map(({ id }) => id),
  );
  const policies = await readWorkbenchFilePolicies(
    tx,
    principal,
    rows.flatMap(({ publication }) =>
      publication ? [publication.object_id] : [],
    ),
  );
  return new Map(
    rows.flatMap((row, i) => {
      const ownership = ownerships[i]!;
      const binding = bound.get(row.id);
      const decision = row.publication_kind
        ? row.publication && policies.get(row.publication.object_id)
        : (binding ?? access.get(ownership));
      if (
        !decision?.canRead ||
        !Object.values(
          referenceReadCapabilities({
            publication: !!row.publication,
            bound: !!binding,
            available: true,
            textReady: row.text_ready,
            definition: row.definition,
            checksum: row.checksum,
            sizeBytes: Number(row.size_bytes),
          }),
        ).some(Boolean)
      )
        return [];
      return [
        [
          row.revision_id,
          {
            selection: ReferenceSelectionSchema.parse({
              sourceId: row.id,
              revisionId: row.revision_id,
              revision: row.revision,
              fileName: row.file_name,
              purpose: row.description,
              digest: row.digest,
              checksum: row.checksum,
              ownership,
            }),
            publication: row.publication,
            validBefore: row.retention_until?.getTime() ?? Infinity,
            canMaintain:
              !row.legacy_company_asset_id &&
              (decision.canMaintain ||
                (!binding &&
                  ownership.scope === 'platform' &&
                  platformMaintenance)),
          },
        ] as const,
      ];
    }),
  );
}

export async function getReferenceFile(
  contextInput: RequestContext,
  workspaceId: string,
  revisionId: string,
  sql: Sql = getDatabase(),
  sharedReader?: OrganizationSharedReader,
) {
  const context = scoped(contextInput, workspaceId);
  const [r] = await sql<
    { knowledge_source_id: string; file_name: string; file_object_id: string }[]
  >`select knowledge_source_id,file_name,file_object_id
    from allrice_knowledge_revisions where id=${UuidSchema.parse(revisionId)} and file_object_id is not null and status='published'`;
  if (!r) throw new DataAccessError('not_found');
  const { source, legacy } = await referenceSourceAccess(
    context,
    r.knowledge_source_id,
    sql,
    false,
    false,
    false,
    sharedReader,
  );
  if (source.status !== 'active') throw new DataAccessError('not_found');
  if (legacy) await assertLegacyReferenceRevision(sql, revisionId, legacy.id);
  const [o] = await sql<
    FileRow[]
  >`select * from allrice_storage_objects where id=${r.file_object_id} and state='ready' and deleted_at is null`;
  if (!o) throw new DataAccessError('not_found');
  return {
    object: referenceStorageObject(o),
    fileName: r.file_name,
    sourceId: source.id,
  };
}

/** An address for a public-format short link. The caller must authenticate
 * against this scope and pass the resource ACL before disclosing it. */
export async function locateReferencePublicationRevision(revisionId: string) {
  const [location] = await getDatabase()<
    {
      organizationId: string;
      workspaceId: string;
      sourceId: string;
    }[]
  >`
    select r.organization_id as "organizationId", r.workspace_id as "workspaceId",
      s.id as "sourceId"
    from allrice_knowledge_revisions r
    join allrice_knowledge_sources s on s.id = r.knowledge_source_id
    where r.id = ${UuidSchema.parse(revisionId)} and r.status = 'published'
      and r.file_object_id is not null and s.publication_kind is not null
      and s.status = 'active'`;
  return location;
}

/** Exact published revision facts for browser resources, including immutable
 * retention and the current source/object ACL. Never chooses a newer revision. */
export async function getAuthorizedReferenceFile(
  context: RequestContext,
  workspaceId: string,
  revisionId: string,
) {
  const file = await getReferenceFile(context, workspaceId, revisionId);
  const reference = (
    await listReferenceRevisions(context, workspaceId, file.sourceId)
  ).find((entry) => entry.revisionId === revisionId);
  if (
    !reference ||
    !file.object.immutable ||
    (file.object.retentionUntil !== null &&
      Date.parse(file.object.retentionUntil) <= Date.now()) ||
    reference.checksum !== file.object.checksum ||
    reference.sizeBytes !== file.object.sizeBytes
  )
    throw new DataAccessError('not_found');
  return { ...file, reference };
}

/** Original-key reconciliation only. A pending reservation is not success;
 * absence is unknown and never licenses another POST. */
export async function readReferenceWriteReceipt(
  contextInput: RequestContext,
  input: unknown,
) {
  const value = PanelWriteReceiptQuerySchema.parse(input);
  const context = scoped(contextInput, value.workspaceId);
  if (!(await readContentPrincipal(context)))
    throw new DataAccessError('authorization_denied');
  const db = getDatabase();
  let row:
    | {
        input: unknown;
        source_id: string;
        source_workspace_id?: string;
        revision_id?: string;
        ready?: boolean;
        archived?: boolean;
      }
    | undefined;
  if (
    value.operation === 'change-publication' ||
    value.operation === 'change-source'
  ) {
    if (!value.sourceId) throw new DataAccessError('not_found');
    [row] =
      await db`select a.input,s.id source_id,s.workspace_id source_workspace_id
      from allrice_knowledge_reference_actions a
      join allrice_knowledge_sources s on s.id=a.source_id
      where s.organization_id=${context.organizationId}
        and (case when a.input ? 'workspaceId' then lower(a.input->>'workspaceId') else s.workspace_id::text end)=${value.workspaceId}::uuid::text
        and a.actor_id=${context.actor.id} and a.request_id=${value.requestId} and s.id=${value.sourceId}
        and (${value.operation !== 'change-publication'} or s.created_by=${context.actor.id})`;
    const submitted = row?.input;
    const authenticatedInput =
      submitted &&
      typeof submitted === 'object' &&
      !Array.isArray(submitted) &&
      !Object.hasOwn(submitted, 'workspaceId')
        ? { ...submitted, workspaceId: row?.source_workspace_id }
        : submitted;
    if (
      row &&
      !(
        value.operation === 'change-publication'
          ? ReferencePublicationActionSchema
          : ReferenceActionSchema
      ).safeParse(authenticatedInput).success
    )
      row = undefined;
    if (row && value.operation === 'change-source') {
      // The receipt is a read. Check the same current maintenance decision
      // without running the mutation's locking path.
      const { access } = await referenceSourceAccess(
        context,
        row.source_id,
        db,
        false,
        false,
        true,
      );
      if (!access.canMaintain) throw new DataAccessError('not_found');
    }
  } else if (
    ['publish-file', 'publish-upload', 'capture'].includes(value.operation)
  ) {
    [row] =
      await db`select q.input,s.id source_id,r.id revision_id,(o.state='ready') ready,
        (s.status='archived') archived
      from allrice_knowledge_save_requests q join allrice_knowledge_revisions r on r.id=q.revision_id
      join allrice_knowledge_sources s on s.id=r.knowledge_source_id
      join allrice_storage_objects o on o.id=r.file_object_id
      where q.organization_id=${context.organizationId} and q.actor_id=${context.actor.id}
        and q.request_id=${value.requestId} and s.workspace_id=${value.workspaceId}
        and r.created_by=${context.actor.id} and o.owner_id=${context.actor.id}
        and q.operation=${value.operation === 'publish-file' ? 'artifact' : 'upload'}
        and ${value.operation === 'capture' ? db`q.input ? 'originObjectId' and s.publication_kind is null` : db`s.publication_kind=${value.operation === 'publish-file' ? 'file' : 'upload'}`}`;
    if (row && value.sourceId && row.source_id !== value.sourceId)
      throw new DataAccessError('not_found');
    if (row) {
      // Owner receipt may survive revoke, but cannot restore resource access.
      const [owner] =
        await db`select id from allrice_knowledge_sources where id=${row.source_id}
        and organization_id=${context.organizationId} and created_by=${context.actor.id}`;
      if (!owner) throw new DataAccessError('not_found');
    }
  } else throw new DataAccessError('authorization_denied');
  return PanelWriteReceiptSchema.parse({
    requestId: value.requestId,
    operation: value.operation,
    status: row ? 'recorded' : 'unknown',
    inputDigest: row
      ? 'sha256:' +
        createHash('sha256').update(JSON.stringify(row.input)).digest('hex')
      : null,
    result: row
      ? {
          sourceId: row.source_id,
          ...(row.revision_id ? { revisionId: row.revision_id } : {}),
        }
      : null,
    ready: row?.ready ?? null,
    ...(value.operation === 'publish-upload' && row?.archived
      ? { archived: true }
      : {}),
  });
}

export async function prepareReferenceUpload(
  contextInput: RequestContext,
  input: unknown,
  binding?: { originObjectId: string },
  options?: {
    namePolicy?: 'independent-material';
    qualification?: ReferenceWriteQualification;
  },
) {
  const v = ReferenceUploadInputSchema.parse(input),
    context = scoped(contextInput, v.workspaceId);
  if (context.actor.type !== 'user')
    throw new DataAccessError('authentication_required');
  if (v.scope !== 'platform' && (v.scope !== 'personal' || v.sourceId))
    throw new DataAccessError('authorization_denied');
  if (options?.namePolicy && v.sourceId)
    throw new ReferenceLibraryError('invalid_content');
  const { contentBase64, ...metadata } = v;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(contentBase64) || contentBase64.length % 4)
    throw new ReferenceLibraryError('invalid_content');
  const bytes = Buffer.from(contentBase64, 'base64');
  if (bytes.length === 0 || bytes.length > 50 * 1024 * 1024)
    throw new ReferenceLibraryError('invalid_content');
  const checksum =
    `sha256:${createHash('sha256').update(bytes).digest('hex')}` as StorageObject['checksum'];
  // Inspect bound workbench captures outside PostgreSQL locks so valid static
  // PNG/JPEG images and ZIP archives record immutable container facts.
  const boundImageFacts = binding ? inspectReferenceImage(bytes) : null;
  const boundArchiveFacts =
    binding && !boundImageFacts ? await inspectReferenceArchive(bytes) : null;
  const ownership = referenceOwnership(context, v);
  const requestInput = {
    ...metadata,
    checksum,
    sizeBytes: bytes.length,
    ...(binding
      ? { originObjectId: UuidSchema.parse(binding.originObjectId) }
      : {}),
  };
  const qualification = options?.qualification;
  const result = await getDatabase().begin(async (tx) => {
    await lockWorkspaceStorageQuota(tx, context.organizationId, v.workspaceId);
    if (!(await referenceAccess(context, ownership, tx, true)).canMaintain)
      throw new DataAccessError('authorization_denied');
    await qualification?.requireCurrentAccess(tx);
    if (
      binding &&
      !(
        await workbenchOriginFileAccess(
          context,
          binding.originObjectId,
          tx,
          true,
        )
      ).canRead
    )
      throw new DataAccessError('authorization_denied');
    // A prior reader that knows only ContentOwnership must fail closed for a
    // shared recipient's copy. Its private fallback belongs to the original
    // file owner, never to the copy creator. The binding grants current reads.
    let sourceOwnership = ownership;
    if (binding) {
      if (v.sourceId || v.scope !== 'personal')
        throw new ReferenceLibraryError('invalid_content');
      const [origin] = await tx<
        { owner_id: string }[]
      >`select o.owner_id from allrice_storage_objects o
        where o.id=${binding.originObjectId} and o.organization_id=${context.organizationId}
          and not ${brandMediaAiObject(tx, 'o')} for share of o`;
      if (!origin) throw new DataAccessError('not_found');
      sourceOwnership = {
        scope: 'personal',
        organizationId: context.organizationId,
        ownerId: origin.owner_id,
      };
    }
    await lockReferenceRequest(tx, context, v.requestId);
    const prior = await findReferenceRequest(
      tx,
      context,
      v.requestId,
      'upload',
      requestInput,
    );
    if (prior) return readReferenceReservation(tx, context, prior, binding);
    const fileName = options?.namePolicy
      ? await independentReferenceFileName(tx, context, v.fileName)
      : v.fileName;
    qualification?.signal?.throwIfAborted();
    const saved = await reserveReferenceFile(
      tx,
      context,
      { ...v, fileName },
      sourceOwnership,
      checksum,
      bytes.length,
      requestInput,
      undefined,
      undefined,
      binding
        ? {
            imageFacts: boundImageFacts,
            archiveFacts: boundArchiveFacts,
          }
        : undefined,
    );
    if (binding)
      await tx`insert into allrice_workbench_reference_bindings(source_id,origin_object_id,organization_id)
        values (${saved.sourceId},${binding.originObjectId},${context.organizationId})`;
    await recordReferenceRequest(
      tx,
      context,
      v.requestId,
      'upload',
      requestInput,
      saved.revisionId,
    );
    return saved;
  });
  return { ...result, bytes };
}

/** The existing quota mutex serializes pending reservations as well as ready
 * files. Only the current publisher's names participate; no foreign title leak.
 * Call after original-request lookup, so replay never reallocates a suffix. */
async function independentReferenceFileName(
  sql: Sql,
  context: RequestContext,
  requested: string,
) {
  const rows = await sql<{ file_name: string }[]>`
    select r.file_name from allrice_knowledge_sources s
    join allrice_knowledge_revisions r on r.knowledge_source_id=s.id and r.status='published'
    join allrice_storage_objects o on o.id=r.file_object_id
      and o.state in ('pending','ready') and o.deleted_at is null
      and (o.retention_until is null or o.retention_until>clock_timestamp())
    where s.organization_id=${context.organizationId} and s.workspace_id=${context.workspaceId!}
      and s.created_by=${context.actor.id} and s.status='active'`;
  return availableWorkbenchFileName(
    requested,
    new Set(rows.map((row) => row.file_name)),
  );
}

function referenceOwnership(
  context: RequestContext,
  v: Pick<ReferenceUploadInput, 'scope' | 'departmentId'>,
): ContentOwnership {
  return v.scope === 'platform'
    ? { scope: 'platform' }
    : v.scope === 'personal'
      ? {
          scope: 'personal',
          organizationId: context.organizationId,
          ownerId: context.actor.id,
        }
      : v.scope === 'department'
        ? {
            scope: 'department',
            organizationId: context.organizationId,
            departmentId: v.departmentId!,
          }
        : { scope: 'company', organizationId: context.organizationId };
}
type ReferenceFileInput = Omit<ReferenceUploadInput, 'contentBase64'>;
type ArtifactOrigin = {
  versionId: string;
  targetKey: string;
  snapshot: Record<string, string | number>;
};

/** Internal common reservation: callers already hold quota, current authority
 * and request/source locks. All reference entrypoints use the same retention,
 * immutable publication and processing queue. */
async function reserveReferenceFile(
  tx: postgres.TransactionSql,
  context: RequestContext,
  v: ReferenceFileInput,
  ownership: ContentOwnership,
  checksum: StorageObject['checksum'],
  sizeBytes: number,
  requestInput: postgres.JSONValue,
  origin?: ArtifactOrigin,
  publication?: {
    kind: 'file' | 'upload';
    originObjectId: string | null;
    description: string;
    imageFacts?: ReturnType<typeof inspectReferenceImage>;
    archiveFacts?: Awaited<ReturnType<typeof inspectReferenceArchive>>;
  },
  facts?: {
    imageFacts?: ReturnType<typeof inspectReferenceImage>;
    archiveFacts?: Awaited<ReturnType<typeof inspectReferenceArchive>>;
  },
) {
  const description = publication?.description ?? (v.purpose || '企业资料');
  let source: SourceRow,
    revision = 1;
  if (v.sourceId) {
    const found = await referenceSourceAccess(context, v.sourceId, tx, true);
    if (found.source.publication_kind)
      throw new ReferenceLibraryError('source_unavailable');
    // Managed snapshots keep their exact origin/version. Publishing different
    // bytes through the legacy uploader would sever that immutable binding.
    if (await workbenchReferenceAccess(context, v.sourceId, tx))
      throw new ReferenceLibraryError('source_unavailable');
    source = found.source;
    if (
      !isDeepStrictEqual(found.ownership, ownership) ||
      source.status !== 'active'
    )
      throw new DataAccessError('not_found');
    const [latest] =
      await tx`select max(revision)::int value from allrice_knowledge_revisions where knowledge_source_id=${source.id}`;
    if (!latest || latest.value !== v.expectedRevision)
      throw new ReferenceLibraryError('version_conflict');
    revision = latest.value + 1;
  } else {
    const id = randomUUID();
    // The existing ownership_shape binds a private source to its logical
    // owner. The actual uploader remains revision.created_by and audit.actor_id.
    const [created] = await tx<
      SourceRow[]
    >`insert into allrice_knowledge_sources
        (id,organization_id,workspace_id,slug,name,description,created_by,ownership,publication_kind,publication_origin_object_id)
        values (${id},${context.organizationId},${v.workspaceId},${'reference-' + id},${v.fileName},${description},${ownership.scope === 'personal' ? ownership.ownerId : context.actor.id},${tx.json(ownership)},${publication?.kind ?? null},${publication?.originObjectId ?? null}) returning *`;
    source = created!;
  }
  // Resolve actual current memberships. Platform sessions intentionally omit
  // them from the browser context; never manufacture a tenant membership.
  const rows =
    await tx`select id,user_id,organization_id,workspace_id,role,active from allrice_memberships
      where organization_id=${context.organizationId} and user_id=${context.actor.id} and active
        and (workspace_id is null or workspace_id=${v.workspaceId})`;
  const storageContext = {
    ...context,
    memberships: rows.map((m) =>
      MembershipSchema.parse({
        id: m.id,
        userId: m.user_id,
        organizationId: m.organization_id,
        workspaceId: m.workspace_id,
        role: m.role,
        active: m.active,
      }),
    ),
  };
  const file = await createStorageMetadata(
    storageContext,
    {
      id: randomUUID(),
      workspaceId: v.workspaceId,
      category: 'uploads',
      mediaType: v.mediaType,
      sizeBytes,
      checksum,
      visibility: 'private',
      retentionUntil: null,
      immutable: true,
    },
    tx,
  );
  const archiveFacts = publication?.archiveFacts ?? facts?.archiveFacts ?? null;
  const imageFacts = publication?.imageFacts ?? facts?.imageFacts ?? null;
  const definition = {
    schemaVersion: 1,
    sourceKind: 'managed',
    connectorBindingId: null,
    resourceRef: 'file:' + file.object.id,
    indexing: 'hybrid',
    updatePolicy: 'manual',
    citationRequired: true,
    allowedScopes: [v.scope === 'personal' ? 'user' : 'organization'],
    ...(archiveFacts ? { referenceArchiveFacts: archiveFacts } : {}),
    ...(imageFacts ? { referenceImageFacts: imageFacts } : {}),
  };
  const digest = `sha256:${createHash('sha256')
    .update(
      JSON.stringify({
        definition,
        checksum,
        ownership,
        name: v.fileName,
        purpose: v.purpose,
      }),
    )
    .digest('hex')}`;
  const [r] =
    await tx`insert into allrice_knowledge_revisions (organization_id,workspace_id,knowledge_source_id,revision,name,description,status,definition,checksum,created_by,file_object_id,file_name,request_id,request_input,source_artifact_version_id,source_target_key,artifact_snapshot)
      values (${source.organization_id},${source.workspace_id},${source.id},${revision},${v.fileName},${description},'draft',${tx.json(definition)},${digest},${context.actor.id},${file.object.id},${v.fileName},${v.requestId},${tx.json(requestInput)},${origin?.versionId ?? null},${origin?.targetKey ?? null},${origin ? tx.json(origin.snapshot) : null}) returning id`;
  if (!r) throw new Error('Reference revision insertion failed');
  await tx`update allrice_knowledge_revisions set status='published',published_at=clock_timestamp() where id=${r.id}`;
  await tx`insert into allrice_knowledge_processing(revision_id) values(${r.id})`;
  await tx`update allrice_knowledge_sources set name=${v.fileName},description=${description},updated_at=clock_timestamp() where id=${source.id}`;
  await tx`insert into allrice_audit_events(organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id)
      values (${context.organizationId},${v.workspaceId},${context.actor.id},'knowledge.reference.save','knowledge_revision',${r.id},'allowed','scoped_immutable_file',${context.requestId})`;
  return {
    revisionId: r.id as string,
    sourceId: source.id,
    object: file.object,
    alreadyReady: false,
  };
}
async function lockReferenceRequest(
  tx: postgres.TransactionSql,
  context: RequestContext,
  requestId: string,
) {
  await tx`select pg_advisory_xact_lock(hashtextextended(${context.organizationId + ':reference:' + context.actor.id + ':' + requestId},0))`;
}
async function findReferenceRequest(
  tx: postgres.TransactionSql,
  context: RequestContext,
  requestId: string,
  operation: 'upload' | 'artifact',
  input: unknown,
) {
  const [prior] =
    await tx`select operation,input,revision_id from allrice_knowledge_save_requests
    where organization_id=${context.organizationId} and actor_id=${context.actor.id} and request_id=${requestId}`;
  if (!prior) return null;
  if (prior.operation !== operation || !isDeepStrictEqual(prior.input, input))
    throw new ReferenceLibraryError('request_conflict');
  return prior.revision_id as string;
}
async function recordReferenceRequest(
  tx: postgres.TransactionSql,
  context: RequestContext,
  requestId: string,
  operation: 'upload' | 'artifact',
  input: postgres.JSONValue,
  revisionId: string,
) {
  await tx`insert into allrice_knowledge_save_requests(organization_id,actor_id,request_id,operation,input,revision_id)
    values(${context.organizationId},${context.actor.id},${requestId},${operation},${tx.json(input)},${revisionId})`;
}
async function readReferenceReservation(
  tx: postgres.TransactionSql,
  context: RequestContext,
  revisionId: string,
  binding?: { originObjectId: string },
) {
  const [r] =
    await tx`select knowledge_source_id,file_object_id,source_artifact_version_id,created_by,workspace_id from allrice_knowledge_revisions where id=${revisionId}`;
  if (!r) throw new DataAccessError('not_found');
  if (
    r.source_artifact_version_id &&
    (r.created_by !== context.actor.id ||
      r.workspace_id !== context.workspaceId)
  )
    throw new ReferenceLibraryError('source_unavailable');
  const [file] = await tx<
    FileRow[]
  >`select * from allrice_storage_objects where id=${r.file_object_id}`;
  if (!file || file.deleted_at || !['pending', 'ready'].includes(file.state))
    throw new ReferenceLibraryError('invalid_content');
  // Original Session precedes target-source locks. A finished retained reference
  // no longer depends on the original file/Session lifecycle.
  if (file.state === 'pending' && r.source_artifact_version_id)
    await requireReferenceArtifact(tx, context, r.source_artifact_version_id);
  if (binding) {
    const [saved] =
      await tx`select origin_object_id from allrice_workbench_reference_bindings
      where source_id=${r.knowledge_source_id} and organization_id=${context.organizationId}`;
    if (
      r.created_by !== context.actor.id ||
      saved?.origin_object_id !== binding.originObjectId
    )
      throw new ReferenceLibraryError('request_conflict');
  }
  const { source } = await pendingReferenceUploadAccess(
    context,
    { knowledge_source_id: r.knowledge_source_id, created_by: r.created_by },
    tx,
    !!binding,
  );
  if (source.status !== 'active') throw new DataAccessError('not_found');
  return {
    revisionId,
    sourceId: source.id,
    object: referenceStorageObject(file),
    alreadyReady: file.state === 'ready',
  };
}

/** Only a snapshot's original uploader may finish its pending reservation.
 * Read-only recipients may copy bytes they can still read, but gain no right
 * to edit a shared source or change the original file's policy. */
async function pendingReferenceUploadAccess(
  context: RequestContext,
  revision: { knowledge_source_id: string; created_by: string },
  tx: postgres.TransactionSql,
  bound: boolean,
) {
  if (bound) {
    const principal = await readContentPrincipal(context, tx, true);
    if (!principal?.writable || revision.created_by !== context.actor.id)
      throw new DataAccessError('authorization_denied');
  }
  return referenceSourceAccess(
    context,
    revision.knowledge_source_id,
    tx,
    !bound,
    bound,
  );
}

/** Call only after LocalStorageAdapter verified exact bytes. Recheck authority
 * before making them available; retry uses this same immutable request/object. */
export async function completeReferenceUpload(
  context: RequestContext,
  workspaceId: string,
  revisionId: string,
  qualification?: ReferenceWriteQualification,
) {
  const c = scoped(context, workspaceId);
  const parsedRevisionId = UuidSchema.parse(revisionId);
  await getDatabase().begin(async (tx) => {
    qualification?.signal?.throwIfAborted();
    await readContentPrincipal(c, tx, true);
    await qualification?.requireCurrentAccess(tx);
    const [r] =
      await tx`select knowledge_source_id,file_object_id,created_by,source_artifact_version_id,definition from allrice_knowledge_revisions where id=${parsedRevisionId}`;
    if (!r || r.created_by !== c.actor.id)
      throw new DataAccessError('not_found');
    const [file] =
      await tx`select state from allrice_storage_objects where id=${r.file_object_id}`;
    if (file?.state === 'pending' && r.source_artifact_version_id)
      await requireReferenceArtifact(tx, c, r.source_artifact_version_id);
    const bound = await workbenchReferenceAccess(
      c,
      r.knowledge_source_id,
      tx,
      true,
    );
    const { source, bound: isBound } = await pendingReferenceUploadAccess(
      c,
      { knowledge_source_id: r.knowledge_source_id, created_by: r.created_by },
      tx,
      bound !== null,
    );
    if (source.status !== 'active') throw new DataAccessError('not_found');
    qualification?.signal?.throwIfAborted();
    const [promoted] = await tx<
      { checksum: string; size_bytes: number | string }[]
    >`update allrice_storage_objects set state='ready',updated_at=clock_timestamp() where id=${r.file_object_id} and state='pending' returning checksum,size_bytes`;
    if (promoted) {
      const capabilities = referenceReadCapabilities({
        publication: !!source.publication_kind,
        bound: isBound,
        available: true,
        textReady: false,
        definition: r.definition,
        checksum: promoted.checksum,
        sizeBytes: Number(promoted.size_bytes),
      });
      if (capabilities.image || capabilities.archive) {
        // Verified static PNG/JPEG images and ZIP archives need no background
        // text extraction; transition them atomically with object readiness so
        // the text processor does not mark them unsupported.
        await tx`update allrice_knowledge_processing
          set state='ready',failure=null,lease_token=null,lease_until=null,updated_at=clock_timestamp()
          where revision_id=${parsedRevisionId} and state='saved'`;
      }
    }
  });
}

/** Same business-delivery boundary as explicit company publication. Owning a
 * tool log, platform test or subassistant output does not make it shareable. */
async function requireReferenceArtifact(
  tx: Sql,
  context: RequestContext,
  versionId: string,
  lock = true,
) {
  const [candidate] =
    await tx`select session_id from allrice_deliverable_versions
    where id=${versionId} and organization_id=${context.organizationId} and workspace_id=${context.workspaceId} and owner_id=${context.actor.id} and platform_test_run_id is null`;
  if (!candidate?.session_id)
    throw new ReferenceLibraryError('source_unavailable');
  await assertWorkbenchSession(
    tx,
    context,
    candidate.session_id,
    false,
    lock ? 'share' : false,
  );
  // A 4.0 delivery is backed by either the original native Run + capture step
  // or a committed BrandMedia export receipt. The root's birth release and the
  // Run's release can differ after an employee upgrade.
  const [valid] = await readPublicationArtifactEvidence(
    tx,
    context,
    [versionId],
    lock,
  );
  if (!valid || !validPublicationArtifact(valid))
    throw new ReferenceLibraryError('source_unavailable');
  return readArtifact(tx, context, candidate.session_id, versionId);
}

function readPublicationArtifactEvidence(
  tx: Sql,
  context: RequestContext,
  versionIds: readonly string[],
  lock: boolean,
) {
  return tx<
    {
      id: string;
      object_id: string;
      series_id: string;
      session_id: string;
      file_name: string;
      format: string;
      media_type: string;
      size_bytes: number | string;
      checksum: string;
      generation: string;
      account_attributed: boolean;
      native_prompt: unknown;
      native_attempt: unknown;
      brand_media_export_record: unknown;
    }[]
  >`select dv.id,dv.object_id,dv.series_id,dv.session_id,dv.file_name,dv.format,
      o.media_type,o.size_bytes,o.checksum,
      t.execution_generation as generation,b.run_id is not null as account_attributed,
      r.execution_spec as native_prompt,e.payload as native_attempt,
      bcr.response as brand_media_export_record
    from allrice_deliverable_versions dv
    join allrice_storage_objects o on o.id=dv.object_id and o.organization_id=dv.organization_id and o.workspace_id=dv.workspace_id and o.owner_id=dv.owner_id
    join allrice_chat_sessions t on t.id=dv.session_id and t.organization_id=dv.organization_id and t.workspace_id=dv.workspace_id and t.owner_id=dv.owner_id
    left join allrice_workbench_artifacts a on a.version_id=dv.id and a.organization_id=dv.organization_id and a.workspace_id=dv.workspace_id and a.owner_id=dv.owner_id
    left join allrice_runs r on t.execution_generation='4.0' and r.id=a.run_id
      and r.organization_id=dv.organization_id and r.workspace_id=dv.workspace_id
      and r.owner_id=dv.owner_id and r.visibility='private'
    left join allrice_run_events e on e.run_id=r.id and e.organization_id=r.organization_id
      and e.workspace_id=r.workspace_id and e.id::text=a.provenance->>'stepId' and e.event_type='step.started'
    left join allrice_d_entry_business_run_origins b on b.run_id=r.id
    left join lateral (
      select bme.metadata->>'brandMediaExportRequestKey' as request_key,
        bme.metadata->>'brandMediaExportInputDigest' as input_digest
      from allrice_audit_events bme
      where t.execution_generation='4.0'
        and a.version_id is null
        and dv.version=1
        and o.category='exports'
        and o.immutable
        and bme.organization_id=dv.organization_id
        and bme.workspace_id=dv.workspace_id
        and bme.actor_id=dv.owner_id
        and bme.resource_type='storage_object'
        and bme.resource_id=o.id
        and bme.action='artifact.native_delivery.reserve'
        and bme.decision='allowed'
        and bme.reason='brand_media_article_export'
        and bme.occurred_at>=o.created_at - interval '1 minute'
        and bme.occurred_at<=o.created_at + interval '1 minute'
        and bme.metadata->>'brandMediaExportInstanceId'=coalesce(t.employee_instance_id,t.employee_assignment_id)::text
        and bme.metadata->>'brandMediaExportRequestKey' like 'brand-media:%'
      order by bme.occurred_at desc,bme.id desc
      limit 1
    ) bme on true
    left join lateral (
      select bcr.response
      from allrice_brand_content_requests bcr
      where bme.request_key is not null
        and bcr.organization_id=dv.organization_id
        and bcr.workspace_id=dv.workspace_id
        and bcr.owner_id=dv.owner_id
        and bcr.instance_id=coalesce(t.employee_instance_id,t.employee_assignment_id)
        and bcr.request_id=bme.request_key
        and bcr.input_digest=bme.input_digest
        and bcr.authority='user'
        and bcr.response ? 'receipt'
        and bcr.response ? 'frozenSources'
      limit 1
    ) bcr on true
    where dv.id=any(${[...versionIds]}::uuid[]) and dv.organization_id=${context.organizationId} and dv.workspace_id=${context.workspaceId} and dv.owner_id=${context.actor.id}
      and dv.platform_test_run_id is null and o.state='ready' and o.deleted_at is null and (o.retention_until is null or o.retention_until>clock_timestamp())
      and ${businessDeliverablePredicate(tx)}
      and (
        (t.execution_generation='3.x' and exists(
          select 1 from allrice_employee_runs er where er.organization_id=dv.organization_id
            and er.workspace_id=dv.workspace_id and er.owner_id=dv.owner_id
            and er.session_id=dv.session_id and (a.run_id is null or a.run_id=er.run_id)
        ))
        or (t.execution_generation='4.0' and e.id is not null
          and a.kind='file' and a.request_id like 'dsh-delivery:%'
          and a.provenance->>'kind'='tool_result' and a.provenance->>'runId'=r.id::text
          and r.execution_spec->>'threadId'=t.id::text
          and r.execution_spec->>'personId'=t.owner_id::text
          and r.execution_spec->>'employeeInstanceId'=coalesce(t.employee_instance_id,t.employee_assignment_id)::text
          and ((b.run_id is null and t.d_entry_native_root is not null
            and r.execution_spec->>'vmId'=t.d_entry_native_root#>>'{host,binding,vmId}'
            and r.execution_spec->>'rootSessionId'=t.d_entry_native_root->>'nativeSessionId'
            and (r.execution_spec->>'forkedFromNativeSessionId') is not distinct from (t.d_entry_native_root->>'forkedFromNativeSessionId'))
            or ${accountRunRootScope(tx, true)}
          )
        )
        or (t.execution_generation='4.0'
          and a.version_id is null
          and dv.version=1
          and o.category='exports'
          and o.immutable
          and not ${brandMediaAiObject(tx, 'o')}
          and bcr.response is not null
        )
      )
    order by dv.id
    ${lock ? tx`for share of dv,o` : tx``}`;
}

function validPublicationArtifact(
  row: Awaited<ReturnType<typeof readPublicationArtifactEvidence>>[number],
) {
  if (row.generation !== '4.0') return true;
  if (row.brand_media_export_record !== null) {
    return isCommittedBrandMediaExportDeliverable(
      row.brand_media_export_record,
      row,
    );
  }
  return isDEntryNativeDeliveryAttempt(
    row.native_prompt,
    row.native_attempt,
    row.account_attributed,
  );
}

/** Display eligibility for already-authorized originals. The write still
 * checks the current Session, provenance and resource under its own locks. */
export async function readPublishableWorkbenchArtifacts(
  tx: postgres.TransactionSql,
  context: RequestContext,
  versionIds: readonly string[],
) {
  if (!versionIds.length) return new Set<string>();
  const rows = await readPublicationArtifactEvidence(
    tx,
    context,
    versionIds,
    false,
  );
  return new Set(rows.filter(validPublicationArtifact).map((row) => row.id));
}

export async function changeReference(
  contextInput: RequestContext,
  sourceId: string,
  input: unknown,
  qualification?: ReferenceWriteQualification,
) {
  const v = ReferenceActionSchema.parse(input),
    context = scoped(contextInput, v.workspaceId);
  return getDatabase().begin(async (tx) => {
    if (qualification) {
      await readContentPrincipal(context, tx, true);
      await qualification.requireCurrentAccess(tx);
    }
    const { source, legacy } = await referenceSourceAccess(
      context,
      sourceId,
      tx,
      true,
      false,
      v.action === 'retry',
    );
    if (source.publication_kind && v.action !== 'retry')
      throw new ReferenceLibraryError('source_unavailable');
    if (source.ownership.scope !== 'platform' && v.action === 'restore')
      throw new ReferenceLibraryError('source_unavailable');
    const [prior] =
      await tx`select input from allrice_knowledge_reference_actions where source_id=${source.id} and actor_id=${context.actor.id} and request_id=${v.requestId}`;
    if (prior) {
      if (!isDeepStrictEqual(prior.input, v))
        throw new ReferenceLibraryError('request_conflict');
      return { sourceId: source.id };
    }
    const [r] = await tx`select r.id,r.revision,o.media_type,o.size_bytes
      from allrice_knowledge_revisions r left join allrice_storage_objects o on o.id=r.file_object_id
      where r.knowledge_source_id=${source.id}
      and (${!legacy} or r.revision=${v.expectedRevision}) order by r.revision desc limit 1`;
    if (!r || r.revision !== v.expectedRevision)
      throw new ReferenceLibraryError('version_conflict');
    qualification?.signal?.throwIfAborted();
    if (v.action === 'retry') {
      if (source.status !== 'active') throw new DataAccessError('not_found');
      if (legacy) await assertLegacyReferenceRevision(tx, r.id, legacy.id);
      const retryUnsupported =
        r.size_bytes !== null &&
        isIndexableReferenceSource({
          mediaType: r.media_type ?? '',
          sizeBytes: Number(r.size_bytes),
        });
      const rows =
        await tx`update allrice_knowledge_processing set state='saved',attempts=0,failure=null,updated_at=clock_timestamp()
        where revision_id=${r.id} and (state='failed' or (state='unsupported' and ${retryUnsupported})) returning revision_id`;
      // A failed derived-text backfill never withdrew the old ready reference.
      // Explicit retry releases only that failure, keeping publication and pins.
      if (!rows.length)
        await tx`update allrice_knowledge_processing p set attempts=0,failure=null,
          lease_token=null,lease_until=null,updated_at=clock_timestamp()
          where p.revision_id=${r.id} and p.state='ready' and p.failure is not null
            and (p.lease_token is null or p.lease_until<clock_timestamp())
            and exists(select 1 from allrice_knowledge_documents d
              where d.knowledge_revision_id=p.revision_id and d.full_text is null)`;
      if (!rows.length) {
        const [p] =
          await tx`select state from allrice_knowledge_processing where revision_id=${r.id}`;
        if (p?.state !== 'saved' && p?.state !== 'ready')
          throw new ReferenceLibraryError('processing_busy');
      }
    } else {
      await tx`update allrice_knowledge_sources set status=${v.action === 'archive' ? 'archived' : 'active'},updated_at=clock_timestamp() where id=${source.id}`;
    }
    await tx`insert into allrice_knowledge_reference_actions(source_id,actor_id,request_id,input) values(${source.id},${context.actor.id},${v.requestId},${tx.json(v)})`;
    await tx`insert into allrice_audit_events(organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id)
      values (${context.organizationId},${v.workspaceId},${context.actor.id},${'knowledge.reference.' + v.action},'knowledge_source',${source.id},'allowed','current_content_maintenance',${context.requestId})`;
    return { sourceId: source.id };
  });
}

export async function referenceLibraryOptions(
  contextInput: RequestContext,
  workspaceId: string,
) {
  const context = scoped(contextInput, workspaceId),
    principal = await readContentPrincipal(context);
  if (!principal) throw new DataAccessError('authorization_denied');
  const departments =
    await getDatabase()`select id,name from allrice_departments where organization_id=${context.organizationId} and archived_at is null
    and (${principal.maintenanceLevel === 'company'} or id=${principal.departmentId}) order by name,id`;
  return {
    workspaceId,
    platformMaintainer: await platformReferenceMaintainer(
      context,
      getDatabase(),
    ),
    maintenanceLevel: principal.maintenanceLevel,
    writable: principal.writable,
    departmentId: principal.departmentId,
    departments: Array.from(departments),
  };
}

async function validatePublicationAudience(
  context: RequestContext,
  audience: ReferenceAudience,
  tx: postgres.TransactionSql,
) {
  if (audience.scope !== 'departments') return;
  const rows = await tx`select id from allrice_departments
    where organization_id=${context.organizationId} and id in ${tx(audience.departmentIds)}
      and archived_at is null order by id for share`;
  if (rows.length !== audience.departmentIds.length)
    throw new DataAccessError('authorization_denied');
}

/** Publish requires the owner's business file, not a readable shared copy,
 * reference snapshot, tool log or platform test. No original ACL is inherited. */
async function requirePublicationFile(
  context: RequestContext,
  objectId: string,
  tx: Sql,
  lock = true,
) {
  const { readWorkbenchFile } = await import('./workbench-files.ts');
  const file = await readWorkbenchFile(context, objectId, tx).catch(
    (error: unknown) => {
      if (
        error instanceof DataAccessError &&
        (error.code === 'not_found' || error.code === 'authorization_denied')
      )
        throw new ReferenceLibraryError('source_unavailable');
      throw error;
    },
  );
  if (
    file.object.ownerId !== context.actor.id ||
    file.object.organizationId !== context.organizationId ||
    file.object.workspaceId !== context.workspaceId ||
    file.row.source_id ||
    file.row.legacy_company_asset_id
  )
    throw new ReferenceLibraryError('source_unavailable');
  if (file.row.artifact_id) {
    await requireReferenceArtifact(tx, context, file.row.artifact_id, lock);
  } else {
    const [upload] = await tx`with ${personalWorkbenchOrigins(tx, {
      organizationId: context.organizationId,
      workspaceId: context.workspaceId!,
      ownerId: context.actor.id,
    })} select o.id from allrice_storage_objects o join origins candidate on candidate.id=o.id
      where o.id=${objectId} and candidate.category='upload' ${lock ? tx`for share of o` : tx``}`;
    if (!upload) throw new ReferenceLibraryError('source_unavailable');
  }
  return file;
}

/** The only new publication command for both uploads and exact owned files.
 * Transactions reserve/recheck identity; all storage I/O remains outside locks. */
export async function publishReference(
  contextInput: RequestContext,
  input: unknown,
  storage: StoragePort,
  options?: {
    namePolicy: 'independent-material';
    source?:
      | AuthorizedDeliverableResource
      | ((signal: AbortSignal) => Promise<AuthorizedDeliverableResource>);
    signal?: AbortSignal;
    requireCurrentAccess?: (
      transaction?: postgres.TransactionSql,
    ) => Promise<void>;
  },
) {
  const v = ReferencePublishInputSchema.parse(input);
  const parameters = { purpose: v.purpose, audience: v.audience };
  const description = parameters.purpose || '企业资料';
  const context = scoped(contextInput, v.workspaceId);
  const current = async (transaction?: postgres.TransactionSql) => {
    options?.signal?.throwIfAborted();
    await options?.requireCurrentAccess?.(transaction);
    options?.signal?.throwIfAborted();
  };
  const qualification = options?.requireCurrentAccess
    ? { signal: options.signal, requireCurrentAccess: current }
    : undefined;
  await current();
  let bytes: Buffer | undefined;
  if (v.origin === 'upload') {
    if (
      !/^[A-Za-z0-9+/]*={0,2}$/.test(v.contentBase64) ||
      v.contentBase64.length % 4
    )
      throw new ReferenceLibraryError('invalid_content');
    bytes = Buffer.from(v.contentBase64, 'base64');
    if (!bytes.length || bytes.length > REFERENCE_UPLOAD_MAX_BYTES)
      throw new ReferenceLibraryError('invalid_content');
  }
  let imageFacts = bytes ? inspectReferenceImage(bytes) : null;
  let archiveFacts = bytes ? await inspectReferenceArchive(bytes) : null;
  let requestInput: postgres.JSONValue;
  if (v.origin === 'upload') {
    const { contentBase64, ...metadata } = v;
    requestInput = {
      ...metadata,
      checksum:
        'sha256:' +
        createHash('sha256')
          .update(Buffer.from(contentBase64, 'base64'))
          .digest('hex'),
      sizeBytes: bytes!.length,
    };
  } else requestInput = v;
  type PublicationFile = Awaited<ReturnType<typeof requirePublicationFile>>;
  async function reserve(original?: PublicationFile) {
    return getDatabase().begin(async (tx) => {
      await lockWorkspaceStorageQuota(
        tx,
        context.organizationId,
        v.workspaceId,
      );
      const principal = await readContentPrincipal(context, tx, true);
      if (!principal?.writable)
        throw new DataAccessError('authorization_denied');
      await qualification?.requireCurrentAccess(tx);
      await lockReferenceRequest(tx, context, v.requestId);
      const operation = v.origin === 'file' ? 'artifact' : 'upload';
      const prior = await findReferenceRequest(
        tx,
        context,
        v.requestId,
        operation,
        requestInput,
      );
      if (v.origin === 'file')
        await tx`select pg_advisory_xact_lock(hashtextextended(${context.organizationId + ':publication:' + context.actor.id + ':' + v.objectId},0))`;
      const [canonical] =
        !prior && v.origin === 'file'
          ? await tx`select r.id from allrice_knowledge_sources s
        join allrice_knowledge_revisions r on r.knowledge_source_id=s.id
        where s.organization_id=${context.organizationId} and s.workspace_id=${v.workspaceId}
          and s.created_by=${context.actor.id} and s.publication_origin_object_id=${v.objectId}
          and s.publication_kind='file' and s.status='active'`
          : [];
      const savedId = prior ?? canonical?.id;
      if (savedId) {
        const [saved] =
          await tx`select r.id,r.knowledge_source_id,r.file_object_id,r.request_input,
          s.status,s.created_by,s.publication_kind from allrice_knowledge_revisions r
          join allrice_knowledge_sources s on s.id=r.knowledge_source_id
          where r.id=${savedId} and s.organization_id=${context.organizationId} and s.workspace_id=${v.workspaceId}
            and s.created_by=${context.actor.id} and s.publication_kind is not null for share of s`;
        if (!saved) throw new ReferenceLibraryError('request_conflict');
        const policy = await readPublicationPolicy(
          saved.knowledge_source_id,
          tx,
          true,
        );
        if (!policy) throw new ReferenceLibraryError('source_unavailable');
        if (
          !prior &&
          !isDeepStrictEqual(
            {
              purpose: saved.request_input?.purpose,
              audience: publicationAudience(policy),
            },
            parameters,
          )
        )
          throw new ReferenceLibraryError('request_conflict');
        if (!prior)
          await recordReferenceRequest(
            tx,
            context,
            v.requestId,
            operation,
            requestInput,
            saved.id,
          );
        // A receipt replay is not another publication. Even after revoke it
        // returns the original IDs without reading bytes or restoring access.
        if (saved.status !== 'active')
          return {
            reservation: {
              sourceId: saved.knowledge_source_id as string,
              revisionId: saved.id as string,
              object: null,
              alreadyReady: true,
            },
            file: null,
          };
        const reservation = await readReferenceReservation(
          tx,
          context,
          saved.id,
        );
        if (reservation.alreadyReady || v.origin === 'upload' || !original)
          return { reservation, file: null };
        const file = await requirePublicationFile(context, v.objectId, tx);
        if (
          file.object.checksum !== reservation.object.checksum ||
          file.object.checksum !== original.object.checksum ||
          file.object.sizeBytes !== bytes?.length
        )
          throw new ReferenceLibraryError('source_unavailable');
        return { reservation, file };
      }
      await validatePublicationAudience(context, v.audience, tx);
      const file =
        v.origin === 'file'
          ? await requirePublicationFile(context, v.objectId, tx)
          : null;
      if (file && !original) return { reservation: null, file };
      if (
        file &&
        (!original ||
          file.object.checksum !== original.object.checksum ||
          file.object.id !== original.object.id ||
          file.object.sizeBytes !== bytes?.length)
      )
        throw new ReferenceLibraryError('source_unavailable');
      if (!bytes) throw new ReferenceLibraryError('invalid_content');
      const fileName =
        v.origin === 'upload'
          ? options
            ? await independentReferenceFileName(tx, context, v.fileName)
            : v.fileName
          : DeliverableVersionSchema.shape.fileName.parse(file!.row.file_name);
      const mediaType =
        v.origin === 'upload' ? v.mediaType : file!.object.mediaType;
      const checksum =
        `sha256:${createHash('sha256').update(bytes).digest('hex')}` as StorageObject['checksum'];
      const reservation = await reserveReferenceFile(
        tx,
        context,
        {
          workspaceId: v.workspaceId,
          requestId: v.requestId,
          scope: 'personal',
          fileName,
          purpose: v.purpose,
          mediaType,
        },
        {
          scope: 'personal',
          organizationId: context.organizationId,
          ownerId: context.actor.id,
        },
        checksum,
        bytes.length,
        requestInput,
        undefined,
        {
          kind: v.origin,
          imageFacts,
          archiveFacts,
          originObjectId: v.origin === 'file' ? v.objectId : null,
          description,
        },
      );
      await tx`insert into allrice_workbench_file_policies
        (object_id,organization_id,workspace_id,owner_id,file_name,scope,department_ids,reference_source_id,reference_enabled)
        values(${reservation.object.id},${context.organizationId},${v.workspaceId},${context.actor.id},${fileName},
          ${v.audience.scope},${v.audience.departmentIds},${reservation.sourceId},true)`;
      await recordReferenceRequest(
        tx,
        context,
        v.requestId,
        operation,
        requestInput,
        reservation.revisionId,
      );
      return { reservation, file };
    });
  }
  let prepared = await reserve();
  await current();
  if (!prepared.reservation?.alreadyReady) {
    if (v.origin === 'file') {
      // An ambiguous put acknowledgement may have left a complete immutable
      // copy. Verify that copy and finish its original reservation, even if
      // the independent original has since disappeared. No new bytes/ACL are
      // taken from the original on this recovery path.
      if (
        prepared.reservation?.object &&
        (await storage.exists(prepared.reservation.object))
      ) {
        if (options?.signal) {
          const object = prepared.reservation.object;
          const open = createAuthorizedFileResource({
            signal: options.signal,
            checksum: object.checksum,
            sizeBytes: object.sizeBytes,
            recheck: () => current(),
            openSource: () => storage.get(object),
            changed: () => new ReferenceLibraryError('source_unavailable'),
          });
          await new Response(await open(options.signal)).arrayBuffer();
          await current();
        } else
          await readArtifactBytes(
            storage,
            prepared.reservation.object,
            50 * 1024 * 1024,
          );
        await completeReferenceUpload(
          context,
          v.workspaceId,
          prepared.reservation.revisionId,
          qualification,
        );
        return {
          sourceId: prepared.reservation.sourceId,
          revisionId: prepared.reservation.revisionId,
        };
      }
      const original =
        prepared.file ??
        (await getDatabase().begin(async (tx) => {
          const principal = await readContentPrincipal(context, tx, true);
          if (!principal?.writable)
            throw new DataAccessError('authorization_denied');
          return requirePublicationFile(context, v.objectId, tx);
        }));
      if (options?.source && options.signal) {
        const source =
          typeof options.source === 'function'
            ? await options.source(options.signal)
            : options.source;
        if (
          source.source.objectId !== original.object.id ||
          source.source.checksum !== original.object.checksum ||
          source.sizeBytes !== original.object.sizeBytes ||
          original.object.sizeBytes > 50 * 1024 * 1024
        )
          throw new ReferenceLibraryError('source_unavailable');
        bytes = Buffer.from(
          await new Response(await source.open(options.signal)).arrayBuffer(),
        );
      } else
        bytes = await readArtifactBytes(
          storage,
          original.object,
          50 * 1024 * 1024,
        );
      await current();
      imageFacts = inspectReferenceImage(bytes);
      archiveFacts = await inspectReferenceArchive(bytes);
      prepared = await reserve(original);
      await current();
    }
    if (!prepared.reservation)
      throw new Error('Publication reservation missing');
    if (!prepared.reservation.alreadyReady && prepared.reservation.object) {
      await storage.put(
        prepared.reservation.object,
        new Blob([new Uint8Array(bytes!)]).stream(),
      );
      await current();
      await completeReferenceUpload(
        context,
        v.workspaceId,
        prepared.reservation.revisionId,
        qualification,
      );
    }
  }
  if (!prepared.reservation) throw new Error('Publication reservation missing');
  return {
    sourceId: prepared.reservation.sourceId,
    revisionId: prepared.reservation.revisionId,
  };
}

export async function changeReferencePublication(
  contextInput: RequestContext,
  sourceId: string,
  input: unknown,
  qualification?: ReferenceWriteQualification,
) {
  const v = ReferencePublicationActionSchema.parse(input);
  const context = scoped(contextInput, v.workspaceId);
  return getDatabase().begin(async (tx) => {
    const principal = await readContentPrincipal(context, tx, true);
    if (!principal?.writable) throw new DataAccessError('authorization_denied');
    await qualification?.requireCurrentAccess(tx);
    const [source] = await tx<
      SourceRow[]
    >`select * from allrice_knowledge_sources
      where id=${UuidSchema.parse(sourceId)} and organization_id=${context.organizationId}
        and created_by=${context.actor.id}
        and publication_kind is not null for update`;
    if (!source) throw new DataAccessError('not_found');
    const [prior] =
      await tx`select input from allrice_knowledge_reference_actions
      where source_id=${source.id} and actor_id=${context.actor.id} and request_id=${v.requestId}`;
    if (prior) {
      if (!isDeepStrictEqual(prior.input, v))
        throw new ReferenceLibraryError('request_conflict');
      return { sourceId: source.id };
    }
    if (source.status !== 'active') throw new DataAccessError('not_found');
    const policy = await readPublicationPolicy(source.id, tx);
    if (!policy || policy.revision !== v.expectedRevision)
      throw new ReferenceLibraryError('version_conflict');
    qualification?.signal?.throwIfAborted();
    if (v.action === 'audience' || v.action === 'edit') {
      await validatePublicationAudience(context, v.audience, tx);
      await tx`update allrice_workbench_file_policies
        set scope=${v.audience.scope},department_ids=${v.audience.departmentIds},revision=revision+1,updated_at=clock_timestamp()
        where object_id=${policy.object_id}`;
      if (v.action === 'edit')
        await tx`update allrice_knowledge_sources set description=${v.purpose},updated_at=clock_timestamp() where id=${source.id}`;
      else
        await tx`update allrice_knowledge_sources set updated_at=clock_timestamp() where id=${source.id}`;
    } else {
      if ((v.action === 'delete') !== (source.publication_kind === 'upload'))
        throw new ReferenceLibraryError('source_unavailable');
      await tx`update allrice_knowledge_sources set status='archived',updated_at=clock_timestamp() where id=${source.id}`;
      await tx`update allrice_storage_access_grants set revoked_at=clock_timestamp()
        where object_id=${policy.object_id} and revoked_at is null`;
    }
    await tx`insert into allrice_knowledge_reference_actions(source_id,actor_id,request_id,input)
      values(${source.id},${context.actor.id},${v.requestId},${tx.json(v)})`;
    await tx`insert into allrice_audit_events(organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id)
      values(${context.organizationId},${source.workspace_id},${context.actor.id},${'knowledge.publication.' + v.action},
        'knowledge_source',${source.id},'allowed','current_publication_owner',${context.requestId})`;
    return { sourceId: source.id };
  });
}

export async function referencePublicationOptions(
  context: RequestContext,
  workspaceId: string,
) {
  const qualified = scoped(context, workspaceId);
  const sql = getDatabase();
  const principal = await readContentPrincipal(qualified, sql);
  if (!principal) throw new DataAccessError('authorization_denied');
  return projectPublicationOptions(qualified, principal, sql);
}

/** The directory supplies the principal from its final authorization gate. */
export async function projectPublicationOptions(
  context: ContentIdentity,
  principal: ContentPrincipal,
  sql: Sql,
) {
  const departments = await sql`select id,name from allrice_departments
    where organization_id=${context.organizationId} and archived_at is null order by name,id`;
  return {
    workspaceId: context.workspaceId!,
    platformMaintainer: await platformReferenceMaintainer(context, sql),
    maintenanceLevel: principal.maintenanceLevel,
    writable: principal.writable,
    departmentId: principal.departmentId,
    departments: Array.from(departments),
  };
}

export async function listReferencePublications(
  context: ContentIdentity,
  workspaceId: string,
  sourceId?: string,
) {
  return (await listReferenceRevisions(context, workspaceId, sourceId)).filter(
    (reference) => reference.publication && reference.status === 'active',
  );
}
