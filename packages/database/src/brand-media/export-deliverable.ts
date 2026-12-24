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
  brandMediaPluginPublished,
  makeObjectKey,
  platformFileMaximumBytes,
  sameDEntryIdentity,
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
import { readDEntryOrganizationRelease } from '../d-entry-release-policy.ts';
import {
  EmployeeModuleError,
  requireEmployeeModuleBinding,
} from '../employees/employee-module-bindings.ts';
import {
  EmployeeAccessBusyError,
  employeeAccessTransaction,
} from '../employees/employee-access-cancellation.ts';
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
import { brandMediaFail as fail } from './errors.ts';
import {
  BrandMediaExportStoredRecordSchema,
  type BrandMediaExportFrozenSources,
} from './export-record.ts';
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
  mustFitExportLimit: boolean;
};

const normId = (id: string) => id.toLowerCase();
const MAX_INFLIGHT_SAME_REQUEST_ATTEMPTS = 2;

function isRetryablePgLockError(error: unknown) {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
  return code === '40P01' || code === '55P03';
}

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

/** Clean an article title into a safe cross-platform filename stem without
 * splitting surrogate pairs, keeping backticks, or allowing path traversal/dotfile names. */
export function sanitizeBrandMediaExportStem(title: string): string {
  let stripped = '';
  for (const point of title) {
    const code = point.codePointAt(0) ?? 0;
    stripped += code < 0x20 || (code >= 0x7f && code <= 0x9f) ? ' ' : point;
  }
  const cleaned = stripped
    .replace(/[\\/:*?"<>|`]+/g, ' ')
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
  const safeTitle =
    article.title
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || sanitizeBrandMediaExportStem(article.title);
  const titleHeading = `# ${safeTitle}`;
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
      const safeName = entry.fileName.replace(/`/g, '');
      return `${index + 1}. ${label}：\`${safeName}\`（${origin}）`;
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

function assertRequestLive(
  access: DEntryBrandMediaAccess,
  assertLogin?: () => void,
  assertSourcesDeadline?: () => void,
) {
  access.signal.throwIfAborted();
  access.assertLive?.();
  assertLogin?.();
  assertSourcesDeadline?.();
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
  requestLock?: string,
) {
  assertRequestLive(access);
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
      !(await readDEntryOrganizationRelease(live, tx)).released
    ) {
      throw new DataAccessError('authorization_denied');
    }
  }
  if (lock && requestLock) {
    // Acquire requestLock before binding FOR SHARE to match
    // addEmployeeInstanceModule / setEmployeeInstanceModuleEnabled lock order.
    await tx`select pg_advisory_xact_lock(hashtextextended(${requestLock}, 0))`;
  }
  await requireEmployeeModuleBinding(
    tx,
    scope,
    brandMediaRelease,
    access.bindingRevision,
    lock,
  );
  const assertLogin = await readLoginDeadline(tx, context);
  assertRequestLive(access, assertLogin);
  return { scope, principal, assertLogin };
}

function mergeFileRequirement(
  map: Map<string, SourceFileRequirement>,
  req: SourceFileRequirement,
) {
  const objectId = normId(req.objectId);
  const versionId = req.versionId ? normId(req.versionId) : undefined;
  const existing = map.get(objectId);
  if (!existing) {
    map.set(objectId, { ...req, objectId, versionId });
    return;
  }
  if (existing.checksum !== req.checksum) fail('source_changed');
  if (existing.versionId && versionId && existing.versionId !== versionId)
    fail('source_reference_invalid');
  existing.versionId ??= versionId;
  existing.mustBeUpload ||= req.mustBeUpload;
  existing.mustBeImage ||= req.mustBeImage;
  existing.mustAllowWebp &&= req.mustAllowWebp;
  existing.mustFitExportLimit ||= req.mustFitExportLimit;
}

/** Single-pass O(1) SQL source authorization for export & replay.
 * 1) Lock-free WITH RECURSIVE CTE expands arbitrary-depth AI lineage in 1 query.
 * 2) In-memory 3-color DFS detects any cycle fail-closed (no depth cap, no fail-open).
 * 3) Single sorted lock pass follows the exact repository global lock order
 *    (matching server-wiring.ts:2019-2235) with zero cross-wave inversion. */
async function assertExportSources(
  tx: Tx,
  context: BrandContentIdentity,
  principal: ContentPrincipal,
  scope: BrandMediaScope,
  frozen: BrandMediaExportFrozenSources,
  lock: boolean,
  extraExportedIds: readonly string[] = [],
) {
  const fileReqs = new Map<string, SourceFileRequirement>();
  const refReqs = new Map<string, string>(); // revisionId -> expected sourceId

  const addRefPin = (pin: BrandMediaArticle['references'][number]) => {
    if (pin.origin === 'reference') {
      const revisionId = normId(pin.revisionId);
      const sourceId = normId(pin.sourceId);
      const priorSource = refReqs.get(revisionId);
      if (priorSource && priorSource !== sourceId) {
        fail('source_reference_invalid');
      }
      refReqs.set(revisionId, sourceId);
      return;
    }
    if (pin.origin === 'upload') {
      mergeFileRequirement(fileReqs, {
        objectId: pin.file.objectId,
        checksum: pin.file.checksum,
        mustBeUpload: true,
        mustBeImage: false,
        mustAllowWebp: true,
        mustFitExportLimit: false,
      });
      return;
    }
    mergeFileRequirement(fileReqs, {
      objectId: pin.file.objectId,
      versionId: pin.file.versionId,
      checksum: pin.file.checksum,
      mustBeUpload: false,
      mustBeImage: false,
      mustAllowWebp: true,
      mustFitExportLimit: false,
    });
  };

  mergeFileRequirement(fileReqs, {
    objectId: frozen.body.objectId,
    versionId: frozen.body.versionId,
    checksum: frozen.body.checksum,
    mustBeUpload: false,
    mustBeImage: false,
    mustAllowWebp: true,
    mustFitExportLimit: true,
  });
  for (const image of frozen.images) {
    if ('origin' in image) {
      mergeFileRequirement(fileReqs, {
        objectId: image.file.objectId,
        checksum: image.file.checksum,
        mustBeUpload: true,
        mustBeImage: true,
        mustAllowWebp: false,
        mustFitExportLimit: true,
      });
    } else {
      mergeFileRequirement(fileReqs, {
        objectId: image.file.objectId,
        versionId: image.file.versionId,
        checksum: image.file.checksum,
        mustBeUpload: false,
        mustBeImage: true,
        mustAllowWebp: true,
        mustFitExportLimit: true,
      });
    }
  }
  for (const pin of [...frozen.references, ...frozen.topicReferences]) {
    addRefPin(pin);
  }

  const seedFileIds = [...fileReqs.keys()].sort();

  // Step 1: Single lock-free WITH RECURSIVE query expands all reachable AI
  // delivery lineage (arbitrary depth, UNION deduplicates diamond DAGs).
  const lineageRows = await tx<
    {
      object_id: string;
      version_id: string;
      artifact_run_id: string | null;
      artifact_request_id: string;
      ai_ticket: unknown;
    }[]
  >`
    with recursive reachable(object_id) as (
      select id from unnest(${seedFileIds}::uuid[]) as seed(id)
      union
      select child.id
      from reachable r
      join allrice_deliverable_versions dv on dv.object_id=r.object_id
        and dv.organization_id=${scope.organizationId}
        and dv.workspace_id=${scope.workspaceId}
        and dv.owner_id=${scope.ownerId}
      join allrice_workbench_artifacts a on a.version_id=dv.id
        and a.organization_id=dv.organization_id
        and a.workspace_id=dv.workspace_id
        and a.owner_id=dv.owner_id
        and a.request_id like ${brandMediaAiDeliveryPattern}
      join allrice_d_entry_task_queue q on q.id=a.run_id and q.source='prompt'
        and q.organization_id=a.organization_id
        and q.workspace_id=a.workspace_id
        and q.person_id=a.owner_id
      cross join lateral (
        select case
          when (q.input#>>'{brandMediaAi,sources,body,objectId}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then (q.input#>>'{brandMediaAi,sources,body,objectId}')::uuid
          else null
        end as id
        union
        select case
          when (pin->'file'->>'objectId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then (pin->'file'->>'objectId')::uuid
          else null
        end as id
        from jsonb_array_elements(
          coalesce(q.input#>'{brandMediaAi,sources,references}', '[]'::jsonb)
          || coalesce(q.input#>'{brandMediaAi,sources,topicReferences}', '[]'::jsonb)
        ) as pin
      ) child
      where child.id is not null
    )
    select dv.object_id, dv.id as version_id, a.run_id as artifact_run_id,
      a.request_id as artifact_request_id, q.input->'brandMediaAi' as ai_ticket
    from reachable r
    join allrice_deliverable_versions dv on dv.object_id=r.object_id
      and dv.organization_id=${scope.organizationId}
      and dv.workspace_id=${scope.workspaceId}
      and dv.owner_id=${scope.ownerId}
    join allrice_workbench_artifacts a on a.version_id=dv.id
      and a.organization_id=dv.organization_id
      and a.workspace_id=dv.workspace_id
      and a.owner_id=dv.owner_id
      and a.request_id like ${brandMediaAiDeliveryPattern}
    left join allrice_d_entry_task_queue q on q.id=a.run_id and q.source='prompt'
      and q.organization_id=a.organization_id
      and q.workspace_id=a.workspace_id
      and q.person_id=a.owner_id
    order by dv.object_id, dv.id`;

  // Step 2: Validate every reachable AI ticket & run 3-color DFS to reject any
  // cycle fail-closed while merging all transitive file/reference requirements.
  const aiByObject = new Map<string, (typeof lineageRows)[number][]>();
  const verifiedAiVersionIds = new Set<string>();
  const parsedTickets = new Map<
    string,
    NonNullable<ReturnType<typeof BrandMediaAiTicketSchema.safeParse>['data']>
  >();
  for (const row of lineageRows) {
    const ticket = BrandMediaAiTicketSchema.safeParse(row.ai_ticket).data;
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
    parsedTickets.set(normId(row.version_id), ticket);
    verifiedAiVersionIds.add(normId(row.version_id));
    const objKey = normId(row.object_id);
    const list = aiByObject.get(objKey);
    if (list) list.push(row);
    else aiByObject.set(objKey, [row]);
  }

  const dfsState = new Map<string, 'visiting' | 'visited'>();
  const visitObject = (rawObjectId: string) => {
    const objectId = normId(rawObjectId);
    const current = dfsState.get(objectId);
    if (current === 'visiting') {
      throw new DataAccessError('authorization_denied');
    }
    if (current === 'visited') return;
    dfsState.set(objectId, 'visiting');
    const aiRows = aiByObject.get(objectId) ?? [];
    for (const row of aiRows) {
      const ticket = parsedTickets.get(normId(row.version_id))!;
      const children: string[] = [];
      if (ticket.sources?.body) {
        mergeFileRequirement(fileReqs, {
          objectId: ticket.sources.body.objectId,
          versionId: ticket.sources.body.versionId,
          checksum: ticket.sources.body.checksum,
          mustBeUpload: false,
          mustBeImage: false,
          mustAllowWebp: true,
          mustFitExportLimit: false,
        });
        children.push(normId(ticket.sources.body.objectId));
      }
      for (const pin of [
        ...(ticket.sources?.references ?? []),
        ...(ticket.sources?.topicReferences ?? []),
      ]) {
        addRefPin(pin);
        if (pin.origin !== 'reference') {
          children.push(normId(pin.file.objectId));
        }
      }
      for (const childId of children) {
        visitObject(childId);
      }
    }
    dfsState.set(objectId, 'visited');
  };
  for (const seedId of seedFileIds) {
    visitObject(seedId);
  }

  const allRefIds = [...refReqs.keys()].sort();
  const allSourceFileIds = [...fileReqs.keys()].sort();
  const normalizedExtraExportedIds = extraExportedIds.map(normId);
  const extraExportedSet = new Set(normalizedExtraExportedIds);
  const allFileIds = [
    ...new Set([...allSourceFileIds, ...normalizedExtraExportedIds]),
  ].sort();

  // Step 3: Single-round global-lock-order authorization (exact parity with
  // server-wiring.ts:2019-2235). Zero cross-wave lock inversion.
  let allRefSourceIds: string[] = [];
  if (allRefIds.length > 0) {
    const locators = await tx<
      { id: string; source_id: string; publication: boolean }[]
    >`
      select r.id, s.id as source_id, s.publication_kind is not null as publication
      from allrice_knowledge_revisions r
      join allrice_knowledge_sources s on s.id=r.knowledge_source_id
      where r.id=any(${allRefIds}::uuid[]) and r.file_object_id is not null and r.status='published'
        and (s.organization_id=${scope.organizationId}
          or (s.publication_kind is null and s.ownership->>'scope'='platform'))`;
    const locatorById = new Map(locators.map((row) => [row.id, row]));
    for (const [revisionId, expectedSourceId] of refReqs) {
      const found = locatorById.get(revisionId);
      if (!found) fail('source_unavailable');
      if (found.source_id !== expectedSourceId)
        fail('source_reference_invalid');
    }
    allRefSourceIds = [
      ...new Set(locators.map(({ source_id }) => source_id)),
    ].sort();
  }

  if (lock) {
    if (allRefIds.length > 0) {
      await tx`select a.id from allrice_company_assets a
        join allrice_company_asset_publications p on a.id=p.asset_id
        join allrice_knowledge_revisions r on r.legacy_company_revision_id=p.revision_id
          and r.legacy_company_asset_id=a.id
        where r.id=any(${allRefIds}::uuid[]) order by a.id for share of a,p nowait`;
    }
    const origins = allRefSourceIds.length
      ? await tx<{ id: string }[]>`
          select origin_object_id as id from allrice_workbench_reference_bindings
            where source_id=any(${allRefSourceIds}::uuid[]) and organization_id=${scope.organizationId}
          union
          select v.object_id from allrice_knowledge_revisions r
            join allrice_deliverable_versions v on v.id=r.source_artifact_version_id
              and v.organization_id=r.organization_id
            where r.knowledge_source_id=any(${allRefSourceIds}::uuid[])
              and v.organization_id=${scope.organizationId}`
      : [];
    const originIds = origins.map(({ id }) => id).sort();
    const policyFileIds = [...new Set([...allFileIds, ...originIds])].sort();
    if (originIds.length > 0) {
      await tx`select m.id from allrice_memberships m
        where m.user_id=${scope.ownerId} and m.organization_id=${scope.organizationId} and m.active
          and m.workspace_id<>${scope.workspaceId}
          and exists(select 1 from allrice_storage_objects o where o.id=any(${originIds}::uuid[])
            and o.workspace_id=m.workspace_id and o.organization_id=m.organization_id)
        order by m.id for share nowait`;
    }
    if (policyFileIds.length > 0) {
      await tx`select object_id from allrice_workbench_file_policies
        where organization_id=${scope.organizationId} and (
          object_id=any(${policyFileIds}::uuid[])
          or reference_source_id in (select knowledge_source_id
            from allrice_knowledge_revisions where file_object_id=any(${policyFileIds}::uuid[]))
          or series_id in (select series_id from allrice_deliverable_versions where object_id=any(${policyFileIds}::uuid[]))
        ) order by object_id for share nowait`;
    }
    if (originIds.length > 0) {
      await tx`select o.id from allrice_storage_objects o
        join allrice_workspaces w on w.id=o.workspace_id
        where o.id=any(${originIds}::uuid[]) and o.organization_id=${scope.organizationId}
        order by o.id for share of o,w nowait`;
    }
    if (allRefSourceIds.length > 0) {
      await tx`select source_id from allrice_workbench_reference_bindings
        where source_id=any(${allRefSourceIds}::uuid[]) and organization_id=${scope.organizationId}
        order by source_id for share nowait`;
      const sources = await tx<{ ownership: unknown }[]>`
        select ownership from allrice_knowledge_sources
        where id=any(${allRefSourceIds}::uuid[]) or id in (
          select knowledge_source_id from allrice_knowledge_revisions
          where file_object_id=any(${originIds}::uuid[]) and organization_id=${scope.organizationId}
        ) order by id for share nowait`;
      const departments = new Set(
        principal.departmentId ? [principal.departmentId] : [],
      );
      for (const { ownership } of sources) {
        const parsed = ContentOwnershipSchema.safeParse(ownership).data;
        if (
          parsed?.scope === 'department' &&
          parsed.organizationId === scope.organizationId
        ) {
          departments.add(parsed.departmentId);
        }
      }
      if (departments.size > 0) {
        await tx`select id from allrice_departments where organization_id=${scope.organizationId}
          and id=any(${[...departments].sort()}::uuid[]) order by id for share nowait`;
      }
      await tx`select object_id from allrice_workbench_file_policies
        where reference_source_id=any(${allRefSourceIds}::uuid[]) and organization_id=${scope.organizationId}
        order by object_id for share nowait`;
      await tx`select id from allrice_knowledge_revisions
        where id=any(${allRefIds}::uuid[]) and knowledge_source_id=any(${allRefSourceIds}::uuid[])
        order by id for share nowait`;
    }
  }

  if (allRefIds.length > 0) {
    const processing = await tx<{ revision_id: string; state: string }[]>`
      select revision_id, state from allrice_knowledge_processing
      where revision_id=any(${allRefIds}::uuid[]) order by revision_id
      ${lock ? tx`for share nowait` : tx``}`;
    const stateByRev = new Map(
      processing.map(({ revision_id, state }) => [revision_id, state]),
    );
    const readyRefs = await tx<
      {
        id: string;
        source_id: string;
        publication: boolean;
        bound: boolean;
        definition: unknown;
        checksum: string;
        size_bytes: number | string;
      }[]
    >`
      select r.id, s.id as source_id, s.publication_kind is not null as publication,
        (s.publication_kind is null and s.legacy_company_asset_id is null
          and exists(
            select 1 from allrice_workbench_reference_bindings b
            where b.source_id=s.id and b.organization_id=s.organization_id
          )) as bound,
        r.definition, o.checksum, o.size_bytes
      from allrice_knowledge_revisions r
      join allrice_knowledge_sources s on s.id=r.knowledge_source_id and s.status='active'
      join allrice_storage_objects o on o.id=r.file_object_id and o.state='ready'
        and o.deleted_at is null and o.immutable
        and (o.retention_until is null or o.retention_until>clock_timestamp())
      where r.id=any(${allRefIds}::uuid[]) and r.status='published'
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
      order by o.id, s.id, r.id ${lock ? tx`for share of o nowait` : tx``}`;
    const activeSources = new Set(
      (
        await readDeliverableReferenceRevisions(
          tx,
          { ...context, workspaceId: scope.workspaceId },
          principal,
          allRefSourceIds,
        )
      )
        .filter(({ status }) => status === 'active')
        .map(({ sourceId }) => sourceId),
    );
    const readyById = new Map(readyRefs.map((row) => [row.id, row]));
    for (const [revisionId, expectedSourceId] of refReqs) {
      const row = readyById.get(revisionId);
      if (
        !row ||
        row.source_id !== expectedSourceId ||
        !activeSources.has(row.source_id) ||
        !Object.values(
          projectReferenceReadCapabilities(
            true,
            row.publication,
            {
              ...row,
              size_bytes: Number(row.size_bytes),
              state: stateByRev.get(row.id),
            },
            row.bound,
          ),
        ).some(Boolean)
      ) {
        fail('source_unavailable');
      }
    }
  }

  // Batch verify storage objects, policies, sessions, artifacts, versions for
  // ALL source files + AI ancestors + extraExportedIds in ONE sorted pass.
  const policies = await readWorkbenchFilePolicies(tx, principal, allFileIds);
  for (const objectId of allFileIds) {
    if (policies.get(objectId)?.canRead === false) {
      throw new DataAccessError('authorization_denied');
    }
  }

  const storageRows = await tx<SourceStorageRow[]>`
    select o.id, o.organization_id, o.workspace_id, o.owner_id, o.object_key,
      o.category, o.media_type, o.size_bytes, o.checksum, o.immutable,
      o.retention_until, o.deleted_at
    from allrice_storage_objects o
    join allrice_workspaces w on w.id=o.workspace_id and w.archived_at is null
    where o.id=any(${allFileIds}::uuid[])
      and o.organization_id=${scope.organizationId}
      and o.workspace_id=${scope.workspaceId}
      and o.owner_id=${scope.ownerId}
      and o.state='ready' and o.deleted_at is null and o.immutable
      and (o.retention_until is null or o.retention_until>clock_timestamp())
      and not exists(select 1 from allrice_knowledge_revisions r where r.file_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_materials m where m.object_id=o.id)
      and not exists(select 1 from allrice_company_run_assets a where a.material_object_id=o.id)
    order by o.id ${lock ? tx`for share of o,w nowait` : tx``}`;
  const storageById = new Map(storageRows.map((row) => [normId(row.id), row]));

  const generatedImages = frozen.images.flatMap((image) =>
    image.source === 'generated' && 'operationId' in image && image.operationId
      ? [
          {
            file: {
              ...image.file,
              objectId: normId(image.file.objectId),
            },
            operationId: normId(image.operationId),
          },
        ]
      : [],
  );
  const generatedOpIds = [
    ...new Set(generatedImages.map((image) => image.operationId)),
  ].sort();

  if (lock) {
    await tx`select s.id from allrice_chat_sessions s
      where s.organization_id=${scope.organizationId}
        and s.workspace_id=${scope.workspaceId}
        and s.owner_id=${scope.ownerId}
        and (
          s.id in (
            select dv.session_id from allrice_deliverable_versions dv
            where dv.object_id=any(${allFileIds}::uuid[])
              and dv.organization_id=${scope.organizationId}
              and dv.workspace_id=${scope.workspaceId}
              and dv.owner_id=${scope.ownerId}
              and dv.session_id is not null
          )
          ${
            generatedOpIds.length > 0
              ? tx`or s.id in (
                  select i.session_id from allrice_image_operations i
                  where i.id=any(${generatedOpIds}::uuid[])
                    and i.organization_id=${scope.organizationId}
                    and i.workspace_id=${scope.workspaceId}
                    and i.owner_id=${scope.ownerId}
                )`
              : tx``
          }
        )
      order by s.id for share of s nowait`;
    await tx`select a.version_id from allrice_workbench_artifacts a
      join allrice_deliverable_versions dv on dv.id=a.version_id
        and dv.organization_id=a.organization_id and dv.workspace_id=a.workspace_id and dv.owner_id=a.owner_id
      where dv.object_id=any(${allFileIds}::uuid[]) and a.organization_id=${scope.organizationId}
        and a.workspace_id=${scope.workspaceId} and a.owner_id=${scope.ownerId}
      order by a.version_id for share of a nowait`;
  }

  const versionRows = await tx<
    {
      id: string;
      object_id: string;
      session_id: string | null;
      platform_test_run_id: string | null;
      session_ok: boolean;
      provenance_kind: string | null;
      artifact_request_id: string | null;
    }[]
  >`
    select dv.id, dv.object_id, dv.session_id, dv.platform_test_run_id,
      (s.id is not null and coalesce(s.employee_instance_id, s.employee_assignment_id)=${scope.instanceId}) as session_ok,
      a.provenance->>'kind' as provenance_kind,
      a.request_id as artifact_request_id
    from allrice_deliverable_versions dv
    left join allrice_chat_sessions s on s.id=dv.session_id
      and s.organization_id=dv.organization_id and s.workspace_id=dv.workspace_id and s.owner_id=dv.owner_id
    left join allrice_workbench_artifacts a on a.version_id=dv.id
      and a.organization_id=dv.organization_id and a.workspace_id=dv.workspace_id and a.owner_id=dv.owner_id
    where dv.object_id=any(${allFileIds}::uuid[])
      and dv.organization_id=${scope.organizationId}
      and dv.workspace_id=${scope.workspaceId}
      and dv.owner_id=${scope.ownerId}
    order by dv.object_id, dv.id ${lock ? tx`for share of dv nowait` : tx``}`;
  const versionsByObject = new Map<string, (typeof versionRows)[number][]>();
  for (const row of versionRows) {
    const objKey = normId(row.object_id);
    const list = versionsByObject.get(objKey);
    if (list) list.push(row);
    else versionsByObject.set(objKey, [row]);
  }

  const allObjects = new Map<string, StorageObject>();
  for (const [objectId, req] of fileReqs) {
    const stored = storageById.get(objectId);
    if (!stored) fail('source_unavailable');
    if (stored.checksum !== req.checksum) fail('source_changed');
    if (
      req.mustFitExportLimit &&
      Number(stored.size_bytes) > platformFileMaximumBytes
    )
      fail('export_file_too_large');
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
        ? versions.find((row) => normId(row.id) === req.versionId)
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
          candidate.artifact_request_id?.startsWith(
            brandMediaAiDeliveryPrefix,
          ) &&
          !verifiedAiVersionIds.has(normId(candidate.id))
        ) {
          // Concurrent AI artifact appeared after Step 1 expansion: fail-closed.
          fail('source_changed');
        }
      }
    } else if (req.versionId || stored.category !== 'uploads') {
      fail('source_unavailable');
    }
    allObjects.set(objectId, toStorageObject(stored));
  }

  if (generatedImages.length > 0) {
    const operations = await tx<
      { id: string; result: { modelContent?: string } | null }[]
    >`
      select i.id, i.result from allrice_image_operations i
      join allrice_chat_sessions s on s.id=i.session_id
        and s.organization_id=i.organization_id and s.workspace_id=i.workspace_id and s.owner_id=i.owner_id
      where i.id=any(${generatedOpIds}::uuid[])
        and i.organization_id=${scope.organizationId}
        and i.workspace_id=${scope.workspaceId}
        and i.owner_id=${scope.ownerId}
        and i.status='succeeded'
        and coalesce(s.employee_instance_id, s.employee_assignment_id)=${scope.instanceId}
      order by i.id ${lock ? tx`for share of i nowait` : tx``}`;
    const opById = new Map(operations.map((row) => [normId(row.id), row]));
    for (const image of generatedImages) {
      const op = opById.get(image.operationId);
      if (!op) fail('source_unavailable');
      let receipt: unknown = null;
      try {
        receipt = JSON.parse(op.result?.modelContent ?? 'null');
      } catch {
        fail('source_unavailable');
      }
      const parsedReceipt =
        receipt && typeof receipt === 'object' && !Array.isArray(receipt)
          ? (receipt as { objectId?: unknown; checksum?: unknown })
          : null;
      if (
        !parsedReceipt ||
        typeof parsedReceipt.objectId !== 'string' ||
        typeof parsedReceipt.checksum !== 'string' ||
        normId(parsedReceipt.objectId) !== image.file.objectId ||
        parsedReceipt.checksum !== image.file.checksum
      ) {
        fail('source_changed');
      }
    }
  }

  const bodyObject = allObjects.get(normId(frozen.body.objectId));
  if (!bodyObject) fail('source_unavailable');
  if (
    bodyObject.mediaType !== 'text/plain' &&
    bodyObject.mediaType !== 'text/markdown' &&
    !bodyObject.mediaType.startsWith('text/')
  ) {
    fail('body_text_unavailable');
  }
  const imageObjects = frozen.images.map((image) => {
    const object = allObjects.get(normId(image.file.objectId));
    if (!object) fail('source_unavailable');
    return { image, object };
  });

  // Cover every source file, AI ancestor, reference AND any replayed exported
  // object in the retention expiry barrier.
  const assertSourcesDeadline = await readBrandMediaSourceDeadline(
    tx,
    allFileIds,
    allRefIds,
  );
  const exportedStorage = new Map<string, SourceStorageRow>();
  for (const id of extraExportedSet) {
    const row = storageById.get(id);
    if (row) exportedStorage.set(id, row);
  }
  return {
    bodyObject,
    imageObjects,
    exportedStorage,
    versionsByObject,
    assertSourcesDeadline,
  };
}

