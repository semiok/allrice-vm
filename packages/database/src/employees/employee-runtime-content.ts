import {
  prepareReferenceArchive,
  type PreparedReferenceContent,
} from '../reference-archive-read.ts';
import {
  prepareReferenceImage,
  requireReferenceImagePin,
  checkReferenceImageSignal,
  referenceImageLimit,
  type ReferenceImageExecution,
} from '../reference-image-read.ts';
import {
  BrandContentWorkflowInvocationSchema,
  EmployeeExecutionSnapshotSchema,
  BrandFeedbackInputSchema,
  BrandContextContentSchema,
  BrandContentFileRefSchema,
  brandMediaIntentReferences,
  brandMediaModule,
  brandMediaPromptPreamble,
  type Membership,
} from '@allrice/contracts';
import { BrandContentError } from '../brand-content/rules.ts';
import type { BrandContentIdentity } from '../brand-content/types.ts';
import { ArtifactReviewError } from '../artifact-review.ts';
import {
  assertPersonalSkillsReadable,
  assertPersonalSkillPins,
  PersonalSkillError,
} from './personal-skills.ts';
import { randomUUID, createHash } from 'node:crypto';
import {
  assertReferenceSelections,
  readReferenceSelection,
  referenceCitationLabel,
  retrieveReferenceKnowledgeInTransaction,
  ReferenceRuntimeError,
  ReferencePublicationRuntimeError,
  referencePublicationDependencyRuns,
} from '../reference-runtime.ts';
import {
  prepareReferenceText,
  assertPreparedReferencesReadable,
  prepareReferenceSearch,
  referenceTextPage,
  referenceTextCitation,
  boundedReferenceToolResult,
  type PreparedReferenceText,
} from '../reference-search.ts';
import {
  EmployeeContentManifestSchema,
  EmployeeRuntimeContentSchema,
  EmployeeSceneReadSchema,
  EmployeeSceneStateSchema,
  ReferenceTextReadSchema,
  ReferenceImageReadSchema,
  ReferenceReadImageResultSchema,
  ReferenceReadImageInputSchema,
  ReferenceArchiveListResultSchema,
  ReferenceArchiveTextResultSchema,
  ReferenceArchiveReadSchema,
  ReferenceContentCallSchema,
  isBoundedReferenceToolName,
  referenceImagePolicy,
  ReferenceReadsSchema,
  ReferenceSelectionsSchema,
  ReferenceSearchInputSchema,
  ReferenceReadInputSchema,
  type ReferenceToolName,
  type ReferenceTextRead,
  type KnowledgeRetrievalResult,
  type EmployeeRuntimeContent,
  type EmployeeResolvedContent,
  type EmployeeInstanceSnapshot,
  SkillResourcePathSchema,
  PersonalSceneSkillResourceSchema,
  employeeContentLimits,
  personalWorkflowHistoryUnavailableMessage,
} from '@allrice/contracts';
import { getDatabase } from '../core/client.ts';
import { DataAccessError } from '../data.ts';
import { ZodError } from 'zod';
import {
  getContentAccess,
  readContentPrincipal,
  type ContentIdentity,
} from '../content-maintenance.ts';
import { runtimePolicyDigest } from '../runtime-policy.ts';
import {
  getEmployeeInstance,
  readEmployeeVersionPublication,
  EmployeeInstanceError,
} from './employee-instances.ts';
import { resolveEmployeeContentSource } from './employee-content-sources.ts';
import {
  contentOwnership,
  type ContentSetRow,
  type ContentSql,
  type ContentTx,
} from './employee-content-model.ts';
import { freezeEmployeeRuntimeContent } from './employee-content.ts';
import { employeeRuntimeScenes } from './employee-runtime-scenes.ts';
import { canUsePersonalEmployeeScenes } from './employee-instance-policy.ts';
import {
  readPersonalSceneSkillInTransaction,
  listPersonalSceneSkillsInTransaction,
} from './personal-scene-skills.ts';
import { EmployeeContentError } from './employee-content-model.ts';
import { EmployeeModuleError } from './employee-module-bindings.ts';

export class EmployeeRuntimeContentError extends Error {
  readonly code = 'EMPLOYEE_CONTENT_UNAVAILABLE';
  constructor(
    message = '工作要求或其引用资料已失效，请确认当前版本后重新发起任务。',
  ) {
    super(message);
  }
}
class PublicationContentUnavailableError extends EmployeeRuntimeContentError {}
const unavailable = () => {
  throw new EmployeeRuntimeContentError();
};
export const employeeContentReferenceKey = (
  ref: EmployeeRuntimeContent['layers'][number]['common'][number],
) => `${ref.sourceKind}:${ref.contentId}:${ref.revisionId}:${ref.digest}`;

/** Prepare the current binding separately from historical snapshot readers. */
export async function prepareEmployeeRuntimeContent(
  context: ContentIdentity,
  input: {
    instance: EmployeeInstanceSnapshot;
    employeeId: string;
    employeeVersionId: string;
  },
  sql?: ContentSql,
) {
  const freezeSql = sql ?? getDatabase();
  const content = await freezeEmployeeRuntimeContent(
    context,
    {
      instanceId: input.instance.id,
      employeeId: input.employeeId,
      employeeVersionId: input.employeeVersionId,
      ...((await canUsePersonalEmployeeScenes(input.instance, freezeSql))
        ? { personalScenes: true as const }
        : {}),
    },
    freezeSql,
  );
  await readEmployeeRuntimeContent(context, content, sql);
  return content;
}

/** No mutable assignment pointer, draft or stored DTO body is a runtime source.
 * Current authority is checked independently of the immutable version pin. */
export async function readEmployeeRuntimeContent(
  context: ContentIdentity,
  raw: unknown,
  sql: ContentSql = getDatabase(),
  instanceOwnerId?: string,
  lock = false,
  selectedSceneIds: readonly string[] = [],
) {
  return readRuntimeContent(
    context,
    raw,
    sql,
    instanceOwnerId,
    lock,
    selectedSceneIds,
  );
}

async function isPublicationPin(
  context: ContentIdentity,
  sourceId: string,
  revisionId: string,
  digest: string,
  sql: ContentSql,
) {
  const [source] = await sql`select s.id from allrice_knowledge_sources s
    join allrice_knowledge_revisions r on r.knowledge_source_id=s.id
    where s.id=${sourceId} and r.id=${revisionId} and r.checksum=${digest}
      and s.organization_id=${context.organizationId}
      and s.publication_kind is not null`;
  return !!source;
}

/** Only frozen-message provenance can omit model-only publication inputs.
 * The public byte-reading entry point above always checks every source. */
async function readRuntimeContent(
  context: ContentIdentity,
  raw: unknown,
  sql: ContentSql,
  instanceOwnerId?: string,
  lock = false,
  selectedSceneIds: readonly string[] = [],
  includePublications = true,
) {
  const parsed = EmployeeRuntimeContentSchema.safeParse(raw);
  if (!parsed.success) return unavailable();
  const snapshot = parsed.data;
  const { checksum, ...index } = snapshot;
  if (runtimePolicyDigest(index) !== checksum) return unavailable();
  let scenes;
  try {
    scenes = employeeRuntimeScenes(snapshot);
  } catch {
    return unavailable();
  }
  if (selectedSceneIds.some((id) => !scenes.some((s) => s.id === id)))
    return unavailable();
  try {
    const instance = await getEmployeeInstance(
      instanceOwnerId
        ? {
            actor: { type: 'user', id: instanceOwnerId },
            organizationId: context.organizationId,
            workspaceId: context.workspaceId,
          }
        : context,
      snapshot.instanceId,
      sql,
    );
    if (
      snapshot.personalScenes &&
      (!(await canUsePersonalEmployeeScenes(instance, sql)) ||
        snapshot.layers.length)
    )
      return unavailable();
    const [version] = await sql<
      { config_checksum: string }[]
    >`select v.config_checksum
      from allrice_employee_assignments a join allrice_employee_versions v on v.employee_id=a.employee_id
      where a.id=${instance.assignmentId} and a.employee_id=${snapshot.employeeId}
        and v.id=${snapshot.employeeVersionId} and v.organization_id=${context.organizationId} and v.workspace_id=${context.workspaceId}`;
    if (!version) return unavailable();
    const publication = await readEmployeeVersionPublication(
      {
        organizationId: context.organizationId,
        workspaceId: context.workspaceId!,
        employeeId: snapshot.employeeId,
        versionId: snapshot.employeeVersionId,
      },
      sql,
    );
    if (
      snapshot.platform.revisionId
        ? publication?.revision_id !== snapshot.platform.revisionId ||
          publication.checksum !== snapshot.platform.digest
        : !!publication || version.config_checksum !== snapshot.platform.digest
    )
      return unavailable();
    const sources = new Map<string, EmployeeResolvedContent>();
    const identities = new Map<string, string>();
    const layerIds = new Set<string>();
    for (const layer of snapshot.layers) {
      if (layerIds.has(layer.setId)) return unavailable();
      layerIds.add(layer.setId);
      const [row] = await sql<
        (ContentSetRow & { manifest: unknown; digest: string })[]
      >`
        select s.*,r.manifest,r.digest from allrice_employee_content_sets s
        join allrice_employee_content_revisions r on r.set_id=s.id and r.id=${layer.revisionId}
        join allrice_employee_content_publications p on p.set_id=s.id and p.revision_id=r.id and p.invalidated_at is null
        where s.id=${layer.setId} and s.organization_id=${context.organizationId} and s.workspace_id=${context.workspaceId}
          and s.employee_id=${snapshot.employeeId}
          and (s.instance_id is null or s.instance_id=${snapshot.instanceId}) ${lock ? sql`for share of s,p` : sql``}`;
      if (
        !row ||
        row.digest !== layer.digest ||
        runtimePolicyDigest(contentOwnership(row)) !==
          runtimePolicyDigest(layer.ownership) ||
        !(await getContentAccess(context, contentOwnership(row), sql, lock))
          .canRead
      )
        return unavailable();
      const manifest = EmployeeContentManifestSchema.parse(row.manifest);
      const selected = [
        ...layer.common,
        ...(layer.scenes ?? [])
          .filter((s) => selectedSceneIds.includes(s.id))
          .flatMap((s) => s.references),
      ];
      if (
        runtimePolicyDigest(manifest) !== row.digest ||
        runtimePolicyDigest(manifest.common) !==
          runtimePolicyDigest(layer.common) ||
        (layer.scenes !== undefined &&
          runtimePolicyDigest(manifest.scenes) !==
            runtimePolicyDigest(layer.scenes)) ||
        manifest.declaredConflicts.some((c) =>
          c.contentIds.some((id) => selected.some((r) => r.contentId === id)),
        )
      )
        return unavailable();
      const selectedEntries = [
        ...layer.common.map((ref) => ({ ref, sceneId: null as string | null })),
        ...(layer.scenes ?? [])
          .filter((scene) => selectedSceneIds.includes(scene.id))
          .flatMap((scene) =>
            scene.references.map((ref) => ({ ref, sceneId: scene.id })),
          ),
      ];
      for (const { ref, sceneId } of selectedEntries) {
        const key = employeeContentReferenceKey(ref),
          identity = `${ref.sourceKind}:${ref.contentId}`;
        if (identities.has(identity) && identities.get(identity) !== key)
          return unavailable();
        identities.set(identity, key);
        if (
          !includePublications &&
          ref.sourceKind === 'knowledge' &&
          (await isPublicationPin(
            context,
            ref.contentId,
            ref.revisionId,
            ref.digest,
            sql,
          ))
        )
          continue;
        // Check each layer even for a repeated source; readability by a private
        // owner must not authorize a wider company reference.
        const source = await resolveEmployeeContentSource({
          context,
          employeeId: snapshot.employeeId,
          instanceId: snapshot.instanceId,
          sceneId,
          ownership: layer.ownership,
          ref,
          sql,
          lock,
          allowDraft: false,
          frozenPublication: true,
        });
        if (!source.dto.available || source.issue) return unavailable();
        sources.set(key, source.dto);
      }
    }
    if (
      sources.size > 128 ||
      [...sources.values()].reduce(
        (n, s) => n + Buffer.byteLength(s.body ?? ''),
        0,
      ) > 32_000
    )
      return unavailable();
    return { snapshot, scenes, sources: [...sources.values()] };
  } catch (error) {
    if (error instanceof ReferencePublicationRuntimeError)
      throw new PublicationContentUnavailableError();
    if (error instanceof EmployeeRuntimeContentError) throw error;
    if (error instanceof DataAccessError || error instanceof ZodError)
      return unavailable();
    // A transient database error stops dispatch, but is not evidence that
    // previously authorized context has been revoked.
    throw error;
  }
}

