import { accountThreadAwaitingFirstPrompt } from '../d-entry-first-prompt.ts';
import {
  accountDelegationPrepared,
  accountDelegationPublished,
} from '../d-entry-delegation.ts';
import {
  accountBrandMediaRoot,
  brandMediaAiObject,
} from '../brand-media/account-root.ts';
import { notifyNativeRosterInsert } from '../employees/native-roster-notification.ts';
import {
  assertLegacyBrandMediaWriter,
  assertLegacyBrowserWriter,
  readDEntryOrganizationRelease,
} from '../d-entry-release-policy.ts';
import { readContentPrincipal } from '../content-maintenance.ts';
import {
  BrandMediaInvocationSchema,
  type BrandMediaInvocation,
} from '@allrice/contracts';
import {
  employeeDisplayAccentSql,
  personalInstanceNameSql,
} from '../employees/employee-instance-policy.ts';
import type { EmployeeAccentColor } from '@allrice/contracts';
import { freezeConversationCapabilities } from './conversation-capabilities.ts';
import {
  CreatePersonalEmployeeMemoryInputSchema,
  CorrectPersonalEmployeeMemoryInputSchema,
  PersonalEmployeeMemorySchema,
  EmployeeMemoryMutationInputSchema,
  EmployeeMemoryRowSchema,
  EmployeeMemoryCountsSchema,
  PersonalMemoryDetailsSchema,
  CreateRememberedMemoryCandidateInputSchema,
  CreateCheckpointPersonalMemoryCandidateInputSchema,
  type PersonalMemoryPair,
} from '@allrice/contracts';
import {
  employeeMemoryCounts,
  lockEmployeeMemoryOrder,
  mapEmployeeMemoryRecord,
  ordinaryMemoryPredicate,
} from '../employee-memory-management.ts';
import { isModelFailureCode, modelFailure } from '@allrice/contracts';
import { requireNativeQuestionAdmission } from '../native-questions.ts';
import { nativeContextExecutionRetired } from '../conversation/native-context-retirement.ts';
import {
  resourcePrincipal,
  type ResourcePrincipal,
} from '../resource-principal.ts';
import type { enqueueManualAutomationRunInTransaction } from '../execution/queue.ts';
import { readSessionMcpFailures } from './mcp-failures.ts';
import {
  archiveSessionActivity,
  retryArchiveTransaction,
} from './session-archive.ts';
export { SessionActiveError } from './session-archive.ts';
import {
  captureSessionReferences,
  assertReferenceVisibility,
} from './session-references.ts';
import { SessionReferenceSnapshotsSchema } from '@allrice/contracts';
export { SessionReferenceError } from './session-references.ts';
import { readSessionWorkMethods } from './work-methods.ts';
import {
  answerReceiptStatus,
  readSessionSteering,
} from './steering-history.ts';
import {
  readScheduleMessageSources,
  readCreatedAutomationIds,
} from './automation-sources.ts';
import { platformEmployeeModelPolicy } from '../providers/platform-model-settings.ts';
import { createHash, randomUUID } from 'node:crypto';
import {
  assertMemoryPairRevision,
  EmployeeMemoryConflict,
  EmployeeMemoryContractChanged,
  employeeMemoryScope,
  memoryContentDigest,
  memoryPairDigest,
  memoryOperation,
  lockMemorySource,
  type EmployeeMemoryIdentity,
  type EmployeeMemoryScope,
} from './employee-memory.ts';
import {
  memoryPairContent,
  initialMemoryTrust,
} from './employee-memory-primitives.ts';
import {
  insertEmployeeMemoryPair,
  insertMemoryRevision,
  type MemoryRow,
} from './employee-memory-mutation.ts';
import {
  nativeMemorySource,
  preparePendingNativeMemorySource,
  requireLegacyMemorySessionSource,
  requirePendingNativeMemorySource,
} from '../memory-native-source.ts';
import { qualifyMemoryOrigins } from '../memory-pins.ts';
import { residentNativeSourceQualifier } from '../memory-runtime-workflow.ts';
import { assertEmployeeChatHumanSource } from '../employees/employee-chat-authority.ts';
import { employeeAccessTransaction } from '../employees/employee-access-cancellation.ts';
import { captureReferenceSelections } from '../reference-runtime.ts';
import {
  captureCompanyRunAssets,
  captureCompanyRunAssetsForPrincipal,
} from '../company-run-assets.ts';
import { completedBudgetAnswers } from './budget-answer.ts';
import { messageRequestWithAttachments } from './message-attachments.ts';
import {
  ArtifactReviewError,
  assertWorkbenchSession,
} from '../artifact-review.ts';
import { prepareReviewContinuation } from '../conversation/review-continuation.ts';
import { prepareChangesetAction } from '../changeset-service.ts';
import {
  ChatMessageContentSchema,
  CreateChatSessionInputSchema,
  SessionModelSnapshotSchema,
  SendChatMessageInputSchema,
  RequestContextSchema,
  UpdateChatSessionInputSchema,
  UuidSchema,
  type ChatMessageSchema,
  type ChatSessionSchema,
  type EmployeeAssignmentSchema,
  type EmployeePersonaTask,
  type ImageMediaType,
  type RequestContext,
  type ExecutionContext,
  type Visibility,
} from '@allrice/contracts';
import { z } from 'zod';
import {
  newCurrentEmployeeChatOrigin,
  nativeSessionVersionCompatible,
} from '../conversation/current-execution-binding.ts';
import {
  assertChatExecutionGeneration,
  readChatExecutionGeneration,
} from '../conversation/execution-generation.ts';
import {
  ExecutionGenerationSchema,
  type ExecutionGeneration,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';

import { DataAccessError, getStoredFile } from '../data.ts';
import { dEntryDerivedExportObject } from '../d-entry-file-protection.ts';
import { readDerivedOrigins } from '../workbench-file-access.ts';
import { getDatabase } from '../core/client.ts';
import {
  audit,
  requireUser,
  hasWorkspaceAccess,
  canReadSession,
  requireSessionRead,
} from './session-policy.ts';
import {
  scienceReceiptSchemaReady,
  workbenchFileSchemaReady,
} from '../workbench-file-access.ts';
import {
  employeeManifestChecksum,
  riceEmployeeKey,
  riceManifest,
} from '../employees/employee-config.ts';
import {
  defaultContextCompactThreshold,
  sessionCompactionStatus,
} from '../conversation/usage.ts';
// Bump when the built-in Rice prompt contract changes so existing assignments
// receive the new version while historical Sessions remain pinned.
// Built-in Rice manifests are immutable once published. Bump this whenever
// the default employee capability contract changes so existing sessions stay
// frozen while newly provisioned sessions receive the updated tool set.
const riceVersion = 11;

type ChatSession = z.infer<typeof ChatSessionSchema>;
type ChatMessage = z.infer<typeof ChatMessageSchema>;
type EmployeeAssignment = z.infer<typeof EmployeeAssignmentSchema>;
type WorkspaceSql = ReturnType<typeof getDatabase> | TransactionSql;

interface AssignmentRow {
  assignment_id: string;
  employee_id: string;
  employee_version_id: string;
  user_id: string;
  organization_id: string;
  workspace_id: string;
  is_default: boolean;
  version: number;
  name: string;
  model: string;
  system_prompt: string;
  capabilities: unknown;
  published_at: Date;
  config_checksum: string;
}

interface SessionRow {
  id: string;
  organization_id: string;
  workspace_id: string;
  owner_id: string;
  employee_assignment_id: string;
  employee_instance_id?: string | null;
  employee_version_id: string;
  title: string;
  visibility: Visibility;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
  pinned_at?: Date | null;
  execution_generation: ExecutionGeneration;
}

interface MessageRow {
  model_error_message?: string | null;
  session_references?: unknown;
  id: string;
  session_id: string;
  owner_id: string;
  role: ChatMessage['role'];
  content: unknown;
  status: ChatMessage['status'];
  error_code?: string | null;
  client_message_id: string | null;
  reply_to_id: string | null;
  created_at: Date;
  completed_at: Date | null;
  run_id?: string | null;
  question_answer_payload?: string | null;
  question_state?: string | null;
  question_error_code?: string | null;
  question_native_proof?: unknown;
  queued_run_id?: string | null;
  queued_created_at?: Date | null;
  hide_from_transcript?: boolean;
}

interface AttachmentRow {
  message_id: string;
  object_id: string;
  owner_id: string;
  file_name: string;
  media_type: string;
  size_bytes: number | string;
  visibility: Visibility;
  state: 'pending' | 'ready' | 'deleted';
}

export async function resolveWorkspaceId(
  context: ResourcePrincipal,
  requestedWorkspaceId?: string,
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
) {
  const requested = requestedWorkspaceId
    ? UuidSchema.parse(requestedWorkspaceId)
    : context.workspaceId;
  const rows = requested
    ? await sql<{ id: string }[]>`
        select w.id from allrice_workspaces w
        join allrice_organizations o on o.id=w.organization_id and o.archived_at is null
        where w.organization_id = ${context.organizationId}
          and w.id = ${requested} and w.archived_at is null
          and exists(select 1 from allrice_memberships m join allrice_users u on u.id=m.user_id and u.status='active'
            where m.organization_id=w.organization_id and m.user_id=${requireUser(context)} and m.active
              and (m.workspace_id is null or m.workspace_id=w.id))
      `
    : await sql<{ id: string }[]>`
        select w.id
        from allrice_workspaces w
        where w.organization_id = ${context.organizationId}
          and w.archived_at is null
          and exists (
            select 1 from allrice_memberships m
            where m.user_id = ${requireUser(context)}
              and m.organization_id = w.organization_id
              and m.active
              and (m.workspace_id is null or m.workspace_id = w.id)
          )
        order by w.created_at, w.id
        limit 1
      `;
  const workspaceId = rows[0]?.id;
  if (!workspaceId || !hasWorkspaceAccess(context, workspaceId)) {
    throw new DataAccessError('authorization_denied');
  }
  return workspaceId;
}

function mapAssignment(row: AssignmentRow): EmployeeAssignment {
  return {
    id: row.assignment_id,
    employeeId: row.employee_id,
    employeeVersionId: row.employee_version_id,
    userId: row.user_id,
    organizationId: row.organization_id,
    workspaceId: row.workspace_id,
    isDefault: row.is_default,
    version: {
      id: row.employee_version_id,
      employeeId: row.employee_id,
      version: row.version,
      name: row.name,
      model: row.model,
      systemPrompt: row.system_prompt,
      capabilities: z.array(z.string()).parse(row.capabilities),
      publishedAt: row.published_at.toISOString(),
    },
  };
}

export async function ensureDefaultEmployee(
  context: RequestContext,
  requestedWorkspaceId?: string,
) {
  const workspaceId = await resolveWorkspaceId(context, requestedWorkspaceId);
  const userId = requireUser(context);
  const manifest = riceManifest();
  const checksum = employeeManifestChecksum(manifest);
  const sql = getDatabase();
  const assignment = await sql.begin(async (transaction) => {
    await transaction`select pg_advisory_xact_lock(hashtextextended(${`employee-deployments:${context.organizationId}:${workspaceId}`},0))`;
    const [managed] =
      await transaction`select id from allrice_platform_employee_tenant_assignments
      where organization_id=${context.organizationId} and workspace_id=${workspaceId}
      union all select id from allrice_organizations where id=${context.organizationId} and managed_employee_roster limit 1`;
    if (
      managed ||
      (
        await readDEntryOrganizationRelease(
          {
            organizationId: context.organizationId,
            personId: userId,
          },
          transaction,
          true,
        )
      ).released
    ) {
      // Managed and person-released workspaces may deliberately be empty.
      // Reading them must not recreate a default employee or revive an assignment.
      const [current] = await transaction<AssignmentRow[]>`
        select a.id assignment_id,a.employee_id,a.employee_version_id,a.user_id,a.organization_id,a.workspace_id,a.is_default,
          v.version,v.name,v.model,v.system_prompt,v.capabilities,v.published_at,v.config_checksum
        from allrice_employee_assignments a join allrice_employees e on e.id=a.employee_id and e.status='active'
        join allrice_employee_versions v on v.id=a.employee_version_id
        where a.organization_id=${context.organizationId} and a.workspace_id=${workspaceId} and a.user_id=${userId} and a.active
          and not exists(select 1 from allrice_platform_employee_tenant_assignments d
            where d.organization_id=a.organization_id and d.workspace_id=a.workspace_id and d.tenant_employee_id=a.employee_id and not d.active)
        order by a.is_default desc,a.assigned_at,a.id limit 1`;
      return current;
    }
    const employees = await transaction<{ id: string }[]>`
      insert into allrice_employees (
        organization_id, workspace_id, employee_key, name
      ) values (
        ${context.organizationId}, ${workspaceId},
        ${riceEmployeeKey}, ${manifest.name}
      )
      on conflict (organization_id, workspace_id, employee_key)
      do update set name = excluded.name, updated_at = now()
      returning id
    `;
    const employeeId = employees[0]?.id;
    if (!employeeId) throw new Error('default employee provisioning failed');
    await transaction`
      insert into allrice_employee_versions (
        organization_id, workspace_id, employee_id, version, name, model,
        system_prompt, capabilities, config_checksum, description, manifest,
        provider_snapshot, skill_version_ids
      ) values (
        ${context.organizationId}, ${workspaceId}, ${employeeId},
        ${riceVersion}, ${manifest.name},
        ${manifest.provider.model}, ${manifest.systemPrompt},
        ${transaction.json(manifest.capabilities)}, ${checksum},
        ${manifest.description}, ${transaction.json(manifest)},
        ${transaction.json(manifest.provider)},
        ${transaction.json(manifest.skillVersionIds)}
      )
      on conflict (employee_id, version) do nothing
    `;
    const versions = await transaction<
      { id: string; config_checksum: string; version: number }[]
    >`
      select id, config_checksum, version from allrice_employee_versions
      where employee_id = ${employeeId}
      order by version desc
      limit 1
    `;
    const version = versions[0];
    if (!version) throw new Error('published Rice version is missing');
    const [changed] = await transaction<{ user_id: string }[]>`
      insert into allrice_employee_assignments (
        organization_id, workspace_id, employee_id, employee_version_id,
        user_id, is_default, active
      ) values (
        ${context.organizationId}, ${workspaceId}, ${employeeId},
        ${version.id}, ${userId},
        not exists (
          select 1 from allrice_employee_assignments current_default
          where current_default.organization_id = ${context.organizationId}
            and current_default.workspace_id = ${workspaceId}
            and current_default.user_id = ${userId}
            and current_default.active and current_default.is_default
        ),
        true
      )
      on conflict (organization_id, workspace_id, user_id, employee_id)
      do update set active = true,
        is_default = (
          allrice_employee_assignments.active
          and allrice_employee_assignments.is_default
        ) or excluded.is_default,
        employee_version_id = case
          when exists (
            select 1 from allrice_employee_versions current_version
            where current_version.id = allrice_employee_assignments.employee_version_id
              and (
                current_version.model = 'allrice/basic-assistant-v1'
                or current_version.version < ${riceVersion}
              )
          ) then excluded.employee_version_id
          else allrice_employee_assignments.employee_version_id
        end,
        updated_at = now() where allrice_employee_assignments.selection_mode<>'exclude'
      returning user_id
    `;
    if (changed)
      await notifyNativeRosterInsert(
        transaction,
        'allrice_employee_assignments',
        {
          organizationId: context.organizationId,
          workspaceId,
          personId: changed.user_id,
        },
      );
    const rows = await transaction<AssignmentRow[]>`
      select
        a.id as assignment_id, a.employee_id, a.employee_version_id,
        a.user_id, a.organization_id, a.workspace_id, a.is_default,
        v.version, v.name, v.model, v.system_prompt, v.capabilities,
        v.published_at, v.config_checksum
      from allrice_employee_assignments a
      join allrice_employee_versions v on v.id = a.employee_version_id
      where a.organization_id = ${context.organizationId}
        and a.workspace_id = ${workspaceId}
        and a.user_id = ${userId}
        and a.active and a.is_default
    `;
    return rows[0];
  });
  return assignment ? mapAssignment(assignment) : null;
}

function mapSession(row: SessionRow): ChatSession {
  return {
    id: row.id,
    organizationId: row.organization_id,
    workspaceId: row.workspace_id,
    ownerId: row.owner_id,
    employeeAssignmentId: row.employee_assignment_id,
    employeeInstanceId: row.employee_instance_id ?? row.employee_assignment_id,
    employeeVersionId: row.employee_version_id,
    title: row.title,
    visibility: row.visibility,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    archivedAt: row.archived_at?.toISOString() ?? null,
    pinnedAt: row.pinned_at?.toISOString() ?? null,
  };
}

async function sessionRow(
  context: RequestContext,
  workspaceId: string,
  sessionId: string,
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
  deferDenialAudit?: (record: () => Promise<void>) => void,
) {
  if (!hasWorkspaceAccess(context, workspaceId)) {
    throw new DataAccessError('authorization_denied');
  }
  const rows = await sql<SessionRow[]>`
    select * from allrice_chat_sessions
    where organization_id = ${context.organizationId}
      and workspace_id = ${UuidSchema.parse(workspaceId)}
      and id = ${UuidSchema.parse(sessionId)}
  `;
  const row = rows[0];
  if (!row) throw new DataAccessError('not_found');
  await requireSessionRead(context, row, deferDenialAudit);
  return row;
}

export async function createChatSession(
  context: RequestContext,
  input: unknown,
  options: {
    sessionId?: string;
    freezeAccountCapabilities?: true;
    requireLegacyBrowserWriter?: true | 'brand-media';
    /** Host-selected birth owner. Never copied from browser JSON. */
    executionGeneration?: ExecutionGeneration;
  } = {},
) {
  const parsed = CreateChatSessionInputSchema.parse(input);
  const legacyWriter = options.requireLegacyBrowserWriter;
  if (legacyWriter) await legacySessionWriter(legacyWriter)(context);
  if (parsed.employeeInstanceId) {
    const { getEmployeeInstance } =
      await import('../employees/employee-instances.ts');
    const instance = await getEmployeeInstance(
      { ...context, workspaceId: parsed.workspaceId },
      parsed.employeeInstanceId,
    );
    if (
      parsed.employeeAssignmentId &&
      parsed.employeeAssignmentId !== instance.assignmentId
    )
      throw new DataAccessError('authorization_denied');
    parsed.employeeAssignmentId = instance.assignmentId;
  }
  const assignment = parsed.employeeAssignmentId
    ? null
    : await ensureDefaultEmployee(context, parsed.workspaceId);
  const assignmentId = parsed.employeeAssignmentId ?? assignment?.id;
  if (!assignmentId) throw new DataAccessError('not_found');
  return createAssignedChatSession(
    context,
    {
      ...parsed,
      employeeAssignmentId: assignmentId,
    },
    {
      ...options,
      legacyBrowser: legacyWriter
        ? { sessionId: context.sessionId, writer: legacyWriter }
        : undefined,
    },
  );
}

function legacySessionWriter(writer: true | 'brand-media') {
  return writer === 'brand-media'
    ? assertLegacyBrandMediaWriter
    : assertLegacyBrowserWriter;
}

/** Explicit-assignment core for server-authorized platform work. Membership,
 * current published version and private owner checks remain mandatory. */
export async function createAssignedChatSession(
  context: ResourcePrincipal,
  input: unknown,
  options: {
    sessionId?: string;
    freezeAccountCapabilities?: true;
    legacyBrowser?: { sessionId: string; writer: true | 'brand-media' };
    executionGeneration?: ExecutionGeneration;
    accountPurpose?: 'brand-media';
  } = {},
  transaction?: TransactionSql,
): Promise<z.infer<typeof ChatSessionSchema>> {
  const parsed = CreateChatSessionInputSchema.parse(input);
  const executionGeneration = ExecutionGenerationSchema.parse(
    options.executionGeneration ?? '3.x',
  );
  if (!transaction) {
    const { employeePersonaAdmission } =
      await import('../employees/employee-instances.ts');
    return employeePersonaAdmission(
      getDatabase(),
      parsed.employeeAssignmentId && context.actor.type === 'user'
        ? {
            assignmentId: parsed.employeeAssignmentId,
            organizationId: context.organizationId,
            workspaceId: parsed.workspaceId ?? context.workspaceId,
            ownerId: context.actor.id,
          }
        : undefined,
      (tx) => createAssignedChatSession(context, parsed, options, tx),
    );
  }
  if (!parsed.employeeAssignmentId)
    throw new DataAccessError('authorization_denied');
  const sql = transaction ?? getDatabase();
  const workspaceId = await resolveWorkspaceId(
    context,
    parsed.workspaceId,
    sql,
  );
  const { resolveEmployeeSessionInstance } =
    await import('../employees/employee-instances.ts');
  const instance = await resolveEmployeeSessionInstance(
    // This core also serves authorized scheduled/folder work. Its principal
    // describes the resource owner; a device/correlation ID is not a login.
    {
      actor: context.actor,
      organizationId: context.organizationId,
      workspaceId,
      sessionId: options.legacyBrowser?.sessionId,
    },
    parsed.employeeAssignmentId,
    parsed.employeeInstanceId,
    transaction,
  );
  if (options.legacyBrowser)
    await legacySessionWriter(options.legacyBrowser.writer)(
      context,
      transaction,
    );
  let assignment: EmployeeAssignment | null = null;
  if (parsed.employeeAssignmentId) {
    const assignments = await sql<AssignmentRow[]>`
      select
        a.id as assignment_id, a.employee_id, a.employee_version_id,
        a.user_id, a.organization_id, a.workspace_id, a.is_default,
        v.version, v.name, v.model, v.system_prompt, v.capabilities,
        v.published_at, v.config_checksum
      from allrice_employee_assignments a
      join allrice_employee_versions v on v.id = a.employee_version_id
      where a.id = ${parsed.employeeAssignmentId}
        and a.organization_id = ${context.organizationId}
        and a.workspace_id = ${workspaceId}
        and a.user_id = ${requireUser(context)} and a.active
        and not exists(select 1 from allrice_platform_employee_tenant_assignments d where d.organization_id=a.organization_id
          and d.workspace_id=a.workspace_id and d.tenant_employee_id=a.employee_id and not d.active)
    `;
    if (!assignments[0]) throw new DataAccessError('authorization_denied');
    assignment = mapAssignment(assignments[0]);
  }
  if (!assignment) throw new DataAccessError('not_found');
  // New Sessions always use the assignment's current published version.
  // Browser state can be stale after an administrator updates an employee;
  // accepting its version would silently pin a new Session to old abilities.
  const employeeVersionId = assignment.employeeVersionId;
  const versions = await sql<
    { id: string; manifest: unknown; config_checksum: string }[]
  >`
    select id,manifest,config_checksum from allrice_employee_versions
    where id = ${employeeVersionId}
      and organization_id = ${context.organizationId}
      and workspace_id = ${workspaceId}
      and employee_id = ${assignment.employeeId}
      and provider_snapshot ->> 'provider' in ('codex', 'dsh')
  `;
  if (!versions[0]) throw new DataAccessError('authorization_denied');
  const fixedSessionId = options.sessionId
    ? UuidSchema.parse(options.sessionId)
    : randomUUID();
  const [existing] =
    await sql`select id from allrice_chat_sessions where id=${fixedSessionId}`;
  const origin =
    !existing && executionGeneration === '3.x'
      ? newCurrentEmployeeChatOrigin(
          {
            organizationId: context.organizationId,
            workspaceId,
            ownerId: requireUser(context),
            sessionId: fixedSessionId,
            source: {
              employeeVersionId,
              configChecksum: versions[0].config_checksum,
              manifest: versions[0].manifest,
            },
          },
          transaction,
        )
      : null;
  // Both entrypoints also serve scheduled/platform work; only the ordinary
  // authenticated session route opts in. Idempotent retries do not reread config.
  const accountCapabilities =
    !existing && options.freezeAccountCapabilities
      ? await freezeConversationCapabilities(sql, {
          organizationId: context.organizationId,
          workspaceId,
          ownerId: requireUser(context),
          sessionId: fixedSessionId,
        })
      : null;
  const rows = await sql<SessionRow[]>`
    insert into allrice_chat_sessions (
      id, organization_id, workspace_id, owner_id, employee_assignment_id,
      employee_instance_id, employee_version_id, title, visibility, native_root_origin,
      account_capability_snapshot, execution_generation
    ) values (
      ${fixedSessionId}, ${context.organizationId}, ${workspaceId}, ${requireUser(context)},
      ${assignment.id}, ${instance.id}, ${employeeVersionId}, ${parsed.title}, 'private', ${origin ? sql.json(origin) : null},
      ${accountCapabilities ? sql.json(accountCapabilities) : null}, ${executionGeneration}
    )
    -- The table also has a composite unique identity used by foreign keys.
    -- Concurrent same-ID creation must handle either constraint; the exact
    -- owner/workspace/instance readback below still rejects unrelated rows.
    on conflict do nothing
    returning *
  `;
  const row =
    rows[0] ??
    (
      await sql<
        SessionRow[]
      >`select * from allrice_chat_sessions where id=${fixedSessionId}`
    )[0];
  if (
    !row ||
    row.organization_id !== context.organizationId ||
    row.workspace_id !== workspaceId ||
    row.owner_id !== requireUser(context) ||
    row.employee_assignment_id !== assignment.id ||
    (row.employee_instance_id ?? row.employee_assignment_id) !== instance.id ||
    row.archived_at ||
    row.visibility !== 'private' ||
    row.execution_generation !== executionGeneration
  )
    throw new DataAccessError('authorization_denied');
  if (executionGeneration === '4.0' && options.sessionId) {
    if (rows.length && options.accountPurpose === 'brand-media') {
      await audit(
        {
          context,
          workspaceId,
          action: 'session.brand_media.prepare',
          resourceType: 'chat_session',
          resourceId: row.id,
          decision: 'recorded',
          reason: 'pending_native_queue_receipt',
        },
        sql,
      );
    } else if (!rows.length) {
      const [target] = await sql<{ brand_media: boolean }[]>`
        select ${accountBrandMediaRoot(sql)} as brand_media
        from allrice_chat_sessions s where id=${row.id}`;
      if (target?.brand_media !== (options.accountPurpose === 'brand-media'))
        throw new DataAccessError('authorization_denied');
    }
  }
  await audit(
    {
      context,
      workspaceId: workspaceId,
      action: 'session.create',
      resourceType: 'chat_session',
      resourceId: row.id,
      reason: 'owner_with_workspace_membership',
    },
    sql,
  );
  return mapSession(row);
}

function decodeCursor(cursor: string | undefined) {
  if (!cursor) return null;
  try {
    const parsed = z
      .object({
        updatedAt: z.string().datetime(),
        id: UuidSchema,
        pinned: z.boolean().default(false),
      })
      .parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    // PostgreSQL timestamps retain microseconds; JavaScript Date would truncate
    // the cursor and skip sessions updated within the same millisecond.
    return parsed;
  } catch {
    throw new DataAccessError('not_found');
  }
}

type ChatSessionPageOptions = {
  cursor?: string;
  limit?: number;
  includeArchived?: boolean;
  archivedOnly?: boolean;
  includeArchivedEmployeeHistory?: boolean;
  employeeAssignmentId?: string;
  employeeInstanceId?: string;
  includeEmployeeGroups?: boolean;
  query?: string;
};

export async function listChatSessions(
  context: RequestContext,
  workspaceId: string,
  options: ChatSessionPageOptions = {},
) {
  const database = getDatabase();
  const page = await readChatSessionPage(
    context,
    workspaceId,
    options,
    database,
  );
  if (
    options.includeArchivedEmployeeHistory &&
    !(await readContentPrincipal({ ...context, workspaceId }, database))
  )
    throw new DataAccessError('authorization_denied');
  return page;
}

/** Private employee profile directory. Filter eligible owned 4.0 work before
 * the existing SQL cursor, so an intervening 3.x or shared row costs no slot. */
export function readDEntrySidebarSessionPage(
  context: RequestContext,
  workspaceId: string,
  currentEmployeeIds: readonly string[] | undefined,
  cursor: string | undefined,
  sql: TransactionSql,
  options: Pick<
    ChatSessionPageOptions,
    | 'includeArchived'
    | 'archivedOnly'
    | 'includeArchivedEmployeeHistory'
    | 'includeEmployeeGroups'
    | 'employeeInstanceId'
  > & {
    threadId?: string;
    accountVmId?: string | null;
    includeTeamSessions?: boolean;
    includeArchivedTeamSessions?: boolean;
  } = {},
) {
  const {
    threadId,
    accountVmId,
    includeTeamSessions,
    includeArchivedTeamSessions,
    ...page
  } = options;
  return readChatSessionPage(
    context,
    workspaceId,
    { ...page, cursor, limit: 50 },
    sql,
    {
      employeeIds: currentEmployeeIds,
      threadId,
      accountVmId,
      includeTeamSessions,
      includeArchivedTeamSessions,
    },
  );
}

async function readChatSessionPage(
  context: RequestContext,
  workspaceIdInput: string,
  options: ChatSessionPageOptions,
  sql: ReturnType<typeof getDatabase> | TransactionSql,
  dEntry?: {
    employeeIds: readonly string[] | undefined;
    threadId?: string;
    accountVmId?: string | null;
    includeTeamSessions?: boolean;
    includeArchivedTeamSessions?: boolean;
  },
) {
  const workspaceId = await resolveWorkspaceId(context, workspaceIdInput, sql);
  const cursor = decodeCursor(options.cursor);
  const employeeAssignmentId = options.employeeAssignmentId
    ? UuidSchema.parse(options.employeeAssignmentId)
    : null;
  const employeeInstanceId = options.employeeInstanceId
    ? UuidSchema.parse(options.employeeInstanceId)
    : null;
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 100);
  const archivedSessionFilter = options.archivedOnly
    ? sql`and (s.archived_at is not null ${
        options.includeArchivedEmployeeHistory
          ? sql`or (s.owner_id=${requireUser(context)} and exists (
              select 1 from allrice_employee_instances archived_employee
              where archived_employee.id=coalesce(s.employee_instance_id,s.employee_assignment_id)
                and archived_employee.organization_id=s.organization_id
                and archived_employee.workspace_id=s.workspace_id
                and archived_employee.owner_id=s.owner_id
                and archived_employee.archived_at is not null
            ))`
          : sql``
      })`
    : options.includeArchived
      ? sql``
      : sql`and s.archived_at is null`;
  const publishedSession = sql`and (s.execution_generation <> '4.0' or (not ${accountThreadAwaitingFirstPrompt(sql)} and (${
    dEntry?.includeTeamSessions
      ? accountDelegationPublished(sql)
      : sql`not ${accountDelegationPrepared(sql)}
        ${
          dEntry?.includeArchivedTeamSessions
            ? sql`or (s.archived_at is not null and ${accountDelegationPublished(sql)})`
            : sql``
        }`
  })))`;
  const dEntryFilter = dEntry
    ? sql`and s.owner_id=${requireUser(context)}
      and s.execution_generation='4.0'
      ${
        dEntry.accountVmId !== undefined
          ? sql`and s.visibility='private' and (
              exists (
                select 1 from allrice_d_entry_employee_sessions origin
                where origin.vm_id=${dEntry.accountVmId} and origin.thread_id=s.id
                  and origin.organization_id=s.organization_id and origin.workspace_id=s.workspace_id
                  and origin.person_id=s.owner_id and origin.employee_instance_id=s.employee_instance_id
                  and origin.parent_native_session_id is null
              )
              or (
                exists (
                  select 1 from person_virtual_machines vm
                  where vm.person_id=s.owner_id and vm.organization_id=s.organization_id
                    and vm.vm_id=${dEntry.accountVmId} and vm.disk_retained and vm.phase<>'deleted'
                )
                and exists (
                  select 1 from allrice_d_entry_employee_sessions prev
                  where prev.thread_id=s.id and prev.vm_id<>${dEntry.accountVmId}
                    and prev.organization_id=s.organization_id and prev.workspace_id=s.workspace_id
                    and prev.person_id=s.owner_id and prev.employee_instance_id=s.employee_instance_id
                    and prev.parent_native_session_id is null
                )
                and not exists (
                  select 1 from (
                    select prev.vm_id from allrice_d_entry_employee_root_claims prev
                    where prev.thread_id=s.id and prev.vm_id<>${dEntry.accountVmId}
                    union
                    select prev.vm_id from allrice_d_entry_employee_sessions prev
                    where prev.thread_id=s.id and prev.vm_id<>${dEntry.accountVmId}
                  ) prior
                  where not exists (
                    select 1 from allrice_audit_events e
                    where e.resource_type='person_vm'
                      and e.action='person_vm.platform.purge-disk.succeeded'
                      and e.organization_id=s.organization_id
                      and e.resource_id=prior.vm_id
                      and e.metadata @> jsonb_build_object('personId', s.owner_id::text)
                    union all
                    select 1 from person_vm_audit a
                    where a.vm_id=prior.vm_id
                      and a.person_id=s.owner_id
                      and a.organization_id=s.organization_id
                      and a.action='delete-disk'
                      and a.result='succeeded'
                  )
                )
              )
            )`
          : sql`and s.d_entry_native_root->>'nativeSessionId' is not null`
      }
      ${dEntry.threadId ? sql`and s.id=${dEntry.threadId}` : sql``}
      ${
        dEntry.employeeIds
          ? sql`and coalesce(s.employee_instance_id,s.employee_assignment_id)
            = any(${sql.array([...dEntry.employeeIds])}::uuid[])`
          : sql`and s.visibility='private'
            and exists (
              select 1 from allrice_employee_instances owned
              where owned.id=coalesce(s.employee_instance_id,s.employee_assignment_id)
                and owned.organization_id=s.organization_id
                and owned.workspace_id=s.workspace_id
                and owned.owner_id=s.owner_id
            )`
      }`
    : sql``;
  const archiveAccent = options.includeArchivedEmployeeHistory
    ? sql`case when s.owner_id=${requireUser(context)} then (
        select ${employeeDisplayAccentSql(sql)}
        from allrice_employee_versions v
        left join allrice_employee_instances i on i.id=coalesce(s.employee_instance_id,s.employee_assignment_id)
          and i.organization_id=s.organization_id and i.workspace_id=s.workspace_id and i.owner_id=s.owner_id
        where v.id=s.employee_version_id and v.organization_id=s.organization_id and v.workspace_id=s.workspace_id
      ) end`
    : sql`null::text`;
  // Bind cursor timestamps as text so postgres.js does not serialize them
  // through Date before PostgreSQL compares the full microsecond value.
  const rows = await sql<
    (SessionRow & {
      employee_name: string;
      employee_accent: EmployeeAccentColor | null;
      cursor_updated_at: string;
    })[]
  >`
    select *, to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_updated_at,
      coalesce(case when owner_id=${requireUser(context)} then
        (select i.profile->>'name' from allrice_employee_instances i where i.id=coalesce(s.employee_instance_id,s.employee_assignment_id) and ${personalInstanceNameSql(sql)}) end,
        (select v.name from allrice_employee_versions v where v.id=s.employee_version_id)) as employee_name,
      ${archiveAccent} as employee_accent
    from allrice_chat_sessions s
    where organization_id = ${context.organizationId}
      and workspace_id = ${workspaceId}
      ${publishedSession}
      and not ${accountBrandMediaRoot(sql)}
      and (${employeeAssignmentId}::uuid is null or employee_assignment_id = ${employeeAssignmentId}::uuid)
      and (${employeeInstanceId}::uuid is null or coalesce(employee_instance_id,employee_assignment_id)=${employeeInstanceId}::uuid)
      ${archivedSessionFilter}
      and (${options.query ?? ''} = '' or position(lower(${options.query ?? ''}) in lower(title)) > 0)
      and (owner_id = ${requireUser(context)} or visibility <> 'private')
      ${dEntryFilter}
      and (
        ${cursor?.updatedAt ?? null}::text::timestamptz is null
        or (pinned_at is not null and archived_at is null, updated_at, id)
          < (${cursor?.pinned ?? false}, ${cursor?.updatedAt ?? null}::text::timestamptz, ${cursor?.id ?? null}::uuid)
      )
    order by (pinned_at is not null and archived_at is null) desc, updated_at desc, id desc
    limit ${limit + 1}
  `;
  const visible = rows.filter((row) => canReadSession(context, row));
  const page = visible.slice(0, limit);
  const last = page.at(-1);
  // One activity projection for every authorized page, including employee
  // pagination. Workspace consumes this same list result below.
  const activityRows = page.length
    ? await sql<
        {
          session_id: string;
          active_run_ids: string[];
          pending_approval: boolean;
          pending_question: boolean;
        }[]
      >`
    select s.id session_id,
      array(select er.run_id from allrice_employee_runs er join allrice_runs r on r.id=er.run_id
        and r.organization_id=er.organization_id and r.workspace_id=er.workspace_id and r.owner_id=er.owner_id
        where er.session_id=s.id and er.organization_id=s.organization_id and er.workspace_id=s.workspace_id
          and r.state in ('queued','running') order by er.run_id) active_run_ids,
      exists(select 1 from allrice_employee_runs er
        join allrice_approval_requests a on a.run_id=er.run_id
          and a.organization_id=er.organization_id and a.workspace_id=er.workspace_id
        join allrice_runtime_operations op on op.id=a.resource_id
          and op.organization_id=a.organization_id and op.workspace_id=a.workspace_id
        where er.session_id=s.id and er.owner_id=${requireUser(context)}
          and a.runtime_request->>'respondentId'=${requireUser(context)}
          and a.status='pending' and a.runtime_response is null and a.runtime_revoked_at is null
          and a.runtime_expires_at>now() and op.snapshot->>'status'='waiting_user') pending_approval,
      exists(select 1 from allrice_employee_runs er join allrice_runs r on r.id=er.run_id
        join allrice_task_questions q on q.run_id=er.run_id and q.pending
        where er.session_id=s.id and er.owner_id=${requireUser(context)} and r.state in ('queued','running')) pending_question
    from allrice_chat_sessions s where s.organization_id=${context.organizationId} and s.workspace_id=${workspaceId}
      and s.id in ${sql(page.map((row) => row.id))}`
    : [];
  const activity = new Map(activityRows.map((row) => [row.session_id, row]));
  // Count readable records independently of the page so that historical
  // employees remain discoverable even when their work is older than page one.
  const employeeGroups = options.includeEmployeeGroups
    ? await sql<
        {
          employeeAssignmentId: string;
          employeeInstanceId: string;
          employeeName: string;
          accent: EmployeeAccentColor | null;
          count: number;
        }[]
      >`
        select s.employee_assignment_id as "employeeAssignmentId",
          coalesce(s.employee_instance_id,s.employee_assignment_id) as "employeeInstanceId",
          (array_agg(coalesce(case when s.owner_id=${requireUser(context)} and ${personalInstanceNameSql(sql)} then i.profile->>'name' end,v.name) order by s.updated_at desc, s.id desc))[1] as "employeeName",
          ${
            options.includeArchivedEmployeeHistory
              ? sql`(array_agg(case when s.owner_id=${requireUser(context)} then ${employeeDisplayAccentSql(sql)} end
                order by s.updated_at desc, s.id desc))[1]`
              : sql`null::text`
          } as accent,
          count(*)::integer as count
        from allrice_chat_sessions s
        join allrice_employee_versions v on v.id = s.employee_version_id
        left join allrice_employee_instances i on i.id=coalesce(s.employee_instance_id,s.employee_assignment_id)
          and i.organization_id=s.organization_id and i.workspace_id=s.workspace_id and i.owner_id=s.owner_id
        where s.organization_id = ${context.organizationId}
          and s.workspace_id = ${workspaceId}
          and not ${accountBrandMediaRoot(sql)}
          ${archivedSessionFilter}
          and (${options.query ?? ''} = '' or position(lower(${options.query ?? ''}) in lower(s.title)) > 0)
          and (s.owner_id = ${requireUser(context)} or s.visibility <> 'private')
          ${publishedSession}
          ${dEntryFilter}
        group by s.employee_assignment_id,coalesce(s.employee_instance_id,s.employee_assignment_id)
      `
    : undefined;
  return {
    ...(employeeGroups && {
      employeeGroups: employeeGroups.map(({ accent, ...group }) => ({
        ...group,
        ...(accent && { accentColor: accent }),
      })),
    }),
    sessions: page.map((row) => ({
      ...mapSession(row),
      employeeName: row.employee_name,
      ...(row.employee_accent && { employeeAccentColor: row.employee_accent }),
      activeRunIds: activity.get(row.id)?.active_run_ids ?? [],
      running: !!activity.get(row.id)?.active_run_ids.length,
      pendingInteraction: activity.get(row.id)?.pending_approval
        ? ('approval' as const)
        : activity.get(row.id)?.pending_question
          ? ('question' as const)
          : undefined,
    })),
    nextCursor:
      rows.length > limit && last
        ? Buffer.from(
            JSON.stringify({
              updatedAt: last.cursor_updated_at,
              id: last.id,
              pinned: !!last.pinned_at && !last.archived_at,
            }),
          ).toString('base64url')
        : null,
  };
}