function parseStoredExportRecord(rawResponse: unknown) {
  const stored = BrandMediaExportStoredRecordSchema.safeParse(rawResponse);
  if (stored.success) return stored.data;
  fail('request_conflict');
}

/** Fail-closed replay verification against the FROZEN export-time sources
 * (never trusting mutable later article revisions) and the exported objects
 * themselves (policies, immutability, retention deadline, session scope). */
async function verifyReplayedExport(
  tx: Tx,
  context: BrandContentIdentity,
  principal: ContentPrincipal,
  scope: BrandMediaScope,
  threadId: string,
  rawResponse: unknown,
  lock: boolean,
) {
  const stored = parseStoredExportRecord(rawResponse);
  const saved = stored.receipt;
  if (normId(saved.sessionId) !== normId(threadId)) {
    throw new DataAccessError('authorization_denied');
  }
  const exported = [saved.deliverable, ...saved.images];
  const exportedIds = exported.map((item) => item.objectId);
  const { exportedStorage, versionsByObject, assertSourcesDeadline } =
    await assertExportSources(
      tx,
      context,
      principal,
      scope,
      stored.frozenSources,
      lock,
      exportedIds,
    );
  for (const item of exported) {
    const storageRow = exportedStorage.get(normId(item.objectId));
    const versionRow = (versionsByObject.get(normId(item.objectId)) ?? []).find(
      (row) => normId(row.id) === normId(item.versionId),
    );
    if (
      !storageRow ||
      !storageRow.immutable ||
      storageRow.checksum !== item.checksum ||
      !versionRow ||
      !versionRow.session_ok ||
      versionRow.platform_test_run_id !== null ||
      !versionRow.session_id ||
      normId(versionRow.session_id) !== normId(saved.sessionId)
    ) {
      fail('source_unavailable');
    }
  }
  return {
    receipt: saved,
    assertSourcesDeadline,
  };
}

