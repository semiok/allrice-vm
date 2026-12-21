import { isDeepStrictEqual } from 'node:util';
import {
  AddEmployeeModuleInputSchema,
  BrandMediaArticleSubmissionSchema,
  BrandMediaGenerateInputSchema,
  BrandMediaInvocationSchema,
  EmployeeExecutionSnapshotSchema,
  EmployeeManifestSchema,
  brandMediaTools,
  brandMediaIntentReferences,
  allRiceToolManifest,
  withPlatformImageTools,
  brandMediaUsage,
  brandMediaSkillId,
  type BrandMediaInvocation,
  type BrandMediaGenerateInput,
  type SkillCapability,
  type EmployeeExecutionSnapshot,
  BrandMediaMutationResultSchema,
  BrandMediaCalendarReadSchema,
  BrandMediaPublicationPlatformSchema,
  BrandMediaReadInputSchema,
  BrandMediaReadResultSchema,
  BrandMediaReferencesSchema,
  BrandMediaImagesSchema,
  BrandMediaFileSchema,
  BrandMediaToolReadSchema,
  ObjectKeySchema,
  ReferenceSelectionSchema,
  type ReferenceSelection,
  BrandMediaUserCommandSchema,
  BrandMediaWorkspaceCommandSchema,
  BrandMediaWorkspaceContextSchema,
  BrandMediaWorkspaceMutationResultSchema,
  BrandMediaWorkspaceReadResultSchema,
  EmployeeModuleBindingSchema,
  EmployeeModuleScopeSchema,
  UuidSchema,
  SetEmployeeModuleEnabledInputSchema,
  brandMediaModule,
  brandMediaPluginPublished,
  brandMediaPromptPreamble,
  brandMediaRelease,
  sameDEntryIdentity,
  decodeEmployeeFileMention,
  parseReferenceLink,
  type EmployeeFileMentionPin,
  type BrandMediaArticle,
  type DeliveryFormat,
  type RunSnapshot,
  type BrandMediaHistoryProof,
  type ContentPrincipal,
  type BrandMediaReadInput,
  type BrandMediaReadResult,
  type BrandMediaTopic,
  type BrandMediaWorkspaceBootstrapInput,
  type BrandMediaWorkspaceBootstrapResult,
  type BrandMediaWorkspaceMutationResult,
  type BrandMediaWorkspaceReadResult,
  type DEntryIdentity,
  type DEntryModelDisclosureProof,
  type EmployeeModuleBinding,
  type DEntryAccountWorkbenchRoot,
  type RequestContext,
  type StorageObject,
} from '@allrice/contracts';
import { getDatabase } from '../core/client.ts';
import type { DEntryBusinessScope } from '../d-entry-business-authority.ts';
import { assertDEntryCutoverAdmission } from '../d-entry-account-cutover.ts';
import { assertLegacyBrandMediaWriter } from '../d-entry-release-policy.ts';
import {
  readContentPrincipal,
  withContentPrincipalReadSnapshot,
  type ContentIdentity,
} from '../content-maintenance.ts';
import { DataAccessError } from '../data.ts';
import { isPlatformAdmin } from '../platform-authority.ts';
import {
  readLiveEmployeePanelIdentity,
  requireEmployeePanelsAccess,
} from '../employee-panels-access.ts';
import {
  readOrdinaryReadyStorageObjects,
  readWorkbenchFilePolicies,
  scienceReceiptSchemaReady,
  workbenchOriginFileAccess,
  type StorageObjectRow,
} from '../workbench-file-access.ts';
import { businessDeliverablePredicate } from '../workbench-file-personal.ts';
import { employeeAccessTransaction } from '../employees/employee-access-cancellation.ts';
import {
  addEmployeeModuleBinding,
  EmployeeModuleError,
  readEmployeeModuleBinding,
  requireEmployeeModuleBinding,
  sameEmployeeModuleRelease,
  setEmployeeModuleBindingEnabled,
} from '../employees/employee-module-bindings.ts';
import {
  assertBrandContentFile,
  assertBrandContentImages,
  assertBrandContentSession,
  requireBrandContentScope,
} from '../brand-content/authority.ts';
import { readBrandContentBrandRows } from '../brand-content/reads.ts';
import {
  BrandContentError,
  brandContentDigest,
} from '../brand-content/rules.ts';
import { ReferenceRuntimeError } from '../reference-runtime.ts';
import { readReferenceHistorySources } from '../d-entry-material-history.ts';
import { referenceStorageObject } from '../reference-library.ts';
import { referenceReadCapabilities } from '../reference-image.ts';
import {
  applyBrandMediaUserCommand,
  iterateBrandMediaCalendarIds,
  readBrandMediaRecords,
  readArticle,
  readTopic,
  readBrandMediaWritingSource,
  submitBrandMediaArticleRecord,
  type BrandMediaScope,
} from './repository.ts';
import {
  brandMediaAiDeliveryPattern,
  brandMediaAiDeliveryPrefix,
  brandMediaAiObject,
} from './account-root.ts';
import { readBrandMediaSourceDeadline } from './delivery-access.ts';
import { BrandMediaError, brandMediaFail as fail } from './errors.ts';
import { observeAccountRead } from '../d-entry-account-observation.ts';
import type postgres from 'postgres';
import type { BrandContentIdentity } from '../brand-content/types.ts';
import { getEmployeeInstance } from '../employees/employee-instances.ts';
import {
  assertEmployeeChatToolExecution,
  assertEmployeeChatHumanSource,
  employeeChatIdentity,
  employeeChatUuid,
  type EmployeeChatCall,
} from '../employees/employee-chat-authority.ts';
import {
  skillBundleChecksum,
  skillBytesChecksum,
  validateFrozenSkill,
  readFrozenSkillResource,
} from '../skill-bundles.ts';
import {
  createChatSession,
  sendChatMessage,
  linkFileToSession,
} from '../workspace/service.ts';
import { readWorkspaceRunSnapshots } from '../execution/queue.ts';
import { ArtifactReviewError, readArtifactBytes } from '../artifact-review.ts';
import type { StoragePort } from '@allrice/contracts';

export { BrandMediaError } from './errors.ts';
export {
  exportBrandMediaArticle,
  renderBrandMediaExportMarkdown,
  sanitizeBrandMediaExportStem,
} from './export-deliverable.ts';
type Tx = postgres.TransactionSql;
type Db = ReturnType<typeof getDatabase>;

/** Built by the 4.0 HTTP adapter from the authenticated employee panel. */
type DEntryBrandMediaPanel = Readonly<{
  identity: DEntryIdentity;
  signal: AbortSignal;
}>;

export type DEntryBrandMediaAccess = DEntryBrandMediaPanel &
  Readonly<{ bindingRevision: number; assertLive?: () => void }>;

async function holdDEntryBrandMediaPanel(
  tx: Tx,
  context: BrandContentIdentity,
  scope: BrandMediaScope,
  access: DEntryBrandMediaPanel,
) {
  access.signal.throwIfAborted();
  if (!context.sessionId || (await isPlatformAdmin(context, tx)))
    throw new DataAccessError('authorization_denied');
  const current = await requireEmployeePanelsAccess(
    {
      ...context,
      sessionId: context.sessionId,
      workspaceId: scope.workspaceId,
    },
    {
      workspaceId: scope.workspaceId,
      employeeInstanceId: scope.instanceId,
      threadId: access.identity.threadId ?? undefined,
    },
    tx,
    { activeThread: true },
  );
  if (!sameDEntryIdentity(current, access.identity))
    throw new DataAccessError('authorization_denied');
  access.signal.throwIfAborted();
}

async function holdDEntryBrandMediaThread(
  tx: Tx,
  context: BrandContentIdentity,
  scope: BrandMediaScope,
  access: DEntryBrandMediaPanel,
) {
  if (!access.identity.threadId)
    throw new DataAccessError('authorization_denied');
  await holdDEntryBrandMediaPanel(tx, context, scope, access);
}

/** Uploads hold the current plugin grant through reservation and finalization. */
export async function requireDEntryBrandMediaWriteAccess(
  context: RequestContext,
  access: DEntryBrandMediaAccess,
  tx: Tx,
) {
  const scope = await requireBrandContentScope(
    tx,
    context,
    {
      workspaceId: access.identity.workspaceId,
      instanceId: access.identity.employeeInstanceId,
    },
    true,
  );
  await holdDEntryBrandMediaThread(tx, context, scope, access);
  await requireEmployeeModuleBinding(
    tx,
    scope,
    brandMediaRelease,
    access.bindingRevision,
  );
  access.signal.throwIfAborted();
}

// This is the only brand module adapter to the current core. MET-252/253 can
// replace named port imports here without moving business rules or duplicating
// bindings, requests, audit, permissions or native execution lifecycle.
export async function holdFileAuthority(
  tx: Tx,
  context: BrandContentIdentity,
  scope: BrandMediaScope,
  file: Parameters<typeof assertBrandContentFile>[3],
  lock: boolean,
) {
  if (!lock) return;
  // Use the core identity -> policy -> storage order before the existing
  // readers take their storage/version locks. Hold current ACL through COMMIT.
  const access = await workbenchOriginFileAccess(
    { ...context, workspaceId: scope.workspaceId },
    file.objectId,
    tx,
    true,
  );
  if (!access.canRead) {
    // Preserve the existing source/error checks and denial audit, then fail
    // closed even if a narrower reader ever admits this denied origin.
    await assertBrandContentFile(
      tx,
      context,
      scope,
      file,
      false,
      lock,
      'brand-media',
    );
    throw new DataAccessError('authorization_denied');
  }
}
async function assertImages(
  tx: Tx,
  context: BrandContentIdentity,
  scope: BrandMediaScope,
  images: BrandMediaArticle['images'],
  lock = true,
) {
  const uploads = images.flatMap((image) =>
    'origin' in image ? [{ origin: image.origin, file: image.file }] : [],
  );
  if (uploads.length)
    await assertPinnedBrandMediaSources(
      tx,
      context,
      scope,
      uploads,
      undefined,
      {
        lock,
        uploadedImages: true,
      },
    );
  const versioned = images.filter(
    (image): image is Exclude<typeof image, { origin: 'upload' }> =>
      !('origin' in image),
  );
  for (const image of versioned)
    await holdFileAuthority(tx, context, scope, image.file, lock);
  // Exact versions and generated-operation receipts remain core.
  await assertBrandContentImages(
    tx,
    context,
    scope,
    versioned.map((image, index) => ({
      file: image.file,
      sourceKind: image.source,
      operationId: image.operationId,
      slotKey: String(index),
      caption: '',
    })),
    lock,
    'brand-media',
  );
}
export async function assertBrandMediaUpload(
  tx: Tx,
  scope: BrandMediaScope,
  file: { objectId: string; checksum: string },
  lock: boolean,
  image = false,
) {
  const [uploaded] =
    await tx`select id from allrice_storage_objects where id=${file.objectId}
    and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId} and owner_id=${scope.ownerId}
    and category='uploads' and immutable and state='ready' and deleted_at is null and checksum=${file.checksum}
    and (${!image} or media_type in ('image/png','image/jpeg')) ${lock ? tx`for share` : tx``}`;
  if (!uploaded) fail('source_reference_invalid');
}
async function readBrandMediaReferences(
  tx: Tx,
  context: BrandContentIdentity,
  principal: ContentPrincipal,
  scope: BrandMediaScope,
  referenceIds: string[],
  lock: boolean,
  loadWritingMaterial = false,
) {
  if (!referenceIds.length)
    return {
      readableRefs: new Set<string>(),
      byRevision: new Map<string, never>(),
    };
  const { readableRefs } = await readReferenceHistorySources(
    tx,
    context,
    principal,
    scope,
    referenceIds,
    [],
    lock,
  );
  const physical = await tx<
    {
      id: string;
      source: string;
      publication: boolean;
      revision: number;
      file_name: string;
      description: string;
      definition: unknown;
      digest: string;
      ownership: unknown;
      checksum: string;
      size_bytes: number | string;
      text_ready: boolean;
    }[]
  >`
    select r.id, s.id as source, s.publication_kind is not null as publication
      ${
        loadWritingMaterial
          ? tx`,r.revision,r.file_name,r.description,r.definition,r.checksum as digest,s.ownership,
          o.checksum,o.size_bytes,exists(select 1 from allrice_knowledge_processing p
            where p.revision_id=r.id and p.state='ready') as text_ready`
          : tx``
      }
    from allrice_knowledge_revisions r
    join allrice_knowledge_sources s on s.id=r.knowledge_source_id
    join allrice_storage_objects o on o.id=r.file_object_id
    where r.id=any(${referenceIds}::uuid[]) and s.ownership is not null
      and (s.publication_kind is null or (
        o.organization_id=s.organization_id and o.workspace_id=s.workspace_id
        and exists(select 1 from allrice_workbench_file_policies p
          where p.reference_source_id=s.id and p.object_id=o.id)
        and not exists(select 1 from allrice_knowledge_revisions newer
          where newer.knowledge_source_id=s.id and newer.status='published'
            and newer.revision>r.revision)))`;
  const byRevision = new Map(physical.map((source) => [source.id, source]));
  return { readableRefs, byRevision };
}

/** Pin current source authority without hydrating the frozen text again.
 * Plain uploads and references use batched core readers. Retained artifact
 * origins still need their version and recursive provenance checks. */