export async function updateChatSession(
  context: RequestContext,
  workspaceId: string,
  sessionId: string,
  input: unknown,
) {
  const update = UpdateChatSessionInputSchema.parse(input);
  const current = await sessionRow(context, workspaceId, sessionId);
  if (current.owner_id !== requireUser(context)) {
    throw new DataAccessError('authorization_denied');
  }
  const sql = getDatabase();
  const row = await retryArchiveTransaction(() =>
    sql.begin(async (transaction) => {
      const [locked] = await transaction<
        { archived_at: Date | null }[]
      >`select archived_at from allrice_chat_sessions where id=${current.id} for update`;
      await assertChatExecutionGeneration(
        transaction,
        {
          organizationId: context.organizationId,
          workspaceId,
          ownerId: requireUser(context),
          sessionId: current.id,
        },
        '3.x',
      );
      if (
        await nativeContextExecutionRetired(transaction, 'chat', current.id)
      ) {
        if (
          update.archived !== true ||
          update.title !== undefined ||
          update.visibility !== undefined ||
          update.pinned !== undefined
        )
          throw new DataAccessError('authorization_denied');
        return current;
      }
      if (update.archived === true && !locked?.archived_at) {
        await archiveSessionActivity(
          transaction,
          { ...context, workspaceId },
          current.id,
          update.stopActivity === true,
        );
      }
      if (
        update.pinned === true &&
        locked?.archived_at &&
        update.archived !== false
      )
        throw new DataAccessError('authorization_denied');
      if (update.visibility)
        await assertReferenceVisibility(
          transaction,
          current.id,
          update.visibility,
        );
      const rows = await transaction<SessionRow[]>`
      update allrice_chat_sessions
      set title = coalesce(${update.title ?? null}, title),
          visibility = coalesce(${update.visibility ?? null}, visibility),
          archived_at = case
            when ${update.archived ?? null}::boolean is true then coalesce(archived_at, now())
            when ${update.archived ?? null}::boolean is false then null
            else archived_at
          end,
          pinned_at = case
            when ${update.pinned ?? null}::boolean is true then coalesce(pinned_at, now())
            when ${update.pinned ?? null}::boolean is false then null
            else pinned_at
          end,
          updated_at = case
            when ${update.title !== undefined || update.visibility !== undefined || update.archived !== undefined}
              then now()
            else updated_at
          end
      where id = ${current.id} and execution_generation = '3.x'
      returning *
    `;
      if (!rows[0]) throw new DataAccessError('not_found');
      if (update.visibility) {
        await transaction`
        update allrice_messages set visibility = ${update.visibility}
        where organization_id = ${context.organizationId}
          and workspace_id = ${workspaceId}
          and session_id = ${current.id}
          and exists(select 1 from allrice_chat_sessions s where s.id=${current.id}
            and s.execution_generation='3.x')
      `;
      }
      return rows[0];
    }),
  );
  if (!row) throw new DataAccessError('not_found');
  await audit({
    context,
    workspaceId,
    action: update.archived === true ? 'session.archive' : 'session.update',
    resourceType: 'chat_session',
    resourceId: row.id,
    reason: 'resource_owner',
  });
  return mapSession(row);
}

