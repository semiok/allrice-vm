import { accountThreadAwaitingFirstPrompt } from './d-entry-first-prompt.ts';
import { terminalTurnKey } from './d-entry-task-queue/types.ts';
import type { DEntryTaskQueueState } from '@allrice/contracts';
import {
  activeDirectoryAssignments,
  activeDirectoryDeployment,
  directoryAssignmentVersion,
} from './employees/employee-directory-sql.ts';
import { employeeSidebarOrderJoin } from './employees/employee-sidebar-order.ts';
import { Buffer } from 'node:buffer';
import {
  DEntryAccountWorkbenchRootSchema,
  DEntryIdentitySchema,
  DEntrySelectionInputSchema,
  EmployeeAccentColorSchema,
  EmployeeInstanceProfileSchema,
  UuidSchema,
  hasDEntryPersonRelease,
  sameDEntryIdentity,
  type DEntryIdentity,
  type DEntryAccountDirectory,
  type RequestContext,
} from '@allrice/contracts';
import type { Fragment, TransactionSql } from 'postgres';
import { z } from 'zod';
import { DataAccessError } from './data-access-error.ts';
import {
  authorizeSessionHistoryOwner,
  authorizeSessionOwner,
  readDEntrySidebarSessionPage,
} from './workspace/service.ts';
import {
  getEmployeeInstance,
  getEmployeeInstanceForHistory,
} from './employees/employee-instances.ts';
import type { SessionAuthorityRead } from './workspace/service.ts';
import { requireCurrentWorkspaceWriteAuthority } from './identity.ts';
import {
  dEntryOrganizationReleaseQuery,
  readDEntryOrganizationRelease,
  readDEntryReleasePolicy,
  resolveDEntryOrganizationRelease,
} from './d-entry-release-policy.ts';
import { getDatabase } from './core/client.ts';
import {
  contentPrincipalQuery,
  readContentPrincipal,
  usesContentPrincipalReadSnapshot,
} from './content-maintenance.ts';
import {
  dEntryCutoverSettingQuery,
  parseDEntryCutoverSetting,
  readDEntryCutoverState,
} from './d-entry-account-cutover.ts';
import { accountBrandMediaRoot } from './brand-media/account-root.ts';
import {
  accountDelegationPrepared,
  accountDelegationPublished,
} from './d-entry-delegation.ts';
import { personalInstanceNameSql } from './employees/employee-instance-policy.ts';
import { isOrganizationMaterialsSciencePackEnabled } from './science-citation-gate.ts';

type EntryReader = ReturnType<typeof getDatabase> | TransactionSql;

/** Correlate a business thread (s) with its immutable account root evidence. */
export function accountThreadRootRecorded(
  sql: EntryReader,
  currentDisk?: true,
) {
  return sql`exists (
    select 1 from allrice_d_entry_employee_root_claims c where c.thread_id=s.id
      ${currentDisk ? sql`and c.vm_id=v.vm_id` : sql``}
    union all
    select 1 from allrice_d_entry_employee_sessions b
      where b.thread_id=s.id and b.parent_native_session_id is null
      ${currentDisk ? sql`and b.vm_id=v.vm_id` : sql``}
  )`;
}

/** The current physical VM row (v) can retain a root across a stopped lease. */
export function accountThreadRootOnDisk(sql: EntryReader) {
  return sql`(not (v.phase='deleted' and not v.disk_retained)
    and ${accountThreadRootRecorded(sql, true)})`;
}

export function accountDiskPurgeRecorded(
  sql: EntryReader,
  vmId: Fragment,
  organizationId: Fragment,
  personId: Fragment,
) {
  return sql`exists (
    select 1 from allrice_audit_events e
      where e.resource_type='person_vm'
        and e.action='person_vm.platform.purge-disk.succeeded'
        and e.organization_id=${organizationId} and e.resource_id=${vmId}
        and e.metadata @> jsonb_build_object('personId', ${personId}::text)
    union all
    select 1 from person_vm_audit a
      where a.vm_id=${vmId} and a.organization_id=${organizationId}
        and a.person_id=${personId} and a.action='delete-disk' and a.result='succeeded'
  )`;
}

