import {
  BrowserProfileSchema,
  sidebarBrowserEnabled,
  sidebarBrowserView,
  type DEntryIdentity,
  type SidebarBrowserBinding,
} from '@allrice/contracts';
import type { Sql, TransactionSql } from 'postgres';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data-access-error.ts';
import { browserControlEnabled } from './browser-control-authority.ts';
import {
  dEntryBrowserContinuations,
  dEntryBrowserOpeningPolicy,
  lockDEntryBrowserOpeningPolicies,
} from './d-entry-browser-continuation.ts';
import {
  hasVocationalBrowserSkillFromFacts,
  vocationalBrowserSkillFactsQuery,
} from './employees/development-cloud-grants.ts';

type Availability = 'available' | 'unavailable' | 'denied';

type AvailabilityRow = {
  online: boolean;
  entitled: boolean;
  has_grant: boolean;
  default_target: { state: string; profile: unknown } | null;
};

function sidebarBrowserAvailabilityQuery(
  db: Sql | TransactionSql,
  identity: DEntryIdentity,
) {
  return db<AvailabilityRow[]>`
    with grants as (
      select g.enabled and g.revoked_at is null
        and g.profile->>'network' is distinct from 'local_sites'
        and t.id is not null and t.state<>'revoked' as entitled,
        t.state='online' and (t.metadata->>'healthManaged' is distinct from 'true'
          or t.last_heartbeat_at between clock_timestamp()-interval '120 seconds' and clock_timestamp()) as online
      from allrice_browser_control_grants g
      left join allrice_execution_targets t on t.id=g.target_id
        and t.organization_id=g.organization_id and t.workspace_id=g.workspace_id
        and t.kind='cloud_sandbox' and t.capabilities ? 'browser.navigate'
      where g.organization_id=${identity.organizationId} and g.workspace_id=${identity.workspaceId}
        and g.owner_id=${identity.personId} and g.transport='cloud'
    )
    select coalesce(bool_or(entitled and online),false) as online,
      coalesce(bool_or(entitled),false) as entitled,
      count(*)>0 as has_grant,
      case when count(*)=0 then (
        select jsonb_build_object('state',state,'profile',metadata->'browserProfile')
        from allrice_execution_targets
        where organization_id=${identity.organizationId} and workspace_id=${identity.workspaceId}
          and kind='cloud_sandbox' and metadata->>'managedBy'='allrice'
          and (target_key='allrice.cloud.browser' or capabilities ? 'browser.navigate')
        order by (state<>'revoked') desc,(state='online') desc,created_at desc,id limit 1
      ) end as default_target
    from grants`;
}

function sidebarBrowserAvailability(authority: AvailabilityRow): Availability {
  if (!authority.entitled) {
    // Health publication can provision the first target and grant for an
    // eligible employee. Explicitly disabled authority stays denied.
    const target = authority.default_target;
    if (authority.has_grant || target?.state === 'revoked') return 'denied';
    if (target?.state === 'online') {
      const profile = BrowserProfileSchema.safeParse(target.profile);
      if (!profile.success || profile.data.network === 'local_sites')
        return 'denied';
    }
  }
  return authority.online ? 'available' : 'unavailable';
}

type Row = {
  id: string;
  a5_call_id: string;
  vm_id: string;
  native_session_id: string;
  preset_id: string;
  grant_id: string;
  target_id: string;
  control_fence: number;
  state: string;
  task_status: string;
  address: string | null;
  occupying_employee: string | null;
};

