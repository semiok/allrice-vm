import {
  DEntryIdentitySchema,
  DEntrySelectionInputSchema,
  UuidSchema,
  hasDEntryPersonRelease,
  sameDEntryIdentity,
  selectDEntryGeneration,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { DataAccessError } from './data.ts';
import {
  authorizeSessionHistoryOwner,
  authorizeSessionOwner,
  getSessionExecutionGeneration,
  readDEntrySidebarSessionPage,
} from './workspace/service.ts';
import {
  getEmployeeInstance,
  getEmployeeInstanceForHistory,
  listEmployeeInstances,
} from './employees/employee-instances.ts';
import type { SessionAuthorityRead } from './workspace/service.ts';
import { requireCurrentWorkspaceWriteAuthority } from './identity.ts';
import { readDEntryReleasePolicy } from './d-entry-release-policy.ts';
import { getDatabase } from './core/client.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { readDEntryCutoverState } from './d-entry-account-cutover.ts';

const identityServices = {
  authorizeSessionHistoryOwner,
  authorizeSessionOwner,
  getEmployeeInstance,
  getEmployeeInstanceForHistory,
  requireCurrentWorkspaceWriteAuthority,
};

/** Host composition seam, not an authentication API. Both HTTP adapters obtain
 * context from the original session before calling the same current authority. */
export function createDEntryIdentityResolver(services = identityServices) {
  return async function resolveDEntryIdentity(
    context: RequestContext,
    input: unknown,
    access: 'history' | 'execute',
    proof?: SessionAuthorityRead,
  ): Promise<DEntryIdentity> {
    const selection = DEntrySelectionInputSchema.parse(input);
    if (
      context.actor.type !== 'user' ||
      (context.workspaceId !== null &&
        context.workspaceId !== selection.workspaceId)
    )
      throw new DataAccessError('authorization_denied');
    const scope = { ...context, workspaceId: selection.workspaceId };
    const proofArgs: [SessionAuthorityRead?] = proof ? [proof] : [];
    const transactionArgs: [SessionAuthorityRead['tx']?] = proof
      ? [proof.tx]
      : [];
    const thread = selection.threadId
      ? await (
          access === 'history'
            ? services.authorizeSessionHistoryOwner
            : services.authorizeSessionOwner
        )(scope, selection.workspaceId, selection.threadId, ...proofArgs)
      : null;
    if (
      thread &&
      (thread.employeeInstanceId ?? thread.employeeAssignmentId) !==
        selection.employeeInstanceId
    )
      throw new DataAccessError('authorization_denied');
    const employee = await (
      thread && access === 'history'
        ? services.getEmployeeInstanceForHistory
        : services.getEmployeeInstance
    )(scope, selection.employeeInstanceId, ...transactionArgs);
    if (
      employee.ownerId !== context.actor.id ||
      employee.organizationId !== context.organizationId ||
      employee.workspaceId !== selection.workspaceId
    )
      throw new DataAccessError('authorization_denied');
    if (access === 'execute')
      await services.requireCurrentWorkspaceWriteAuthority(
        scope,
        selection.workspaceId,
        ...transactionArgs,
      );
    return DEntryIdentitySchema.parse({
      organizationId: context.organizationId,
      workspaceId: employee.workspaceId,
      personId: context.actor.id,
      employeeInstanceId: employee.id,
      employeeRevision: employee.revision,
      employeeVersionId: employee.source.employeeVersionId,
      threadId: thread?.id ?? null,
    });
  };
}

export const resolveDEntryIdentity = createDEntryIdentityResolver();

/** VM-live reads also require current write eligibility and explicit release.
 * Cold history uses resolveDEntryIdentity(..., 'history') and never enters here. */
export async function requireDEntryNativeIdentity(
  context: RequestContext,
  input: unknown,
  proof?: SessionAuthorityRead,
) {
  const proofArgs: [SessionAuthorityRead?] = proof ? [proof] : [];
  const identity = await resolveDEntryIdentity(
    context,
    input,
    'execute',
    ...proofArgs,
  );
  const policy = proof
    ? await readDEntryReleasePolicy(proof.tx)
    : await readDEntryReleasePolicy();
  if (
    selectDEntryGeneration(policy, identity) !== '4.0' ||
    (identity.threadId &&
      (await getSessionExecutionGeneration(
        context,
        identity.workspaceId,
        identity.threadId,
        ...proofArgs,
      )) !== '4.0')
  )
    throw new DataAccessError('authorization_denied');
  return identity;
}

/** Read pinned 4.0 history independently of a live page or guest. Archived
 * employees retain owner history; neither the list nor its cursor grants execution. */
export function readDEntrySessionArchivePage(
  context: RequestContext,
  workspaceIdInput: string,
  options: {
    cursor?: string;
    employeeInstanceId?: string;
    includeArchived?: boolean;
    archivedOnly?: boolean;
    includeArchivedEmployeeHistory?: boolean;
  },
) {
  const workspaceId = UuidSchema.parse(workspaceIdInput);
  if (
    context.actor.type !== 'user' ||
    (context.workspaceId !== null && context.workspaceId !== workspaceId)
  )
    throw new DataAccessError('authorization_denied');
  const personId = context.actor.id;
  const scope = { ...context, workspaceId };
  return getDatabase().begin(
    'isolation level repeatable read read only',
    async (sql) => {
      if (
        !(await readContentPrincipal(scope, sql)) ||
        !hasDEntryPersonRelease(await readDEntryReleasePolicy(sql), {
          organizationId: scope.organizationId,
          personId,
        })
      )
        throw new DataAccessError('authorization_denied');
      const lane = await readDEntryCutoverState(sql);
      if (lane === 'frozen') throw new DataAccessError('authorization_denied');
      let accountVmId: string | null | undefined;
      if (lane === 'new-open') {
        const [vm] = await sql<{ vm_id: string }[]>`
          select vm_id from person_virtual_machines
          where organization_id=${scope.organizationId} and person_id=${personId}`;
        // An unprovisioned account has no A1 origins.
        accountVmId = vm?.vm_id ?? null;
      }
      return readDEntrySidebarSessionPage(
        scope,
        workspaceId,
        undefined,
        options.cursor,
        sql,
        {
          employeeInstanceId: options.employeeInstanceId,
          includeArchived: options.includeArchived,
          archivedOnly: options.archivedOnly,
          includeArchivedEmployeeHistory:
            options.includeArchivedEmployeeHistory,
          includeArchivedTeamSessions: Boolean(
            options.archivedOnly || options.includeArchived,
          ),
          includeEmployeeGroups: !options.employeeInstanceId,
          accountVmId,
        },
      );
    },
  );
}

/** The document requires a pinned native root. The session-bound outer
 * directory may read before that root exists. Every page is from one snapshot. */
export async function readDEntryEmployeeDirectory(
  context: RequestContext,
  input: unknown,
  signal: AbortSignal,
  options: {
    allowEmployeeOnly?: boolean;
    documentOnly?: boolean;
    accountVmId?: string;
    accountWorkspaceOnly?: boolean;
    transaction?: TransactionSql;
  } = {},
) {
  const selection = DEntrySelectionInputSchema.parse(input);
  if (options.transaction && !options.accountWorkspaceOnly)
    throw new DataAccessError('authorization_denied');
  const employee = options.accountWorkspaceOnly
    ? null
    : await requireDEntryNativeIdentity(context, selection);
  if (
    !employee &&
    (!options.accountVmId ||
      options.documentOnly ||
      context.actor.type !== 'user' ||
      context.workspaceId !== selection.workspaceId ||
      selection.threadId)
  )
    throw new DataAccessError('authorization_denied');
  const identity = employee ?? {
    organizationId: context.organizationId,
    personId: context.actor.id,
    workspaceId: selection.workspaceId,
    employeeInstanceId: selection.employeeInstanceId,
    threadId: null,
  };
  if (!identity.threadId && !options.allowEmployeeOnly && employee)
    throw new DataAccessError('not_found');
  signal.throwIfAborted();
  const scope = { ...context, workspaceId: identity.workspaceId };
  const read = async (sql: TransactionSql) => {
    const policy = await readDEntryReleasePolicy(sql);
    if (!hasDEntryPersonRelease(policy, identity))
      throw new DataAccessError('authorization_denied');
    if (!employee && !(await readContentPrincipal(scope, sql))) {
      // Classify the failed read inside the same snapshot. This check
      // supplies a close reason only and cannot authorize any content.
      const { actor, organizationId, workspaceId, sessionId } = scope;
      if (
        sessionId &&
        (await readContentPrincipal(
          { actor, organizationId, workspaceId },
          sql,
        ))
      )
        throw new DataAccessError('authentication_required');
      throw new DataAccessError('authorization_denied');
    }
    const instances = options.documentOnly
      ? [await getEmployeeInstance(scope, identity.employeeInstanceId, sql)]
      : await listEmployeeInstances(scope, identity.workspaceId, sql);
    if (
      employee &&
      !instances.some(({ id }) => id === identity.employeeInstanceId)
    )
      throw new DataAccessError('authorization_denied');
    signal.throwIfAborted();
    // The inventory already checked the owned live instances in this cut.
    // Qualify the current assignments together using the same owner,
    // employee, release and version predicates as the individual reads.
    const versions = await sql<
      {
        assignment_id: string;
        employee_version_id: string;
        employee_id: string;
        name: string;
        is_default: boolean;
      }[]
    >`
        select a.id assignment_id,a.employee_version_id,v.employee_id,v.name,a.is_default
        from allrice_employee_assignments a
        join allrice_employees e on e.id=a.employee_id
          and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id
        join allrice_employee_versions v on v.id=a.employee_version_id
          and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id
        where a.id in ${sql([...new Set(instances.map((row) => row.assignmentId))])}
          and a.organization_id=${identity.organizationId}
          and a.workspace_id=${identity.workspaceId} and a.user_id=${identity.personId}
          and a.active and e.status='active'
          and not exists(select 1 from allrice_platform_employee_tenant_assignments d
            where d.organization_id=a.organization_id and d.workspace_id=a.workspace_id
              and d.tenant_employee_id=a.employee_id and not d.active)`;
    const assignments = new Map(
      versions.map((row) => [row.assignment_id, row]),
    );
    const employees = instances.flatMap((instance) => {
      const version = assignments.get(instance.assignmentId);
      if (
        !version ||
        version.employee_version_id !== instance.source.employeeVersionId
      )
        return [];
      const currentVersion = {
        id: instance.source.employeeVersionId,
        manifest: {
          name: instance.profile.name ?? version.name,
          description: instance.profile.description,
          appearance: instance.profile.appearance,
        },
      };
      return [
        {
          id: instance.assignmentId,
          instanceId: instance.id,
          employeeId: version.employee_id,
          isDefault: version.is_default && instance.kind === 'general',
          currentVersion,
          versions: [currentVersion],
        },
      ];
    });
    const employeeIds = employees.map(({ instanceId }) => instanceId);
    if (employee && !employeeIds.includes(identity.employeeInstanceId))
      throw new DataAccessError('authorization_denied');
    const sessions = [];
    let cursor: string | undefined;
    do {
      signal.throwIfAborted();
      const page = await readDEntrySidebarSessionPage(
        scope,
        identity.workspaceId,
        employeeIds,
        cursor,
        sql,
        {
          ...(options.documentOnly &&
            identity.threadId && {
              threadId: identity.threadId,
              includeTeamSessions: true,
            }),
          ...(options.accountVmId && {
            accountVmId: UuidSchema.parse(options.accountVmId),
            includeTeamSessions: true,
          }),
        },
      );
      sessions.push(...page.sessions);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    if (
      identity.threadId &&
      !sessions.some(
        (thread) =>
          thread.id === identity.threadId &&
          (thread.employeeInstanceId ?? thread.employeeAssignmentId) ===
            identity.employeeInstanceId,
      )
    )
      throw new DataAccessError('not_found');
    return { employees, sessions, revision: policy.revision };
  };
  const result = await (options.transaction
    ? read(options.transaction)
    : getDatabase().begin('isolation level repeatable read read only', read));
  const currentPrincipal =
    !employee || options.accountVmId
      ? await readContentPrincipal(scope, options.transaction)
      : undefined;
  const current = employee
    ? sameDEntryIdentity(
        await requireDEntryNativeIdentity(context, selection),
        employee,
      )
    : Boolean(currentPrincipal);
  const currentPolicy = await readDEntryReleasePolicy(options.transaction);
  signal.throwIfAborted();
  if (!current || currentPolicy.revision !== result.revision)
    throw new DataAccessError('authorization_denied');
  return {
    organizationId: identity.organizationId,
    workspaceId: identity.workspaceId,
    viewerId: identity.personId,
    employees: result.employees,
    sessions: result.sessions,
    ...(options.accountVmId && {
      writable: currentPrincipal?.writable === true,
    }),
  };
}