export async function assertEmployeeContentAdmission(
  sql: ContentSql,
  context: ContentIdentity,
  raw: EmployeeRuntimeContent,
) {
  // Queue already holds the final principal lock. This precedes assignment
  // and Session locks, matching content publication's established order.
  await sql`select pg_advisory_xact_lock(hashtextextended(${`employee-content:${context.organizationId}`},0))`;
  const current = await freezeEmployeeRuntimeContent(
    context,
    {
      instanceId: raw.instanceId,
      employeeId: raw.employeeId,
      employeeVersionId: raw.employeeVersionId,
      ...(raw.personalScenes ? { personalScenes: true as const } : {}),
    },
    sql,
  );
  if (current.checksum !== raw.checksum) return unavailable();
  await readEmployeeRuntimeContent(context, raw, sql);
}

type RunScope = {
  organizationId: string;
  workspaceId: string;
  ownerId: string;
  sessionId: string;
  runId: string;
};
type ContentContextRow = {
  generation_id: string;
  history_from_message_id: string | null;
  invalidated_at: Date | null;
};
type PersonalProvenance = {
  brand_workflow: unknown;
  experience_reads: unknown;
  personal_skills: unknown;
  has_personal_skills: boolean;
  personal_instance_id: string | null;
  native_personal_pins: { id: string; personal: unknown }[] | null;
};
function brandInvocation(raw: unknown) {
  if (raw === null || raw === undefined) return null;
  const parsed = BrandContentWorkflowInvocationSchema.safeParse(raw);
  if (!parsed.success) return unavailable();
  return parsed.data;
}
function brandContextKey(raw: unknown) {
  const invocation = brandInvocation(raw);
  return invocation
    ? runtimePolicyDigest({
        instanceId: invocation.instanceId,
        brandId: invocation.input.brandId,
        contextRevisionId: invocation.input.contextRevisionId,
        platform: invocation.input.platform,
        campaignKey: invocation.input.context.campaign?.key ?? null,
      })
    : null;
}

async function assertBrandProvenance(
  reader: ContentIdentity,
  row: PersonalProvenance,
  sql: ContentSql,
) {
  const invocation = brandInvocation(row.brand_workflow);
  if (!invocation) return;
  if (
    invocation.instanceId !== row.personal_instance_id ||
    reader.actor.type !== 'user' ||
    !reader.workspaceId
  )
    return unavailable();
  try {
    await getEmployeeInstance(reader, invocation.instanceId, sql);
    const sources = await brandSourceSessions(
      {
        organizationId: reader.organizationId,
        workspaceId: reader.workspaceId,
      },
      row.brand_workflow,
      sql,
    );
    if (sources.sessions.length) {
      const active = await sql<
        { id: string }[]
      >`select id from allrice_chat_sessions
        where id in ${sql(sources.sessions)} and organization_id=${reader.organizationId}
          and workspace_id=${reader.workspaceId} and owner_id=${reader.actor.id}
          and coalesce(employee_instance_id,employee_assignment_id)=${invocation.instanceId}
          and archived_at is null`;
      // Owners can still view archived provenance in the board, but a new
      // dispatch or native summary must not reuse its derived business text.
      if (active.length !== sources.sessions.length) return unavailable();
    }
    const memberships = await sql<
      {
        id: string;
        workspace_id: string | null;
        role: Membership['role'];
      }[]
    >`select id,workspace_id,role from allrice_memberships
      where organization_id=${reader.organizationId} and user_id=${reader.actor.id}
        and active and (workspace_id is null or workspace_id=${reader.workspaceId}) order by id`;
    // Legacy uploaded-file reads still take ResourcePrincipal. Rehydrate its
    // real memberships; do not manufacture a browser session/authentication.
    const who = {
      ...reader,
      requestId: invocation.startId,
      memberships: memberships.map((m) => ({
        id: m.id,
        userId: reader.actor.id,
        organizationId: reader.organizationId,
        workspaceId: m.workspace_id,
        role: m.role,
        active: true,
      })),
    };
    // The domain readers use only the query/json interface shared by Sql and
    // TransactionSql. Dispatch/compaction call this with the locked transaction;
    // an unlocked reference preview is rechecked by that gate before dispatch.
    const { assertBrandFeedbackInput } =
      await import('../brand-content/feedback.ts');
    await assertBrandFeedbackInput(
      sql as ContentTx,
      who as BrandContentIdentity,
      {
        organizationId: reader.organizationId,
        workspaceId: reader.workspaceId,
        ownerId: reader.actor.id,
        instanceId: invocation.instanceId,
      },
      invocation.input,
    );
  } catch (error) {
    if (
      error instanceof BrandContentError ||
      error instanceof ArtifactReviewError ||
      error instanceof DataAccessError ||
      error instanceof EmployeeInstanceError ||
      error instanceof ZodError
    )
      return unavailable();
    throw error;
  }
}

async function assertPersonalProvenance(
  reader: ContentIdentity,
  row: PersonalProvenance,
  sql: ContentSql,
) {
  await assertBrandProvenance(reader, row, sql);
  // Historical experience receipts cannot authorize content after retirement.
  if (!Array.isArray(row.experience_reads) || row.experience_reads.length)
    return unavailable();
  const raw = row.has_personal_skills ? row.personal_skills : undefined;
  const pins = row.native_personal_pins ?? [];
  if (row.has_personal_skills || pins.length) {
    assertPersonalSkillPins(raw, pins, row.personal_instance_id ?? undefined);
    await assertPersonalSkillsReadable(reader, raw, sql);
  }
}
type RunRow = PersonalProvenance & {
  content: unknown;
  module_snapshot: unknown;
  content_scene_state: unknown;
  content_generation_id: string | null;
  user_message_id: string;
  reference_selections: unknown;
  reference_reads: unknown;
  user_request: string;
  session_references:
    { sessionId: string; messages: { id: string }[] }[] | null;
};
function identity(scope: RunScope): ContentIdentity {
  return {
    actor: { type: 'user', id: scope.ownerId },
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
  };
}
const brandMediaModuleMatch = [{ release: { moduleId: brandMediaModule.id } }];

async function ownedRun(scope: RunScope, sql: ContentSql) {
  const [row] = await sql<
    RunRow[]
  >`select case when er.execution_snapshot ? 'moduleInvocation'
      or er.execution_snapshot->'modules' @> ${sql.json(brandMediaModuleMatch)}
      then er.execution_snapshot end module_snapshot,er.execution_snapshot->'workflowInvocation' brand_workflow,er.experience_reads,er.execution_snapshot ? 'personalSkills' as has_personal_skills,er.execution_snapshot->'instance'->>'id' as personal_instance_id,(select jsonb_agg(jsonb_build_object('id',n->'id','personal',n->'personal')) from jsonb_array_elements(er.native_skills) n where n ? 'personal') as native_personal_pins,er.execution_snapshot->'personalSkills' as personal_skills,er.execution_snapshot->'content' as content,
      er.content_generation_id,er.content_scene_state,er.reference_reads,er.prompt_snapshot->>'userRequest' as user_request,er.user_message_id,er.prompt_snapshot->'sessionReferences' as session_references,er.prompt_snapshot->'referenceSelections' as reference_selections
    from allrice_employee_runs er join allrice_chat_sessions s on s.id=er.session_id
    where er.run_id=${scope.runId} and er.session_id=${scope.sessionId}
      and er.organization_id=${scope.organizationId} and er.workspace_id=${scope.workspaceId} and er.owner_id=${scope.ownerId}
      and s.owner_id=er.owner_id and s.organization_id=er.organization_id and s.workspace_id=er.workspace_id and s.archived_at is null`;
  if (!row) return unavailable();
  return row;
}

/** Pick the native history using the source of the frozen privilege, even
 * after its live binding row has been removed. Retain ordinary user messages
 * but never bootstrap removed module instructions or their scoped answers. */