export async function assertPinnedBrandMediaSources(
  tx: Tx,
  context: BrandContentIdentity,
  scope: BrandMediaScope,
  references: BrandMediaTopic['references'],
  published: ReadonlySet<string> = new Set(),
  { lock = true, loadWritingMaterial = false, uploadedImages = false } = {},
) {
  const selections = new Map<
    string,
    { selection: ReferenceSelection; text: boolean }
  >();
  const stored = new Map<
    string,
    { object: StorageObject; fileName?: string }
  >();
  const result = { selections, stored };
  if (!references.length) return result;
  const principal = await readContentPrincipal(
    { ...context, workspaceId: scope.workspaceId },
    tx,
    lock,
  );
  if (
    !principal ||
    principal.userId !== scope.ownerId ||
    principal.organizationId !== scope.organizationId
  )
    throw new DataAccessError('authorization_denied');

  const linked = references.filter((pin) => pin.origin === 'reference');
  const files = references.filter((pin) => pin.origin !== 'reference');
  const referenceIds = [...new Set(linked.map(({ revisionId }) => revisionId))];
  const fileIds = [...new Set(files.map(({ file }) => file.objectId))];
  if (referenceIds.length) {
    const { readableRefs, byRevision } = await readBrandMediaReferences(
      tx,
      context,
      principal,
      scope,
      referenceIds,
      lock,
      loadWritingMaterial,
    );
    for (const { sourceId, revisionId } of linked) {
      const row = byRevision.get(revisionId);
      if (
        row?.source !== sourceId ||
        !readableRefs.has(sourceId + ':' + revisionId) ||
        (published.has(revisionId) && !row.publication)
      )
        throw new ReferenceRuntimeError();
      if (loadWritingMaterial && published.has(revisionId))
        selections.set(revisionId, {
          selection: ReferenceSelectionSchema.parse({
            sourceId,
            revisionId,
            revision: row.revision,
            fileName: row.file_name,
            purpose: row.description,
            digest: row.digest,
            checksum: row.checksum,
            ownership: row.ownership,
          }),
          text: referenceReadCapabilities({
            publication: row.publication,
            available: true,
            textReady: row.text_ready,
            definition: row.definition,
            checksum: row.checksum,
            sizeBytes: Number(row.size_bytes),
          }).text,
        });
    }
  }

  if (!fileIds.length) return result;
  const policies = await readWorkbenchFilePolicies(
    tx,
    principal,
    fileIds,
    lock,
  );
  const receipts = await scienceReceiptSchemaReady(tx);
  const plain = await tx<StorageObjectRow[]>`
    select ${loadWritingMaterial ? tx`o.*` : tx`o.id,o.checksum,o.media_type`}
    from allrice_storage_objects o join allrice_workspaces w on w.id=o.workspace_id
    where o.id=any(${fileIds}::uuid[]) and o.organization_id=${scope.organizationId}
      and o.owner_id=${scope.ownerId} and o.workspace_id=${scope.workspaceId}
      and w.archived_at is null and o.category='uploads' and o.immutable
      and o.state='ready' and o.deleted_at is null
      and (o.retention_until is null or o.retention_until>clock_timestamp())
      and not exists(select 1 from allrice_deliverable_versions v where v.object_id=o.id)
      and not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_knowledge_revisions r where r.file_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_materials m where m.object_id=o.id)
      and not exists(select 1 from allrice_company_run_assets r where r.material_object_id=o.id)
      ${
        receipts
          ? tx`and not exists(select 1 from allrice_science_delivery_receipts s
        where s.organization_id=o.organization_id and s.workspace_id=o.workspace_id
          and s.draft_object_id=o.id and s.deliverable_version_id is null)`
          : tx``
      }
    order by o.id ${lock ? tx`for share of o,w nowait` : tx``}`;
  const plainUploads = new Map(plain.map((row) => [row.id, row]));
  const checked = new Set<string>();
  for (const pin of files) {
    const { file } = pin;
    const exact = JSON.stringify(pin);
    if (checked.has(exact)) continue;
    checked.add(exact);
    const row = plainUploads.get(file.objectId);
    const policy = policies.get(file.objectId);
    const fileName = policy?.policy?.file_name;
    if (row) {
      if (policy?.canRead === false) {
        // Preserve the ordinary file reader's denial audit and public status.
        await assertBrandContentFile(
          tx,
          context,
          scope,
          file,
          uploadedImages,
          lock,
          'brand-media',
        );
        throw new DataAccessError('authorization_denied');
      }
      if (
        row.checksum !== file.checksum ||
        ('versionId' in file && file.versionId)
      )
        fail('source_unavailable');
      if (
        uploadedImages &&
        !['image/png', 'image/jpeg'].includes(row.media_type)
      )
        fail('source_reference_invalid');
      if (loadWritingMaterial)
        stored.set(file.objectId, {
          object: {
            ...referenceStorageObject(row),
            key: ObjectKeySchema.parse(row.object_key),
          },
          fileName,
        });
      continue;
    }
    // Versioned and generated files keep the core recursive provenance rule.
    await holdFileAuthority(tx, context, scope, file, lock);
    const item = await assertBrandContentFile(
      tx,
      context,
      scope,
      file,
      uploadedImages,
      lock,
      'brand-media',
    );
    if (pin.origin === 'upload')
      await assertBrandMediaUpload(tx, scope, file, lock, uploadedImages);
    if (loadWritingMaterial)
      stored.set(file.objectId, { object: item.object, fileName });
  }
  return result;
}

async function assertReferences(
  tx: Tx,
  context: BrandContentIdentity,
  scope: BrandMediaScope,
  references: BrandMediaTopic['references'],
  lock = true,
) {
  await assertPinnedBrandMediaSources(
    tx,
    context,
    scope,
    references,
    undefined,
    { lock },
  );
}
async function assertSourceRun(
  tx: Tx,
  context: BrandContentIdentity,
  scope: BrandMediaScope,
  runId: string,
  lock = true,
) {
  const [row] = await tx<{ session_id: string }[]>`
    select er.session_id from allrice_employee_runs er
    join allrice_runs r on r.id=er.run_id and r.organization_id=er.organization_id
      and r.workspace_id=er.workspace_id and r.owner_id=er.owner_id
    join allrice_chat_sessions s on s.id=er.session_id and s.organization_id=er.organization_id
      and s.workspace_id=er.workspace_id and s.owner_id=er.owner_id
    where er.run_id=${runId} and er.organization_id=${scope.organizationId}
      and er.workspace_id=${scope.workspaceId} and er.owner_id=${scope.ownerId}
      and coalesce(s.employee_instance_id,s.employee_assignment_id)=${scope.instanceId}
      ${lock ? tx`for share of er,r` : tx``}`;
  const native = row
    ? undefined
    : (
        await tx<{ session_id: string }[]>`
    select q.thread_id as session_id from allrice_d_entry_task_queue q
    join allrice_runs r on r.id=q.id and r.organization_id=q.organization_id
      and r.workspace_id=q.workspace_id and r.owner_id=q.person_id
    where q.id=${runId} and q.organization_id=${scope.organizationId}
      and q.workspace_id=${scope.workspaceId} and q.person_id=${scope.ownerId}
      and q.employee_instance_id=${scope.instanceId} and q.source='prompt'
      and q.input->'brandMediaAi'->'input'->>'operation'='topics'
      ${lock ? tx`for share of q,r` : tx``}`
      )[0];
  const source = row ?? native;
  if (!source) fail('source_unavailable');
  await assertBrandContentSession(
    tx,
    context,
    scope,
    source.session_id,
    false,
    lock,
  );
}
export async function assertArticle(
  tx: Tx,
  context: BrandContentIdentity,
  scope: BrandMediaScope,
  article: BrandMediaArticle,
  lock = true,
  topicReferences?: BrandMediaTopic['references'],
) {
  const references =
    topicReferences ??
    (await readTopic(tx, scope, article.topicId, false)).references;
  await assertReferences(
    tx,
    context,
    scope,
    [...article.references, ...references],
    lock,
  );
  await assertArticleFiles(tx, context, scope, article, lock);
}

async function assertArticleFiles(
  tx: Tx,
  context: BrandContentIdentity,
  scope: BrandMediaScope,
  article: BrandMediaArticle,
  lock: boolean,
) {
  if (article.body) {
    await holdFileAuthority(tx, context, scope, article.body, lock);
    await assertBrandContentFile(
      tx,
      context,
      scope,
      article.body,
      false,
      lock,
      'brand-media',
    );
  }
  await assertImages(tx, context, scope, article.images, lock);
}
async function assertResult(
  tx: Tx,
  context: BrandContentIdentity,
  scope: BrandMediaScope,
  result: BrandMediaWorkspaceMutationResult,
  lock = true,
) {
  if (result.kind === 'article')
    await assertArticle(tx, context, scope, result.article, lock);
  if (result.kind === 'topic') {
    await assertReferences(tx, context, scope, result.topic.references, lock);
    if (result.topic.sourceRunId !== null)
      await assertSourceRun(tx, context, scope, result.topic.sourceRunId, lock);
  }
}
async function transaction<T>(
  db: Db,
  run: (tx: Tx) => Promise<T>,
  snapshot = false,
) {
  try {
    return await employeeAccessTransaction(
      db,
      run,
      snapshot ? { mode: 'isolation level repeatable read' } : {},
    );
  } catch (error) {
    throwBrandMediaSourceError(error);
  }
}

/** Preserve the same source errors for an owned transaction and the final
 * browser reader, which already runs in the publication transaction. */
export function throwBrandMediaSourceError(error: unknown): never {
  if (error instanceof ReferenceRuntimeError) fail('source_unavailable');
  if (error instanceof BrandContentError) {
    const { code } = error;
    if (
      code === 'source_unavailable' ||
      code === 'source_changed' ||
      code === 'source_reference_invalid'
    )
      fail(code);
  }
  throw error;
}

/** Reuse the existing immutable request ledger and its canonical digest. The
 * namespace is shared by add and business commands, so request reuse cannot
 * accidentally execute another operation. Authority is fixed by this entry. */
async function requestOnce<T>(
  tx: Tx,
  context: BrandContentIdentity,
  scope: BrandMediaScope,
  requestId: string,
  input: unknown,
  action: string,
  replay: (raw: unknown) => Promise<T>,
  apply: () => Promise<T>,
) {
  const key = `brand-media:${requestId}`,
    digest = brandContentDigest(input);
  const lock = brandContentDigest({ ...scope, requestId: key });
  await tx`select pg_advisory_xact_lock(hashtextextended(${lock},0))`;
  const [old] = await tx<{ input_digest: string; response: unknown }[]>`
    select input_digest,response from allrice_brand_content_requests
    where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
      and owner_id=${scope.ownerId} and instance_id=${scope.instanceId} and request_id=${key}`;
  if (old) {
    if (old.input_digest !== digest) fail('request_conflict');
    return { result: await replay(old.response), replayed: true };
  }
  const result = await apply();
  await tx`insert into allrice_brand_content_requests
    (organization_id,workspace_id,owner_id,instance_id,request_id,input_digest,authority,response)
    values(${scope.organizationId},${scope.workspaceId},${scope.ownerId},${scope.instanceId},
      ${key},${digest},'user',${tx.json(JSON.parse(JSON.stringify(result)))})`;
  await tx`insert into allrice_audit_events
    (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
    values(${scope.organizationId},${scope.workspaceId},${scope.ownerId},${`brand.media.${action}`},
      'employee_instance',${scope.instanceId},'recorded','human_business_action',${context.requestId},
      ${tx.json({ instanceId: scope.instanceId, module: brandMediaRelease, inputDigest: digest, requestId })})`;
  return { result, replayed: false };
}
async function readEmployeeModuleSnapshot<T>(
  context: BrandContentIdentity,
  raw: unknown,
  db: Db,
  read: (tx: Tx, scope: BrandMediaScope) => Promise<T>,
) {
  const input = EmployeeModuleScopeSchema.parse(raw);
  const identity = { ...context, workspaceId: input.workspaceId };
  const { result, validBefore } = await employeeAccessTransaction(
    db,
    (tx) =>
      withContentPrincipalReadSnapshot(tx, identity, async () => {
        const scope = await requireBrandContentScope(
          tx,
          context,
          input,
          false,
          'user',
          false,
        );
        const result = await read(tx, scope);
        // The snapshot shares principal facts but the login can expire as time
        // advances. Check the deadline against the clock at the end of the read.
        const [login] = await tx<
          { expires_at: Date }[]
        >`select expires_at from allrice_sessions
        where id=${context.sessionId!} and user_id=${scope.ownerId} and revoked_at is null
          and expires_at>clock_timestamp()`;
        if (!login) throw new DataAccessError('authentication_required');
        return { result, validBefore: login.expires_at.getTime() };
      }),
    { mode: 'isolation level repeatable read read only' },
  );
  if (Date.now() >= validBefore)
    throw new DataAccessError('authentication_required');
  return result;
}

export function assertEmployeeInstanceModuleReadAccess(
  context: BrandContentIdentity,
  raw: unknown,
  db: Db = getDatabase(),
) {
  return readEmployeeModuleSnapshot(context, raw, db, async () => {});
}

export function listEmployeeInstanceModules(
  context: BrandContentIdentity,
  raw: unknown,
  db: Db = getDatabase(),
) {
  return readEmployeeModuleSnapshot(context, raw, db, async (tx, scope) => {
    const binding = await readEmployeeModuleBinding(
      tx,
      scope,
      brandMediaModule.id,
      false,
    );
    const available =
      !binding &&
      (
        await readContentPrincipal(
          { ...context, workspaceId: scope.workspaceId },
          tx,
        )
      )?.writable === true;
    // Static assembly, no second registration or mutable catalog authority.
    return { modules: [brandMediaModuleEntry(binding, available)] };
  });
}
export async function addEmployeeInstanceModule(
  context: BrandContentIdentity,
  raw: unknown,
  db: Db = getDatabase(),
  access?: DEntryBrandMediaPanel,
) {
  const input = AddEmployeeModuleInputSchema.parse(raw);
  return transaction(db, async (tx) => {
    const scope = await requireBrandContentScope(tx, context, input, true);
    if (access) await holdDEntryBrandMediaPanel(tx, context, scope, access);
    if (!sameEmployeeModuleRelease(input.release, brandMediaRelease))
      throw new EmployeeModuleError('module_version_conflict');
    const response = await requestOnce(
      tx,
      context,
      scope,
      input.requestId,
      input,
      'module.add',
      async (raw) => {
        const previous = EmployeeModuleBindingSchema.safeParse(raw);
        if (!previous.success)
          throw new EmployeeModuleError('module_version_conflict');
        return requireEmployeeModuleBinding(
          tx,
          scope,
          brandMediaRelease,
          previous.data.revision,
        );
      },
      async () => {
        // A maintenance deletion must not make an old panel precondition
        // current again. Prior installs remain in the idempotency ledger.
        const [history] = await tx<{ revision: number }[]>`
          select coalesce(max((response->>'revision')::integer), 0) + 1 as revision
          from allrice_brand_content_requests
          where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
            and owner_id=${scope.ownerId} and instance_id=${scope.instanceId}
            and response#>>'{release,moduleId}'=${brandMediaModule.id}`;
        return addEmployeeModuleBinding(
          tx,
          scope,
          brandMediaRelease,
          history!.revision,
        );
      },
    );
    if (access) {
      if (!(await readContentPrincipal(context, tx))?.writable)
        throw new DataAccessError('authorization_denied');
      access.signal.throwIfAborted();
    }
    return { binding: response.result, replayed: response.replayed };
  });
}

function brandMediaModuleEntry(
  binding: EmployeeModuleBinding | null,
  available: boolean,
) {
  return {
    descriptor: brandMediaModule,
    binding,
    available,
    enabled:
      !!binding &&
      !binding.revokedAt &&
      Date.parse(binding.enabledAt) <= Date.now() &&
      sameEmployeeModuleRelease(binding.release, brandMediaRelease),
  };
}

/** Web shelf projection over requested employees. One live owner/assignment
 * boundary and one binding query serve the entire current workspace selection. */
export async function listVocationalBrandMediaBindings(
  context: RequestContext,
  instanceIdsInput: readonly string[],
  db: Db = getDatabase(),
) {
  const instanceIds = [
    ...new Set(
      UuidSchema.array()
        .parse(instanceIdsInput)
        .map((id) => id.toLowerCase()),
    ),
  ];
  const { actor, organizationId, workspaceId } = context;
  if (actor.type !== 'user' || !context.sessionId || !workspaceId)
    throw new BrandContentError('authority_denied');
  const { rows, principal } = await db.begin(
    'isolation level read committed read only',
    async (tx) => {
      const rows = await tx`
      select i.id target_id,b.module_id,b.contract_version,b.content_version,
        b.digest,b.revision,b.enabled_at,b.revoked_at
      from allrice_employee_instances i
      join allrice_employee_assignments a on a.id=i.assignment_id and a.active
        and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
        and a.user_id=i.owner_id
      join allrice_employees e on e.id=a.employee_id and e.status='active'
        and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id
      left join allrice_employee_module_bindings b on b.instance_id=i.id
        and b.organization_id=i.organization_id and b.workspace_id=i.workspace_id
        and b.owner_id=i.owner_id and b.module_id=${brandMediaModule.id}
      where i.id=any(${instanceIds}::uuid[]) and i.organization_id=${organizationId}
        and i.workspace_id=${workspaceId} and i.owner_id=${actor.id}
        and i.archived_at is null
        and not exists(select 1 from allrice_platform_employee_tenant_assignments d
          where d.organization_id=a.organization_id and d.workspace_id=a.workspace_id
            and d.tenant_employee_id=a.employee_id and not d.active)
      order by i.id`;
      // The roster and the last login check each see current committed state.
      const principal = await readContentPrincipal(context, tx);
      if (!principal) {
        const [login] = await tx`select s.id from allrice_sessions s
          join allrice_users u on u.id=s.user_id and u.status='active'
          where s.id=${context.sessionId} and s.user_id=${actor.id}
            and s.revoked_at is null and s.expires_at>clock_timestamp()`;
        if (!login) throw new DataAccessError('authentication_required');
        throw new BrandContentError('authority_denied');
      }
      if (rows.length !== instanceIds.length)
        throw new DataAccessError('not_found');
      return { rows, principal };
    },
  );
  return rows.map((row) => {
    const instanceId = row.target_id as string;
    const binding = row.module_id
      ? EmployeeModuleBindingSchema.parse({
          instanceId,
          organizationId,
          workspaceId,
          ownerId: actor.id,
          release: {
            moduleId: row.module_id,
            contractVersion: row.contract_version,
            contentVersion: row.content_version,
            digest: row.digest,
          },
          revision: row.revision,
          enabledAt: row.enabled_at.toISOString(),
          revokedAt: row.revoked_at?.toISOString() ?? null,
        })
      : null;
    return {
      instanceId,
      entry: brandMediaModuleEntry(binding, !binding && principal.writable),
    };
  });
}

