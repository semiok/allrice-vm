import {
  notifyNativeRosterInsert,
  notifyNativeRosterInserts,
} from './native-roster-notification.ts';
import { brandMediaTools, type BrandMediaInvocation } from '@allrice/contracts';
import {
  freezeEmployeeMemoryIndexV2,
  freezeEmployeePersonaDocuments,
  assertFrozenEmployeePersona,
} from './employee-documents.ts';
import { captureNativeWebRosterChange } from './native-web-capacity.ts';
import { isBaseRiceInstance } from './employee-instance-policy.ts';
import { freezeConnectedLocalToolNames } from './local-tool-qualification.ts';
import { readChatNativeRootOrigin } from '../conversation/native-session-binding.ts';
import {
  freezePersonalSkills,
  freezePersonalSkillsInTransaction,
  assertFrozenPersonalSkills,
} from './personal-skills.ts';
import {
  cancelEmployeeAccessRuns,
  employeeAccessTransaction,
} from './employee-access-cancellation.ts';
import { assertSessionReferencesReadable } from '../workspace/session-references.ts';
import { assertEmployeeRunExecutionBinding } from '../conversation/current-execution-binding.ts';
import { readEmployeeOrganizationContext } from './organization-context.ts';
import { projectEmployeeTaskSuggestions } from './task-suggestions.ts';
import { freezeManagedPythonBinding } from './managed-python-binding.ts';
import { freezeManagedPdfBinding } from './managed-pdf-binding.ts';
import {
  isPlatformAdmin,
  requireCurrentPlatformAdmin,
  requirePlatformAdmin,
} from '../platform-authority.ts';
import { runtimeFeatureEnabled } from '@allrice/contracts';
import { randomUUID } from 'node:crypto';
import type { TransactionSql } from 'postgres';

import {
  AssignEmployeeVersionInputSchema,
  allRiceToolManifest,
  withEmployeeCustomizationTools,
  freezeReferenceToolNames,
  freezeMemoryIndexToolNames,
  withoutTaskMemoryTools,
  CreateEmployeeInputSchema,
  DshNativeSkillSnapshotSchema,
  EmployeeAdminDirectoryEntrySchema,
  EmployeeAdminMemberSchema,
  EmployeeExecutionSnapshotSchema,
  EmployeeHubAssignmentSchema,
  EmployeeManifestSchema,
  EmployeePromptSnapshotSchema,
  type EmployeePersonaTask,
  EmployeeRuntimePolicySchema,
  EmployeeUserProfileSchema,
  EmployeeUserProfilePolicySchema,
  EmployeeVersionSnapshotSchema,
  FrozenEmployeeSkillBindingSchema,
  HarnessExecutionSnapshotSchema,
  ManageEmployeeAssignmentsInputSchema,
  modelProviderRuntimeSupported,
  PublishEmployeeVersionInputSchema,
  SetDefaultEmployeeInputSchema,
  UpdateEmployeeStatusInputSchema,
  UuidSchema,
  type EmployeeManifest,
  type EmployeeExecutionSnapshot,
  type RequestContext,
  type SkillCapability,
  type StorageObjectSchema,
  type RunMemoryContextV2State,
} from '@allrice/contracts';

import { DataAccessError } from '../data.ts';
import {
  frozenPackageSkills,
  validateHistoricalFrozenSkill,
} from '../skill-bundles.ts';
import {
  freezeEmployeeBaseSkills,
  assertFrozenBaseSkillCatalog,
} from './employee-base-skills.ts';
import { createEmployeeMcpBindingStore } from '../mcp-employee-bindings.ts';
import {
  createLocalMcpStore,
  localMcpEnabled,
} from '../local-mcp-connections.ts';
import {
  resolveEmployeeCapabilitiesForRun,
  synchronizeEmployeeSkillBindings,
} from '../capabilities/capability-registry.ts';
import {
  applyEmployeeUserProfilePolicy,
  employeeManifest,
  employeeManifestChecksum,
  riceEmployeeKey,
} from './employee-config.ts';
import { getDatabase } from '../core/client.ts';
import { freezeSessionModelSnapshot } from '../providers/model-pool.ts';
import { freezeTaskRuntimePolicy } from '../task-runtime-policy.ts';
import { freezeSandboxExecutionPolicy } from '../sandbox-execution-policy.ts';
import { freezeNativePreferences } from '../user-preferences.ts';
import { qualifyConversationProjectTools } from '../workspace/conversation-capabilities.ts';
import {
  ensureDefaultEmployee,
  resolveWorkspaceId,
} from '../workspace/service.ts';

interface EmployeeVersionRow {
  id: string;
  employee_id: string;
  version: number;
  name: string;
  description: string;
  model: string;
  system_prompt: string;
  capabilities: unknown;
  manifest: unknown;
  provider_snapshot: unknown;
  skill_version_ids: unknown;
  config_checksum: string;
  published_at: Date;
}

interface EmployeeAssignmentRow extends EmployeeVersionRow {
  assignment_id: string;
  employee_key: string;
  user_id: string;
  organization_id: string;
  workspace_id: string;
  is_default: boolean;
  active: boolean;
  assigned_by: string | null;
  assigned_at: Date;
}

interface EmployeeDirectoryRow extends EmployeeVersionRow {
  employee_key: string;
  status: 'active' | 'archived';
  assigned_user_ids: string[];
}

const skillGatedCapabilities = new Set<SkillCapability>([
  'network:outbound',
  'storage:write',
  'secret:use',
]);

const nativeSkillToolCapabilities: Readonly<Record<string, SkillCapability>> = {
  'workspace.reconciliation.export': 'storage:write',
  'cloud.process.execute': 'storage:write',
  'python.execute': 'storage:write',
  'cloud.mcp.call': 'secret:use',
  'local.mcp.discover': 'secret:use',
  'local.mcp.call': 'secret:use',
  'workspace.skill.read': 'storage:read',
  'workspace.document.read': 'storage:read',
  'web.search': 'network:outbound',
  'web.fetch': 'network:outbound',
  'browser.run': 'network:outbound',
  'wechat.article.search': 'network:outbound',
  'wechat.article.read': 'network:outbound',
  'market.quote': 'network:outbound',
  'market.history': 'network:outbound',
  'workspace.memory.remember': 'storage:write',
  'workspace.export.create': 'storage:write',
  'local.fs.list': 'storage:read',
  'local.fs.search': 'storage:read',
  'local.fs.read': 'storage:read',
  'local.file.inspect': 'storage:read',
  'local.file.import': 'storage:write',
  'local.file.save': 'storage:write',
  'local.file.open': 'storage:write',
  'local.file.reveal': 'storage:write',
  'local.fs.write': 'storage:write',
  'local.fs.mkdir': 'storage:write',
  'local.git.status': 'storage:read',
  'local.git.diff': 'storage:read',
};

export function nativeSkillCapabilityGrants(
  requiredToolRefs: readonly string[],
) {
  return [
    ...new Set(
      requiredToolRefs.flatMap((tool) => {
        const capability = nativeSkillToolCapabilities[tool];
        return capability ? [capability] : [];
      }),
    ),
  ];
}

export function resolveEmployeeCapabilities(
  employeeCapabilities: SkillCapability[],
  nativeSkills: readonly { requiredToolRefs: readonly string[] }[],
  deniedCapabilities: SkillCapability[] = [],
  selectedToolNames?: readonly string[],
) {
  const denied = new Set(deniedCapabilities);
  const explicitTools = new Set(selectedToolNames ?? []);
  const nativeSkillGranted = new Set([
    // Local MCP runs inside the granted device workspace. Its executor needs
    // write capability; the tool allowlist still limits which tools can use it.
    ...(explicitTools.has('local.mcp.call') ||
    explicitTools.has('local.mcp.discover')
      ? ['storage:write' as const]
      : []),
    ...nativeSkills.flatMap((skill) =>
      nativeSkillCapabilityGrants(skill.requiredToolRefs),
    ),
    ...allRiceToolManifest
      // MCP credential capability is activated below from actual tenant
      // connections; selecting a tool cannot create a credential binding.
      .filter(
        (tool) =>
          explicitTools.has(tool.canonicalName) &&
          !brandMediaTools.some(
            (moduleTool) => moduleTool.canonicalName === tool.canonicalName,
          ) &&
          tool.capability !== 'secret:use',
      )
      .map((tool) => tool.capability),
  ]);
  return employeeCapabilities.filter(
    (capability) =>
      !denied.has(capability) &&
      (!skillGatedCapabilities.has(capability) ||
        nativeSkillGranted.has(capability)),
  );
}

export interface EmployeeRunBinding {
  memoryContextStateV2?: RunMemoryContextV2State;
  employeeAssignmentId: string;
  employeeVersionId: string;
  sessionId: string;
  userMessageId: string;
  assistantMessageId: string;
  providerSnapshot: ReturnType<typeof HarnessExecutionSnapshotSchema.parse>;
  skillVersionIds: string[];
  /** Legacy immutable run evidence; DSH-native authorization does not read it. */
  skillBindings: ReturnType<typeof FrozenEmployeeSkillBindingSchema.parse>[];
  nativeSkills: ReturnType<typeof DshNativeSkillSnapshotSchema.parse>[];
  executionSnapshot: Omit<
    Extract<EmployeeExecutionSnapshot, { schemaVersion: 2 }>,
    'tenantContext' | 'createdAt'
  >;
  promptSnapshot: {
    employeeDocuments?: ReturnType<
      typeof EmployeePromptSnapshotSchema.parse
    >['employeeDocuments'];
    referenceSelections?: ReturnType<
      typeof EmployeePromptSnapshotSchema.parse
    >['referenceSelections'];
    companyAssets?: ReturnType<
      typeof EmployeePromptSnapshotSchema.parse
    >['companyAssets'];
    sessionReferences?: ReturnType<
      typeof EmployeePromptSnapshotSchema.parse
    >['sessionReferences'];
    systemPrompt: string;
    personalIdentity?: ReturnType<
      typeof EmployeePromptSnapshotSchema.parse
    >['personalIdentity'];
    organizationContext?: ReturnType<
      typeof EmployeePromptSnapshotSchema.parse
    >['organizationContext'];
    conversation: { role: string; text: string }[];
    memories: { id: string; content: string }[];
    userRequest: string;
    imageAttachments?: ReturnType<
      typeof EmployeePromptSnapshotSchema.parse
    >['imageAttachments'];
  };
}

