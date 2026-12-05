import { EmployeeModuleReleaseSchema, UuidSchema } from '@allrice/contracts';
import { z } from 'zod';
import type {
  EmployeePluginGrant,
  EmployeePluginScope,
} from './employee-plugin-carrier-authority';

/** Invalidation only. Readers still ask the server for the exact scoped grant. */
export const employeePluginDirectoryChanged =
  'allrice.employee-plugin-directory-changed';

const directory = z.object({
  instanceId: z.string(),
  modules: z.array(
    z.object({
      release: EmployeeModuleReleaseSchema,
      revision: z.number().int().positive(),
      employee: z
        .object({
          revision: z.number().int().positive(),
          versionId: UuidSchema,
        })
        .optional(),
    }),
  ),
});

/** A browser event invalidates a read only. It carries no grant. */
export function employeePluginGrantChanged({
  organizationId,
  workspaceId,
  personId,
  employeeInstanceId,
}: Omit<EmployeePluginScope, 'threadId'> & { threadId?: string }) {
  return `allrice:employee-plugins:${organizationId}:${workspaceId}:${personId}:${employeeInstanceId}`;
}

/** Same authenticated module directory used by the capability panel. */
export async function readEmployeePluginDirectory(
  scope: EmployeePluginScope,
  signal: AbortSignal,
  expectedLogin?: string,
) {
  const query = new URLSearchParams({
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
  });
  const response = await fetch(
    `/api/v1/d-entry/panels/${encodeURIComponent(scope.employeeInstanceId)}/modules?${query}`,
    {
      signal,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        'x-allrice-expected-viewer-id': scope.personId,
        'x-allrice-organization-id': scope.organizationId,
        'x-allrice-workspace-id': scope.workspaceId,
        ...(expectedLogin && {
          'x-allrice-expected-session-id': expectedLogin,
        }),
      },
    },
  );
  if ([401, 403, 404, 409].includes(response.status)) return null;
  if (!response.ok) throw Error('Employee plugin authorization request failed');
  const result = directory.parse(await response.json());
  signal.throwIfAborted();
  if (result.instanceId !== scope.employeeInstanceId) return null;
  return result.modules;
}

export async function readEmployeePluginGrant(
  scope: EmployeePluginScope,
  moduleId: string,
  signal: AbortSignal,
  expectedLogin?: string,
): Promise<EmployeePluginGrant | null> {
  const modules = await readEmployeePluginDirectory(
    scope,
    signal,
    expectedLogin,
  );
  return modules?.find(({ release }) => release.moduleId === moduleId) ?? null;
}