function sameArticleAndFrozenSources(
  current: BrandMediaArticle,
  expected: BrandMediaArticle,
  currentTopicRefs: BrandMediaArticle['references'],
  expectedFrozen: BrandMediaExportFrozenSources,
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
    current.body?.objectId !== expectedFrozen.body.objectId ||
    current.body?.versionId !== expectedFrozen.body.versionId ||
    current.body?.checksum !== expectedFrozen.body.checksum ||
    current.images.length !== expectedFrozen.images.length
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
  return (
    brandContentDigest(current.images) ===
      brandContentDigest(expectedFrozen.images) &&
    brandContentDigest(current.references) ===
      brandContentDigest(expectedFrozen.references) &&
    brandContentDigest(currentTopicRefs) ===
      brandContentDigest(expectedFrozen.topicReferences)
  );
}

async function pinArticleShareNowait(
  tx: Tx,
  scope: BrandMediaScope,
  articleId: string,
) {
  const [pinned] = await tx<{ id: string }[]>`
    select id from allrice_brand_media_articles
    where organization_id=${scope.organizationId}
      and workspace_id=${scope.workspaceId}
      and owner_id=${scope.ownerId}
      and instance_id=${scope.instanceId}
      and id=${articleId}
    for share nowait`;
  if (!pinned) fail('not_found');
  return readArticle(tx, scope, articleId, false);
}