async function messageAttachments(messageIds: string[]) {
  if (messageIds.length === 0) return new Map<string, AttachmentRow[]>();
  const sql = getDatabase();
  const rows = await sql<AttachmentRow[]>`
    select
      a.message_id, a.object_id, o.owner_id, a.file_name,
      o.media_type, o.size_bytes, o.visibility, o.state
    from allrice_message_attachments a
    join allrice_storage_objects o on o.id = a.object_id
    where a.message_id in ${sql(messageIds)}
  `;
  const grouped = new Map<string, AttachmentRow[]>();
  for (const row of rows) {
    const values = grouped.get(row.message_id) ?? [];
    values.push(row);
    grouped.set(row.message_id, values);
  }
  return grouped;
}

function mapMessage(
  context: RequestContext,
  row: MessageRow,
  attachments: AttachmentRow[],
): ChatMessage {
  const userId = requireUser(context);
  const storedContent = ChatMessageContentSchema.parse(row.content);
  let content = storedContent;
  if (
    row.role === 'assistant' &&
    row.status === 'failed' &&
    isModelFailureCode(row.error_code) &&
    !content.modelFailureCategory
  )
    content = {
      ...content,
      modelFailureCategory: modelFailure(
        row.model_error_message,
        undefined,
        row.error_code?.slice(4),
      ).category,
    };
  const prefix = 'allrice:user-question:v1:';
  if (
    !storedContent.interaction &&
    row.question_answer_payload?.startsWith(prefix)
  ) {
    try {
      const candidate = ChatMessageContentSchema.safeParse({
        ...storedContent,
        interaction: {
          type: 'user_question_answer',
          answer: JSON.parse(row.question_answer_payload.slice(prefix.length)),
        },
      });
      if (candidate.success) content = candidate.data;
    } catch {
      // Historical command evidence can be malformed without breaking history.
    }
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    ownerId: row.owner_id,
    role: row.role,
    content,
    status: row.status,
    errorCode: row.error_code ?? null,
    clientMessageId: row.client_message_id,
    replyToId: row.reply_to_id,
    runId: row.run_id ?? null,
    attachments: attachments.map((attachment) => {
      const restricted =
        attachment.state !== 'ready' ||
        (attachment.visibility === 'private' && attachment.owner_id !== userId);
      return {
        id: attachment.object_id,
        fileName: restricted ? 'Restricted attachment' : attachment.file_name,
        mediaType: restricted
          ? 'application/octet-stream'
          : attachment.media_type,
        sizeBytes: restricted ? 0 : Number(attachment.size_bytes),
        restricted,
      };
    }),
    createdAt: row.created_at.toISOString(),
    completedAt: row.completed_at?.toISOString() ?? null,
  };
}