export async function setEmployeeInstanceModuleEnabled(
  context: BrandContentIdentity,
  raw: unknown,
  access: DEntryBrandMediaPanel,
  db: Db = getDatabase(),
) {
  const input = SetEmployeeModuleEnabledInputSchema.parse(raw);
  return transaction(db, async (tx) => {
    const scope = await requireBrandContentScope(tx, context, input, true);
    await holdDEntryBrandMediaPanel(tx, context, scope, access);
    if (!sameEmployeeModuleRelease(input.release, brandMediaRelease))
      throw new EmployeeModuleError('module_version_conflict');
    const response = await requestOnce(
      tx,
      context,
      scope,
      input.requestId,
      input,
      input.enabled ? 'module.enable' : 'module.disable',
      async () => {
        const current = await readEmployeeModuleBinding(
          tx,
          scope,
          brandMediaRelease.moduleId,
        );
        if (
          !current ||
          !sameEmployeeModuleRelease(current.release, brandMediaRelease) ||
          current.revision !== input.expectedRevision + 1 ||
          (current.revokedAt === null) !== input.enabled
        )
          throw new EmployeeModuleError('module_version_conflict');
        return current;
      },
      () =>
        setEmployeeModuleBindingEnabled(
          tx,
          scope,
          brandMediaRelease,
          input.expectedRevision,
          input.enabled,
        ),
    );
    if (!(await readContentPrincipal(context, tx))?.writable)
      throw new DataAccessError('authorization_denied');
    access.signal.throwIfAborted();
    return { binding: response.result, replayed: response.replayed };
  });
}
/** Human-only input: no body submission, execution authority or enablement
 * facts can be supplied by the browser. Worker submission has a separate port. */
export async function commandBrandMediaUser(
  context: BrandContentIdentity,
  raw: unknown,
  db: Db = getDatabase(),
  access?: DEntryBrandMediaAccess,
) {
  if (!brandMediaPluginPublished)
    throw new EmployeeModuleError('module_unavailable');
  const input = (
    access ? BrandMediaWorkspaceCommandSchema : BrandMediaUserCommandSchema
  ).parse(raw);
  const resultSchema = access
    ? BrandMediaWorkspaceMutationResultSchema
    : BrandMediaMutationResultSchema;
  return transaction(db, async (tx) => {
    const scope = await requireBrandContentScope(tx, context, input, true);
    if (access) await holdDEntryBrandMediaThread(tx, context, scope, access);
    else await assertLegacyBrandMediaWriter(context, tx);
    await requireEmployeeModuleBinding(
      tx,
      scope,
      brandMediaRelease,
      access?.bindingRevision,
    );
    if ('references' in input)
      await assertReferences(tx, context, scope, input.references);
    if (input.operation === 'topic.add' && input.sourceRunId !== null) {
      // The page Run already stores its candidates with the original fixed
      // sources. Public commands cannot reissue that result with new inputs.
      const [pageRun] = await tx`select id from allrice_d_entry_task_queue
        where id=${input.sourceRunId} and organization_id=${scope.organizationId}
          and workspace_id=${scope.workspaceId} and person_id=${scope.ownerId}
          and employee_instance_id=${scope.instanceId} and input ? 'brandMediaAi' for share`;
      if (pageRun) fail('source_reference_invalid');
      await assertSourceRun(tx, context, scope, input.sourceRunId);
    }
    if (input.operation === 'article.image.add')
      await assertImages(tx, context, scope, [input.image]);
    const assertStartingTopic = async () => {
      if (input.operation === 'article.start') {
        const topic = await readTopic(tx, scope, input.topicId);
        await assertResult(tx, context, scope, { kind: 'topic', topic });
      }
    };
    const result = await requestOnce(
      tx,
      context,
      scope,
      input.requestId,
      { command: input, module: brandMediaRelease },
      input.operation,
      async (rawResult) => {
        await assertStartingTopic();
        const result = resultSchema.parse(rawResult);
        await assertResult(tx, context, scope, result);
        return result;
      },
      async () => {
        await assertStartingTopic();
        const result = resultSchema.parse(
          await applyBrandMediaUserCommand(tx, scope, input, Boolean(access)),
        );
        await assertResult(tx, context, scope, result);
        return result;
      },
    );
    if (access) {
      // Time can pass while a command waits on a record lock. The locked
      // login row does not stop its actual deadline from expiring.
      if (!(await readContentPrincipal(context, tx))?.writable)
        throw new DataAccessError('authorization_denied');
      access.signal.throwIfAborted();
    }
    return result;
  });
}
function unavailableListSource(error: unknown) {
  return (
    error instanceof ReferenceRuntimeError ||
    ((error instanceof BrandMediaError ||
      error instanceof BrandContentError ||
      error instanceof DataAccessError) &&
      [
        'not_found',
        'authorization_denied',
        'authority_denied',
        'source_unavailable',
        'source_changed',
        'source_reference_invalid',
      ].includes(error.code))
  );
}

async function canReadBrandMediaListItem(
  validate: () => Promise<void>,
  hasPageAiSource?: () => Promise<boolean>,
) {
  try {
    await validate();
    return true;
  } catch (error) {
    if (unavailableListSource(error) && (await hasPageAiSource?.()))
      return false;
    throw error;
  }
}

const pageAiTopic = (tx: Tx, scope: BrandMediaScope) => tx`
  exists (
    select 1 from allrice_d_entry_task_queue q
    where q.id=allrice_brand_media_topics.source_run_id and q.input ? 'brandMediaAi'
      and q.organization_id=${scope.organizationId} and q.workspace_id=${scope.workspaceId}
      and q.person_id=${scope.ownerId} and q.employee_instance_id=${scope.instanceId}
  ) or exists (
    select 1 from allrice_workbench_artifacts a
    where a.organization_id=${scope.organizationId} and a.workspace_id=${scope.workspaceId}
      and a.owner_id=${scope.ownerId} and a.request_id like ${brandMediaAiDeliveryPattern}
      and a.version_id in (
        select (pin->'file'->>'versionId')::uuid
        from jsonb_array_elements(allrice_brand_media_topics.reference_pins) as pin
      )
  )`;
const pageAiArticle = (tx: Tx, scope: BrandMediaScope) => tx`
  exists (
    select 1 from allrice_brand_media_topics where id=allrice_brand_media_articles.topic_id
      and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
      and owner_id=${scope.ownerId} and instance_id=${scope.instanceId} and (${pageAiTopic(tx, scope)})
  ) or exists (
    select 1 from allrice_workbench_artifacts a
    where a.organization_id=${scope.organizationId} and a.workspace_id=${scope.workspaceId}
      and a.owner_id=${scope.ownerId} and a.request_id like ${brandMediaAiDeliveryPattern}
      and a.version_id in (
        select (allrice_brand_media_articles.body_file->>'versionId')::uuid
        union all
        select (image->'file'->>'versionId')::uuid
        from jsonb_array_elements(allrice_brand_media_articles.images) as image
        union all
        select (pin->'file'->>'versionId')::uuid
        from jsonb_array_elements(allrice_brand_media_articles.reference_pins) as pin
      )
  )`;

async function readBrandMediaTopicPins(
  tx: Tx,
  scope: BrandMediaScope,
  ids: readonly string[],
  lock: boolean,
  predicate?: ReturnType<typeof pageAiTopic>,
) {
  if (!ids.length) return new Map<string, never>();
  const rows = await tx<
    { id: string; revision: number; reference_pins: unknown }[]
  >`select id,revision,reference_pins from allrice_brand_media_topics
    where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
      and owner_id=${scope.ownerId} and instance_id=${scope.instanceId}
      and id=any(${[...new Set(ids)]}::uuid[])
      ${predicate ? tx`and (${predicate})` : tx``}
    order by id ${lock ? tx`for share nowait` : tx``}`;
  return new Map(
    rows.map(({ id, revision, reference_pins }) => [
      id,
      {
        revision,
        references: BrandMediaReferencesSchema.parse(reference_pins),
      },
    ]),
  );
}

async function pinBrandMediaArticles(
  tx: Tx,
  scope: BrandMediaScope,
  ids: readonly string[],
  predicate?: ReturnType<typeof pageAiArticle>,
) {
  if (!ids.length) return new Map<string, never>();
  const rows = await tx<{ id: string; topic_id: string; revision: number }[]>`
    select id,topic_id,revision from allrice_brand_media_articles
    where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
      and owner_id=${scope.ownerId} and instance_id=${scope.instanceId}
      and id=any(${[...new Set(ids)]}::uuid[])
      ${predicate ? tx`and (${predicate})` : tx``}
    order by id for share nowait`;
  return new Map(rows.map((row) => [row.id, row]));
}

async function readAuthorizedBrandMedia(
  tx: Tx,
  context: BrandContentIdentity,
  scope: BrandMediaScope,
  input: BrandMediaReadInput,
  workspace: boolean,
  publicationTopics?: Map<string, number>,
) {
  const topics = pageAiTopic(tx, scope);
  const articles = pageAiArticle(tx, scope);
  // Only this workspace can open page-generated records. Omit a derived
  // record whose fixed source was withdrawn. Report errors for existing
  // records through their original API contract.
  async function hasPageAiSource(
    table: 'allrice_brand_media_topics' | 'allrice_brand_media_articles',
    predicate: typeof topics,
    id: string,
  ) {
    if (!workspace) return false;
    const [row] = await tx<{ found: boolean }[]>`select (${predicate}) as found
      from ${tx(table)} where id=${id} and organization_id=${scope.organizationId}
        and workspace_id=${scope.workspaceId} and owner_id=${scope.ownerId} and instance_id=${scope.instanceId}`;
    return row?.found === true;
  }
  async function checkArticle(
    article: BrandMediaArticle,
    references?: BrandMediaTopic['references'],
  ) {
    return canReadBrandMediaListItem(
      () => assertArticle(tx, context, scope, article, false, references),
      () =>
        hasPageAiSource('allrice_brand_media_articles', articles, article.id),
    );
  }
  const options = {
    topicPredicate: workspace ? undefined : tx`not (${topics})`,
    articlePredicate: workspace ? undefined : tx`not (${articles})`,
  };
  // The raw page supplies its topic IDs before resource checks. Initial
  // filtering is a snapshot read. The writer pins only the visible result.
  if (publicationTopics && input.view !== 'topics') {
    const raw = (selection: typeof input) =>
      readBrandMediaRecords(tx, scope, selection, workspace, options);
    const topicPins = async (items: readonly BrandMediaArticle[]) => {
      const found = await readBrandMediaTopicPins(
        tx,
        scope,
        items.map(({ topicId }) => topicId),
        false,
      );
      for (const [id, { revision }] of found) {
        const previous = publicationTopics.get(id);
        if (previous !== undefined && previous !== revision)
          fail('version_conflict');
        publicationTopics.set(id, revision);
      }
      return found;
    };
    const eligible = (
      article: BrandMediaArticle,
      found: Awaited<ReturnType<typeof topicPins>>,
    ) => {
      const topic = found.get(article.topicId);
      if (!topic) fail('not_found');
      return checkArticle(article, topic.references);
    };
    const first = await raw(input);
    if (first.view === 'article') {
      const topic = (await topicPins([first.article])).get(
        first.article.topicId,
      );
      if (!topic) fail('not_found');
      await assertArticle(
        tx,
        context,
        scope,
        first.article,
        false,
        topic.references,
      );
      return first;
    }
    if (first.view === 'calendar') {
      const found = await topicPins(first.items);
      const items = [];
      for (const article of first.items)
        if (await eligible(article, found)) items.push(article);
      return { view: 'calendar' as const, items };
    }
    if (input.view !== 'articles' || first.view !== 'articles')
      fail('not_found');
    const items: BrandMediaArticle[] = [];
    const pageSize = 100;
    for (let page = first; ;) {
      const found = await topicPins(page.items);
      for (const article of page.items) {
        if (items.length === pageSize) break;
        if (await eligible(article, found)) items.push(article);
      }
      if (items.length === pageSize) {
        const last = items[pageSize - 1]!;
        const hasMore = page.nextCursor || page.items.at(-1)?.id !== last.id;
        return {
          view: 'articles' as const,
          items,
          nextCursor: hasMore
            ? { id: last.id, createdAt: last.createdAt }
            : null,
        };
      }
      if (!page.nextCursor)
        return { view: 'articles' as const, items, nextCursor: null };
      const next = await raw({ ...input, cursor: page.nextCursor });
      if (next.view !== 'articles') fail('not_found');
      page = next;
    }
  }
  const result = await readBrandMediaRecords(tx, scope, input, workspace, {
    ...options,
    canReadTopic: (topic) =>
      canReadBrandMediaListItem(
        () => assertResult(tx, context, scope, { kind: 'topic', topic }, false),
        () => hasPageAiSource('allrice_brand_media_topics', topics, topic.id),
      ),
    canReadArticle: (article) => checkArticle(article),
  });
  if (result.view === 'article')
    await assertArticle(tx, context, scope, result.article, false);
  return result;
}

export function readBrandMedia(
  context: BrandContentIdentity,
  raw: unknown,
  db?: Db,
): Promise<BrandMediaReadResult>;
export function readBrandMedia(
  context: BrandContentIdentity,
  raw: unknown,
  db: Db | undefined,
  access: DEntryBrandMediaAccess,
): Promise<BrandMediaWorkspaceReadResult>;
export async function readBrandMedia(
  context: BrandContentIdentity,
  raw: unknown,
  db: Db = getDatabase(),
  access?: DEntryBrandMediaAccess,
) {
  const input = BrandMediaReadInputSchema.parse(raw);
  return transaction(
    db,
    (tx) => readBrandMediaSnapshot(tx, context, input, access),
    true,
  );
}

async function readBrandMediaSnapshot(
  tx: Tx,
  context: BrandContentIdentity,
  input: BrandMediaReadInput,
  access: DEntryBrandMediaAccess | undefined,
  publicationTopics?: Map<string, number>,
  saved = false,
) {
  const scope = await requireBrandContentScope(
    tx,
    context,
    input,
    false,
    'user',
    false,
  );
  if (access)
    await requireDEntryBrandMediaReadAccess(
      context,
      scope,
      access,
      tx,
      publicationTopics !== undefined,
    );
  else
    await requireEmployeeModuleBinding(
      tx,
      scope,
      brandMediaRelease,
      undefined,
      false,
    );
  const workspace = Boolean(access) && !saved;
  const readSchema = workspace
    ? BrandMediaWorkspaceReadResultSchema
    : BrandMediaReadResultSchema;
  const result = readSchema.parse(
    await readAuthorizedBrandMedia(
      tx,
      context,
      scope,
      input,
      workspace,
      publicationTopics,
    ),
  );
  if (
    workspace &&
    input.view === 'articles' &&
    result.view === 'articles' &&
    !input.state &&
    !input.cursor &&
    !result.nextCursor
  ) {
    const counts = { draft: 0, scheduled: 0, published: 0 };
    for (const article of result.items) counts[article.publication.state]++;
    Object.assign(result, { counts });
  }
  access?.signal.throwIfAborted();
  return result;
}