export class EmployeeHubError extends Error {
  constructor(
    public readonly code:
      | 'not_found'
      | 'version_conflict'
      | 'skill_not_installed'
      | 'provider_invalid'
      | 'default_protected'
      | 'assignment_invalid',
  ) {
    super(code);
  }
}

function userId(context: Pick<RequestContext, 'actor'>) {
  if (context.actor.type !== 'user') {
    throw new DataAccessError('authentication_required');
  }
  return context.actor.id;
}

export async function canAdministerEmployees(
  context: RequestContext,
  workspaceId: string,
) {
  await resolveWorkspaceId(context, workspaceId);
  return isPlatformAdmin(context);
}
async function requireEmployeeAdmin(
  context: RequestContext,
  workspaceId: string,
) {
  await resolveWorkspaceId(context, workspaceId);
  return requirePlatformAdmin(context);
}

async function recheckEmployeeAssignmentWriter(
  context: RequestContext,
  workspaceId: string,
  tx: TransactionSql,
) {
  await resolveWorkspaceId(context, workspaceId, tx);
  await requireCurrentPlatformAdmin(context, tx, false);
}

function runtimePolicy(manifest: EmployeeManifest) {
  if (manifest.schemaVersion === 2) return manifest.runtimePolicy;
  return {
    harness: 'dsh' as const,
    provider: 'openai-codex' as const,
    model: manifest.provider.model,
    reasoningEffort: manifest.provider.reasoningEffort,
    timeoutMs: 300_000,
    fallbackModels: [],
    credentialReference: 'deployment:codex-default',
    baseUrl: null,
  };
}

function capabilityBindings(manifest: EmployeeManifest) {
  return manifest.schemaVersion === 2
    ? manifest.capabilityBindings
    : {
        skillVersionIds: manifest.skillVersionIds,
        toolNames: [],
        knowledgeScopes: ['workspace' as const, 'user' as const],
        workflowIds: [],
      };
}

function legacyManifest(row: EmployeeVersionRow): EmployeeManifest {
  return EmployeeManifestSchema.parse({
    schemaVersion: 1,
    key: riceEmployeeKey,
    name: row.name,
    description: row.description || 'MET-50 同步基础员工版本（历史只读）。',
    systemPrompt: row.system_prompt,
    provider: {
      provider: 'basic',
      authMode: 'none',
      model: 'allrice/basic-assistant-v1',
      reasoningEffort: 'none',
      sandbox: 'none',
    },
    capabilities: [],
    skillVersionIds: [],
  });
}

function versionSnapshot(row: EmployeeVersionRow) {
  const parsed = EmployeeManifestSchema.safeParse(row.manifest);
  const manifest = parsed.success ? parsed.data : legacyManifest(row);
  return EmployeeVersionSnapshotSchema.parse({
    id: row.id,
    employeeId: row.employee_id,
    version: row.version,
    manifest,
    taskSuggestions: projectEmployeeTaskSuggestions(manifest),
    configChecksum: row.config_checksum,
    publishedAt: row.published_at.toISOString(),
  });
}

function publicVersionSnapshot(row: EmployeeVersionRow) {
  const snapshot = versionSnapshot(row);
  // Only the capability-filtered display projection goes to the tenant UI.
  // Stored references stay in the immutable manifest for platform governance.
  if (snapshot.manifest.schemaVersion === 2) {
    const manifest = { ...snapshot.manifest };
    delete manifest.taskSuggestions;
    return { ...snapshot, manifest };
  }
  return snapshot;
}

const privateEmployeeFields = new Set([
  'credentialReference',
  'credential_reference',
  'baseUrl',
  'base_url',
  'accessToken',
  'refreshToken',
  'apiKey',
  'secret',
]);

/**
 * EmployeeHub is a tenant surface. Provider credentials and deployment
 * endpoints are owned by the platform model pool and must never be serialized
 * into employee or workspace responses, even for a tenant administrator.
 */
export function redactEmployeeSecrets<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => redactEmployeeSecrets(item)) as T;
  }
  if (!value || typeof value !== 'object' || value instanceof Date) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !privateEmployeeFields.has(key))
      .map(([key, item]) => [key, redactEmployeeSecrets(item)]),
  ) as T;
}

type HubSql = ReturnType<typeof getDatabase> | TransactionSql;
function visibleHubAssignments(
  sql: HubSql,
  context: RequestContext,
  workspaceId: string,
) {
  return sql`
    a.organization_id = ${context.organizationId}
    and a.workspace_id = ${workspaceId}
    and a.user_id = ${userId(context)}
    and a.active
    and e.status = 'active'
    and not exists(select 1 from allrice_platform_employee_tenant_assignments d where d.organization_id=a.organization_id
      and d.workspace_id=a.workspace_id and d.tenant_employee_id=a.employee_id and not d.active)`;
}

export async function assertEmployeeHubProjection(
  context: RequestContext,
  workspaceId: string,
  ids: readonly string[],
  sql: HubSql = getDatabase(),
) {
  const [current] = await sql<{ count: number; live: boolean }[]>`
    select count(*)::integer as count, exists(
      select 1 from allrice_sessions s
      join allrice_users u on u.id=s.user_id and u.status='active'
      join allrice_organizations o on o.id=${context.organizationId} and o.archived_at is null
      join allrice_workspaces w on w.id=${workspaceId} and w.organization_id=o.id and w.archived_at is null
      where s.id=${context.sessionId} and s.user_id=${context.actor.id}
        and s.revoked_at is null and s.expires_at>clock_timestamp()
        and exists(select 1 from allrice_memberships m where m.organization_id=o.id and m.user_id=u.id
          and m.active and (m.workspace_id is null or m.workspace_id=w.id))
    ) as live
    from allrice_employee_assignments a join allrice_employees e on e.id=a.employee_id
    where ${visibleHubAssignments(sql, context, workspaceId)} and a.id=any(${sql.array([...ids])}::uuid[])`;
  if (!current?.live || current.count !== ids.length)
    throw new DataAccessError('authorization_denied');
}

export async function listEmployeeHub(
  context: RequestContext,
  workspaceIdInput?: string,
) {
  const provisioned = await ensureDefaultEmployee(context, workspaceIdInput);
  const workspaceId =
    provisioned?.workspaceId ??
    (await resolveWorkspaceId(context, workspaceIdInput));
  const sql = getDatabase();
  const readAssignments = (sql: HubSql) => sql<
    (EmployeeAssignmentRow & { general_missing: boolean })[]
  >`
    select
      a.id as assignment_id, a.user_id, a.organization_id, a.workspace_id,
      a.is_default, a.active, a.assigned_by, a.assigned_at, e.employee_key,
      (r.instance_id is null) as general_missing,
      v.*
    from allrice_employee_assignments a
    join allrice_employees e on e.id = a.employee_id
    join allrice_employee_versions v on v.id = a.employee_version_id
    left join allrice_employee_instance_revisions r on r.instance_id=a.id and r.revision=1
    where ${visibleHubAssignments(sql, context, workspaceId)}
    order by a.is_default desc, e.name, a.id
  `;
  const assignments = await readAssignments(sql);
  const { ensureGeneralEmployeeInstances, listEmployeeInstances } =
    await import('./employee-instances.ts');
  const missingGeneralIds = (
    assignments: Awaited<ReturnType<typeof readAssignments>>,
  ) =>
    assignments.flatMap((row) =>
      row.general_missing ? [row.assignment_id] : [],
    );
  async function project(
    sql: HubSql,
    assignments: Awaited<ReturnType<typeof readAssignments>>,
    instances: Awaited<ReturnType<typeof listEmployeeInstances>>,
  ) {
    const employeeIds = [...new Set(assignments.map((row) => row.employee_id))];
    const canAdminister = await isPlatformAdmin(context, sql);
    const versions =
      employeeIds.length === 0
        ? []
        : await sql<EmployeeVersionRow[]>`
            select * from allrice_employee_versions
            where organization_id = ${context.organizationId}
              and workspace_id = ${workspaceId}
              and employee_id in ${sql(employeeIds)}
            order by employee_id, version desc
          `;
    const skills = await sql<
      {
        installation_id: string;
        skill_version_id: string;
        name: string;
        version: string;
        enabled: boolean;
      }[]
    >`
      select id as installation_id, id as skill_version_id,
        name, 'native'::text as version, enabled
      from allrice_dsh_skills
      where organization_id = ${context.organizationId}
        and workspace_id = ${workspaceId}
      order by name, id
    `;
    const memoryCounts = await sql<{ employee_id: string; count: number }[]>`
      select employee_id, count(*)::integer
      from allrice_memories
      where organization_id = ${context.organizationId}
        and workspace_id = ${workspaceId}
        and employee_id is not null
        and owner_id=${userId(context)}
        and instance_id in (select i.id from allrice_employee_instances i
          join allrice_employee_assignments a on a.id=i.assignment_id
          where i.organization_id=${context.organizationId} and i.workspace_id=${workspaceId}
            and i.owner_id=${userId(context)} and i.archived_at is null and a.active)
        and summary is not null
        and archived_at is null
      group by employee_id
    `;
    const memoryCountByEmployee = new Map(
      memoryCounts.map((row) => [row.employee_id, row.count]),
    );
    const directory = canAdminister
      ? await sql<EmployeeDirectoryRow[]>`
          select distinct on (e.id)
            v.*, e.employee_key, e.status,
            coalesce((
              select array_agg(a.user_id order by a.user_id)
              from allrice_employee_assignments a
              where a.organization_id = e.organization_id
                and a.workspace_id = e.workspace_id
                and a.employee_id = e.id and a.active
            ), array[]::uuid[]) as assigned_user_ids
          from allrice_employees e
          join allrice_employee_versions v on v.employee_id = e.id
          where e.organization_id = ${context.organizationId}
            and e.workspace_id = ${workspaceId}
          order by e.id, v.version desc
        `
      : [];
    const members = canAdminister
      ? await sql<
          {
            user_id: string;
            email: string;
            display_name: string;
            role: 'admin' | 'member' | 'viewer';
          }[]
        >`
          select distinct on (u.id)
            u.id as user_id, u.email, u.display_name, m.role
          from allrice_users u
          join allrice_memberships m on m.user_id = u.id
          where m.organization_id = ${context.organizationId}
            and (m.workspace_id is null or m.workspace_id = ${workspaceId})
            and m.active and u.status = 'active'
          order by u.id,
            case m.role when 'admin' then 0 when 'member' then 1 else 2 end
        `
      : [];
    return {
      organizationId: context.organizationId,
      workspaceId,
      canAdminister,
      assignments: assignments.map((assignment) =>
        redactEmployeeSecrets(
          EmployeeHubAssignmentSchema.parse({
            id: assignment.assignment_id,
            employeeId: assignment.employee_id,
            employeeKey: assignment.employee_key,
            userId: assignment.user_id,
            organizationId: assignment.organization_id,
            workspaceId: assignment.workspace_id,
            isDefault: assignment.is_default,
            active: assignment.active,
            assignedBy: assignment.assigned_by,
            assignedAt: assignment.assigned_at.toISOString(),
            memoryCount: memoryCountByEmployee.get(assignment.employee_id) ?? 0,
            instances: instances.filter(
              (instance) => instance.assignmentId === assignment.assignment_id,
            ),
            currentVersion: publicVersionSnapshot(assignment),
            versions: versions
              .filter(
                (version) => version.employee_id === assignment.employee_id,
              )
              .map(publicVersionSnapshot),
          }),
        ),
      ),
      availableSkills: (canAdminister ? skills : []).map((skill) => ({
        installationId: skill.installation_id,
        skillVersionId: skill.skill_version_id,
        name: skill.name,
        version: skill.version,
        enabled: skill.enabled,
      })),
      directory: directory.map((entry) =>
        redactEmployeeSecrets(
          EmployeeAdminDirectoryEntrySchema.parse({
            employeeId: entry.employee_id,
            employeeKey: entry.employee_key,
            status: entry.status,
            currentVersion: publicVersionSnapshot(entry),
            assignedUserIds: entry.assigned_user_ids,
          }),
        ),
      ),
      members: members.map((member) =>
        EmployeeAdminMemberSchema.parse({
          userId: member.user_id,
          email: member.email,
          displayName: member.display_name,
          role: member.role,
        }),
      ),
    };
  }
  async function publish(
    sql: HubSql,
    hub: Awaited<ReturnType<typeof project>>,
  ) {
    await assertEmployeeHubProjection(
      context,
      workspaceId,
      hub.assignments.map(({ id }) => id),
      sql,
    );
    return hub;
  }
  if (assignments.some((assignment) => assignment.general_missing)) {
    return sql.begin(async (tx) => {
      const assignments = await readAssignments(tx);
      const missing = missingGeneralIds(assignments);
      if (missing.length) {
        await ensureGeneralEmployeeInstances(tx, missing, {
          ...context,
          workspaceId,
        });
      }
      const instances = await listEmployeeInstances(context, workspaceId, tx);
      return publish(tx, await project(tx, assignments, instances));
    });
  }
  const instances = await listEmployeeInstances(context, workspaceId, sql);
  return publish(sql, await project(sql, assignments, instances));
}