export async function readBrandMediaConversationHistory(scope: RunScope) {
  const sql = getDatabase();
  const run = await ownedRun(scope, sql);
  const frozen = run.module_snapshot
    ? EmployeeExecutionSnapshotSchema.parse(run.module_snapshot)
    : null;
  const module =
    frozen?.schemaVersion === 2
      ? frozen.modules?.find(
          (entry) => entry.release.moduleId === brandMediaModule.id,
        )
      : undefined;
  // Historical writes did not store a sourceModuleId. Match the exact old
  // server preamble only on unadmitted queued messages; never grant access
  // on the basis of message text.
  const prior = await sql<
    {
      assistant_message_id: string | null;
      user_message_id: string | null;
      reference_message_id: string | null;
      legacy_taint: boolean;
    }[]
  >`
    with recursive scoped_runs as (
      select er.run_id, er.user_message_id, er.assistant_message_id, er.created_at,
        er.execution_snapshot->'modules' as modules, er.execution_snapshot ? 'moduleInvocation' as module_invocation,
        er.prompt_snapshot->'sessionReferences' as session_references,
        er.prompt_snapshot->'conversation' as conversation
      from allrice_employee_runs er
      where er.session_id=${scope.sessionId} and er.organization_id=${scope.organizationId}
        and er.workspace_id=${scope.workspaceId} and er.owner_id=${scope.ownerId}
    ), current_run as (
      select created_at from scoped_runs where run_id=${scope.runId}
    ), reference_lineage(run_id, reference_id, message_id, session_id, explicit) as (
      (
        select r.run_id, item.id, item.id, ref."sessionId", true
        from scoped_runs r
        cross join lateral jsonb_to_recordset(r.session_references) ref("sessionId" uuid, messages jsonb)
        cross join lateral jsonb_to_recordset(ref.messages) item(id uuid)
        union
        select r.run_id, item.id, item.id, ${scope.sessionId}::uuid, false
        from scoped_runs r
        cross join lateral jsonb_to_recordset(r.conversation) item(id uuid)
        where r.run_id<>${scope.runId} and item.id is not null
      )
      union
      select lineage.run_id, lineage.reference_id, source.id, source.session_id, lineage.explicit
      from reference_lineage lineage
      join allrice_employee_runs origin on origin.session_id=lineage.session_id
        and origin.assistant_message_id=lineage.message_id
        and origin.organization_id=${scope.organizationId} and origin.workspace_id=${scope.workspaceId}
      cross join lateral (
        select item.id,ref."sessionId" as session_id
        from jsonb_to_recordset(origin.prompt_snapshot->'sessionReferences') ref("sessionId" uuid, messages jsonb)
        cross join lateral jsonb_to_recordset(ref.messages) item(id uuid)
        union
        select item.id,origin.session_id
        from jsonb_to_recordset(origin.prompt_snapshot->'conversation') item(id uuid)
        where item.id is not null
      ) source
    ), source_messages as (
      select m.id,m.organization_id,m.workspace_id,m.owner_id,m.session_id
      from allrice_messages m
      where m.session_id=${scope.sessionId} and m.organization_id=${scope.organizationId}
        and m.workspace_id=${scope.workspaceId} and m.owner_id=${scope.ownerId}
      union
      select m.id,m.organization_id,m.workspace_id,m.owner_id,m.session_id
      from reference_lineage lineage
      join allrice_messages m on m.id=lineage.message_id and m.session_id=lineage.session_id
        and m.organization_id=${scope.organizationId} and m.workspace_id=${scope.workspaceId}
    ), orphaned_module_inputs as (
      select m.id,m.session_id,message.created_at
      from source_messages m
      join allrice_chat_input_requests input on input.user_message_id=m.id and input.kind='queue_next'
      join allrice_messages message on message.id=m.id
      where (
        message.content->>'sourceModuleId'=${brandMediaModule.id}
        or starts_with(message.content->>'text', ${brandMediaPromptPreamble})
      ) and not exists (
        select 1 from allrice_employee_runs er
        where er.session_id=m.session_id and er.organization_id=m.organization_id
          and er.workspace_id=m.workspace_id and er.owner_id=m.owner_id and er.user_message_id=m.id
      )
    ), blocked_references as (
      select distinct lineage.run_id,lineage.reference_id,lineage.explicit
      from reference_lineage lineage
      join source_messages source on source.id=lineage.message_id and source.session_id=lineage.session_id
      where exists (
        select 1 from allrice_employee_runs er
        where er.session_id=source.session_id and er.organization_id=source.organization_id
          and er.workspace_id=source.workspace_id and er.owner_id=source.owner_id
          and er.execution_snapshot->'modules' @> ${sql.json(brandMediaModuleMatch)}
          and (
            (er.user_message_id=source.id and er.execution_snapshot ? 'moduleInvocation')
            or (er.assistant_message_id=source.id
              and not (${module ? sql`er.execution_snapshot->'modules' @> ${sql.json([module])}` : sql`false`}))
          )
      ) or exists (select 1 from orphaned_module_inputs orphan where orphan.id=source.id)
    )
    select er.assistant_message_id,
      case when er.module_invocation then er.user_message_id end user_message_id,
      null::uuid reference_message_id,
      er.created_at <= (select created_at from current_run) legacy_taint
    from scoped_runs er
    where er.run_id<>${scope.runId}
      and er.modules @> ${sql.json(brandMediaModuleMatch)}
      and not (${module ? sql`er.modules @> ${sql.json([module])}` : sql`false`})
    union
    select null, orphan.id, null, orphan.created_at <= (select created_at from current_run)
    from orphaned_module_inputs orphan
    where orphan.session_id=${scope.sessionId}
    union
    select case when receiving.run_id<>${scope.runId} then receiving.assistant_message_id end,
      null, case when receiving.run_id=${scope.runId} and blocked.explicit then blocked.reference_id end,
      receiving.created_at <= (select created_at from current_run)
    from blocked_references blocked
    join scoped_runs receiving on receiving.run_id=blocked.run_id`;
  return {
    nativeKey: module
      ? `brand-media-${runtimePolicyDigest(module).slice('sha256:'.length)}`
      : prior.some((row) => row.legacy_taint)
        ? 'brand-media-off'
        : undefined,
    legacyHistoryMatches: prior.every((row) => !row.legacy_taint),
    excludedMessageIds: prior
      .flatMap(({ assistant_message_id, user_message_id }) => [
        assistant_message_id,
        user_message_id,
      ])
      .filter((id): id is string => id !== null)
      .sort(),
    excludedReferenceMessageIds: prior.flatMap(({ reference_message_id }) =>
      reference_message_id ? [reference_message_id] : [],
    ),
  };
}

/** Discover only this invocation's immutable business references before taking
 * the shared Session locks. Source ACL reads must never lock an unseen Session
 * after the generation lock (including files produced in another Session). */
async function brandSourceSessions(
  scope: Pick<RunScope, 'organizationId' | 'workspaceId'>,
  raw: unknown,
  sql: ContentSql,
) {
  const invocation = brandInvocation(raw);
  if (!invocation) return { instanceId: null, sessions: [] as string[] };
  const sessions = new Set<string>(),
    contextIds = new Set([invocation.input.contextRevisionId]),
    feedbackIds = new Set((invocation.input.feedback ?? []).map((f) => f.id)),
    objectIds = new Set<string>();
  const receiptIds = new Set<string>();
  if (feedbackIds.size) {
    const rows = await sql<
      { content: unknown }[]
    >`select content from allrice_brand_content_feedback
      where id in ${sql([...feedbackIds])} and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
        and instance_id=${invocation.instanceId} and brand_id=${invocation.input.brandId}`;
    for (const row of rows) {
      const parsed = BrandFeedbackInputSchema.safeParse(row.content);
      if (!parsed.success) return unavailable();
      contextIds.add(parsed.data.contextRevisionId);
      for (const file of parsed.data.evidenceFiles)
        objectIds.add(file.objectId);
      if (parsed.data.receiptId) receiptIds.add(parsed.data.receiptId);
    }
  }
  if (receiptIds.size) {
    const rows = await sql<
      {
        session_id: string;
        context_id: string;
        evidence_files: unknown[];
        content: unknown;
        images: { file: unknown }[];
      }[]
    >`select a.session_id,a.context_id,r.evidence_files,b.content,b.images
      from allrice_brand_content_receipts r
      join allrice_brand_content_plans p on p.id=r.plan_id and p.brand_id=r.brand_id
      join allrice_brand_content_articles a on a.id=p.article_id and a.brand_id=r.brand_id
      join allrice_brand_content_bundles b on b.id=p.bundle_id and b.article_id=a.id
      where r.id in ${sql([...receiptIds])} and r.organization_id=${scope.organizationId} and r.workspace_id=${scope.workspaceId}
        and r.instance_id=${invocation.instanceId} and r.brand_id=${invocation.input.brandId}`;
    for (const row of rows) {
      sessions.add(row.session_id);
      contextIds.add(row.context_id);
      for (const raw of [
        ...row.evidence_files,
        row.content,
        ...row.images.map((image) => image.file),
      ])
        objectIds.add(BrandContentFileRefSchema.parse(raw).objectId);
    }
  }
  const contexts = await sql<
    { content: unknown }[]
  >`select content from allrice_brand_content_contexts
    where id in ${sql([...contextIds])} and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
      and instance_id=${invocation.instanceId} and brand_id=${invocation.input.brandId}`;
  for (const row of contexts)
    for (const file of BrandContextContentSchema.parse(row.content).sourceFiles)
      objectIds.add(file.objectId);
  if (objectIds.size) {
    const rows = await sql<
      { session_id: string }[]
    >`select distinct session_id from allrice_deliverable_versions
      where object_id in ${sql([...objectIds])} and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
        and session_id is not null`;
    for (const row of rows) sessions.add(row.session_id);
  }
  return { instanceId: invocation.instanceId, sessions: [...sessions].sort() };
}

/** Discover immutable dependencies before acquiring locks. Never acquire a new
 * owner's principal or an out-of-order context lock during recursive reading. */
async function contentGraph(scope: RunScope, sql: ContentSql) {
  const run = await ownedRun(scope, sql);
  const [root] = run.content_generation_id
    ? await sql`select generation_id from allrice_employee_content_contexts where generation_id=${run.content_generation_id}`
    : await sql`select generation_id from allrice_employee_content_contexts where session_id=${scope.sessionId} and invalidated_at is null and retired_at is null`;
  // null is this invocation's own full native generation. External entries
  // contain only the exact frozen predecessor Runs, never future generation
  // members. Discovery, locks and checksum share this same bounded scope.
  const pending = new Map<string, Set<string> | null>(
    root ? [[root.generation_id, null]] : [],
  );
  const discovered = new Map<string, string>();
  const owners = new Set([scope.ownerId]),
    instances = new Set<string>(),
    sessions = new Set([scope.sessionId]),
    messages = new Set<string>();
  const nodes = new Map<string, unknown>();
  const add = async (
    row: Pick<
      RunRow,
      | 'content'
      | 'personal_skills'
      | 'session_references'
      | 'brand_workflow'
      | 'personal_instance_id'
    > & { module_file_versions: string[] },
  ) => {
    if (row.personal_instance_id) instances.add(row.personal_instance_id);
    const brand = await brandSourceSessions(scope, row.brand_workflow, sql);
    if (brand.instanceId) instances.add(brand.instanceId);
    for (const id of brand.sessions) sessions.add(id);
    if (row.content) {
      const parsed = EmployeeRuntimeContentSchema.safeParse(row.content);
      if (!parsed.success) return unavailable();
      instances.add(parsed.data.instanceId);
    }
    if (row.module_file_versions.length) {
      const sources = await sql<{ session_id: string | null }[]>`
        select distinct session_id from allrice_deliverable_versions
        where id in ${sql(row.module_file_versions)} and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}`;
      for (const source of sources)
        if (source.session_id) sessions.add(source.session_id);
    }
    for (const ref of row.session_references ?? []) {
      sessions.add(ref.sessionId);
      const ids = ref.messages.map((m) => m.id);
      for (const id of ids) messages.add(id);
      if (!ids.length) continue;
      const [source] = await sql<{ owner_id: string }[]>`
        select owner_id from allrice_chat_sessions where id=${ref.sessionId}
          and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}`;
      if (!source) return unavailable();
      const dependencies = await referencePublicationDependencyRuns(
        { ...identity(scope), actor: { type: 'user', id: source.owner_id } },
        ref.sessionId,
        sql,
        ids,
        true,
      );
      if (!dependencies.length) continue;
      const refs = await sql<
        { run_id: string; content_generation_id: string | null }[]
      >`
        select run_id,content_generation_id from allrice_employee_runs
        where run_id in ${sql(dependencies)} and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}`;
      for (const dependency of refs) {
        if (!dependency.content_generation_id) continue;
        const id = dependency.content_generation_id;
        if (pending.has(id) && pending.get(id) === null) continue;
        const runs = pending.get(id) ?? new Set<string>();
        runs.add(dependency.run_id);
        pending.set(id, runs);
      }
    }
  };
  const frozen = run.module_snapshot
    ? EmployeeExecutionSnapshotSchema.parse(run.module_snapshot)
    : null;
  await add({
    ...run,
    module_file_versions:
      frozen?.schemaVersion === 2
        ? [
            ...new Set(
              (frozen.moduleInvocation
                ? brandMediaIntentReferences(frozen.moduleInvocation.intent)
                : []
              ).flatMap((pin) =>
                pin.origin === 'file' ? [pin.file.versionId] : [],
              ),
            ),
          ].sort()
        : [],
  });
  for (;;) {
    // A later branch may add another exact predecessor to an already seen
    // generation. Re-discover that union, retaining stable sorted lock sets.
    const next = [...pending].find(
      ([id, runs]) =>
        discovered.get(id) !== (runs ? [...runs].sort().join(',') : 'own'),
    );
    if (!next) break;
    const [id, dependencies] = next;
    if (!nodes.has(id) && nodes.size >= 128) return unavailable();
    discovered.set(
      id,
      dependencies ? [...dependencies].sort().join(',') : 'own',
    );
    const [context] =
      await sql`select generation_id,owner_id,session_id from allrice_employee_content_contexts
      where generation_id=${id} and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}`;
    if (!context) return unavailable();
    owners.add(context.owner_id);
    sessions.add(context.session_id);
    // DISTINCT covers stable lock dependencies; request-specific facts stay
    // on the complete current snapshot checked by the model-use authority gate.
    const rows = await sql<
      (Pick<
        RunRow,
        | 'content'
        | keyof PersonalProvenance
        | 'content_scene_state'
        | 'session_references'
        | 'reference_selections'
        | 'reference_reads'
      > & { module_file_versions: string[] })[]
    >`
      select distinct
        (select coalesce(jsonb_agg(distinct p#>>'{file,versionId}' order by p#>>'{file,versionId}'),'[]'::jsonb)
          from jsonb_array_elements(coalesce(execution_snapshot#>'{moduleInvocation,intent,references}','[]'::jsonb)) p
          where p->>'origin'='file') module_file_versions,
        execution_snapshot->'workflowInvocation' brand_workflow,experience_reads,execution_snapshot ? 'personalSkills' as has_personal_skills,execution_snapshot->'instance'->>'id' as personal_instance_id,(select jsonb_agg(jsonb_build_object('id',n->'id','personal',n->'personal')) from jsonb_array_elements(native_skills) n where n ? 'personal') as native_personal_pins,execution_snapshot->'personalSkills' as personal_skills,execution_snapshot->'content' as content,content_scene_state,reference_reads,prompt_snapshot->'sessionReferences' as session_references,prompt_snapshot->'referenceSelections' as reference_selections
      from allrice_employee_runs where content_generation_id=${id} and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
        and error_code is distinct from 'STEER_CONSUMED'
        ${dependencies ? sql`and run_id in ${sql([...dependencies])}` : sql``} limit 129`;
    if (rows.length > 128) return unavailable();
    nodes.set(id, {
      context,
      runs: dependencies ? [...dependencies].sort() : null,
      references: rows.map(runtimePolicyDigest).sort(),
    });
    for (const row of rows) await add(row);
  }
  const assignments = instances.size
    ? await sql<{ id: string; assignment_id: string; owner_id: string }[]>`
    select id,assignment_id,owner_id from allrice_employee_instances where id in ${sql([...instances])}
      and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId} order by id`
    : [];
  for (const instance of assignments) owners.add(instance.owner_id);
  // Legacy imports have no content generation but still carry live Session
  // and message visibility. Discover their owners before principal locking.
  const sessionOwners = await sql<{ id: string; owner_id: string }[]>`
    select id,owner_id from allrice_chat_sessions where id in ${sql([...sessions])}
      and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId} order by id`;
  for (const session of sessionOwners) owners.add(session.owner_id);
  return {
    owners: [...owners].sort(),
    instances: [...instances].sort(),
    assignments: [...new Set(assignments.map((i) => i.assignment_id))].sort(),
    sessions: [...sessions].sort(),
    messages: [...messages].sort(),
    generations: [...nodes.keys()].sort(),
    checksum: runtimePolicyDigest({
      run,
      root: root?.generation_id ?? null,
      nodes: [...nodes].sort(([a], [b]) => a.localeCompare(b)),
      assignments,
      sessionOwners,
      messages: [...messages].sort(),
    }),
  };
}

