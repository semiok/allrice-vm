import {
  EmployeeSkillCatalogSchema,
  PersonalSkillItemSchema,
  VocationalSkillManageRequestSchema,
  UuidSchema,
  type PersonalSkillItem,
} from '@allrice/contracts';
import { z } from 'zod';
import { readEmployeePluginDirectory } from './employee-plugin-carrier-http';
import type { EmployeePluginScope } from './employee-plugin-carrier-authority';

const skillsSchema = z
  .object({
    employee: EmployeeSkillCatalogSchema,
    library: z.array(PersonalSkillItemSchema),
  })
  .strict();
const workflowSummary = z.object({ name: z.string(), description: z.string() });
const workflowSchema = z.discriminatedUnion('source', [
  z.object({
    instanceId: UuidSchema,
    source: z.literal('personal'),
    skills: z.array(
      workflowSummary.extend({
        sceneId: UuidSchema,
        version: z.string().optional(),
      }),
    ),
  }),
  z.object({
    instanceId: UuidSchema,
    source: z.literal('published'),
    skills: z.array(
      workflowSummary.extend({
        pin: z.object({ sceneId: UuidSchema }),
        bundleVersion: z.string(),
      }),
    ),
  }),
]);
const mutationSchema = z.object({ skill: PersonalSkillItemSchema }).strict();
export type VocationalSkillWrite = z.infer<
  typeof VocationalSkillManageRequestSchema
>;

export function vocationalSkillHeaders(scope: EmployeePluginScope) {
  return {
    'x-allrice-organization-id': scope.organizationId,
    'x-allrice-workspace-id': scope.workspaceId,
    'x-allrice-expected-viewer-id': scope.personId,
  };
}

export class VocationalSkillRequestError extends Error {
  constructor(readonly status: number) {
    super('Vocational skill request failed');
  }
}

async function request(
  scope: EmployeePluginScope,
  resource: 'vocational-skills' | 'scene-skills',
  signal: AbortSignal,
  body?: VocationalSkillWrite,
) {
  const query = new URLSearchParams({
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
  });
  const response = await fetch(
    `/api/v1/d-entry/panels/${encodeURIComponent(scope.employeeInstanceId)}/${resource}?${query}`,
    {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: {
        ...vocationalSkillHeaders(scope),
        ...(body && { 'Content-Type': 'application/json' }),
      },
      signal,
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    },
  );
  if (!response.ok) throw new VocationalSkillRequestError(response.status);
  const data: unknown = await response.json();
  signal.throwIfAborted();
  return data;
}

function sameWorkspace(item: PersonalSkillItem, scope: EmployeePluginScope) {
  return item.bindings.every(
    (binding) => binding.workspaceId === scope.workspaceId,
  );
}

export async function readVocationalCatalog(
  scope: EmployeePluginScope,
  signal: AbortSignal,
) {
  const [rawSkills, rawWorkflows, modules] = await Promise.all([
    request(scope, 'vocational-skills', signal),
    request(scope, 'scene-skills', signal),
    readEmployeePluginDirectory(scope, signal),
  ]);
  const { employee, library } = skillsSchema.parse(rawSkills);
  const workflows = workflowSchema.parse(rawWorkflows);
  if (
    employee.instanceId !== scope.employeeInstanceId ||
    workflows.instanceId !== scope.employeeInstanceId ||
    employee.personalSkills.some(
      ({ binding }) =>
        binding.instanceId !== scope.employeeInstanceId ||
        binding.workspaceId !== scope.workspaceId ||
        !binding.enabled,
    ) ||
    library.some((item) => !sameWorkspace(item, scope)) ||
    !modules
  )
    throw new VocationalSkillRequestError(403);
  return {
    platform: employee.platformSkills,
    canManage: employee.canInstall,
    library,
    workflows:
      workflows.source === 'personal'
        ? workflows.skills.map(({ sceneId, name, description, version }) => ({
            id: sceneId,
            name,
            description,
            version,
          }))
        : workflows.skills.map(({ pin, name, description, bundleVersion }) => ({
            id: pin.sceneId,
            name,
            description,
            version: bundleVersion,
          })),
    modules,
  };
}

export type VocationalCatalog = Awaited<
  ReturnType<typeof readVocationalCatalog>
>;

export async function writeVocationalSkill(
  scope: EmployeePluginScope,
  input: VocationalSkillWrite,
  signal: AbortSignal,
) {
  const wanted = VocationalSkillManageRequestSchema.parse(input);
  const { skill } = mutationSchema.parse(
    await request(scope, 'vocational-skills', signal, wanted),
  );
  const enabled =
    'instanceId' in wanted
      ? skill.bindings.find(
          ({ instanceId }) => instanceId === wanted.instanceId,
        )?.enabled
      : undefined;
  if (
    skill.id !== wanted.installationId ||
    skill.revision !== wanted.expectedRevision + 1 ||
    !sameWorkspace(skill, scope) ||
    skill.state !==
      (wanted.operation === 'uninstall' ? 'uninstalled' : 'installed') ||
    (wanted.operation === 'uninstall' || wanted.operation === 'install'
      ? skill.bindings.some(({ enabled }) => enabled)
      : enabled !== (wanted.operation === 'enable'))
  )
    throw new Error('Invalid vocational skill receipt');
}
