import {
  CurrentEmployeeBusinessProjectionSchema,
  DEntryIdentitySchema,
  EmployeeBusinessScopeProjectionSchema,
  EmployeeBusinessTargetProjectionSchema,
  type ApplicationBuiltinModulesProjection,
  type EmployeeBusinessTargetProjection,
  type RequestContext,
  type Visibility,
} from '@allrice/contracts';
import type { Sql, TransactionSql } from 'postgres';
import { DataAccessError } from './data.ts';
import { readDEntryOrganizationRelease } from './d-entry-release-policy.ts';
import { employeeMemoryScope } from './workspace/employee-memory.ts';
import {
  hasWorkspaceAccess,
  requireSessionRead,
} from './workspace/session-policy.ts';
type LockedCaller = { deferDenialAudit(record: () => Promise<void>): void };

/** Same owner, assigned employee, active thread and rollout, held until commit.
 * This verifies no VM liveness or original execution facts. */
export async function readLockedNativeMemoryScopeAuthority(
  tx: Sql | TransactionSql,
  context: RequestContext,
  target: Pick<
    EmployeeBusinessTargetProjection,
    'workspaceId' | 'employeeInstanceId' | 'threadId'
  >,
  signal: AbortSignal,
  lockedCaller?: LockedCaller,
) {
  signal.throwIfAborted();
  if (
    context.actor.type !== 'user' ||
    (context.workspaceId !== null &&
      context.workspaceId.toLowerCase() !== target.workspaceId) ||
    target.threadId === null
  )
    throw new DataAccessError('authorization_denied');

  if (lockedCaller && !hasWorkspaceAccess(context, target.workspaceId))
    throw new DataAccessError('authorization_denied');
  if (!lockedCaller)
    await employeeMemoryScope(
      context,
      target.workspaceId,
      target.employeeInstanceId,
      tx,
      'read',
    );
  const [thread] = await tx<
    {
      id: string;
      organization_id: string;
      workspace_id: string;
      owner_id: string;
      visibility: Visibility;
      archived_at: Date | null;
      execution_generation: string;
      employee_id: string | null;
      revision: number | null;
      employee_version_id: string | null;
      storage_write: boolean | null;
    }[]
  >`
    select t.id,t.organization_id,t.workspace_id,t.owner_id,t.visibility,t.archived_at,t.execution_generation,
      a.employee_id,i.revision,v.id employee_version_id,
      (v.manifest->'capabilities' ? 'storage:write' and not (v.manifest#>'{securityPolicy,deniedCapabilities}' ? 'storage:write')) storage_write
    from allrice_chat_sessions t
    left join allrice_employee_assignments a on a.id=t.employee_assignment_id
      and a.organization_id=t.organization_id and a.workspace_id=t.workspace_id and a.user_id=t.owner_id and a.active
    left join allrice_employee_instances i on i.id=coalesce(t.employee_instance_id,t.employee_assignment_id)
      and i.assignment_id=a.id and i.organization_id=t.organization_id and i.workspace_id=t.workspace_id
      and i.id=${target.employeeInstanceId} and i.owner_id=t.owner_id and i.archived_at is null
    left join allrice_employee_versions v on v.id=a.employee_version_id and v.employee_id=a.employee_id
    where t.id=${target.threadId} and t.organization_id=${context.organizationId}
      and t.workspace_id=${target.workspaceId}
    for share of t`;
  signal.throwIfAborted();
  if (!thread)
    throw new DataAccessError(
      lockedCaller ? 'not_found' : 'authorization_denied',
    );
  if (lockedCaller)
    await requireSessionRead(context, thread, lockedCaller.deferDenialAudit);
  if (
    thread.owner_id !== context.actor.id ||
    thread.execution_generation !== '4.0' ||
    thread.archived_at ||
    !thread.employee_id ||
    thread.revision === null ||
    !thread.employee_version_id
  )
    throw new DataAccessError('authorization_denied');
  const { policy: currentPolicy, released } =
    await readDEntryOrganizationRelease(
      {
        organizationId: context.organizationId,
        personId: context.actor.id,
      },
      tx,
      true,
    );
  signal.throwIfAborted();
  if (!released) throw new DataAccessError('authorization_denied');

  const identity = DEntryIdentitySchema.parse({
    organizationId: context.organizationId,
    workspaceId: target.workspaceId,
    personId: context.actor.id,
    employeeInstanceId: target.employeeInstanceId,
    employeeRevision: thread.revision,
    employeeVersionId: thread.employee_version_id,
    threadId: target.threadId,
  });
  const scope = EmployeeBusinessScopeProjectionSchema.parse({
    organizationId: context.organizationId,
    workspaceId: target.workspaceId,
    ownerId: context.actor.id,
    employeeInstanceId: target.employeeInstanceId,
    employeeId: thread.employee_id,
  });
  return {
    identity,
    scope,
    releaseRevision: currentPolicy.revision,
    storageWrite: thread.storage_write === true,
  };
}

/** The verified application build is read before opening the transaction. */
export async function readLockedNativeMemoryAuthority(
  tx: Sql | TransactionSql,
  context: RequestContext,
  input: EmployeeBusinessTargetProjection,
  applicationModules: ApplicationBuiltinModulesProjection,
  signal: AbortSignal,
  lockedCaller?: LockedCaller,
) {
  const target = EmployeeBusinessTargetProjectionSchema.parse(input);
  if (
    target.access !== 'execute' ||
    target.module.kind !== 'builtin' ||
    target.module.moduleId !== 'employee-memory' ||
    applicationModules.builtinModules['employee-memory'] !== true
  )
    throw new DataAccessError('authorization_denied');
  const authority = await readLockedNativeMemoryScopeAuthority(
    tx,
    context,
    target,
    signal,
    lockedCaller,
  );
  const current = CurrentEmployeeBusinessProjectionSchema.parse({
    scope: authority.scope,
    threadId: target.threadId,
    access: 'execute',
    executionGeneration: '4.0',
    identityRevisionRef: JSON.stringify({
      instanceRevision: authority.identity.employeeRevision,
      employeeVersionId: authority.identity.employeeVersionId,
    }),
    module: { ...target.module, applicationModules },
  });
  return { ...authority, current };
}

export async function readLockedNativeMemoryCurrent(
  ...args: Parameters<typeof readLockedNativeMemoryAuthority>
) {
  return (await readLockedNativeMemoryAuthority(...args)).current;
}