async function runExportTransaction<T>(
  db: Db,
  access: DEntryBrandMediaAccess,
  run: (tx: Tx) => Promise<T>,
  readOnly = false,
) {
  try {
    return await employeeAccessTransaction(
      db,
      run,
      readOnly
        ? {
            mode: 'isolation level repeatable read read only',
            retryLockBusy: () => !access.signal.aborted,
            retryDeadlock: true,
            retrySite: 'brand_media_export_read',
          }
        : {
            retryLockBusy: () => !access.signal.aborted,
            retryDeadlock: true,
            retrySite: 'brand_media_export_write',
          },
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
  callerAccess: DEntryBrandMediaAccess,
  db: Db = getDatabase(),
): Promise<BrandMediaExportResult> {
  if (!brandMediaPluginPublished)
    throw new EmployeeModuleError('module_unavailable');
  const access = {
    ...callerAccess,
    identity: DEntryIdentitySchema.parse(callerAccess.identity),
  };
  const fields = BrandMediaExportInputSchema.parse(raw);
  const input = {
    ...fields,
    workspaceId: normId(fields.workspaceId),
    instanceId: normId(fields.instanceId),
  };
  const { threadId } = access.identity;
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
    access,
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
          threadId,
          existing.response,
          false,
        );
        assertRequestLive(access, assertLogin, replayed.assertSourcesDeadline);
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
      const topic = await readTopic(tx, scope, article.topicId, false);
      const frozenSources: BrandMediaExportFrozenSources = {
        body: article.body,
        images: article.images,
        references: article.references,
        topicReferences: topic.references,
      };
      const sources = await assertExportSources(
        tx,
        context,
        principal,
        scope,
        frozenSources,
        false,
      );
      assertRequestLive(access, assertLogin, sources.assertSourcesDeadline);
      return {
        kind: 'export' as const,
        scope,
        article,
        frozenSources,
        bodyObject: sources.bodyObject,
        imageObjects: sources.imageObjects,
        assertLogin,
        assertSourcesDeadline: sources.assertSourcesDeadline,
      };
    },
    true,
  );
  if (prepared.kind === 'replay') return prepared.result;

  const { scope, article, frozenSources, bodyObject, imageObjects } = prepared;
  const checkLiveBeforeIo = () =>
    assertRequestLive(
      access,
      prepared.assertLogin,
      prepared.assertSourcesDeadline,
    );

  // Phase 2: Read verified source bytes and build per-attempt export payloads
  // completely outside any SQL transaction (zero locks held during I/O).
  // Per-attempt randomUUID() object IDs guarantee failed/aborted/swept attempts
  // never poison requestId and concurrent same-requestId attempts never collide.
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
        if (error.code === 'preview_too_large') fail('export_file_too_large');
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
    fail('body_text_unavailable');
  }
  if (bodyText.includes('\u0000')) fail('body_text_unavailable');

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
    const objectId = randomUUID();
    const checksum = sha256Checksum(bytes);
    plannedImages.push({
      slot: `image:${index}`,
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
    fail('export_file_too_large');
  const markdownObjectId = randomUUID();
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
  const attemptObjectIds = plannedAll.map((item) => item.object.id);
  const requestLock = brandContentDigest({ ...scope, requestId: requestKey });

  // Phase 3: Reserve THIS attempt's private storage objects & quota in one
  // short O(1) SQL transaction.
  // Global lock order: quota mutex (seed 42) -> scope/thread -> request lock (seed 0) -> binding -> sources -> article -> storage objects.
  const reserved = await runExportTransaction(db, access, async (tx) => {
    await lockWorkspaceStorageQuota(
      tx,
      scope.organizationId,
      scope.workspaceId,
    );
    const {
      scope: liveScope,
      principal,
      assertLogin,
    } = await authorizeExportAccess(
      tx,
      context,
      input,
      access,
      true,
      requestLock,
    );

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
        threadId,
        existingReceipt.response,
        true,
      );
      assertRequestLive(access, assertLogin, replayed.assertSourcesDeadline);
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
    const snapshotTopic = await readTopic(
      tx,
      liveScope,
      snapshotArticle.topicId,
      false,
    );
    if (
      !sameArticleAndFrozenSources(
        snapshotArticle,
        article,
        snapshotTopic.references,
        frozenSources,
      )
    ) {
      fail('source_changed');
    }
    const sources = await assertExportSources(
      tx,
      context,
      principal,
      liveScope,
      frozenSources,
      true,
    );
    const currentArticle = await pinArticleShareNowait(
      tx,
      liveScope,
      input.articleId,
    );
    if (currentArticle.revision !== input.expectedRevision)
      fail('version_conflict');
    const currentTopic = await readTopic(
      tx,
      liveScope,
      currentArticle.topicId,
      false,
    );
    if (
      !sameArticleAndFrozenSources(
        currentArticle,
        article,
        currentTopic.references,
        frozenSources,
      )
    ) {
      fail('source_changed');
    }

    // Reclaim any stale crash-orphaned pending reservations (>2 min old) for
    // this exact (scope, requestKey, inputDigest) before computing quota and
    // concurrency caps, using deterministic ascending lock order with SKIP LOCKED.
    const stalePendingRows = await tx<SourceStorageRow[]>`
      with stale as (
        select o.id
        from allrice_storage_objects o
        where o.organization_id=${liveScope.organizationId}
          and o.workspace_id=${liveScope.workspaceId}
          and o.owner_id=${liveScope.ownerId}
          and o.category='exports'
          and o.state='pending'
          and o.created_at < clock_timestamp() - interval '2 minutes'
          and exists(
            select 1 from allrice_audit_events e
            where e.organization_id=o.organization_id
              and e.workspace_id=o.workspace_id
              and e.actor_id=o.owner_id
              and e.occurred_at >= o.created_at - interval '1 minute'
              and e.occurred_at <= o.created_at + interval '1 minute'
              and e.action='artifact.native_delivery.reserve'
              and e.resource_type='storage_object'
              and e.resource_id=o.id
              and e.reason='brand_media_article_export'
              and e.metadata->>'brandMediaExportRequestKey'=${requestKey}
              and e.metadata->>'brandMediaExportInputDigest'=${inputDigest}
              and e.metadata->>'brandMediaExportInstanceId'=${liveScope.instanceId}
          )
        order by o.id
        for update skip locked
      )
      update allrice_storage_objects o
      set state='deleted', deleted_at=clock_timestamp(), updated_at=clock_timestamp()
      from stale s
      where o.id=s.id
      returning o.id, o.organization_id, o.workspace_id, o.owner_id, o.object_key,
        o.category, o.media_type, o.size_bytes, o.checksum, o.immutable,
        o.retention_until, o.deleted_at`;
    const staleTombstones = stalePendingRows.map((row) => ({
      ...toStorageObject(row),
      immutable: false,
      deletedAt: row.deleted_at?.toISOString() ?? new Date().toISOString(),
    }));

    const neededBytes = plannedAll.reduce(
      (total, item) => total + item.object.sizeBytes,
      0,
    );
    // Because requestLock + allrice_brand_content_requests guarantee at most
    // 1x committed bytes per (scope, requestKey, inputDigest) and Phase 5
    // immediately tombstones all sibling/orphan pending rows, deduct in-flight
    // pending bytes for this identical request while capping concurrent attempts
    // to MAX_INFLIGHT_SAME_REQUEST_ATTEMPTS (2) and reporting quota vs busy
    // failures distinctly.
    const [budget] = await tx<
      { within_quota: boolean; within_concurrency_cap: boolean }[]
    >`
      with same_request_pending as (
        select
          coalesce(sum(o.size_bytes), 0)::bigint as bytes,
          count(*)::int as obj_count
        from allrice_storage_objects o
        where o.organization_id=${liveScope.organizationId}
          and o.workspace_id=${liveScope.workspaceId}
          and o.owner_id=${liveScope.ownerId}
          and o.category='exports'
          and o.state='pending'
          and exists(
            select 1 from allrice_audit_events e
            where e.organization_id=o.organization_id
              and e.workspace_id=o.workspace_id
              and e.actor_id=o.owner_id
              and e.occurred_at >= o.created_at - interval '1 minute'
              and e.occurred_at <= o.created_at + interval '1 minute'
              and e.action='artifact.native_delivery.reserve'
              and e.resource_type='storage_object'
              and e.resource_id=o.id
              and e.reason='brand_media_article_export'
              and e.metadata->>'brandMediaExportRequestKey'=${requestKey}
              and e.metadata->>'brandMediaExportInputDigest'=${inputDigest}
              and e.metadata->>'brandMediaExportInstanceId'=${liveScope.instanceId}
          )
      )
      select
        (
          q.limit_bytes is null
          or q.limit_bytes - (
            coalesce(sum(o.size_bytes) filter (where o.state<>'deleted'), 0)
            - (select bytes from same_request_pending)
          ) >= ${neededBytes}
        ) as within_quota,
        (
          (select obj_count from same_request_pending) < ${plannedAll.length * MAX_INFLIGHT_SAME_REQUEST_ATTEMPTS}
        ) as within_concurrency_cap
      from allrice_workspaces w
      left join allrice_storage_quotas q
        on q.organization_id=w.organization_id and q.workspace_id=w.id
      left join allrice_storage_objects o
        on o.organization_id=w.organization_id and o.workspace_id=w.id
      where w.organization_id=${liveScope.organizationId}
        and w.id=${liveScope.workspaceId} and w.archived_at is null
      group by q.limit_bytes`;
    if (!budget) throw new DataAccessError('authorization_denied');
    if (!budget.within_quota) throw new DataAccessError('quota_exceeded');
    if (!budget.within_concurrency_cap) throw new EmployeeAccessBusyError();

    const insertRows = plannedAll.map((item) => ({
      id: item.object.id,
      object_key: item.object.key,
      media_type: item.object.mediaType,
      size_bytes: item.object.sizeBytes,
      checksum: item.object.checksum,
    }));
    const reserveMeta = {
      brandMediaExportRequestKey: requestKey,
      brandMediaExportInputDigest: inputDigest,
      brandMediaExportInstanceId: liveScope.instanceId,
    };
    const inserted = await tx<{ created_at: Date }[]>`
      insert into allrice_storage_objects
        (id, organization_id, workspace_id, owner_id, object_key, category, media_type, size_bytes, checksum, visibility, immutable, created_at, updated_at)
      select row.id, ${liveScope.organizationId}, ${liveScope.workspaceId}, ${liveScope.ownerId},
        row.object_key, 'exports', row.media_type, row.size_bytes, row.checksum, 'private', true, ts.now, ts.now
      from (select clock_timestamp() as now) ts,
        jsonb_to_recordset(${tx.json(insertRows)}::jsonb)
          as row(id uuid, object_key text, media_type text, size_bytes bigint, checksum text)
      returning created_at`;
    const reservedAt = inserted[0]!.created_at;
    await tx`
      insert into allrice_audit_events
        (organization_id, workspace_id, actor_id, action, resource_type, resource_id, decision, reason, metadata, occurred_at)
      select ${liveScope.organizationId}, ${liveScope.workspaceId}, ${liveScope.ownerId},
        'artifact.native_delivery.reserve', 'storage_object', row.id, 'allowed', 'brand_media_article_export', ${tx.json(reserveMeta)}, ${reservedAt}
      from jsonb_to_recordset(${tx.json(insertRows)}::jsonb) as row(id uuid)`;

    assertRequestLive(access, assertLogin, sources.assertSourcesDeadline);
    return {
      kind: 'reserved' as const,
      assertLogin,
      assertSourcesDeadline: sources.assertSourcesDeadline,
      staleTombstones,
    };
  });
  if (reserved.kind === 'replay') return reserved.result;

  const deleteTombstonesFromStorage = async (tombstones: StorageObject[]) => {
    for (const tombstone of tombstones) {
      try {
        await storage.delete(tombstone);
      } catch {
        // Best-effort physical cleanup; sweeper retries any failed deletes.
      }
    }
  };

  // Transition any remaining pending attempt rows in deterministic ascending id
  // order, THEN read all deleted attempt rows in a separate READ COMMITTED
  // statement so EPQ-rechecked rows committed by a concurrent sweeper/sibling
  // are still observed and deleted from storage immediately.
  const tombstoneAttemptInTx = async (tx: Tx) => {
    await tx`
      with targets as (
        select id
        from allrice_storage_objects
        where id=any(${attemptObjectIds}::uuid[])
          and organization_id=${scope.organizationId}
          and workspace_id=${scope.workspaceId}
          and owner_id=${scope.ownerId}
          and category='exports'
          and state='pending'
        order by id
        for update
      )
      update allrice_storage_objects o
      set state='deleted', deleted_at=clock_timestamp(), updated_at=clock_timestamp()
      from targets t
      where o.id=t.id`;
    const rows = await tx<SourceStorageRow[]>`
      select o.id, o.organization_id, o.workspace_id, o.owner_id, o.object_key,
        o.category, o.media_type, o.size_bytes, o.checksum, o.immutable,
        o.retention_until, o.deleted_at
      from allrice_storage_objects o
      where o.id=any(${attemptObjectIds}::uuid[])
        and o.organization_id=${scope.organizationId}
        and o.workspace_id=${scope.workspaceId}
        and o.owner_id=${scope.ownerId}
        and o.category='exports'
        and o.state='deleted'
      order by o.id`;
    return rows.map((row) => ({
      ...toStorageObject(row),
      immutable: false,
      deletedAt: row.deleted_at?.toISOString() ?? new Date().toISOString(),
    }));
  };

  const abandonAttemptPending = async () => {
    let tombstones: StorageObject[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        tombstones = await db.begin((tx) => tombstoneAttemptInTx(tx));
        break;
      } catch (error) {
        if (!isRetryablePgLockError(error) || attempt === 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
      }
    }
    await deleteTombstonesFromStorage(tombstones);
  };

  try {
    if (reserved.staleTombstones.length > 0) {
      await deleteTombstonesFromStorage(reserved.staleTombstones);
    }
    // Phase 4: Write THIS attempt's export payloads to object storage outside
    // any DB transaction.
    for (const item of plannedAll) {
      assertRequestLive(
        access,
        reserved.assertLogin,
        reserved.assertSourcesDeadline,
      );
      try {
        await writeDEntryToolStorage(
          storage,
          item.object,
          item.bytes,
          access.signal,
        );
      } catch (error) {
        if (error instanceof RuntimePolicyError) {
          if (error.code === 'quota_exceeded')
            throw new DataAccessError('quota_exceeded');
          fail('request_conflict');
        }
        throw error;
      }
    }

    // Phase 5: Reauthorize under locks, allocate filenames, insert deliverable
    // versions, promote storage objects to ready, and persist idempotent receipt.
    const outcome = await runExportTransaction(db, access, async (tx) => {
      await lockWorkspaceStorageQuota(
        tx,
        scope.organizationId,
        scope.workspaceId,
      );
      const {
        scope: liveScope,
        principal,
        assertLogin,
      } = await authorizeExportAccess(
        tx,
        context,
        input,
        access,
        true,
        requestLock,
      );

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
          threadId,
          existingReceipt.response,
          true,
        );
        assertRequestLive(access, assertLogin, replayed.assertSourcesDeadline);
        // Concurrent sibling won the race: immediately reclaim THIS attempt's
        // unused pending objects inside the same transaction.
        const discardTombstones = await tombstoneAttemptInTx(tx);
        return {
          result: BrandMediaExportResultSchema.parse({
            ...replayed.receipt,
            replayed: true,
          }),
          discardTombstones,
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
      const snapshotTopic = await readTopic(
        tx,
        liveScope,
        snapshotArticle.topicId,
        false,
      );
      if (
        !sameArticleAndFrozenSources(
          snapshotArticle,
          article,
          snapshotTopic.references,
          frozenSources,
        )
      ) {
        fail('source_changed');
      }
      const sources = await assertExportSources(
        tx,
        context,
        principal,
        liveScope,
        frozenSources,
        true,
      );
      const currentArticle = await pinArticleShareNowait(
        tx,
        liveScope,
        input.articleId,
      );
      if (currentArticle.revision !== input.expectedRevision)
        fail('version_conflict');
      const currentTopic = await readTopic(
        tx,
        liveScope,
        currentArticle.topicId,
        false,
      );
      if (
        !sameArticleAndFrozenSources(
          currentArticle,
          article,
          currentTopic.references,
          frozenSources,
        )
      ) {
        fail('source_changed');
      }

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
        where id=any(${attemptObjectIds}::uuid[])
          and organization_id=${liveScope.organizationId}
          and workspace_id=${liveScope.workspaceId}
          and owner_id=${liveScope.ownerId}
          and category='exports' and visibility='private' and immutable
        order by id for update`;
      const lockedById = new Map(lockedObjects.map((row) => [row.id, row]));
      for (const item of plannedAll) {
        const row = lockedById.get(item.object.id);
        if (
          !row ||
          row.checksum !== item.object.checksum ||
          Number(row.size_bytes) !== item.object.sizeBytes ||
          row.media_type !== item.object.mediaType ||
          row.object_key !== item.object.key
        ) {
          fail('request_conflict');
        }
        if (row.deleted_at !== null || row.state !== 'pending') {
          throw new EmployeeAccessBusyError();
        }
      }

      // Single O(1) query for occupied filenames, then allocate in-memory
      // while holding the workspace storage-quota mutex (seed 42).
      const occupiedRows = await tx<{ file_name: string }[]>`
        with ${personalWorkbenchOrigins(tx, liveScope)}
        select file_name from origins where not (id=any(${attemptObjectIds}::uuid[]))
        union
        select p.file_name from allrice_workbench_file_policies p
        join allrice_storage_objects o on o.id=p.object_id
          and o.organization_id=p.organization_id and o.workspace_id=p.workspace_id and o.owner_id=p.owner_id
        where p.organization_id=${liveScope.organizationId}
          and p.workspace_id=${liveScope.workspaceId}
          and p.owner_id=${liveScope.ownerId}
          and not (p.object_id=any(${attemptObjectIds}::uuid[]))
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

      const promoted = await tx<{ id: string }[]>`
        update allrice_storage_objects
        set state='ready', updated_at=clock_timestamp()
        where id=any(${attemptObjectIds}::uuid[])
          and organization_id=${liveScope.organizationId}
          and workspace_id=${liveScope.workspaceId}
          and owner_id=${liveScope.ownerId}
          and category='exports' and state='pending'
          and visibility='private' and immutable and deleted_at is null
        returning id`;
      if (promoted.length !== attemptObjectIds.length)
        throw new EmployeeAccessBusyError();

      // Reclaim any sibling or crash-orphaned pending reservations for this
      // exact (scope, requestKey, inputDigest) inside the committing tx using
      // deterministic ascending lock order + SKIP LOCKED so concurrent
      // abandonAttemptPending cleanups never deadlock.
      const siblingPendingRows = await tx<SourceStorageRow[]>`
        with targets as (
          select o.id
          from allrice_storage_objects o
          where o.organization_id=${liveScope.organizationId}
            and o.workspace_id=${liveScope.workspaceId}
            and o.owner_id=${liveScope.ownerId}
            and o.category='exports'
            and o.state='pending'
            and not (o.id=any(${attemptObjectIds}::uuid[]))
            and exists(
              select 1 from allrice_audit_events e
              where e.organization_id=o.organization_id
                and e.workspace_id=o.workspace_id
                and e.actor_id=o.owner_id
                and e.occurred_at >= o.created_at - interval '1 minute'
                and e.occurred_at <= o.created_at + interval '1 minute'
                and e.action='artifact.native_delivery.reserve'
                and e.resource_type='storage_object'
                and e.resource_id=o.id
                and e.reason='brand_media_article_export'
                and e.metadata->>'brandMediaExportRequestKey'=${requestKey}
                and e.metadata->>'brandMediaExportInputDigest'=${inputDigest}
                and e.metadata->>'brandMediaExportInstanceId'=${liveScope.instanceId}
            )
          order by o.id
          for update skip locked
        )
        update allrice_storage_objects o
        set state='deleted', deleted_at=clock_timestamp(), updated_at=clock_timestamp()
        from targets t
        where o.id=t.id
        returning o.id, o.organization_id, o.workspace_id, o.owner_id, o.object_key,
          o.category, o.media_type, o.size_bytes, o.checksum, o.immutable,
          o.retention_until, o.deleted_at`;
      const discardTombstones = siblingPendingRows.map((row) => ({
        ...toStorageObject(row),
        immutable: false,
        deletedAt: row.deleted_at?.toISOString() ?? new Date().toISOString(),
      }));

      const [articleDeliverable, ...imageDeliverables] = deliverables;
      const receipt: BrandMediaExportReceipt =
        BrandMediaExportReceiptSchema.parse({
          articleId: currentArticle.id,
          articleRevision: currentArticle.revision,
          sessionId: threadId,
          deliverable: articleDeliverable!,
          images: imageDeliverables,
        });
      const storedRecord = BrandMediaExportStoredRecordSchema.parse({
        receipt,
        frozenSources,
      });

      await tx`
        insert into allrice_brand_content_requests
          (organization_id, workspace_id, owner_id, instance_id, request_id, input_digest, authority, response)
        values (${liveScope.organizationId}, ${liveScope.workspaceId}, ${liveScope.ownerId}, ${liveScope.instanceId},
          ${requestKey}, ${inputDigest}, 'user', ${tx.json(storedRecord)})`;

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

      assertRequestLive(access, assertLogin, sources.assertSourcesDeadline);
      return {
        result: BrandMediaExportResultSchema.parse({
          ...receipt,
          replayed: false,
        }),
        discardTombstones,
      };
    });

    if (outcome.discardTombstones.length > 0) {
      await deleteTombstonesFromStorage(outcome.discardTombstones);
    }
    return outcome.result;
  } catch (error) {
    await abandonAttemptPending().catch(() => undefined);
    throw error;
  }
}