export async function readDEntryBrandMediaForPublication(
  tx: Tx,
  context: RequestContext,
  raw: unknown,
  access: DEntryBrandMediaAccess,
  saved = false,
) {
  const input = BrandMediaReadInputSchema.parse(raw);
  const topicVersions = new Map<string, number>();
  const result = await readBrandMediaSnapshot(
    tx,
    context,
    input,
    access,
    topicVersions,
    saved,
  );
  const scope = accountBrandMediaScope(access.identity);
  const objects = new Set<string>();
  const revisions = new Set<string>();
  const pins = (references: BrandMediaTopic['references']) => {
    for (const pin of references) {
      if (pin.origin === 'reference') revisions.add(pin.revisionId);
      else objects.add(pin.file.objectId);
    }
  };
  const visibleTopics = result.view === 'topics' ? result.items : [];
  const visibleArticles =
    result.view === 'topics'
      ? []
      : result.view === 'article'
        ? [result.article]
        : result.items;
  const topicIds = [
    ...visibleTopics.map(({ id }) => id),
    ...visibleArticles.map(({ topicId }) => topicId),
  ];
  // Every panel pins topics and articles by primary key regardless of its
  // presentation order. A contended pin returns the public retryable result.
  const pinnedTopics = await readBrandMediaTopicPins(tx, scope, topicIds, true);
  const pinnedArticles = await pinBrandMediaArticles(
    tx,
    scope,
    visibleArticles.map(({ id }) => id),
  );
  if (
    pinnedTopics.size !== new Set(topicIds).size ||
    visibleTopics.some(
      ({ id, revision }) => pinnedTopics.get(id)?.revision !== revision,
    ) ||
    visibleArticles.some(
      ({ id, revision, topicId }) =>
        pinnedArticles.get(id)?.revision !== revision ||
        pinnedArticles.get(id)?.topic_id !== topicId ||
        pinnedTopics.get(topicId)?.revision !== topicVersions.get(topicId),
    )
  )
    fail('version_conflict');

  const references = [
    ...[...pinnedTopics.values()].flatMap(({ references }) => references),
    ...visibleArticles.flatMap(({ references }) => references),
  ];
  await assertPinnedBrandMediaSources(tx, context, scope, references);
  pins(references);
  for (const { sourceRunId } of visibleTopics)
    if (sourceRunId !== null)
      await assertSourceRun(tx, context, scope, sourceRunId);
  for (const article of visibleArticles) {
    await assertArticleFiles(tx, context, scope, article, true);
    if (article.body) objects.add(article.body.objectId);
    for (const { file } of article.images) objects.add(file.objectId);
  }
  const assertCurrent = await readBrandMediaSourceDeadline(
    tx,
    [...objects],
    [...revisions],
  );
  return { data: result, assertCurrent };
}

export async function readDEntryBrandMediaContextForPublication(
  tx: Tx,
  context: RequestContext,
  access: DEntryBrandMediaAccess,
) {
  const scope = accountBrandMediaScope(access.identity);
  await requireDEntryBrandMediaReadAccess(context, scope, access, tx, true);
  const brands = await readBrandContentBrandRows(tx, scope);
  return {
    data: projectBrandMediaWorkspaceContext({
      brands: brands.slice(0, 100),
      truncated: brands.length > 100,
    }),
  };
}

/** Call from a snapshot read that returns the protected business data. */
export async function requireDEntryBrandMediaReadAccess(
  context: BrandContentIdentity,
  {
    workspaceId,
    instanceId,
  }: Pick<BrandMediaScope, 'workspaceId' | 'instanceId'>,
  access: DEntryBrandMediaAccess,
  tx: Tx,
  lock = false,
) {
  const { identity, bindingRevision, signal } = access;
  signal.throwIfAborted();
  if (lock) {
    const scope = accountBrandMediaScope(identity);
    if (workspaceId !== scope.workspaceId || instanceId !== scope.instanceId)
      throw new DataAccessError('authorization_denied');
    await holdDEntryBrandMediaThread(tx, context, scope, access);
    await requireEmployeeModuleBinding(
      tx,
      scope,
      brandMediaRelease,
      bindingRevision,
    );
    signal.throwIfAborted();
    return;
  }
  const active = await readLiveEmployeePanelIdentity(tx, context, {
    workspaceId,
    employeeInstanceId: instanceId,
    threadId: identity.threadId,
  });
  if (!sameDEntryIdentity(identity, active))
    throw new DataAccessError('authorization_denied');
  await readDEntryBrandMediaBinding(tx, identity, bindingRevision);
  signal.throwIfAborted();
}

function readDEntryBrandMediaBinding(
  tx: Tx,
  identity: DEntryIdentity,
  bindingRevision?: number,
) {
  return requireEmployeeModuleBinding(
    tx,
    {
      organizationId: identity.organizationId,
      ownerId: identity.personId,
      workspaceId: identity.workspaceId,
      instanceId: identity.employeeInstanceId,
    },
    brandMediaRelease,
    bindingRevision,
    false,
  );
}

export function projectBrandMediaWorkspaceContext({
  brands,
  truncated,
}: {
  brands: readonly { id: string; name: string }[];
  truncated: boolean;
}) {
  return BrandMediaWorkspaceContextSchema.parse({
    brands: brands.map(({ id, name }) => ({ id, name })),
    truncated,
    publicationPlatforms: BrandMediaPublicationPlatformSchema.options,
  });
}

/** Publish the first view while the exact login, binding, article and source
 * rows are still held. Legacy GETs use the lock-free reader. */
export async function publishDEntryBrandMediaBootstrap(
  context: RequestContext,
  root: DEntryAccountWorkbenchRoot,
  calendar: BrandMediaWorkspaceBootstrapInput['calendar'],
  signal: AbortSignal,
  pinHost: (tx: Tx) => Promise<void>,
  deliver: (
    view: BrandMediaWorkspaceBootstrapResult,
    assertFresh: () => void,
  ) => undefined,
  db: Db = getDatabase(),
) {
  if (!brandMediaPluginPublished)
    throw new EmployeeModuleError('module_unavailable');
  const {
    organizationId,
    personId,
    workspaceId,
    employeeInstanceId,
    threadId,
  } = root;
  const target = { workspaceId, instanceId: employeeInstanceId };
  await withBrandMediaPublication(signal, db, async (tx, assertBudget) => {
    await pinHost(tx);
    signal.throwIfAborted();
    const identity = await readLiveEmployeePanelIdentity(tx, context, {
      workspaceId,
      employeeInstanceId,
      threadId,
    });
    if (
      identity.personId !== personId ||
      identity.organizationId !== organizationId
    )
      throw new DataAccessError('authorization_denied');
    const binding = await readDEntryBrandMediaBinding(tx, identity);
    await requireDEntryBrandMediaWriteAccess(
      context,
      { identity, bindingRevision: binding.revision, signal },
      tx,
    );
    const scope = {
      ...target,
      organizationId: identity.organizationId,
      ownerId: identity.personId,
    };
    const brands = await readBrandContentBrandRows(tx, scope);
    const items: BrandMediaArticle[] = [];
    const objects = new Set<string>();
    const revisions = new Set<string>();
    for await (const id of iterateBrandMediaCalendarIds(
      tx,
      scope,
      calendar,
      signal,
    )) {
      signal.throwIfAborted();
      const candidate = await readArticle(tx, scope, id, false);
      try {
        await assertArticle(tx, context, scope, candidate, false);
      } catch (error) {
        if (
          unavailableListSource(error) ||
          (error instanceof ArtifactReviewError &&
            error.code === 'artifact_not_found')
        )
          continue;
        throw error;
      }
      items.push(candidate);
      // A full first page always permits a further read. Its response never
      // depends on the existence or authority of an unreturned article.
      if (items.length === 12) break;
    }
    const topics = await readBrandMediaTopicPins(
      tx,
      scope,
      items.map(({ topicId }) => topicId),
      true,
    );
    const articles = await pinBrandMediaArticles(
      tx,
      scope,
      items.map(({ id }) => id),
    );
    for (const article of items) {
      const topic = topics.get(article.topicId);
      const pinned = articles.get(article.id);
      if (
        !topic ||
        pinned?.revision !== article.revision ||
        pinned.topic_id !== article.topicId
      )
        fail('version_conflict');
      await assertArticle(tx, context, scope, article, true, topic.references);
      if (article.body) objects.add(article.body.objectId);
      for (const { file } of article.images) objects.add(file.objectId);
      for (const pin of [...article.references, ...topic.references]) {
        if (pin.origin === 'reference') revisions.add(pin.revisionId);
        else objects.add(pin.file.objectId);
      }
    }
    const assertSources = await readBrandMediaSourceDeadline(
      tx,
      [...objects],
      [...revisions],
    );
    const assertLogin = await readBrandMediaLoginDeadline(tx, context);
    publishWhileBrandMediaCurrent(
      () => {
        assertBudget();
        assertLogin();
        assertSources?.();
      },
      (assertFresh) => {
        deliver(
          {
            identity: { ...identity, threadId },
            bindingRevision: binding.revision,
            context: projectBrandMediaWorkspaceContext({
              brands: brands.slice(0, 100),
              truncated: brands.length > 100,
            }),
            calendar: {
              ...BrandMediaCalendarReadSchema.parse({
                view: 'calendar',
                items,
              }),
              complete: items.length < 12,
            },
            root,
          },
          assertFresh,
        );
      },
    );
  });
}

export async function assertDEntryBrandMediaCutoverAdmission(tx: Tx) {
  await assertDEntryCutoverAdmission(tx, 'account');
  // A repeatable snapshot may predate acquisition of the advisory lock. A
  // concurrent cutover changes the row and makes this pin fail in that snapshot.
  const [marker] = await tx`select id from allrice_settings
    where scope_type='system' and key='d_entry_account_cutover' for share nowait`;
  if (!marker) throw new DataAccessError('authorization_denied');
}

async function withBrandMediaPublication(
  signal: AbortSignal,
  db: Db,
  read: (tx: Tx, assertBudget: () => void) => Promise<void>,
) {
  signal.throwIfAborted();
  const transactionMs = 3000;
  const deadline = performance.now() + transactionMs;
  function assertBudget() {
    signal.throwIfAborted();
    if (performance.now() >= deadline)
      throw new DOMException(
        'BrandMedia bootstrap database deadline',
        'TimeoutError',
      );
  }
  await observeAccountRead(signal, (join) =>
    db.begin('isolation level repeatable read', async (tx) => {
      join();
      assertBudget();
      await tx`select set_config('transaction_timeout', ${`${transactionMs}ms`}, true)`;
      await tx`set local lock_timeout = '400ms'`;
      await tx`set local statement_timeout = '1200ms'`;
      await read(tx, assertBudget);
    }),
  );
}

function publishWhileBrandMediaCurrent(
  check: () => void,
  deliver: (assertLive: () => void) => undefined,
) {
  let publishing = true;
  function assertLive() {
    if (!publishing) throw new DataAccessError('authorization_denied');
    check();
  }
  try {
    assertLive();
    deliver(assertLive);
  } finally {
    publishing = false;
  }
}

async function readBrandMediaLoginDeadline(tx: Tx, context: RequestContext) {
  const checkedAt = performance.now();
  const [login] = await tx<{ ms: number }[]>`select
    extract(epoch from (expires_at-clock_timestamp()))::float8*1000 as ms
    from allrice_sessions where id=${context.sessionId ?? null}
      and user_id=${context.actor.id} and revoked_at is null`;
  if (!login) throw new DataAccessError('authentication_required');
  return () => {
    if (performance.now() >= checkedAt + login.ms)
      throw new DataAccessError('authentication_required');
  };
}

/** The original login remains authoritative for detailed error and renewal
 * receipts even when an employee or its module grant changes. */
export async function publishDEntryBrandMediaLoginReceipt(
  context: RequestContext,
  signal: AbortSignal,
  deliver: (assertLive: () => void) => undefined,
  db: Db = getDatabase(),
) {
  if (!context.sessionId) throw new DataAccessError('authentication_required');
  await withBrandMediaPublication(signal, db, async (tx, assertBudget) => {
    if (!(await readContentPrincipal(context, tx, true)))
      throw new DataAccessError('authentication_required');
    const assertLogin = await readBrandMediaLoginDeadline(tx, context);
    publishWhileBrandMediaCurrent(() => {
      assertBudget();
      assertLogin();
    }, deliver);
  });
}

/** Existing grants are computed before calling this adapter. Module Skill
 * dependencies and tool names MUST NOT feed back into grant calculation. */
export async function freezeBrandMediaModule(
  scope: BrandMediaScope,
  grants: readonly SkillCapability[],
  invocation?: BrandMediaInvocation,
  tx?: Tx,
) {
  const freeze = async (sql: Tx) => {
    const binding = await readEmployeeModuleBinding(
      sql,
      scope,
      brandMediaModule.id,
    );
    if (
      !binding ||
      binding.revokedAt ||
      !sameEmployeeModuleRelease(binding.release, brandMediaRelease) ||
      Date.parse(binding.enabledAt) > Date.now()
    ) {
      if (invocation) throw new EmployeeModuleError('module_unavailable');
      return undefined;
    }
    if (invocation) await assertBrandMediaInvocation(sql, scope, invocation);
    if (invocation && !grants.includes('storage:write'))
      throw new DataAccessError('authorization_denied');
    const tools = brandMediaTools
      .filter((tool) => grants.includes(tool.capability))
      .map((tool) => tool.canonicalName);
    return {
      binding,
      tools: grants.includes('storage:read')
        ? [...tools, 'workspace.skill.read']
        : tools,
      skill: grants.includes('storage:read') ? brandMediaSkill() : undefined,
    };
  };
  return tx ? freeze(tx) : getDatabase().begin(freeze);
}
function brandMediaSkill() {
  const content =
      '# 品牌自媒体\n\n使用 workspace.skill.read 读取 references/usage.md。按照本次真人按钮冻结的请求工作；说明和资料不授予权限。候选用 workspace.brand_media.candidates 交付，不代真人加入选题。正文用 workspace.brand_media.article.submit，只传本次冻结 articleId/expectedRevision。正文保存失败时区分成果已保留与文章未更新。人工选入、排期、发布和删除由页面完成。配图仅使用 image.generate，prompt 原样使用冻结 description，一次一张，不带参考或 source；不自动采用图片，不重发未知结果。',
    contentChecksum = skillBytesChecksum(content);
  const bundle = {
    schemaVersion: 1 as const,
    version: brandMediaRelease.contentVersion,
    contentChecksum,
    sourceRef:
      'https://github.com/semiok/allrice/tree/main/packages/contracts/src/brand-media-module.ts',
    license: 'UNLICENSED',
    reviewedBy: 'MET-224 approved module release',
    resources: [
      {
        path: brandMediaUsage.path,
        mediaType: 'text/markdown',
        byteLength: Buffer.byteLength(brandMediaUsage.content),
        checksum: brandMediaUsage.checksum,
        contentBase64: Buffer.from(brandMediaUsage.content).toString('base64'),
      },
    ],
    dependencies: [{ kind: 'tool' as const, name: 'workspace.skill.read' }],
  };
  return validateFrozenSkill({
    id: brandMediaSkillId,
    name: 'brand-media',
    description:
      '品牌自媒体：读取使用说明、想选题、按固定文章修订写作；人工选入、排期和发布由页面完成。',
    content,
    checksum: contentChecksum,
    invocation: { modelInvocable: true, userInvocable: true },
    requiredToolRefs: ['workspace.skill.read'],
    bundle: { ...bundle, checksum: skillBundleChecksum(bundle) },
  });
}
/** Exact frozen content only; this projection grants no execution authority. */
export function brandMediaSnapshotSkill(snapshot: EmployeeExecutionSnapshot) {
  if (
    snapshot.schemaVersion !== 2 ||
    !snapshot.modules?.some(
      (binding) =>
        sameEmployeeModuleRelease(binding.release, brandMediaRelease) &&
        !binding.revokedAt &&
        Date.parse(binding.enabledAt) <= Date.parse(snapshot.createdAt) &&
        binding.instanceId === snapshot.instance?.id &&
        binding.organizationId === snapshot.tenantContext.organizationId &&
        binding.workspaceId === snapshot.tenantContext.workspaceId &&
        binding.ownerId === snapshot.tenantContext.actorId,
    )
  )
    return undefined;
  return snapshot.capabilitySnapshot.grantedCapabilities.includes(
    'storage:read',
  )
    ? brandMediaSkill()
    : undefined;
}
async function assertBrandMediaInvocation(
  tx: Tx,
  scope: BrandMediaScope,
  raw: BrandMediaInvocation,
  checkTarget = true,
) {
  const invocation = BrandMediaInvocationSchema.parse(raw),
    { module, intent } = invocation;
  if (
    module.organizationId !== scope.organizationId ||
    module.ownerId !== scope.ownerId ||
    module.workspaceId !== scope.workspaceId ||
    module.instanceId !== scope.instanceId ||
    intent.workspaceId !== scope.workspaceId ||
    intent.instanceId !== scope.instanceId
  )
    throw new DataAccessError('authorization_denied');
  await requireEmployeeModuleBinding(
    tx,
    scope,
    brandMediaRelease,
    module.revision,
  );
  if (!sameEmployeeModuleRelease(module.release, brandMediaRelease))
    throw new EmployeeModuleError('module_version_conflict');
  if (checkTarget && intent.operation !== 'candidates') {
    const record = await readBrandMediaRecords(tx, scope, {
      workspaceId: scope.workspaceId,
      instanceId: scope.instanceId,
      view: 'article',
      articleId: intent.articleId,
    });
    if (record.view !== 'article') fail('not_found');
    if (record.article.revision !== intent.expectedRevision)
      fail('version_conflict');
    if (record.article.publication.state === 'published') fail('invalid_state');
    if (
      intent.operation === 'article' &&
      brandContentDigest(record.article.references) !==
        brandContentDigest(intent.references)
    )
      fail('source_reference_invalid');
  }
  return invocation;
}
/** Rechecked inside the original enqueue transaction and before every tool
 * read/write. No new Run table, dispatcher, queue or authorization ledger. */