export async function getChatSessionHistory(
  context: RequestContext,
  workspaceId: string,
  sessionId: string,
) {
  const row = await sessionRow(context, workspaceId, sessionId);
  const sql = getDatabase();
  const steering = await readSessionSteering(
    context.organizationId,
    workspaceId,
    row.id,
    sql,
  );
  const steeringByMessage = new Map(
    steering.map((item) => [item.messageId, item.steering]),
  );
  const steeringReceipts = new Set(
    steering.flatMap((item) => (item.receiptId ? [item.receiptId] : [])),
  );
  const applicationFailures = await readSessionMcpFailures(
    context.organizationId,
    workspaceId,
    row.id,
    row.owner_id,
    sql,
  );
  const workMethods = await readSessionWorkMethods(
    context.organizationId,
    workspaceId,
    row.id,
    sql,
  );
  const messages = await sql<MessageRow[]>`
    select m.*, er.run_id, er.error_message as model_error_message,
      queued.created_at as queued_created_at,
      case when queued.mode='follow_up' and queued.state in ('queued','released')
        and queued_job.status='queued' and queued_input.kind in ('message','queue_next')
        then queued.run_id end as queued_run_id,
      (queued_run.error_code in ('QUEUED_MESSAGE_EDITED','QUEUED_MESSAGE_REMOVED')
        or (m.role='assistant' and queued.mode='steer_only' and m.status='pending')) as hide_from_transcript,
      question_command.message as question_answer_payload,
      question_command.state as question_state,
      question_command.error_code as question_error_code,
      question_command.native_proof as question_native_proof
    from allrice_messages m
    left join allrice_employee_runs er on er.assistant_message_id = m.id
    left join allrice_conversation_followups queued on queued.user_message_id=coalesce(m.reply_to_id,m.id)
    left join allrice_jobs queued_job on queued_job.run_id=queued.run_id
    left join allrice_runs queued_run on queued_run.id=queued.run_id
    left join allrice_chat_input_requests queued_input on queued_input.user_message_id=queued.user_message_id
    left join allrice_conversation_followups question_followup
      on question_followup.user_message_id = m.id
      and question_followup.organization_id = m.organization_id
      and question_followup.workspace_id = m.workspace_id
    left join allrice_conversation_commands question_command
      on question_command.followup_run_id = question_followup.run_id
      and question_command.organization_id = m.organization_id
      and question_command.workspace_id = m.workspace_id
      and question_command.message like 'allrice:user-question:v1:%'
    where m.organization_id = ${context.organizationId}
      and m.workspace_id = ${workspaceId}
      and m.session_id = ${row.id}
    order by
      m.created_at,
      case when m.role = 'user' then 0 else 1 end,
      m.id
  `;
  const runtimes = await sql<
    {
      context_pressure_tokens: number;
      compact_threshold_tokens: number;
      dsh_context_as_of_seq: number | null;
      dsh_context_pressure_tokens: number | null;
      dsh_context_projected_tokens: number | null;
      dsh_context_window_tokens: number | null;
      dsh_context_observed_at: Date | string | null;
    }[]
  >`
    select context_pressure_tokens, compact_threshold_tokens,
      dsh_context_as_of_seq, dsh_context_pressure_tokens,
      dsh_context_projected_tokens, dsh_context_window_tokens,
      dsh_context_observed_at
    from allrice_conversation_runtimes
    where organization_id = ${context.organizationId}
      and workspace_id = ${workspaceId}
      and session_id = ${row.id}
      and owner_id = ${row.owner_id}
  `;
  const contextStatus = sessionCompactionStatus({
    pressureTokens: runtimes[0]?.context_pressure_tokens ?? 0,
    thresholdTokens:
      runtimes[0]?.compact_threshold_tokens ?? defaultContextCompactThreshold,
  });
  const nativeRuntime = runtimes[0];
  const nativeUsedTokens =
    nativeRuntime?.dsh_context_projected_tokens ??
    nativeRuntime?.dsh_context_pressure_tokens ??
    null;
  const nativeWindowTokens = nativeRuntime?.dsh_context_window_tokens ?? null;
  const nativeContextStatus =
    nativeUsedTokens !== null &&
    nativeWindowTokens !== null &&
    nativeWindowTokens > 0
      ? {
          source: 'dsh' as const,
          usedTokens: nativeUsedTokens,
          contextWindowTokens: nativeWindowTokens,
          percentage: Math.min(
            100,
            Math.max(
              0,
              Math.round((nativeUsedTokens / nativeWindowTokens) * 100),
            ),
          ),
          asOfSeq: nativeRuntime?.dsh_context_as_of_seq ?? null,
          observedAt:
            nativeRuntime?.dsh_context_observed_at instanceof Date
              ? nativeRuntime.dsh_context_observed_at.toISOString()
              : (nativeRuntime?.dsh_context_observed_at ?? null),
        }
      : null;
  // The message/Run/dispatch binding is committed together. Read attribution
  // after the selected messages so a newly visible timer wake is never turned
  // into an apparent human instruction by an earlier catalog snapshot.
  const scheduleSources = await readScheduleMessageSources(
    context,
    workspaceId,
    row.id,
    row.owner_id,
    sql,
  );
  const createdAutomationIds = await readCreatedAutomationIds(
    context,
    workspaceId,
    row.id,
    row.owner_id,
    sql,
  );
  const attachments = await messageAttachments(
    messages.map((message) => message.id),
  );
  const recovered = await completedBudgetAnswers({
    organizationId: context.organizationId,
    workspaceId,
    ownerId: row.owner_id,
    sessionId: row.id,
    runIds: messages
      .filter(
        (m) =>
          m.status === 'failed' &&
          [
            'MODEL_OUTPUT_BUDGET_EXCEEDED',
            'MODEL_TOTAL_TOKEN_BUDGET_EXCEEDED',
          ].includes(m.error_code ?? ''),
      )
      .flatMap((m) => (m.run_id ? [m.run_id] : [])),
  });
  return {
    session: mapSession(row),
    contextStatus,
    nativeContextStatus,
    queuedMessages: messages
      .filter((m) => m.role === 'user' && m.queued_run_id)
      .sort(
        (a, b) =>
          a.queued_created_at!.getTime() - b.queued_created_at!.getTime() ||
          a.queued_run_id!.localeCompare(b.queued_run_id!),
      )
      .map((m) => {
        const mapped = mapMessage(context, m, attachments.get(m.id) ?? []);
        return {
          id: m.id,
          runId: m.queued_run_id!,
          text: mapped.content.text,
          attachments: mapped.attachments,
          sessionReferences: mapped.content.sessionReferences,
          companyAssets: mapped.content.companyAssets,
          referenceSelections: mapped.content.referenceSelections,
          createdAt: mapped.createdAt,
          ...(scheduleSources.has(m.id)
            ? { source: scheduleSources.get(m.id)! }
            : {}),
        };
      }),
    messages: messages
      .filter(
        (m) =>
          !m.queued_run_id &&
          !m.hide_from_transcript &&
          !steeringReceipts.has(m.id),
      )
      .map((message) => {
        const mapped = mapMessage(
          context,
          message,
          attachments.get(message.id) ?? [],
        );
        const text = recovered.get(message.run_id ?? '');
        if (text)
          mapped.content = {
            ...mapped.content,
            text,
            budgetWarning:
              message.error_code === 'MODEL_TOTAL_TOKEN_BUDGET_EXCEEDED'
                ? 'MODEL_TOTAL_TOKEN_BUDGET_EXCEEDED'
                : 'MODEL_OUTPUT_BUDGET_EXCEEDED',
          };
        return {
          ...mapped,
          ...(message.role === 'user' && scheduleSources.has(message.id)
            ? { source: scheduleSources.get(message.id)! }
            : {}),
          ...(steeringByMessage.has(message.id)
            ? { steering: steeringByMessage.get(message.id)! }
            : {}),
          ...(message.role === 'user' &&
          message.question_state &&
          mapped.content.interaction?.type === 'user_question_answer'
            ? {
                answerStatus: answerReceiptStatus(
                  message.question_state,
                  message.question_error_code ?? null,
                  message.question_native_proof,
                ),
              }
            : {}),
          ...(message.role === 'assistant' && message.run_id
            ? {
                workMethods: workMethods.get(message.run_id) ?? [],
                automationTaskIds:
                  createdAutomationIds.get(message.run_id) ?? [],
                ...(applicationFailures.has(message.run_id)
                  ? {
                      applicationFailure: applicationFailures.get(
                        message.run_id,
                      )!,
                    }
                  : {}),
              }
            : {}),
        };
      }),
  };
}

export type SessionAuthorityRead = {
  tx: TransactionSql;
  deferDenialAudit(record: () => Promise<void>): void;
};

export async function authorizeSessionOwner(
  context: RequestContext,
  workspaceId: string,
  sessionId: string,
  proof?: SessionAuthorityRead,
) {
  const session = await sessionRow(
    context,
    workspaceId,
    sessionId,
    proof?.tx,
    proof?.deferDenialAudit,
  );
  if (session.owner_id !== requireUser(context) || session.archived_at) {
    throw new DataAccessError('authorization_denied');
  }
  return mapSession(session);
}

/** Legacy browser writes must pass this before allocating metadata or bytes.
 * The final database writers independently enforce the same immutable pin. */
export async function authorizeLegacySessionWrite(
  context: RequestContext,
  workspaceId: string,
  sessionId: string,
) {
  const session = await authorizeSessionOwner(context, workspaceId, sessionId);
  await assertChatExecutionGeneration(
    getDatabase(),
    {
      organizationId: session.organizationId,
      workspaceId: session.workspaceId,
      ownerId: session.ownerId,
      sessionId: session.id,
    },
    '3.x',
  );
  return session;
}

/** Owner-only cold history admission. Archival does not grant execution. */
export async function authorizeSessionHistoryOwner(
  context: RequestContext,
  workspaceId: string,
  sessionId: string,
  proof?: SessionAuthorityRead,
) {
  const session = await sessionRow(
    context,
    workspaceId,
    sessionId,
    proof?.tx,
    proof?.deferDenialAudit,
  );
  if (session.owner_id !== requireUser(context))
    throw new DataAccessError('authorization_denied');
  return mapSession(session);
}

/** Current owner read of the immutable product writer; never grants execution. */
export async function getSessionExecutionGeneration(
  context: RequestContext,
  workspaceId: string,
  sessionId: string,
  proof?: SessionAuthorityRead,
) {
  const session = await authorizeSessionHistoryOwner(
    context,
    workspaceId,
    sessionId,
    proof,
  );
  return readChatExecutionGeneration(proof?.tx ?? getDatabase(), {
    organizationId: session.organizationId,
    workspaceId: session.workspaceId,
    ownerId: session.ownerId,
    sessionId: session.id,
  });
}

type ChatMessagePersistenceInput = {
  context: ResourcePrincipal;
  workspaceId: string;
  session: SessionRow;
  message: z.infer<typeof SendChatMessageInputSchema>;
  requestDigest: string;
  legacyBrowserSessionId?: string;
  options: {
    folderEventId?: string;
    moduleInvocation?: BrandMediaInvocation;
  };
};

type PersistedChatMessage = {
  userMessage: MessageRow;
  assistantMessage: MessageRow;
  currentAssignment: { employee_id: string; employee_version_id: string };
};

type ChatRunPreparationInput = Omit<
  ChatMessagePersistenceInput,
  'requestDigest'
> & {
  result: PersistedChatMessage;
  effectiveEmployeeVersionId: string;
  conversationMessage: string;
};

type ChatRunDatabase =
  | { kind: 'database'; sql: ReturnType<typeof getDatabase> }
  | { kind: 'transaction'; sql: TransactionSql };

/** Reuse the existing message writes in the caller's transaction. The caller
 * authorizes the Session and owns the outer lock order and rollback boundary.
 * Keep message.text mutations on the same parsed input for continuation replay. */
async function persistChatMessageInTransaction(
  transaction: TransactionSql,
  input: ChatMessagePersistenceInput,
): Promise<PersistedChatMessage> {
  const { context, workspaceId, session, message, requestDigest, options } =
    input;
  await assertChatExecutionGeneration(
    transaction,
    {
      organizationId: context.organizationId,
      workspaceId,
      ownerId: context.actor.id,
      sessionId: session.id,
    },
    '3.x',
  );
  if (message.userQuestionAnswer)
    await requireNativeQuestionAdmission(
      transaction,
      session.id,
      message.userQuestionAnswer.questionId,
    );
  if (options.folderEventId) {
    const { assertFolderTriggerMessage } =
      await import('../folder-triggers.ts');
    await assertFolderTriggerMessage(
      transaction,
      options.folderEventId,
      { ...RequestContextSchema.parse(context), workspaceId },
      session.id,
      message.clientMessageId,
      message.attachmentIds,
    );
  }
  await transaction`
    select pg_advisory_xact_lock(
      hashtextextended(${`${session.id}:${message.clientMessageId}`}, 50)
    )
  `;
  const { resolveEmployeeSessionInstance } =
    await import('../employees/employee-instances.ts');
  try {
    await resolveEmployeeSessionInstance(
      // Shared with scheduled/folder work: its sessionId can be a device or
      // correlation ID, not a browser login. Current owner authority is checked.
      {
        actor: context.actor,
        organizationId: context.organizationId,
        workspaceId,
        sessionId: input.legacyBrowserSessionId,
      },
      session.employee_assignment_id,
      session.employee_instance_id ?? undefined,
      transaction,
    );
  } catch (error) {
    if (
      error instanceof DataAccessError &&
      error.code === 'authorization_denied'
    ) {
      // Preserve the existing missing-assignment / read-only-workbench errors.
      // This is still a rejection; no alternate path can admit the input.
      const [available] =
        await transaction`select id from allrice_employee_assignments
        where id=${session.employee_assignment_id} and organization_id=${context.organizationId}
          and workspace_id=${workspaceId} and active`;
      if (!available) throw new DataAccessError('not_found');
      await assertWorkbenchSession(
        transaction,
        { ...context, workspaceId },
        session.id,
        true,
      );
    }
    throw error;
  }
  await assertWorkbenchSession(
    transaction,
    { ...context, workspaceId },
    session.id,
    true,
  );
  if (input.legacyBrowserSessionId)
    await assertLegacyBrandMediaWriter(context, transaction);
  const employeeRows = await transaction<
    { employee_id: string; employee_version_id: string }[]
  >`
    select a.employee_id, case when ${nativeSessionVersionCompatible(transaction, transaction`s.native_root_origin`, transaction`v.manifest`)}
      then a.employee_version_id else s.employee_version_id end employee_version_id
    from allrice_employee_assignments a
    join allrice_employee_versions v on v.id=a.employee_version_id
    join allrice_chat_sessions s on s.id=${session.id} and s.employee_assignment_id=a.id
    where a.id = ${session.employee_assignment_id}
      and a.organization_id = ${context.organizationId}
      and a.workspace_id = ${workspaceId}
      and a.active
  `;
  const currentAssignment = employeeRows[0];
  if (!currentAssignment) throw new DataAccessError('not_found');
  // Same-engine publications apply on the next turn. Cross-engine updates
  // require a new Session; both the stored version and this Run's selected
  // version must remain compatible with the immutable birth/legacy reader.
  // Already-enqueued Runs keep their own frozen package.
  const effectiveEmployeeVersionId = currentAssignment.employee_version_id;
  if (session.employee_version_id !== effectiveEmployeeVersionId) {
    await transaction`
      update allrice_chat_sessions
      set employee_version_id = ${effectiveEmployeeVersionId}
      where id = ${session.id}
        and organization_id = ${context.organizationId}
        and workspace_id = ${workspaceId}
        and employee_assignment_id = ${session.employee_assignment_id}
        and employee_version_id = ${session.employee_version_id}
    `;
    await audit(
      {
        context,
        workspaceId,
        action: 'session.employee.version.refresh',
        resourceType: 'chat_session',
        resourceId: session.id,
        reason: 'active_assignment_version_applied_on_next_turn',
      },
      transaction,
    );
  }

  const existing = await transaction<MessageRow[]>`
    select * from allrice_messages
    where session_id = ${session.id}
      and owner_id = ${requireUser(context)}
      and client_message_id = ${message.clientMessageId}
  `;
  let userMessage = existing[0];
  if (userMessage) {
    const [receipt] = await transaction<{ request_digest: string }[]>`
      select request_digest from allrice_chat_input_requests where user_message_id=${userMessage.id}`;
    if (
      (receipt && receipt.request_digest !== requestDigest) ||
      (!receipt &&
        (ChatMessageContentSchema.parse(userMessage.content).text !==
          message.text ||
          message.reviewContinuation ||
          message.changesetAction ||
          message.companyTemplates?.length ||
          message.referenceRevisionIds?.length ||
          options.moduleInvocation))
    )
      throw new ArtifactReviewError('input_id_conflict');
    message.text = ChatMessageContentSchema.parse(userMessage.content).text;
  }
  if (!userMessage) {
    if (message.changesetAction)
      message.text = (
        await prepareChangesetAction(
          transaction,
          { ...RequestContextSchema.parse(context), workspaceId },
          session.id,
          message.changesetAction,
        )
      ).text;
    if (message.reviewContinuation) {
      message.text = (
        await prepareReviewContinuation(
          transaction,
          { ...RequestContextSchema.parse(context), workspaceId },
          session.id,
          message.reviewContinuation,
        )
      ).text;
    }
    if (message.attachmentIds.length > 0) {
      const scienceReceipts = await scienceReceiptSchemaReady(transaction);
      const files = await transaction<
        { id: string; owner_id: string; file_name: string }[]
      >`
        select o.id, o.owner_id, f.file_name
        from allrice_storage_objects o
        join allrice_file_references f on f.object_id = o.id
        where o.id in ${transaction(message.attachmentIds)}
          and o.organization_id = ${context.organizationId}
          and o.workspace_id = ${workspaceId}
          and (o.owner_id = ${requireUser(context)} or o.visibility <> 'private')
    and not exists(select 1 from allrice_company_asset_revisions reserved where reserved.snapshot_object_id=o.id)
    and not exists(select 1 from allrice_knowledge_revisions retained where retained.file_object_id=o.id)
    and not exists(select 1 from allrice_company_asset_materials reserved where reserved.object_id=o.id)
    and not exists(select 1 from allrice_company_run_assets reserved where reserved.material_object_id=o.id)
    ${scienceReceipts ? transaction`and not exists(select 1 from allrice_science_delivery_receipts reserved where reserved.organization_id=o.organization_id and reserved.workspace_id=o.workspace_id and reserved.draft_object_id=o.id and reserved.deliverable_version_id is null)` : transaction``}
          and o.state = 'ready'
          and f.session_id = ${session.id}
      `;
      if (files.length !== new Set(message.attachmentIds).size) {
        throw new DataAccessError('authorization_denied');
      }
    }
    const references = await captureSessionReferences(
      transaction,
      context,
      workspaceId,
      session,
      message.sessionReferenceIds ?? [],
    );
    const referenceSelections = await captureReferenceSelections(
      { ...context, workspaceId },
      message.referenceRevisionIds ?? [],
      transaction,
    );
    const companyAssets =
      'sessionId' in context
        ? await captureCompanyRunAssets(
            transaction,
            { ...RequestContextSchema.parse(context), workspaceId },
            currentAssignment.employee_id,
            message.text,
            message.companyTemplates ?? [],
          )
        : await captureCompanyRunAssetsForPrincipal(
            transaction,
            { ...context, workspaceId },
            currentAssignment.employee_id,
            message.text,
            message.companyTemplates ?? [],
          );
    const users = await transaction<MessageRow[]>`
      insert into allrice_messages (
        organization_id, workspace_id, session_id, owner_id, role,
        content, visibility, client_message_id, status, completed_at, session_references
      ) values (
        ${context.organizationId}, ${workspaceId}, ${session.id},
        ${requireUser(context)}, 'user',
        ${transaction.json({
          text: message.text,
          ...(options.moduleInvocation
            ? {
                sourceModuleId:
                  options.moduleInvocation.module.release.moduleId,
              }
            : {}),
          companyAssets,
          ...(referenceSelections.length ? { referenceSelections } : {}),
          citations: [],
          ...(references.length
            ? {
                sessionReferences: references.map(({ sessionId, label }) => ({
                  sessionId,
                  label,
                })),
              }
            : {}),
          ...(message.changesetAction
            ? {
                interaction: {
                  type: 'changeset_request',
                  action: message.changesetAction,
                },
              }
            : {}),
          ...(message.userQuestionAnswer
            ? {
                interaction: {
                  type: 'user_question_answer',
                  answer: message.userQuestionAnswer,
                },
              }
            : {}),
          ...(message.reviewContinuation
            ? {
                interaction: {
                  type: 'review_response',
                  review: message.reviewContinuation,
                },
              }
            : {}),
        })},
        ${session.visibility}, ${message.clientMessageId}, 'completed', now(), ${transaction.json(references)}
      )
      returning *
    `;
    userMessage = users[0];
    if (!userMessage) throw new Error('user message creation failed');
    await transaction`insert into allrice_chat_input_requests
      (user_message_id,organization_id,workspace_id,session_id,owner_id,client_message_id,request_digest,kind)
      values (${userMessage.id},${context.organizationId},${workspaceId},${session.id},${context.actor.id},
      ${message.clientMessageId},${requestDigest},${
        (message.changesetAction
          ? 'changeset_request'
          : message.reviewContinuation?.kind) ??
        (message.userQuestionAnswer
          ? 'ask_user'
          : message.deliveryMode === 'steer'
            ? 'steer_current'
            : message.deliveryMode === 'follow_up'
              ? 'queue_next'
              : 'message')
      })`;
    if (message.attachmentIds.length > 0) {
      for (const objectId of new Set(message.attachmentIds)) {
        await transaction`
          insert into allrice_message_attachments (
            organization_id, workspace_id, message_id, object_id,
            attached_by, file_name
          )
          select
            ${context.organizationId}, ${workspaceId}, ${userMessage.id},
            o.id, ${requireUser(context)},
            f.file_name
          from allrice_storage_objects o
          join allrice_file_references f on f.object_id = o.id
          where o.id = ${objectId} and f.session_id = ${session.id}
          on conflict (message_id, object_id) do nothing
        `;
      }
    }
  }
  const existingReplies = await transaction<MessageRow[]>`
    select * from allrice_messages
    where session_id = ${session.id}
      and reply_to_id = ${userMessage.id}
      and role = 'assistant'
    order by created_at
    limit 1
  `;
  let assistantMessage = existingReplies[0];
  if (!assistantMessage) {
    const replies = await transaction<MessageRow[]>`
      insert into allrice_messages (
        organization_id, workspace_id, session_id, owner_id, role,
        content, visibility, reply_to_id, status, completed_at
      ) values (
        ${context.organizationId}, ${workspaceId}, ${session.id},
        ${requireUser(context)}, 'assistant',
        ${transaction.json({ text: 'Rice 正在处理…', citations: [] })},
        ${session.visibility}, ${userMessage.id}, 'pending', null
      )
      returning *
    `;
    assistantMessage = replies[0];
  }
  if (!assistantMessage) throw new Error('assistant message creation failed');
  await transaction`
    update allrice_chat_sessions set updated_at = now()
    where id = ${session.id}
  `;
  return { userMessage, assistantMessage, currentAssignment };
}