/** True only when the recorded prior root and the physical loss of its disk are known. */
export function accountThreadOnPurgedPriorDisk(sql: EntryReader) {
  return sql`(v.disk_retained and v.phase<>'deleted'
    and not ${accountThreadRootRecorded(sql, true)}
    and exists (
      select 1 from allrice_d_entry_employee_sessions prev
      where prev.thread_id=s.id and prev.vm_id<>v.vm_id
        and prev.organization_id=s.organization_id and prev.workspace_id=s.workspace_id
        and prev.person_id=s.owner_id and prev.employee_instance_id=s.employee_instance_id
        and prev.parent_native_session_id is null
    )
    and not exists (
      select 1 from (
        select prev.vm_id from allrice_d_entry_employee_root_claims prev
        where prev.thread_id=s.id and prev.vm_id<>v.vm_id
        union
        select prev.vm_id from allrice_d_entry_employee_sessions prev
        where prev.thread_id=s.id and prev.vm_id<>v.vm_id
      ) prior
      where not ${accountDiskPurgeRecorded(sql, sql`prior.vm_id`, sql`s.organization_id`, sql`s.owner_id`)}
    )
  )`;
}

export class DEntrySavedThreadUnavailable extends DataAccessError {
  constructor() {
    super('not_found');
    this.name = 'DEntrySavedThreadUnavailable';
  }
}

export class DEntryAccountDirectoryDenied extends DataAccessError {
  constructor() {
    super('authorization_denied');
  }
}

function activeDirectoryAssignments(sql: TransactionSql) {
  return sql`
    join allrice_employee_assignments a on a.id=i.assignment_id
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
      and a.user_id=i.owner_id and a.active
    ${directoryAssignmentVersion(sql)}
    where i.archived_at is null and ${activeDirectoryDeployment(sql)}`;
}

function directoryAssignmentVersion(sql: TransactionSql) {
  return sql`
    join allrice_employees e on e.id=a.employee_id
      and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id
      and e.status='active'
    join allrice_employee_versions v on v.id=a.employee_version_id
      and v.employee_id=e.id and v.organization_id=a.organization_id
      and v.workspace_id=a.workspace_id`;
}

function activeDirectoryDeployment(sql: TransactionSql) {
  return sql`not exists(select 1 from allrice_platform_employee_tenant_assignments d
        where d.organization_id=a.organization_id and d.workspace_id=a.workspace_id
          and d.tenant_employee_id=a.employee_id and not d.active)`;
}

type EntryOwner = { organizationId: string; personId: string };

function entryAssignmentCandidates(
  sql: TransactionSql,
  { organizationId, personId }: EntryOwner,
) {
  return sql`
    from allrice_employee_assignments a
    ${directoryAssignmentVersion(sql)}
    where a.organization_id=${organizationId} and a.user_id=${personId}
      and a.active and ${activeDirectoryDeployment(sql)}`;
}

/** First-employee admission has already proved the current organization and
 * person. Count pending general instances as existing assignment intent. */
export async function hasDEntryActiveAssignment(
  sql: TransactionSql,
  owner: EntryOwner,
) {
  const [row] = await sql`
    select 1 ${entryAssignmentCandidates(sql, owner)}
      and exists(select 1 from allrice_workspaces w
        join allrice_memberships m on m.organization_id=w.organization_id
          and m.user_id=a.user_id and m.active and m.role in ('admin','member')
          and (m.workspace_id is null or m.workspace_id=w.id)
        where w.id=a.workspace_id and w.organization_id=a.organization_id and w.archived_at is null)
    limit 1`;
  return Boolean(row);
}

/** Find the first current assignment for the original login in one read cut. */
export async function findDEntryEmployee(context: RequestContext) {
  if (context.actor.type !== 'user') return null;
  const personId = context.actor.id;
  return getDatabase().begin(
    'isolation level repeatable read read only',
    async (sql) => {
      if (
        !hasDEntryPersonRelease(await readDEntryReleasePolicy(sql), {
          organizationId: context.organizationId,
          personId,
        })
      )
        return null;
      return firstDEntryEmployee(sql, context, personId);
    },
  );
}

async function firstDEntryEmployee(
  sql: TransactionSql,
  context: RequestContext,
  personId: string,
) {
  const [row] = await sql<{ id: string; workspace_id: string }[]>`
        select i.id,i.workspace_id
        from allrice_employee_instances i
        join allrice_organizations o on o.id=i.organization_id and o.archived_at is null and o.slug<>'allrice-platform'
        join allrice_workspaces w on w.id=i.workspace_id
          and w.organization_id=o.id and w.archived_at is null
        join allrice_users u on u.id=i.owner_id and u.status='active'
        join allrice_sessions s on s.id=${UuidSchema.parse(context.sessionId)}
          and s.user_id=u.id and s.revoked_at is null and s.expires_at>clock_timestamp()
        ${activeDirectoryAssignments(sql)}
        and i.organization_id=${context.organizationId} and i.owner_id=${personId}
        ${context.workspaceId ? sql`and i.workspace_id=${context.workspaceId}` : sql``}
        and exists(select 1 from allrice_memberships m
          where m.organization_id=o.id and m.user_id=u.id and m.active
            and m.role in ('admin','member') and (m.workspace_id is null or m.workspace_id=w.id))
        order by (i.kind='general') desc,i.created_at,i.id limit 1`;
  return row
    ? { workspaceId: row.workspace_id, employeeInstanceId: row.id }
    : null;
}