export async function assertFrozenBrandMediaModule(
  tx: Tx,
  snapshot: EmployeeExecutionSnapshot,
  scope: Omit<BrandMediaScope, 'instanceId'>,
  checkTarget = true,
) {
  if (snapshot.schemaVersion !== 2) return;
  // Model-use callers also carry Run/Session identity. Only module authority
  // belongs in the strict binding DTO; those execution fields stay at its gate.
  const ownerScope = {
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    ownerId: scope.ownerId,
  };
  for (const module of snapshot.modules ?? []) {
    if (module.release.moduleId !== brandMediaModule.id) continue;
    if (
      !brandMediaPluginPublished ||
      module.organizationId !== scope.organizationId ||
      module.workspaceId !== scope.workspaceId ||
      module.ownerId !== scope.ownerId ||
      module.instanceId !== snapshot.instance?.id ||
      !sameEmployeeModuleRelease(module.release, brandMediaRelease)
    )
      throw new DataAccessError('authorization_denied');
    const live = await requireEmployeeModuleBinding(
      tx,
      { ...ownerScope, instanceId: module.instanceId },
      module.release,
      module.revision,
    );
    if (live.enabledAt !== module.enabledAt)
      throw new DataAccessError('authorization_denied');
  }
  if (snapshot.moduleInvocation) {
    if (
      snapshot.moduleInvocation.intent.operation === 'image' &&
      !withPlatformImageTools(
        snapshot.capabilitySnapshot.bindings.toolNames,
        snapshot.capabilitySnapshot.grantedCapabilities,
        snapshot.modelSnapshot,
      ).includes('image.generate')
    )
      throw new DataAccessError('authorization_denied');
    if (
      !snapshot.modules?.some(
        (module) =>
          brandContentDigest(module) ===
          brandContentDigest(snapshot.moduleInvocation!.module),
      )
    )
      throw new DataAccessError('authorization_denied');
    await assertBrandMediaInvocation(
      tx,
      { ...ownerScope, instanceId: snapshot.instance!.id },
      snapshot.moduleInvocation,
      checkTarget,
    );
    const identity: BrandContentIdentity = {
      actor: { type: 'user', id: scope.ownerId },
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      requestId: snapshot.moduleInvocation.intent.requestId,
      memberships: [],
      authenticatedAt: snapshot.createdAt,
    };
    const currentScope = await requireBrandContentScope(
      tx,
      identity,
      { ...ownerScope, instanceId: snapshot.instance!.id },
      true,
      'workflow',
    );
    await assertReferences(
      tx,
      identity,
      currentScope,
      brandMediaIntentReferences(snapshot.moduleInvocation.intent),
    );
  }
}
/** Authenticated browser endpoint. A missing chat uses a server-fixed Session
 * with the ordinary account capability freeze; the host selection is untouched. */
export async function generateBrandMedia(
  context: RequestContext,
  raw: unknown,
) {
  let intent = BrandMediaGenerateInputSchema.parse(raw);
  if (!brandMediaPluginPublished)
    throw new EmployeeModuleError('module_unavailable');
  await assertLegacyBrandMediaWriter(context);
  const module = await transaction(getDatabase(), async (tx) => {
    const scope = await requireBrandContentScope(tx, context, intent, true);
    if (intent.operation === 'image' && intent.retryOfRunId)
      intent = await resolveImageRetry(tx, scope, intent);
    await assertReferences(
      tx,
      context,
      scope,
      brandMediaIntentReferences(intent),
    );
    if (intent.sessionId)
      await assertBrandContentSession(
        tx,
        context,
        scope,
        intent.sessionId,
        true,
      );
    return requireEmployeeModuleBinding(tx, scope, brandMediaRelease);
  });
  const sessionId =
    intent.sessionId ??
    employeeChatUuid(
      'brand-media-session',
      context.organizationId,
      intent.workspaceId,
      context.actor.id,
      intent.instanceId,
      intent.requestId,
    );
  if (!intent.sessionId)
    await createChatSession(
      context,
      {
        workspaceId: intent.workspaceId,
        employeeInstanceId: intent.instanceId,
        title: '品牌自媒体',
      },
      {
        sessionId,
        freezeAccountCapabilities: true,
        requireLegacyBrowserWriter: 'brand-media',
      },
    );
  const { uploadIds, writingSource } = await transaction(
    getDatabase(),
    async (tx) => {
      const scope = await requireBrandContentScope(tx, context, intent, true);
      await assertLegacyBrandMediaWriter(context, tx);
      await requireEmployeeModuleBinding(
        tx,
        scope,
        brandMediaRelease,
        module.revision,
      );
      await assertReferences(
        tx,
        context,
        scope,
        brandMediaIntentReferences(intent),
      );
      const ids = [];
      for (const pin of brandMediaIntentReferences(intent))
        if (pin.origin === 'upload') {
          const [file] =
            await tx`select file_name from allrice_workbench_file_policies where object_id=${pin.file.objectId}
        and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId} and owner_id=${scope.ownerId} for share`;
          if (!file) fail('source_unavailable');
          await linkFileToSession({
            context,
            workspaceId: scope.workspaceId,
            sessionId,
            objectId: pin.file.objectId,
            fileName: file.file_name,
            database: tx,
          });
          ids.push(pin.file.objectId);
        }
      const writingSource =
        intent.operation === 'article'
          ? (await readBrandMediaWritingSource(tx, scope, intent.articleId))
              .brief
          : null;
      return { uploadIds: ids, writingSource };
    },
  );
  const invocation = BrandMediaInvocationSchema.parse({ module, intent });
  const receipt = await sendChatMessage(
    context,
    intent.workspaceId,
    sessionId,
    {
      clientMessageId: intent.requestId,
      deliveryMode: 'follow_up',
      attachmentIds: uploadIds,
      text:
        brandMediaPromptPreamble +
        JSON.stringify(intent) +
        (writingSource
          ? '\n服务端固定选题与写作要求：\n' + JSON.stringify(writingSource)
          : ''),
      referenceRevisionIds: brandMediaIntentReferences(intent).flatMap((pin) =>
        pin.origin === 'reference' ? [pin.revisionId] : [],
      ),
    },
    { moduleInvocation: invocation, requireLegacyBrandMediaWriter: true },
  );
  // A repeated request can return an existing Run without entering the queue.
  // Qualify every receipt at the same current read boundary.
  await getDatabase().begin('isolation level repeatable read', async (tx) => {
    const scope = await requireBrandContentScope(
      tx,
      context,
      intent,
      false,
      'user',
      false,
    );
    await assertLegacyBrandMediaWriter(context, tx, false);
    await requireEmployeeModuleBinding(
      tx,
      scope,
      brandMediaRelease,
      module.revision,
      false,
    );
  });
  return { ...receipt, invocation };
}
async function resolveImageRetry(
  tx: Tx,
  scope: BrandMediaScope,
  intent: Extract<BrandMediaGenerateInput, { operation: 'image' }>,
) {
  const [prior] = await tx<
    { execution_snapshot: unknown; session_id: string; state: string }[]
  >`
    select e.execution_snapshot,e.session_id,r.state from allrice_employee_runs e
    join allrice_runs r on r.id=e.run_id and r.organization_id=e.organization_id and r.workspace_id=e.workspace_id and r.owner_id=e.owner_id
    where e.run_id=${intent.retryOfRunId!} and e.organization_id=${scope.organizationId}
      and e.workspace_id=${scope.workspaceId} and e.owner_id=${scope.ownerId} for share of e,r`;
  const frozen = EmployeeExecutionSnapshotSchema.safeParse(
    prior?.execution_snapshot,
  );
  const invocation =
    frozen.success && frozen.data.schemaVersion === 2
      ? frozen.data.moduleInvocation
      : undefined;
  if (
    !prior ||
    !['failed', 'succeeded'].includes(prior.state) ||
    invocation?.intent.operation !== 'image' ||
    invocation.module.instanceId !== scope.instanceId ||
    !sameEmployeeModuleRelease(invocation.module.release, brandMediaRelease)
  )
    fail('source_unavailable');
  const operations = await tx<
    { status: string }[]
  >`select status from allrice_image_operations
    where run_id=${intent.retryOfRunId!} and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
      and owner_id=${scope.ownerId} for share`;
  const artifacts =
    await tx`select a.version_id from allrice_workbench_artifacts a
    join allrice_deliverable_versions v on v.id=a.version_id
    where a.run_id=${intent.retryOfRunId!} and a.organization_id=${scope.organizationId}
      and a.workspace_id=${scope.workspaceId} and a.owner_id=${scope.ownerId} and v.format='png'`;
  if (
    artifacts.length ||
    operations.some((operation) => operation.status !== 'failed') ||
    (prior.state === 'succeeded' && operations.length !== 1)
  )
    fail('invalid_state');
  const expected = {
    ...invocation.intent,
    requestId: employeeChatUuid(
      'brand-media-retry',
      scope.organizationId,
      scope.workspaceId,
      scope.ownerId,
      scope.instanceId,
      intent.retryOfRunId!,
    ),
    sessionId: prior.session_id,
    retryOfRunId: intent.retryOfRunId,
  };
  if (
    brandContentDigest({
      ...intent,
      sessionId: intent.sessionId ?? prior.session_id,
    }) !== brandContentDigest(expected)
  )
    fail('request_conflict');
  return expected;
}
export async function readBrandMediaUsage(
  context: RequestContext,
  raw: unknown,
) {
  const input = EmployeeModuleScopeSchema.parse(raw);
  return transaction(
    getDatabase(),
    async (tx) => {
      const scope = await requireBrandContentScope(
        tx,
        context,
        input,
        false,
        'user',
        false,
      );
      await requireEmployeeModuleBinding(
        tx,
        scope,
        brandMediaRelease,
        undefined,
        false,
      );
      return brandMediaUsage;
    },
    true,
  );
}
/** Private Worker admission. Current scope/instance and lease share the exact
 * core implementation used by intrinsic tools; no tool-name impersonation. */
export async function authorizeBrandMediaTool(
  call: EmployeeChatCall,
  name: string,
) {
  if (!brandMediaPluginPublished)
    throw new EmployeeModuleError('module_unavailable');
  const tool = brandMediaTools.find((entry) => entry.canonicalName === name);
  const imageTool =
    name === 'image.generate' || name === 'image.edit'
      ? allRiceToolManifest.find((entry) => entry.canonicalName === name)
      : undefined;
  const readingSkill = name === 'workspace.skill.read';
  if (!tool && !readingSkill && !imageTool)
    throw new DataAccessError('authorization_denied');
  const capability =
    tool?.capability ?? imageTool?.capability ?? 'storage:read';
  if (capability !== 'storage:read' && capability !== 'storage:write')
    throw new DataAccessError('authorization_denied');
  const { ctx, scope: identity } = employeeChatIdentity(call);
  const [row] = await getDatabase()<{ execution_snapshot: unknown }[]>`
    select execution_snapshot from allrice_employee_runs where run_id=${ctx.runId} and organization_id=${ctx.organizationId}
      and workspace_id=${ctx.workspaceId!} and owner_id=${ctx.policySnapshot.subjectId}
      and session_id=${call.sessionId} and user_message_id=${call.userMessageId}`;
  const snapshot = EmployeeExecutionSnapshotSchema.parse(
    row?.execution_snapshot,
  );
  if (
    snapshot.schemaVersion !== 2 ||
    !snapshot.instance ||
    !snapshot.modules?.some((module) =>
      sameEmployeeModuleRelease(module.release, brandMediaRelease),
    )
  )
    throw new DataAccessError('authorization_denied');
  const scope = {
    organizationId: ctx.organizationId,
    workspaceId: ctx.workspaceId!,
    ownerId: ctx.policySnapshot.subjectId,
    instanceId: snapshot.instance.id,
  };
  const context: BrandContentIdentity = {
    ...identity,
    memberships: ctx.policySnapshot.memberships,
    authenticatedAt: ctx.startedAt,
  };
  const beforeCommit = async (tx: Tx, checkTarget = false) => {
    await requireBrandContentScope(
      tx,
      context,
      scope,
      capability === 'storage:write',
      'workflow',
    );
    const instance = await getEmployeeInstance(identity, scope.instanceId, tx);
    const live = await assertEmployeeChatToolExecution(tx, call, instance, {
      name,
      capability,
    });
    await assertEmployeeChatHumanSource(call, tx);
    await assertFrozenBrandMediaModule(
      tx,
      live.snapshot,
      scope,
      checkTarget &&
        (name === 'workspace.brand_media.article.submit' || !!imageTool),
    );
    if (
      tool?.risk === 'managed_write' ||
      (imageTool && snapshot.moduleInvocation)
    ) {
      const invocation = live.snapshot.moduleInvocation;
      if (
        !invocation ||
        (imageTool
          ? invocation.intent.operation !== 'image'
          : tool?.handlerRef === 'candidates'
            ? invocation.intent.operation !== 'candidates'
            : invocation.intent.operation !== 'article')
      )
        throw new DataAccessError('authorization_denied');
      await assertReferences(
        tx,
        context,
        scope,
        brandMediaIntentReferences(invocation.intent),
      );
    }
  };
  await transaction(getDatabase(), (tx) => beforeCommit(tx));
  return {
    context,
    scope,
    invocation: snapshot.moduleInvocation,
    beforeCommit,
  };
}
/** Any Run with the frozen module can pass workbench output to the image tool.
 * Only explicit module requests have a fixed image intent and artifact policy. */