/** This body-reading phase stays outside sendChatMessage's enqueue catch.
 * A transaction caller must establish current content authority before entry. */
async function loadChatRunContext(
  input: Pick<
    ChatRunPreparationInput,
    'context' | 'workspaceId' | 'session' | 'message' | 'result' | 'options'
  >,
  sql: WorkspaceSql,
) {
  const { context, workspaceId, session, message, result, options } = input;
  const historyRows = await sql<MessageRow[]>`
    select m.* from allrice_messages m
    where organization_id = ${context.organizationId}
      and workspace_id = ${workspaceId}
      and session_id = ${session.id}
      and status = 'completed'
      and id <> ${result.userMessage.id}
      and not exists (
        select 1 from allrice_conversation_followups f
        where f.user_message_id=coalesce(m.reply_to_id,m.id)
          and f.state in ('queued','released','canceled')
      )
    order by created_at, id
  `;
  const attachmentRows =
    message.attachmentIds.length === 0
      ? []
      : await sql<{ object_id: string; file_name: string }[]>`
          select object_id, file_name from allrice_message_attachments
          where message_id = ${result.userMessage.id}
        `;
  const attachmentNames = new Map(
    attachmentRows.map((attachment) => [
      attachment.object_id,
      attachment.file_name,
    ]),
  );
  const attachedFiles = await Promise.all(
    message.attachmentIds.map((objectId) =>
      getStoredFile(
        options.folderEventId
          ? resourcePrincipal(context)
          : RequestContextSchema.parse(context),
        objectId,
        sql,
      ),
    ),
  );
  const imageMediaTypes = new Set<ImageMediaType>([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
  ]);
  const imageAttachments = attachedFiles.flatMap((file) =>
    imageMediaTypes.has(file.object.mediaType as ImageMediaType)
      ? [
          {
            object: file.object as typeof file.object & {
              mediaType: ImageMediaType;
            },
            fileName: attachmentNames.get(file.object.id) ?? 'Attached image',
          },
        ]
      : [],
  );
  const userRequest = messageRequestWithAttachments(
    message.text,
    result.userMessage.id,
    attachedFiles.map((file) => {
      const fileName = attachmentNames.get(file.object.id);
      if (!fileName) throw new DataAccessError('authorization_denied');
      return { object: file.object, fileName };
    }),
  );
  return { historyRows, userRequest, imageAttachments };
}

type ChatRunContext = Awaited<ReturnType<typeof loadChatRunContext>>;

/** Freeze the real employee binding; MEMORY is supplied only by its V2 document. */
async function prepareChatRunBinding(
  input: ChatRunPreparationInput,
  runContext: ChatRunContext,
  database: ChatRunDatabase,
  employeeDocuments = false,
  task?: Pick<EmployeePersonaTask, 'kind' | 'id'>,
) {
  const { context, workspaceId, session, result, effectiveEmployeeVersionId } =
    input;
  const { historyRows, userRequest, imageAttachments } = runContext;
  const transaction =
    database.kind === 'transaction' ? database.sql : undefined;
  const memories: never[] = [];
  const { prepareEmployeeRunBinding } =
    await import('../employees/employeehub.ts');
  const binding = await prepareEmployeeRunBinding(
    {
      context,
      employeeDocuments,
      ...(input.options.moduleInvocation
        ? { moduleInvocation: input.options.moduleInvocation }
        : {}),
      ...(task
        ? {
            taskPersona: {
              ...task,
              sessionId: session.id,
              userMessageId: result.userMessage.id,
            },
          }
        : {}),
      workspaceId,
      assignmentId: session.employee_assignment_id,
      employeeVersionId: effectiveEmployeeVersionId,
      sessionId: session.id,
      userMessageId: result.userMessage.id,
      assistantMessageId: result.assistantMessage.id,
      promptSnapshot: {
        systemPrompt: '',
        referenceSelections: ChatMessageContentSchema.parse(
          result.userMessage.content,
        ).referenceSelections,
        companyAssets: ChatMessageContentSchema.parse(
          result.userMessage.content,
        ).companyAssets,
        conversation: historyRows.slice(-80).map((row) => ({
          id: row.id,
          role: row.role,
          text: ChatMessageContentSchema.parse(row.content).text,
        })),
        memories,
        userRequest,
        imageAttachments,
        sessionReferences: SessionReferenceSnapshotsSchema.parse(
          result.userMessage.session_references ?? [],
        ),
      },
    },
    transaction,
  );
  return binding;
}

/** Prepare the ordinary queue input; the public wrapper retains actual enqueue. */
async function prepareChatRunInput(
  input: ChatRunPreparationInput,
  binding: Awaited<ReturnType<typeof prepareChatRunBinding>>,
) {
  const {
    workspaceId,
    session,
    message,
    options,
    result,
    conversationMessage,
  } = input;
  return {
    submission: {
      workspaceId,
      idempotencyKey: `employee-message:${message.clientMessageId}`,
      type: 'allrice.employee.run',
      input: {
        employeeAssignmentId: binding.employeeAssignmentId,
        employeeVersionId: binding.employeeVersionId,
        sessionId: binding.sessionId,
        userMessageId: binding.userMessageId,
        assistantMessageId: binding.assistantMessageId,
      },
      maxAttempts: 2,
      timeoutMs: binding.executionSnapshot.runtimePolicy.timeoutMs,
    },
    enqueueOptions: {
      employeeBinding: binding,
      ...(options.folderEventId
        ? { folderEventId: options.folderEventId }
        : {}),
      ...(message.reviewContinuation
        ? { reviewContinuation: message.reviewContinuation }
        : {}),
      ...(message.changesetAction
        ? { changesetAction: message.changesetAction }
        : {}),
      conversationDelivery: {
        sessionId: session.id,
        userMessageId: result.userMessage.id,
        assistantMessageId: result.assistantMessage.id,
        clientUserMessageId: message.clientMessageId,
        message: conversationMessage,
        requestedMode: message.deliveryMode,
        ...(message.expectedTurnId
          ? { expectedTurnId: message.expectedTurnId }
          : {}),
        ...(message.expectedGeneration === undefined
          ? {}
          : { expectedGeneration: message.expectedGeneration }),
        hasAttachments: message.attachmentIds.length > 0,
      },
    },
  };
}

/** Internal native occurrence admission. The product dispatcher has already
 * locked current authority and installs a transaction-local reservation. No
 * browser payload can supply that reservation or select a different message. */
export async function prepareNativeOnceChatRunInTransaction(
  transaction: TransactionSql,
  context: ResourcePrincipal,
  occurrenceId: string,
) {
  return prepareNativeScheduledChatRunInTransaction(
    transaction,
    context,
    occurrenceId,
    'once',
  );
}
export async function prepareNativeRecurringChatRunInTransaction(
  transaction: TransactionSql,
  context: ResourcePrincipal,
  occurrenceId: string,
) {
  return prepareNativeScheduledChatRunInTransaction(
    transaction,
    context,
    occurrenceId,
    'recurring',
  );
}
async function prepareNativeScheduledChatRunInTransaction(
  transaction: TransactionSql,
  context: ResourcePrincipal,
  occurrenceId: string,
  kind: 'once' | 'recurring',
) {
  const readReservation =
    kind === 'once'
      ? (await import('../native-schedule-once-product.ts'))
          .nativeOnceMessageReservation
      : (await import('../native-schedule-recurring-product.ts'))
          .nativeRecurringMessageReservation;
  const reservation = readReservation(transaction, context, occurrenceId);
  const queue = await import('../execution/queue.ts');
  const enqueue =
    kind === 'once'
      ? queue.enqueueNativeOnceRunInTransaction
      : queue.enqueueNativeRecurringRunInTransaction;
  return prepareAutomationChatRunInTransaction(
    transaction,
    context,
    reservation,
    kind === 'once' ? 'native_once_occurrence' : 'native_recurring_occurrence',
    {
      kind: kind === 'once' ? 'native_once' : 'native_recurring',
      id: occurrenceId,
    },
    (submission, options) =>
      enqueue(transaction, context, occurrenceId, submission, options),
  );
}

/** Browser manual request uses the same real message/employee/queue machinery
 * while retaining its own identity and the actual authenticated browser context. */
export async function prepareManualAutomationChatRunInTransaction(
  transaction: TransactionSql,
  context: RequestContext,
  manualRunId: string,
) {
  const { manualAutomationMessageReservation } =
    await import('../automation-manual.ts');
  const reservation = manualAutomationMessageReservation(
    transaction,
    context,
    manualRunId,
  );
  const queue = await import('../execution/queue.ts');
  return prepareAutomationChatRunInTransaction(
    transaction,
    context,
    reservation,
    'automation_manual_request',
    { kind: 'automation_manual', id: manualRunId },
    (submission, options) =>
      queue.enqueueManualAutomationRunInTransaction(
        transaction,
        context,
        manualRunId,
        submission,
        options,
      ),
  );
}

type PreparedAutomationChatInput = Awaited<
  ReturnType<typeof prepareChatRunInput>
>;
async function prepareAutomationChatRunInTransaction(
  transaction: TransactionSql,
  context: ResourcePrincipal,
  reservation: {
    workspaceId: string;
    sessionId: string;
    clientMessageId: string;
    prompt: string;
  },
  reason: string,
  task: Pick<EmployeePersonaTask, 'kind' | 'id'>,
  enqueue: (
    submission: PreparedAutomationChatInput['submission'],
    options: PreparedAutomationChatInput['enqueueOptions'],
  ) => Promise<
    Awaited<ReturnType<typeof enqueueManualAutomationRunInTransaction>>
  >,
) {
  const workspaceId = reservation.workspaceId;
  const [session] = await transaction<SessionRow[]>`
    select * from allrice_chat_sessions where id=${reservation.sessionId}
      and organization_id=${context.organizationId} and workspace_id=${workspaceId}
      and owner_id=${context.actor.id} and archived_at is null`;
  if (!session) throw new DataAccessError('authorization_denied');
  const message = SendChatMessageInputSchema.parse({
    text: reservation.prompt,
    attachmentIds: [],
    clientMessageId: reservation.clientMessageId,
    deliveryMode: 'follow_up',
  });
  const requestDigest = `sha256:${createHash('sha256').update(JSON.stringify(message)).digest('hex')}`;
  const result = await persistChatMessageInTransaction(transaction, {
    context,
    workspaceId,
    session,
    message,
    requestDigest,
    options: {},
  });
  const preparation: ChatRunPreparationInput = {
    context,
    workspaceId,
    session,
    message,
    result,
    options: {},
    effectiveEmployeeVersionId: result.currentAssignment.employee_version_id,
    conversationMessage: message.text,
  };
  const database: ChatRunDatabase = { kind: 'transaction', sql: transaction };
  const runContext = await loadChatRunContext(preparation, transaction);
  const binding = await prepareChatRunBinding(
    preparation,
    runContext,
    database,
    false,
    task,
  );
  const { submission, enqueueOptions } = await prepareChatRunInput(
    preparation,
    binding,
  );
  const queued = await enqueue(submission, enqueueOptions);
  if (queued.delivery === 'steer_pending')
    throw new DataAccessError('authorization_denied');
  await audit(
    {
      context,
      workspaceId,
      action: 'message.create',
      resourceType: 'message',
      resourceId: result.userMessage.id,
      reason,
    },
    transaction,
  );
  return {
    ...queued,
    userMessageId: binding.userMessageId,
    assistantMessageId: binding.assistantMessageId,
    employeeVersionId: binding.employeeVersionId,
  };
}