async function withContentLocks<T>(
  scope: RunScope,
  operation: (tx: ContentTx) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await getDatabase().begin(async (tx) => {
      const before = await contentGraph(scope, tx);
      for (const ownerId of before.owners)
        await readContentPrincipal(
          { ...identity(scope), actor: { type: 'user', id: ownerId } },
          tx,
          true,
        );
      await tx`select pg_advisory_xact_lock_shared(hashtextextended(${`employee-content:${scope.organizationId}`},0))`;
      if (before.assignments.length)
        await tx`select id from allrice_employee_assignments where id in ${tx(before.assignments)} order by id for share`;
      if (before.instances.length)
        await tx`select id from allrice_employee_instances where id in ${tx(before.instances)} order by id for share`;
      // Visibility writers lock the Session before its messages. Hold the
      // same order while later source reads may wait, including legacy imports.
      await tx`select id from allrice_chat_sessions where id in ${tx(before.sessions)} order by id for share`;
      if (before.messages.length)
        await tx`select id from allrice_messages where id in ${tx(before.messages)} order by id for share`;
      // A stable order also handles A→B and B→A imports without lock inversion.
      if (before.generations.length)
        await tx`select generation_id from allrice_employee_content_contexts where generation_id in ${tx(before.generations)} order by generation_id for update`;
      await tx`select pg_advisory_xact_lock(hashtextextended(${`employee-content-context:${scope.sessionId}`},0))`;
      if ((await contentGraph(scope, tx)).checksum !== before.checksum)
        return { retry: true as const };
      return { value: await operation(tx) };
    });
    if ('value' in result) return result.value as T;
  }
  return unavailable();
}
async function generationIsReadable(
  scope: RunScope,
  generationId: string,
  sql: ContentSql,
  reader: ContentIdentity = identity(scope),
  visited = new Set<string>(),
  locked = false,
  expectedBrandKey?: string | null,
  referencedMessageIds?: string[],
  publicationRuns?: ReadonlySet<string>,
) {
  const visitKey = referencedMessageIds
    ? `${generationId}:${[...referencedMessageIds].sort().join(',')}:${[...(publicationRuns ?? [])].sort().join(',')}`
    : generationId;
  if (visited.has(visitKey)) return true;
  if (visited.size >= 128) return false;
  visited.add(visitKey);
  const dependencies = referencedMessageIds
    ? await referencePublicationDependencyRuns(
        identity(scope),
        scope.sessionId,
        sql,
        referencedMessageIds,
        true,
      )
    : null;
  const [generation] =
    await sql`select generation_id from allrice_employee_content_contexts
    where generation_id=${generationId} and session_id=${scope.sessionId} and organization_id=${scope.organizationId}
      and workspace_id=${scope.workspaceId} and owner_id=${scope.ownerId}
      and invalidated_at is null`;
  if (!generation) return false;
  // Only the real invocation owns current inputs. Frozen external messages
  // have no current Run; their publication authority comes from actual reads.
  const current = scope.runId ? await ownedRun(scope, sql) : null;
  const brandKey =
    expectedBrandKey === undefined && current
      ? brandContextKey(current.brand_workflow)
      : expectedBrandKey;
  if (current) {
    try {
      // Already frozen publication text is history. Only new reads reauthorize it.
      await assertGenerationReferences(
        reader,
        current.reference_selections,
        false,
        sql,
        locked,
      );
      if (current.content)
        await readRuntimeContent(
          reader,
          current.content,
          sql,
          scope.ownerId,
          locked,
          parseSceneState(current.content_scene_state)
            .reads.filter((r) => !r.personal)
            .map((r) => r.sceneId),
          false,
        );
    } catch (error) {
      if (error instanceof PublicationContentUnavailableError) throw error;
      if (error instanceof ReferencePublicationRuntimeError)
        throw new PublicationContentUnavailableError();
      if (
        error instanceof EmployeeRuntimeContentError ||
        error instanceof ZodError ||
        error instanceof ReferenceRuntimeError
      )
        return false;
      throw error;
    }
  }
  const rows = await sql<
    (PersonalProvenance & {
      include_publications: boolean;
      content: unknown;
      content_scene_state: unknown;
      reference_selections: unknown;
      reference_reads: unknown;
      session_references:
        { sessionId: string; messages: { id: string }[] }[] | null;
    })[]
  >`
    select distinct ${publicationRuns ? (publicationRuns.size ? sql`run_id in ${sql([...publicationRuns])}` : sql`false`) : sql`false`} as include_publications,
      execution_snapshot->'workflowInvocation' brand_workflow,experience_reads,execution_snapshot ? 'personalSkills' as has_personal_skills,execution_snapshot->'instance'->>'id' as personal_instance_id,(select jsonb_agg(jsonb_build_object('id',n->'id','personal',n->'personal')) from jsonb_array_elements(native_skills) n where n ? 'personal') as native_personal_pins,execution_snapshot->'personalSkills' as personal_skills,execution_snapshot->'content' as content,content_scene_state,reference_reads,prompt_snapshot->'sessionReferences' as session_references,prompt_snapshot->'referenceSelections' as reference_selections
    from allrice_employee_runs where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
      and session_id=${scope.sessionId} and owner_id=${scope.ownerId} and content_generation_id=${generationId}
      and error_code is distinct from 'STEER_CONSUMED'
      ${dependencies ? (dependencies.length ? sql`and run_id in ${sql(dependencies)}` : sql`and false`) : sql``} limit 129`;
  // Bounded provenance; rotate before losing old dependencies. Never silently
  // truncate them while reusing a native summary derived from those sources.
  if (rows.length > 128) return false;
  const checkedPublicationReads =
    locked && reader.sessionId === undefined
      ? { ownerId: scope.ownerId, pins: new Set<string>() }
      : undefined;
  for (const row of rows) {
    try {
      // Ordinary referenced notes remain usable, but brand-derived answers
      // cannot be imported into another brand, campaign, platform or context.
      if (
        row.brand_workflow &&
        brandKey !== undefined &&
        brandContextKey(row.brand_workflow) !== brandKey
      )
        return false;
      await assertPersonalProvenance(reader, row, sql);
      await assertPersonalSceneReads(reader, row, sql, locked);
      // Pins only describe historical inputs. Publication use is the receipt
      // loop below; current inputs were checked independently above.
      await assertGenerationReferences(
        reader,
        row.reference_selections,
        false,
        sql,
        locked,
      );
      const reads = ReferenceReadsSchema.parse(row.reference_reads ?? []);
      for (const read of reads)
        await assertGenerationReferences(
          reader,
          [read.citation.reference],
          row.include_publications,
          sql,
          locked,
          checkedPublicationReads,
        );
      if (row.content) {
        const state = parseSceneState(row.content_scene_state);
        const scenes = employeeRuntimeScenes(
          EmployeeRuntimeContentSchema.parse(row.content),
        );
        if (
          state.reads.some(
            (r) =>
              !r.personal &&
              !scenes.some(
                (s) => s.id === r.sceneId && s.digest === r.sceneDigest,
              ),
          )
        )
          return false;
        await readRuntimeContent(
          reader,
          row.content,
          sql,
          scope.ownerId,
          locked,
          state.reads.filter((r) => !r.personal).map((r) => r.sceneId),
          false,
        );
      }
      for (const ref of row.session_references ?? [])
        await assertReferenceMessages(
          reader,
          ref.sessionId,
          ref.messages.map((m) => m.id),
          sql,
          visited,
          locked,
          brandKey,
          // Frozen imported text is already part of this context. A new import
          // supplies its own exact publicationRuns at the public entry point.
          publicationRuns ?? new Set<string>(),
        );
    } catch (error) {
      if (error instanceof PublicationContentUnavailableError) throw error;
      if (error instanceof ReferencePublicationRuntimeError)
        throw new PublicationContentUnavailableError();
      if (
        error instanceof PersonalSkillError ||
        error instanceof EmployeeRuntimeContentError ||
        error instanceof ZodError ||
        error instanceof ReferenceRuntimeError
      )
        return false;
      throw error;
    }
  }
  return true;
}

