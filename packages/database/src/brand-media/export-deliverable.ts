import { createHash, randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import {
  BrandMediaAiTicketSchema,
  BrandMediaExportInputSchema,
  BrandMediaExportReceiptSchema,
  BrandMediaExportResultSchema,
  ContentOwnershipSchema,
  DEntryIdentitySchema,
  brandMediaRelease,
  makeObjectKey,
  platformFileMaximumBytes,
  sameDEntryIdentity,
  selectDEntryGeneration,
  type BrandMediaArticle,
  type BrandMediaExportReceipt,
  type BrandMediaExportResult,
  type BrandMediaExportedDeliverable,
  type ContentPrincipal,
  type StorageObject,
  type StoragePort,
} from '@allrice/contracts';
import { getDatabase } from '../core/client.ts';
import { lockWorkspaceStorageQuota } from '../core/storage-quota.ts';
import { DataAccessError } from '../data.ts';
import { readContentPrincipal } from '../content-maintenance.ts';
import { isPlatformAdmin } from '../platform-authority.ts';
import { requireEmployeePanelsAccess } from '../employee-panels-access.ts';
import { getEmployeeInstance } from '../employees/employee-instances.ts';
import { readDEntryReleasePolicy } from '../d-entry-release-policy.ts';
import {
  EmployeeModuleError,
  requireEmployeeModuleBinding,
} from '../employees/employee-module-bindings.ts';
import { employeeAccessTransaction } from '../employees/employee-access-cancellation.ts';
import {
  BrandContentError,
  brandContentDigest,
} from '../brand-content/rules.ts';
import type { BrandContentIdentity } from '../brand-content/types.ts';
import {
  projectReferenceReadCapabilities,
  readDeliverableReferenceRevisions,
} from '../reference-library.ts';
import { ReferenceRuntimeError } from '../reference-runtime.ts';
import { ArtifactReviewError, readArtifactBytes } from '../artifact-review.ts';
import { readWorkbenchFilePolicies } from '../workbench-file-access.ts';
import { personalWorkbenchOrigins } from '../workbench-file-personal.ts';
import { availableWorkbenchFileName } from '../workbench-file-name.ts';
import { writeDEntryToolStorage } from '../d-entry-tool-storage.ts';
import { RuntimePolicyError } from '../runtime-policy-digest.ts';
import {
  brandMediaAiDeliveryPattern,
  brandMediaAiDeliveryPrefix,
} from './account-root.ts';
import { readBrandMediaSourceDeadline } from './delivery-access.ts';
import { BrandMediaError, brandMediaFail as fail } from './errors.ts';
import { readArticle, readTopic, type BrandMediaScope } from './repository.ts';
import type { DEntryBrandMediaAccess } from './server-wiring.ts';

type Tx = postgres.TransactionSql;
type Db = ReturnType<typeof getDatabase>;

type ImageFormat = 'png' | 'jpeg' | 'webp';
type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp';

type SourceFileRequirement = {
  objectId: string;
  checksum: string;
  versionId?: string;
  mustBeUpload: boolean;
  mustBeImage: boolean;
  mustAllowWebp: boolean;
};

type SourceStorageRow = {
  id: string;
  organization_id: string;
  workspace_id: string;
  owner_id: string;
  object_key: string;
  category: string;
  media_type: string;
  size_bytes: number | string;
  checksum: string;
  immutable: boolean;
  retention_until: Date | null;
  deleted_at: Date | null;
};

type PlannedExportItem = {
  slot: string;
  role: 'article' | 'cover' | 'image';
  requestedFileName: string;
  format: 'markdown' | ImageFormat;
  mediaType: 'text/markdown' | ImageMediaType;
  bytes: Uint8Array;
  object: StorageObject;
};

const sha256Hex = (data: string | Uint8Array) =>
  createHash('sha256').update(data).digest('hex');

const sha256Checksum = (data: string | Uint8Array): StorageObject['checksum'] =>
  `sha256:${sha256Hex(data)}`;

function deterministicExportObjectId(
  scope: BrandMediaScope,
  requestId: string,
  slot: string,
) {
  const hash = sha256Hex(
    JSON.stringify([
      'brand-media-export',
      scope.organizationId,
      scope.workspaceId,
      scope.ownerId,
      scope.instanceId,
      requestId,
      slot,
    ]),
  );
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/** Clean an article title into a safe cross-platform filename stem without
 * splitting surrogate pairs or allowing path traversal/dotfile names. */
export function sanitizeBrandMediaExportStem(title: string): string {
  let stripped = '';
  for (const point of title) {
    const code = point.codePointAt(0) ?? 0;
    stripped += code < 0x20 || code === 0x7f ? ' ' : point;
  }
  const cleaned = stripped
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  let stem = '';
  for (const point of cleaned) {
    if (stem.length + point.length > 180) break;
    stem += point;
  }
  stem = stem.replace(/^[.\s]+|[.\s]+$/g, '');
  return stem || '品牌自媒体稿件';
}

function imageFormatInfo(mediaType: string): {
  ext: 'png' | 'jpg' | 'webp';
  format: ImageFormat;
  mediaType: ImageMediaType;
} {
  if (mediaType === 'image/png')
    return { ext: 'png', format: 'png', mediaType: 'image/png' };
  if (mediaType === 'image/jpeg')
    return { ext: 'jpg', format: 'jpeg', mediaType: 'image/jpeg' };
  if (mediaType === 'image/webp')
    return { ext: 'webp', format: 'webp', mediaType: 'image/webp' };
  fail('source_reference_invalid');
}

function formatScheduleLabel(schedule: {
  plannedAt: string;
  timezone: string;
}) {
  const formatted = new Intl.DateTimeFormat('zh-CN', {
    timeZone: schedule.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(schedule.plannedAt));
  return `${formatted}（${schedule.timezone}）`;
}

/** Deterministic Markdown export layout. Pure function of article metadata,
 * body text and image inventory so retries produce identical checksums. */
export function renderBrandMediaExportMarkdown(
  article: BrandMediaArticle,
  rawBody: string,
  imageEntries: readonly {
    fileName: string;
    role: 'cover' | 'image';
    source: 'uploaded' | 'generated';
  }[],
): string {
  const normalized = rawBody.replace(/\r\n?/g, '\n').trim();
  if (!normalized) fail('body_required');
  const titleHeading = `# ${article.title}`;
  let bodyContent = normalized;
  if (
    bodyContent === titleHeading ||
    bodyContent.startsWith(`${titleHeading}\n`)
  ) {
    bodyContent = bodyContent.slice(titleHeading.length).trimStart();
  }
  const meta: string[] = [
    `- 状态：${article.publication.state === 'published' ? '已发布' : '已排期'}`,
  ];
  if (article.publication.schedule) {
    meta.push(
      `- 排期时间：${formatScheduleLabel(article.publication.schedule)}`,
    );
  }
  if (article.publication.state === 'published') {
    if (article.publication.links.wechat)
      meta.push(`- 微信公众号：${article.publication.links.wechat}`);
    if (article.publication.links.xiaohongshu)
      meta.push(`- 小红书：${article.publication.links.xiaohongshu}`);
  }
  const sections: string[] = [titleHeading, meta.join('\n'), '---'];
  if (bodyContent) sections.push(bodyContent);
  if (imageEntries.length > 0) {
    const lines = imageEntries.map((entry, index) => {
      const label = entry.role === 'cover' ? '封面图' : `配图 ${index}`;
      const origin = entry.source === 'generated' ? 'AI 生成' : '用户上传';
      return `${index + 1}. ${label}：\`${entry.fileName}\`（${origin}）`;
    });
    sections.push(
      `## 关联配图\n\n以下配图已随本文同步导出至当前对话「交付成果」与个人文件台（共 ${imageEntries.length} 张；若存在同名文件将自动编号）：\n\n${lines.join('\n')}`,
    );
  }
  return sections.join('\n\n') + '\n';
}

function toStorageObject(row: SourceStorageRow): StorageObject {
  return {
    id: row.id,
    organizationId: row.organization_id,
    workspaceId: row.workspace_id,
    ownerId: row.owner_id,
    key: row.object_key as StorageObject['key'],
    checksum: row.checksum as StorageObject['checksum'],
    mediaType: row.media_type,
    sizeBytes: Number(row.size_bytes),
    immutable: row.immutable,
    retentionUntil: row.retention_until?.toISOString() ?? null,
    deletedAt: row.deleted_at?.toISOString() ?? null,
  };
}

async function readLoginDeadline(tx: Tx, context: BrandContentIdentity) {
  const checkedAt = performance.now();
  const [login] = await tx<{ ms: number }[]>`select
    extract(epoch from (expires_at - clock_timestamp()))::float8 * 1000 as ms
    from allrice_sessions where id=${context.sessionId ?? null}
      and user_id=${context.actor.id} and revoked_at is null`;
  if (!login) throw new DataAccessError('authentication_required');
  return () => {
    if (performance.now() >= checkedAt + login.ms)
      throw new DataAccessError('authentication_required');
  };
}

/** Single-pass per-transaction authorization without duplicate principal or
 * instance lookups. Preserves the exact lock order: principal -> employee -> thread -> binding. */
async function authorizeExportAccess(
  tx: Tx,
  context: BrandContentIdentity,
  input: { workspaceId: string; instanceId: string },
  access: DEntryBrandMediaAccess,
  lock: boolean,
) {
  access.signal.throwIfAborted();
  if (
    context.actor.type !== 'user' ||
    !context.sessionId ||
    !access.identity.threadId ||
    (context.workspaceId && context.workspaceId !== input.workspaceId)
  ) {
    throw new BrandContentError('authority_denied');
  }
  const scoped = { ...context, workspaceId: input.workspaceId };
  const principal = await readContentPrincipal(scoped, tx, lock);
  if (!principal?.writable) throw new BrandContentError('authority_denied');
  if (await isPlatformAdmin(scoped, tx))
    throw new DataAccessError('authorization_denied');
  const scope: BrandMediaScope = {
    organizationId: context.organizationId,
    workspaceId: input.workspaceId,
    ownerId: context.actor.id,
    instanceId: input.instanceId,
  };
  if (lock) {
    const current = await requireEmployeePanelsAccess(
      { ...scoped, sessionId: context.sessionId },
      {
        workspaceId: scope.workspaceId,
        employeeInstanceId: scope.instanceId,
        threadId: access.identity.threadId,
      },
      tx,
      { activeThread: true },
    );
    if (!sameDEntryIdentity(current, access.identity))
      throw new DataAccessError('authorization_denied');
  } else {
    const employee = await getEmployeeInstance(scoped, scope.instanceId, tx);
    const [active] = await tx`
      select s.id from allrice_chat_sessions s
      join allrice_employee_assignments a on a.id=${employee.assignmentId}
        and a.organization_id=s.organization_id and a.workspace_id=s.workspace_id
        and a.user_id=s.owner_id and a.active
      where s.id=${access.identity.threadId}
        and s.organization_id=${scope.organizationId}
        and s.workspace_id=${scope.workspaceId}
        and s.owner_id=${scope.ownerId}
        and coalesce(s.employee_instance_id, s.employee_assignment_id)=${employee.id}
        and s.execution_generation='4.0' and s.archived_at is null`;
    const live = DEntryIdentitySchema.parse({
      organizationId: employee.organizationId,
      workspaceId: employee.workspaceId,
      personId: employee.ownerId,
      employeeInstanceId: employee.id,
      employeeRevision: employee.revision,
      employeeVersionId: employee.source.employeeVersionId,
      threadId: access.identity.threadId,
    });
    if (
      !active ||
      !sameDEntryIdentity(live, access.identity) ||
      selectDEntryGeneration(await readDEntryReleasePolicy(tx), live) !== '4.0'
    ) {
      throw new DataAccessError('authorization_denied');
    }
  }
  await requireEmployeeModuleBinding(
    tx,
    scope,
    brandMediaRelease,
    access.bindingRevision,
    lock,
  );
  const assertLogin = await readLoginDeadline(tx, context);
  access.signal.throwIfAborted();
  return { scope, principal, assertLogin };
}

function mergeFileRequirement(
  map: Map<string, SourceFileRequirement>,
  req: SourceFileRequirement,
) {
  const existing = map.get(req.objectId);
  if (!existing) {
    map.set(req.objectId, { ...req });
    return;
  }
  if (existing.checksum !== req.checksum) fail('source_changed');
  if (
    existing.versionId &&
    req.versionId &&
    existing.versionId !== req.versionId
  )
    fail('source_reference_invalid');
  existing.versionId ??= req.versionId;
  existing.mustBeUpload ||= req.mustBeUpload;
  existing.mustBeImage ||= req.mustBeImage;
  existing.mustAllowWebp &&= req.mustAllowWebp;
}

/** O(1) SQL batch source authorization for article export.
 * Enforces every ACL, policy, version, session, image-operation, knowledge
 * reference and recursive brand-media:ai-delivery source check fail-closed. */
async function assertExportArticleSources(
  tx: Tx,
  context: BrandContentIdentity,
  principal: ContentPrincipal,
  scope: BrandMediaScope,
  article: BrandMediaArticle,
  lock: boolean,
) {
  if (!article.body) fail('body_required');
  const topic = await readTopic(tx, scope, article.topicId, false);
  const allObjects = new Map<string, StorageObject>();
  const checkedFiles = new Map<string, SourceFileRequirement>();
  const checkedRefKeys = new Set<string>();
  const visitedAiRuns = new Set<string>();
  const deadlineObjects = new Set<string>();
  const deadlineRevisions = new Set<string>();

  let pendingFiles = new Map<string, SourceFileRequirement>();
  let pendingRefs = new Map<string, { sourceId: string; revisionId: string }>();

  const enqueueFile = (req: SourceFileRequirement) => {
    const prior = checkedFiles.get(req.objectId);
    if (prior) {
      if (prior.checksum !== req.checksum) fail('source_changed');
      if (prior.versionId && req.versionId && prior.versionId !== req.versionId)
        fail('source_reference_invalid');
      const needsStricterCheck =
        (req.versionId && !prior.versionId) ||
        (req.mustBeUpload && !prior.mustBeUpload) ||
        (req.mustBeImage && !prior.mustBeImage) ||
        (!req.mustAllowWebp && prior.mustAllowWebp);
      if (!needsStricterCheck) return;
      mergeFileRequirement(pendingFiles, {
        objectId: req.objectId,
        checksum: prior.checksum,
        versionId: prior.versionId ?? req.versionId,
        mustBeUpload: prior.mustBeUpload || req.mustBeUpload,
        mustBeImage: prior.mustBeImage || req.mustBeImage,
        mustAllowWebp: prior.mustAllowWebp && req.mustAllowWebp,
      });
      return;
    }
    mergeFileRequirement(pendingFiles, req);
  };

  const queueRefPin = (pin: BrandMediaArticle['references'][number]) => {
    if (pin.origin === 'reference') {
      const key = `${pin.sourceId}:${pin.revisionId}`;
      if (!checkedRefKeys.has(key))
        pendingRefs.set(pin.revisionId, {
          sourceId: pin.sourceId,
          revisionId: pin.revisionId,
        });
    } else if (pin.origin === 'upload') {
      enqueueFile({
        objectId: pin.file.objectId,
        checksum: pin.file.checksum,
        mustBeUpload: true,
        mustBeImage: false,
        mustAllowWebp: true,
      });
    } else {
      enqueueFile({
        objectId: pin.file.objectId,
        versionId: pin.file.versionId,
        checksum: pin.file.checksum,
        mustBeUpload: false,
        mustBeImage: false,
        mustAllowWebp: true,
      });
    }
  };

  enqueueFile({
    objectId: article.body.objectId,
    versionId: article.body.versionId,
    checksum: article.body.checksum,
    mustBeUpload: false,
    mustBeImage: false,
    mustAllowWebp: true,
  });
  for (const image of article.images) {
    if ('origin' in image) {
      enqueueFile({
        objectId: image.file.objectId,
        checksum: image.file.checksum,
        mustBeUpload: true,
        mustBeImage: true,
        mustAllowWebp: false,
      });
    } else {
      enqueueFile({
        objectId: image.file.objectId,
        versionId: image.file.versionId,
        checksum: image.file.checksum,
        mustBeUpload: false,
        mustBeImage: true,
        mustAllowWebp: true,
      });
    }
  }
  for (const pin of [...article.references, ...topic.references])
    queueRefPin(pin);

  const maxWaves = 8;
  for (
    let wave = 0;
    wave < maxWaves && (pendingFiles.size > 0 || pendingRefs.size > 0);
    wave++
  ) {
    const waveFiles = pendingFiles;
    const waveRefs = pendingRefs;
    pendingFiles = new Map();
    pendingRefs = new Map();

    // 1. Batch verify knowledge references in this wave (O(1) SQL).
    if (waveRefs.size > 0) {
      const refIds = [...waveRefs.keys()];
      for (const revisionId of refIds) deadlineRevisions.add(revisionId);
      const locators = await tx<
        { id: string; source_id: string; publication: boolean }[]
      >`
        select r.id, s.id as source_id, s.publication_kind is not null as publication
        from allrice_knowledge_revisions r
        join allrice_knowledge_sources s on s.id=r.knowledge_source_id
        where r.id=any(${refIds}::uuid[]) and r.file_object_id is not null and r.status='published'
          and (s.organization_id=${scope.organizationId}
            or (s.publication_kind is null and s.ownership->>'scope'='platform'))`;
      const locatorById = new Map(locators.map((row) => [row.id, row]));
      for (const [revisionId, expected] of waveRefs) {
        const found = locatorById.get(revisionId);
        if (!found) fail('source_unavailable');
        if (found.source_id !== expected.sourceId)
          fail('source_reference_invalid');
      }
      const sourceIds = [
        ...new Set(locators.map(({ source_id }) => source_id)),
      ];
      if (lock) {
        await tx`select a.id from allrice_company_assets a
          join allrice_company_asset_publications p on a.id=p.asset_id
          join allrice_knowledge_revisions r on r.legacy_company_revision_id=p.revision_id
            and r.legacy_company_asset_id=a.id
          where r.id=any(${refIds}::uuid[]) order by a.id for share of a,p`;
        const origins = await tx<{ id: string }[]>`
          select origin_object_id as id from allrice_workbench_reference_bindings
            where source_id=any(${sourceIds}::uuid[]) and organization_id=${scope.organizationId}
          union
          select v.object_id from allrice_knowledge_revisions r
            join allrice_deliverable_versions v on v.id=r.source_artifact_version_id
              and v.organization_id=r.organization_id
            where r.knowledge_source_id=any(${sourceIds}::uuid[])
              and v.organization_id=${scope.organizationId}`;
        const originIds = origins.map(({ id }) => id);
        if (originIds.length > 0) {
          await tx`select m.id from allrice_memberships m
            where m.user_id=${scope.ownerId} and m.organization_id=${scope.organizationId} and m.active
              and m.workspace_id<>${scope.workspaceId}
              and exists(select 1 from allrice_storage_objects o where o.id=any(${originIds}::uuid[])
                and o.workspace_id=m.workspace_id and o.organization_id=m.organization_id)
            order by m.id for share`;
          await tx`select object_id from allrice_workbench_file_policies
            where organization_id=${scope.organizationId} and (
              object_id=any(${originIds}::uuid[])
              or reference_source_id in (select knowledge_source_id
                from allrice_knowledge_revisions where file_object_id=any(${originIds}::uuid[]))
              or series_id in (select series_id from allrice_deliverable_versions where object_id=any(${originIds}::uuid[]))
            ) order by object_id for share`;
          await tx`select o.id from allrice_storage_objects o
            join allrice_workspaces w on w.id=o.workspace_id
            where o.id=any(${originIds}::uuid[]) and o.organization_id=${scope.organizationId}
            order by o.id for share of o,w`;
        }
        await tx`select source_id from allrice_workbench_reference_bindings
          where source_id=any(${sourceIds}::uuid[]) and organization_id=${scope.organizationId}
          order by source_id for share`;
        const sources = await tx<{ ownership: unknown }[]>`
          select ownership from allrice_knowledge_sources
          where id=any(${sourceIds}::uuid[]) order by id for share`;
        const departments = new Set(
          principal.departmentId ? [principal.departmentId] : [],
        );
        for (const { ownership } of sources) {
          const parsed = ContentOwnershipSchema.safeParse(ownership).data;
          if (
            parsed?.scope === 'department' &&
            parsed.organizationId === scope.organizationId
          )
            departments.add(parsed.departmentId);
        }
        if (departments.size > 0) {
          await tx`select id from allrice_departments where organization_id=${scope.organizationId}
            and id=any(${[...departments]}::uuid[]) order by id for share`;
        }
        await tx`select object_id from allrice_workbench_file_policies
          where reference_source_id=any(${sourceIds}::uuid[]) and organization_id=${scope.organizationId}
          order by object_id for share`;
        await tx`select id from allrice_knowledge_revisions
          where id=any(${refIds}::uuid[]) and knowledge_source_id=any(${sourceIds}::uuid[])
          order by id for share`;
      }
      const processing = await tx<{ revision_id: string; state: string }[]>`
        select revision_id, state from allrice_knowledge_processing
        where revision_id=any(${refIds}::uuid[]) order by revision_id
        ${lock ? tx`for share` : tx``}`;
      const stateByRev = new Map(
        processing.map(({ revision_id, state }) => [revision_id, state]),
      );
      const readyRefs = await tx<
        {
          id: string;
          source_id: string;
          publication: boolean;
          definition: unknown;
          checksum: string;
          size_bytes: number | string;
        }[]
      >`
        select r.id, s.id as source_id, s.publication_kind is not null as publication,
          r.definition, o.checksum, o.size_bytes
        from allrice_knowledge_revisions r
        join allrice_knowledge_sources s on s.id=r.knowledge_source_id and s.status='active'
        join allrice_storage_objects o on o.id=r.file_object_id and o.state='ready'
          and o.deleted_at is null and o.immutable
          and (o.retention_until is null or o.retention_until>clock_timestamp())
        where r.id=any(${refIds}::uuid[]) and r.status='published'
          and (s.organization_id=${scope.organizationId}
            or (s.publication_kind is null and s.ownership->>'scope'='platform'))
          and (s.legacy_company_asset_id is null or exists(
            select 1 from allrice_company_assets a
            join allrice_company_asset_publications p
              on p.asset_id=a.id and p.revision_id=r.legacy_company_revision_id
            join allrice_company_asset_revisions cr on cr.asset_id=a.id and cr.id=p.revision_id
            where a.id=r.legacy_company_asset_id and a.id=s.legacy_company_asset_id
              and a.kind='template' and a.state='published' and cr.snapshot_object_id=o.id
              and o.organization_id=cr.organization_id and o.retention_until is null
              and cr.file_metadata->>'checksum'=o.checksum
              and (cr.file_metadata->>'sizeBytes')::bigint=o.size_bytes
              and cr.file_metadata->>'mediaType'=o.media_type
          ))
        order by s.id, r.id ${lock ? tx`for share of o` : tx``}`;
      const activeSources = new Set(
        (
          await readDeliverableReferenceRevisions(
            tx,
            { ...context, workspaceId: scope.workspaceId },
            principal,
            sourceIds,
          )
        )
          .filter(({ status }) => status === 'active')
          .map(({ sourceId }) => sourceId),
      );
      const readyById = new Map(readyRefs.map((row) => [row.id, row]));
      for (const [revisionId, expected] of waveRefs) {
        const row = readyById.get(revisionId);
        if (
          !row ||
          row.source_id !== expected.sourceId ||
          !activeSources.has(row.source_id) ||
          !Object.values(
            projectReferenceReadCapabilities(true, row.publication, {
              ...row,
              size_bytes: Number(row.size_bytes),
              state: stateByRev.get(row.id),
            }),
          ).some(Boolean)
        ) {
          fail('source_unavailable');
        }
        checkedRefKeys.add(`${expected.sourceId}:${revisionId}`);
      }
    }

    // 2. Batch verify files (body + images + file/upload pins + AI ticket inputs) in O(1) SQL.
    if (waveFiles.size > 0) {
      const fileIds = [...waveFiles.keys()];
      for (const objectId of fileIds) deadlineObjects.add(objectId);
      if (lock) {
        await tx`select object_id from allrice_workbench_file_policies
          where organization_id=${scope.organizationId} and (
            object_id=any(${fileIds}::uuid[])
            or reference_source_id in (select knowledge_source_id
              from allrice_knowledge_revisions where file_object_id=any(${fileIds}::uuid[]))
            or series_id in (select series_id from allrice_deliverable_versions where object_id=any(${fileIds}::uuid[]))
          ) order by object_id for share`;
      }
      const policies = await readWorkbenchFilePolicies(tx, principal, fileIds);
      for (const objectId of fileIds) {
        if (policies.get(objectId)?.canRead === false)
          throw new DataAccessError('authorization_denied');
      }
      const storageRows = await tx<SourceStorageRow[]>`
        select o.id, o.organization_id, o.workspace_id, o.owner_id, o.object_key,
          o.category, o.media_type, o.size_bytes, o.checksum, o.immutable,
          o.retention_until, o.deleted_at
        from allrice_storage_objects o
        join allrice_workspaces w on w.id=o.workspace_id and w.archived_at is null
        where o.id=any(${fileIds}::uuid[])
          and o.organization_id=${scope.organizationId}
          and o.workspace_id=${scope.workspaceId}
          and o.owner_id=${scope.ownerId}
          and o.state='ready' and o.deleted_at is null and o.immutable
          and (o.retention_until is null or o.retention_until>clock_timestamp())
          and not exists(select 1 from allrice_knowledge_revisions r where r.file_object_id=o.id)
          and not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
          and not exists(select 1 from allrice_company_asset_materials m where m.object_id=o.id)
          and not exists(select 1 from allrice_company_run_assets a where a.material_object_id=o.id)
        order by o.id ${lock ? tx`for share of o,w` : tx``}`;
      const storageById = new Map(storageRows.map((row) => [row.id, row]));

      if (lock) {
        await tx`select s.id from allrice_chat_sessions s
          join allrice_deliverable_versions dv on dv.session_id=s.id
            and dv.organization_id=s.organization_id and dv.workspace_id=s.workspace_id and dv.owner_id=s.owner_id
          where dv.object_id=any(${fileIds}::uuid[]) and s.organization_id=${scope.organizationId}
            and s.workspace_id=${scope.workspaceId} and s.owner_id=${scope.ownerId}
          order by s.id for share of s`;
        await tx`select a.version_id from allrice_workbench_artifacts a
          join allrice_deliverable_versions dv on dv.id=a.version_id
            and dv.organization_id=a.organization_id and dv.workspace_id=a.workspace_id and dv.owner_id=a.owner_id
          where dv.object_id=any(${fileIds}::uuid[]) and a.organization_id=${scope.organizationId}
            and a.workspace_id=${scope.workspaceId} and a.owner_id=${scope.ownerId}
          order by a.version_id for share of a`;
      }
      const versionRows = await tx<
        {
          id: string;
          object_id: string;
          session_id: string | null;
          platform_test_run_id: string | null;
          session_ok: boolean;
          provenance_kind: string | null;
          artifact_run_id: string | null;
          artifact_request_id: string | null;
          ai_ticket: unknown;
        }[]
      >`
        select dv.id, dv.object_id, dv.session_id, dv.platform_test_run_id,
          (s.id is not null and coalesce(s.employee_instance_id, s.employee_assignment_id)=${scope.instanceId}) as session_ok,
          a.provenance->>'kind' as provenance_kind,
          a.run_id as artifact_run_id,
          a.request_id as artifact_request_id,
          case when a.request_id like ${brandMediaAiDeliveryPattern} then q.input->'brandMediaAi' else null end as ai_ticket
        from allrice_deliverable_versions dv
        left join allrice_chat_sessions s on s.id=dv.session_id
          and s.organization_id=dv.organization_id and s.workspace_id=dv.workspace_id and s.owner_id=dv.owner_id
        left join allrice_workbench_artifacts a on a.version_id=dv.id
          and a.organization_id=dv.organization_id and a.workspace_id=dv.workspace_id and a.owner_id=dv.owner_id
        left join allrice_d_entry_task_queue q on q.id=a.run_id and q.source='prompt'
          and q.organization_id=a.organization_id and q.workspace_id=a.workspace_id and q.person_id=a.owner_id
          and a.request_id like ${brandMediaAiDeliveryPattern}
        where dv.object_id=any(${fileIds}::uuid[])
          and dv.organization_id=${scope.organizationId}
          and dv.workspace_id=${scope.workspaceId}
          and dv.owner_id=${scope.ownerId}
        order by dv.object_id, dv.id ${lock ? tx`for share of dv` : tx``}`;
      const versionsByObject = new Map<
        string,
        (typeof versionRows)[number][]
      >();
      for (const row of versionRows) {
        const list = versionsByObject.get(row.object_id);
        if (list) list.push(row);
        else versionsByObject.set(row.object_id, [row]);
      }

      for (const [objectId, req] of waveFiles) {
        const stored = storageById.get(objectId);
        if (!stored) fail('source_unavailable');
        if (stored.checksum !== req.checksum) fail('source_changed');
        if (Number(stored.size_bytes) > platformFileMaximumBytes)
          fail('source_too_long');
        if (req.mustBeUpload && stored.category !== 'uploads')
          fail('source_reference_invalid');
        if (req.mustBeImage) {
          const allowedTypes = req.mustAllowWebp
            ? ['image/png', 'image/jpeg', 'image/webp']
            : ['image/png', 'image/jpeg'];
          if (!allowedTypes.includes(stored.media_type))
            fail('source_reference_invalid');
        }
        const versions = versionsByObject.get(objectId) ?? [];
        if (versions.length > 0) {
          const version = req.versionId
            ? versions.find((row) => row.id === req.versionId)
            : versions[0];
          if (
            req.mustBeUpload ||
            !version ||
            !version.session_id ||
            version.platform_test_run_id ||
            !version.session_ok ||
            version.provenance_kind === 'project_snapshot'
          ) {
            fail('source_unavailable');
          }
          for (const candidate of versions) {
            if (
              !candidate.artifact_request_id?.startsWith(
                brandMediaAiDeliveryPrefix,
              )
            ) {
              continue;
            }
            const ticket = BrandMediaAiTicketSchema.safeParse(
              candidate.ai_ticket,
            ).data;
            if (
              !ticket?.sources ||
              ticket.input.operation === 'topics' ||
              ticket.identity.organizationId !== scope.organizationId ||
              ticket.identity.workspaceId !== scope.workspaceId ||
              ticket.identity.personId !== scope.ownerId ||
              ticket.identity.employeeInstanceId !== scope.instanceId
            ) {
              throw new DataAccessError('authorization_denied');
            }
            const aiRunId = candidate.artifact_run_id ?? objectId;
            if (!visitedAiRuns.has(aiRunId)) {
              visitedAiRuns.add(aiRunId);
              if (ticket.sources.body) {
                enqueueFile({
                  objectId: ticket.sources.body.objectId,
                  versionId: ticket.sources.body.versionId,
                  checksum: ticket.sources.body.checksum,
                  mustBeUpload: false,
                  mustBeImage: false,
                  mustAllowWebp: true,
                });
              }
              for (const pin of [
                ...ticket.sources.references,
                ...(ticket.sources.topicReferences ?? []),
              ]) {
                queueRefPin(pin);
              }
            }
          }
        } else if (req.versionId || stored.category !== 'uploads') {
          fail('source_unavailable');
        }
        allObjects.set(objectId, toStorageObject(stored));
        checkedFiles.set(objectId, { ...req });
      }
    }
  }
  if (pendingFiles.size > 0 || pendingRefs.size > 0)
    throw new DataAccessError('authorization_denied');

  // 3. Batch verify generated image operations in O(1) SQL.
  const generatedImages = article.images.flatMap((image) =>
    image.source === 'generated' && 'operationId' in image && image.operationId
      ? [{ file: image.file, operationId: image.operationId }]
      : [],
  );
  if (generatedImages.length > 0) {
    const opIds = [
      ...new Set(generatedImages.map((image) => image.operationId)),
    ];
    const operations = await tx<
      { id: string; result: { modelContent?: string } | null }[]
    >`
      select i.id, i.result from allrice_image_operations i
      join allrice_chat_sessions s on s.id=i.session_id
        and s.organization_id=i.organization_id and s.workspace_id=i.workspace_id and s.owner_id=i.owner_id
      where i.id=any(${opIds}::uuid[])
        and i.organization_id=${scope.organizationId}
        and i.workspace_id=${scope.workspaceId}
        and i.owner_id=${scope.ownerId}
        and i.status='succeeded'
        and coalesce(s.employee_instance_id, s.employee_assignment_id)=${scope.instanceId}
      order by i.id ${lock ? tx`for share of i,s` : tx``}`;
    const opById = new Map(operations.map((row) => [row.id, row]));
    for (const image of generatedImages) {
      const op = opById.get(image.operationId);
      if (!op) fail('source_unavailable');
      let receipt: { objectId?: string; checksum?: string } | null = null;
      try {
        receipt = JSON.parse(op.result?.modelContent ?? 'null');
      } catch {
        fail('source_unavailable');
      }
      if (
        !receipt ||
        receipt.objectId !== image.file.objectId ||
        receipt.checksum !== image.file.checksum
      ) {
        fail('source_changed');
      }
    }
  }

  const bodyObject = allObjects.get(article.body.objectId);
  if (!bodyObject) fail('source_unavailable');
  if (
    bodyObject.mediaType !== 'text/plain' &&
    bodyObject.mediaType !== 'text/markdown' &&
    !bodyObject.mediaType.startsWith('text/')
  ) {
    fail('source_text_unavailable');
  }
  const imageObjects = article.images.map((image) => {
    const object = allObjects.get(image.file.objectId);
    if (!object) fail('source_unavailable');
    return { image, object };
  });
  const assertSourcesDeadline = await readBrandMediaSourceDeadline(
    tx,
    [...deadlineObjects],
    [...deadlineRevisions],
  );
  return { bodyObject, imageObjects, assertSourcesDeadline };
}

async function verifyReplayedExport(
  tx: Tx,
  context: BrandContentIdentity,
  principal: ContentPrincipal,
  scope: BrandMediaScope,
  rawResponse: unknown,
  lock: boolean,
) {
  const parsed = BrandMediaExportReceiptSchema.safeParse(rawResponse);
  if (!parsed.success) fail('request_conflict');
  const saved = parsed.data;
  const article = await readArticle(tx, scope, saved.articleId, false);
  const { assertSourcesDeadline } = await assertExportArticleSources(
    tx,
    context,
    principal,
    scope,
    article,
    lock,
  );
  const exported = [saved.deliverable, ...saved.images];
  const exportedIds = exported.map((item) => item.objectId);
  if (lock) {
    await tx`select object_id from allrice_workbench_file_policies
      where organization_id=${scope.organizationId} and (
        object_id=any(${exportedIds}::uuid[])
        or series_id in (select series_id from allrice_deliverable_versions where object_id=any(${exportedIds}::uuid[]))
      ) order by object_id for share`;
  }
  const exportedPolicies = await readWorkbenchFilePolicies(
    tx,
    principal,
    exportedIds,
  );
  for (const objectId of exportedIds) {
    if (exportedPolicies.get(objectId)?.canRead === false) {
      throw new DataAccessError('authorization_denied');
    }
  }
  const rows = await tx<
    {
      object_id: string;
      checksum: string;
      version_id: string;
      session_id: string | null;
      session_ok: boolean;
    }[]
  >`
    select o.id as object_id, o.checksum, dv.id as version_id, dv.session_id,
      (s.id is not null and coalesce(s.employee_instance_id, s.employee_assignment_id)=${scope.instanceId}) as session_ok
    from allrice_storage_objects o
    join allrice_deliverable_versions dv on dv.object_id=o.id
      and dv.organization_id=o.organization_id and dv.workspace_id=o.workspace_id and dv.owner_id=o.owner_id
    left join allrice_chat_sessions s on s.id=dv.session_id
      and s.organization_id=dv.organization_id and s.workspace_id=dv.workspace_id and s.owner_id=dv.owner_id
    where o.id=any(${exportedIds}::uuid[])
      and o.organization_id=${scope.organizationId}
      and o.workspace_id=${scope.workspaceId}
      and o.owner_id=${scope.ownerId}
      and o.state='ready' and o.deleted_at is null
      and (o.retention_until is null or o.retention_until>clock_timestamp())
    order by o.id ${lock ? tx`for share of o,dv` : tx``}`;
  const rowByObject = new Map(rows.map((row) => [row.object_id, row]));
  for (const item of exported) {
    const row = rowByObject.get(item.objectId);
    if (
      !row ||
      !row.session_ok ||
      row.checksum !== item.checksum ||
      row.version_id !== item.versionId ||
      row.session_id !== saved.sessionId
    ) {
      fail('source_unavailable');
    }
  }
  if (lock) {
    // Follow authorizeAccountBrandMediaHistory lock order: pin sources & exported
    // storage objects first, then pin article revision last so we never invert.
    const pinned = await readArticle(tx, scope, saved.articleId, 'share');
    if (pinned.revision !== article.revision) fail('version_conflict');
  }
  return {
    receipt: saved,
    assertSourcesDeadline,
  };
}

function sameArticleSnapshot(
  current: BrandMediaArticle,
  expected: BrandMediaArticle,
) {
  if (
    current.revision !== expected.revision ||
    current.topicId !== expected.topicId ||
    current.title !== expected.title ||
    current.publication.state !== expected.publication.state ||
    current.publication.schedule?.plannedAt !==
      expected.publication.schedule?.plannedAt ||
    current.publication.schedule?.timezone !==
      expected.publication.schedule?.timezone ||
    current.body?.objectId !== expected.body?.objectId ||
    current.body?.versionId !== expected.body?.versionId ||
    current.body?.checksum !== expected.body?.checksum ||
    current.images.length !== expected.images.length
  ) {
    return false;
  }
  if (
    current.publication.state === 'published' &&
    expected.publication.state === 'published' &&
    (current.publication.links.wechat !== expected.publication.links.wechat ||
      current.publication.links.xiaohongshu !==
        expected.publication.links.xiaohongshu)
  ) {
    return false;
  }
  return current.images.every((img, index) => {
    const exp = expected.images[index]!;
    return (
      img.file.objectId === exp.file.objectId &&
      img.file.checksum === exp.file.checksum &&
      img.source === exp.source &&
      'origin' in img === 'origin' in exp
    );
  });
}

function shouldDiscardExportOnFailure(error: unknown) {
  return (
    error instanceof BrandMediaError ||
    error instanceof EmployeeModuleError ||
    error instanceof BrandContentError ||
    error instanceof ReferenceRuntimeError ||
    error instanceof DataAccessError ||
    (error instanceof ArtifactReviewError &&
      ['content_changed', 'preview_too_large', 'artifact_not_found'].includes(
        error.code,
      ))
  );
}

async function runExportTransaction<T>(
  db: Db,
  run: (tx: Tx) => Promise<T>,
  readOnly = false,
) {
  try {
    return await employeeAccessTransaction(
      db,
      run,
      readOnly ? { mode: 'isolation level repeatable read read only' } : {},
    );
  } catch (error) {
    if (error instanceof ReferenceRuntimeError) fail('source_unavailable');
    if (error instanceof RuntimePolicyError && error.code === 'quota_exceeded')
      throw new DataAccessError('quota_exceeded');
    if (
      error instanceof BrandContentError &&
      [
        'source_unavailable',
        'source_changed',
        'source_reference_invalid',
      ].includes(error.code)
    ) {
      fail(
        error.code as
          'source_unavailable' | 'source_changed' | 'source_reference_invalid',
      );
    }
    throw error;
  }
}

/** Explicitly export a scheduled/published BrandMedia article (Markdown body +
 * attached images) into the current employee's chat deliverables without
 * weakening brand-media:ai-delivery isolation on internal drafts. */
export async function exportBrandMediaArticle(
  context: BrandContentIdentity,
  raw: unknown,
  storage: StoragePort,
  access: DEntryBrandMediaAccess,
  db: Db = getDatabase(),
): Promise<BrandMediaExportResult> {
  const input = BrandMediaExportInputSchema.parse(raw);
  const threadId = access.identity.threadId;
  if (
    !threadId ||
    input.workspaceId !== access.identity.workspaceId ||
    input.instanceId !== access.identity.employeeInstanceId
  ) {
    throw new DataAccessError('authorization_denied');
  }
  const requestKey = `brand-media:${input.requestId}`;
  const inputDigest = brandContentDigest({
    operation: 'article.export',
    input,
    threadId,
    module: brandMediaRelease,
  });

  // Phase 1: Lock-free snapshot read to authorize, handle replay, and locate
  // source storage objects before any object-storage I/O.
  const prepared = await runExportTransaction(
    db,
    async (tx) => {
      const { scope, principal, assertLogin } = await authorizeExportAccess(
        tx,
        context,
        input,
        access,
        false,
      );

      const [existing] = await tx<
        { input_digest: string; response: unknown }[]
      >`
        select input_digest, response from allrice_brand_content_requests
        where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
          and owner_id=${scope.ownerId} and instance_id=${scope.instanceId}
          and request_id=${requestKey}`;
      if (existing) {
        if (existing.input_digest !== inputDigest) fail('request_conflict');
        const replayed = await verifyReplayedExport(
          tx,
          context,
          principal,
          scope,
          existing.response,
          false,
        );
        assertLogin();
        replayed.assertSourcesDeadline?.();
        access.signal.throwIfAborted();
        return {
          kind: 'replay' as const,
          result: BrandMediaExportResultSchema.parse({
            ...replayed.receipt,
            replayed: true,
          }),
        };
      }

      const article = await readArticle(tx, scope, input.articleId, false);
      if (article.revision !== input.expectedRevision) fail('version_conflict');
      if (
        article.publication.state !== 'scheduled' &&
        article.publication.state !== 'published'
      ) {
        fail('export_requires_scheduled_or_published');
      }
      if (!article.body) fail('body_required');
      const sources = await assertExportArticleSources(
        tx,
        context,
        principal,
        scope,
        article,
        false,
      );
      assertLogin();
      sources.assertSourcesDeadline?.();
      access.signal.throwIfAborted();
      return {
        kind: 'export' as const,
        scope,
        article,
        bodyObject: sources.bodyObject,
        imageObjects: sources.imageObjects,
        assertLogin,
        assertSourcesDeadline: sources.assertSourcesDeadline,
      };
    },
    true,
  );
  if (prepared.kind === 'replay') return prepared.result;

  const { scope, article, bodyObject, imageObjects } = prepared;
  const checkLiveBeforeIo = () => {
    access.signal.throwIfAborted();
    prepared.assertLogin();
    prepared.assertSourcesDeadline?.();
  };

  // Phase 2: Read verified source bytes and build deterministic export items
  // completely outside any SQL transaction (zero locks held during I/O).
  const readSourceBytes = async (object: StorageObject) => {
    checkLiveBeforeIo();
    try {
      const bytes = await readArtifactBytes(
        storage,
        object,
        platformFileMaximumBytes,
      );
      checkLiveBeforeIo();
      return bytes;
    } catch (error) {
      if (error instanceof ArtifactReviewError) {
        if (error.code === 'preview_too_large') fail('source_too_long');
        if (error.code === 'content_changed') fail('source_changed');
        fail('source_unavailable');
      }
      throw error;
    }
  };

  const bodyBytes = await readSourceBytes(bodyObject);
  let bodyText: string;
  try {
    bodyText = new TextDecoder('utf-8', { fatal: true }).decode(bodyBytes);
  } catch {
    fail('source_text_unavailable');
  }

  const stem = sanitizeBrandMediaExportStem(article.title);
  const plannedImages: PlannedExportItem[] = [];
  const markdownImageEntries: {
    fileName: string;
    role: 'cover' | 'image';
    source: 'uploaded' | 'generated';
  }[] = [];

  for (let index = 0; index < imageObjects.length; index++) {
    const { image, object } = imageObjects[index]!;
    const bytes = await readSourceBytes(object);
    const { ext, format, mediaType } = imageFormatInfo(object.mediaType);
    const role = index === 0 ? ('cover' as const) : ('image' as const);
    const suffix = index === 0 ? '封面图' : `配图${index}`;
    const requestedFileName = `${stem}-${suffix}.${ext}`;
    const slot = `image:${index}`;
    const objectId = deterministicExportObjectId(scope, input.requestId, slot);
    const checksum = sha256Checksum(bytes);
    plannedImages.push({
      slot,
      role,
      requestedFileName,
      format,
      mediaType,
      bytes,
      object: {
        id: objectId,
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        ownerId: scope.ownerId,
        key: makeObjectKey({
          organizationId: scope.organizationId,
          workspaceId: scope.workspaceId,
          ownerId: scope.ownerId,
          category: 'exports',
          objectId,
        }),
        checksum,
        mediaType,
        sizeBytes: bytes.byteLength,
        immutable: true,
        retentionUntil: null,
        deletedAt: null,
      },
    });
    markdownImageEntries.push({
      fileName: requestedFileName,
      role,
      source: image.source,
    });
  }

  const markdown = renderBrandMediaExportMarkdown(
    article,
    bodyText,
    markdownImageEntries,
  );
  const markdownBytes = Buffer.from(markdown, 'utf8');
  if (markdownBytes.byteLength > platformFileMaximumBytes)
    fail('source_too_long');
  const markdownObjectId = deterministicExportObjectId(
    scope,
    input.requestId,
    'article:markdown',
  );
  const plannedMarkdown: PlannedExportItem = {
    slot: 'article:markdown',
    role: 'article',
    requestedFileName: `${stem}.md`,
    format: 'markdown',
    mediaType: 'text/markdown',
    bytes: markdownBytes,
    object: {
      id: markdownObjectId,
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      ownerId: scope.ownerId,
      key: makeObjectKey({
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        ownerId: scope.ownerId,
        category: 'exports',
        objectId: markdownObjectId,
      }),
      checksum: sha256Checksum(markdownBytes),
      mediaType: 'text/markdown',
      sizeBytes: markdownBytes.byteLength,
      immutable: true,
      retentionUntil: null,
      deletedAt: null,
    },
  };
  const plannedAll: PlannedExportItem[] = [plannedMarkdown, ...plannedImages];
  const plannedIds = plannedAll.map((item) => item.object.id);
  const requestLock = brandContentDigest({ ...scope, requestId: requestKey });

  // Phase 3: Reserve storage objects & quota in one short O(1) SQL transaction.
  // Global lock order: quota mutex (seed 42) -> scope/thread/binding -> request lock (seed 0) -> article/sources -> storage objects.
  const reserved = await runExportTransaction(db, async (tx) => {
    await lockWorkspaceStorageQuota(
      tx,
      scope.organizationId,
      scope.workspaceId,
    );
    const {
      scope: liveScope,
      principal,
      assertLogin,
    } = await authorizeExportAccess(tx, context, input, access, true);
    await tx`select pg_advisory_xact_lock(hashtextextended(${requestLock}, 0))`;

    const [existingReceipt] = await tx<
      { input_digest: string; response: unknown }[]
    >`
      select input_digest, response from allrice_brand_content_requests
      where organization_id=${liveScope.organizationId} and workspace_id=${liveScope.workspaceId}
        and owner_id=${liveScope.ownerId} and instance_id=${liveScope.instanceId}
        and request_id=${requestKey}`;
    if (existingReceipt) {
      if (existingReceipt.input_digest !== inputDigest)
        fail('request_conflict');
      const replayed = await verifyReplayedExport(
        tx,
        context,
        principal,
        liveScope,
        existingReceipt.response,
        true,
      );
      assertLogin();
      replayed.assertSourcesDeadline?.();
      access.signal.throwIfAborted();
      return {
        kind: 'replay' as const,
        result: BrandMediaExportResultSchema.parse({
          ...replayed.receipt,
          replayed: true,
        }),
      };
    }

    const snapshotArticle = await readArticle(
      tx,
      liveScope,
      input.articleId,
      false,
    );
    if (snapshotArticle.revision !== input.expectedRevision)
      fail('version_conflict');
    if (!sameArticleSnapshot(snapshotArticle, article)) fail('source_changed');
    const sources = await assertExportArticleSources(
      tx,
      context,
      principal,
      liveScope,
      snapshotArticle,
      true,
    );
    const currentArticle = await readArticle(
      tx,
      liveScope,
      input.articleId,
      'share',
    );
    if (currentArticle.revision !== input.expectedRevision)
      fail('version_conflict');
    if (!sameArticleSnapshot(currentArticle, article)) fail('source_changed');

    const existingRows = await tx<
      {
        id: string;
        owner_id: string;
        object_key: string;
        category: string;
        media_type: string;
        size_bytes: number | string;
        checksum: string;
        visibility: string;
        immutable: boolean;
        state: string;
        deleted_at: Date | null;
      }[]
    >`
      select id, owner_id, object_key, category, media_type, size_bytes,
        checksum, visibility, immutable, state, deleted_at
      from allrice_storage_objects
      where id=any(${plannedIds}::uuid[])
        and organization_id=${liveScope.organizationId}
        and workspace_id=${liveScope.workspaceId}
      order by id for update`;
    const existingById = new Map(existingRows.map((row) => [row.id, row]));
    const toInsert: PlannedExportItem[] = [];
    const readyIds = new Set<string>();
    for (const item of plannedAll) {
      const prior = existingById.get(item.object.id);
      if (prior) {
        if (
          prior.owner_id !== liveScope.ownerId ||
          prior.object_key !== item.object.key ||
          prior.category !== 'exports' ||
          prior.media_type !== item.object.mediaType ||
          Number(prior.size_bytes) !== item.object.sizeBytes ||
          prior.checksum !== item.object.checksum ||
          prior.visibility !== 'private' ||
          !prior.immutable ||
          !['pending', 'ready'].includes(prior.state) ||
          prior.deleted_at !== null
        ) {
          fail('request_conflict');
        }
        if (prior.state === 'ready') readyIds.add(item.object.id);
      } else {
        toInsert.push(item);
      }
    }

    if (toInsert.length > 0) {
      const neededBytes = toInsert.reduce(
        (total, item) => total + item.object.sizeBytes,
        0,
      );
      const [budget] = await tx<{ available: boolean }[]>`
        select (q.limit_bytes is null or q.limit_bytes - coalesce(sum(o.size_bytes) filter (where o.state<>'deleted'), 0) >= ${neededBytes}) as available
        from allrice_workspaces w
        left join allrice_storage_quotas q
          on q.organization_id=w.organization_id and q.workspace_id=w.id
        left join allrice_storage_objects o
          on o.organization_id=w.organization_id and o.workspace_id=w.id
        where w.organization_id=${liveScope.organizationId}
          and w.id=${liveScope.workspaceId} and w.archived_at is null
        group by q.limit_bytes`;
      if (!budget?.available) throw new DataAccessError('quota_exceeded');

      const insertRows = toInsert.map((item) => ({
        id: item.object.id,
        object_key: item.object.key,
        media_type: item.object.mediaType,
        size_bytes: item.object.sizeBytes,
        checksum: item.object.checksum,
      }));
      await tx`
        insert into allrice_storage_objects
          (id, organization_id, workspace_id, owner_id, object_key, category, media_type, size_bytes, checksum, visibility, immutable)
        select row.id, ${liveScope.organizationId}, ${liveScope.workspaceId}, ${liveScope.ownerId},
          row.object_key, 'exports', row.media_type, row.size_bytes, row.checksum, 'private', true
        from jsonb_to_recordset(${tx.json(insertRows)}::jsonb)
          as row(id uuid, object_key text, media_type text, size_bytes bigint, checksum text)`;
      await tx`
        insert into allrice_audit_events
          (organization_id, workspace_id, actor_id, action, resource_type, resource_id, decision, reason)
        select ${liveScope.organizationId}, ${liveScope.workspaceId}, ${liveScope.ownerId},
          'artifact.native_delivery.reserve', 'storage_object', row.id, 'allowed', 'brand_media_article_export'
        from jsonb_to_recordset(${tx.json(insertRows)}::jsonb) as row(id uuid)`;
    }

    assertLogin();
    sources.assertSourcesDeadline?.();
    access.signal.throwIfAborted();
    return {
      kind: 'reserved' as const,
      readyIds,
      createdPendingIds: toInsert.map((item) => item.object.id),
      assertLogin,
      assertSourcesDeadline: sources.assertSourcesDeadline,
    };
  });
  if (reserved.kind === 'replay') return reserved.result;

  const abandonPending = async () => {
    if (reserved.createdPendingIds.length === 0) return;
    const tombstones = await db.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${requestLock}, 0))`;
      const [committed] = await tx`
        select 1 from allrice_brand_content_requests
        where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
          and owner_id=${scope.ownerId} and instance_id=${scope.instanceId}
          and request_id=${requestKey}`;
      if (committed) return [];
      const rows = await tx<SourceStorageRow[]>`
        update allrice_storage_objects
        set state='deleted', deleted_at=clock_timestamp(), updated_at=clock_timestamp()
        where id=any(${reserved.createdPendingIds}::uuid[])
          and organization_id=${scope.organizationId}
          and workspace_id=${scope.workspaceId}
          and owner_id=${scope.ownerId}
          and category='exports'
          and state='pending'
        returning id, organization_id, workspace_id, owner_id, object_key, category,
          media_type, size_bytes, checksum, immutable, retention_until, deleted_at`;
      return rows.map((row) => ({
        ...toStorageObject(row),
        immutable: false,
        deletedAt: row.deleted_at?.toISOString() ?? new Date().toISOString(),
      }));
    });
    for (const tombstone of tombstones) {
      await storage.delete(tombstone).catch(() => undefined);
    }
  };

  try {
    // Phase 4: Write export payloads to object storage outside any DB transaction.
    for (const item of plannedAll) {
      if (reserved.readyIds.has(item.object.id)) continue;
      access.signal.throwIfAborted();
      reserved.assertLogin();
      reserved.assertSourcesDeadline?.();
      await writeDEntryToolStorage(
        storage,
        item.object,
        item.bytes,
        access.signal,
      );
    }

    // Phase 5: Reauthorize under locks, allocate filenames, insert deliverable
    // versions, promote storage objects to ready, and persist idempotent receipt.
    return await runExportTransaction(db, async (tx) => {
      await lockWorkspaceStorageQuota(
        tx,
        scope.organizationId,
        scope.workspaceId,
      );
      const {
        scope: liveScope,
        principal,
        assertLogin,
      } = await authorizeExportAccess(tx, context, input, access, true);
      await tx`select pg_advisory_xact_lock(hashtextextended(${requestLock}, 0))`;

      const [existingReceipt] = await tx<
        { input_digest: string; response: unknown }[]
      >`
        select input_digest, response from allrice_brand_content_requests
        where organization_id=${liveScope.organizationId} and workspace_id=${liveScope.workspaceId}
          and owner_id=${liveScope.ownerId} and instance_id=${liveScope.instanceId}
          and request_id=${requestKey}`;
      if (existingReceipt) {
        if (existingReceipt.input_digest !== inputDigest)
          fail('request_conflict');
        const replayed = await verifyReplayedExport(
          tx,
          context,
          principal,
          liveScope,
          existingReceipt.response,
          true,
        );
        assertLogin();
        replayed.assertSourcesDeadline?.();
        access.signal.throwIfAborted();
        return BrandMediaExportResultSchema.parse({
          ...replayed.receipt,
          replayed: true,
        });
      }

      const snapshotArticle = await readArticle(
        tx,
        liveScope,
        input.articleId,
        false,
      );
      if (snapshotArticle.revision !== input.expectedRevision)
        fail('version_conflict');
      if (!sameArticleSnapshot(snapshotArticle, article))
        fail('source_changed');
      const sources = await assertExportArticleSources(
        tx,
        context,
        principal,
        liveScope,
        snapshotArticle,
        true,
      );
      const currentArticle = await readArticle(
        tx,
        liveScope,
        input.articleId,
        'share',
      );
      if (currentArticle.revision !== input.expectedRevision)
        fail('version_conflict');
      if (!sameArticleSnapshot(currentArticle, article)) fail('source_changed');

      const lockedObjects = await tx<
        {
          id: string;
          state: string;
          checksum: string;
          size_bytes: number | string;
          media_type: string;
          object_key: string;
          deleted_at: Date | null;
        }[]
      >`
        select id, state, checksum, size_bytes, media_type, object_key, deleted_at
        from allrice_storage_objects
        where id=any(${plannedIds}::uuid[])
          and organization_id=${liveScope.organizationId}
          and workspace_id=${liveScope.workspaceId}
          and owner_id=${liveScope.ownerId}
          and category='exports' and visibility='private' and immutable
        order by id for update`;
      const lockedById = new Map(lockedObjects.map((row) => [row.id, row]));
      const pendingToPromote: string[] = [];
      for (const item of plannedAll) {
        const row = lockedById.get(item.object.id);
        if (
          !row ||
          row.deleted_at !== null ||
          row.checksum !== item.object.checksum ||
          Number(row.size_bytes) !== item.object.sizeBytes ||
          row.media_type !== item.object.mediaType ||
          row.object_key !== item.object.key ||
          !['pending', 'ready'].includes(row.state)
        ) {
          fail('request_conflict');
        }
        if (row.state === 'pending') pendingToPromote.push(item.object.id);
      }

      // Single O(1) query for occupied filenames, then allocate in-memory.
      const occupiedRows = await tx<{ file_name: string }[]>`
        with ${personalWorkbenchOrigins(tx, liveScope)}
        select file_name from origins where not (id=any(${plannedIds}::uuid[]))
        union
        select p.file_name from allrice_workbench_file_policies p
        join allrice_storage_objects o on o.id=p.object_id
          and o.organization_id=p.organization_id and o.workspace_id=p.workspace_id and o.owner_id=p.owner_id
        where p.organization_id=${liveScope.organizationId}
          and p.workspace_id=${liveScope.workspaceId}
          and p.owner_id=${liveScope.ownerId}
          and not (p.object_id=any(${plannedIds}::uuid[]))
          and p.upload_request_id is not null and p.upload_digest is not null
          and o.category='uploads' and o.state='pending' and o.deleted_at is null
          and (o.retention_until is null or o.retention_until>clock_timestamp())`;
      const occupied = new Set(occupiedRows.map((row) => row.file_name));

      const changeSummary = `品牌自媒体导出：${currentArticle.title}`.slice(
        0,
        2000,
      );
      const deliverables: BrandMediaExportedDeliverable[] = plannedAll.map(
        (item) => {
          const fileName = availableWorkbenchFileName(
            item.requestedFileName,
            occupied,
          );
          occupied.add(fileName);
          const versionId = randomUUID();
          return {
            objectId: item.object.id,
            versionId,
            seriesId: versionId,
            fileName,
            format: item.format,
            mediaType: item.mediaType,
            sizeBytes: item.object.sizeBytes,
            checksum: item.object.checksum,
            role: item.role,
          };
        },
      );

      const versionInsertRows = deliverables.map((item) => ({
        id: item.versionId,
        object_id: item.objectId,
        series_id: item.seriesId,
        file_name: item.fileName,
        format: item.format,
      }));
      await tx`
        insert into allrice_deliverable_versions
          (id, organization_id, workspace_id, owner_id, object_id, series_id, version, session_id, file_name, format, change_summary)
        select row.id, ${liveScope.organizationId}, ${liveScope.workspaceId}, ${liveScope.ownerId},
          row.object_id, row.series_id, 1, ${threadId}, row.file_name, row.format, ${changeSummary}
        from jsonb_to_recordset(${tx.json(versionInsertRows)}::jsonb)
          as row(id uuid, object_id uuid, series_id uuid, file_name text, format text)`;

      if (pendingToPromote.length > 0) {
        const promoted = await tx<{ id: string }[]>`
          update allrice_storage_objects
          set state='ready', updated_at=clock_timestamp()
          where id=any(${pendingToPromote}::uuid[])
            and organization_id=${liveScope.organizationId}
            and workspace_id=${liveScope.workspaceId}
            and owner_id=${liveScope.ownerId}
            and category='exports' and state='pending'
            and visibility='private' and immutable and deleted_at is null
          returning id`;
        if (promoted.length !== pendingToPromote.length)
          fail('request_conflict');
      }

      const [articleDeliverable, ...imageDeliverables] = deliverables;
      const receipt: BrandMediaExportReceipt =
        BrandMediaExportReceiptSchema.parse({
          articleId: currentArticle.id,
          articleRevision: currentArticle.revision,
          sessionId: threadId,
          deliverable: articleDeliverable!,
          images: imageDeliverables,
        });

      await tx`
        insert into allrice_brand_content_requests
          (organization_id, workspace_id, owner_id, instance_id, request_id, input_digest, authority, response)
        values (${liveScope.organizationId}, ${liveScope.workspaceId}, ${liveScope.ownerId}, ${liveScope.instanceId},
          ${requestKey}, ${inputDigest}, 'user', ${tx.json(receipt)})`;

      await tx`
        insert into allrice_audit_events
          (organization_id, workspace_id, actor_id, action, resource_type, resource_id, decision, reason, request_id, metadata)
        values (${liveScope.organizationId}, ${liveScope.workspaceId}, ${liveScope.ownerId},
          'brand.media.article.export', 'employee_instance', ${liveScope.instanceId},
          'recorded', 'human_business_action', ${context.requestId},
          ${tx.json({
            instanceId: liveScope.instanceId,
            articleId: currentArticle.id,
            articleRevision: currentArticle.revision,
            sessionId: threadId,
            deliverableObjectId: receipt.deliverable.objectId,
            deliverableVersionId: receipt.deliverable.versionId,
            imageCount: receipt.images.length,
            module: brandMediaRelease,
            inputDigest,
            requestId: input.requestId,
          })})`;

      assertLogin();
      sources.assertSourcesDeadline?.();
      access.signal.throwIfAborted();
      return BrandMediaExportResultSchema.parse({
        ...receipt,
        replayed: false,
      });
    });
  } catch (error) {
    if (shouldDiscardExportOnFailure(error)) {
      await abandonPending().catch(() => undefined);
    }
    throw error;
  }
}
