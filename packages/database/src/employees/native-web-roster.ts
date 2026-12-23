import { createHash } from 'node:crypto';
import type postgres from 'postgres';
import {
  UuidSchema,
  type DEntryIdentity,
  type EmployeeAccentColor,
  type RequestContext,
} from '@allrice/contracts';
import { getDatabase } from '../core/client.ts';
import { DataAccessError } from '../data.ts';
import { PersonVmError } from '@allrice/person-vm';
import { employeeDisplayAccentSql } from './employee-instance-policy.ts';
import {
  activeAssignmentPredicate,
  ensureGeneralEmployeeInstances,
  listEmployeeInstances,
  lockEmployeeInstanceAdmissionIdentity,
} from './employee-instances.ts';

export type PersonNativeWebRoster = Readonly<{
  personId: string;
  organizationId: string;
  entries: readonly Readonly<{
    workspaceId: string;
    employeeInstanceId: string;
    employeeRevision: number;
    employeeVersionId: string;
  }>[];
  digest: string;
}>;

/** Trusted host only. Materializes existing assignments, never assigns an
 * employee, creates a Run, reads history, or accepts a browser-supplied roster.
 * The page's selected workspace is not the person's complete VM roster. */
export async function preparePersonNativeWebRoster(
  context: RequestContext,
  sql = getDatabase(),
): Promise<PersonNativeWebRoster> {
  return sql.begin(async (tx) => {
    await tx`set local lock_timeout='400ms'`;
    return (await readRoster(context, tx, 'prepare')).roster;
  });
}

export async function preparePersonNativeWebRosterInTransaction(
  context: RequestContext,
  tx: Tx,
  signal?: AbortSignal,
  admitMaterialization?: () => Promise<void>,
): Promise<PersonNativeWebRoster> {
  return (
    await readRoster(context, tx, 'prepare', signal, admitMaterialization)
  ).roster;
}

/** Same current authority and complete roster, without materializing assignments.
 * An unprepared general instance is not an absent employee or an unchanged digest. */
export async function readPersonNativeWebRoster(
  context: RequestContext,
  sql = getDatabase(),
): Promise<PersonNativeWebRoster> {
  return sql.begin(async (tx) => {
    await tx`set local lock_timeout='400ms'`;
    return readPersonNativeWebRosterInTransaction(context, tx);
  });
}

export async function readPersonNativeWebRosterInTransaction(
  context: RequestContext,
  tx: Tx,
  signal?: AbortSignal,
): Promise<PersonNativeWebRoster> {
  return (await readRoster(context, tx, 'read', signal)).roster;
}

type RosterOwner = { personId: string; organizationId: string };
type Tx = postgres.TransactionSql;

function rosterWorkspaces(
  tx: Tx,
  { personId, organizationId }: RosterOwner,
  whenEnabled = false,
  sessionId?: string,
) {
  return tx<{ id: string }[]>`
      select w.id from allrice_workspaces w
      join allrice_organizations o on o.id=w.organization_id and o.archived_at is null
      join allrice_users u on u.id=${personId} and (u.status='active' or (${whenEnabled} and u.status='disabled'))
      where w.organization_id=${organizationId} and w.archived_at is null
        ${
          sessionId
            ? tx`and exists(select 1 from allrice_sessions s
          where s.id=${sessionId} and s.user_id=u.id and s.revoked_at is null
            and s.expires_at>clock_timestamp())`
            : tx``
        }
        and exists(select 1 from allrice_memberships m
          where m.organization_id=w.organization_id and m.user_id=u.id and m.active
            and m.role in ('admin','member') and (m.workspace_id is null or m.workspace_id=w.id))
      order by w.id`;
}

/** The task manager only discovers already materialized, active employees.
 * It does not prepare assignments or inspect any VM or disk state. */
export async function readPersonAutomationRoster(
  context: RequestContext,
  signal: AbortSignal,
  sql = getDatabase(),
) {
  const roster = await sql.begin(
    'isolation level repeatable read read only',
    (tx) => readPersonAutomationRosterInTransaction(context, signal, tx),
  );
  return roster.map(({ employee }) => employee);
}