async function assertGenerationReferences(
  reader: ContentIdentity,
  raw: unknown,
  includePublications: boolean,
  sql: ContentSql,
  lock: boolean,
  checked?: { ownerId: string; pins: Set<string> },
) {
  for (const selection of ReferenceSelectionsSchema.parse(raw ?? [])) {
    if (
      !includePublications &&
      (await isPublicationPin(
        reader,
        selection.sourceId,
        selection.revisionId,
        selection.digest,
        sql,
      ))
    )
      continue;
    const key =
      lock && includePublications && reader.sessionId === undefined && checked
        ? runtimePolicyDigest({
            reader: {
              actor: reader.actor,
              organizationId: reader.organizationId,
              workspaceId: reader.workspaceId,
              sessionId: reader.sessionId ?? null,
            },
            ownerId: checked.ownerId,
            includePublications,
            selection,
          })
        : null;
    if (key && checked!.pins.has(key)) continue;
    await assertReferenceSelections(reader, [selection], sql, lock);
    if (key) {
      // The full assertion already holds these exact source/revision/object
      // locks. Only a timeless independent publication can reuse this proof;
      // row locks cannot stop a retention or authentication deadline passing.
      const [retained] = await sql`select o.id from allrice_knowledge_sources s
        join allrice_knowledge_revisions r on r.knowledge_source_id=s.id
        join allrice_storage_objects o on o.id=r.file_object_id
        where s.id=${selection.sourceId} and r.id=${selection.revisionId}
          and s.organization_id=${reader.organizationId} and s.publication_kind is not null
          and r.checksum=${selection.digest} and o.checksum=${selection.checksum}
          and o.retention_until is null`;
      if (retained) checked!.pins.add(key);
    }
  }
}

/** Session imports retain a reference to their source's provenance instead of
 * laundering an old answer into untracked plaintext in a new generation. */
export async function assertEmployeeContentReferenceMessages(
  reader: ContentIdentity,
  sessionId: string,
  messageIds: string[],
  sql: ContentSql = getDatabase(),
  visited = new Set<string>(),
  locked = false,
  expectedBrandKey?: string | null,
  mode: 'new_import' | 'frozen_context' = 'new_import',
) {
  return assertReferenceMessages(
    reader,
    sessionId,
    messageIds,
    sql,
    visited,
    locked,
    expectedBrandKey,
    mode === 'frozen_context' ? new Set<string>() : undefined,
  );
}

async function assertReferenceMessages(
  reader: ContentIdentity,
  sessionId: string,
  messageIds: string[],
  sql: ContentSql,
  visited: Set<string>,
  locked: boolean,
  expectedBrandKey?: string | null,
  publicationRuns?: ReadonlySet<string>,
) {
  if (!messageIds.length) return;
  const [session] = await sql<
    { owner_id: string }[]
  >`select owner_id from allrice_chat_sessions
    where id=${sessionId} and organization_id=${reader.organizationId} and workspace_id=${reader.workspaceId}
      and archived_at is null and (owner_id=${reader.actor.id} or visibility<>'private')`;
  if (!session) return unavailable();
  if (!publicationRuns) {
    const owner = {
      ...reader,
      actor: { type: 'user' as const, id: session.owner_id },
    };
    publicationRuns = new Set(
      await referencePublicationDependencyRuns(
        owner,
        sessionId,
        sql,
        messageIds,
      ),
    );
  }
  const messages = await sql<
    { id: string; content_generation_id: string | null }[]
  >`select m.id,er.content_generation_id
    from allrice_messages m left join allrice_employee_runs er on er.session_id=m.session_id
      and (er.user_message_id=m.id or er.assistant_message_id=m.id)
    where m.session_id=${sessionId} and m.id in ${sql(messageIds)}
      and m.organization_id=${reader.organizationId} and m.workspace_id=${reader.workspaceId}
      and (m.owner_id=${reader.actor.id} or m.visibility<>'private')`;
  if (new Set(messages.map((m) => m.id)).size !== new Set(messageIds).size)
    return unavailable();
  for (const generationId of new Set(
    messages.flatMap((m) =>
      m.content_generation_id ? [m.content_generation_id] : [],
    ),
  )) {
    const scope = {
      organizationId: reader.organizationId,
      workspaceId: reader.workspaceId!,
      ownerId: session.owner_id,
      sessionId,
      runId: '',
    };
    if (
      !(await generationIsReadable(
        scope,
        generationId,
        sql,
        reader,
        visited,
        locked,
        expectedBrandKey,
        messageIds,
        publicationRuns,
      ))
    )
      return unavailable();
  }
}

async function generationBrandScopeMatches(
  scope: RunScope,
  generationId: string,
  key: string | null,
  sql: ContentSql,
) {
  const rows = await sql<{ brand_workflow: unknown }[]>`
    select distinct execution_snapshot->'workflowInvocation' brand_workflow
    from allrice_employee_runs where content_generation_id=${generationId}
      and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
      and session_id=${scope.sessionId} and owner_id=${scope.ownerId}
      and error_code is distinct from 'STEER_CONSUMED' limit 129`;
  return (
    rows.length <= 128 &&
    rows.every((row) => brandContextKey(row.brand_workflow) === key)
  );
}

/** Frozen workflow inputs are checked even when recovering an already saved
 * load step. Historical snapshots without a brand invocation stay unchanged. */
export async function assertEmployeeBrandWorkflowContext(scope: RunScope) {
  await withContentLocks(scope, async (tx) => {
    await assertBrandProvenance(identity(scope), await ownedRun(scope, tx), tx);
  });
}

/** Bind once per Run. A content generation outlives native process/config
 * changes. Its exact Run references cover text derived through compaction. */
export async function prepareEmployeeContentContext(scope: RunScope) {
  const result = await withContentLocks(scope, async (tx) => {
    const run = await ownedRun(scope, tx);
    await assertPersonalProvenance(identity(scope), run, tx);
    if (!run.content) {
      if (
        Array.isArray(run.reference_selections) &&
        run.reference_selections.length
      )
        return unavailable();
      return null; // unchanged historical snapshots
    }
    try {
      await assertGenerationReferences(
        identity(scope),
        run.reference_selections,
        false,
        tx,
        true,
      );
    } catch (error) {
      if (error instanceof ReferenceRuntimeError || error instanceof ZodError)
        return unavailable();
      throw error;
    }
    const current = await readRuntimeContent(
      identity(scope),
      run.content,
      tx,
      undefined,
      true,
      [],
      false,
    );
    // Only actual personal package reads retain this conversation's Workflow
    // authority. A normal save leaves exact old revisions readable. Revocation
    // must not become a fresh generation that silently discards those reads.
    // Include invalidated contexts so a later unbound Run cannot rebuild one.
    const personalHistory = current.snapshot.personalScenes
      ? await tx<Pick<ContentContextRow, 'generation_id' | 'invalidated_at'>[]>`
          select c.generation_id,c.invalidated_at from allrice_employee_content_contexts c
          where c.session_id=${scope.sessionId} and c.organization_id=${scope.organizationId}
            and c.workspace_id=${scope.workspaceId} and c.owner_id=${scope.ownerId} and c.retired_at is null
            and exists(select 1 from allrice_employee_runs er
              where er.content_generation_id=c.generation_id and er.organization_id=c.organization_id
                and er.workspace_id=c.workspace_id and er.owner_id=c.owner_id and er.session_id=c.session_id
                and er.error_code is distinct from 'STEER_CONSUMED'
                and exists(select 1 from jsonb_array_elements(coalesce(er.content_scene_state->'reads','[]'::jsonb)) r where r ? 'personal'))`
      : [];
    if (personalHistory.some((history) => history.invalidated_at))
      return { rejected: true as const, personalWorkflow: true as const };
    // A short per-session provenance gate serializes two starts without taking
    // content-writer locks in the opposite order. It is never held over a model call.
    const [boundRun] = await tx<
      RunRow[]
    >`select content_generation_id from allrice_employee_runs where run_id=${scope.runId}`;
    run.content_generation_id = boundRun!.content_generation_id;
    let [context] = run.content_generation_id
      ? await tx<
          ContentContextRow[]
        >`select * from allrice_employee_content_contexts where generation_id=${run.content_generation_id} for update`
      : await tx<
          ContentContextRow[]
        >`select * from allrice_employee_content_contexts where session_id=${scope.sessionId} and invalidated_at is null and retired_at is null for update`;
    if (run.content_generation_id && (!context || context.invalidated_at))
      return { rejected: true as const };
    let discardHistory = false;
    if (
      context &&
      !(await generationBrandScopeMatches(
        scope,
        context.generation_id,
        brandContextKey(run.brand_workflow),
        tx,
      ))
    ) {
      if (run.content_generation_id) return { rejected: true as const };
      // A change of business scope retires otherwise valid history; it does
      // not revoke that history for readers still using its original scope.
      await tx`update allrice_employee_content_contexts set retired_at=clock_timestamp(),updated_at=clock_timestamp() where generation_id=${context.generation_id}`;
      context = undefined;
      discardHistory = true;
    }
    if (
      context &&
      !(await generationIsReadable(
        scope,
        context.generation_id,
        tx,
        identity(scope),
        new Set(),
        true,
      ))
    ) {
      await tx`update allrice_employee_content_contexts set invalidated_at=clock_timestamp(),updated_at=clock_timestamp() where generation_id=${context.generation_id}`;
      if (
        personalHistory.some(
          (history) => history.generation_id === context!.generation_id,
        )
      )
        return { rejected: true as const, personalWorkflow: true as const };
      if (run.content_generation_id) return { rejected: true as const };
      context = undefined;
      discardHistory = true;
    }
    if (!context) {
      const [previous] =
        await tx`select generation_id from allrice_employee_content_contexts where session_id=${scope.sessionId} limit 1`;
      discardHistory ||= !!previous;
      [context] = await tx<
        ContentContextRow[]
      >`insert into allrice_employee_content_contexts
        (generation_id,organization_id,workspace_id,owner_id,session_id,history_from_message_id)
        values(${randomUUID()},${scope.organizationId},${scope.workspaceId},${scope.ownerId},${scope.sessionId},${discardHistory ? run.user_message_id : null}) returning *`;
    }
    await tx`update allrice_employee_runs set content_generation_id=${context!.generation_id}
      where run_id=${scope.runId} and content_generation_id is null`;
    const allowedMessages = context!.history_from_message_id
      ? await tx<{ id: string }[]>`select m.id from allrice_messages m
          join allrice_messages boundary on boundary.id=${context!.history_from_message_id} and boundary.session_id=m.session_id
          where m.session_id=${scope.sessionId} and m.organization_id=${scope.organizationId} and m.workspace_id=${scope.workspaceId}
            and (
              (m.created_at>=boundary.created_at
                and (m.id=${run.user_message_id} or exists(select 1 from allrice_employee_runs er
                  where er.session_id=m.session_id and er.content_generation_id=${context!.generation_id}
                    and (er.user_message_id=m.id or er.assistant_message_id=m.id))))
              or (m.role='user' and m.owner_id=${scope.ownerId} and exists(
                select 1 from allrice_employee_runs er
                join allrice_employee_content_contexts previous on previous.generation_id=er.content_generation_id
                where er.user_message_id=m.id and er.session_id=m.session_id
                  and er.organization_id=${scope.organizationId} and er.workspace_id=${scope.workspaceId}
                  and er.owner_id=${scope.ownerId} and er.status in ('succeeded','failed')
                  and previous.organization_id=${scope.organizationId} and previous.workspace_id=${scope.workspaceId}
                  and previous.owner_id=${scope.ownerId} and previous.session_id=m.session_id
                  and not er.method_authoring and previous.retired_at is not null
                  and er.execution_snapshot->'workflowInvocation' is null
                  and previous.invalidated_at is null))
            )`
      : null;
    // Retiring scene/candidate context must not erase the owner's ordinary
    // words (for example a watchlist). Only original text from terminal,
    // non-authoring user turns survives; prior answers, tool results,
    // checkpoints, candidate prose and invalidated generations stay excluded.
    // The Worker intersects these IDs with its frozen text-only conversation.
    // A new task must not inherit previous scene tool results or native
    // summaries. Ordinary visible messages retain their provenance above.
    const [priorScene] =
      await tx`select run_id from allrice_employee_runs where content_generation_id=${context!.generation_id} and (execution_snapshot->'workflowInvocation' is not null or execution_snapshot->'personalSkills' is not null or (content_scene_state is not null and (execution_snapshot->'content'->>'personalScenes' is distinct from 'true' or content_scene_state->'adopted' is not null or exists(select 1 from jsonb_array_elements(content_scene_state->'reads') r where not (r ? 'personal')))) or reference_reads is not null or jsonb_array_length(experience_reads)>0 or jsonb_array_length(coalesce(prompt_snapshot->'referenceSelections','[]'::jsonb))>0) limit 1`;
    return {
      ...current,
      generationId: context!.generation_id,
      nativeContextKey:
        (Array.isArray(run.experience_reads) && run.experience_reads.length) ||
        run.brand_workflow ||
        run.personal_skills ||
        current.scenes.length ||
        current.sources.some((s) => s.referenceFile) ||
        priorScene
          ? `${context!.generation_id}-${scope.runId}`
          : context!.generation_id,
      historyFromMessageId: context!.history_from_message_id,
      allowedMessageIds: allowedMessages?.map((m) => m.id) ?? null,
    };
  });
  // Commit a failed generation before surfacing the error. Throwing within
  // the transaction would erase invalidation and permit an unsafe recovery.
  if (result && 'rejected' in result) {
    if ('personalWorkflow' in result)
      throw new EmployeeRuntimeContentError(
        personalWorkflowHistoryUnavailableMessage,
      );
    return unavailable();
  }
  return result;
}