function sidebarBrowserRowQuery(
  db: Sql | TransactionSql,
  identity: DEntryIdentity,
  loginSessionId: string,
  target?: Pick<SidebarBrowserBinding, 'id' | 'fence'>,
) {
  const authority = db`
    t.cancel_requested_at is null and w.expires_at>clock_timestamp()
    and g.owner_id=w.owner_id and g.version=w.grant_version and g.enabled and g.revoked_at is null
    and g.transport='cloud' and g.profile=w.profile
    and g.profile->>'network' is distinct from 'local_sites' and execution.id is not null
    and o.id is not null and o.snapshot->>'cancelRequestId' is null`;
  const live = db`
    (${authority}) and t.status='running'
    and ((r.state='running' and ${dEntryBrowserOpeningPolicy(db, db`o`)}) or continuing.id is not null)
    and o.snapshot->>'status'='running' and o.lease_expires_at>clock_timestamp()
    and coalesce(t.started_at,clock_timestamp())+execution.timeout_seconds*interval '1 second'>clock_timestamp()`;
  const queued = db`
    (${authority}) and r.state='running' and t.status='queued' and w.state='starting'
    and (o.snapshot->>'status' in ('ready','waiting_user') or
      (o.snapshot->>'status' in ('dispatched','running') and o.lease_expires_at>clock_timestamp()))`;
  const closing = db`
    o.lease_expires_at>clock_timestamp()
    and o.snapshot->>'status' in ('dispatched','running','cancel_requested')`;
  return db<Row[]>`
    select w.id,w.a5_call_id,root.vm_id,root.native_session_id,root.preset_id,
      w.grant_id,t.target_id,w.control_fence,t.status task_status,
      case when w.stopped_at is null and case
        when w.state='close_pending' then not coalesce((${closing}),false)
        when w.state='closed' then t.status='running' and not coalesce((${live}),false)
        when w.state='unknown' then false
        else not coalesce((${live}) or (${queued}),false)
        end then 'unknown' else w.state end state,
      case when w.state='agent' and (${live}) then w.observation->>'url' end address,
      case when (${queued}) and o.snapshot->>'status'<>'waiting_user' then (
        select left(coalesce(employee.profile->>'name',version.name),200)
        from allrice_runs active_run
        join allrice_managed_browser_tasks busy on busy.run_id=active_run.id
          and busy.organization_id=active_run.organization_id and busy.workspace_id=active_run.workspace_id
          and busy.status='running'
        left join allrice_browser_workspaces peer on peer.a5_call_id=busy.a5_call_id and peer.task_id=busy.id
          and peer.owner_id=w.owner_id and peer.organization_id=w.organization_id and peer.workspace_id=w.workspace_id
        left join allrice_browser_workspaces legacy on busy.a5_call_id is null
          and legacy.job_id=busy.job_id and legacy.job_attempt=busy.job_attempt and legacy.task_id=busy.id
          and legacy.owner_id=w.owner_id and legacy.organization_id=w.organization_id and legacy.workspace_id=w.workspace_id
        join allrice_chat_sessions thread on thread.id=coalesce(peer.session_id,legacy.session_id)
          and thread.owner_id=w.owner_id and thread.organization_id=w.organization_id and thread.workspace_id=w.workspace_id
        join allrice_employee_instances employee on employee.id=thread.employee_instance_id
          and employee.owner_id=w.owner_id and employee.organization_id=w.organization_id and employee.workspace_id=w.workspace_id
        join allrice_employee_versions version on version.id=employee.creation_version_id
        where active_run.owner_id=w.owner_id and active_run.organization_id=w.organization_id
          and active_run.workspace_id=w.workspace_id and coalesce(peer.id,legacy.id)<>w.id
          and peer.stopped_at is null and legacy.stopped_at is null
        order by busy.started_at,busy.id limit 1
      ) end occupying_employee
    from allrice_browser_workspaces w
    join allrice_managed_browser_tasks t on t.id=w.task_id and t.a5_call_id=w.a5_call_id
    join allrice_run_events e on e.id=w.a5_call_id and e.run_id=w.run_id
    join allrice_runs r on r.id=w.run_id and r.owner_id=w.owner_id
      and r.organization_id=w.organization_id and r.workspace_id=w.workspace_id
    join allrice_d_entry_employee_sessions root
      on root.vm_id=(e.payload#>>'{session,vmId}')::uuid
      and root.native_session_id=e.payload#>>'{session,nativeSessionId}'
      and root.parent_native_session_id is null
      and root.organization_id=w.organization_id and root.workspace_id=w.workspace_id
      and root.person_id=w.owner_id and root.thread_id=w.session_id
      and root.employee_instance_id=${identity.employeeInstanceId}
      and root.native_workspace_id=e.payload#>>'{session,nativeWorkspaceId}'
    join allrice_d_entry_employee_presets preset on preset.id=root.preset_id
      and preset.id=e.payload#>>'{session,preset,agentPreset}'
      and preset.employee_revision::text=e.payload#>>'{session,preset,employeeRevision}'
      and preset.employee_version_id=${identity.employeeVersionId}
    join allrice_browser_control_grants g on g.id=w.grant_id
      and g.organization_id=w.organization_id and g.workspace_id=w.workspace_id
    left join allrice_execution_targets execution on execution.id=g.target_id and execution.id=t.target_id
      and execution.organization_id=w.organization_id and execution.workspace_id=w.workspace_id
      and execution.kind='cloud_sandbox' and execution.state='online'
      and execution.capabilities ? 'browser.navigate'
      and (execution.metadata->>'healthManaged' is distinct from 'true'
        or execution.last_heartbeat_at between clock_timestamp()-interval '120 seconds' and clock_timestamp())
    left join allrice_runtime_operations o on o.id=(w.execution_context->>'operationId')::uuid
      and o.run_id=w.run_id and o.organization_id=w.organization_id and o.workspace_id=w.workspace_id
      and o.snapshot#>>'{binding,policy,snapshotId}'=e.id::text
    left join lateral (
      select proof.id from (
        ${dEntryBrowserContinuations(
          db,
          {
            organizationId: db`w.organization_id`,
            workspaceId: db`w.workspace_id`,
            browserId: db`w.id`,
          },
          'live',
        )}
      ) proof where r.state='succeeded' limit 1
    ) continuing on true
    where w.organization_id=${identity.organizationId} and w.workspace_id=${identity.workspaceId}
      and w.owner_id=${identity.personId} and w.session_id=${identity.threadId}
      and w.execution_context->>'kind'='d-entry-a5-browser-workspace'
      and e.payload->>'loginSessionId'=${loginSessionId}
      and e.payload#>>'{session,employeeInstanceId}'=${identity.employeeInstanceId}
      and e.payload#>>'{session,preset,employeeVersionId}'=${identity.employeeVersionId}
      and e.payload#>>'{session,parentNativeSessionId}' is null
      and (w.stopped_at is null or (g.enabled and g.revoked_at is null and g.version=w.grant_version))
      ${
        target
          ? db`and w.id=${target.id} and w.control_fence=${target.fence}
            and w.state in ('agent','human','paused') and ${live}`
          : db``
      }
    order by (w.stopped_at is null and (w.state<>'closed' or t.status='running')) desc,
      (t.status='running' and w.state not in ('closed','unknown')) desc,
      (w.state not in ('closed','unknown')) desc,w.created_at desc,w.id desc limit 1`;
}