export async function authorizeBrandMediaImage(
  call: EmployeeChatCall,
  name: string,
) {
  const { context } = call;
  const sql = getDatabase();
  const [row] = await sql<{ invocation: unknown; has_brand_media: boolean }[]>`
    select execution_snapshot->'moduleInvocation' invocation,
      execution_snapshot->'modules' @> ${sql.json([{ release: { moduleId: brandMediaModule.id } }])} as has_brand_media
    from allrice_employee_runs
    where run_id=${context.runId} and organization_id=${context.organizationId}
      and workspace_id=${context.workspaceId!} and owner_id=${context.policySnapshot.subjectId}`;
  if (!row?.invocation && !row?.has_brand_media) return undefined;
  if (
    !call.userMessageId ||
    !Number.isSafeInteger(call.worker.attempt) ||
    call.worker.attempt < 0
  )
    throw new DataAccessError('authorization_denied');
  if (row.invocation) {
    const { intent } = BrandMediaInvocationSchema.parse(row.invocation);
    const args = call.arguments as { prompt?: unknown; source?: unknown };
    if (
      intent.operation !== 'image' ||
      name !== 'image.generate' ||
      args.prompt !== intent.description ||
      args.source !== undefined
    )
      throw new DataAccessError('authorization_denied');
  }
  return authorizeBrandMediaTool(call, name);
}
export async function readBrandMediaTool(
  call: EmployeeChatCall,
  args: Record<string, unknown>,
) {
  const authority = await authorizeBrandMediaTool(
    call,
    'workspace.brand_media.read',
  );
  return transaction(getDatabase(), async (tx) => {
    await authority.beforeCommit(tx);
    return readBrandMediaToolRecords(
      tx,
      authority.context,
      authority.scope,
      args,
    );
  });
}

type AccountBrandMediaEmployee = Pick<
  DEntryIdentity,
  'organizationId' | 'workspaceId' | 'personId' | 'employeeInstanceId'
>;

/** Resolve nominated history against the underlying library and its current
 * sources. The model's first write owns the transaction and takes shared
 * pins on these rows; the Guest's earlier projection owns no publication. */
async function readBrandHistoryDeadlines(
  tx: Tx,
  sourceFiles: readonly { index: number; id: string }[],
  sourceRevisions: readonly { index: number; id: string }[],
) {
  if (!sourceFiles.length && !sourceRevisions.length)
    return new Map<number, number>();
  const checkedAt = performance.now();
  const remaining = await tx<{ source: number; ms: number | null }[]>`
    with recursive revision_roots(source,id) as (
      select * from unnest(${sourceRevisions.map(({ index }) => index)}::int[],
        ${sourceRevisions.map(({ id }) => id)}::uuid[])
    ), objects(source,id) as (
      (select * from unnest(${sourceFiles.map(({ index }) => index)}::int[],
        ${sourceFiles.map(({ id }) => id)}::uuid[])
       union select i.source,r.file_object_id from revision_roots i
         join allrice_knowledge_revisions r on r.id=i.id
       union select i.source,b.origin_object_id from revision_roots i
         join allrice_knowledge_revisions r on r.id=i.id
         join allrice_workbench_reference_bindings b on b.source_id=r.knowledge_source_id)
      union
      select o.source,child.id from objects o
        join allrice_deliverable_versions v on v.object_id=o.id
        join allrice_workbench_artifacts a on a.version_id=v.id
          and a.request_id like ${brandMediaAiDeliveryPattern}
        join allrice_d_entry_task_queue q on q.id=a.run_id
        cross join lateral (
          select (q.input#>>'{brandMediaAi,sources,body,objectId}')::uuid as id
          union select pinned.id
            from jsonb_array_elements(
              coalesce(q.input#>'{brandMediaAi,sources,references}','[]'::jsonb)
              || coalesce(q.input#>'{brandMediaAi,sources,topicReferences}','[]'::jsonb)
            ) pin
            left join allrice_knowledge_revisions r on r.id=(pin->>'revisionId')::uuid
            left join allrice_workbench_reference_bindings b on b.source_id=r.knowledge_source_id
            cross join lateral (values
              ((pin->'file'->>'objectId')::uuid), (r.file_object_id), (b.origin_object_id)
            ) pinned(id)
        ) child where child.id is not null
    )
    select i.source,
      extract(epoch from (min(o.retention_until)-clock_timestamp()))::float8*1000 as ms
    from objects i join allrice_storage_objects o on o.id=i.id group by i.source`;
  return new Map(
    remaining.flatMap(({ source, ms }) =>
      ms === null ? [] : [[source, checkedAt + ms] as const],
    ),
  );
}

export async function authorizeAccountBrandMediaHistory(
  tx: Tx,
  context: ContentIdentity,
  employee: AccountBrandMediaEmployee & { threadId: string },
  history: readonly BrandMediaHistoryProof[],
  lock: boolean,
  readLockedPrincipal?: () => Promise<ContentPrincipal | null>,
) {
  const scope = accountBrandMediaScope(employee);
  if (!history.length) return { allowed: [] };
  const principal = await (lock && readLockedPrincipal
    ? readLockedPrincipal()
    : readContentPrincipal(
        { ...context, workspaceId: scope.workspaceId },
        tx,
        lock,
      ));
  if (
    principal?.userId !== scope.ownerId ||
    principal.organizationId !== scope.organizationId
  )
    throw new DataAccessError('authorization_denied');
  const scopeFilter = tx`organization_id=${scope.organizationId}
    and workspace_id=${scope.workspaceId} and owner_id=${scope.ownerId}
    and instance_id=${scope.instanceId}`;
  const articleIds = history.flatMap((proof) =>
    proof.kind === 'article' ? [proof.id] : [],
  );
  const articles = articleIds.length
    ? await tx<
        {
          id: string;
          topic_id: string;
          revision: number;
          reference_pins: unknown;
          body_file: unknown;
          images: unknown;
        }[]
      >`
    select id,topic_id,revision,reference_pins,body_file,images
    from allrice_brand_media_articles where ${scopeFilter}
      and id=any(${articleIds}::uuid[]) and not (${pageAiArticle(tx, scope)})
    order by id`
    : [];
  const topicIds = [
    ...articles.map(({ topic_id }) => topic_id),
    ...history.flatMap((proof) => (proof.kind === 'topic' ? [proof.id] : [])),
  ];
  const topics = topicIds.length
    ? await tx<
        {
          id: string;
          revision: number;
          reference_pins: unknown;
          source_run_id: string | null;
        }[]
      >`
    select id,revision,reference_pins,source_run_id
    from allrice_brand_media_topics where ${scopeFilter}
      and id=any(${topicIds}::uuid[]) and not (${pageAiTopic(tx, scope)})
    order by id`
    : [];
  const byTopic = new Map(topics.map((row) => [row.id, row]));
  const byArticle = new Map(articles.map((row) => [row.id, row]));
  const runIds = topics.flatMap(({ source_run_id }) =>
    source_run_id ? [source_run_id] : [],
  );
  const runs = runIds.length
    ? await tx<{ id: string }[]>`
    select r.id from allrice_employee_runs er
    join allrice_runs r on r.id=er.run_id and r.organization_id=er.organization_id
      and r.workspace_id=er.workspace_id and r.owner_id=er.owner_id
    join allrice_chat_sessions s on s.id=er.session_id and s.organization_id=er.organization_id
      and s.workspace_id=er.workspace_id and s.owner_id=er.owner_id
    where r.id=any(${runIds}::uuid[]) and r.organization_id=${scope.organizationId}
      and r.workspace_id=${scope.workspaceId} and r.owner_id=${scope.ownerId}
      and coalesce(s.employee_instance_id,s.employee_assignment_id)=${scope.instanceId}
    order by r.id ${lock ? tx`for share of er,r,s nowait` : tx``}`
    : [];
  const availableRuns = new Set(runs.map(({ id }) => id));
  const claims = history.flatMap((proof) => {
    if (proof.kind === 'quote' || proof.kind === 'link') return [];
    const article =
      proof.kind === 'article' ? byArticle.get(proof.id) : undefined;
    const topic = byTopic.get(article?.topic_id ?? proof.id);
    const record = proof.kind === 'article' ? article : topic;
    if (
      !topic ||
      record?.revision !== proof.revision ||
      (proof.kind === 'topic' &&
        topic.source_run_id &&
        !availableRuns.has(topic.source_run_id))
    )
      return [];
    const pins = [
      ...BrandMediaReferencesSchema.parse(topic.reference_pins),
      ...BrandMediaReferencesSchema.parse(article?.reference_pins ?? []),
    ];
    const body =
      article?.body_file == null
        ? null
        : BrandMediaFileSchema.parse(article.body_file);
    const images = BrandMediaImagesSchema.parse(article?.images ?? []);
    return [{ proof, pins, body, images }];
  });
  const allPins = claims.flatMap(({ pins }) => pins);
  const refs = allPins.filter((pin) => pin.origin === 'reference');
  const quotes: {
    proof: BrandMediaHistoryProof;
    locator:
      | EmployeeFileMentionPin
      | NonNullable<ReturnType<typeof parseReferenceLink>>;
  }[] = [];
  for (const proof of history) {
    if (proof.kind === 'link') {
      const locator = parseReferenceLink(proof.url);
      if (
        locator &&
        (!('organizationId' in locator) ||
          !locator.organizationId ||
          locator.organizationId === scope.organizationId)
      )
        quotes.push({ proof, locator });
    }
    if (proof.kind === 'quote') {
      try {
        const mention = decodeEmployeeFileMention(proof.encoded);
        if (mention?.threadId === employee.threadId)
          quotes.push({ proof, locator: mention.pin });
      } catch {
        continue;
      }
    }
  }
  const refIds = [
    ...new Set([
      ...refs.map(({ revisionId }) => revisionId),
      ...quotes.flatMap(({ locator }) =>
        'revisionId' in locator ? [locator.revisionId] : [],
      ),
    ]),
  ];
  const files = claims.flatMap(({ pins, body, images }) => [
    ...pins.flatMap((pin) =>
      pin.origin !== 'reference' ? [pin.file.objectId] : [],
    ),
    ...(body ? [body.objectId] : []),
    ...images.map(({ file }) => file.objectId),
  ]);
  for (const { locator } of quotes)
    if ('objectId' in locator) files.push(locator.objectId);
  const { readableRefs, material } = await readReferenceHistorySources(
    tx,
    context,
    principal,
    scope,
    refIds,
    files,
    lock,
  );
  const objects = files.length
    ? await tx<
        {
          id: string;
          checksum: string;
          media_type: string;
          category: string;
        }[]
      >`
    select o.id,o.checksum,o.media_type,o.category from allrice_storage_objects o
    where o.id=any(${files}::uuid[]) and o.organization_id=${scope.organizationId}
      and o.workspace_id=${scope.workspaceId} and o.owner_id=${scope.ownerId}
      and o.state='ready' and o.deleted_at is null and o.immutable
      and (o.retention_until is null or o.retention_until>clock_timestamp())
      and not ${brandMediaAiObject(tx, 'o')}
      and not exists(select 1 from allrice_knowledge_revisions r where r.file_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_materials m where m.object_id=o.id)
      and not exists(select 1 from allrice_company_run_assets a where a.material_object_id=o.id)
    order by o.id ${lock ? tx`for share nowait` : tx``}`
    : [];
  const objectById = new Map(objects.map((object) => [object.id, object]));
  if (lock && files.length) {
    await tx`select s.id from allrice_chat_sessions s
      join allrice_deliverable_versions v on v.session_id=s.id
        and v.organization_id=s.organization_id and v.workspace_id=s.workspace_id and v.owner_id=s.owner_id
      where v.object_id=any(${files}::uuid[]) and s.organization_id=${scope.organizationId}
        and s.workspace_id=${scope.workspaceId} and s.owner_id=${scope.ownerId}
      order by s.id for share of s nowait`;
    await tx`select a.version_id from allrice_workbench_artifacts a
      join allrice_deliverable_versions v on v.id=a.version_id
        and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id and v.owner_id=a.owner_id
      where v.object_id=any(${files}::uuid[]) and a.organization_id=${scope.organizationId}
        and a.workspace_id=${scope.workspaceId} and a.owner_id=${scope.ownerId}
      order by a.version_id for share of a nowait`;
  }
  const versions = files.length
    ? await tx<
        {
          id: string;
          object_id: string;
          allowed: boolean;
          quoted: boolean;
          platform_test_run_id: string | null;
        }[]
      >`
    select dv.id,dv.object_id,dv.platform_test_run_id,
      (dv.platform_test_run_id is null and s.id is not null
        and coalesce(s.employee_instance_id,s.employee_assignment_id)=${scope.instanceId}
        and coalesce(a.provenance->>'kind','') <> 'project_snapshot') as allowed,
      (s.id is not null and ${businessDeliverablePredicate(tx)}) as quoted
    from allrice_deliverable_versions dv left join allrice_chat_sessions s
       on s.id=dv.session_id and s.organization_id=dv.organization_id and s.workspace_id=dv.workspace_id
       and s.owner_id=dv.owner_id
    left join allrice_workbench_artifacts a on a.version_id=dv.id
        and a.organization_id=dv.organization_id and a.workspace_id=dv.workspace_id and a.owner_id=dv.owner_id
    where dv.object_id=any(${files}::uuid[]) and dv.organization_id=${scope.organizationId}
      and dv.workspace_id=${scope.workspaceId} and dv.owner_id=${scope.ownerId}
    order by dv.version desc,dv.id ${lock ? tx`for share of dv nowait` : tx``}`
    : [];
  const versionByObject = new Map(
    [...versions].reverse().map((row) => [row.object_id, row]),
  );
  const latestOrdinaryVersion = new Map(
    [...versions]
      .reverse()
      .filter((row) => row.platform_test_run_id === null)
      .map((row) => [row.object_id, row]),
  );
  const derivedDeadlines = new Map<string, number>();
  const policies = await readWorkbenchFilePolicies(
    tx,
    principal,
    files,
    false,
    {
      deadlines: derivedDeadlines,
      lock,
    },
  );
  const readableFile = (
    file: { objectId: string; checksum: string; versionId?: string },
    upload: boolean,
    image = false,
  ) => {
    const object = objectById.get(file.objectId);
    if (
      !object ||
      object.checksum !== file.checksum ||
      policies.get(file.objectId)?.canRead === false ||
      (image &&
        !['image/png', 'image/jpeg', 'image/webp'].includes(object.media_type))
    )
      return false;
    const version = versionByObject.get(object.id);
    if (
      upload &&
      (object.category !== 'uploads' ||
        (image && object.media_type === 'image/webp'))
    )
      return false;
    return version
      ? version.allowed && (!file.versionId || version.id === file.versionId)
      : !file.versionId && object.category === 'uploads';
  };
  const imageIds = claims.flatMap(({ images }) =>
    images.flatMap((image) =>
      'operationId' in image && image.operationId ? [image.operationId] : [],
    ),
  );
  const operations = imageIds.length
    ? await tx<{ id: string; result: { modelContent?: string } }[]>`
    select i.id,i.result from allrice_image_operations i
    join allrice_chat_sessions s on s.id=i.session_id and s.organization_id=i.organization_id
      and s.workspace_id=i.workspace_id and s.owner_id=i.owner_id
    where i.id=any(${imageIds}::uuid[]) and i.organization_id=${scope.organizationId}
      and i.workspace_id=${scope.workspaceId} and i.owner_id=${scope.ownerId} and i.status='succeeded'
      and coalesce(s.employee_instance_id,s.employee_assignment_id)=${scope.instanceId}
    order by i.id ${lock ? tx`for share of i,s nowait` : tx``}`
    : [];
  const imagesByOperation = new Map(
    operations.map(({ id, result }) => {
      try {
        const value: unknown = JSON.parse(result.modelContent ?? 'null');
        return [id, value] as const;
      } catch {
        return [id, null] as const;
      }
    }),
  );
  const allowed: BrandMediaHistoryProof[] = claims
    .filter(
      ({ pins, body, images }) =>
        pins.every((pin) =>
          pin.origin === 'reference'
            ? readableRefs.has(pin.sourceId + ':' + pin.revisionId)
            : readableFile(pin.file, pin.origin === 'upload'),
        ) &&
        (!body || readableFile(body, false)) &&
        images.every((image) => {
          if (!readableFile(image.file, 'origin' in image, true)) return false;
          if (image.source !== 'generated') return true;
          const receipt = imagesByOperation.get(image.operationId!);
          return (
            !!receipt &&
            typeof receipt === 'object' &&
            'objectId' in receipt &&
            receipt.objectId === image.file.objectId &&
            'checksum' in receipt &&
            receipt.checksum === image.file.checksum
          );
        }),
    )
    .map(({ proof }) => proof);
  for (const { proof, locator } of quotes) {
    if ('objectId' in locator) {
      const { objectId, checksum } = locator;
      if (
        objectById.get(objectId)?.checksum === checksum &&
        latestOrdinaryVersion.get(objectId)?.quoted &&
        policies.get(objectId)?.canRead !== false
      )
        allowed.push(proof);
      continue;
    }
    if (material(locator)) allowed.push(proof);
  }
  if (lock && allowed.length) {
    // Brand writes authorize references before changing a row. Pin the
    // content revisions last, in the same order.
    const currentTopic = await readBrandMediaTopicPins(
      tx,
      scope,
      topicIds,
      true,
      tx`not (${pageAiTopic(tx, scope)})`,
    );
    const currentArticle = await pinBrandMediaArticles(
      tx,
      scope,
      articleIds,
      tx`not (${pageAiArticle(tx, scope)})`,
    );
    for (let i = allowed.length - 1; i >= 0; i--) {
      const proof = allowed[i]!;
      if (proof.kind === 'quote' || proof.kind === 'link') continue;
      const topicId =
        proof.kind === 'topic' ? proof.id : byArticle.get(proof.id)?.topic_id;
      if (
        !topicId ||
        currentTopic.get(topicId)?.revision !==
          byTopic.get(topicId)?.revision ||
        (proof.kind === 'article' &&
          (currentArticle.get(proof.id)?.revision !== proof.revision ||
            currentArticle.get(proof.id)?.topic_id !== topicId))
      )
        allowed.splice(i, 1);
    }
  }
  if (!lock || !allowed.length) return { allowed };
  const indices = new Map(
    allowed.map((proof, index) => [JSON.stringify(proof), index]),
  );
  const sourceFiles: { index: number; id: string }[] = [];
  const sourceRevisions: { index: number; id: string }[] = [];
  for (const { proof, pins, body, images } of claims) {
    const index = indices.get(JSON.stringify(proof));
    if (index === undefined) continue;
    if (body) sourceFiles.push({ index, id: body.objectId });
    for (const { file } of images)
      sourceFiles.push({ index, id: file.objectId });
    for (const pin of pins) {
      if (pin.origin === 'reference')
        sourceRevisions.push({ index, id: pin.revisionId });
      else sourceFiles.push({ index, id: pin.file.objectId });
    }
  }
  for (const { proof, locator } of quotes) {
    const index = indices.get(JSON.stringify(proof));
    if (index === undefined) continue;
    if ('objectId' in locator)
      sourceFiles.push({ index, id: locator.objectId });
    else sourceRevisions.push({ index, id: locator.revisionId });
  }
  const deadlines = await readBrandHistoryDeadlines(
    tx,
    sourceFiles,
    sourceRevisions,
  );
  const lineageDeadlines = new Map<number, number>();
  for (const { index, id } of sourceFiles) {
    const deadline = derivedDeadlines.get(id);
    if (deadline !== undefined)
      lineageDeadlines.set(
        index,
        Math.min(deadline, lineageDeadlines.get(index) ?? Infinity),
      );
  }
  const allows = (proof: BrandMediaHistoryProof, now = performance.now()) => {
    const index = indices.get(JSON.stringify(proof));
    return (
      index !== undefined &&
      now < (deadlines.get(index) ?? Infinity) &&
      Date.now() < (lineageDeadlines.get(index) ?? Infinity)
    );
  };
  return {
    allowed,
    allows,
    assertCurrent() {
      const now = performance.now();
      if (allowed.some((proof) => !allows(proof, now)))
        throw new DataAccessError('authorization_denied');
    },
  };
}