export async function readPersonAutomationRosterInTransaction(
  context: RequestContext,
  signal: AbortSignal,
  tx: Tx,
): Promise<
  {
    employee: {
      id: string;
      name: string;
      workspaceId: string;
      accentColor?: EmployeeAccentColor;
    };
    identity: DEntryIdentity;
  }[]
> {
  if (context.actor.type !== 'user')
    throw new DataAccessError('authentication_required');
  const owner = {
    personId: context.actor.id,
    organizationId: context.organizationId,
  };
  signal.throwIfAborted();
  const workspaces = await rosterWorkspaces(
    tx,
    owner,
    false,
    context.sessionId,
  );
  if (!workspaces.length) throw new DataAccessError('authorization_denied');
  signal.throwIfAborted();
  const rows = await tx<
    {
      id: string;
      name: string;
      workspaceId: string;
      revision: number;
      version: string;
      accent: EmployeeAccentColor | null;
    }[]
  >`
      select i.id,coalesce(i.profile->>'name',v.name) as name,
        i.workspace_id as "workspaceId",i.revision,v.id as version,
        ${employeeDisplayAccentSql(tx)} as accent
      from allrice_employee_instances i
      join allrice_employee_assignments a on a.id=i.assignment_id and a.user_id=i.owner_id
        and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
      join allrice_employees e on e.id=a.employee_id and e.organization_id=a.organization_id
        and e.workspace_id=a.workspace_id
      join allrice_employee_versions v on v.id=a.employee_version_id and v.employee_id=e.id
        and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id
      where i.organization_id=${owner.organizationId} and i.owner_id=${owner.personId}
        and i.workspace_id=any(${workspaces.map(({ id }) => id)}::uuid[])
        and i.archived_at is null and ${activeAssignmentPredicate(tx)}
        and coalesce(i.profile->>'name',v.name)<>''
      order by i.workspace_id,i.kind desc,i.created_at,i.id`;
  signal.throwIfAborted();
  return rows.map(({ id, name, workspaceId, revision, version, accent }) => ({
    employee: { id, name, workspaceId, ...(accent && { accentColor: accent }) },
    identity: {
      ...owner,
      workspaceId,
      employeeInstanceId: id,
      employeeRevision: revision,
      employeeVersionId: version,
      threadId: null,
    },
  }));
}

function hasAssignmentRoot(tx: Tx) {
  return tx`exists(select 1 from allrice_employee_instances i
    join allrice_employee_instance_revisions r on r.instance_id=i.id and r.revision=1
    where i.id=a.id and i.assignment_id=a.id
      and i.organization_id=a.organization_id and i.workspace_id=a.workspace_id
      and i.owner_id=a.user_id)`;
}

function rosterAssignments(
  tx: Tx,
  { personId, organizationId }: RosterOwner,
  workspaceId: string,
  lock = false,
) {
  return tx<{ id: string; employee_id: string; materialized: boolean }[]>`
        select a.id,a.employee_id,${hasAssignmentRoot(tx)} materialized
        from allrice_employee_assignments a
        join allrice_employees e on e.id=a.employee_id and e.organization_id=a.organization_id
          and e.workspace_id=a.workspace_id and e.status='active'
        join allrice_employee_versions v on v.id=a.employee_version_id and v.employee_id=e.id
          and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id
        where a.organization_id=${organizationId} and a.workspace_id=${workspaceId}
          and a.user_id=${personId} and a.active
          and not exists(select 1 from allrice_platform_employee_tenant_assignments d
            where d.organization_id=a.organization_id and d.workspace_id=a.workspace_id
              and d.tenant_employee_id=e.id and not d.active)
        order by a.id ${lock ? tx`for share of a` : tx``}`;
}

/** Capacity only. These are the administrator's existing include/default
 * choices that synchronization would materialize for a writable member. */