/** Prepare the general instances already granted to this person. Web entry
 * needs the selected employee only, so it does not build the Guest digest. */
export async function prepareDEntryEntryAssignments(context: RequestContext) {
  if (context.actor.type !== 'user')
    throw new DataAccessError('authentication_required');
  const organizationId = context.organizationId;
  const personId = context.actor.id;
  const sessionId = UuidSchema.parse(context.sessionId);
  const owner = { organizationId, personId };
  return getDatabase().begin(async (sql) => {
    // Take organization and workspace locks before the person, login and
    // memberships. Recheck the writer roles after obtaining those locks.
    const workspaces = await sql<{ id: string }[]>`
      select w.id from allrice_organizations o
      join allrice_workspaces w on w.organization_id=o.id and w.archived_at is null
      where o.id=${organizationId} and o.archived_at is null and o.slug<>'allrice-platform'
        and exists(select 1 from allrice_memberships m
          where m.organization_id=o.id and m.user_id=${personId} and m.active
            and m.role in ('admin','member') and (m.workspace_id is null or m.workspace_id=w.id))
      order by w.id for share of o,w`;
    const workspaceIds = workspaces.map(({ id }) => id);
    const memberships = await sql<{ workspace_id: string | null }[]>`
      with person as materialized (
        select id from allrice_users where id=${personId} and status='active' for no key update
      ), login as materialized (
        select s.user_id from person u join allrice_sessions s on s.user_id=u.id
        where s.id=${sessionId}
          and s.revoked_at is null and s.expires_at>clock_timestamp()
        for share of s
      )
      select m.workspace_id from login join allrice_memberships m on m.user_id=login.user_id
      where m.organization_id=${organizationId} and m.active and m.role in ('admin','member')
        and (m.workspace_id is null or m.workspace_id=any(${workspaceIds}::uuid[]))
      order by m.id for share of m`;
    const memberWorkspaces = new Set(
      memberships.map(({ workspace_id }) => workspace_id),
    );
    const writable = workspaceIds.filter(
      (id) => memberWorkspaces.has(null) || memberWorkspaces.has(id),
    );
    if (
      !writable.length ||
      (context.workspaceId !== null &&
        !writable.includes(context.workspaceId.toLowerCase())) ||
      !hasDEntryPersonRelease(await readDEntryReleasePolicy(sql, true), owner)
    )
      throw new DataAccessError('authorization_denied');
    const assignments = await sql<{ id: string }[]>`
      select a.id ${entryAssignmentCandidates(sql, owner)}
        and a.workspace_id=any(${writable}::uuid[])
      order by a.workspace_id,a.id for share of a nowait`;
    const assigned = assignments.map(({ id }) => id);
    if (!assigned.length) return null;
    // The login row is locked, but its expiry can pass while taking the
    // assignment locks. Use the database clock immediately before writing.
    await assertDEntryEntryLogin(sql, personId, sessionId);
    // Match the general-instance writer's ID and revision, and publish its
    // usual scoped insert hint once per affected workspace in this commit.
    // Targetless ON CONFLICT DO NOTHING lets PostgreSQL arbitrate all overlapping
    // unique constraints on allrice_employee_instances (pkey, tenant/owner keys,
    // and partial general index) during concurrent speculative inserts.
    await sql`
      with inserted as (
        insert into allrice_employee_instances
          (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id)
        select a.id,a.organization_id,a.workspace_id,a.user_id,a.id,'general',a.employee_version_id
        ${entryAssignmentCandidates(sql, owner)}
          and a.id=any(${assigned}::uuid[])
        order by a.workspace_id,a.id on conflict do nothing
        returning organization_id,workspace_id,owner_id
      )
      select pg_notify('allrice_d_entry_authority',jsonb_build_object(
        'schema',current_schema(),'table','allrice_employee_instances','id',null,
        'organizationId',organization_id::text,'workspaceId',workspace_id::text,'personId',owner_id::text
      )::text) from (select distinct organization_id,workspace_id,owner_id from inserted) scopes`;
    // Match ensureGeneralEmployeeInstances' deterministic ORDER BY id lock order
    // while scoping rows to this tenant/workspace/owner general cohort.
    await sql`
      insert into allrice_employee_instance_revisions(instance_id,revision,profile,operation)
      select id,1,'{}'::jsonb,'create' from allrice_employee_instances
      where id=any(${assigned}::uuid[])
        and organization_id=${organizationId}
        and workspace_id=any(${writable}::uuid[])
        and owner_id=${personId}
        and assignment_id=id
        and kind='general'
      order by id on conflict do nothing`;
    const selection = await firstDEntryEmployee(sql, context, personId);
    // An empty scope is valid. Expiry during materialization must roll back
    // the new instances, initial revisions and transactional insert hints.
    await assertDEntryEntryLogin(sql, personId, sessionId);
    return selection;
  });
}