export async function createEmployee(context: RequestContext, input: unknown) {
  const creation = CreateEmployeeInputSchema.parse(input);
  const workspaceId = await resolveWorkspaceId(context, creation.workspaceId);
  const actorId = await requireEmployeeAdmin(context, workspaceId);
  const employeeKey = `employee-${randomUUID().slice(0, 8)}`;
  const manifest = employeeManifest({
    key: employeeKey,
    name: creation.name,
    description: creation.description,
    skillVersionIds: creation.skillVersionIds,
    partnerProfile: creation.partnerProfile,
    appearance: creation.appearance,
    applicableScenarios: creation.applicableScenarios,
    behaviorRules: creation.behaviorRules,
    safetyBoundaries: creation.safetyBoundaries,
  });
  const checksum = employeeManifestChecksum(manifest);
  const sql = getDatabase();
  const employeeId = await sql.begin(async (transaction) => {
    if (creation.skillVersionIds.length > 0) {
      throw new EmployeeHubError('skill_not_installed');
    }
    const checkRoster = await captureNativeWebRosterChange(
      transaction,
      {
        organizationId: context.organizationId,
        workspaceId,
        personIds: [actorId],
      },
      {
        lockBeforeRead: true,
        whenEnabled: true,
        recheckWriter: () =>
          recheckEmployeeAssignmentWriter(context, workspaceId, transaction),
      },
    );
    const employees = await transaction<{ id: string }[]>`
      insert into allrice_employees (
        organization_id, workspace_id, employee_key, name
      ) values (
        ${context.organizationId}, ${workspaceId}, ${employeeKey}, ${creation.name}
      ) returning id
    `;
    const createdId = employees[0]?.id;
    if (!createdId) throw new Error('employee creation failed');
    const versions = await transaction<{ id: string }[]>`
      insert into allrice_employee_versions (
        organization_id, workspace_id, employee_id, version, name,
        description, model, system_prompt, capabilities, manifest,
        provider_snapshot, skill_version_ids, config_checksum
      ) values (
        ${context.organizationId}, ${workspaceId}, ${createdId}, 1,
        ${manifest.name}, ${manifest.description}, ${manifest.provider.model},
        ${manifest.systemPrompt}, ${transaction.json(manifest.capabilities)},
        ${transaction.json(manifest)}, ${transaction.json(manifest.provider)},
        ${transaction.json(manifest.skillVersionIds)}, ${checksum}
      ) returning id
    `;
    const versionId = versions[0]?.id;
    if (!versionId) throw new Error('employee version creation failed');
    await transaction`
      insert into allrice_employee_assignments (
        organization_id, workspace_id, employee_id, employee_version_id,
        user_id, is_default, active, assigned_by
      ) values (
        ${context.organizationId}, ${workspaceId}, ${createdId}, ${versionId},
        ${actorId}, false, true, ${actorId}
      )
    `;
    await checkRoster({ employeeId: createdId });
    await notifyNativeRosterInsert(
      transaction,
      'allrice_employee_assignments',
      {
        organizationId: context.organizationId,
        workspaceId,
        personId: actorId,
      },
    );
    await synchronizeEmployeeSkillBindings(transaction, {
      organizationId: context.organizationId,
      workspaceId,
      employeeId: createdId,
      skillVersionIds: manifest.skillVersionIds,
      actorId,
    });
    await transaction`
      insert into allrice_audit_events (
        organization_id, workspace_id, actor_id, action, resource_type,
        resource_id, decision, reason, request_id, metadata
      ) values (
        ${context.organizationId}, ${workspaceId}, ${actorId},
        'employee.create', 'employee', ${createdId}, 'allowed',
        'admin_created_employee_definition', ${context.requestId},
        ${transaction.json({ employeeKey, skillVersionIds: manifest.skillVersionIds })}
      )
    `;
    return createdId;
  });
  const hub = await listEmployeeHub(context, workspaceId);
  const assignment = hub.assignments.find(
    (item) => item.employeeId === employeeId,
  );
  if (!assignment) throw new Error('created employee assignment missing');
  return assignment;
}

export async function publishEmployeeVersion(
  context: RequestContext,
  input: unknown,
) {
  const publication = PublishEmployeeVersionInputSchema.parse(input);
  const workspaceId = await resolveWorkspaceId(
    context,
    publication.workspaceId,
  );
  const actorId = await requireEmployeeAdmin(context, workspaceId);
  const sql = getDatabase();
  return sql.begin(async (transaction) => {
    const employees = await transaction<
      { id: string; employee_key: string; name: string }[]
    >`
      select e.id, e.employee_key, e.name
      from allrice_employees e
      where e.id = ${publication.employeeId}
        and e.organization_id = ${context.organizationId}
        and e.workspace_id = ${workspaceId}
        and e.status = 'active'
      for update
    `;
    const employee = employees[0];
    if (!employee) {
      throw new EmployeeHubError('not_found');
    }
    const selectedSkillRows = (publication.skillVersionIds ?? []).map(
      (skillVersionId) => ({ skill_version_id: skillVersionId }),
    );
    const skillVersionIds = [
      ...new Set(selectedSkillRows.map((row) => row.skill_version_id)),
    ].sort();
    if (skillVersionIds.length > 0) {
      throw new EmployeeHubError('skill_not_installed');
    }
    const current = await transaction<{ manifest: unknown }[]>`
      select manifest from allrice_employee_versions
      where employee_id = ${employee.id}
      order by version desc
      limit 1
    `;
    const currentManifest = EmployeeManifestSchema.safeParse(
      current[0]?.manifest,
    );
    const manifest = employeeManifest({
      key: employee.employee_key,
      name: employee.name,
      description:
        currentManifest.success && currentManifest.data.description
          ? currentManifest.data.description
          : `${employee.name}，根据你的目标使用已授权 Skill 完成工作。`,
      skillVersionIds,
      partnerProfile:
        publication.partnerProfile ??
        (currentManifest.success
          ? currentManifest.data.partnerProfile
          : undefined),
      appearance:
        publication.appearance ??
        (currentManifest.success && currentManifest.data.schemaVersion === 2
          ? currentManifest.data.appearance
          : undefined),
      applicableScenarios:
        publication.applicableScenarios ??
        (currentManifest.success && currentManifest.data.schemaVersion === 2
          ? currentManifest.data.applicableScenarios
          : undefined),
      behaviorRules:
        publication.behaviorRules ??
        (currentManifest.success && currentManifest.data.schemaVersion === 2
          ? currentManifest.data.identity.behaviorRules
          : undefined),
      safetyBoundaries:
        publication.safetyBoundaries ??
        (currentManifest.success && currentManifest.data.schemaVersion === 2
          ? currentManifest.data.identity.safetyBoundaries
          : undefined),
      identity:
        publication.identity ??
        (currentManifest.success && currentManifest.data.schemaVersion === 2
          ? currentManifest.data.identity
          : undefined),
      runtimePolicy:
        publication.runtimePolicy ??
        (currentManifest.success && currentManifest.data.schemaVersion === 2
          ? currentManifest.data.runtimePolicy
          : undefined),
      securityPolicy:
        publication.securityPolicy ??
        (currentManifest.success && currentManifest.data.schemaVersion === 2
          ? currentManifest.data.securityPolicy
          : undefined),
      userProfilePolicy:
        publication.userProfilePolicy ??
        (currentManifest.success && currentManifest.data.schemaVersion === 2
          ? currentManifest.data.userProfilePolicy
          : undefined),
      toolNames:
        publication.toolNames ??
        (currentManifest.success && currentManifest.data.schemaVersion === 2
          ? currentManifest.data.capabilityBindings.toolNames
          : undefined),
    });
    const checksum = employeeManifestChecksum(manifest);
    const next = await transaction<{ version: number }[]>`
      select coalesce(max(version), 0)::integer + 1 as version
      from allrice_employee_versions where employee_id = ${employee.id}
    `;
    let versions;
    try {
      versions = await transaction<EmployeeVersionRow[]>`
        insert into allrice_employee_versions (
          organization_id, workspace_id, employee_id, version, name,
          description, model, system_prompt, capabilities, manifest,
          provider_snapshot, skill_version_ids, config_checksum
        ) values (
          ${context.organizationId}, ${workspaceId}, ${employee.id},
          ${next[0]?.version ?? 1}, ${manifest.name}, ${manifest.description},
          ${manifest.provider.model}, ${manifest.systemPrompt},
          ${transaction.json(manifest.capabilities)},
          ${transaction.json(manifest)},
          ${transaction.json(manifest.provider)},
          ${transaction.json(manifest.skillVersionIds)}, ${checksum}
        ) returning *
      `;
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '23505'
      ) {
        throw new EmployeeHubError('version_conflict');
      }
      throw error;
    }
    const version = versions[0];
    if (!version) throw new Error('employee version publication failed');
    const assignedVersions = await transaction<
      { employee_version_id: string }[]
    >`
      select employee_version_id from allrice_employee_assignments
      where organization_id = ${context.organizationId}
        and workspace_id = ${workspaceId}
        and employee_id = ${employee.id} and active
      order by updated_at desc limit 1
    `;
    const stableVersionId =
      assignedVersions[0]?.employee_version_id ?? version.id;
    await transaction`
      insert into allrice_employee_releases (
        organization_id, workspace_id, employee_id, stable_version_id,
        candidate_version_id, stage, traffic_percentage, gate_status
      ) values (
        ${context.organizationId}, ${workspaceId}, ${employee.id},
        ${stableVersionId}, ${version.id}, 'draft', 0, 'pending'
      ) on conflict (organization_id, workspace_id, employee_id) do update set
        candidate_version_id = excluded.candidate_version_id,
        stage = 'draft', traffic_percentage = 0, gate_status = 'pending',
        approved_by = null, approved_at = null, updated_at = now()
    `;
    await synchronizeEmployeeSkillBindings(transaction, {
      organizationId: context.organizationId,
      workspaceId,
      employeeId: employee.id,
      skillVersionIds: manifest.skillVersionIds,
      actorId,
    });
    await transaction`
      insert into allrice_audit_events (
        organization_id, workspace_id, actor_id, action, resource_type,
        resource_id, decision, reason, request_id, metadata
      ) values (
        ${context.organizationId}, ${workspaceId}, ${actorId},
        'employee.version.publish', 'employee_version', ${version.id},
        'allowed', 'admin_published_immutable_candidate', ${context.requestId},
        ${transaction.json({ checksum, skillVersionIds, partnerProfile: manifest.partnerProfile, stableVersionId })}
      )
    `;
    return redactEmployeeSecrets(publicVersionSnapshot(version));
  });
}