/** Evaluate the login, employee capability and view in the same read snapshot.
 * Targeted reads only need the exact execution grant, so skip tenant availability. */
async function readCurrentSidebarBrowser(
  identity: DEntryIdentity,
  loginSessionId: string,
  target: Pick<SidebarBrowserBinding, 'id' | 'fence'> | undefined,
  db: Sql | TransactionSql,
) {
  if (
    !sidebarBrowserEnabled() ||
    !browserControlEnabled() ||
    !identity.threadId
  )
    return null;
  const [current] = await db<
    {
      browser: Row | null;
      availability: AvailabilityRow | null;
      skill: Parameters<typeof hasVocationalBrowserSkillFromFacts>[0];
    }[]
  >`
    select (select row_to_json(browser) from (${sidebarBrowserRowQuery(db, identity, loginSessionId, target)}) browser) as browser,
      (select row_to_json(skill) from (${vocationalBrowserSkillFactsQuery(db, identity)}) skill) as skill,
      ${target ? db`null` : db`(select row_to_json(availability) from (${sidebarBrowserAvailabilityQuery(db, identity)}) availability)`} as availability
    from allrice_sessions login
    where login.id=${loginSessionId} and login.user_id=${identity.personId}
      and login.revoked_at is null and login.expires_at>clock_timestamp()`;
  if (!current || !hasVocationalBrowserSkillFromFacts(current.skill))
    return null;
  const availability = current.availability
    ? sidebarBrowserAvailability(current.availability)
    : 'available';
  return {
    availability,
    observed:
      availability === 'available' &&
      current.browser &&
      current.skill?.employee?.employee_version_id ===
        identity.employeeVersionId
        ? describeSidebarBrowser(current.browser)
        : null,
  };
}

export async function readDEntrySidebarBrowser(
  identity: DEntryIdentity,
  loginSessionId: string,
  target?: Pick<SidebarBrowserBinding, 'id' | 'fence'>,
  db: Sql | TransactionSql = getDatabase(),
) {
  return (
    (await readCurrentSidebarBrowser(identity, loginSessionId, target, db))
      ?.observed ?? null
  );
}