type ContentWorker = { workerId: string; jobId: string; leaseToken: string };
function parseSceneState(raw: unknown) {
  const parsed = EmployeeSceneStateSchema.safeParse(raw ?? { reads: [] });
  if (
    !parsed.success ||
    new Set(parsed.data.reads.map((r) => r.personal?.contentRef ?? r.sceneId))
      .size !== parsed.data.reads.length
  )
    return unavailable();
  if (
    parsed.data.adopted &&
    !parsed.data.reads.some(
      (r) =>
        !r.personal &&
        r.receiptId === parsed.data.adopted!.receiptId &&
        r.sceneId === parsed.data.adopted!.sceneId &&
        r.sceneDigest === parsed.data.adopted!.sceneDigest,
    )
  )
    return unavailable();
  return parsed.data;
}

async function assertPersonalSceneReads(
  reader: ContentIdentity,
  row: Pick<RunRow, 'content_scene_state' | 'personal_instance_id'>,
  sql: ContentSql,
  lock: boolean,
) {
  const reads = parseSceneState(row.content_scene_state).reads;
  for (const receipt of reads) {
    const read = receipt.personal;
    if (!read) continue;
    if (read.instanceId !== row.personal_instance_id) return unavailable();
    try {
      const pkg = await readPersonalSceneSkillInTransaction(
        { ...reader, requestId: receipt.receiptId },
        read.instanceId,
        { contentRef: read.contentRef },
        sql,
        lock,
      );
      if (
        pkg.skill.sceneId !== receipt.sceneId ||
        pkg.skill.bundleChecksum !== receipt.sceneDigest ||
        pkg.skill.contentChecksum !== read.contentChecksum ||
        pkg.skill.bundleChecksum !== read.bundleChecksum ||
        read.resources.some(
          (resource) =>
            !pkg.bundle.resources.some(
              (item) =>
                item.path === resource.path &&
                item.checksum === resource.checksum,
            ),
        )
      )
        return unavailable();
    } catch (error) {
      if (
        error instanceof DataAccessError ||
        error instanceof EmployeeContentError ||
        error instanceof EmployeeInstanceError ||
        error instanceof ZodError
      )
        return unavailable();
      throw error;
    }
  }
}

/** Match the actual native Provider frozen for this Run, which may differ
 * from today's catalog. This is namespace validation, not a tool grant. */
async function assertPersonalRuntimeSceneNames(
  scope: RunScope,
  tx: ContentTx,
  names: string[],
) {
  if (!names.length) return;
  const [collision] = await tx`select 1 from allrice_employee_runs er
    cross join lateral jsonb_array_elements(er.native_skills) skill
    where er.run_id=${scope.runId} and er.session_id=${scope.sessionId}
      and er.organization_id=${scope.organizationId} and er.owner_id=${scope.ownerId}
      and skill->>'name' in ${tx(names)} limit 1`;
  if (collision) throw new EmployeeContentError('version_conflict');
}

/** Native directory metadata only. Current owner/instance and lease are checked
 * independently of the catalog cache; list is never recorded as a body read. */
export async function listPersonalRuntimeSceneSkills(
  scope: RunScope,
  generationId: string,
  worker: ContentWorker,
) {
  return withContentLocks(scope, async (tx) => {
    const run = await ownedRun(scope, tx);
    if (
      !run.personal_instance_id ||
      !EmployeeRuntimeContentSchema.parse(run.content).personalScenes ||
      run.content_generation_id !== generationId ||
      !(await validContentLease(scope, worker, tx)) ||
      !(await generationIsReadable(
        scope,
        generationId,
        tx,
        identity(scope),
        new Set(),
        true,
      ))
    )
      return unavailable();
    const catalog = await listPersonalSceneSkillsInTransaction(
      { ...identity(scope), requestId: scope.runId },
      run.personal_instance_id,
      tx,
      true,
    );
    await assertPersonalRuntimeSceneNames(
      scope,
      tx,
      catalog.skills.map((skill) => skill.nativeName),
    );
    if (!(await validContentLease(scope, worker, tx))) return unavailable();
    return catalog;
  });
}

/** Storage-facing model read. No Provider/Host changes here: the later native
 * wiring must use this leased entry point rather than the human preview API. */
export async function loadPersonalRuntimeSceneSkill(
  scope: RunScope,
  generationId: string,
  selection: { sceneId: string } | { contentRef: string; resourcePath: string },
  worker: ContentWorker,
) {
  if (!worker) return unavailable();
  const path =
    'resourcePath' in selection
      ? SkillResourcePathSchema.parse(selection.resourcePath)
      : null;
  const result = await withContentLocks(scope, async (tx) => {
    const run = await ownedRun(scope, tx);
    if (
      !run.personal_instance_id ||
      run.content_generation_id !== generationId ||
      !(await validContentLease(scope, worker, tx))
    )
      return unavailable();
    if (
      !(await generationIsReadable(
        scope,
        generationId,
        tx,
        identity(scope),
        new Set(),
        true,
      ))
    ) {
      await tx`update allrice_employee_content_contexts set invalidated_at=clock_timestamp() where generation_id=${generationId}`;
      return { rejected: true as const };
    }
    const pkg = await readPersonalSceneSkillInTransaction(
      { ...identity(scope), requestId: scope.runId },
      run.personal_instance_id,
      selection,
      tx,
      true,
    );
    if (!path)
      await assertPersonalRuntimeSceneNames(scope, tx, [pkg.skill.nativeName]);
    const resource = path
      ? pkg.bundle.resources.find((item) => item.path === path)
      : undefined;
    if (path && !resource) return unavailable();
    const state = parseSceneState(run.content_scene_state);
    const reads = state.reads;
    if (
      reads.some(
        ({ personal }) =>
          personal &&
          (personal.runId !== scope.runId ||
            personal.generationId !== generationId),
      )
    )
      return unavailable();
    let receipt = reads.find(
      (read) => read.personal?.contentRef === pkg.skill.contentRef,
    );
    if (!receipt) {
      if (reads.length >= employeeContentLimits.scenes) return unavailable();
      receipt = EmployeeSceneReadSchema.parse({
        receiptId: randomUUID(),
        sceneId: pkg.skill.sceneId,
        sceneDigest: pkg.skill.bundleChecksum,
        personal: {
          instanceId: run.personal_instance_id,
          contentRef: pkg.skill.contentRef,
          contentChecksum: pkg.skill.contentChecksum,
          bundleChecksum: pkg.skill.bundleChecksum,
          resources: [],
          runId: scope.runId,
          generationId,
          jobId: worker.jobId,
          workerId: worker.workerId,
          readAt: new Date().toISOString(),
        },
      });
      reads.push(receipt);
    }
    const personal = receipt.personal!;
    if (!path) personal.contentRead = true;
    if (
      resource &&
      !personal.resources.some((item) => item.path === resource.path)
    )
      personal.resources.push({
        path: resource.path,
        checksum: resource.checksum,
      });
    // Include every actually read package's body in the established body budget.
    let bodyBytes = 0;
    const sourceRefs = new Set<string>();
    for (const read of reads) {
      if (!read.personal) return unavailable();
      const exact =
        read.personal.contentRef === pkg.skill.contentRef
          ? pkg
          : await readPersonalSceneSkillInTransaction(
              { ...identity(scope), requestId: scope.runId },
              run.personal_instance_id,
              { contentRef: read.personal.contentRef },
              tx,
              true,
            );
      bodyBytes += Buffer.byteLength(exact.skill.content);
      for (const source of exact.resolved)
        sourceRefs.add(employeeContentReferenceKey(source.dto.reference));
    }
    if (
      bodyBytes > employeeContentLimits.personalSceneBodyBytes ||
      sourceRefs.size > employeeContentLimits.references ||
      !(await validContentLease(scope, worker, tx))
    )
      return unavailable();
    await tx`update allrice_employee_runs set content_scene_state=${tx.json(EmployeeSceneStateSchema.parse(state))} where run_id=${scope.runId}`;
    if (!(await validContentLease(scope, worker, tx))) return unavailable();
    return {
      receipt,
      ...(resource
        ? {
            resource: PersonalSceneSkillResourceSchema.parse({
              ...resource,
              contentRef: pkg.skill.contentRef,
              bundleChecksum: pkg.skill.bundleChecksum,
            }),
          }
        : { skill: pkg.skill }),
    };
  });
  if ('rejected' in result) return unavailable();
  return result;
}
async function validContentLease(
  scope: RunScope,
  worker: ContentWorker | undefined,
  tx: ContentSql,
) {
  if (!worker) return true;
  const [lease] =
    await tx`select j.id from allrice_jobs j join allrice_runs r on r.id=j.run_id
        join allrice_conversation_runtimes cr on cr.session_id=${scope.sessionId} and cr.active_run_id=r.id and cr.worker_id=j.worker_id and cr.state='running'
        where j.id=${worker.jobId} and j.run_id=${scope.runId} and j.worker_id=${worker.workerId} and j.lease_token=${worker.leaseToken}
          and j.status='running' and j.lease_expires_at>clock_timestamp() and j.cancel_requested_at is null
          and r.organization_id=${scope.organizationId} and r.workspace_id=${scope.workspaceId} and r.owner_id=${scope.ownerId}`;
  return !!lease;
}

/** Store proof before excerpts leave this transaction. Stable identities use the
 * retained file, locator and actual text digest, never a rebuildable chunk ID. */