async function restoreRiceDefaultsForUsers(
  transaction: TransactionSql,
  organizationId: string,
  workspaceId: string,
  userIds: readonly string[],
) {
  const uniqueUserIds = [...new Set(userIds)].sort();
  if (uniqueUserIds.length === 0) return;
  await transaction`
    with targets as materialized (
      select rice.id
      from allrice_employee_assignments rice
      join allrice_employees e
        on e.id = rice.employee_id
        and e.organization_id = rice.organization_id
        and e.workspace_id = rice.workspace_id
      where e.employee_key = ${riceEmployeeKey}
        and rice.organization_id = ${organizationId}
        and rice.workspace_id = ${workspaceId}
        and rice.user_id = any(${transaction.array(uniqueUserIds)}::uuid[])
        and rice.active and rice.selection_mode <> 'exclude'
        and not exists (
          select 1 from allrice_employee_assignments current_default
          where current_default.organization_id = rice.organization_id
            and current_default.workspace_id = rice.workspace_id
            and current_default.user_id = rice.user_id
            and current_default.active and current_default.is_default
        )
      order by rice.id
      for no key update of rice
    )
    update allrice_employee_assignments rice
    set is_default = true, active = true, updated_at = now()
    from targets
    where rice.id = targets.id
  `;
}

export async function manageEmployeeAssignments(
  context: RequestContext,
  input: unknown,
) {
  const update = ManageEmployeeAssignmentsInputSchema.parse(input);
  const workspaceId = await resolveWorkspaceId(context, update.workspaceId);
  const actorId = await requireEmployeeAdmin(context, workspaceId);
  const userIds = [...new Set(update.userIds)].sort();
  const sql = getDatabase();
  await employeeAccessTransaction(sql, async (transaction) => {
    await transaction`select pg_advisory_xact_lock(hashtextextended(${`employee-deployments:${context.organizationId}:${workspaceId}`},0))`;
    // Keep assignment changes serialized while allowing memory INSERT to
    // check the unchanged employee key.
    const employees = await transaction<
      {
        id: string;
        employee_key: string;
        status: 'active' | 'archived';
        version_id: string;
      }[]
    >`
      select e.id, e.employee_key, e.status, v.id as version_id
      from allrice_employees e
      join lateral (
        select id from allrice_employee_versions
        where employee_id = e.id
        order by version desc limit 1
      ) v on true
      where e.id = ${update.employeeId}
        and e.organization_id = ${context.organizationId}
        and e.workspace_id = ${workspaceId}
      for no key update of e
    `;
    const employee = employees[0];
    if (!employee || employee.status !== 'active') {
      throw new EmployeeHubError('not_found');
    }
    if (employee.employee_key === riceEmployeeKey) {
      throw new EmployeeHubError('default_protected');
    }
    const grantedPeople = new Set<string>();
    if (userIds.length > 0) {
      const members = await transaction<
        { user_id: string; already_active: boolean }[]
      >`
        select distinct m.user_id, exists (
          select 1 from allrice_employee_assignments a
          where a.organization_id=m.organization_id and a.workspace_id=${workspaceId}
            and a.user_id=m.user_id and a.employee_id=${employee.id} and a.active
        ) as already_active
        from allrice_memberships m
        where m.organization_id = ${context.organizationId}
          and (m.workspace_id is null or m.workspace_id = ${workspaceId})
          and m.active and m.user_id = any(${transaction.array(userIds)}::uuid[])
      `;
      if (
        new Set(members.map((member) => member.user_id)).size !== userIds.length
      ) {
        throw new EmployeeHubError('assignment_invalid');
      }
      for (const member of members)
        if (!member.already_active) grantedPeople.add(member.user_id);
    }
    const checkRoster = await captureNativeWebRosterChange(
      transaction,
      {
        organizationId: context.organizationId,
        workspaceId,
        personIds: [...grantedPeople],
      },
      {
        lockBeforeRead: true,
        whenEnabled: true,
        recheckWriter: () =>
          recheckEmployeeAssignmentWriter(context, workspaceId, transaction),
      },
    );
    // Pre-lock every assignment row this transaction may update (deactivated
    // rows, existing upsert targets, and candidate Rice defaults for removed
    // users) in strict id order so concurrent withContentLocks (order by id
    // for share) never sees an inverted lock order.
    await transaction`
      select a.id
      from allrice_employee_assignments a
      left join allrice_employees rice_emp
        on rice_emp.id = a.employee_id
        and rice_emp.organization_id = a.organization_id
        and rice_emp.workspace_id = a.workspace_id
        and rice_emp.employee_key = ${riceEmployeeKey}
      where a.organization_id = ${context.organizationId}
        and a.workspace_id = ${workspaceId}
        and (
          (
            a.employee_id = ${employee.id}
            and (
              a.active
              ${userIds.length > 0 ? transaction`or a.user_id = any(${transaction.array(userIds)}::uuid[])` : transaction``}
            )
          )
          or (
            rice_emp.id is not null
            and a.active
            and a.selection_mode <> 'exclude'
            and exists (
              select 1 from allrice_employee_assignments removing
              where removing.organization_id = a.organization_id
                and removing.workspace_id = a.workspace_id
                and removing.employee_id = ${employee.id}
                and removing.user_id = a.user_id
                and removing.active
                ${userIds.length > 0 ? transaction`and not (removing.user_id = any(${transaction.array(userIds)}::uuid[]))` : transaction``}
            )
          )
        )
      order by a.id
      for no key update of a
    `;
    const removedDefaults =
      userIds.length === 0
        ? await transaction<{ user_id: string }[]>`
            with targets as materialized (
              select id from allrice_employee_assignments
              where organization_id = ${context.organizationId}
                and workspace_id = ${workspaceId}
                and employee_id = ${employee.id} and active
              order by id
              for no key update
            )
            update allrice_employee_assignments a
            set active = false, is_default = false, selection_mode = 'exclude', updated_at = now()
            from targets
            where a.id = targets.id
            returning a.user_id
          `
        : await transaction<{ user_id: string }[]>`
            with targets as materialized (
              select id from allrice_employee_assignments
              where organization_id = ${context.organizationId}
                and workspace_id = ${workspaceId}
                and employee_id = ${employee.id} and active
                and not (user_id = any(${transaction.array(userIds)}::uuid[]))
              order by id
              for no key update
            )
            update allrice_employee_assignments a
            set active = false, is_default = false, selection_mode = 'exclude', updated_at = now()
            from targets
            where a.id = targets.id
            returning a.user_id
          `;
    await cancelEmployeeAccessRuns(
      transaction,
      {
        organizationId: context.organizationId,
        workspaceId,
        employeeId: employee.id,
        inactiveAssignmentsOnly: true,
      },
      '管理员已移除本人的 AI 员工',
      context,
    );
    const affectedPeople =
      userIds.length === 0
        ? []
        : (
            await transaction<{ user_id: string }[]>`
              insert into allrice_employee_assignments (
                organization_id, workspace_id, employee_id, employee_version_id,
                user_id, is_default, active, assigned_by, assigned_at, selection_mode
              )
              select
                ${context.organizationId}, ${workspaceId}, ${employee.id},
                ${employee.version_id}, u.user_id, false, true,
                ${actorId}, now(), 'include'
              from unnest(${transaction.array(userIds)}::uuid[]) as u(user_id)
              order by u.user_id
              on conflict (organization_id, workspace_id, user_id, employee_id)
              do update set employee_version_id = excluded.employee_version_id,
                is_default = (
                  allrice_employee_assignments.active
                  and allrice_employee_assignments.is_default
                ),
                active = true, selection_mode = 'include',
                assigned_by = excluded.assigned_by,
                assigned_at = excluded.assigned_at, updated_at = now()
              returning user_id
            `
          ).map((assigned) => assigned.user_id);
    await checkRoster({ employeeId: employee.id, grantedPeople });
    await notifyNativeRosterInserts(
      transaction,
      'allrice_employee_assignments',
      { organizationId: context.organizationId, workspaceId },
      affectedPeople,
    );
    await transaction`
      with target_sessions as materialized (
        select session.id, assignment.employee_version_id
        from allrice_chat_sessions session
        join allrice_employee_assignments assignment
          on assignment.id = session.employee_assignment_id
        join allrice_employee_versions version
          on version.id = assignment.employee_version_id
        where assignment.organization_id = ${context.organizationId}
          and assignment.workspace_id = ${workspaceId}
          and assignment.employee_id = ${employee.id}
          and assignment.active
          and allrice_native_session_version_compatible(session.native_root_origin, version.manifest)
          and session.organization_id = assignment.organization_id
          and session.workspace_id = assignment.workspace_id
          and session.employee_version_id <> assignment.employee_version_id
        order by session.id
        for no key update of session
      )
      update allrice_chat_sessions session
      set employee_version_id = target_sessions.employee_version_id
      from target_sessions
      where session.id = target_sessions.id
    `;
    await restoreRiceDefaultsForUsers(
      transaction,
      context.organizationId,
      workspaceId,
      removedDefaults.map((removed) => removed.user_id),
    );
    await transaction`
      insert into allrice_audit_events (
        organization_id, workspace_id, actor_id, action, resource_type,
        resource_id, decision, reason, request_id, metadata
      ) values (
        ${context.organizationId}, ${workspaceId}, ${actorId},
        'employee.assignment.manage', 'employee', ${employee.id}, 'allowed',
        'admin_managed_employee_assignments', ${context.requestId},
        ${transaction.json({ userIds })}
      )
    `;
  });
  return listEmployeeHub(context, workspaceId);
}