function pendingAssignments(
  tx: Tx,
  { personId, organizationId }: RosterOwner,
  workspaceId: string,
) {
  return tx<
    { id: string | null; employee_id: string; materialized: boolean }[]
  >`
    select a.id,d.tenant_employee_id employee_id,${hasAssignmentRoot(tx)} materialized
    from allrice_platform_employee_tenant_assignments d
    join allrice_employees e on e.id=d.tenant_employee_id
      and e.organization_id=d.organization_id and e.workspace_id=d.workspace_id and e.status='active'
    join allrice_employee_versions v on v.id=d.tenant_employee_version_id and v.employee_id=e.id
      and v.organization_id=e.organization_id and v.workspace_id=e.workspace_id
    left join allrice_employee_assignments a on a.organization_id=d.organization_id
      and a.workspace_id=d.workspace_id and a.employee_id=e.id and a.user_id=${personId}
    where d.organization_id=${organizationId} and d.workspace_id=${workspaceId} and d.active
      and not exists(select 1 from allrice_platform_employee_tenant_assignments withdrawn
        where withdrawn.organization_id=d.organization_id and withdrawn.workspace_id=d.workspace_id
          and withdrawn.tenant_employee_id=e.id and not withdrawn.active)
      and (a.selection_mode='include' or (d.inherit_by_default and coalesce(a.selection_mode,'inherit')='inherit'))`;
}

export type NativeWebCapacityEntry = {
  assignmentId: string | null;
  employeeId: string;
  workspaceId: string;
};

export function rosterOwnerKey({ organizationId, personId }: RosterOwner) {
  return `${organizationId.toLowerCase()}:${personId.toLowerCase()}`;
}

/** O(1)-SQL batched equivalent of readNativeWebEmployeeIds across any number
 * of owners and workspaces. Preserves exact per-owner map semantics. */