async function recordReferenceReads(
  tx: ContentSql,
  scope: RunScope,
  run: RunRow,
  generationId: string,
  worker: ContentWorker,
  groups: {
    origin: ReferenceTextRead['origin'];
    results: KnowledgeRetrievalResult[];
  }[],
) {
  const reads = ReferenceReadsSchema.parse(run.reference_reads ?? []);
  if (
    reads.some(
      (r) => r.runId !== scope.runId || r.generationId !== generationId,
    )
  )
    return unavailable();
  const before = reads.length;
  const results: KnowledgeRetrievalResult[] = [];
  for (const group of groups)
    for (const result of group.results) {
      if (!result.citation.reference) return unavailable();
      const checksum =
        'sha256:' + createHash('sha256').update(result.content).digest('hex');
      let receipt = reads.find(
        (r): r is ReferenceTextRead =>
          r.citation.type === 'knowledge' &&
          r.citation.reference.digest === result.citation.reference!.digest &&
          r.citation.reference.revisionId ===
            result.citation.reference!.revisionId &&
          r.citation.reference.checksum ===
            result.citation.reference!.checksum &&
          runtimePolicyDigest(r.citation.locator) ===
            runtimePolicyDigest(result.citation.locator) &&
          r.contentChecksum === checksum,
      );
      if (!receipt) {
        if (reads.length >= 64) return unavailable();
        const id = randomUUID();
        receipt = ReferenceTextReadSchema.parse({
          receiptId: id,
          origin: group.origin,
          citation: {
            ...result.citation,
            id,
            referenceLabel: `R${reads.length + 1}`,
          },
          contentChecksum: checksum,
          runId: scope.runId,
          generationId,
          jobId: worker.jobId,
          workerId: worker.workerId,
          readAt: new Date().toISOString(),
        });
        reads.push(receipt);
      }
      if (!results.some((r) => r.citation.id === receipt!.receiptId))
        results.push({ content: result.content, citation: receipt.citation });
    }
  if (reads.length !== before)
    await tx`update allrice_employee_runs set reference_reads=${tx.json(reads)} where run_id=${scope.runId}`;
  return results;
}

/** Initial common and explicitly selected references share the existing content
 * authority, exact execution lease and native generation. No other scene is read. */
export async function loadEmployeeRuntimeReferences(
  scope: RunScope,
  generationId: string,
  worker: ContentWorker,
) {
  return (
    await loadEmployeeRuntimeReferenceContext(scope, generationId, worker)
  ).knowledge;
}

/** The pin stays unchanged; current server capabilities travel outside it. */
export async function loadEmployeeRuntimeReferenceContext(
  scope: RunScope,
  generationId: string,
  worker: ContentWorker,
) {
  const result = await withContentLocks(scope, async (tx) => {
    const run = await ownedRun(scope, tx);
    if (
      run.content_generation_id !== generationId ||
      !(await validContentLease(scope, worker, tx))
    )
      return unavailable();
    if (
      !(await generationIsReadable(
        scope,
        generationId,
        tx,
        identity(scope),
        new Set(),
        true,
      ))
    ) {
      await tx`update allrice_employee_content_contexts set invalidated_at=clock_timestamp() where generation_id=${generationId}`;
      return { rejected: true as const };
    }
    const current = await readEmployeeRuntimeContent(
      identity(scope),
      run.content,
      tx,
      undefined,
      true,
    );
    const selections = await assertReferenceSelections(
      identity(scope),
      run.reference_selections,
      tx,
      true,
    );
    const references = [];
    for (const selection of selections) {
      const current = await readReferenceSelection(
        identity(scope),
        selection.revisionId,
        tx,
        true,
      );
      references.push({
        reference: selection,
        readCapabilities: current.readCapabilities,
      });
    }
    const explicit = await retrieveReferenceKnowledgeInTransaction(
      {
        context: identity(scope),
        selections,
        query: run.user_request,
        mode: 'explicit',
      },
      tx,
    );
    const common = await retrieveReferenceKnowledgeInTransaction(
      {
        context: identity(scope),
        selections: current.sources.flatMap((s) =>
          s.referenceFile &&
          !selections.some((p) => p.revisionId === s.referenceFile!.revisionId)
            ? [s.referenceFile]
            : [],
        ),
        query: run.user_request,
        mode: 'automatic',
      },
      tx,
    );
    const knowledge = await recordReferenceReads(
      tx,
      scope,
      run,
      generationId,
      worker,
      [
        { origin: { kind: 'explicit' }, results: explicit },
        { origin: { kind: 'common' }, results: common },
      ],
    );
    if (!(await validContentLease(scope, worker, tx))) return unavailable();
    return { knowledge, references };
  });
  if ('rejected' in result) return unavailable();
  return result;
}

/** The private Worker closure supplies Run/generation/lease. Tool arguments
 * cannot substitute another caller, and frozen old Runs gain no new grants. */
export async function executeEmployeeReferenceTool(
  scope: RunScope,
  generationId: string,
  worker: ContentWorker,
  toolName: ReferenceToolName,
  input: unknown,
  signal?: AbortSignal,
  imageExecution?: ReferenceImageExecution,
) {
  const reader = identity(scope);
  async function authority(tx: ContentSql, locked: boolean) {
    const run = await ownedRun(scope, tx);
    const [grant] =
      await tx`select run_id from allrice_employee_runs where run_id=${scope.runId}
      and execution_snapshot->'capabilitySnapshot'->'grantedCapabilities' ? 'storage:read'
      and execution_snapshot->'capabilitySnapshot'->'bindings'->'toolNames' ? ${toolName}`;
    if (
      !grant ||
      run.content_generation_id !== generationId ||
      !(await validContentLease(scope, worker, tx)) ||
      !(await generationIsReadable(
        scope,
        generationId,
        tx,
        reader,
        new Set(),
        locked,
      ))
    )
      return unavailable();
    if (signal) {
      if (isBoundedReferenceToolName(toolName))
        checkReferenceImageSignal(signal);
      else signal.throwIfAborted();
    }
    return run;
  }
  if (isBoundedReferenceToolName(toolName)) {
    if (
      !imageExecution ||
      !Number.isSafeInteger(imageExecution.native.deadlineAt) ||
      imageExecution.native.deadlineAt >
        Date.now() + referenceImagePolicy.operationMilliseconds
    )
      return unavailable();
    const deadline = AbortSignal.timeout(
      Math.max(0, imageExecution.native.deadlineAt - Date.now()),
    );
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    await authority(getDatabase(), false);
    ReferenceContentCallSchema.parse(imageExecution.call);
    if (imageExecution.call.name !== toolName) return unavailable();
    const pin = ReferenceReadImageInputSchema.parse(
      Object.fromEntries(
        ['sourceId', 'revisionId', 'digest', 'checksum'].map((key) => [
          key,
          (input as Record<string, unknown>)[key],
        ]),
      ),
    );
    const readKind =
      toolName === 'workspace.reference.read_image' ? 'image' : 'archive';
    let prepared: PreparedReferenceContent;
    try {
      if (toolName === 'workspace.reference.read_image') {
        const image = await prepareReferenceImage(
          reader,
          input,
          imageExecution,
          signal,
        );
        prepared = {
          selection: image.selection,
          readKind: 'image',
          itemCount: 1,
          contentChecksum: image.image.attachmentId,
          locator: {
            kind: 'image',
            member: null,
            sourceChecksum: image.selection.checksum,
            image: image.image,
          },
          value: {
            kind: 'image',
            reference: image.selection,
            image: image.image,
            sourceChecksum: image.selection.checksum,
            warnings: [],
          },
        };
      } else
        prepared = await prepareReferenceArchive(
          reader,
          toolName,
          input,
          imageExecution,
          signal,
          async () => {
            await authority(getDatabase(), false);
            await requireReferenceImagePin(
              reader,
              pin,
              getDatabase(),
              false,
              'archive',
            );
          },
        );
    } catch (error) {
      // Failed reads may also reveal new format/size facts. Revoke/lease/cancel
      // gates take precedence over those details, just as on the success path.
      await withContentLocks(scope, async (tx) => {
        await authority(tx, true);
        await requireReferenceImagePin(reader, pin, tx, true, readKind);
        checkReferenceImageSignal(signal!);
        throw error;
      });
      throw error;
    }
    const activeSignal = signal;
    return withContentLocks(scope, async (tx) => {
      checkReferenceImageSignal(activeSignal);
      const run = await authority(tx, true);
      await requireReferenceImagePin(reader, pin, tx, true, readKind);
      const reads = ReferenceReadsSchema.parse(run.reference_reads ?? []);
      if (
        reads.some(
          (r) => r.runId !== scope.runId || r.generationId !== generationId,
        )
      )
        return unavailable();
      const locator = prepared.locator;
      let receipt = reads.find(
        (r) =>
          r.citation.type === 'reference' &&
          runtimePolicyDigest(r.citation.reference) ===
            runtimePolicyDigest(prepared.selection) &&
          runtimePolicyDigest(r.citation.locator) ===
            runtimePolicyDigest(locator) &&
          r.contentChecksum === prepared.contentChecksum,
      );
      if (!receipt && locator) {
        if (reads.length >= 64)
          referenceImageLimit(
            'receipt_budget',
            '本轮资料读取已达 64 条，请另起一轮读取。',
          );
        const id = randomUUID();
        receipt = (
          prepared.readKind === 'image'
            ? ReferenceImageReadSchema
            : ReferenceArchiveReadSchema
        ).parse({
          schemaVersion: 2,
          readKind: prepared.readKind,
          receiptId: id,
          origin: { kind: 'tool', toolName },
          call: imageExecution.call,
          citation: {
            type: 'reference',
            id,
            label: referenceCitationLabel(prepared.selection),
            reference: prepared.selection,
            referenceLabel: `R${reads.length + 1}`,
            locator,
          },
          contentChecksum: prepared.contentChecksum,
          runId: scope.runId,
          generationId,
          jobId: worker.jobId,
          workerId: worker.workerId,
          readAt: new Date().toISOString(),
        });
        reads.push(receipt);
        await tx`update allrice_employee_runs set reference_reads=${tx.json(reads)} where run_id=${scope.runId}`;
      }
      const value = {
        ...prepared.value,
        citation: receipt?.citation ?? null,
        receiptId: receipt?.receiptId ?? null,
      };
      const result =
        prepared.readKind === 'image'
          ? ReferenceReadImageResultSchema.parse(value)
          : prepared.readKind === 'archive_directory'
            ? ReferenceArchiveListResultSchema.parse(value)
            : ReferenceArchiveTextResultSchema.parse(value);
      const modelContent = boundedReferenceToolResult(result);
      if (!(await validContentLease(scope, worker, tx))) return unavailable();
      checkReferenceImageSignal(activeSignal);
      return {
        modelContent,
        ...(receipt ? { referenceReceiptId: receipt.receiptId } : {}),
        ...(result.kind === 'image' ? { referenceImage: result } : {}),
        itemCount: prepared.itemCount,
      };
    });
  }
  const args =
    toolName === 'workspace.reference.search'
      ? ReferenceSearchInputSchema.parse(input)
      : ReferenceReadInputSchema.parse(input);
  await authority(getDatabase(), false);
  // Full scans, extraction decoding, offsets and response formatting are outside
  // content/admission locks. Only exact authority and the receipt append commit.
  const search =
    'query' in args ? await prepareReferenceSearch(reader, args) : null;
  const read =
    'revisionId' in args ? await prepareReferenceText(reader, args) : null;
  const readPage =
    read && 'offset' in args
      ? referenceTextPage(read, args.offset, args.limit)
      : null;
  const excerpts = search
    ? search.excerpts
    : read && readPage?.content
      ? [
          {
            prepared: read,
            page: readPage,
            result: referenceTextCitation(read, readPage),
          },
        ]
      : [];
  const metadata = ({ selection, currentPurpose }: PreparedReferenceText) => ({
    sourceId: selection.sourceId,
    revisionId: selection.revisionId,
    revision: selection.revision,
    digest: selection.digest,
    checksum: selection.checksum,
    fileName: selection.fileName,
    purpose: currentPurpose,
  });
  const response = (results: KnowledgeRetrievalResult[]) => {
    const excerpt = (entry: (typeof excerpts)[number]) => {
      const result = results.find(
        (value) =>
          value.citation.reference?.revisionId ===
          entry.prepared.selection.revisionId,
      );
      if (!result) return unavailable();
      return {
        ...entry.page,
        citation: {
          id: result.citation.id,
          label: result.citation.label,
          referenceLabel: result.citation.referenceLabel,
        },
      };
    };
    return search
      ? {
          results: search.references.map((reference) => {
            const entry = excerpts.find(
              (item) =>
                item.prepared.selection.revisionId === reference.revisionId,
            );
            return {
              sourceId: reference.sourceId,
              revisionId: reference.revisionId,
              revision: reference.revision,
              digest: reference.manifestDigest,
              checksum: reference.checksum,
              fileName: reference.fileName,
              purpose: reference.purpose,
              processing: reference.processing,
              fullTextReady: reference.fullTextReady,
              canReference: reference.canReference,
              readCapabilities: reference.readCapabilities,
              ...(entry ? { excerpt: excerpt(entry) } : {}),
            };
          }),
          nextCursor: search.nextCursor,
          fullTextCoverage: search.fullTextCoverage,
        }
      : {
          ...metadata(read!),
          ...(excerpts.length ? excerpt(excerpts[0]!) : readPage),
        };
  };
  // The longest allowed R label is reserved so budget validation precedes locks.
  boundedReferenceToolResult(
    response(
      excerpts.map((entry) => ({
        ...entry.result,
        citation: { ...entry.result.citation, referenceLabel: 'R64' },
      })),
    ),
  );
  return withContentLocks(scope, async (tx) => {
    const run = await authority(tx, true);
    await assertPreparedReferencesReadable(
      reader,
      search?.dependencies ?? [],
      read ? [read] : excerpts.map((entry) => entry.prepared),
      tx,
    );
    signal?.throwIfAborted();
    const results = excerpts.length
      ? await recordReferenceReads(tx, scope, run, generationId, worker, [
          {
            origin: { kind: 'tool', toolName },
            results: excerpts.map((entry) => entry.result),
          },
        ])
      : [];
    if (!(await validContentLease(scope, worker, tx))) return unavailable();
    signal?.throwIfAborted();
    return {
      modelContent: boundedReferenceToolResult(response(results)),
      itemCount: search ? search.references.length : excerpts.length,
    };
  });
}