export async function updateEmployeeStatus(
  context: RequestContext,
  employeeIdInput: string,
  input: unknown,
) {
  const update = UpdateEmployeeStatusInputSchema.parse(input);
  const workspaceId = await resolveWorkspaceId(context, update.workspaceId);
  const actorId = await requireEmployeeAdmin(context, workspaceId);
  const employeeId = UuidSchema.parse(employeeIdInput);
  const sql = getDatabase();
  await employeeAccessTransaction(sql, async (transaction) => {
    await transaction`select pg_advisory_xact_lock(hashtextextended(${`employee-deployments:${context.organizationId}:${workspaceId}`},0))`;
    // The employee key stays unchanged. Keep status writers serialized while
    // allowing the memory INSERT's foreign-key check to take KEY SHARE.
    const employees = await transaction<
      { id: string; employee_key: string; status: string }[]
    >`
      select id, employee_key, status from allrice_employees
      where id = ${employeeId}
        and organization_id = ${context.organizationId}
        and workspace_id = ${workspaceId}
      for no key update
    `;
    const employee = employees[0];
    if (!employee) throw new EmployeeHubError('not_found');
    if (
      employee.employee_key === riceEmployeeKey &&
      update.status !== 'active'
    ) {
      throw new EmployeeHubError('default_protected');
    }
    const affected =
      update.status === 'active' && employee.status !== 'active'
        ? await transaction<{ user_id: string }[]>`
          select user_id from allrice_employee_assignments
          where organization_id=${context.organizationId} and workspace_id=${workspaceId}
            and employee_id=${employee.id} and active`
        : [];
    const checkRoster = affected.length
      ? await captureNativeWebRosterChange(
          transaction,
          {
            organizationId: context.organizationId,
            workspaceId,
            personIds: affected.map(({ user_id }) => user_id),
          },
          {
            lockBeforeRead: true,
            whenEnabled: true,
            recheckWriter: () =>
              recheckEmployeeAssignmentWriter(
                context,
                workspaceId,
                transaction,
              ),
          },
        )
      : undefined;
    await transaction`
      update allrice_employees set status = ${update.status}, updated_at = now()
      where id = ${employee.id}
    `;
    await checkRoster?.({ employeeId: employee.id });
    if (update.status === 'archived') {
      await transaction`
        with targets as materialized (
          select id from allrice_platform_employee_tenant_assignments
          where organization_id = ${context.organizationId}
            and workspace_id = ${workspaceId}
            and tenant_employee_id = ${employee.id} and active
          order by id
          for update
        )
        update allrice_platform_employee_tenant_assignments d
        set active = false, is_default = false, updated_at = clock_timestamp()
        from targets
        where d.id = targets.id
      `;
      // Pre-lock both the archived employee's active assignments and candidate
      // Rice rows for those users in strict id order to match withContentLocks.
      await transaction`
        select a.id
        from allrice_employee_assignments a
        left join allrice_employees rice_emp
          on rice_emp.id = a.employee_id
          and rice_emp.organization_id = a.organization_id
          and rice_emp.workspace_id = a.workspace_id
          and rice_emp.employee_key = ${riceEmployeeKey}
        where a.organization_id = ${context.organizationId}
          and a.workspace_id = ${workspaceId}
          and (
            (a.employee_id = ${employee.id} and a.active)
            or (
              rice_emp.id is not null
              and a.active
              and a.selection_mode <> 'exclude'
              and exists (
                select 1 from allrice_employee_assignments removing
                where removing.organization_id = a.organization_id
                  and removing.workspace_id = a.workspace_id
                  and removing.employee_id = ${employee.id}
                  and removing.user_id = a.user_id
                  and removing.active
              )
            )
          )
        order by a.id
        for no key update of a
      `;
    }
    const removed =
      update.status === 'archived'
        ? await transaction<{ user_id: string }[]>`
            with targets as materialized (
              select id from allrice_employee_assignments
              where organization_id = ${context.organizationId}
                and workspace_id = ${workspaceId}
                and employee_id = ${employee.id}
                and active
              order by id
              for no key update
            )
            update allrice_employee_assignments a
            set active = false, is_default = false, updated_at = now()
            from targets
            where a.id = targets.id
            returning a.user_id
          `
        : [];
    if (update.status === 'archived')
      await cancelEmployeeAccessRuns(
        transaction,
        {
          organizationId: context.organizationId,
          workspaceId,
          employeeId: employee.id,
        },
        '管理员已停用 AI 员工',
        context,
      );
    await restoreRiceDefaultsForUsers(
      transaction,
      context.organizationId,
      workspaceId,
      removed.map((assignment) => assignment.user_id),
    );
    await transaction`
      insert into allrice_audit_events (
        organization_id, workspace_id, actor_id, action, resource_type,
        resource_id, decision, reason, request_id, metadata
      ) values (
        ${context.organizationId}, ${workspaceId}, ${actorId},
        'employee.status.update', 'employee', ${employee.id}, 'allowed',
        'admin_updated_employee_status', ${context.requestId},
        ${transaction.json({ status: update.status })}
      )
    `;
  });
}

export async function assignEmployeeVersion(
  context: RequestContext,
  assignmentIdInput: string,
  input: unknown,
) {
  const update = AssignEmployeeVersionInputSchema.parse(input);
  const workspaceId = await resolveWorkspaceId(context, update.workspaceId);
  const actorId = await requireEmployeeAdmin(context, workspaceId);
  const assignmentId = UuidSchema.parse(assignmentIdInput);
  const sql = getDatabase();
  const row = await employeeAccessTransaction(sql, async (transaction) => {
    await transaction`select pg_advisory_xact_lock(hashtextextended(${`employee-deployments:${context.organizationId}:${workspaceId}`},0))`;
    const [target] = await transaction<{ id: string }[]>`
      select id from allrice_employee_assignments
      where id = ${assignmentId}
        and organization_id = ${context.organizationId}
        and workspace_id = ${workspaceId}
        and active
      for no key update
    `;
    if (!target) throw new EmployeeHubError('not_found');
    const rows = await transaction<EmployeeAssignmentRow[]>`
      update allrice_employee_assignments a
      set employee_version_id = ${update.employeeVersionId}, updated_at = now()
      from allrice_employee_versions v, allrice_employees e
      where a.id = ${assignmentId}
        and a.organization_id = ${context.organizationId}
        and a.workspace_id = ${workspaceId}
        and a.active
        and v.id = ${update.employeeVersionId}
        and v.organization_id = a.organization_id
        and v.workspace_id = a.workspace_id
        and v.employee_id = a.employee_id
        and v.provider_snapshot ->> 'provider' in ('codex', 'dsh')
        and e.id = a.employee_id
      returning a.id as assignment_id, a.user_id, a.organization_id,
        a.workspace_id, a.is_default, a.active, e.employee_key, v.*
    `;
    const updated = rows[0];
    if (!updated) throw new EmployeeHubError('not_found');
    await transaction`
      with target_sessions as materialized (
        select session.id
        from allrice_chat_sessions session
        join allrice_employee_versions version
          on version.id = ${update.employeeVersionId}
        where session.organization_id = ${context.organizationId}
          and session.workspace_id = ${workspaceId}
          and session.employee_assignment_id = ${assignmentId}
          and session.employee_version_id <> ${update.employeeVersionId}
          and allrice_native_session_version_compatible(session.native_root_origin, version.manifest)
        order by session.id
        for no key update of session
      )
      update allrice_chat_sessions session
      set employee_version_id = ${update.employeeVersionId}
      from target_sessions
      where session.id = target_sessions.id
    `;
    await transaction`
      insert into allrice_audit_events (
        organization_id, workspace_id, actor_id, action, resource_type,
        resource_id, decision, reason, request_id, metadata
      ) values (
        ${context.organizationId}, ${workspaceId}, ${actorId},
        'employee.assignment.version', 'employee_assignment', ${assignmentId},
        'allowed', 'admin_selected_published_version', ${context.requestId},
        ${transaction.json({ employeeVersionId: update.employeeVersionId })}
      )
    `;
    return updated;
  });
  return redactEmployeeSecrets(publicVersionSnapshot(row));
}