export async function readNativeWebEmployeeIdsBatch(
  tx: Tx,
  owners: readonly RosterOwner[],
  whenEnabled = false,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const result = new Map<string, Map<string, NativeWebCapacityEntry>>();
  const unique: RosterOwner[] = [];
  for (const owner of owners) {
    const key = rosterOwnerKey(owner);
    if (result.has(key)) continue;
    result.set(key, new Map());
    unique.push({
      organizationId: owner.organizationId.toLowerCase(),
      personId: owner.personId.toLowerCase(),
    });
  }
  if (!unique.length) return result;
  const orgIds = unique.map(({ organizationId }) => organizationId);
  const personIds = unique.map(({ personId }) => personId);
  const rows = await tx<
    {
      organization_id: string;
      person_id: string;
      workspace_id: string;
      assignment_id: string | null;
      employee_id: string;
      materialized: boolean;
      instance_id: string | null;
    }[]
  >`
    with targets(organization_id, person_id) as (
      select distinct t.org_id, t.person_id
      from unnest(${tx.array(orgIds)}::uuid[], ${tx.array(personIds)}::uuid[]) as t(org_id, person_id)
    ),
    workspaces as (
      select t.organization_id, t.person_id, w.id as workspace_id
      from targets t
      join allrice_organizations o on o.id=t.organization_id and o.archived_at is null
      join allrice_users u on u.id=t.person_id and (u.status='active' or (${whenEnabled} and u.status='disabled'))
      join allrice_workspaces w on w.organization_id=t.organization_id and w.archived_at is null
      where exists(select 1 from allrice_memberships m
        where m.organization_id=w.organization_id and m.user_id=u.id and m.active
          and m.role in ('admin','member') and (m.workspace_id is null or m.workspace_id=w.id))
    ),
    active_assignments as (
      select w.organization_id, w.person_id, w.workspace_id,
        a.id as assignment_id, a.employee_id, ${hasAssignmentRoot(tx)} as materialized
      from workspaces w
      join allrice_employee_assignments a on a.organization_id=w.organization_id
        and a.workspace_id=w.workspace_id and a.user_id=w.person_id and a.active
      join allrice_employees e on e.id=a.employee_id and e.organization_id=a.organization_id
        and e.workspace_id=a.workspace_id and e.status='active'
      join allrice_employee_versions v on v.id=a.employee_version_id and v.employee_id=e.id
        and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id
      where not exists(select 1 from allrice_platform_employee_tenant_assignments d
        where d.organization_id=a.organization_id and d.workspace_id=a.workspace_id
          and d.tenant_employee_id=e.id and not d.active)
    ),
    pending_assignments as (
      select w.organization_id, w.person_id, w.workspace_id,
        a.id as assignment_id, d.tenant_employee_id as employee_id, ${hasAssignmentRoot(tx)} as materialized
      from workspaces w
      join allrice_platform_employee_tenant_assignments d
        on d.organization_id=w.organization_id and d.workspace_id=w.workspace_id and d.active
      join allrice_employees e on e.id=d.tenant_employee_id
        and e.organization_id=d.organization_id and e.workspace_id=d.workspace_id and e.status='active'
      join allrice_employee_versions v on v.id=d.tenant_employee_version_id and v.employee_id=e.id
        and v.organization_id=e.organization_id and v.workspace_id=e.workspace_id
      left join allrice_employee_assignments a on a.organization_id=d.organization_id
        and a.workspace_id=d.workspace_id and a.employee_id=e.id and a.user_id=w.person_id
      where ${whenEnabled}
        and not exists(select 1 from allrice_platform_employee_tenant_assignments withdrawn
          where withdrawn.organization_id=d.organization_id and withdrawn.workspace_id=d.workspace_id
            and withdrawn.tenant_employee_id=e.id and not withdrawn.active)
        and (a.selection_mode='include' or (d.inherit_by_default and coalesce(a.selection_mode,'inherit')='inherit'))
    ),
    sources as (
      select distinct on (organization_id, person_id, workspace_id, employee_id)
        organization_id, person_id, workspace_id, assignment_id, employee_id, materialized
      from (
        select *, 1 as priority from active_assignments
        union all
        select *, 2 as priority from pending_assignments
      ) combined
      order by organization_id, person_id, workspace_id, employee_id, priority
    )
    select s.organization_id, s.person_id, s.workspace_id,
      s.assignment_id, s.employee_id, s.materialized, i.id as instance_id
    from sources s
    left join allrice_employee_instances i
      on s.assignment_id is not null
      and i.organization_id=s.organization_id and i.workspace_id=s.workspace_id
      and i.owner_id=s.person_id and i.archived_at is null
      and i.assignment_id=s.assignment_id
    order by s.organization_id, s.person_id, s.workspace_id, s.employee_id, i.id`;
  signal?.throwIfAborted();
  for (const row of rows) {
    const entries = result.get(
      rosterOwnerKey({
        organizationId: row.organization_id,
        personId: row.person_id,
      }),
    );
    if (!entries) continue;
    const entry: NativeWebCapacityEntry = {
      assignmentId: row.assignment_id,
      employeeId: row.employee_id,
      workspaceId: row.workspace_id,
    };
    if (!row.materialized) {
      entries.set(
        whenEnabled || row.assignment_id === null
          ? `root:${row.employee_id}`
          : row.assignment_id,
        entry,
      );
    }
    if (row.instance_id) {
      entries.set(
        whenEnabled && row.instance_id === row.assignment_id
          ? `root:${row.employee_id}`
          : row.instance_id,
        entry,
      );
    }
  }
  return result;
}

/** The when-enabled projection counts pending assignments for enrollment.
 * Writers hold the person's fence. A read-only snapshot is advisory and neither
 * admits a disabled user nor materializes an intent. */
export async function readNativeWebEmployeeIds(
  tx: Tx,
  owner: RosterOwner,
  whenEnabled = false,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const entries = new Map<string, NativeWebCapacityEntry>();
  for (const { id: workspaceId } of await rosterWorkspaces(
    tx,
    owner,
    whenEnabled,
  )) {
    signal?.throwIfAborted();
    const assignments = await rosterAssignments(tx, owner, workspaceId);
    signal?.throwIfAborted();
    const pending = whenEnabled
      ? await pendingAssignments(tx, owner, workspaceId)
      : [];
    const sources = new Map(
      [...pending, ...assignments].map((entry) => [entry.employee_id, entry]),
    );
    const byId = new Map<string, string>();
    function include(
      id: string,
      assignmentId: string | null,
      employeeId: string,
    ) {
      entries.set(id, { assignmentId, employeeId, workspaceId });
    }
    for (const assignment of sources.values()) {
      const { id, employee_id: employeeId } = assignment;
      if (id) byId.set(id, employeeId);
      if (!assignment.materialized)
        include(
          whenEnabled || id === null ? `root:${employeeId}` : id,
          id,
          employeeId,
        );
    }
    if (!byId.size) continue;
    signal?.throwIfAborted();
    const instances = await tx<{ id: string; assignment_id: string }[]>`
      select id,assignment_id from allrice_employee_instances
      where organization_id=${owner.organizationId} and workspace_id=${workspaceId}
        and owner_id=${owner.personId} and archived_at is null
        and assignment_id=any(${tx.array([...byId.keys()])}::uuid[])`;
    for (const { id, assignment_id } of instances) {
      const employeeId = byId.get(assignment_id)!;
      include(
        whenEnabled && id === assignment_id ? `root:${employeeId}` : id,
        assignment_id,
        employeeId,
      );
    }
  }
  return entries;
}