export async function sendChatMessage(
  context: RequestContext,
  workspaceId: string,
  sessionId: string,
  input: unknown,
  options: {
    folderEventId?: string;
    moduleInvocation?: BrandMediaInvocation;
    requireLegacyBrandMediaWriter?: true;
  } = {},
) {
  const message = SendChatMessageInputSchema.parse(input);
  const moduleInvocation = options.moduleInvocation
    ? BrandMediaInvocationSchema.parse(options.moduleInvocation)
    : undefined;
  if (
    moduleInvocation &&
    (options.folderEventId ||
      message.deliveryMode !== 'follow_up' ||
      message.clientMessageId !== moduleInvocation.intent.requestId ||
      moduleInvocation.intent.workspaceId !== workspaceId ||
      (moduleInvocation.intent.sessionId &&
        moduleInvocation.intent.sessionId !== sessionId))
  )
    throw new DataAccessError('authorization_denied');
  const requestDigest = `sha256:${createHash('sha256')
    .update(
      JSON.stringify(
        moduleInvocation ? { message, moduleInvocation } : message,
      ),
    )
    .digest('hex')}`;
  const conversationMessage = message.userQuestionAnswer
    ? `allrice:user-question:v1:${JSON.stringify(message.userQuestionAnswer)}`
    : message.text;
  const session = await sessionRow(context, workspaceId, sessionId);
  if (session.owner_id !== requireUser(context) || session.archived_at) {
    throw new DataAccessError('authorization_denied');
  }
  const sql = getDatabase();
  const result = await sql.begin((transaction) =>
    persistChatMessageInTransaction(transaction, {
      context,
      workspaceId,
      session,
      message,
      requestDigest,
      legacyBrowserSessionId: options.requireLegacyBrandMediaWriter
        ? context.sessionId
        : undefined,
      options,
    }),
  );
  const effectiveEmployeeVersionId =
    result.currentAssignment.employee_version_id;
  await audit({
    context,
    workspaceId,
    action: 'message.create',
    resourceType: 'message',
    resourceId: result.userMessage.id,
    reason: 'session_owner_idempotent',
  });
  const existingEmployeeRuns = await sql<{ run_id: string }[]>`
    select run_id from allrice_employee_runs
    where organization_id = ${context.organizationId}
      and workspace_id = ${workspaceId}
      and assistant_message_id = ${result.assistantMessage.id}
  `;
  if (existingEmployeeRuns[0]) {
    const { getRun } = await import('../execution/queue.ts');
    const [delivery] = await sql<
      { mode: string; active_run_id: string | null; state: string }[]
    >`
      select f.mode,c.state,cr.active_run_id from allrice_conversation_followups f
      left join allrice_conversation_commands c on c.followup_run_id=f.run_id
      left join allrice_conversation_runtimes cr on cr.session_id=f.session_id
      and cr.thread_generation=c.expected_generation and cr.active_turn_id=c.expected_turn_id
      where f.run_id=${existingEmployeeRuns[0].run_id}`;
    const steered = delivery?.mode !== 'follow_up' && delivery?.active_run_id;
    return {
      userMessage: mapMessage(context, result.userMessage, []),
      assistantMessage: mapMessage(context, result.assistantMessage, []),
      run: await getRun(
        context,
        workspaceId,
        steered ? delivery.active_run_id! : existingEmployeeRuns[0].run_id,
      ),
      delivery: delivery
        ? steered
          ? 'steer_pending'
          : 'follow_up'
        : 'immediate',
      fallbackRunId: delivery ? existingEmployeeRuns[0].run_id : null,
      created: false,
    };
  }
  if (result.assistantMessage.status === 'failed') {
    const resetReply = (
      db: ReturnType<typeof getDatabase> | TransactionSql,
    ) => db<MessageRow[]>`
      update allrice_messages
      set content = ${db.json({ text: 'Rice 正在重试…', citations: [] })},
          status = 'pending', error_code = null, completed_at = null
      where id = ${result.assistantMessage.id} and status='failed'
        and not exists (select 1 from allrice_employee_runs e
          where e.assistant_message_id=allrice_messages.id)
      returning *
    `;
    const retries = options.requireLegacyBrandMediaWriter
      ? await sql.begin(async (tx) => {
          if (
            !(
              await readContentPrincipal(
                { ...context, workspaceId },
                tx,
                'update_user',
              )
            )?.writable
          )
            throw new DataAccessError('authorization_denied');
          await assertLegacyBrandMediaWriter(context, tx);
          return resetReply(tx);
        })
      : await resetReply(sql);
    if (retries[0]) result.assistantMessage = retries[0];
  }
  const runContext = await loadChatRunContext(
    { context, workspaceId, session, message, result, options },
    sql,
  );
  try {
    const runPreparation: ChatRunPreparationInput = {
      context,
      workspaceId,
      session,
      message,
      options,
      result,
      effectiveEmployeeVersionId,
      conversationMessage,
    };
    const database: ChatRunDatabase = { kind: 'database', sql };
    const binding = await prepareChatRunBinding(
      runPreparation,
      runContext,
      database,
      !options.folderEventId,
      options.folderEventId
        ? { kind: 'folder_event', id: options.folderEventId }
        : undefined,
    );
    const { enqueueRun, getRun } = await import('../execution/queue.ts');
    const { submission, enqueueOptions } = await prepareChatRunInput(
      runPreparation,
      binding,
    );
    const queued = await enqueueRun(context, submission, enqueueOptions);
    const responseRun =
      queued.delivery === 'steer_pending' && queued.activeRunId
        ? await getRun(context, workspaceId, queued.activeRunId)
        : queued.run;
    return {
      userMessage: mapMessage(context, result.userMessage, []),
      assistantMessage: mapMessage(context, result.assistantMessage, []),
      run: responseRun,
      fallbackRunId: queued.delivery === 'immediate' ? null : queued.run.id,
      delivery: queued.delivery,
      created: queued.created,
    };
  } catch (error) {
    const failUnqueuedReply = (
      db: ReturnType<typeof getDatabase> | TransactionSql,
    ) => db`
      update allrice_messages
      set content = ${db.json({
        text: 'Rice 暂时无法开始这次执行，请稍后重试。',
        citations: [],
      })}, status = 'failed', error_code = 'EMPLOYEE_ENQUEUE_FAILED',
        completed_at = now()
      where id = ${result.assistantMessage.id} and status = 'pending'
        and not exists (select 1 from allrice_employee_runs e
          where e.assistant_message_id=allrice_messages.id)
    `;
    if (options.requireLegacyBrandMediaWriter) {
      await sql.begin(async (tx) => {
        // A parallel authorized retry can admit this reply even when this
        // attempt is denied. Match the queue's lock before settling it.
        await tx`select id from allrice_users where id=${context.actor.id} for no key update`;
        await failUnqueuedReply(tx);
      });
    } else await failUnqueuedReply(sql);
    throw error;
  }
}

export async function linkFileToSession(input: {
  context: RequestContext;
  workspaceId: string;
  sessionId: string;
  objectId: string;
  fileName: string;
  database?: TransactionSql;
}) {
  const sql = input.database ?? getDatabase();
  if (input.database)
    await sql`select id from allrice_chat_sessions where id=${UuidSchema.parse(input.sessionId)}
      and organization_id=${input.context.organizationId} and workspace_id=${input.workspaceId} for share`;
  const session = await sessionRow(
    input.context,
    input.workspaceId,
    input.sessionId,
    sql,
  );
  if (session.owner_id !== requireUser(input.context) || session.archived_at) {
    throw new DataAccessError('authorization_denied');
  }
  await assertChatExecutionGeneration(
    sql,
    {
      organizationId: input.context.organizationId,
      workspaceId: input.workspaceId,
      ownerId: requireUser(input.context),
      sessionId: session.id,
    },
    '3.x',
  );
  const excludeScienceDrafts = await scienceReceiptSchemaReady(sql);
  const rows = await sql<{ id: string }[]>`
    insert into allrice_file_references (
      organization_id, workspace_id, object_id, session_id, owner_id, file_name
    )
    select
      ${input.context.organizationId}, ${input.workspaceId}, o.id,
      ${session.id}, ${requireUser(input.context)}, ${input.fileName}
    from allrice_storage_objects o
    where o.id = ${UuidSchema.parse(input.objectId)}
      and o.organization_id = ${input.context.organizationId}
      and o.workspace_id = ${input.workspaceId}
      and o.owner_id = ${requireUser(input.context)}
      and o.state = 'ready'
      and not ${brandMediaAiObject(sql, 'o')}
      and exists(select 1 from allrice_chat_sessions s where s.id=${session.id}
        and s.organization_id=${input.context.organizationId} and s.workspace_id=${input.workspaceId}
        and s.owner_id=${requireUser(input.context)} and s.execution_generation='3.x')
      and not exists(select 1 from allrice_company_asset_revisions reserved where reserved.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_knowledge_revisions retained where retained.file_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_materials reserved where reserved.object_id=o.id)
      and not exists(select 1 from allrice_company_run_assets reserved where reserved.material_object_id=o.id)
      ${
        excludeScienceDrafts
          ? sql`and not exists(select 1 from allrice_science_delivery_receipts science where science.organization_id=o.organization_id and science.workspace_id=o.workspace_id and science.draft_object_id=o.id and science.deliverable_version_id is null)`
          : sql``
      }
    on conflict (object_id, session_id) do nothing
    returning object_id as id
  `;
  if (!rows[0]) {
    const existing = await sql<{ id: string }[]>`
      select object_id as id from allrice_file_references
      where object_id = ${input.objectId} and session_id = ${session.id}
    `;
    if (!existing[0]) throw new DataAccessError('authorization_denied');
  }
  return { objectId: input.objectId, sessionId: session.id };
}

export async function listWorkspaceFiles(
  context: RequestContext,
  workspaceIdInput: string,
) {
  const workspaceId = await resolveWorkspaceId(context, workspaceIdInput);
  const sql = getDatabase();
  const personId = requireUser(context);
  const policyNames = await workbenchFileSchemaReady(sql);
  const scienceReceipts = await scienceReceiptSchemaReady(sql);
  const rows = await sql<
    {
      id: string;
      owner_id: string;
      file_name: string;
      media_type: string;
      size_bytes: number | string;
      visibility: Visibility;
      category: 'uploads' | 'exports';
      deliverable_version: number | null;
      derived: boolean;
      created_at: Date;
    }[]
  >`
    select o.id, o.owner_id,
      coalesce(deliverable.file_name, max(f.file_name), ${policyNames ? sql`max(p.file_name)` : sql`null::text`}, '未命名文件') as file_name,
      o.media_type, o.size_bytes, o.visibility, o.category,
      deliverable.version as deliverable_version, o.created_at,
      ${dEntryDerivedExportObject(sql, sql`o.id`)} as derived
    from allrice_storage_objects o
    left join allrice_file_references f on f.object_id = o.id
    ${policyNames ? sql`left join allrice_workbench_file_policies p on p.object_id=o.id` : sql``}
    left join lateral (
      select version.file_name, version.version
      from allrice_deliverable_versions version
      where version.object_id = o.id
      order by version.version desc
      limit 1
    ) deliverable on true
    where o.organization_id = ${context.organizationId}
      and o.workspace_id = ${workspaceId}
      and o.category in ('uploads', 'exports') and o.state = 'ready'
      and o.deleted_at is null and (o.retention_until is null or o.retention_until>clock_timestamp())
      and not ${brandMediaAiObject(sql, 'o')}
      and (o.owner_id = ${personId} or o.visibility <> 'private')
      and not exists(select 1 from allrice_company_asset_revisions reserved where reserved.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_knowledge_revisions retained where retained.file_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_materials reserved where reserved.object_id=o.id)
      and not exists(select 1 from allrice_company_run_assets reserved where reserved.material_object_id=o.id)
      ${scienceReceipts ? sql`and not exists(select 1 from allrice_science_delivery_receipts reserved where reserved.organization_id=o.organization_id and reserved.workspace_id=o.workspace_id and reserved.draft_object_id=o.id and reserved.deliverable_version_id is null)` : sql``}
    group by o.id, deliverable.file_name, deliverable.version
    order by o.created_at desc
    limit 100
  `;
  const lineage = await readDerivedOrigins(
    sql,
    { organizationId: context.organizationId, personId, workspaceId },
    rows.flatMap(({ id, derived }) => (derived ? [id] : [])),
    false,
  );
  const now = Date.now();
  return rows
    .filter(
      ({ derived, id }) =>
        !derived || (lineage.allowed.get(id)?.deadline ?? -Infinity) > now,
    )
    .map((row) => ({
      id: row.id,
      fileName: row.file_name,
      mediaType: row.media_type,
      sizeBytes: Number(row.size_bytes),
      visibility: row.visibility,
      ownedByMe: row.owner_id === personId,
      category: row.category,
      deliverableVersion: row.deliverable_version,
      createdAt: row.created_at.toISOString(),
    }));
}

export async function linkWorkspaceFileToSession(input: {
  context: RequestContext;
  workspaceId: string;
  sessionId: string;
  objectId: string;
}) {
  const session = await sessionRow(
    input.context,
    input.workspaceId,
    input.sessionId,
  );
  if (session.owner_id !== requireUser(input.context) || session.archived_at) {
    throw new DataAccessError('authorization_denied');
  }
  const sql = getDatabase();
  await assertChatExecutionGeneration(
    sql,
    {
      organizationId: input.context.organizationId,
      workspaceId: input.workspaceId,
      ownerId: requireUser(input.context),
      sessionId: session.id,
    },
    '3.x',
  );
  const policyNames = await workbenchFileSchemaReady(sql);
  const scienceReceipts = await scienceReceiptSchemaReady(sql);
  const rows = await sql<{ id: string; file_name: string }[]>`
    select o.id, coalesce(max(f.file_name), ${policyNames ? sql`max(p.file_name)` : sql`null::text`}, '未命名文件') as file_name
    from allrice_storage_objects o
    left join allrice_file_references f on f.object_id = o.id
    ${policyNames ? sql`left join allrice_workbench_file_policies p on p.object_id=o.id` : sql``}
    where o.id = ${UuidSchema.parse(input.objectId)}
      and o.organization_id = ${input.context.organizationId}
      and o.workspace_id = ${input.workspaceId}
      and o.state = 'ready' and o.deleted_at is null
      and (o.retention_until is null or o.retention_until>clock_timestamp())
      and not ${dEntryDerivedExportObject(sql, sql`o.id`)}
      and not ${brandMediaAiObject(sql, 'o')}
      and (o.owner_id = ${requireUser(input.context)} or o.visibility <> 'private')
      and not exists(select 1 from allrice_company_asset_revisions reserved where reserved.snapshot_object_id=o.id)
      and not exists(select 1 from allrice_knowledge_revisions retained where retained.file_object_id=o.id)
      and not exists(select 1 from allrice_company_asset_materials reserved where reserved.object_id=o.id)
      and not exists(select 1 from allrice_company_run_assets reserved where reserved.material_object_id=o.id)
      ${scienceReceipts ? sql`and not exists(select 1 from allrice_science_delivery_receipts reserved where reserved.organization_id=o.organization_id and reserved.workspace_id=o.workspace_id and reserved.draft_object_id=o.id and reserved.deliverable_version_id is null)` : sql``}
    group by o.id
  `;
  const file = rows[0];
  if (!file) throw new DataAccessError('authorization_denied');
  await sql`
    insert into allrice_file_references (
      organization_id, workspace_id, object_id, session_id, owner_id, file_name
    ) select
      ${input.context.organizationId}, ${input.workspaceId}, ${file.id},
      ${session.id}, ${requireUser(input.context)}, ${file.file_name}
    from allrice_chat_sessions s where s.id=${session.id}
      and s.organization_id=${input.context.organizationId} and s.workspace_id=${input.workspaceId}
      and s.owner_id=${requireUser(input.context)} and s.execution_generation='3.x'
    on conflict (object_id, session_id) do nothing
  `;
  return {
    objectId: file.id,
    sessionId: session.id,
    fileName: file.file_name,
  };
}

const MemoryCandidateReceiptSchema = PersonalEmployeeMemorySchema.extend({
  memoryClass: z.enum([
    'user_preference',
    'project_fact',
    'decision',
    'work_note',
  ]),
  lifecycleState: z.enum(['candidate', 'durable']),
  sourceType: z.enum(['user', 'message', 'checkpoint']),
  sourceId: UuidSchema.nullable(),
  sourceLabel: z.string(),
  trust: z.enum(['user_confirmed', 'derived']),
  confidence: z.number(),
  capturedAt: z.string().datetime(),
});
function mapMemory(row: MemoryRow) {
  return MemoryCandidateReceiptSchema.parse({
    ...mapPersonalMemory(row),
    memoryClass: row.memory_class,
    lifecycleState: row.lifecycle_state,
    sourceType: row.source_type,
    sourceId: row.source_id,
    sourceLabel: row.source_label,
    trust: row.trust_level,
    confidence: Number(row.confidence),
    capturedAt: row.captured_at.toISOString(),
  });
}

/** Current V2 candidates already have a paired request digest, even when their
 * stored response predates the paired DTO. The operation gate checks that exact
 * request and current row before replay; this never accepts a V1 write. */
function candidateReceiptForPair(pair: PersonalMemoryPair) {
  return z.preprocess((value) => {
    if (!value || typeof value !== 'object') return value;
    const receipt = value as Record<string, unknown>;
    if (
      'pairDigest' in receipt ||
      receipt.content !== memoryPairContent(pair) ||
      receipt.contentDigest !== memoryContentDigest(memoryPairContent(pair)) ||
      receipt.visibility !== 'private' ||
      receipt.expiresAt !== null
    )
      return value;
    return Object.fromEntries([
      ...[
        'id',
        'organizationId',
        'workspaceId',
        'ownerId',
        'instanceId',
        'revision',
        'createdAt',
        'updatedAt',
        'memoryClass',
        'lifecycleState',
        'sourceType',
        'sourceId',
        'sourceLabel',
        'trust',
        'confidence',
        'capturedAt',
      ].map((key) => [key, receipt[key]]),
      ['summary', pair.summary],
      ['details', pair.details],
      ['pairDigest', memoryPairDigest(pair)],
    ]);
  }, MemoryCandidateReceiptSchema);
}

// Private storage/source input; public writes accept complete V2 pairs only.
// Keep the existing V2 operation digest representation and property order.
// These fixed storage fields are not accepted by any public input schema.
const MemoryWriteSourceSchema = z
  .object({
    workspaceId: UuidSchema,
    instanceId: UuidSchema.optional(),
    idempotencyKey: UuidSchema.optional(),
    employeeId: UuidSchema.nullable().default(null),
    content: z.string().trim().min(1).max(100_000),
    visibility: z.literal('private').default('private'),
    sourceType: z.enum(['user', 'message', 'checkpoint']),
    sourceId: UuidSchema.nullable().default(null),
    sourceLabel: z.string().trim().min(1).max(240).default('用户保存的记忆'),
    lifecycleState: z.enum(['candidate', 'durable']).default('durable'),
    memoryClass: z
      .enum(['user_preference', 'project_fact', 'decision', 'work_note'])
      .default('work_note'),
    confidence: z.number().min(0).max(1).default(1),
    expiresAt: z.null().default(null),
  })
  .strict();