export async function setDefaultEmployee(
  context: RequestContext,
  assignmentIdInput: string,
  input: unknown,
) {
  const update = SetDefaultEmployeeInputSchema.parse(input);
  const workspaceId = await resolveWorkspaceId(context, update.workspaceId);
  const actorId = userId(context);
  const assignmentId = UuidSchema.parse(assignmentIdInput);
  const sql = getDatabase();
  await employeeAccessTransaction(sql, async (transaction) => {
    await transaction`select pg_advisory_xact_lock(hashtextextended(${`employee-deployments:${context.organizationId}:${workspaceId}`},0))`;
    const locked = await transaction<{ id: string; is_default: boolean }[]>`
      select id, is_default from allrice_employee_assignments
      where organization_id = ${context.organizationId}
        and workspace_id = ${workspaceId}
        and user_id = ${actorId}
        and active
        and (id = ${assignmentId} or is_default)
      order by id
      for no key update
    `;
    const target = locked.find((row) => row.id === assignmentId);
    if (!target) throw new EmployeeHubError('not_found');
    const clearIds = locked
      .filter((row) => row.id !== assignmentId && row.is_default)
      .map((row) => row.id);
    if (clearIds.length > 0) {
      await transaction`
        update allrice_employee_assignments
        set is_default = false, updated_at = now()
        where id = any(${transaction.array(clearIds)}::uuid[])
      `;
    }
    if (!target.is_default) {
      await transaction`
        update allrice_employee_assignments
        set is_default = true, updated_at = now()
        where id = ${assignmentId}
      `;
    }
    await transaction`
      insert into allrice_audit_events (
        organization_id, workspace_id, actor_id, action, resource_type,
        resource_id, decision, reason, request_id
      ) values (
        ${context.organizationId}, ${workspaceId}, ${actorId},
        'employee.assignment.default', 'employee_assignment', ${assignmentId},
        'allowed', 'owner_explicit_default', ${context.requestId}
      )
    `;
  });
}

/** An existing admission transaction may freeze the entire binding before its
 * message/Run commit. The caller owns authority, locks and rollback; this helper
 * neither commits nor substitutes a pool connection on that path. */
