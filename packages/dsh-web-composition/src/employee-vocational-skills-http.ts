import {
  EmployeePublishedSceneSkillSchema,
  EmployeeSceneSkillPinSchema,
  EmployeeSkillCatalogSchema,
  PersonalSceneSkillSchema,
  PersonalSkillItemSchema,
  VocationalSkillManageRequestSchema,
  UuidSchema,
  type PersonalSkillItem,
} from '@allrice/contracts';
import { z } from 'zod';
import { readEmployeePluginDirectory } from './employee-plugin-carrier-http';
import type { EmployeePluginScope } from './employee-plugin-carrier-authority';

export type VocationalSkillScope = Omit<EmployeePluginScope, 'threadId'> &
  Readonly<{ threadId?: string }>;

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
        revision: z.number().int().positive(),
      }),
    ),
  }),
  z.object({
    instanceId: UuidSchema,
    source: z.literal('published'),
    skills: z.array(
      workflowSummary.extend({
        pin: EmployeeSceneSkillPinSchema,
        bundleVersion: z.string(),
      }),
    ),
  }),
]);
const mutationSchema = z.object({ skill: PersonalSkillItemSchema }).strict();
export type VocationalSkillWrite = z.infer<
  typeof VocationalSkillManageRequestSchema
>;
export type VocationalWorkflowRef =
  | { source: 'personal'; sceneId: string; revision: number }
  | { source: 'published'; pin: z.infer<typeof EmployeeSceneSkillPinSchema> };

export function vocationalSkillHeaders(scope: VocationalSkillScope) {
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
  scope: VocationalSkillScope,
  resource: 'vocational-skills' | 'scene-skills' | 'capabilities/workflows',
  signal: AbortSignal,
  body?: VocationalSkillWrite,
  reference?: VocationalWorkflowRef,
) {
  const query = new URLSearchParams({
    workspaceId: scope.workspaceId,
    ...(scope.threadId && { threadId: scope.threadId }),
  });
  if (reference?.source === 'personal') query.set('sceneId', reference.sceneId);
  if (reference?.source === 'published')
    for (const [key, value] of Object.entries(reference.pin))
      query.set(key, value);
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

function sameWorkspace(item: PersonalSkillItem, scope: VocationalSkillScope) {
  return item.bindings.every(
    (binding) => binding.workspaceId === scope.workspaceId,
  );
}

export async function readVocationalCatalog(
  scope: VocationalSkillScope,
  signal: AbortSignal,
) {
  const [rawSkills, workflows, modules] = await Promise.all([
    request(scope, 'vocational-skills', signal),
    scope.threadId
      ? request(scope, 'scene-skills', signal).then((raw) =>
          workflowSchema.parse(raw),
        )
      : undefined,
    scope.threadId
      ? readEmployeePluginDirectory(
          { ...scope, threadId: scope.threadId },
          signal,
        )
      : [],
  ]);
  const { employee, library } = skillsSchema.parse(rawSkills);
  if (
    employee.instanceId !== scope.employeeInstanceId ||
    (workflows && workflows.instanceId !== scope.employeeInstanceId) ||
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
    canManage: !!scope.threadId && employee.canInstall,
    library,
    workflows:
      workflows?.source === 'personal'
        ? workflows.skills.map(
            ({ sceneId, name, description, version, revision }) => ({
              id: sceneId,
              name,
              description,
              version,
              ref: { source: 'personal' as const, sceneId, revision },
            }),
          )
        : (workflows?.skills.map(
            ({ pin, name, description, bundleVersion }) => ({
              id: pin.sceneId,
              name,
              description,
              version: bundleVersion,
              ref: { source: 'published' as const, pin },
            }),
          ) ?? []),
    modules,
  };
}

export type VocationalCatalog = Awaited<
  ReturnType<typeof readVocationalCatalog>
>;

export async function readVocationalWorkflow(
  scope: VocationalSkillScope,
  reference: VocationalWorkflowRef,
  signal: AbortSignal,
) {
  const data = await request(
    scope,
    'capabilities/workflows',
    signal,
    undefined,
    reference,
  );
  if (reference.source === 'personal') {
    const value = PersonalSceneSkillSchema.parse(data);
    if (
      value.sceneId === reference.sceneId &&
      value.revision === reference.revision
    )
      return value.content;
  } else {
    const value = EmployeePublishedSceneSkillSchema.parse(data);
    if (
      Object.entries(reference.pin).every(
        ([key, expected]) =>
          value.pin[key as keyof typeof value.pin] === expected,
      )
    )
      return value.content;
  }
  throw new VocationalSkillRequestError(409);
}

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