export async function readDEntrySidebarBrowserStatus(
  identity: DEntryIdentity,
  loginSessionId: string,
  db: Sql | TransactionSql = getDatabase(),
) {
  const current = await readCurrentSidebarBrowser(
    identity,
    loginSessionId,
    undefined,
    db,
  );
  return {
    availability: current?.availability ?? 'denied',
    view: current?.observed?.view ?? null,
  };
}

export type DEntrySidebarFrameTarget = Pick<
  DEntryIdentity,
  | 'organizationId'
  | 'workspaceId'
  | 'personId'
  | 'threadId'
  | 'employeeInstanceId'
  | 'employeeVersionId'
> & {
  loginSessionId: string;
  id: string;
  fence: number;
  grantId: string;
  targetId: string;
};

export type DEntrySidebarFrameProof = {
  allowed: ReadonlySet<number>;
  pending: ReadonlySet<number>;
};

/** Pin the tenant parents before the batch locks users and sessions. */
export async function lockDEntrySidebarFrameScopes(
  tx: TransactionSql,
  frames: readonly DEntrySidebarFrameTarget[],
) {
  const rows = await tx<{ id: string }[]>`
    with scopes as materialized (
      select distinct organization_id,workspace_id from unnest(
        ${frames.map(({ organizationId }) => organizationId)}::uuid[],
        ${frames.map(({ workspaceId }) => workspaceId)}::uuid[]
      ) as scope(organization_id,workspace_id)
    ), organizations as materialized (
      select o.id from allrice_organizations o
      where o.archived_at is null and o.slug<>'allrice-platform'
        and exists(select 1 from scopes s where s.organization_id=o.id)
      order by o.id for share of o skip locked
    )
    select ws.id from allrice_workspaces ws
    join organizations o on o.id=ws.organization_id
    where ws.archived_at is null and exists(
      select 1 from scopes s where s.organization_id=o.id and s.workspace_id=ws.id)
    order by ws.id for share of ws skip locked`;
  return new Set(rows.map(({ id }) => id));
}

/** Pin every staged browser grant and active fence in the same transaction as
 * the login witness. Viewers sharing an observation share its SQL budget. */