function accountBrandMediaScope(
  employee: AccountBrandMediaEmployee,
): BrandMediaScope {
  return {
    organizationId: employee.organizationId,
    workspaceId: employee.workspaceId,
    ownerId: employee.personId,
    instanceId: employee.employeeInstanceId,
  };
}

/** The account Host supplies the already authenticated A1 employee. This
 * receipt also changes on reinstall, even when the release stays identical. */
export async function readAccountBrandMediaGrant(
  tx: Tx,
  employee: AccountBrandMediaEmployee,
  lock = false,
) {
  const scope = accountBrandMediaScope(employee);
  const [row] = await tx<{ manifest: unknown }[]>`
    select v.manifest
    from allrice_employee_instances i
    join allrice_employee_assignments a on a.id=i.assignment_id
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
      and a.user_id=i.owner_id and a.active
    join allrice_employee_versions v on v.id=a.employee_version_id
      and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id
    where i.id=${scope.instanceId} and i.organization_id=${scope.organizationId}
      and i.workspace_id=${scope.workspaceId} and i.owner_id=${scope.ownerId}
      and i.archived_at is null
    ${lock ? tx`for share of i,a nowait` : tx``}`;
  const manifest = EmployeeManifestSchema.safeParse(row?.manifest).data;
  // Storage reads are an ordinary manifest capability, independent of the
  // tool and Skill grants assembled from an installed module.
  if (
    !manifest?.capabilities.includes('storage:read') ||
    (manifest.schemaVersion === 2 &&
      manifest.securityPolicy.deniedCapabilities.includes('storage:read'))
  )
    return null;
  try {
    const binding = await requireEmployeeModuleBinding(
      tx,
      scope,
      brandMediaRelease,
      undefined,
      lock,
    );
    return brandContentDigest({
      employee: scope,
      release: binding.release,
      enabledAt: binding.enabledAt,
      revision: binding.revision,
    });
  } catch (error) {
    if (error instanceof EmployeeModuleError) return null;
    throw error;
  }
}

type BrandDisclosure = NonNullable<DEntryModelDisclosureProof['brandMedia']>;

export async function lockBrandMediaModelDisclosure(
  tx: Tx,
  context: ContentIdentity,
  root: AccountBrandMediaEmployee & {
    threadId: string;
    nativeSessionId: string;
  },
  proofs: readonly BrandDisclosure[],
  signal: AbortSignal,
) {
  const scoped = proofs.filter(
    ({ rootNativeSessionId }) => rootNativeSessionId === root.nativeSessionId,
  );
  if (!brandMediaPluginPublished || scoped.length === 0) return () => false;

  const grant = await readAccountBrandMediaGrant(tx, root, true);
  if (!grant) return () => false;
  const sources = [
    ...new Map(
      scoped
        .filter((proof) => proof.grant === grant)
        .flatMap(({ sources }) =>
          (sources ?? []).map((pin) => [JSON.stringify(pin), pin] as const),
        ),
    ).values(),
  ];
  const history = await authorizeAccountBrandMediaHistory(
    tx,
    context,
    root,
    sources,
    true,
  );
  signal.throwIfAborted();
  return (proof: BrandDisclosure) => {
    if (
      proof.rootNativeSessionId !== root.nativeSessionId ||
      proof.grant !== grant
    )
      return false;
    const now = performance.now();
    return (proof.sources ?? []).every(
      (pin) => history.allows?.(pin, now) === true,
    );
  };
}

async function readBrandMediaToolRecords(
  tx: Tx,
  context: BrandContentIdentity,
  scope: BrandMediaScope,
  args: unknown,
) {
  const input = BrandMediaReadInputSchema.parse({
    ...BrandMediaToolReadSchema.parse(args),
    workspaceId: scope.workspaceId,
    instanceId: scope.instanceId,
  });
  const result = BrandMediaReadResultSchema.parse(
    await readBrandMediaRecords(tx, scope, input, false, {
      topicPredicate: tx`not (${pageAiTopic(tx, scope)})`,
      articlePredicate: tx`not (${pageAiArticle(tx, scope)})`,
    }),
  );
  if (result.view === 'article')
    await assertArticle(tx, context, scope, result.article);
  else if (result.view === 'topics') {
    for (const topic of result.items)
      await assertResult(tx, context, scope, { kind: 'topic', topic });
  } else {
    for (const article of result.items)
      await assertArticle(tx, context, scope, article);
  }
  return result;
}

/** Read only after A5 has proved the native execution's current principal. */
export async function readAccountBrandMediaTool(
  tx: Tx,
  business: DEntryBusinessScope,
  requestId: string,
  grant: string,
  args: unknown,
) {
  const employee = business.origin.session;
  const scope = accountBrandMediaScope(employee);
  const context: BrandContentIdentity = {
    ...business.principal,
    requestId,
    actor: { type: 'user', id: scope.ownerId },
    memberships: [],
    authenticatedAt: new Date().toISOString(),
  };
  if ((await readAccountBrandMediaGrant(tx, employee, true)) !== grant)
    throw new DataAccessError('authorization_denied');
  return readBrandMediaToolRecords(tx, context, scope, args);
}

/** A one-way audit of the existing immutable delivery, committed with it. */
export async function recordBrandMediaDelivery(
  tx: Tx,
  call: EmployeeChatCall,
  name: string,
  artifactId: string,
) {
  const { ctx } = employeeChatIdentity(call);
  await tx`insert into allrice_audit_events(organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,metadata)
    values(${ctx.organizationId},${ctx.workspaceId!},${ctx.policySnapshot.subjectId},'brand.media.delivery','deliverable_version',${artifactId},
      'recorded','immutable_module_delivery',${tx.json({ runId: ctx.runId, tool: name, callId: call.callId, module: brandMediaRelease })})`;
}
export async function submitBrandMediaArticle(
  call: EmployeeChatCall,
  raw: unknown,
) {
  const input = BrandMediaArticleSubmissionSchema.parse(raw);
  const authority = await authorizeBrandMediaTool(
    call,
    'workspace.brand_media.article.submit',
  );
  const intent = authority.invocation?.intent;
  if (
    !intent ||
    intent.operation !== 'article' ||
    input.articleId !== intent.articleId ||
    input.expectedRevision !== intent.expectedRevision ||
    input.requestId !== authority.invocation!.intent.requestId ||
    input.workspaceId !== authority.scope.workspaceId ||
    input.instanceId !== authority.scope.instanceId
  )
    throw new DataAccessError('authorization_denied');
  return transaction(getDatabase(), async (tx) => {
    // Replay can read the completed revision, but still checks current authority.
    await authority.beforeCommit(tx, false);
    return requestOnce(
      tx,
      authority.context,
      authority.scope,
      input.requestId,
      { submission: input, runId: call.context.runId },
      'article.submit',
      async (result) => {
        const article = BrandMediaMutationResultSchema.parse(result);
        await assertResult(tx, authority.context, authority.scope, article);
        return article;
      },
      async () => {
        await authority.beforeCommit(tx, true);
        await holdFileAuthority(
          tx,
          authority.context,
          authority.scope,
          input.body,
          true,
        );
        await assertBrandContentFile(
          tx,
          authority.context,
          authority.scope,
          input.body,
        );
        const [delivery] =
          await tx`select a.version_id from allrice_workbench_artifacts a
        join allrice_audit_events e on e.resource_id=a.version_id and e.action='brand.media.delivery'
        where a.version_id=${input.body.versionId} and a.run_id=${call.context.runId} and a.organization_id=${authority.scope.organizationId}
          and a.workspace_id=${authority.scope.workspaceId} and a.owner_id=${authority.scope.ownerId}
          and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id and e.actor_id=a.owner_id
          and e.metadata->>'tool'='workspace.brand_media.article.submit' and e.metadata->>'callId'=${call.callId} for share of a`;
        if (!delivery) fail('source_reference_invalid');
        const article = await submitBrandMediaArticleRecord(
          tx,
          authority.scope,
          input,
        );
        await assertArticle(tx, authority.context, authority.scope, article);
        return { kind: 'article' as const, article };
      },
    );
  });
}
export async function readBrandMediaSkill(
  call: EmployeeChatCall,
  skills: Parameters<typeof readFrozenSkillResource>[0],
  path: string,
) {
  const authority = await authorizeBrandMediaTool(call, 'workspace.skill.read');
  return transaction(getDatabase(), async (tx) => {
    await authority.beforeCommit(tx);
    const result = readFrozenSkillResource(skills, 'brand-media', path);
    if (
      result.checksum !== brandMediaUsage.checksum ||
      result.bundleChecksum !== brandMediaSkill().bundle!.checksum
    )
      throw new DataAccessError('authorization_denied');
    return result;
  });
}
/** Cold recovery projects only owned Run, version and receipt facts. */
type BrandMediaRunIdentity = {
  run: RunSnapshot;
  sessionId: string;
  invocation: BrandMediaInvocation;
};

type BrandMediaRunDelivery = {
  file: NonNullable<BrandMediaArticle['body']>;
  object: StorageObject;
  fileName: string;
  format: DeliveryFormat;
  provenanceKind: string | null;
  provenanceRunId: string | null;
  deadline: number;
};

type BrandMediaRunProjection = BrandMediaRunIdentity & {
  image: {
    operationId: string | null;
    status: 'running' | 'succeeded' | 'failed' | 'unknown' | null;
    file: BrandMediaArticle['body'];
    fileName: string | null;
    adoptable: boolean;
    retryable: boolean;
  } | null;
  submission: { articleUpdated: boolean; revision: number | null } | null;
  deliveries: BrandMediaRunDelivery[];
  addedCandidates: BrandMediaTopic['candidate'][];
  unavailable: boolean;
};

function unavailableBrandMediaRun({
  run,
  sessionId,
  invocation,
}: BrandMediaRunIdentity): BrandMediaRunProjection & { deliveries: [] } {
  return {
    run,
    sessionId,
    invocation,
    image: null,
    submission: null,
    deliveries: [],
    addedCandidates: [],
    unavailable: true,
  };
}