async function assertDEntryEntryLogin(
  sql: TransactionSql,
  personId: string,
  sessionId: string,
) {
  const [live] = await sql`select 1 from allrice_sessions
    where id=${sessionId} and user_id=${personId}
      and revoked_at is null and expires_at>clock_timestamp()`;
  if (!live) throw new DataAccessError('authentication_required');
}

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
  const sql = proof?.tx ?? getDatabase();
  if (!(await readDEntryOrganizationRelease(identity, sql)).released)
    throw new DataAccessError('authorization_denied');
  if (identity.threadId) {
    // The same read that checks execution generation also rejects a known
    // prior-disk origin. This includes a saved Workbench selection before it
    // can bypass the no-thread discovery path.
    const [thread] = await sql<
      {
        execution_generation: string;
        disk_status: 'available' | 'missing' | 'purged' | 'unavailable';
      }[]
    >`select s.execution_generation,
        case when v.vm_id is null or ${accountThreadRootOnDisk(sql)} then 'available'
             when v.phase='deleted' and not v.disk_retained and ${accountThreadRootRecorded(sql, true)} then 'missing'
             when ${accountThreadOnPurgedPriorDisk(sql)} then 'purged'
             when ${accountThreadRootRecorded(sql)} then 'unavailable'
             else 'available' end as disk_status
      from allrice_chat_sessions s
      left join person_virtual_machines v
        on v.person_id=s.owner_id and v.organization_id=s.organization_id
      where s.id=${identity.threadId} and s.organization_id=${identity.organizationId}
        and s.workspace_id=${identity.workspaceId} and s.owner_id=${identity.personId}`;
    if (!thread) throw new DataAccessError('not_found');
    if (thread.execution_generation !== '4.0')
      throw new DataAccessError('authorization_denied');
    if (thread.disk_status === 'missing')
      throw new DataAccessError('not_found');
    if (thread.disk_status === 'purged')
      throw new DEntrySavedThreadUnavailable();
    // An unresolved root can still be on a retained disk. Only a proven
    // purge makes the saved target permanently unavailable.
    if (thread.disk_status === 'unavailable')
      throw new Error('D_ENTRY_THREAD_DISK_UNAVAILABLE');
  }
  return identity;
}

/** Read pinned 4.0 history independently of a live page or guest. Archived
 * employees retain owner history; neither the list nor its cursor grants execution. */