export async function lockDEntrySidebarFrameTargets(
  tx: TransactionSql,
  frames: readonly DEntrySidebarFrameTarget[],
  current: ReadonlySet<string>,
  workspaces: ReadonlySet<string>,
): Promise<DEntrySidebarFrameProof> {
  const input = frames.flatMap((frame, position) =>
    current.has(frame.loginSessionId)
      ? [
          {
            position,
            browser_id: frame.id,
            grant_id: frame.grantId,
            target_id: frame.targetId,
            fence: frame.fence,
            organization_id: frame.organizationId,
            workspace_id: frame.workspaceId,
            person_id: frame.personId,
            thread_id: frame.threadId,
            login_id: frame.loginSessionId,
            employee_instance_id: frame.employeeInstanceId,
            employee_version_id: frame.employeeVersionId,
            scope_locked: workspaces.has(frame.workspaceId),
          },
        ]
      : [],
  );
  const allowed = new Set<number>(),
    pending = new Set<number>();
  if (!input.length) return { allowed, pending };
  const memberRows = (pin: boolean) => tx`
      select m.id,m.organization_id,m.workspace_id,m.user_id
      from allrice_memberships m
      where m.active and m.role in ('admin','member')
        and exists(select 1 from ${pin ? tx`scoped` : tx`missing`} f
          where m.organization_id=f.organization_id and m.user_id=f.person_id
          and (m.workspace_id is null or m.workspace_id=f.workspace_id))`;
  const grantRows = (pin: boolean) => tx`
      select g.id,g.target_id,g.organization_id,g.workspace_id,g.owner_id,g.version,g.profile
      from allrice_browser_control_grants g
      where exists(select 1 from ${pin ? tx`authorized_frames` : tx`missing`} f where f.grant_id=g.id)
        and g.enabled and g.revoked_at is null and g.transport='cloud'
        and g.profile->>'network' is distinct from 'local_sites'`;
  const visible = (pin: boolean) => tx`
    select f.position,o.id as operation_id from ${pin ? tx`authorized_frames` : tx`missing`} f
    join ${pin ? tx`grants` : tx`grant_candidates`} g
      on g.id=f.grant_id and g.target_id=f.target_id and g.owner_id=f.person_id
      and g.organization_id=f.organization_id and g.workspace_id=f.workspace_id
    join allrice_browser_workspaces w on w.id=f.browser_id and w.grant_id=g.id
      and w.grant_version=g.version and w.profile=g.profile and w.control_fence=f.fence
      and w.owner_id=f.person_id and w.organization_id=f.organization_id
      and w.workspace_id=f.workspace_id and w.session_id=f.thread_id
    join allrice_execution_targets t on t.id=f.target_id and t.organization_id=f.organization_id
      and t.workspace_id=f.workspace_id and t.state='online' and t.kind='cloud_sandbox'
      and t.capabilities ? 'browser.navigate'
      and (t.metadata->>'healthManaged' is distinct from 'true'
        or t.last_heartbeat_at between clock_timestamp()-interval '120 seconds' and clock_timestamp())
    join allrice_managed_browser_tasks task on task.id=w.task_id and task.target_id=t.id
      and task.status='running' and task.cancel_requested_at is null
    join allrice_runs r on r.id=w.run_id and r.owner_id=w.owner_id
      and r.organization_id=w.organization_id and r.workspace_id=w.workspace_id
    join allrice_run_events opening on opening.id=w.a5_call_id and opening.run_id=w.run_id
      and opening.payload->>'loginSessionId'=f.login_id::text
      and opening.payload#>>'{session,employeeInstanceId}'=f.employee_instance_id::text
      and opening.payload#>>'{session,preset,employeeVersionId}'=f.employee_version_id::text
      and opening.payload#>>'{session,parentNativeSessionId}' is null
    join allrice_d_entry_employee_sessions root
      on root.vm_id=(opening.payload#>>'{session,vmId}')::uuid
      and root.native_session_id=opening.payload#>>'{session,nativeSessionId}'
      and root.parent_native_session_id is null
      and root.organization_id=f.organization_id and root.workspace_id=f.workspace_id
      and root.person_id=f.person_id and root.thread_id=f.thread_id
      and root.employee_instance_id=f.employee_instance_id
      and root.native_workspace_id=opening.payload#>>'{session,nativeWorkspaceId}'
    join allrice_d_entry_employee_presets preset on preset.id=root.preset_id
      and preset.id=opening.payload#>>'{session,preset,agentPreset}'
      and preset.employee_revision::text=opening.payload#>>'{session,preset,employeeRevision}'
      and preset.employee_version_id=f.employee_version_id
    join allrice_runtime_operations o on o.id=(w.execution_context->>'operationId')::uuid and o.run_id=r.id
      and o.organization_id=w.organization_id and o.workspace_id=w.workspace_id
      and o.snapshot#>>'{binding,policy,snapshotId}'=opening.id::text
      and o.snapshot->>'status'='running' and o.snapshot->>'cancelRequestId' is null
      and o.lease_expires_at>clock_timestamp()
    where w.state in ('agent','human','paused') and w.stopped_at is null
      and (r.state='running' or exists (
        select 1 from continuing where id=w.id
      ))
      and w.execution_context->>'kind'='d-entry-a5-browser-workspace'
      and w.expires_at>clock_timestamp()
      and coalesce(task.started_at,clock_timestamp())+t.timeout_seconds*interval '1 second'>clock_timestamp()
      ${
        pin
          ? tx``
          : tx`and exists(select 1 from member_candidates m where m.user_id=f.person_id
        and m.organization_id=f.organization_id and (m.workspace_id is null or m.workspace_id=f.workspace_id))`
      }
    ${pin ? tx`order by w.id,t.id,task.id,r.id,o.id for share of w,t,task,r,o skip locked` : tx``}`;
  // Only pinned rows permit a send. For the remaining positions, a positive
  // snapshot just keeps their connection open for the next observation.
  const rows = await tx<
    { position: number; pinned: boolean; operation_id: string | null }[]
  >`
    with frames as materialized (
      select * from jsonb_to_recordset(${tx.json(input)}) as f(
        position int,browser_id uuid,grant_id uuid,target_id uuid,fence int,
        organization_id uuid,workspace_id uuid,person_id uuid,thread_id uuid,login_id uuid,
        employee_instance_id uuid,employee_version_id uuid,scope_locked boolean
      )
    ), candidates as materialized (
      select f.*,i.assignment_id from frames f
      join allrice_organizations org on org.id=f.organization_id
        and org.archived_at is null and org.slug<>'allrice-platform'
      join allrice_workspaces ws on ws.id=f.workspace_id and ws.organization_id=org.id
        and ws.archived_at is null
      join allrice_sessions login on login.id=f.login_id and login.user_id=f.person_id
        and login.revoked_at is null and login.expires_at>clock_timestamp()
      join allrice_employee_instances i on i.id=f.employee_instance_id and i.owner_id=f.person_id
        and i.organization_id=f.organization_id and i.workspace_id=f.workspace_id
        and i.archived_at is null
      join allrice_employee_assignments a on a.id=i.assignment_id and a.active
        and a.organization_id=f.organization_id and a.workspace_id=f.workspace_id
        and a.user_id=f.person_id and a.employee_version_id=f.employee_version_id
      join allrice_chat_sessions s on s.id=f.thread_id and s.employee_instance_id=i.id
        and s.organization_id=f.organization_id and s.workspace_id=f.workspace_id
        and s.owner_id=f.person_id and s.archived_at is null
    ), continuing as materialized (
      select proof.id
      from (
        select distinct browser_id,organization_id,workspace_id from candidates
      ) f
      join allrice_browser_workspaces w on w.id=f.browser_id
        and w.workspace_id=f.workspace_id and w.organization_id=f.organization_id
      join allrice_runs r on r.id=w.run_id and r.state='succeeded'
      cross join lateral (
        ${dEntryBrowserContinuations(
          tx,
          {
            organizationId: tx`f.organization_id`,
            workspaceId: tx`f.workspace_id`,
            browserId: tx`f.browser_id`,
          },
          'live',
        )}
        limit 1
      ) proof
    ), scoped as materialized (
      select f.* from candidates f where f.scope_locked
    ), members as materialized (
      ${memberRows(true)} order by m.id for share of m skip locked
    ), member_frames as materialized (
      select f.* from scoped f where exists(select 1 from members m
        where m.user_id=f.person_id and m.organization_id=f.organization_id
          and (m.workspace_id is null or m.workspace_id=f.workspace_id))
    ), assignments as materialized (
      select a.id,a.employee_version_id from allrice_employee_assignments a
      where a.active and exists(select 1 from member_frames f where f.assignment_id=a.id
        and f.organization_id=a.organization_id and f.workspace_id=a.workspace_id
        and f.person_id=a.user_id and f.employee_version_id=a.employee_version_id)
      order by a.id for share of a skip locked
    ), assigned_frames as materialized (
      select f.* from member_frames f join assignments a on a.id=f.assignment_id
        and a.employee_version_id=f.employee_version_id
    ), instances as materialized (
      select i.id,i.assignment_id from allrice_employee_instances i
      where i.archived_at is null and exists(select 1 from assigned_frames f
        where f.employee_instance_id=i.id and f.assignment_id=i.assignment_id
          and f.organization_id=i.organization_id and f.workspace_id=i.workspace_id
          and f.person_id=i.owner_id)
      order by i.id for share of i skip locked
    ), employee_frames as materialized (
      select f.* from assigned_frames f join instances i on i.id=f.employee_instance_id
        and i.assignment_id=f.assignment_id
    ), chats as materialized (
      select s.id,s.employee_instance_id from allrice_chat_sessions s
      where s.archived_at is null and exists(select 1 from employee_frames f
        where f.thread_id=s.id and f.employee_instance_id=s.employee_instance_id
          and f.organization_id=s.organization_id and f.workspace_id=s.workspace_id
          and f.person_id=s.owner_id)
      order by s.id for share of s skip locked
    ), authorized_frames as materialized (
      select f.* from employee_frames f join chats s on s.id=f.thread_id
        and s.employee_instance_id=f.employee_instance_id
    ), grants as materialized (
      ${grantRows(true)} order by g.id for share of g skip locked
    ), pinned as materialized (${visible(true)}), missing as materialized (
      select f.* from candidates f where not exists(select 1 from pinned p where p.position=f.position)
    ), member_candidates as materialized (${memberRows(false)}),
      grant_candidates as materialized (${grantRows(false)})
    select position,true pinned,operation_id from pinned
    union all select position,false pinned,operation_id from (${visible(false)}) unresolved`;
  const openingPolicies = await lockDEntryBrowserOpeningPolicies(tx, [
    ...new Set(
      rows.flatMap((row) =>
        row.pinned && row.operation_id ? [row.operation_id] : [],
      ),
    ),
  ]);
  const byOperation = new Map(openingPolicies.map((row) => [row.id, row]));
  for (const { position, pinned, operation_id } of rows) {
    const policy = operation_id ? byOperation.get(operation_id) : undefined;
    if (!pinned || policy?.busy) pending.add(position);
    else if (!operation_id || policy?.allowed) allowed.add(position);
  }
  return { allowed, pending };
}