export async function prepareEmployeeRunBinding(
  input: {
    context: Pick<RequestContext, 'actor' | 'organizationId'>;
    workspaceId: string;
    assignmentId: string;
    employeeVersionId: string;
    sessionId: string;
    userMessageId: string;
    assistantMessageId: string;
    promptSnapshot: EmployeeRunBinding['promptSnapshot'];
    // The literal requests identity only; it is never a human-data grant.
    employeeDocuments?: boolean | 'persona_only';
    taskPersona?: EmployeePersonaTask;
    moduleInvocation?: BrandMediaInvocation;
  },
  transaction?: TransactionSql,
): Promise<EmployeeRunBinding> {
  if (input.taskPersona && input.employeeDocuments === true)
    throw Error('employee_persona_snapshot_invalid');
  const actorId = userId(input.context);
  const sql = transaction ?? getDatabase();
  const rows = await sql<EmployeeAssignmentRow[]>`
    select a.id as assignment_id, a.user_id, a.organization_id,
      a.workspace_id, a.is_default, a.active, a.assigned_by, a.assigned_at,
      e.employee_key, v.*
    from allrice_employee_assignments a
    join allrice_employees e on e.id = a.employee_id
    join allrice_employee_versions v
      on v.id = ${UuidSchema.parse(input.employeeVersionId)}
     and v.employee_id = a.employee_id
     and v.organization_id = a.organization_id
     and v.workspace_id = a.workspace_id
    where a.id = ${UuidSchema.parse(input.assignmentId)}
      and a.organization_id = ${input.context.organizationId}
      and a.workspace_id = ${UuidSchema.parse(input.workspaceId)}
      and a.user_id = ${actorId} and a.active
      and e.status='active'
      and exists(select 1 from allrice_memberships m join allrice_users u on u.id=m.user_id and u.status='active'
        where m.organization_id=a.organization_id and m.user_id=a.user_id and m.active and m.role in ('admin','member')
          and (m.workspace_id is null or m.workspace_id=a.workspace_id))
      and not exists(select 1 from allrice_platform_employee_tenant_assignments d where d.organization_id=a.organization_id
        and d.workspace_id=a.workspace_id and d.tenant_employee_id=a.employee_id and not d.active)
  `;
  const assignment = rows[0];
  if (!assignment) throw new EmployeeHubError('not_found');
  const { prepareEmployeeInstanceSnapshot, readEmployeeVersionPublication } =
    await import('./employee-instances.ts');
  const instance = await prepareEmployeeInstanceSnapshot(
    {
      actor: input.context.actor,
      organizationId: input.context.organizationId,
      workspaceId: input.workspaceId,
    },
    input.sessionId,
    input.assignmentId,
    input.employeeVersionId,
    transaction,
  );
  const { prepareEmployeeRuntimeContent } =
    await import('./employee-runtime-content.ts');
  const contentIdentity = {
    actor: input.context.actor,
    organizationId: input.context.organizationId,
    workspaceId: input.workspaceId,
  };
  const content = await prepareEmployeeRuntimeContent(
    contentIdentity,
    {
      instance,
      employeeId: assignment.employee_id,
      employeeVersionId: assignment.id,
    },
    transaction,
  );
  const manifest = EmployeeManifestSchema.safeParse(assignment.manifest);
  if (
    !manifest.success ||
    (manifest.data.provider.provider !== 'codex' &&
      manifest.data.provider.provider !== 'dsh')
  ) {
    throw new EmployeeHubError('provider_invalid');
  }
  const capabilityDirectory = await resolveEmployeeCapabilitiesForRun(
    {
      organizationId: input.context.organizationId,
      workspaceId: input.workspaceId,
      employeeId: assignment.employee_id,
      actorId,
      // Current admission requires a real instance; historical seed readers
      // can omit the optional instance snapshot and retain an empty directory.
      instanceId: instance?.id,
      sceneId: null,
    },
    transaction,
  );
  const mutableSkillRows = await sql<
    {
      id: string;
      name: string;
      description: string;
      content: string;
      checksum: string;
      model_invocable: boolean;
      user_invocable: boolean;
      required_tool_refs: string[];
      bundle?: unknown;
    }[]
  >`
    select skill.id, skill.name, skill.description, skill.content,
      skill.checksum, skill.model_invocable, skill.user_invocable,
      skill.required_tool_refs, skill.bundle
    from allrice_employee_dsh_skill_bindings binding
    join allrice_dsh_skills skill
      on skill.organization_id = binding.organization_id
     and skill.workspace_id = binding.workspace_id
     and skill.id = binding.skill_id
    where binding.organization_id = ${input.context.organizationId}
      and binding.workspace_id = ${input.workspaceId}
      and binding.employee_id = ${assignment.employee_id}
      and binding.enabled and skill.enabled
    order by skill.name, skill.id
  `;
  let nativeSkillRows: Array<(typeof mutableSkillRows)[number]> = [
    ...mutableSkillRows,
  ];
  // Platform-published revisions are authoritative; mutable tenant catalog
  // rows remain only the compatibility path for historical non-packaged employees.
  if (manifest.data.schemaVersion === 2 && manifest.data.runtimePackage) {
    nativeSkillRows = frozenPackageSkills(manifest.data.runtimePackage).map(
      (skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        content: skill.content,
        checksum: skill.checksum,
        model_invocable: skill.invocation.modelInvocable,
        user_invocable: skill.invocation.userInvocable,
        required_tool_refs: skill.requiredToolRefs,
        ...(skill.bundle ? { bundle: skill.bundle } : {}),
      }),
    );
  }
  const skillBindings: EmployeeRunBinding['skillBindings'] = [];
  const skillVersionIds: string[] = [];
  const grantedCapabilities = resolveEmployeeCapabilities(
    manifest.data.capabilities,
    nativeSkillRows.map((skill) => ({
      requiredToolRefs: skill.required_tool_refs,
    })),
    manifest.data.schemaVersion === 2
      ? manifest.data.securityPolicy.deniedCapabilities
      : [],
    manifest.data.schemaVersion === 2
      ? manifest.data.capabilityBindings.toolNames
      : undefined,
  );
  const { freezeBrandMediaModule } =
    await import('../brand-media/server-wiring.ts');
  const module = instance
    ? await freezeBrandMediaModule(
        {
          organizationId: input.context.organizationId,
          workspaceId: input.workspaceId,
          ownerId: actorId,
          instanceId: instance.id,
        },
        grantedCapabilities,
        input.moduleInvocation,
        transaction,
      )
    : undefined;
  if (input.moduleInvocation && !module)
    throw new DataAccessError('authorization_denied');
  // Tenant assignment pointers change on publication. Freeze the exact revision
  // now so dispatch can verify its immutable checksum without following a newer
  // draft, assignment, or revision when this Run resumes.
  const publication = await readEmployeeVersionPublication(
    {
      organizationId: input.context.organizationId,
      workspaceId: input.workspaceId,
      employeeId: assignment.employee_id,
      versionId: assignment.id,
    },
    sql,
  );
  const managedPython = freezeManagedPythonBinding({
    manifest: manifest.data,
    grantedCapabilities,
    publication: publication
      ? {
          revisionId: publication.revision_id,
          checksum: publication.checksum,
          definition: publication.definition,
        }
      : null,
  });
  const managedPdf = freezeManagedPdfBinding({
    manifest: manifest.data,
    grantedCapabilities,
    publication: publication
      ? {
          revisionId: publication.revision_id,
          checksum: publication.checksum,
          definition: publication.definition,
        }
      : null,
  });
  const profiles = await sql<{ profile: unknown; display_name: string }[]>`
    select coalesce(p.profile, jsonb_build_object(
        'schemaVersion', 1,
        'displayName', u.display_name,
        'preferences', '{}'::jsonb
      )) as profile,
      u.display_name
    from allrice_users u
    left join allrice_employee_user_profiles p
      on p.user_id = u.id
     and p.organization_id = ${input.context.organizationId}
     and p.workspace_id = ${input.workspaceId}
     and p.employee_id = ${assignment.employee_id}
    where u.id = ${actorId}
  `;
  const storedUserProfile = EmployeeUserProfileSchema.parse(
    profiles[0]?.profile ?? {
      schemaVersion: 1,
      displayName: null,
      preferences: {},
    },
  );
  const userProfilePolicy = EmployeeUserProfilePolicySchema.parse(
    manifest.data.schemaVersion === 2
      ? manifest.data.userProfilePolicy
      : {
          enabled: true,
          fields: ['displayName', 'preferences'],
          scope: 'employee_user',
        },
  );
  const userProfile = applyEmployeeUserProfilePolicy(
    storedUserProfile,
    userProfilePolicy,
  );
  const organizationContext = await readEmployeeOrganizationContext(
    input.context.organizationId,
    actorId,
    transaction,
  );
  const modelSnapshot = await freezeSessionModelSnapshot(
    {
      organizationId: input.context.organizationId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      employeeVersionId: assignment.id,
    },
    transaction,
  );
  // Read compatibility does not authorize a new Run under an unimplemented
  // historical OAuth mode. Do not silently convert it into an API credential.
  if (
    !modelProviderRuntimeSupported({
      key: modelSnapshot.provider,
      authMode: modelSnapshot.authMode,
    })
  )
    throw new EmployeeHubError('provider_invalid');
  const providerRoute =
    modelSnapshot.harness === 'codex' ||
    modelSnapshot.provider === 'codex' ||
    modelSnapshot.provider === 'openai-codex'
      ? 'openai-codex'
      : modelSnapshot.provider === 'deepseek' ||
          modelSnapshot.provider === 'deepseek-official'
        ? 'deepseek-official'
        : 'openai-compatible';
  const providerSnapshot = HarnessExecutionSnapshotSchema.parse({
    provider: 'dsh',
    authMode:
      providerRoute === 'openai-codex'
        ? 'platform_subscription'
        : 'allrice_credential',
    route: providerRoute,
    model: modelSnapshot.model,
    reasoningEffort:
      modelSnapshot.reasoningEffort === 'none'
        ? 'low'
        : modelSnapshot.reasoningEffort,
    credentialReference:
      modelSnapshot.credentialReference ?? 'deployment:codex-default',
    baseUrl: providerRoute === 'openai-codex' ? null : modelSnapshot.baseUrl,
  });
  const taskRuntimePolicy = await freezeTaskRuntimePolicy(
    {
      organizationId: input.context.organizationId,
      userId: actorId,
      employeeId: assignment.employee_id,
      connectionId: modelSnapshot.connectionId,
    },
    sql,
  );
  const selectedRuntimePolicy = EmployeeRuntimePolicySchema.parse({
    ...runtimePolicy(manifest.data),
    harness: 'dsh',
    provider: providerRoute,
    model: modelSnapshot.model,
    reasoningEffort:
      modelSnapshot.reasoningEffort === 'none'
        ? 'low'
        : modelSnapshot.reasoningEffort,
    credentialReference:
      modelSnapshot.credentialReference ?? 'deployment:codex-default',
    baseUrl: providerRoute === 'openai-codex' ? null : modelSnapshot.baseUrl,
    fallbackModels: [],
    timeoutMs:
      taskRuntimePolicy?.timeoutMs ?? modelSnapshot.runLimits.timeoutMs,
  });
  const originalNativeSkills = nativeSkillRows.map((skill) =>
    validateHistoricalFrozenSkill({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      content: skill.content,
      checksum: skill.checksum,
      invocation: {
        modelInvocable: skill.model_invocable,
        userInvocable: skill.user_invocable,
      },
      requiredToolRefs: skill.required_tool_refs,
      ...(skill.bundle ? { bundle: skill.bundle } : {}),
    }),
  );
  if (module?.skill) originalNativeSkills.push(module.skill);
  const baseSkills = await freezeEmployeeBaseSkills(
    originalNativeSkills,
    transaction,
    module?.skill,
  );
  const {
    nativeSkills,
    catalog: baseSkillCatalog,
    personalSkills,
  } = transaction
    ? await freezePersonalSkillsInTransaction(
        transaction,
        contentIdentity,
        instance,
        baseSkills,
        module?.skill,
      )
    : await freezePersonalSkills(
        contentIdentity,
        instance,
        baseSkills,
        module?.skill,
      );
  const mcpEnabled =
    runtimeFeatureEnabled('ALLRICE_CLOUD_MCP_ENABLED') &&
    manifest.data.schemaVersion === 2 &&
    manifest.data.capabilityBindings.toolNames.includes('cloud.mcp.call');
  const mcpTools =
    mcpEnabled && manifest.data.schemaVersion === 2
      ? await createEmployeeMcpBindingStore().freeze(
          {
            organizationId: input.context.organizationId,
            workspaceId: input.workspaceId,
            actorId,
          },
          assignment.employee_id,
          assignment.id,
          transaction,
        )
      : [];
  const localMcp =
    localMcpEnabled() && manifest.data.schemaVersion === 2
      ? await createLocalMcpStore().freeze(
          {
            organizationId: input.context.organizationId,
            workspaceId: input.workspaceId,
            actorId,
          },
          assignment.employee_id,
          assignment.id,
          transaction,
        )
      : { connections: [], tools: [] };
  // Published MCP capability includes connection setup before any application
  // exists. Secrets remain scoped to the member-owned connection at dispatch.
  if (
    (mcpEnabled || localMcp.connections.length) &&
    manifest.data.schemaVersion === 2 &&
    manifest.data.capabilities.includes('secret:use') &&
    !manifest.data.securityPolicy.deniedCapabilities.includes('secret:use') &&
    !grantedCapabilities.includes('secret:use')
  )
    grantedCapabilities.push('secret:use');
  const baseRice = instance ? await isBaseRiceInstance(instance, sql) : false;
  const conversationToolNames = await qualifyConversationProjectTools(
    sql,
    {
      organizationId: input.context.organizationId,
      workspaceId: input.workspaceId,
      ownerId: actorId,
      sessionId: input.sessionId,
    },
    capabilityBindings(manifest.data).toolNames,
    baseRice,
  );
  const memoryIndex = input.employeeDocuments === true && !!instance;
  const customizedTools = withEmployeeCustomizationTools(
    conversationToolNames,
    grantedCapabilities,
    instance?.kind,
  );
  const boundToolNames = await freezeConnectedLocalToolNames(
    freezeReferenceToolNames(
      input.taskPersona || !memoryIndex
        ? withoutTaskMemoryTools(customizedTools)
        : freezeMemoryIndexToolNames(
            customizedTools,
            grantedCapabilities,
            modelSnapshot,
          ),
      grantedCapabilities,
      modelSnapshot,
      input.employeeDocuments === true,
    ),
    {
      organizationId: input.context.organizationId,
      workspaceId: input.workspaceId,
      ownerId: actorId,
    },
    sql,
  );
  const documentProjection =
    input.employeeDocuments === true && instance
      ? await freezeEmployeeMemoryIndexV2(
          sql,
          {
            organizationId: input.context.organizationId,
            workspaceId: input.workspaceId,
            ownerId: actorId,
            instanceId: instance.id,
            employeeId: assignment.employee_id,
          },
          organizationContext ?? {},
          {
            ...(manifest.data.schemaVersion === 2
              ? { persona: { instance, employeeId: assignment.employee_id } }
              : {}),
            inlineDetails:
              grantedCapabilities.includes('storage:read') &&
              boundToolNames.includes('workspace.memory.read'),
          },
        )
      : (input.employeeDocuments === 'persona_only' || input.taskPersona) &&
          instance &&
          manifest.data.schemaVersion === 2
        ? await freezeEmployeePersonaDocuments(
            sql,
            instance,
            assignment.employee_id,
            input.taskPersona,
            input.taskPersona ? (organizationContext ?? {}) : {},
          )
        : undefined;
  return {
    ...(documentProjection && 'memoryContextStateV2' in documentProjection
      ? { memoryContextStateV2: documentProjection.memoryContextStateV2 }
      : {}),
    employeeAssignmentId: assignment.assignment_id,
    employeeVersionId: assignment.id,
    sessionId: UuidSchema.parse(input.sessionId),
    userMessageId: UuidSchema.parse(input.userMessageId),
    assistantMessageId: UuidSchema.parse(input.assistantMessageId),
    providerSnapshot,
    skillVersionIds,
    skillBindings,
    nativeSkills,
    executionSnapshot: {
      schemaVersion: 2,
      instance,
      ...(documentProjection?.persona
        ? { persona: documentProjection.persona }
        : {}),
      content,
      ...(module ? { modules: [module.binding] } : {}),
      ...(input.moduleInvocation
        ? { moduleInvocation: input.moduleInvocation }
        : {}),
      ...(baseSkillCatalog ? { baseSkillCatalog } : {}),
      ...(personalSkills ? { personalSkills } : {}),
      ...(mcpEnabled ? { mcpTools } : {}),
      ...(localMcp.connections.length ? { localMcp } : {}),
      employee: {
        id: assignment.employee_id,
        key: assignment.employee_key,
        versionId: assignment.id,
        revision: assignment.version,
        definitionChecksum: assignment.config_checksum,
        definition: manifest.data,
      },
      assignment: {
        id: assignment.assignment_id,
        userId: assignment.user_id,
        assignedBy: assignment.assigned_by,
        assignedAt: assignment.assigned_at.toISOString(),
      },
      runtimePolicy: selectedRuntimePolicy,
      ...(taskRuntimePolicy ? { taskRuntimePolicy } : {}),
      // The run's owner is the session owner (the assignment's member).
      nativePreferences: await freezeNativePreferences(sql, {
        organizationId: input.context.organizationId,
        workspaceId: input.workspaceId,
        userId: actorId,
      }),
      sandboxExecutionPolicy: await freezeSandboxExecutionPolicy(
        {
          organizationId: input.context.organizationId,
          userId: actorId,
        },
        sql,
      ),
      modelSnapshot,
      capabilitySnapshot: {
        declaredCapabilities: manifest.data.capabilities,
        grantedCapabilities,
        bindings: {
          ...capabilityBindings(manifest.data),
          // Exact intrinsic bindings are computed from existing grants, never
          // widened by the guidance Skill or shared employee publication.
          toolNames: module
            ? [
                ...new Set([
                  ...boundToolNames.filter(
                    (name) =>
                      !brandMediaTools.some(
                        (tool) => tool.canonicalName === name,
                      ),
                  ),
                  ...module.tools,
                ]),
              ]
            : boundToolNames.filter(
                (name) =>
                  !brandMediaTools.some((tool) => tool.canonicalName === name),
              ),
          ...(managedPython ? { managedPython } : {}),
          ...(managedPdf ? { managedPdf } : {}),
          skillVersionIds,
          knowledgeScopes: [
            ...new Set(
              capabilityDirectory.knowledge.flatMap(
                (binding) => binding.revision.definition.allowedScopes,
              ),
            ),
          ],
          workflowIds: [],
        },
        skillBindings:
          FrozenEmployeeSkillBindingSchema.array().parse(skillBindings),
        agentSkills: [],
        workflows: [],
        knowledge: capabilityDirectory.knowledge,
        resolvedForActorId: actorId,
      },
      userProfile,
    },
    promptSnapshot: EmployeePromptSnapshotSchema.parse({
      ...input.promptSnapshot,
      systemPrompt:
        documentProjection?.systemPrompt ?? manifest.data.systemPrompt,
      // Only new Runs freeze this explicit projection. Do not synthesize it
      // while resolving an older Run whose profile happened to have fields.
      personalIdentity:
        !documentProjection?.persona &&
        instance &&
        (instance.kind === 'custom' || baseRice) &&
        [
          instance.profile.role,
          instance.profile.mission,
          instance.profile.workStyle,
        ].some((value) => value !== undefined)
          ? {
              role: instance.profile.role,
              mission: instance.profile.mission,
              workStyle: instance.profile.workStyle,
            }
          : undefined,
      organizationContext,
      ...(documentProjection
        ? {
            memories: input.taskPersona
              ? input.promptSnapshot.memories
              : documentProjection.memories,
            employeeDocuments: documentProjection.employeeDocuments,
          }
        : {}),
    }),
  };
}