function mapPersonalMemory(row: MemoryRow) {
  if (row.summary === null) throw new EmployeeMemoryContractChanged();
  return PersonalEmployeeMemorySchema.parse({
    id: row.id,
    organizationId: row.organization_id,
    workspaceId: row.workspace_id,
    ownerId: row.owner_id,
    instanceId: row.instance_id,
    summary: row.summary,
    details: row.details,
    revision: row.revision,
    pairDigest: memoryPairDigest({
      summary: row.summary,
      details: row.details,
    }),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  });
}

export async function listWorkspaceMemories(
  context: RequestContext,
  workspaceIdInput: string,
  employeeIdInput?: string,
  options: {
    personal?: boolean;
    sourceId?: string;
    runId?: string;
    instanceId?: string;
  } = {},
) {
  const workspaceId = await resolveWorkspaceId(context, workspaceIdInput);
  return getDatabase().begin(async (tx) => {
    let instanceId = options.instanceId;
    let sourceIds = options.sourceId
      ? [UuidSchema.parse(options.sourceId)]
      : null;
    if (options.runId) {
      const [run] = await tx<
        { session_id: string; user_message_id: string; instance_id: string }[]
      >`
        select r.session_id,r.user_message_id,coalesce(s.employee_instance_id,s.employee_assignment_id) instance_id
        from allrice_employee_runs r join allrice_chat_sessions s on s.id=r.session_id
          and s.organization_id=r.organization_id and s.workspace_id=r.workspace_id and s.owner_id=r.owner_id
        where r.run_id=${UuidSchema.parse(options.runId)} and r.organization_id=${context.organizationId}
          and r.workspace_id=${workspaceId} and r.owner_id=${requireUser(context)} and s.archived_at is null`;
      if (!run || (instanceId && instanceId !== run.instance_id))
        throw new DataAccessError('not_found');
      instanceId = run.instance_id;
      const steering = await readSessionSteering(
        context.organizationId,
        workspaceId,
        run.session_id,
        tx,
      );
      const bound = new Set([
        run.user_message_id,
        ...steering
          .filter(
            (item) =>
              item.steering.runId === options.runId &&
              item.steering.status === 'adopted',
          )
          .map((item) => item.messageId),
      ]);
      sourceIds = sourceIds
        ? sourceIds.filter((id) => bound.has(id))
        : [...bound];
    }
    if (!instanceId) throw new DataAccessError('authorization_denied');
    const scope = await employeeMemoryScope(
      context,
      workspaceId,
      instanceId,
      tx,
    );
    if (
      employeeIdInput &&
      UuidSchema.parse(employeeIdInput) !== scope.employeeId
    )
      throw new DataAccessError('authorization_denied');
    if (sourceIds?.length === 0) return [];
    const rows = await tx<MemoryRow[]>`select * from allrice_memories m
      where m.organization_id=${context.organizationId} and m.workspace_id=${workspaceId}
        and m.owner_id=${scope.ownerId} and m.instance_id=${scope.instanceId} and m.archived_at is null
        and ${ordinaryMemoryPredicate(tx, scope)} and m.summary is not null
        ${sourceIds ? tx`and m.source_type='message' and m.source_id in ${tx(sourceIds)}` : tx``}
      order by m.updated_at desc,m.id desc limit 100`;
    return rows.map((row) => {
      const record = EmployeeMemoryRowSchema.strip().parse(
        mapEmployeeMemoryRecord(row),
      );
      return {
        ...record,
        workspaceId: row.workspace_id,
        ownerId: row.owner_id,
        instanceId: row.instance_id,
      };
    });
  });
}

/** A thin candidate adapter over the same source gates, storage and receipt transaction. */
export async function createRememberedMemoryCandidate(
  context: RequestContext,
  input: unknown,
  executionContext: ExecutionContext,
  invocation: { nativeSessionId: string; callId: string },
) {
  const candidate = CreateRememberedMemoryCandidateInputSchema.parse(input);
  const call = z
    .object({
      nativeSessionId: z.string().min(1),
      callId: z.string().min(1).max(240),
    })
    .strict()
    .parse(invocation);
  const memory = MemoryWriteSourceSchema.parse({
    workspaceId: candidate.workspaceId,
    employeeId: candidate.employeeId,
    content: candidate.summary,
    sourceType: 'message',
    sourceId: candidate.sourceId,
    sourceLabel: '模型提取候选',
    lifecycleState: 'candidate',
    memoryClass: candidate.memoryClass,
    confidence: 0.8,
  });
  const key = `candidate:v2:${memoryContentDigest(
    JSON.stringify([
      'workspace.memory.remember',
      executionContext.runId,
      call.nativeSessionId,
      call.callId,
    ]),
  )}`;
  return createEmployeeMemoryRecord(
    context,
    memory,
    executionContext,
    { summary: candidate.summary, details: candidate.details },
    mapMemory,
    candidateReceiptForPair(candidate),
    key,
  );
}

/** Pair storage seam; the HTTP adapter below uses the same mutation core. */
export async function createPersonalEmployeeMemory(
  context: RequestContext,
  input: unknown,
) {
  const pair = CreatePersonalEmployeeMemoryInputSchema.parse(input);
  const memory = MemoryWriteSourceSchema.parse({
    workspaceId: pair.workspaceId,
    instanceId: pair.instanceId,
    idempotencyKey: pair.idempotencyKey,
    content: pair.summary,
    sourceType: 'user',
  });
  return createEmployeeMemoryRecord(
    context,
    memory,
    undefined,
    { summary: pair.summary, details: pair.details },
    mapPersonalMemory,
    PersonalEmployeeMemorySchema,
  );
}

const ManagedMemoryWriteSchema = EmployeeMemoryRowSchema.extend({
  details: PersonalMemoryDetailsSchema,
  counts: EmployeeMemoryCountsSchema,
}).refine((row) => row.hasDetails === (row.details !== null));
async function mapManagedMemory(
  row: MemoryRow,
  tx: TransactionSql,
  scope: EmployeeMemoryScope,
) {
  return {
    ...mapEmployeeMemoryRecord(row),
    counts: await employeeMemoryCounts(tx, scope),
  };
}

export async function createManagedEmployeeMemory(
  context: RequestContext,
  input: unknown,
) {
  const pair = CreatePersonalEmployeeMemoryInputSchema.parse(input);
  const memory = MemoryWriteSourceSchema.parse({
    workspaceId: pair.workspaceId,
    instanceId: pair.instanceId,
    idempotencyKey: pair.idempotencyKey,
    content: pair.summary,
    sourceType: 'user',
  });
  return createEmployeeMemoryRecord(
    context,
    memory,
    undefined,
    { summary: pair.summary, details: pair.details },
    mapManagedMemory,
    ManagedMemoryWriteSchema,
  );
}

async function createEmployeeMemoryRecord<
  T extends { id: string; revision: number },
>(
  context: RequestContext,
  memory: z.infer<typeof MemoryWriteSourceSchema>,
  executionContext: ExecutionContext | undefined,
  pair: PersonalMemoryPair,
  map: (
    row: MemoryRow,
    tx: TransactionSql,
    scope: EmployeeMemoryScope,
  ) => T | Promise<T>,
  responseSchema: z.ZodType<T>,
  candidateOperationKey?: string,
) {
  const workspaceId = await resolveWorkspaceId(context, memory.workspaceId);
  return employeeAccessTransaction(getDatabase(), async (tx) => {
    let identity: EmployeeMemoryIdentity = context;
    if (executionContext) {
      if (
        memory.sourceType !== 'message' ||
        !memory.sourceId ||
        executionContext.organizationId !== context.organizationId ||
        executionContext.workspaceId !== workspaceId ||
        executionContext.delegatedBy.type !== 'user' ||
        executionContext.delegatedBy.id !== requireUser(context) ||
        executionContext.policySnapshot.subjectId !== requireUser(context)
      )
        throw new DataAccessError('authorization_denied');
      await assertEmployeeChatHumanSource(
        { context: executionContext, userMessageId: memory.sourceId },
        tx,
      );
      // A Worker Run ID is not a browser authentication-session ID.
      identity = {
        actor: context.actor,
        organizationId: context.organizationId,
        workspaceId,
        requestId: context.requestId,
        memberships: context.memberships,
      };
    }
    // Only stored Session identity can bind a message/checkpoint proposal.
    // The existing Worker HumanSource gate remains the authority for tool calls.
    const source =
      memory.sourceId && ['message', 'checkpoint'].includes(memory.sourceType)
        ? (
            await tx<{ session_id: string; instance_id: string }[]>`
          select s.id session_id,coalesce(s.employee_instance_id,s.employee_assignment_id) instance_id
          from allrice_chat_sessions s
          where s.organization_id=${context.organizationId} and s.workspace_id=${workspaceId}
            and s.owner_id=${requireUser(context)} and s.archived_at is null
            and ((${memory.sourceType}='message' and exists(select 1 from allrice_messages m
              where m.id=${memory.sourceId} and m.session_id=s.id and m.organization_id=s.organization_id
                and m.workspace_id=s.workspace_id and m.owner_id=s.owner_id))
              or (${memory.sourceType}='checkpoint' and exists(select 1 from allrice_context_checkpoints cp
                where cp.id=${memory.sourceId} and cp.session_id=s.id and cp.organization_id=s.organization_id
                  and cp.workspace_id=s.workspace_id and cp.owner_id=s.owner_id)))`
          )[0]
        : undefined;
    if (['message', 'checkpoint'].includes(memory.sourceType) && !source)
      throw new DataAccessError('authorization_denied');
    const instanceId = source?.instance_id ?? memory.instanceId;
    if (!instanceId || (memory.instanceId && memory.instanceId !== instanceId))
      throw new DataAccessError('authorization_denied');
    const scope = await employeeMemoryScope(
      identity,
      workspaceId,
      instanceId,
      tx,
      true,
    );
    if (memory.employeeId && memory.employeeId !== scope.employeeId)
      throw new DataAccessError('authorization_denied');
    const lifecycleState = executionContext
      ? 'candidate'
      : memory.lifecycleState;
    const trust = initialMemoryTrust(memory.sourceType);
    if (source) {
      const [session] = await tx`select id from allrice_chat_sessions
        where id=${source.session_id} and owner_id=${scope.ownerId} and organization_id=${scope.organizationId}
          and workspace_id=${workspaceId} and coalesce(employee_instance_id,employee_assignment_id)=${scope.instanceId}
          and archived_at is null for share`;
      if (!session) throw new DataAccessError('authorization_denied');
    }
    const [candidateSource] =
      await tx`select er.run_id from allrice_employee_runs er
      where er.organization_id=${context.organizationId} and er.workspace_id=${workspaceId} and er.method_authoring
        and ((${memory.sourceType}='message' and ${memory.sourceId}::uuid in (er.user_message_id,er.assistant_message_id))
          or (${memory.sourceType}='checkpoint' and exists(select 1 from allrice_context_checkpoints cp
            where cp.id=${memory.sourceId}::uuid and cp.covered_through_message_id in (er.user_message_id,er.assistant_message_id)))) limit 1`;
    if (
      candidateSource ||
      (memory.sourceType === 'user' && memory.sourceId !== null)
    )
      throw new DataAccessError('authorization_denied');
    await lockEmployeeMemoryOrder(tx, scope);
    if (source) {
      await lockMemorySource(tx, scope, memory.sourceType, memory.sourceId);
    }
    const key =
      candidateOperationKey ??
      (source
        ? `source:${memory.sourceType}:${memory.sourceId}:${memoryPairDigest(pair)}`
        : memory.idempotencyKey);
    if (!key) throw new DataAccessError('authorization_denied');
    return memoryOperation(
      tx,
      scope,
      'create',
      key,
      {
        ...memory,
        instanceId,
        lifecycleState,
        version: 2,
        pair,
      },
      async () => {
        // Deleting another identity is not source withdrawal. New proposals stay
        // pending; memoryOperation still rejects any deleted identity's old receipt.
        if (source && lifecycleState !== 'candidate') {
          const [discarded] = await tx`select id from allrice_memories
            where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
              and owner_id=${scope.ownerId} and instance_id=${scope.instanceId}
              and source_type=${memory.sourceType} and source_id=${memory.sourceId}
              and archived_at is not null limit 1`;
          if (discarded) throw new EmployeeMemoryConflict();
        }
        const row = await insertEmployeeMemoryPair(tx, context, scope, pair, {
          sourceType: memory.sourceType,
          sourceId: memory.sourceId,
          sourceLabel: memory.sourceLabel,
          trust,
          confidence: memory.confidence,
          lifecycleState,
          memoryClass: memory.memoryClass,
        });
        return map(row, tx, scope);
      },
      responseSchema,
    );
  });
}

async function lockPersonalMemory(
  tx: TransactionSql,
  scope: EmployeeMemoryScope,
  memoryId: string,
) {
  const [row] = await tx<MemoryRow[]>`select m.* from allrice_memories m
    where m.id=${memoryId} and ${ordinaryMemoryPredicate(tx, scope)} and m.archived_at is null for update`;
  if (!row) throw new DataAccessError('not_found');
  return row;
}

async function lockPersonalMemorySource(
  tx: TransactionSql,
  scope: EmployeeMemoryScope,
  memoryId: string,
) {
  const [origin] = await tx<
    { source_type: string; source_id: string | null }[]
  >`
    select source_type,source_id from allrice_memories m where m.id=${memoryId} and ${ordinaryMemoryPredicate(tx, scope)}`;
  if (origin)
    await lockMemorySource(tx, scope, origin.source_type, origin.source_id);
}

/** Only the pending-to-active transition rechecks its real, known source. A
 * different record's deletion is no withdrawal of this record or its resource. */
async function assertPendingMemorySource(
  tx: TransactionSql,
  context: RequestContext,
  scope: EmployeeMemoryScope,
  current: MemoryRow,
  nativeSource: Awaited<ReturnType<typeof preparePendingNativeMemorySource>>,
) {
  if (
    await requirePendingNativeMemorySource(
      tx,
      context,
      scope,
      current,
      nativeSource,
    )
  )
    return;
  if (['message', 'checkpoint'].includes(current.source_type)) {
    await requireLegacyMemorySessionSource(tx, scope, current);
  } else if (current.source_type === 'file') {
    if (!current.source_id) throw new DataAccessError('not_found');
    await tx`select id from allrice_storage_objects where id=${current.source_id} and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId} for share`;
    const file = await getStoredFile(
      { ...context, workspaceId: scope.workspaceId },
      current.source_id,
      tx,
    );
    if (file.object.workspaceId !== scope.workspaceId)
      throw new DataAccessError('authorization_denied');
  } else if (
    (current.source_type === 'user' && current.source_id !== null) ||
    (['tool', 'connector'].includes(current.source_type) && !current.source_id)
  ) {
    throw new DataAccessError('authorization_denied');
  }
  // Ordinary tool/connector keep their existing owner-confirmation contract.
  // Their opaque source UUID is not external-resource authority or a C receipt.
}

/** Complete pair editing; saving a pending record also confirms it atomically. */
export async function correctPersonalEmployeeMemory(
  context: RequestContext,
  workspaceIdInput: string,
  memoryIdInput: string,
  input: unknown,
) {
  const correction = CorrectPersonalEmployeeMemoryInputSchema.parse(input);
  return correctEmployeeMemoryRecord(
    context,
    workspaceIdInput,
    memoryIdInput,
    correction,
    mapPersonalMemory,
    PersonalEmployeeMemorySchema,
  );
}

export async function correctManagedEmployeeMemory(
  context: RequestContext,
  workspaceId: string,
  memoryId: string,
  input: unknown,
) {
  return correctEmployeeMemoryRecord(
    context,
    workspaceId,
    memoryId,
    CorrectPersonalEmployeeMemoryInputSchema.parse(input),
    mapManagedMemory,
    ManagedMemoryWriteSchema,
  );
}

async function correctEmployeeMemoryRecord<
  T extends { id: string; revision: number },
