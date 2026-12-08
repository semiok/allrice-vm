import {
  EmployeePublishedSceneSkillSchema,
  EmployeeSceneSkillPinSchema,
  EmployeeSkillCatalogSchema,
  PersonalSceneSkillSchema,
  PersonalSkillItemSchema,
  OfficialSkillViewSchema,
  OfficialSkillWriteSchema,
  VocationalSkillManageRequestSchema,
  UuidSchema,
  type PersonalSkillItem,
} from '@allrice/contracts';
import { z } from 'zod';
import type { EmployeePluginScope } from './employee-plugin-carrier-authority';

export type VocationalSkillScope = Omit<EmployeePluginScope, 'threadId'> &
  Readonly<{ threadId?: string; loginSessionId?: string }>;

const skillsSchema = z
  .object({
    employee: EmployeeSkillCatalogSchema,
    library: z.array(PersonalSkillItemSchema),
    official: z.array(OfficialSkillViewSchema).default([]),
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
export const vocationalWriteSchema = z.union([
  OfficialSkillWriteSchema,
  VocationalSkillManageRequestSchema,
]);
export type VocationalSkillWrite = z.infer<typeof vocationalWriteSchema>;
export type VocationalWorkflowRef =
  | { source: 'personal'; sceneId: string; revision: number }
  | { source: 'published'; pin: z.infer<typeof EmployeeSceneSkillPinSchema> };

export function vocationalSkillHeaders(scope: VocationalSkillScope) {
  return {
    'x-allrice-organization-id': scope.organizationId,
    'x-allrice-workspace-id': scope.workspaceId,
    'x-allrice-expected-viewer-id': scope.personId,
    ...(scope.loginSessionId && {
      'x-allrice-expected-session-id': scope.loginSessionId,
    }),
  };
}

export class VocationalSkillRequestError extends Error {
  constructor(
    readonly status: number,
    readonly panelAccessLoss?: 'login' | 'workspace' | 'employee',
  ) {
    super('Vocational skill request failed');
  }
}

export function vocationalRequestError(response: Response) {
  const loss = response.headers.get('x-allrice-panel-access-loss');
  return new VocationalSkillRequestError(
    response.status,
    loss === 'login' || loss === 'workspace' || loss === 'employee'
      ? loss
      : undefined,
  );
}

function vocationalUrl(
  scope: VocationalSkillScope,
  resource: 'vocational-skills' | 'scene-skills' | 'capabilities/workflows',
  reference?: VocationalWorkflowRef,
) {
  const query = new URLSearchParams({
    workspaceId: scope.workspaceId,
    ...(scope.threadId && { threadId: scope.threadId }),
  });
  if (resource === 'scene-skills') query.set('shelf', '1');
  if (reference?.source === 'personal') query.set('sceneId', reference.sceneId);
  if (reference?.source === 'published')
    for (const [key, value] of Object.entries(reference.pin))
      query.set(key, value);
  return `/api/v1/d-entry/panels/${encodeURIComponent(scope.employeeInstanceId)}/${resource}?${query}`;
}

export async function verifyVocationalPanelAccess(
  scope: VocationalSkillScope,
  signal: AbortSignal,
) {
  const response = await fetch(vocationalUrl(scope, 'vocational-skills'), {
    method: 'HEAD',
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'manual',
    headers: vocationalSkillHeaders(scope),
    signal,
  });
  if (!response.ok) throw vocationalRequestError(response);
  if (response.status !== 204) throw new VocationalSkillRequestError(403);
  signal.throwIfAborted();
  return {
    readOnly: response.headers.get('x-allrice-panel-read-only') === '1',
  };
}

async function request(
  scope: VocationalSkillScope,
  resource: Parameters<typeof vocationalUrl>[1],
  signal: AbortSignal,
  body?: VocationalSkillWrite,
  reference?: VocationalWorkflowRef,
) {
  const response = await fetch(vocationalUrl(scope, resource, reference), {
    cache: 'no-store',
    credentials: 'same-origin',
    headers: {
      ...vocationalSkillHeaders(scope),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    signal,
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  if (!response.ok) throw vocationalRequestError(response);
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
  const { employee, library, official } = skillsSchema.parse(
    await request(scope, 'vocational-skills', signal),
  );
  if (
    employee.instanceId !== scope.employeeInstanceId ||
    employee.personalSkills.some(
      ({ binding }) =>
        binding.instanceId !== scope.employeeInstanceId ||
        binding.workspaceId !== scope.workspaceId ||
        !binding.enabled,
    ) ||
    library.some((item) => !sameWorkspace(item, scope))
  )
    throw new VocationalSkillRequestError(403);
  return {
    employee,
    platform: official.length ? [] : employee.platformSkills,
    official,
    canManage: !!scope.threadId && employee.canInstall,
    canManageModules: employee.canInstall,
    library,
  };
}

export type VocationalCatalog = Awaited<
  ReturnType<typeof readVocationalCatalog>
>;

export async function readVocationalWorkflows(
  scope: VocationalSkillScope,
  signal: AbortSignal,
) {
  const workflows = workflowSchema.parse(
    await request(scope, 'scene-skills', signal),
  );
  if (workflows.instanceId !== scope.employeeInstanceId)
    throw new VocationalSkillRequestError(403);
  return workflows.source === 'personal'
    ? workflows.skills.map(
        ({ sceneId, name, description, version, revision }) => ({
          id: sceneId,
          name,
          description,
          version,
          ref: { source: 'personal' as const, sceneId, revision },
        }),
      )
    : workflows.skills.map(({ pin, name, description, bundleVersion }) => ({
        id: JSON.stringify(pin),
        name,
        description,
        version: bundleVersion,
        ref: { source: 'published' as const, pin },
      }));
}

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
  scope: VocationalSkillScope & Pick<EmployeePluginScope, 'threadId'>,
  input: VocationalSkillWrite,
  signal: AbortSignal,
) {
  const wanted = vocationalWriteSchema.parse(input);
  const response = await request(scope, 'vocational-skills', signal, wanted);
  if ('source' in wanted) {
    const { official } = z
      .strictObject({ official: OfficialSkillViewSchema })
      .parse(response);
    if (
      official.id !== wanted.installationId ||
      official.revision !== wanted.expectedRevision + 1 ||
      official.state !==
        (wanted.operation === 'uninstall' ? 'uninstalled' : 'installed') ||
      (wanted.instanceId &&
        official.enabledEmployeeIds.includes(wanted.instanceId) !==
          (wanted.operation === 'enable'))
    )
      throw new Error('Invalid official skill receipt');
    return;
  }
  const { skill } = mutationSchema.parse(response);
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