export async function resolveEmployeeExecution(input: {
  organizationId: string;
  workspaceId: string;
  ownerId: string;
  runId: string;
}) {
  const sql = getDatabase();
  const rows = await sql<
    {
      provider_snapshot: unknown;
      skill_bindings: unknown;
      prompt_snapshot: unknown;
      content_context_bound: boolean;
      native_skills: unknown;
      execution_snapshot: unknown;
      native_execution_binding: unknown;
      legacy_workflow_execution: boolean;
      native_root_origin: { schemaVersion?: number } | null;
      session_id: string;
      user_message_id: string;
      employee_assignment_id: string;
      project_id: string | null;
      employee_version_id: string;
      config_checksum: string;
      birth_version_id: string | null;
      birth_manifest: unknown;
      birth_config_checksum: string | null;
      current_user_request: string | null;
      system_prompt: string;
      manifest: unknown;
    }[]
  >`
    select er.provider_snapshot, er.skill_bindings, er.native_skills,
      er.prompt_snapshot,
      exists(select 1 from allrice_employee_content_contexts cc
        where cc.generation_id=er.content_generation_id and cc.organization_id=er.organization_id
          and cc.workspace_id=er.workspace_id and cc.owner_id=er.owner_id and cc.session_id=er.session_id
          and cc.invalidated_at is null) content_context_bound,
      er.execution_snapshot,er.native_execution_binding,er.session_id,er.user_message_id,er.employee_assignment_id,er.employee_version_id,
      c.project_id,c.native_root_origin,v.config_checksum,bv.id birth_version_id,bv.manifest birth_manifest,bv.config_checksum birth_config_checksum,
      m.content->>'text' current_user_request,
      v.system_prompt, v.manifest,
      (exists (select 1 from allrice_workflow_runs wr
        where wr.run_id=er.run_id and wr.organization_id=er.organization_id
          and wr.workspace_id=er.workspace_id and wr.owner_id=er.owner_id)
       or exists (select 1 from allrice_route_decisions rd
        where rd.run_id=er.run_id and rd.organization_id=er.organization_id
          and rd.workspace_id=er.workspace_id and rd.selected_kind='workflow')) legacy_workflow_execution
    from allrice_employee_runs er
    join allrice_employee_versions v on v.id = er.employee_version_id
      and v.organization_id=er.organization_id and v.workspace_id=er.workspace_id
    join allrice_chat_sessions c on c.id=er.session_id and c.organization_id=er.organization_id
      and c.workspace_id=er.workspace_id and c.owner_id=er.owner_id
    left join allrice_employee_versions bv on bv.id::text=c.native_root_origin#>>'{birthSource,employeeVersionId}'
      and bv.organization_id=er.organization_id and bv.workspace_id=er.workspace_id and bv.employee_id=v.employee_id
    left join allrice_messages m on m.id=er.user_message_id and m.session_id=er.session_id
      and m.organization_id=er.organization_id and m.workspace_id=er.workspace_id
      and m.owner_id=er.owner_id and m.role='user'
    where er.run_id = ${UuidSchema.parse(input.runId)}
      and er.organization_id = ${UuidSchema.parse(input.organizationId)}
      and er.workspace_id = ${UuidSchema.parse(input.workspaceId)}
      and er.owner_id = ${UuidSchema.parse(input.ownerId)}
  `;
  const row = rows[0];
  if (!row) throw new EmployeeHubError('not_found');
  if (
    row.native_root_origin?.schemaVersion === 2 ||
    row.native_execution_binding != null
  ) {
    const origin = await readChatNativeRootOrigin(sql, {
      ...input,
      sessionId: row.session_id,
    });
    assertEmployeeRunExecutionBinding(row.native_execution_binding, {
      origin,
      scope: { ...input, sessionId: row.session_id },
      source: {
        employeeVersionId: row.employee_version_id,
        configChecksum: row.config_checksum,
        manifest: row.manifest,
      },
      executionSnapshot: row.execution_snapshot,
    });
  }
  const promptSnapshot = EmployeePromptSnapshotSchema.parse(
    row.prompt_snapshot,
  );
  await assertSessionReferencesReadable(
    input,
    promptSnapshot.sessionReferences ?? [],
    row.content_context_bound ? 'frozen_context' : 'new_import',
  );
  const nativeSkills = DshNativeSkillSnapshotSchema.array()
    .parse(row.native_skills)
    .map(validateHistoricalFrozenSkill);
  const executionSnapshot = EmployeeExecutionSnapshotSchema.safeParse(
    row.execution_snapshot,
  );
  if (
    (row.execution_snapshot &&
      typeof row.execution_snapshot === 'object' &&
      'persona' in row.execution_snapshot) ||
    promptSnapshot.employeeDocuments?.persona
  ) {
    if (
      !executionSnapshot.success ||
      executionSnapshot.data.schemaVersion !== 2 ||
      !executionSnapshot.data.persona
    )
      throw Error('employee_persona_snapshot_invalid');
    await assertFrozenEmployeePersona(
      sql,
      executionSnapshot.data,
      promptSnapshot,
      {
        organizationId: input.organizationId,
        workspaceId: input.workspaceId,
        ownerId: input.ownerId,
        assignmentId: row.employee_assignment_id,
        employeeVersionId: row.employee_version_id,
        sessionId: row.session_id,
        userMessageId: row.user_message_id,
      },
      { phase: 'resolve', runId: input.runId },
    );
  }
  if (
    row.execution_snapshot &&
    typeof row.execution_snapshot === 'object' &&
    'content' in row.execution_snapshot &&
    (!executionSnapshot.success ||
      executionSnapshot.data.schemaVersion !== 2 ||
      !executionSnapshot.data.content)
  )
    throw Error('employee_content_snapshot_invalid');
  if (
    row.execution_snapshot &&
    typeof row.execution_snapshot === 'object' &&
    ('modules' in row.execution_snapshot ||
      'moduleInvocation' in row.execution_snapshot) &&
    (!executionSnapshot.success || executionSnapshot.data.schemaVersion !== 2)
  )
    throw Error('employee_module_snapshot_invalid');
  // A damaged new catalog cannot fall back to a legacy manifest and derive
  // broader grants from its augmented Skills.
  if (
    row.execution_snapshot &&
    typeof row.execution_snapshot === 'object' &&
    'baseSkillCatalog' in row.execution_snapshot
  ) {
    if (
      !executionSnapshot.success ||
      executionSnapshot.data.schemaVersion !== 2 ||
      !executionSnapshot.data.baseSkillCatalog
    )
      throw Error('base_skill_snapshot_invalid');
    assertFrozenBaseSkillCatalog(
      executionSnapshot.data.baseSkillCatalog,
      nativeSkills,
      executionSnapshot.data.modules?.length
        ? (
            await import('../brand-media/server-wiring.ts')
          ).brandMediaSnapshotSkill(executionSnapshot.data)
        : undefined,
    );
  }
  if (
    (row.execution_snapshot &&
      typeof row.execution_snapshot === 'object' &&
      'personalSkills' in row.execution_snapshot) ||
    nativeSkills.some((s) => s.personal)
  ) {
    if (
      !executionSnapshot.success ||
      executionSnapshot.data.schemaVersion !== 2 ||
      !executionSnapshot.data.personalSkills
    )
      throw Error('personal_skill_snapshot_invalid');
    assertFrozenPersonalSkills(
      executionSnapshot.data.personalSkills,
      nativeSkills,
      executionSnapshot.data.instance?.id,
    );
  }
  const manifest = EmployeeManifestSchema.parse(
    executionSnapshot.success
      ? executionSnapshot.data.employee.definition
      : row.manifest,
  );
  const artifacts: {
    skillVersionId: string;
    declaredCapabilities: SkillCapability[];
    grantedCapabilities: SkillCapability[];
    storageObject: ReturnType<typeof StorageObjectSchema.parse>;
  }[] = [];
  return {
    // Run identity spans attempts; a recovered legacy task must never become
    // a fresh ordinary model turn. A passive catalog entry is not execution.
    legacyWorkflowExecution: row.legacy_workflow_execution,
    projectId: row.project_id,
    providerSnapshot: HarnessExecutionSnapshotSchema.parse(
      row.provider_snapshot,
    ),
    promptSnapshot,
    // Worker transport hint only. The frozen prompt also contains attachment
    // references; never parse them or company-template data as human intent.
    ...(typeof row.current_user_request === 'string'
      ? { currentUserRequest: row.current_user_request }
      : {}),
    nativeSkills,
    executionSnapshot: executionSnapshot.success
      ? executionSnapshot.data
      : null,
    skillArtifacts: artifacts,
    grantedCapabilities: executionSnapshot.success
      ? executionSnapshot.data.capabilitySnapshot.grantedCapabilities
      : resolveEmployeeCapabilities(
          manifest.capabilities,
          nativeSkills,
          manifest.schemaVersion === 2
            ? manifest.securityPolicy.deniedCapabilities
            : [],
        ),
  };
}