/** Worker completion reads committed receipts, including earlier attempts and
 * native scene loads. This is not a general-purpose reference lookup endpoint. */
export async function readEmployeeReferenceCitations(scope: RunScope) {
  const run = await ownedRun(scope, getDatabase());
  const reads = ReferenceReadsSchema.parse(run.reference_reads ?? []);
  if (
    reads.some(
      (r) =>
        r.runId !== scope.runId || r.generationId !== run.content_generation_id,
    )
  )
    return unavailable();
  return reads.map((r) => r.citation);
}

/** Every real model dispatch, including native compaction, uses this same gate.
 * Ordinary method publication does not invalidate a valid frozen revision. */
export async function assertEmployeeContentContext(
  scope: RunScope,
  generationId: string | null,
  worker?: { workerId: string; jobId: string; leaseToken: string },
  send?: () => Promise<void>,
) {
  const accepted = await withContentLocks(scope, async (tx) => {
    if (!(await validContentLease(scope, worker, tx))) return false;
    const run = await ownedRun(scope, tx);
    if (run.module_snapshot) {
      const { assertFrozenBrandMediaModule, BrandMediaError } =
        await import('../brand-media/server-wiring.ts');
      try {
        const snapshot = EmployeeExecutionSnapshotSchema.parse(
          run.module_snapshot,
        );
        if (
          send &&
          (snapshot.schemaVersion !== 2 ||
            !snapshot.modules?.some(
              (entry) => entry.release.moduleId === brandMediaModule.id,
            ))
        )
          return false;
        await assertFrozenBrandMediaModule(tx, snapshot, scope, false);
      } catch (error) {
        if (
          error instanceof BrandMediaError ||
          error instanceof EmployeeModuleError ||
          error instanceof BrandContentError ||
          error instanceof DataAccessError ||
          error instanceof ReferenceRuntimeError ||
          error instanceof EmployeeInstanceError ||
          error instanceof ZodError
        )
          return unavailable();
        throw error;
      }
    }
    // A module installed on a historical employee still uses this dispatch
    // boundary even if that employee has no content-generation snapshot.
    if (send && !run.module_snapshot) return false;
    if (generationId === null) {
      if (
        !run.module_snapshot ||
        run.content ||
        !(await validContentLease(scope, worker, tx))
      )
        return false;
      await send?.();
      return true;
    }
    const [context] = await tx<
      ContentContextRow[]
    >`select * from allrice_employee_content_contexts where session_id=${scope.sessionId} and generation_id=${generationId} for update`;
    if (
      !context ||
      context.generation_id !== generationId ||
      run.content_generation_id !== generationId ||
      context.invalidated_at
    )
      return false;
    const readable = await generationIsReadable(
      scope,
      generationId,
      tx,
      identity(scope),
      new Set(),
      true,
    );
    // Row/source locks may have waited; a lease read before that wait is stale.
    if (!(await validContentLease(scope, worker, tx))) return false;
    if (readable) {
      await send?.();
      return true;
    }
    await tx`update allrice_employee_content_contexts set invalidated_at=clock_timestamp(),updated_at=clock_timestamp() where generation_id=${generationId}`;
    return false;
  });
  if (!accepted) return unavailable();
}

/** Conservative read receipt is committed before a byte is returned to DSH.
 * Provider probes are reads, not adoption; retries recheck authority first. */
export async function loadEmployeeRuntimeScene(
  scope: RunScope,
  generationId: string,
  selection: { sceneId: string; sceneDigest: string },
  worker: ContentWorker,
) {
  const result = await withContentLocks(scope, async (tx) => {
    const run = await ownedRun(scope, tx);
    if (
      run.content_generation_id !== generationId ||
      !(await validContentLease(scope, worker, tx))
    )
      return unavailable();
    if (
      !(await generationIsReadable(
        scope,
        generationId,
        tx,
        identity(scope),
        new Set(),
        true,
      ))
    ) {
      await tx`update allrice_employee_content_contexts set invalidated_at=clock_timestamp() where generation_id=${generationId}`;
      return { rejected: true as const };
    }
    const snapshot = EmployeeRuntimeContentSchema.parse(run.content);
    const scene = employeeRuntimeScenes(snapshot).find(
      (s) => s.id === selection.sceneId && s.digest === selection.sceneDigest,
    );
    if (!scene) return unavailable();
    const state = parseSceneState(run.content_scene_state);
    if (state.adopted && state.adopted.sceneId !== scene.id)
      return unavailable();
    if (state.reads.some((read) => read.personal)) return unavailable();
    // Include every actual read for conflict and total-body limits. A failed
    // additional read never erases dependencies already exposed to the model.
    const selected = [
      ...new Set([...state.reads.map((r) => r.sceneId), scene.id]),
    ];
    const current = await readEmployeeRuntimeContent(
      identity(scope),
      snapshot,
      tx,
      undefined,
      true,
      selected,
    );
    if (!(await validContentLease(scope, worker, tx))) return unavailable();
    let receipt = state.reads.find((r) => r.sceneId === scene.id);
    if (!receipt) {
      receipt = EmployeeSceneReadSchema.parse({
        sceneId: scene.id,
        sceneDigest: scene.digest,
        receiptId: randomUUID(),
      });
      state.reads.push(receipt);
      await tx`update allrice_employee_runs set content_scene_state=${tx.json(state)} where run_id=${scope.runId}`;
    }
    const common = new Set(
      snapshot.layers.flatMap((l) => l.common).map(employeeContentReferenceKey),
    );
    const refs = new Set(
      snapshot.layers
        .flatMap((l) =>
          (l.scenes ?? [])
            .filter((s) => s.id === scene.id)
            .flatMap((s) => s.references),
        )
        .map(employeeContentReferenceKey),
    );
    const candidates = current.sources.filter((s) =>
      refs.has(employeeContentReferenceKey(s.reference)),
    );
    const results = await retrieveReferenceKnowledgeInTransaction(
      {
        context: identity(scope),
        selections: candidates.flatMap((s) =>
          s.referenceFile ? [s.referenceFile] : [],
        ),
        query: run.user_request,
        mode: 'automatic',
      },
      tx,
    );
    const knowledge = await recordReferenceReads(
      tx,
      scope,
      run,
      generationId,
      worker,
      [
        {
          origin: {
            kind: 'scene',
            sceneId: scene.id,
            sceneDigest: scene.digest,
          },
          results,
        },
      ],
    );
    // Index/source reads can wait as well; no data or receipt survives an expired lease.
    if (!(await validContentLease(scope, worker, tx))) return unavailable();
    return {
      scene,
      receipt,
      knowledge,
      sources: current.sources
        .filter(
          (s) =>
            refs.has(employeeContentReferenceKey(s.reference)) &&
            !common.has(employeeContentReferenceKey(s.reference)),
        )
        .sort((a, b) =>
          employeeContentReferenceKey(a.reference).localeCompare(
            employeeContentReferenceKey(b.reference),
          ),
        ),
    };
  });
  if ('rejected' in result) return unavailable();
  return result;
}

/** Called only after a matched successful native Skill tool result, before
 * another model dispatch. Different simultaneous adoptions poison that Run's
 * context; rollback must not accidentally permit its polluted native history. */
export async function adoptEmployeeRuntimeScene(
  scope: RunScope,
  generationId: string,
  evidence: {
    sceneId: string;
    sceneDigest: string;
    receiptId: string;
    nativeSessionId: string;
    callId: string;
  },
  worker: ContentWorker,
) {
  const adopted = EmployeeSceneStateSchema.shape.adopted
    .unwrap()
    .parse(evidence);
  const result = await withContentLocks(scope, async (tx) => {
    const run = await ownedRun(scope, tx);
    if (
      run.content_generation_id !== generationId ||
      !(await validContentLease(scope, worker, tx))
    )
      return unavailable();
    const state = parseSceneState(run.content_scene_state);
    if (
      !state.reads.some(
        (r) =>
          r.sceneId === adopted.sceneId &&
          !r.personal &&
          r.sceneDigest === adopted.sceneDigest &&
          r.receiptId === adopted.receiptId,
      )
    )
      return unavailable();
    const readable = await generationIsReadable(
      scope,
      generationId,
      tx,
      identity(scope),
      new Set(),
      true,
    );
    if (!(await validContentLease(scope, worker, tx))) return unavailable();
    if (
      !readable ||
      (state.adopted && state.adopted.sceneId !== adopted.sceneId)
    ) {
      await tx`update allrice_employee_content_contexts set invalidated_at=clock_timestamp() where generation_id=${generationId}`;
      return { rejected: true as const };
    }
    if (!state.adopted) {
      state.adopted = adopted;
      await tx`update allrice_employee_runs set content_scene_state=${tx.json(state)} where run_id=${scope.runId}`;
    }
    return { adopted: state.adopted };
  });
  if ('rejected' in result) return unavailable();
  return result.adopted;
}