async function readBrandMediaRunFiles(
  tx: Tx,
  context: RequestContext,
  scope: BrandMediaScope,
  principal: ContentPrincipal,
  pins: BrandMediaTopic['references'],
  versionIds: string[],
) {
  const refIds = new Set<string>();
  const pinnedObjects = new Set<string>();
  for (const pin of pins) {
    if (pin.origin === 'reference') refIds.add(pin.revisionId);
    else pinnedObjects.add(pin.file.objectId);
  }
  const { readableRefs, byRevision } = await readBrandMediaReferences(
    tx,
    context,
    principal,
    scope,
    [...refIds],
    false,
  );
  const versions =
    versionIds.length || pinnedObjects.size
      ? await tx<
          {
            id: string;
            object_id: string;
            session_id: string;
            file_name: string;
            format: DeliveryFormat;
            request_id: string | null;
            provenance_kind: string | null;
            provenance_run_id: string | null;
            readable: boolean;
          }[]
        >`
      select v.id,v.object_id,v.session_id,v.file_name,v.format,a.request_id,
        a.provenance->>'kind' as provenance_kind,a.provenance->>'runId' as provenance_run_id,
        (v.platform_test_run_id is null and s.id is not null
          and coalesce(a.provenance->>'kind','')<>'project_snapshot') as readable
      from allrice_deliverable_versions v
      left join allrice_chat_sessions s on s.id=v.session_id
        and s.organization_id=v.organization_id and s.workspace_id=v.workspace_id and s.owner_id=v.owner_id
        and coalesce(s.employee_instance_id,s.employee_assignment_id)=${scope.instanceId}
      left join allrice_workbench_artifacts a on a.version_id=v.id
        and a.organization_id=v.organization_id and a.workspace_id=v.workspace_id and a.owner_id=v.owner_id
      where v.organization_id=${scope.organizationId} and v.workspace_id=${scope.workspaceId}
        and v.owner_id=${scope.ownerId}
        and (v.id=any(${versionIds}::uuid[]) or v.object_id=any(${[...pinnedObjects]}::uuid[]))`
      : [];
  const versionsById = new Map(
    versions.map((version) => [version.id, version]),
  );
  const versionsByObject = new Map(
    versions.map((version) => [version.object_id, version]),
  );
  const objectIds = [
    ...new Set([...pinnedObjects, ...versionsByObject.keys()]),
  ];
  const objects = await readOrdinaryReadyStorageObjects(
    { organizationId: scope.organizationId, workspaceId: scope.workspaceId },
    objectIds,
    tx,
    'brand-media',
  );
  const byObject = new Map(
    objects
      .filter(
        ({ owner_id, immutable }) => owner_id === scope.ownerId && immutable,
      )
      .map((row) => [row.id, row]),
  );
  const deadlines = new Map<string, number>();
  const policies = await readWorkbenchFilePolicies(
    tx,
    principal,
    [...byObject.keys()],
    false,
    { deadlines, lock: false, workspaceId: scope.workspaceId },
  );
  const storedObject = (id: string) => {
    const row = byObject.get(id);
    if (!row || policies.get(id)?.canRead === false) return;
    const deadline = Math.min(
      row.retention_until?.getTime() ?? Infinity,
      deadlines.get(id) ?? Infinity,
    );
    if (deadline <= Date.now()) return;
    return { row, deadline };
  };

  // A retained account-generated reference can outlive the route that made
  // it. Its fixed source chain uses the same authorization as file download.
  // Ordinary Run deliveries never use that account-generated namespace.
  const accountSources = new Set<string>();
  for (const id of pinnedObjects) {
    const version = versionsByObject.get(id);
    if (
      !version?.readable ||
      !version.request_id?.startsWith(brandMediaAiDeliveryPrefix) ||
      !storedObject(id)
    )
      continue;
    const access = await workbenchOriginFileAccess(context, id, tx);
    if (access.canRead) accountSources.add(id);
  }

  return {
    allows(pin: BrandMediaTopic['references'][number]) {
      if (pin.origin === 'reference')
        return (
          byRevision.get(pin.revisionId)?.source === pin.sourceId &&
          readableRefs.has(pin.sourceId + ':' + pin.revisionId)
        );
      const { file } = pin;
      const stored = storedObject(file.objectId);
      if (stored?.row.checksum !== file.checksum) return false;
      const version = versionsByObject.get(file.objectId);
      if (pin.origin === 'upload' && stored.row.category !== 'uploads')
        return false;
      if (!version) return pin.origin === 'upload';
      return (
        version.readable &&
        (pin.origin !== 'file' || version.id === pin.file.versionId) &&
        (!version.request_id?.startsWith(brandMediaAiDeliveryPrefix) ||
          accountSources.has(file.objectId))
      );
    },
    delivery(
      versionId: string,
      sessionId: string,
    ): BrandMediaRunDelivery | undefined {
      const version = versionsById.get(versionId);
      if (
        !version?.readable ||
        version.session_id !== sessionId ||
        version.request_id?.startsWith(brandMediaAiDeliveryPrefix) ||
        context.workspaceId !== scope.workspaceId
      )
        return;
      const stored = storedObject(version.object_id);
      if (!stored) return;
      const object = referenceStorageObject(stored.row);
      return {
        file: BrandMediaFileSchema.parse({
          objectId: object.id,
          versionId,
          checksum: object.checksum,
        }),
        object: { ...object, key: ObjectKeySchema.parse(object.key) },
        fileName: version.file_name,
        format: version.format,
        provenanceKind: version.provenance_kind,
        provenanceRunId: version.provenance_run_id,
        deadline: stored.deadline,
      };
    },
  };
}

type BrandMediaRunImageRow = {
  run_id: string;
  id: string;
  operation_count: number;
  status: 'running' | 'succeeded' | 'failed' | 'unknown';
  result: { modelContent?: string } | null;
  version_id: string | null;
};

function projectBrandMediaRunImage(
  run: RunSnapshot,
  operation: BrandMediaRunImageRow | undefined,
  file: BrandMediaRunDelivery | undefined,
): BrandMediaRunProjection['image'] {
  let receipt: {
    objectId?: string;
    artifactId?: string;
    checksum?: string;
  } | null = null;
  try {
    receipt = JSON.parse(operation?.result?.modelContent ?? 'null');
  } catch {
    // An incomplete receipt leaves the image unadopted.
  }
  return {
    operationId: operation?.id ?? null,
    status: operation?.status ?? null,
    file: file?.file ?? null,
    fileName: file?.fileName ?? null,
    adoptable:
      operation?.status === 'succeeded' &&
      !!file &&
      receipt?.objectId === file.file.objectId &&
      receipt.artifactId === file.file.versionId &&
      receipt.checksum === file.file.checksum,
    retryable:
      !file &&
      (run.status === 'failed'
        ? !operation || operation.status === 'failed'
        : run.status === 'succeeded' &&
          operation?.status === 'failed' &&
          operation.operation_count === 1),
  };
}

async function readBrandMediaRunProjections(
  tx: Tx,
  context: RequestContext,
  scope: BrandMediaScope,
  principal: ContentPrincipal,
): Promise<BrandMediaRunProjection[]> {
  const rows = await tx<
    { run_id: string; session_id: string; execution_snapshot: unknown }[]
  >`
    select distinct on (execution_snapshot->'moduleInvocation'->'intent'->>'operation', execution_snapshot->'moduleInvocation'->'intent'->>'articleId')
      run_id,session_id,execution_snapshot from allrice_employee_runs
    where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId} and owner_id=${scope.ownerId}
      and execution_snapshot->'instance'->>'id'=${scope.instanceId}
      and execution_snapshot->'moduleInvocation'->'module'->'release'=${tx.json(brandMediaRelease)}
    order by execution_snapshot->'moduleInvocation'->'intent'->>'operation', execution_snapshot->'moduleInvocation'->'intent'->>'articleId', created_at desc,run_id desc`;
  if (!rows.length) return [];
  const runIds = rows.map(({ run_id }) => run_id);
  const runs = await readWorkspaceRunSnapshots(
    tx,
    context,
    scope.workspaceId,
    runIds,
  );
  const identities = rows.map((row) => {
    const snapshot = EmployeeExecutionSnapshotSchema.parse(
      row.execution_snapshot,
    );
    if (snapshot.schemaVersion !== 2 || !snapshot.moduleInvocation)
      throw new DataAccessError('authorization_denied');
    return {
      run: runs.get(row.run_id)!,
      sessionId: row.session_id,
      invocation: snapshot.moduleInvocation,
    };
  });
  const articleIds: string[] = [];
  const imageRunIds: string[] = [];
  const deliveryRunIds: string[] = [];
  const submissionIds: string[] = [];
  const pins: BrandMediaTopic['references'] = [];
  for (const {
    run,
    invocation: { intent },
  } of identities) {
    if (intent.operation !== 'candidates') articleIds.push(intent.articleId);
    if (intent.operation === 'article')
      submissionIds.push('brand-media:' + intent.requestId);
    if (intent.operation === 'image') imageRunIds.push(run.id);
    else deliveryRunIds.push(run.id);
    pins.push(...brandMediaIntentReferences(intent));
  }
  const articles = articleIds.length
    ? await tx<{ id: string }[]>`select id from allrice_brand_media_articles
      where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
        and owner_id=${scope.ownerId} and instance_id=${scope.instanceId}
        and id=any(${articleIds}::uuid[])`
    : [];
  const availableArticles = new Set(articles.map(({ id }) => id));
  const outputs = deliveryRunIds.length
    ? await tx<{ run_id: string; version_id: string }[]>`
      select a.run_id,a.version_id from allrice_workbench_artifacts a
      join allrice_audit_events e on e.resource_id=a.version_id and e.action='brand.media.delivery'
      where a.run_id=any(${deliveryRunIds}::uuid[]) and a.organization_id=${scope.organizationId}
        and a.workspace_id=${scope.workspaceId} and a.owner_id=${scope.ownerId}
        and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id and e.actor_id=a.owner_id
        and e.metadata->'module'=${tx.json(brandMediaRelease)}
      order by a.run_id,e.occurred_at,a.version_id`
    : [];
  const images = imageRunIds.length
    ? await tx<BrandMediaRunImageRow[]>`
      select distinct on (i.run_id) i.run_id,i.id,i.result,
        count(*) over(partition by i.run_id)::int as operation_count,
        case when i.status='running' and not exists(select 1 from allrice_jobs j
          where j.run_id=i.run_id and j.status='running' and j.cancel_requested_at is null
            and j.lease_expires_at>clock_timestamp() and j.timeout_at>clock_timestamp()) then 'unknown'
          else i.status end as status,
        (select a.version_id from allrice_workbench_artifacts a where a.run_id=i.run_id
          and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id and a.owner_id=i.owner_id
          and a.request_id='image:' || i.id::text) as version_id
      from allrice_image_operations i
      join allrice_employee_runs er on er.run_id=i.run_id and er.session_id=i.session_id
        and er.organization_id=i.organization_id and er.workspace_id=i.workspace_id and er.owner_id=i.owner_id
      where i.run_id=any(${imageRunIds}::uuid[]) and i.organization_id=${scope.organizationId}
        and i.workspace_id=${scope.workspaceId} and i.owner_id=${scope.ownerId}
      order by i.run_id,i.created_at,i.id`
    : [];
  const receipts = await tx<{ request_id: string; response: unknown }[]>`
    select request_id,response from allrice_brand_content_requests
    where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
      and owner_id=${scope.ownerId} and instance_id=${scope.instanceId}
      and (request_id=any(${submissionIds}::text[]) or
        (response->>'kind'='topic' and response->'topic'->>'sourceRunId'=any(${runIds}::text[])))
    order by created_at,request_id`;
  const receiptByRequest = new Map<string, BrandMediaArticle>();
  const candidatesByRun = new Map<string, BrandMediaTopic['candidate'][]>();
  for (const { request_id, response } of receipts) {
    const parsed = BrandMediaMutationResultSchema.safeParse(response);
    if (!parsed.success) continue;
    if (parsed.data.kind === 'article')
      receiptByRequest.set(request_id, parsed.data.article);
    if (parsed.data.kind === 'topic' && parsed.data.topic.sourceRunId) {
      const { sourceRunId, candidate } = parsed.data.topic;
      const candidates = candidatesByRun.get(sourceRunId) ?? [];
      candidates.push(candidate);
      candidatesByRun.set(sourceRunId, candidates);
    }
  }
  const files = await readBrandMediaRunFiles(
    tx,
    context,
    scope,
    principal,
    pins,
    [
      ...outputs.map(({ version_id }) => version_id),
      ...images.flatMap(({ version_id }) => (version_id ? [version_id] : [])),
    ],
  );
  const byRun = new Map<string, string[]>();
  for (const { run_id, version_id } of outputs) {
    const versions = byRun.get(run_id) ?? [];
    versions.push(version_id);
    byRun.set(run_id, versions);
  }
  const imageByRun = new Map(images.map((image) => [image.run_id, image]));
  return identities.map((identity) => {
    const {
      run,
      sessionId,
      invocation: { intent },
    } = identity;
    if (
      (intent.operation !== 'candidates' &&
        !availableArticles.has(intent.articleId)) ||
      !brandMediaIntentReferences(intent).every(files.allows)
    )
      return unavailableBrandMediaRun(identity);

    const deliveries: BrandMediaRunDelivery[] = [];
    for (const versionId of byRun.get(run.id) ?? []) {
      const delivery = files.delivery(versionId, sessionId);
      if (!delivery) return unavailableBrandMediaRun(identity);
      deliveries.push(delivery);
    }
    const operation = imageByRun.get(run.id);
    const imageFile = operation?.version_id
      ? files.delivery(operation.version_id, sessionId)
      : undefined;
    if (
      operation?.version_id &&
      (!imageFile ||
        imageFile.format !== 'png' ||
        !['image/png', 'image/jpeg', 'image/webp'].includes(
          imageFile.object.mediaType,
        ) ||
        imageFile.provenanceKind !== 'tool_result' ||
        imageFile.provenanceRunId !== run.id)
    )
      return unavailableBrandMediaRun(identity);

    let submission: BrandMediaRunProjection['submission'] = null;
    if (intent.operation === 'article' && deliveries.length) {
      const receipt = receiptByRequest.get('brand-media:' + intent.requestId);
      const articleUpdated =
        !!receipt &&
        receipt.id === intent.articleId &&
        deliveries.some(
          ({ file }) => file.versionId === receipt.body?.versionId,
        );
      submission = {
        articleUpdated,
        revision: articleUpdated ? receipt.revision : null,
      };
    }
    return {
      ...identity,
      image:
        intent.operation === 'image'
          ? projectBrandMediaRunImage(run, operation, imageFile)
          : null,
      submission,
      deliveries,
      addedCandidates: candidatesByRun.get(run.id) ?? [],
      unavailable: false,
    };
  });
}

export async function readBrandMediaRuns(
  context: RequestContext,
  raw: unknown,
  storage: StoragePort,
  db: Db = getDatabase(),
) {
  const input = EmployeeModuleScopeSchema.parse(raw);
  const scoped = { ...context, workspaceId: input.workspaceId };
  const snapshot = (expectedRevision?: number) =>
    employeeAccessTransaction(
      db,
      (tx) =>
        withContentPrincipalReadSnapshot(tx, scoped, async () => {
          const scope = await requireBrandContentScope(
            tx,
            context,
            input,
            false,
            'user',
            false,
          );
          const binding = await requireEmployeeModuleBinding(
            tx,
            scope,
            brandMediaRelease,
            expectedRevision,
            false,
          );
          const principal = await readContentPrincipal(scoped, tx);
          if (!principal) throw new DataAccessError('authorization_denied');
          const assertLogin = await readBrandMediaLoginDeadline(tx, scoped);
          const runs = await readBrandMediaRunProjections(
            tx,
            context,
            scope,
            principal,
          );
          return { runs, bindingRevision: binding.revision, assertLogin };
        }),
      { mode: 'isolation level repeatable read read only' },
    );

  try {
    const selected = await snapshot();
    const contents = new Map<string, string[] | null>();
    for (const { run, deliveries } of selected.runs) {
      if (!deliveries.length) continue;
      try {
        const bytes = [];
        for (const { object } of deliveries) {
          bytes.push(
            new TextDecoder().decode(await readArtifactBytes(storage, object)),
          );
        }
        contents.set(run.id, bytes);
      } catch (error) {
        if (!(error instanceof ArtifactReviewError)) throw error;
        contents.set(run.id, null);
      }
    }
    // Every byte is buffered outside the pool. A fresh snapshot rechecks
    // the same binding, frozen sources and exact versions before disclosure.
    const current = contents.size
      ? await snapshot(selected.bindingRevision)
      : selected;
    const previous = new Map(selected.runs.map((run) => [run.run.id, run]));
    const runs = current.runs.map(({ deliveries, ...row }) => {
      const bytes = contents.get(row.run.id);
      const planned = previous.get(row.run.id);
      if (
        bytes === null ||
        (deliveries.length &&
          (!bytes ||
            !planned ||
            !isDeepStrictEqual(row.invocation, planned.invocation) ||
            row.sessionId !== planned.sessionId ||
            !isDeepStrictEqual(deliveries, planned.deliveries) ||
            deliveries.some(({ deadline }) => Date.now() >= deadline)))
      )
        return unavailableBrandMediaRun(row);
      return {
        ...row,
        deliveries: deliveries.map(({ file, format }, index) => ({
          file,
          format,
          content: bytes![index]!,
        })),
      };
    });
    current.assertLogin();
    return { runs };
  } catch (error) {
    throwBrandMediaSourceError(error);
  }
}