/** Same grant-before-workspace order as browser-control revocation. Pin the
 * existing view's sources and compare the current public projection at send. */
export async function lockDEntrySidebarBrowserView(
  identity: DEntryIdentity,
  loginSessionId: string,
  view: ReturnType<typeof describeSidebarBrowser>['view'],
  target: Pick<SidebarBrowserBinding, 'id' | 'fence'> | undefined,
  tx: TransactionSql,
) {
  const stale = () =>
    target
      ? new DataAccessError('not_found')
      : Error('BROWSER_VIEW_REFRESH_REQUIRED');
  const [grant] = await tx<{ id: string }[]>`
    select g.id from allrice_browser_control_grants g
    join allrice_browser_workspaces w on w.grant_id=g.id
    where w.id=${view.id} and w.session_id=${identity.threadId}
      and w.owner_id=${identity.personId} and w.organization_id=${identity.organizationId}
      and w.workspace_id=${identity.workspaceId}
      and g.organization_id=w.organization_id and g.workspace_id=w.workspace_id and g.owner_id=w.owner_id
      and g.version=w.grant_version and g.enabled and g.revoked_at is null
    for share of g nowait`;
  if (!grant) throw stale();
  const [current] = await tx<{ operation_id: string }[]>`
    select o.id as operation_id
    from allrice_browser_workspaces w
    join allrice_browser_control_grants g on g.id=w.grant_id
    join allrice_execution_targets t on t.id=g.target_id
    join allrice_managed_browser_tasks task on task.id=w.task_id
    join allrice_runs r on r.id=w.run_id
    join allrice_runtime_operations o on o.id=(w.execution_context->>'operationId')::uuid and o.run_id=r.id
    where w.id=${view.id} and w.control_fence=${view.fence} and g.id=${grant.id}
      and w.owner_id=${identity.personId} and w.workspace_id=${identity.workspaceId}
      and w.organization_id=${identity.organizationId} and w.session_id=${identity.threadId}
      and t.state<>'revoked'
    for share of w, t, task, r, o nowait`;
  if (!current) throw stale();
  if (view.mode === 'agent' || view.mode === 'human' || view.mode === 'login') {
    const [policy] = await lockDEntryBrowserOpeningPolicies(
      tx,
      [current.operation_id],
      'retry',
    );
    if (!policy?.allowed || policy.busy) throw stale();
  }
  const latest = await readCurrentSidebarBrowser(
    identity,
    loginSessionId,
    target,
    tx,
  );
  if (JSON.stringify(latest?.observed?.view) !== JSON.stringify(view))
    throw stale();
}

function describeSidebarBrowser(row: Row) {
  const mode =
    row.task_status === 'queued' && row.state === 'starting'
      ? 'queued'
      : row.state === 'paused'
        ? 'login'
        : row.state === 'takeover_pending'
          ? 'taking_over'
          : row.state === 'resume_pending'
            ? 'resuming'
            : row.state === 'close_pending'
              ? 'closing'
              : row.state === 'unknown'
                ? 'unconfirmed'
                : row.state;
  return {
    view: sidebarBrowserView.parse({
      id: row.id,
      fence: row.control_fence,
      mode,
      address: row.address,
      occupyingEmployee: row.occupying_employee,
    }),
    opening: {
      claimId: row.a5_call_id,
      vmId: row.vm_id,
      nativeSessionId: row.native_session_id,
      presetId: row.preset_id,
    },
    watch: {
      browserId: row.id,
      grantId: row.grant_id,
      targetId: row.target_id,
      // Recruitment can refresh account skill history without invalidating a viewer.
      ignoreOfficialSkillGrants: true as const,
    },
  };
}