async function readRoster(
  context: RequestContext,
  tx: Tx,
  mode: 'prepare' | 'read',
  signal?: AbortSignal,
  admitMaterialization?: () => Promise<void>,
) {
  if (context.actor.type !== 'user')
    throw new DataAccessError('authentication_required');
  const personId = UuidSchema.parse(context.actor.id),
    organizationId = UuidSchema.parse(context.organizationId);
  const owner = { personId, organizationId };
  const workspaces = await rosterWorkspaces(tx, owner);
  if (!workspaces.length) throw new DataAccessError('authorization_denied');
  const workspaceIds = workspaces.map(({ id }) => id);
  signal?.throwIfAborted();
  // Lock identity once in O(1) SQL across all authorized workspaces, preserving
  // the exact readContentPrincipal lock order before assignment SHARE locks.
  await lockEmployeeInstanceAdmissionIdentity(
    tx,
    { ...context, workspaceId: workspaceIds[0]! },
    workspaceIds,
  );
  signal?.throwIfAborted();
  const assignments = await tx<
    { id: string; employee_id: string; materialized: boolean }[]
  >`
    select a.id,a.employee_id,${hasAssignmentRoot(tx)} materialized
    from allrice_employee_assignments a
    join allrice_employees e on e.id=a.employee_id and e.organization_id=a.organization_id
      and e.workspace_id=a.workspace_id and e.status='active'
    join allrice_employee_versions v on v.id=a.employee_version_id and v.employee_id=e.id
      and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id
    where a.organization_id=${organizationId}
      and a.workspace_id=any(${tx.array(workspaceIds)}::uuid[])
      and a.user_id=${personId} and a.active
      and not exists(select 1 from allrice_platform_employee_tenant_assignments d
        where d.organization_id=a.organization_id and d.workspace_id=a.workspace_id
          and d.tenant_employee_id=e.id and not d.active)
    order by a.id for share of a`;
  signal?.throwIfAborted();
  if (mode === 'prepare') {
    const missing = assignments
      .filter((assignment) => !assignment.materialized)
      .map((assignment) => assignment.id);
    if (missing.length) {
      await admitMaterialization?.();
      await ensureGeneralEmployeeInstances(tx, missing);
      signal?.throwIfAborted();
    }
  } else if (assignments.some((assignment) => !assignment.materialized))
    throw new PersonVmError('WEB_ENDPOINTS_PREPARING');
  const allowed = new Set(assignments.map(({ id }) => id));
  const entries: PersonNativeWebRoster['entries'][number][] = [];
  for (const instance of await listEmployeeInstances(
    { ...context, workspaceId: workspaceIds[0]! },
    workspaceIds[0]!,
    tx,
    workspaceIds,
  )) {
    if (!allowed.has(instance.assignmentId)) continue;
    signal?.throwIfAborted();
    entries.push(
      Object.freeze({
        workspaceId: instance.workspaceId,
        employeeInstanceId: instance.id,
        employeeRevision: instance.revision,
        employeeVersionId: instance.source.employeeVersionId,
      }),
    );
  }
  entries.sort((a, b) =>
    a.employeeInstanceId.localeCompare(b.employeeInstanceId),
  );
  const facts = { personId, organizationId, entries: Object.freeze(entries) };
  return {
    roster: Object.freeze({
      ...facts,
      digest: `sha256:${createHash('sha256').update(JSON.stringify(facts)).digest('hex')}`,
    }),
  };
}