export async function readDEntrySessionArchivePage(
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
  const database = getDatabase();
  const { page, lane } = await database.begin(
    'isolation level repeatable read read only',
    async (sql) => {
      if (
        !(await readContentPrincipal(scope, sql)) ||
        !(
          await readDEntryOrganizationRelease(
            {
              organizationId: scope.organizationId,
              personId,
            },
            sql,
          )
        ).released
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
      const page = await readDEntrySidebarSessionPage(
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
      return { page, lane };
    },
  );
  const [current] = await database<
    {
      value: string | null;
      eligible: boolean;
      cutover: unknown;
    }[]
  >`
    with principal as (${contentPrincipalQuery(scope, database)}),
      release as (${dEntryOrganizationReleaseQuery(database, scope.organizationId, false)}),
      cutover as (${dEntryCutoverSettingQuery(database)})
    select release.value,release.eligible,(select value from cutover) as cutover
    from principal cross join release`;
  if (
    !current ||
    !resolveDEntryOrganizationRelease(current, {
      organizationId: scope.organizationId,
      personId,
    }).released ||
    (current.cutover === null
      ? 'legacy'
      : parseDEntryCutoverSetting(current.cutover).state) !== lane
  )
    throw new DataAccessError('authorization_denied');
  return page;
}

type DirectoryOptions = {
  allowEmployeeOnly?: boolean;
  documentOnly?: boolean;
  accountVmId?: string;
  accountWorkspaceOnly?: boolean;
  requireEmployeeAnchor?: true;
  activeDraftThreadId?: string;
  nativeSessionIds?: readonly string[];
  anchorThreadId?: string | null;
  retainThreadId?: string;
  transaction?: TransactionSql;
  cursor?: string;
  limit?: number;
};

const accountDirectoryCursorSchema = z.object({
  updatedAt: z.string().datetime(),
  id: UuidSchema,
  pinned: z.boolean().default(false),
});

function decodeAccountDirectoryCursor(cursor: string | undefined) {
  if (!cursor) return null;
  try {
    return accountDirectoryCursorSchema.parse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
    );
  } catch {
    throw new DataAccessError('not_found');
  }
}

function encodeAccountDirectoryCursor(row: {
  pinned_at: Date | null;
  cursor_updated_at: string;
  id: string;
}) {
  return Buffer.from(
    JSON.stringify({
      updatedAt: row.cursor_updated_at,
      id: row.id,
      pinned: row.pinned_at !== null,
    }),
  ).toString('base64url');
}

type DirectoryIdentity = Pick<
  DEntryIdentity,
  | 'organizationId'
  | 'workspaceId'
  | 'personId'
  | 'employeeInstanceId'
  | 'threadId'
>;

async function readDirectoryEmployees(
  sql: TransactionSql,
  identity: DirectoryIdentity,
  documentOnly?: boolean,
) {
  const rows = await sql<
    {
      id: string;
      kind: string;
      profile: unknown;
      assignment_id: string;
      employee_version_id: string;
      employee_id: string;
      name: string;
      inherited_accent: string | null;
      is_default: boolean;
      is_rice: boolean;
      order_revision: number;
    }[]
  >`
    select i.id,i.kind,i.profile,a.id assignment_id,a.employee_version_id,
      v.employee_id,v.name,a.is_default,v.manifest#>>'{appearance,accentColor}' inherited_accent,
      i.kind='general' and ${personalInstanceNameSql(sql)} is_rice,
      coalesce(pref.revision,0) order_revision
    from allrice_employee_instances i
    ${employeeSidebarOrderJoin(sql, identity)}
    ${activeDirectoryAssignments(sql)}
    and i.organization_id=${identity.organizationId} and i.workspace_id=${identity.workspaceId}
    and i.owner_id=${identity.personId}
    ${documentOnly ? sql`and i.id=${identity.employeeInstanceId}` : sql``}
    order by pref.position nulls last,i.kind desc,i.created_at,i.id`;
  return {
    orderRevision: rows[0]?.order_revision ?? 0,
    employees: rows.map((row) => {
      const profile = EmployeeInstanceProfileSchema.parse(row.profile);
      const accentColor =
        profile.appearance?.accentColor ??
        EmployeeAccentColorSchema.safeParse(row.inherited_accent).data;
      const currentVersion = {
        id: row.employee_version_id,
        manifest: {
          name: profile.name ?? row.name,
          description: profile.description,
          appearance: accentColor
            ? { ...profile.appearance, accentColor }
            : profile.appearance,
        },
      };
      return {
        id: row.assignment_id,
        instanceId: row.id,
        employeeId: row.employee_id,
        isDefault: row.is_default && row.kind === 'general',
        canRename: row.kind === 'custom' || row.is_rice,
        canArchive: !row.is_rice,
        currentVersion,
        versions: [currentVersion],
      };
    }),
  };
}

async function readAccountDirectorySessions(
  sql: TransactionSql,
  { organizationId, workspaceId, personId, threadId }: DirectoryIdentity,
  vmId: string,
  employeeIds: string[],
  options: {
    cursor?: string;
    limit?: number;
    nativeSessionIds?: readonly string[];
    anchorThreadId?: string | null;
    retainThreadId?: string;
    activeDraftThreadId?: string;
  } = {},
) {
  // Native calls identify candidates, never grants. Intersect the entire
  // request with the same release, ownership and publication predicates.
  const candidates = options.nativeSessionIds && [
    ...new Set(options.nativeSessionIds),
  ];
  const cursor = decodeAccountDirectoryCursor(options.cursor);
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 200);
  if (candidates?.length === 0)
    return { sessions: [], roots: [], nextCursor: null };
  type DirectorySessionRow = {
    id: string;
    employee_assignment_id: string;
    employee_instance_id: string;
    employee_version_id: string;
    employee_name: string;
    native_workspace_id: string | null;
    native_session_id: string | null;
    team_session: boolean;
    awaiting_first_prompt: boolean;
    title: string;
    created_at: Date;
    updated_at: Date;
    cursor_updated_at: string;
    pinned_at: Date | null;
    active_run_ids: string[];
    pending_approval: boolean;
    pending_question: boolean;
    native_task_state: DEntryTaskQueueState | null;
    native_terminal_turn: unknown;
  };
  const sessionJoins = sql`
      from allrice_chat_sessions s
      left join allrice_d_entry_employee_sessions n on n.thread_id=s.id and n.vm_id=${vmId}
        and n.organization_id=s.organization_id and n.workspace_id=s.workspace_id
        and n.person_id=s.owner_id and n.employee_instance_id=s.employee_instance_id
        and n.parent_native_session_id is null
      join allrice_employee_instances i on i.id=s.employee_instance_id
      join allrice_employee_versions v on v.id=s.employee_version_id`;
  const visibleSessions = sql`
      where s.organization_id=${organizationId} and s.workspace_id=${workspaceId} and s.owner_id=${personId}
        and s.employee_instance_id=any(${employeeIds}::uuid[])
        and s.archived_at is null and s.visibility='private' and s.execution_generation='4.0'
        ${candidates ? sql`and n.native_session_id=any(${candidates}::text[])` : sql``}
        and not ${accountBrandMediaRoot(sql)} and ${accountDelegationPublished(sql)}
        and (
          n.native_session_id is not null
          or exists (
            select 1 from person_virtual_machines v
            where v.person_id=s.owner_id and v.organization_id=s.organization_id
              and v.vm_id=${vmId} and ${accountThreadOnPurgedPriorDisk(sql)}
          )
        )`;
  const queryRows = (
    filterThreadId: string | null,
    pageCursor: ReturnType<typeof decodeAccountDirectoryCursor>,
    pageLimit: number,
  ) => {
    const draftThreadId =
      filterThreadId && filterThreadId === options.retainThreadId
        ? filterThreadId
        : options.activeDraftThreadId;
    return sql<DirectorySessionRow[]>`
      select s.id,s.employee_assignment_id,s.employee_instance_id,s.employee_version_id,
        s.title,s.created_at,s.updated_at,
        to_char(s.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_updated_at,
        s.pinned_at,n.native_workspace_id,n.native_session_id,
        task.state native_task_state,task.terminal_turn native_terminal_turn,
        coalesce(case when ${personalInstanceNameSql(sql)} then i.profile->>'name' end,v.name) employee_name,
        ${accountDelegationPrepared(sql)} team_session,
        ${
          draftThreadId
            ? sql`(s.id=${draftThreadId} and ${accountThreadAwaitingFirstPrompt(sql)})`
            : sql`false`
        } awaiting_first_prompt,
        array(select er.run_id from allrice_employee_runs er join allrice_runs r on r.id=er.run_id
          and r.organization_id=er.organization_id and r.workspace_id=er.workspace_id and r.owner_id=er.owner_id
          where er.session_id=s.id and er.organization_id=s.organization_id and er.workspace_id=s.workspace_id
            and r.state in ('queued','running') order by er.run_id) active_run_ids,
        exists(select 1 from allrice_employee_runs er
          join allrice_approval_requests a on a.run_id=er.run_id
            and a.organization_id=er.organization_id and a.workspace_id=er.workspace_id
          join allrice_runtime_operations op on op.id=a.resource_id
            and op.organization_id=a.organization_id and op.workspace_id=a.workspace_id
          where er.session_id=s.id and er.owner_id=${personId}
            and a.runtime_request->>'respondentId'=${personId}
            and a.status='pending' and a.runtime_response is null and a.runtime_revoked_at is null
            and a.runtime_expires_at>now() and op.snapshot->>'status'='waiting_user') pending_approval,
        exists(select 1 from allrice_employee_runs er join allrice_runs r on r.id=er.run_id
          join allrice_task_questions q on q.run_id=er.run_id and q.pending
          where er.session_id=s.id and er.owner_id=${personId} and r.state in ('queued','running')) pending_question
      ${sessionJoins}
      left join lateral (
        select q.state, case when q.native_message_id is not null and q.native_receipt_id is not null
          then q.input->${terminalTurnKey}::text end as terminal_turn
        from (
          select * from allrice_d_entry_task_queue
          where thread_id=s.id and vm_id=n.vm_id
            and native_session_id=n.native_session_id
          order by position desc limit 1
        ) q
        where q.person_id=s.owner_id and q.organization_id=s.organization_id
          and q.workspace_id=s.workspace_id and q.thread_id=s.id
          and q.employee_instance_id=s.employee_instance_id
      ) task on true
      ${visibleSessions}
        ${filterThreadId ? sql`and s.id=${filterThreadId}` : sql``}
        and (${draftThreadId ? sql`s.id=${draftThreadId} or ` : sql``}
          not ${accountThreadAwaitingFirstPrompt(sql)})
        and (
          ${pageCursor?.updatedAt ?? null}::text::timestamptz is null
          or ((s.pinned_at is not null and s.archived_at is null), s.updated_at, s.id)
            < (${pageCursor?.pinned ?? false}, ${pageCursor?.updatedAt ?? null}::text::timestamptz, ${pageCursor?.id ?? null}::uuid)
        )
      order by (s.pinned_at is not null and s.archived_at is null) desc,s.updated_at desc,s.id desc
      limit ${pageLimit}`;
  };
  // Keyset-paginated projection in PG (AGENTS.md D2): bounded page fetch with
  // exact ordering; when page 1 omits an older selected anchor thread, fetch
  // that single anchor row directly rather than scanning the entire table.
  const fetched = await queryRows(
    threadId,
    cursor,
    candidates?.length ?? limit + 1,
  );
  const page = candidates ? fetched : fetched.slice(0, limit);
  const last = page.at(-1);
  const nextCursor =
    !candidates && fetched.length > limit && last
      ? encodeAccountDirectoryCursor(last)
      : null;
  if (!candidates && !cursor && !threadId)
    for (const id of [options.anchorThreadId, options.retainThreadId]) {
      if (!id || page.some((row) => row.id === id)) continue;
      // Keep the previous Composer authorized while the new one opens.
      // An unpublished source is still excluded from normal history pages.
      const [anchor] = await queryRows(id, null, 1);
      if (anchor) page.push(anchor);
    }
  const workCounts =
    !candidates && !threadId
      ? new Map(
          (
            await sql<{ employee_instance_id: string; count: number }[]>`
              select s.employee_instance_id,count(*)::int count
              ${sessionJoins}
              ${visibleSessions}
                and not ${accountThreadAwaitingFirstPrompt(sql)}
                and not ${accountDelegationPrepared(sql)}
              group by s.employee_instance_id
            `
          ).map(({ employee_instance_id, count }) => [
            employee_instance_id,
            count,
          ]),
        )
      : undefined;
  const rows = page;
  return {
    workCounts,
    sessions: rows.map((row) => ({
      id: row.id,
      organizationId,
      workspaceId,
      ownerId: personId,
      employeeAssignmentId: row.employee_assignment_id,
      employeeInstanceId: row.employee_instance_id,
      employeeVersionId: row.employee_version_id,
      employeeName: row.employee_name,
      title: row.title,
      visibility: 'private' as const,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      archivedAt: null,
      ...(row.awaiting_first_prompt && { awaitingFirstPrompt: true as const }),
      pinnedAt: row.pinned_at?.toISOString() ?? null,
      activeRunIds: row.active_run_ids,
      running: row.active_run_ids.length > 0,
      ...(row.native_task_state && {
        nativeTask: {
          state: row.native_task_state,
          ...(typeof row.native_terminal_turn === 'number' &&
            Number.isSafeInteger(row.native_terminal_turn) &&
            row.native_terminal_turn >= 0 && {
              terminalTurn: row.native_terminal_turn,
            }),
        },
      }),
      pendingInteraction: row.pending_approval
        ? ('approval' as const)
        : row.pending_question
          ? ('question' as const)
          : undefined,
      ...(row.team_session && { teamSession: true }),
    })),
    roots: rows.flatMap((row) =>
      row.native_session_id && row.native_workspace_id
        ? [
            DEntryAccountWorkbenchRootSchema.parse({
              vmId,
              organizationId,
              workspaceId,
              personId,
              threadId: row.id,
              employeeInstanceId: row.employee_instance_id,
              nativeWorkspaceId: row.native_workspace_id,
              nativeSessionId: row.native_session_id,
            }),
          ]
        : [],
    ),
    nextCursor,
  };
}