>(
  context: RequestContext,
  workspaceIdInput: string,
  memoryIdInput: string,
  correction: z.infer<typeof CorrectPersonalEmployeeMemoryInputSchema>,
  map: (
    row: MemoryRow,
    tx: TransactionSql,
    scope: EmployeeMemoryScope,
  ) => T | Promise<T>,
  responseSchema: z.ZodType<T>,
) {
  const workspaceId = await resolveWorkspaceId(context, workspaceIdInput);
  const memoryId = UuidSchema.parse(memoryIdInput);
  return employeeAccessTransaction(getDatabase(), async (tx) => {
    const scope = await employeeMemoryScope(
      context,
      workspaceId,
      correction.instanceId,
      tx,
      true,
    );
    const [origin] = await tx<
      MemoryRow[]
    >`select m.* from allrice_memories m where m.id=${memoryId} and ${ordinaryMemoryPredicate(tx, scope)} and m.archived_at is null`;
    const currentNative =
      origin?.lifecycle_state === 'durable' &&
      origin.trust_level === 'derived' &&
      String(origin.metadata?.memoryWriteVersion) === '3' &&
      nativeMemorySource(origin.metadata, true);
    const [archivedSource] = currentNative
      ? await tx<{ archived: boolean }[]>`
          select archived_at is not null as archived from allrice_chat_sessions
          where id=${currentNative.threadId} and organization_id=${scope.organizationId}
            and workspace_id=${scope.workspaceId} and owner_id=${scope.ownerId}
            and coalesce(employee_instance_id,employee_assignment_id)=${scope.instanceId}`
      : [];
    if (origin && archivedSource?.archived) {
      const candidate = {
        ...origin,
        metadata: origin.metadata,
        native_source: true,
      };
      const proof = await qualifyMemoryOrigins(tx, scope, [candidate], {
        qualify: residentNativeSourceQualifier(tx, scope, true),
        sourceMode: 'resident',
      });
      if (!proof.permitted(candidate))
        throw new DataAccessError('authorization_denied');
    } else if (
      origin &&
      (origin.lifecycle_state !== 'durable' ||
        origin.trust_level !== 'user_confirmed')
    ) {
      const nativeSource = await preparePendingNativeMemorySource(
        tx,
        context,
        scope,
        memoryId,
      );
      await assertPendingMemorySource(tx, context, scope, origin, nativeSource);
    }
    await lockEmployeeMemoryOrder(tx, scope);
    await lockPersonalMemorySource(tx, scope, memoryId);
    return memoryOperation(
      tx,
      scope,
      'correct',
      correction.idempotencyKey,
      {
        memoryId,
        ...correction,
        version: 2,
      },
      async () => {
        const current = await lockPersonalMemory(tx, scope, memoryId);
        assertMemoryPairRevision(current, correction);
        const pair = {
          summary: correction.summary,
          details: correction.details,
        };
        if (
          current.lifecycle_state !== 'durable' ||
          current.trust_level !== 'user_confirmed'
        ) {
          if (
            !origin ||
            origin.revision !== current.revision ||
            origin.source_type !== current.source_type ||
            origin.source_id !== current.source_id ||
            JSON.stringify(origin.metadata) !== JSON.stringify(current.metadata)
          )
            throw new EmployeeMemoryConflict();
        }
        const [row] = await tx<MemoryRow[]>`update allrice_memories
        set content=${memoryPairContent(pair)},summary=${pair.summary},details=${pair.details},revision=revision+1,trust_level='user_confirmed',
          confidence=${1},lifecycle_state='durable',source_label='用户更正',
          expires_at=null,last_verified_at=now(),updated_at=now()
        -- Check the stored expiry at the write.
        where id=${memoryId} and (expires_at is null or expires_at>clock_timestamp()) returning *`;
        if (!row) throw new EmployeeMemoryContractChanged();
        await insertMemoryRevision(tx, context, row, correction.reason);
        await audit(
          {
            context,
            workspaceId,
            action: 'memory.correct',
            resourceType: 'memory',
            resourceId: memoryId,
            reason: correction.reason,
          },
          tx,
        );
        return map(row, tx, scope);
      },
      responseSchema,
    );
  });
}

export async function promoteManagedEmployeeMemory(
  context: RequestContext,
  workspaceId: string,
  memoryId: string,
  input: unknown,
) {
  return promoteEmployeeMemoryRecord(
    context,
    workspaceId,
    memoryId,
    EmployeeMemoryMutationInputSchema.parse(input),
    mapManagedMemory,
    ManagedMemoryWriteSchema,
  );
}

async function promoteEmployeeMemoryRecord<
  T extends { id: string; revision: number },
>(
  context: RequestContext,
  workspaceIdInput: string,
  memoryIdInput: string,
  expected: z.infer<typeof EmployeeMemoryMutationInputSchema>,
  map: (
    row: MemoryRow,
    tx: TransactionSql,
    scope: EmployeeMemoryScope,
  ) => T | Promise<T>,
  responseSchema: z.ZodType<T>,
) {
  const workspaceId = await resolveWorkspaceId(context, workspaceIdInput);
  const memoryId = UuidSchema.parse(memoryIdInput);
  return employeeAccessTransaction(getDatabase(), async (tx) => {
    const scope = await employeeMemoryScope(
      context,
      workspaceId,
      expected.instanceId,
      tx,
      true,
    );
    const [origin] = await tx<
      MemoryRow[]
    >`select m.* from allrice_memories m where m.id=${memoryId} and ${ordinaryMemoryPredicate(tx, scope)} and m.archived_at is null`;
    const nativeSource = await preparePendingNativeMemorySource(
      tx,
      context,
      scope,
      memoryId,
    );
    if (
      origin &&
      (origin.lifecycle_state !== 'durable' ||
        origin.trust_level !== 'user_confirmed')
    )
      await assertPendingMemorySource(tx, context, scope, origin, nativeSource);
    await lockEmployeeMemoryOrder(tx, scope);
    await lockPersonalMemorySource(tx, scope, memoryId);
    return memoryOperation(
      tx,
      scope,
      'promote',
      expected.idempotencyKey,
      {
        memoryId,
        ...expected,
        version: 2,
      },
      async () => {
        const current = await lockPersonalMemory(tx, scope, memoryId);
        assertMemoryPairRevision(current, expected);
        const [eligible] =
          await tx`select id from allrice_memories where id=${memoryId}
          and (expires_at is null or expires_at>clock_timestamp())`;
        if (!eligible) throw new EmployeeMemoryContractChanged();
        if (
          current.lifecycle_state === 'durable' &&
          current.trust_level === 'user_confirmed'
        )
          return map(current, tx, scope);
        if (
          !origin ||
          origin.revision !== current.revision ||
          origin.source_type !== current.source_type ||
          origin.source_id !== current.source_id ||
          JSON.stringify(origin.metadata) !== JSON.stringify(current.metadata)
        )
          throw new EmployeeMemoryConflict();
        const [row] = await tx<MemoryRow[]>`update allrice_memories
          set lifecycle_state='durable',revision=revision+1,trust_level='user_confirmed',expires_at=null,
            confidence=greatest(confidence,0.8),source_label=${`${current.source_label} · 用户确认`},
            last_verified_at=now(),updated_at=now()
          where id=${memoryId} and (expires_at is null or expires_at>clock_timestamp()) returning *`;
        if (!row) throw new EmployeeMemoryContractChanged();
        await insertMemoryRevision(
          tx,
          context,
          row,
          'candidate promoted by user',
        );
        await audit(
          {
            context,
            workspaceId,
            action: 'memory.promote',
            resourceType: 'memory',
            resourceId: memoryId,
            reason: 'candidate_promoted_by_owner',
          },
          tx,
        );
        return map(row, tx, scope);
      },
      responseSchema,
    );
  });
}

export async function createCheckpointMemoryCandidate(
  context: RequestContext,
  input: unknown,
) {
  const candidate =
    CreateCheckpointPersonalMemoryCandidateInputSchema.parse(input);
  const workspaceId = await resolveWorkspaceId(context, candidate.workspaceId);
  const sql = getDatabase();
  const sessions = await sql<{ id: string }[]>`
    select s.id
    from allrice_chat_sessions s
    join allrice_employee_assignments assignment
      on assignment.id = s.employee_assignment_id
     and assignment.organization_id = s.organization_id
     and assignment.workspace_id = s.workspace_id
    where s.id = ${candidate.sessionId}
      and s.organization_id = ${context.organizationId}
      and s.workspace_id = ${workspaceId}
      and s.owner_id = ${requireUser(context)}
      and s.archived_at is null
      and assignment.employee_id = ${candidate.employeeId}
      and assignment.active
  `;
  if (!sessions[0]) throw new DataAccessError('authorization_denied');
  const checkpoints = await sql<{ id: string }[]>`
    select id from allrice_context_checkpoints
    where id = ${candidate.checkpointId}
      and organization_id = ${context.organizationId}
      and workspace_id = ${workspaceId}
      and session_id = ${candidate.sessionId}
      and owner_id = ${requireUser(context)}
  `;
  if (!checkpoints[0]) throw new DataAccessError('authorization_denied');
  const memory = MemoryWriteSourceSchema.parse({
    workspaceId,
    employeeId: candidate.employeeId,
    content: candidate.summary,
    sourceType: 'checkpoint',
    sourceId: candidate.checkpointId,
    sourceLabel: candidate.sourceLabel,
    lifecycleState: 'candidate',
    memoryClass: 'work_note',
    confidence: 0.7,
  });
  return createEmployeeMemoryRecord(
    context,
    memory,
    undefined,
    { summary: candidate.summary, details: candidate.details },
    mapMemory,
    candidateReceiptForPair(candidate),
    `candidate:checkpoint:${candidate.idempotencyKey}`,
  );
}

/** Archive an ordinary V2 record with current scope and pair CAS. */
export async function deleteManagedEmployeeMemory(
  context: RequestContext,
  workspaceId: string,
  memoryId: string,
  input: unknown,
) {
  workspaceId = await resolveWorkspaceId(context, workspaceId);
  memoryId = UuidSchema.parse(memoryId);
  const expected = EmployeeMemoryMutationInputSchema.parse(input);
  await employeeAccessTransaction(getDatabase(), async (tx) => {
    const scope = await employeeMemoryScope(
      context,
      workspaceId,
      expected.instanceId,
      tx,
      true,
    );
    await lockEmployeeMemoryOrder(tx, scope);
    await lockPersonalMemorySource(tx, scope, memoryId);
    await memoryOperation(
      tx,
      scope,
      'archive',
      expected.idempotencyKey,
      { memoryId, ...expected },
      async () => {
        const current = await lockPersonalMemory(tx, scope, memoryId);
        assertMemoryPairRevision(current, expected);
        const [row] = await tx<MemoryRow[]>`update allrice_memories
        set archived_at=statement_timestamp(),updated_at=statement_timestamp(),revision=revision+1 where id=${memoryId} returning *`;
        if (!row) throw new Error('memory archival failed');
        await insertMemoryRevision(tx, context, row, 'archived by owner');
        await audit(
          {
            context,
            workspaceId,
            action: 'memory.delete',
            resourceType: 'memory',
            resourceId: memoryId,
            reason: 'resource_owner',
          },
          tx,
        );
        return mapPersonalMemory(row);
      },
      PersonalEmployeeMemorySchema,
    );
  });
}

export async function getEmployeeWorkspace(
  context: RequestContext,
  requestedWorkspaceId?: string,
) {
  const workspaceId = await resolveWorkspaceId(context, requestedWorkspaceId);
  const assignment = await ensureDefaultEmployee(context, requestedWorkspaceId);
  const { listEmployeeHub } = await import('../employees/employeehub.ts');
  const employeeHub = await listEmployeeHub(context, workspaceId);
  const sessions = await listChatSessions(context, workspaceId, {
    includeArchived: true,
  });
  // Published employee manifests stay immutable. New Runs inherit the current
  // platform model, so the employee's public details must read that same policy.
  const currentModelPolicy = await platformEmployeeModelPolicy();
  const assignedEmployeeIds = [
    ...new Set(employeeHub.assignments.map((item) => item.employeeId)),
  ];
  const sessionIds = sessions.sessions.map((session) => session.id);
  const sql = getDatabase();
  const employeeSkillRows =
    assignedEmployeeIds.length === 0
      ? []
      : await sql<
          {
            employee_id: string;
            id: string;
            name: string;
            description: string;
          }[]
        >`
          select binding.employee_id, skill.id, skill.name, skill.description
          from allrice_employee_dsh_skill_bindings binding
          join allrice_dsh_skills skill
            on skill.organization_id = binding.organization_id
           and skill.workspace_id = binding.workspace_id
           and skill.id = binding.skill_id
          where binding.organization_id = ${context.organizationId}
            and binding.workspace_id = ${workspaceId}
            and binding.employee_id in ${sql(assignedEmployeeIds)}
            and binding.enabled and skill.enabled
          order by binding.employee_id, skill.name, skill.id
        `;
  const skillsByEmployee = new Map<
    string,
    Array<{ id: string; name: string; description: string }>
  >();
  for (const skill of employeeSkillRows) {
    const skills = skillsByEmployee.get(skill.employee_id) ?? [];
    skills.push({
      id: skill.id,
      name: skill.name,
      description: skill.description,
    });
    skillsByEmployee.set(skill.employee_id, skills);
  }
  const modelRows =
    sessionIds.length === 0
      ? []
      : await sql<{ session_id: string; snapshot: unknown }[]>`
          select session_id, snapshot
          from allrice_session_model_snapshots
          where organization_id = ${context.organizationId}
            and workspace_id = ${workspaceId}
            and session_id in ${sql(sessionIds)}
        `;
  // Preserve the existing frozen employee-name projection. Activity itself is
  // already the single authorized-page projection returned by listChatSessions.
  const sidebarRows = sessionIds.length
    ? await sql<{ session_id: string; employee_name: string | null }[]>`
    select s.id session_id,v.manifest->>'name' employee_name from allrice_chat_sessions s
    join allrice_employee_versions v on v.id=s.employee_version_id
      and v.organization_id=s.organization_id and v.workspace_id=s.workspace_id
    where s.organization_id=${context.organizationId} and s.workspace_id=${workspaceId}
      and s.id in ${sql(sessionIds)}`
    : [];
  const sidebarById = new Map(sidebarRows.map((row) => [row.session_id, row]));
  const cachedModels = new Map(
    modelRows.map((row) => [row.session_id, row.snapshot]),
  );
  const publishedModels = new Map(
    employeeHub.assignments.map((employee) => {
      // EmployeeHub has already validated and redacted these manifests. Do not
      // reparse the public projection as a credential-bearing runtime manifest.
      const manifest = employee.currentVersion.manifest;
      return [
        employee.currentVersion.id,
        manifest.schemaVersion === 2 &&
        manifest.runtimePackage &&
        manifest.provider.provider === 'dsh'
          ? {
              provider: manifest.provider.route,
              model: manifest.provider.model,
              reasoningEffort: manifest.provider.reasoningEffort,
            }
          : null,
      ];
    }),
  );
  const sessionModels = sessions.sessions.flatMap((session) => {
    const parsed = SessionModelSnapshotSchema.safeParse(
      cachedModels.get(session.id),
    );
    const snapshot =
      publishedModels.get(session.employeeVersionId) ??
      (parsed.success ? parsed.data : null);
    if (!snapshot) return [];
    return [
      {
        sessionId: session.id,
        // Legacy snapshots are readable, but the public SaaS runtime is DSH.
        harness: 'dsh' as const,
        provider:
          snapshot.provider === 'codex' ? 'openai-codex' : snapshot.provider,
        model: snapshot.model,
        reasoningEffort: snapshot.reasoningEffort,
      },
    ];
  });
  return {
    organizationId: context.organizationId,
    workspaceId: workspaceId,
    employee: assignment,
    canAdminister: employeeHub.canAdminister,
    employees: employeeHub.assignments,
    employeeProfiles: employeeHub.assignments.map((item) => {
      const manifest = item.currentVersion.manifest;
      const identity =
        manifest.schemaVersion === 2
          ? manifest.identity
          : {
              role: manifest.partnerProfile.role,
              mission: manifest.partnerProfile.mission,
              workStyle: manifest.description,
              behaviorRules: [] as string[],
              safetyBoundaries: [] as string[],
            };
      return {
        assignmentId: item.id,
        employeeId: item.employeeId,
        name: manifest.name,
        description: manifest.description,
        appearance:
          manifest.schemaVersion === 2 ? manifest.appearance : undefined,
        identity,
        skills: skillsByEmployee.get(item.employeeId) ?? [],
        model: {
          harness: 'dsh' as const,
          provider: currentModelPolicy.provider,
          model: currentModelPolicy.model,
          reasoningEffort: currentModelPolicy.reasoningEffort,
        },
      };
    }),
    sessions: sessions.sessions.map((session) => {
      const row = sidebarById.get(session.id);
      return {
        ...session,
        employeeName: row?.employee_name ?? undefined,
      };
    }),
    sessionModels,
  };
}

/** Shared workspace accounting, visible to its members; no implicit tenant cap. */
export async function getWorkspaceStorageUsage(
  context: RequestContext,
  workspaceIdInput: string,
) {
  const workspaceId = await resolveWorkspaceId(context, workspaceIdInput);
  const sql = getDatabase();
  const [usage] = await sql<
    { used_bytes: string; limit_bytes: string | null }[]
  >`
    select coalesce((select sum(size_bytes) from allrice_storage_objects
      where organization_id=w.organization_id and workspace_id=w.id and state<>'deleted'),0)::text as used_bytes,
      q.limit_bytes::text as limit_bytes
    from allrice_workspaces w left join allrice_storage_quotas q on q.organization_id=w.organization_id and q.workspace_id=w.id
    where w.id=${workspaceId} and w.organization_id=${context.organizationId} and w.archived_at is null`;
  if (!usage) throw new DataAccessError('not_found');
  return {
    workspaceId,
    usedBytes: Number(usage.used_bytes),
    limitBytes: usage.limit_bytes === null ? null : Number(usage.limit_bytes),
  };
}
