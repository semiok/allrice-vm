import {
  DraftSkillCandidateSchema,
  EmployeeSkillCatalogSchema,
  PersonalSkillItemSchema,
  OfficialSkillViewSchema,
  OfficialSkillWriteSchema,
  VocationalSkillManageRequestSchema,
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
const mutationSchema = z.object({ skill: PersonalSkillItemSchema }).strict();
export const vocationalWriteSchema = z.union([
  OfficialSkillWriteSchema,
  VocationalSkillManageRequestSchema,
]);
export type VocationalSkillWrite = z.infer<typeof vocationalWriteSchema>;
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

function vocationalUrl(scope: VocationalSkillScope) {
  const query = new URLSearchParams({
    workspaceId: scope.workspaceId,
    ...(scope.threadId && { threadId: scope.threadId }),
  });
  return `/api/v1/d-entry/panels/${encodeURIComponent(scope.employeeInstanceId)}/vocational-skills?${query}`;
}

export async function verifyVocationalPanelAccess(
  scope: VocationalSkillScope,
  signal: AbortSignal,
) {
  const response = await fetch(vocationalUrl(scope), {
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
  signal: AbortSignal,
  body?: VocationalSkillWrite,
  projection?: 'invocable',
) {
  const response = await fetch(
    vocationalUrl(scope) + (projection ? '&projection=' + projection : ''),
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
  if (!response.ok) throw vocationalRequestError(response);
  const data: unknown = await response.json();
  signal.throwIfAborted();
  return data;
}

export async function readDraftInvocableSkills(
  scope: VocationalSkillScope,
  signal: AbortSignal,
) {
  return z
    .array(DraftSkillCandidateSchema)
    .parse(await request(scope, signal, undefined, 'invocable'));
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
    await request(scope, signal),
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

export async function writeVocationalSkill(
  scope: VocationalSkillScope & Pick<EmployeePluginScope, 'threadId'>,
  input: VocationalSkillWrite,
  signal: AbortSignal,
) {
  const wanted = vocationalWriteSchema.parse(input);
  const response = await request(scope, signal, wanted);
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