async function readLegacyDirectorySessions(
  sql: TransactionSql,
  scope: RequestContext,
  employeeIds: string[],
  threadId: string | null,
  signal: AbortSignal,
) {
  const sessions = [];
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await readDEntrySidebarSessionPage(
      scope,
      scope.workspaceId!,
      employeeIds,
      cursor,
      sql,
      threadId ? { threadId, includeTeamSessions: true } : {},
    );
    sessions.push(...page.sessions);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return sessions;
}

export async function readDEntryEmployeeDirectory(
  context: RequestContext,
  input: unknown,
  signal: AbortSignal,
  options: DirectoryOptions = {},
) {
  return (
    await readDEntryEmployeeDirectoryProjection(context, input, signal, options)
  ).workspace;
}

/** Account sessions and native addresses are projected from one read cut. */
export async function readDEntryEmployeeDirectoryProjection(
  context: RequestContext,
  input: unknown,
  signal: AbortSignal,
  options: DirectoryOptions,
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
    const { policy, released } = await readDEntryOrganizationRelease(
      identity,
      sql,
    );
    if (!released) throw new DEntryAccountDirectoryDenied();
    const principal = await readContentPrincipal(scope, sql);
    if (!principal) {
      if (employee) throw new DataAccessError('authorization_denied');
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
      throw new DEntryAccountDirectoryDenied();
    }
    if (
      options.accountVmId &&
      !scope.memberships.some(
        (membership) =>
          membership.active &&
          membership.userId === identity.personId &&
          membership.organizationId === identity.organizationId &&
          (membership.workspaceId === null ||
            membership.workspaceId === identity.workspaceId),
      )
    )
      throw new DataAccessError('authorization_denied');
    if (options.documentOnly)
      await getEmployeeInstance(scope, identity.employeeInstanceId, sql);
    const { employees, orderRevision } = await readDirectoryEmployees(
      sql,
      identity,
      options.documentOnly,
    );
    const employeeIds = employees.map(({ instanceId }) => instanceId);
    if (
      (employee || options.requireEmployeeAnchor) &&
      !employeeIds.includes(identity.employeeInstanceId.toLowerCase())
    )
      throw new DEntryAccountDirectoryDenied();
    signal.throwIfAborted();
    const threadId = options.documentOnly ? identity.threadId : null;
    const account = options.accountVmId
      ? await readAccountDirectorySessions(
          sql,
          { ...identity, threadId },
          UuidSchema.parse(options.accountVmId),
          employeeIds,
          {
            nativeSessionIds: options.nativeSessionIds,
            cursor: options.cursor,
            limit: options.limit,
            anchorThreadId:
              options.cursor === undefined && options.limit === undefined
                ? (options.anchorThreadId ?? identity.threadId)
                : null,
            retainThreadId: options.retainThreadId,
            activeDraftThreadId: options.activeDraftThreadId,
          },
        )
      : undefined;
    const sessions: (Awaited<
      ReturnType<typeof readLegacyDirectorySessions>
    >[number] &
      Pick<
        DEntryAccountDirectory['workspace']['sessions'][number],
        'nativeTask' | 'awaitingFirstPrompt'
      >)[] =
      account?.sessions ??
      (await readLegacyDirectorySessions(
        sql,
        scope,
        employeeIds,
        threadId,
        signal,
      ));
    if (
      identity.threadId &&
      options.nativeSessionIds === undefined &&
      options.cursor === undefined &&
      options.limit === undefined &&
      (!sessions.some(
        (thread) =>
          thread.id === identity.threadId &&
          (thread.employeeInstanceId ?? thread.employeeAssignmentId) ===
            identity.employeeInstanceId,
      ) ||
        (account &&
          !account.roots.some(
            (root) =>
              root.threadId === identity.threadId &&
              root.employeeInstanceId === identity.employeeInstanceId,
          )))
    )
      throw new DataAccessError('not_found');
    const workCounts = account?.workCounts;
    const materialsScienceEnabled =
      options.accountVmId && options.nativeSessionIds === undefined
        ? await isOrganizationMaterialsSciencePackEnabled(
            identity.organizationId,
            sql,
          )
        : undefined;
    return {
      employees: employees.map((employee) => ({
        ...employee,
        ...(workCounts && {
          workCount: workCounts.get(employee.instanceId) ?? 0,
        }),
      })),
      orderRevision,
      materialsScienceEnabled,
      sessions,
      roots: account?.roots ?? [],
      nextCursor: account?.nextCursor ?? null,
      revision: policy.revision,
      principal,
    };
  };
  const result = await (options.transaction
    ? read(options.transaction)
    : getDatabase().begin('isolation level repeatable read read only', read));
  // The transaction branch uses one repeatable-read snapshot supplied by
  // account admission. The outer publisher still verifies live authority.
  let currentPrincipal: Awaited<ReturnType<typeof readContentPrincipal>> =
    result.principal;
  if (
    !options.transaction ||
    !usesContentPrincipalReadSnapshot(scope, options.transaction)
  ) {
    if (!employee || options.accountVmId)
      currentPrincipal = await readContentPrincipal(scope, options.transaction);
    const current = employee
      ? sameDEntryIdentity(
          await requireDEntryNativeIdentity(context, selection),
          employee,
        )
      : Boolean(currentPrincipal);
    const currentPolicy = await readDEntryReleasePolicy(options.transaction);
    if (!current || currentPolicy.revision !== result.revision)
      throw new DataAccessError('authorization_denied');
  }
  signal.throwIfAborted();
  return {
    workspace: {
      organizationId: identity.organizationId,
      workspaceId: identity.workspaceId,
      viewerId: identity.personId,
      employees: result.employees,
      employeeOrderRevision: result.orderRevision,
      sessions: result.sessions,
      ...(options.accountVmId && {
        writable: currentPrincipal?.writable === true,
      }),
      ...(result.materialsScienceEnabled !== undefined && {
        materialsScienceEnabled: result.materialsScienceEnabled,
      }),
    },
    roots: result.roots,
    ...(options.cursor !== undefined ||
    options.limit !== undefined ||
    result.nextCursor !== null
      ? { nextCursor: result.nextCursor }
      : {}),
  };
}
