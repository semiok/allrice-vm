import { nativeSessionVersionCompatible } from './conversation/current-execution-binding.ts';
import {
  captureNativeWebRosterChange,
  isNativeWebRosterAdmissionError,
} from './employees/native-web-capacity.ts';
import { readDEntryCutoverState } from './d-entry-account-cutover.ts';
import { readDEntryReleasePolicy } from './d-entry-release-policy.ts';
import { notifyNativeRosterInserts } from './employees/native-roster-notification.ts';
import {
  employeePublicationPolicy,
  RuntimePolicyControlsSchema,
  BrowserProfileSchema,
  CloudExecutionProfileSchema,
  UuidSchema,
} from '@allrice/contracts';
import type postgres from 'postgres';
import { prepareTenantCloudGrants } from './employees/development-cloud-grants.ts';
import { getDatabase } from './core/client.ts';

type Scope = { organizationId: string; workspaceId: string };
type Tx = postgres.TransactionSql;

type SyncSelection = {
  personIds?: readonly string[];
  employeeId?: string;
  // Full reconciliation leaves this unset. A foreground write may refresh an
  // existing active assignment but only create or restore for these recipients.
  newAssignmentPeople?: readonly string[];
  refreshTargets?: boolean;
  skipCloudGrants?: boolean;
};

function selectedAssignments(tx: Tx, selection: SyncSelection) {
  return tx`
    ${selection.personIds ? tx`and a.user_id=any(${tx.array([...selection.personIds])}::uuid[])` : tx``}
    ${selection.employeeId ? tx`and a.employee_id=${selection.employeeId}` : tx``}`;
}

async function keepAssignmentDefault(
  tx: Tx,
  scope: Scope,
  employeeId: string,
  personIds?: readonly string[],
) {
  const { organizationId, workspaceId } = scope;
  await tx`update allrice_employee_assignments a set is_default=true,updated_at=clock_timestamp()
    where a.organization_id=${organizationId} and a.workspace_id=${workspaceId} and a.employee_id=${employeeId}
      ${selectedAssignments(tx, { personIds })}
      and a.active and not a.is_default and not exists(select 1 from allrice_employee_assignments other
        where other.organization_id=a.organization_id and other.workspace_id=a.workspace_id and other.user_id=a.user_id and other.active and other.is_default)`;
}

/** Materialize the existing workspace deployment + current membership relation.
 * Called by membership/publication writes, never by a readiness GET. Assignment
 * IDs remain stable so withdrawal does not delete or rebind historical chats. */
export async function synchronizeTenantEmployeeAccess(
  tx: Tx,
  scope: Scope,
  selection: SyncSelection = {},
) {
  if (selection.personIds?.length === 0) return;
  const { organizationId, workspaceId } = scope;
  await tx`select pg_advisory_xact_lock(hashtextextended(${`employee-deployments:${organizationId}:${workspaceId}`},0))`;
  const deployments = await tx`
    select d.*, e.status employee_status from allrice_platform_employee_tenant_assignments d
    join allrice_employees e on e.id=d.tenant_employee_id
    where d.organization_id=${organizationId} and d.workspace_id=${workspaceId}
    order by d.is_default desc,d.assigned_at,d.id`;
  const selected = deployments.filter(
    (d) =>
      !selection.employeeId || d.tenant_employee_id === selection.employeeId,
  );
  if (!selected.length) {
    if (
      !selection.skipCloudGrants &&
      !selection.employeeId &&
      (await readDEntryCutoverState(tx)) === 'new-open'
    ) {
      if (selection.refreshTargets !== false)
        await prepareManagedCloudTargets(tx, scope);
      await prepareTenantCloudGrants(tx, {
        ...scope,
        personIds: selection.personIds,
        kinds: ['browser'],
      });
    }
    return;
  }
  const checkRoster = await captureNativeWebRosterChange(tx, {
    ...scope,
    personIds: selection.personIds,
  });
  if (selection.refreshTargets !== false)
    await prepareManagedCloudTargets(tx, scope);
  // A selected employee may lose the previous default. Only those recipients
  // can need an existing alternate assignment promoted to default.
  const priorDefaults = selection.employeeId
    ? await tx<
        { user_id: string }[]
      >`select a.user_id from allrice_employee_assignments a
      where a.organization_id=${organizationId} and a.workspace_id=${workspaceId} and a.active and a.is_default
        ${selectedAssignments(tx, selection)}`
    : [];
  const rolloutPolicy = await readDEntryReleasePolicy(tx, true);
  const allPeopleReleased = rolloutPolicy.defaultGeneration === '4.0';
  const releasedPeople = allPeopleReleased
    ? []
    : rolloutPolicy.selections
        .filter(
          (selection) =>
            selection.organizationId === organizationId.toLowerCase(),
        )
        .map(({ personId }) => personId);
  // An account pause closes the actual identity, but keeps an already-granted
  // 4.0 assignment as history. Real membership/choice/employee withdrawals
  // below still revoke it; an inactive intent is never promoted this way.
  await tx`update allrice_employee_assignments a set active=false,is_default=false,updated_at=clock_timestamp()
    where a.organization_id=${organizationId} and a.workspace_id=${workspaceId} and (a.active or a.is_default)
      ${selectedAssignments(tx, selection)}
      and exists(select 1 from allrice_platform_employee_tenant_assignments d
        join allrice_employees e on e.id=d.tenant_employee_id
        where d.organization_id=a.organization_id and d.workspace_id=a.workspace_id and d.tenant_employee_id=a.employee_id
          and (not d.active or e.status<>'active' or a.selection_mode='exclude'
            or (a.selection_mode='inherit' and not d.inherit_by_default) or not exists(
            select 1 from allrice_memberships m join allrice_users u on u.id=m.user_id
              and (u.status='active' or (u.status='disabled' and (${allPeopleReleased} or u.id=any(${tx.array(releasedPeople)}::uuid[]))))
            where m.organization_id=a.organization_id and m.user_id=a.user_id and m.active and m.role in ('admin','member')
              and (m.workspace_id is null or m.workspace_id=a.workspace_id))))`;
  const affectedPeople = new Set<string>();
  const assignments = new Set<string>();
  const grantedPeople = new Set<string>();
  const previousDefaultPeople = priorDefaults.map(({ user_id }) => user_id);
  const activeDeployments = deployments.filter(
    (d) => d.active && d.employee_status === 'active',
  );
  for (const d of activeDeployments) {
    const people =
      !selection.employeeId || d.tenant_employee_id === selection.employeeId
        ? selection.personIds
        : previousDefaultPeople;
    if (people?.length === 0) continue;
    if (selection.employeeId && d.tenant_employee_id !== selection.employeeId) {
      await keepAssignmentDefault(tx, scope, d.tenant_employee_id, people);
      continue;
    }
    const changed = await tx<
      { id: string; user_id: string; granted: boolean }[]
    >`with changed as (insert into allrice_employee_assignments
      (organization_id,workspace_id,employee_id,employee_version_id,user_id,is_default,active,assigned_by)
      select ${organizationId},${workspaceId},${d.tenant_employee_id},${d.tenant_employee_version_id},m.user_id,false,true,null
      from allrice_memberships m join allrice_users u on u.id=m.user_id and u.status='active'
      where m.organization_id=${organizationId} and (m.workspace_id is null or m.workspace_id=${workspaceId})
        and m.active and m.role in ('admin','member')
        ${people ? tx`and m.user_id=any(${tx.array([...people])}::uuid[])` : tx``}
        ${
          selection.newAssignmentPeople
            ? tx`
          and (m.user_id=any(${tx.array([...selection.newAssignmentPeople])}::uuid[])
            or exists(select 1 from allrice_employee_assignments current
              where current.organization_id=${organizationId} and current.workspace_id=${workspaceId}
                and current.user_id=m.user_id and current.employee_id=${d.tenant_employee_id} and current.active))
        `
            : tx``
        }
        and (${d.inherit_by_default}=true or exists(select 1 from allrice_employee_assignments chosen
          where chosen.organization_id=${organizationId} and chosen.workspace_id=${workspaceId}
            and chosen.employee_id=${d.tenant_employee_id} and chosen.user_id=m.user_id and chosen.selection_mode='include'))
        and not exists(select 1 from allrice_employee_assignments excluded
          where excluded.organization_id=${organizationId} and excluded.workspace_id=${workspaceId}
            and excluded.employee_id=${d.tenant_employee_id} and excluded.user_id=m.user_id and excluded.selection_mode='exclude')
        group by m.user_id
      on conflict(organization_id,workspace_id,user_id,employee_id) do update
        set employee_version_id=excluded.employee_version_id,is_default=allrice_employee_assignments.active and allrice_employee_assignments.is_default,active=true,updated_at=clock_timestamp()
        where allrice_employee_assignments.selection_mode<>'exclude' and (not allrice_employee_assignments.active
          or allrice_employee_assignments.employee_version_id<>excluded.employee_version_id)
      returning id,user_id)
      select changed.id,changed.user_id,not coalesce(prior.active,false) granted
      from changed left join allrice_employee_assignments prior on prior.id=changed.id`;
    for (const { id, user_id, granted } of changed) {
      assignments.add(id);
      affectedPeople.add(user_id);
      if (granted) grantedPeople.add(user_id);
    }
    await keepAssignmentDefault(tx, scope, d.tenant_employee_id, people);
  }
  await checkRoster({
    assignmentIds: assignments,
    employeeId: selection.employeeId,
    grantedPeople,
  });
  await notifyNativeRosterInserts(tx, 'allrice_employee_assignments', scope, [
    ...affectedPeople,
  ]);
  // A new employee version is not conversation activity; preserve sidebar recency.
  await tx`update allrice_chat_sessions s set employee_version_id=a.employee_version_id
    from allrice_employee_assignments a
    join allrice_employee_versions v on v.id=a.employee_version_id
      and v.employee_id=a.employee_id and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id
    where s.employee_assignment_id=a.id
      and s.organization_id=${organizationId} and s.workspace_id=${workspaceId} and a.active
      ${selectedAssignments(tx, selection)}
      and s.employee_version_id<>a.employee_version_id
      and ${nativeSessionVersionCompatible(tx, tx`s.native_root_origin`, tx`v.manifest`)}
      and exists(select 1 from allrice_platform_employee_tenant_assignments d where d.tenant_employee_id=a.employee_id
        and d.organization_id=a.organization_id and d.workspace_id=a.workspace_id and d.active)`;
  if (!selection.skipCloudGrants)
    await prepareTenantCloudGrants(tx, {
      ...scope,
      employeeId: selection.employeeId,
      personIds: selection.personIds,
    });
}

export type ManagedCloudEnvironmentReport = {
  workerId: string;
  browser: {
    available: boolean;
    profile: unknown;
    reason: string | null;
  } | null;
  compute: { available: boolean; profile: unknown; reason: string | null };
};

/** Trusted Worker startup/health evidence. No public API accepts these reports.
 * A real browser launch and the existing sandbox preflight precede publication. */
export async function recordManagedCloudEnvironment(
  input: ManagedCloudEnvironmentReport,
  db = getDatabase(),
) {
  UuidSchema.parse(input.workerId);
  if (input.browser?.available)
    BrowserProfileSchema.parse(input.browser.profile);
  if (input.compute.available)
    CloudExecutionProfileSchema.parse(input.compute.profile);
  await db`insert into allrice_runtime_metadata(key,value,updated_at)
    values(${`managed-cloud-environments:${input.workerId}`},${db.json(JSON.parse(JSON.stringify(input)))},clock_timestamp())
    on conflict(key) do update set value=excluded.value,updated_at=excluded.updated_at`;
  const cutover = await readDEntryCutoverState(db);
  const workspaces = await db`
    select distinct s.organization_id,s.workspace_id from (
      select d.organization_id,d.workspace_id from allrice_platform_employee_tenant_assignments d
      union
      select i.organization_id,i.workspace_id from allrice_employee_instances i
      where ${cutover === 'new-open'} and i.archived_at is null
    ) s
    join allrice_workspaces w on w.id=s.workspace_id and w.archived_at is null
    join allrice_organizations o on o.id=s.organization_id and o.archived_at is null
    order by s.organization_id,s.workspace_id`;
  for (const workspace of workspaces) {
    const scope = {
      organizationId: workspace.organization_id,
      workspaceId: workspace.workspace_id,
    };
    const refused = await db.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${`employee-deployments:${scope.organizationId}:${scope.workspaceId}`},0))`;
      await prepareTenantExecutionDefaults(tx, scope);
      await prepareManagedCloudTargets(tx, scope);
      const deferred: Error[] = [];
      let syncedAll = false;
      try {
        await tx.savepoint((savepoint) =>
          synchronizeTenantEmployeeAccess(savepoint, scope, {
            refreshTargets: false,
            skipCloudGrants: true,
          }),
        );
        syncedAll = true;
      } catch (error) {
        if (!isNativeWebRosterAdmissionError(error)) throw error;
      }
      if (!syncedAll) {
        // The failed batch rolled back. Reconcile each current member or
        // existing recipient separately so one refusal cannot strand others.
        const people = await tx<{ user_id: string }[]>`
          select m.user_id from allrice_memberships m
          join allrice_users u on u.id=m.user_id and u.status='active'
          where m.organization_id=${scope.organizationId} and m.active and m.role in ('admin','member')
            and (m.workspace_id is null or m.workspace_id=${scope.workspaceId})
          union
          select a.user_id from allrice_employee_assignments a
          join allrice_platform_employee_tenant_assignments d on d.organization_id=a.organization_id
            and d.workspace_id=a.workspace_id and d.tenant_employee_id=a.employee_id
          where a.organization_id=${scope.organizationId} and a.workspace_id=${scope.workspaceId}
          order by user_id`;
        for (const { user_id } of people) {
          try {
            await tx.savepoint((savepoint) =>
              synchronizeTenantEmployeeAccess(savepoint, scope, {
                personIds: [user_id],
                refreshTargets: false,
                skipCloudGrants: true,
              }),
            );
          } catch (error) {
            if (!isNativeWebRosterAdmissionError(error)) throw error;
            deferred.push(error);
          }
        }
      }
      await prepareTenantCloudGrants(tx, scope);
      return deferred;
    });
    for (const error of refused)
      console.warn('[MET-159] managed cloud roster sync deferred', {
        ...scope,
        error,
      });
  }
}

async function prepareManagedCloudTargets(tx: Tx, scope: Scope) {
  const { organizationId, workspaceId } = scope;
  const [report] = await tx<
    { value: ManagedCloudEnvironmentReport; updated_at: Date }[]
  >`
    select value,updated_at from allrice_runtime_metadata where starts_with(key,'managed-cloud-environments:')
      and updated_at between clock_timestamp()-interval '120 seconds' and clock_timestamp()
    order by updated_at desc limit 1`;
  if (!report) return;
  for (const kind of ['compute', 'browser'] as const) {
    const evidence = report.value[kind];
    if (!evidence) continue;
    const capability =
      kind === 'compute' ? 'process.execute' : 'browser.navigate';
    const [existing] =
      await tx`select id,target_key,state,capabilities,metadata from allrice_execution_targets
      where organization_id=${organizationId} and workspace_id=${workspaceId} and kind='cloud_sandbox'
        and metadata->>'managedBy'='allrice'
        and (target_key=${`allrice.cloud.${kind}`} or capabilities ? ${capability})
      order by created_at desc,id limit 1`;
    if (existing?.state === 'revoked') continue;
    const profile =
      kind === 'compute'
        ? CloudExecutionProfileSchema.safeParse(evidence.profile)
        : BrowserProfileSchema.safeParse(evidence.profile);
    const ready = evidence.available && profile.success;
    // The shipping managed browser persists immutable captures through the
    // existing artifact writer. Declare that capability on a ready managed
    // target; the task/owner/lease and quota checks still govern every write.
    const capabilities = [
      ...new Set([
        ...(existing?.capabilities ?? []),
        capability,
        ...(kind === 'browser' && ready ? ['artifacts.write'] : []),
      ]),
    ];
    const concurrency =
      kind === 'compute' &&
      profile.success &&
      'maximumConcurrency' in profile.data
        ? profile.data.maximumConcurrency
        : 2;
    const metadata = {
      ...existing?.metadata,
      managedBy: 'allrice',
      healthManaged: true,
      workerId: report.value.workerId,
      observedAt: report.updated_at.toISOString(),
      [kind === 'compute' ? 'profile' : 'browserProfile']: profile.success
        ? profile.data
        : null,
    };
    await tx`insert into allrice_execution_targets(organization_id,workspace_id,target_key,kind,label,state,capabilities,concurrency_limit,timeout_seconds,last_heartbeat_at,unavailable_reason,metadata)
      values(${organizationId},${workspaceId},${existing?.target_key ?? `allrice.cloud.${kind}`},'cloud_sandbox',${kind === 'compute' ? '云端计算' : '云端浏览器'},${ready ? 'online' : 'degraded'},${tx.json(capabilities)},${concurrency},300,${report.updated_at},${ready ? null : (evidence.reason ?? 'platform_environment_preparing')},${tx.json(metadata)})
      on conflict(organization_id,workspace_id,target_key) do update set state=excluded.state,
        capabilities=excluded.capabilities,concurrency_limit=excluded.concurrency_limit,last_heartbeat_at=excluded.last_heartbeat_at,unavailable_reason=excluded.unavailable_reason,metadata=excluded.metadata,updated_at=clock_timestamp()
        where allrice_execution_targets.state<>'revoked'`;
  }
}

/** A tenant-wide membership covers all its workspaces. Explicit mutations use
 * this helper so activation, demotion and removal all update the same relation. */
export async function synchronizeTenantMembershipAccess(
  tx: Tx,
  input: {
    organizationId: string;
    workspaceId: string | null;
    personIds: readonly string[];
    allowNewAssignments?: boolean;
  },
) {
  const workspaces = await lockTenantEmployeeWorkspaces(tx, input);
  for (const workspace of workspaces)
    await synchronizeTenantEmployeeAccess(
      tx,
      {
        organizationId: input.organizationId,
        workspaceId: workspace.id,
      },
      {
        personIds: input.personIds,
        newAssignmentPeople:
          input.allowNewAssignments === false ? [] : undefined,
      },
    );
}

/** Membership writers take these locks before changing membership rows. This
 * matches publication/provisioning and avoids controls/member lock inversion. */
export async function lockTenantEmployeeWorkspaces(
  tx: Tx,
  input: { organizationId: string; workspaceId: string | null },
) {
  const workspaces = await tx`
    select id from allrice_workspaces where organization_id=${input.organizationId} and archived_at is null
      and (${input.workspaceId}::uuid is null or id=${input.workspaceId}) order by id`;
  for (const workspace of workspaces)
    await tx`select pg_advisory_xact_lock(hashtextextended(${`employee-deployments:${input.organizationId}:${workspace.id}`},0))`;
  return workspaces;
}

/** Deployment bootstrap adds missing rules only. Existing pauses and explicit
 * decisions survive member joins, server restarts and environment repair. */
export async function prepareTenantExecutionDefaults(tx: Tx, scope: Scope) {
  const { organizationId, workspaceId } = scope;
  const rows =
    await tx`select r.runtime_profile->'toolNames' tools from allrice_platform_employee_tenant_assignments d
    join allrice_platform_employee_revisions r on r.id=d.revision_id
    where d.organization_id=${organizationId} and d.workspace_id=${workspaceId} and d.active`;
  const tools = rows.flatMap((r) =>
    Array.isArray(r.tools) ? (r.tools as string[]) : [],
  );
  if (
    !tools.includes('browser.workspace') &&
    (await readDEntryCutoverState(tx)) === 'new-open'
  ) {
    const [activeInstance] = await tx`
      select 1 from allrice_employee_instances i
      join allrice_employee_assignments a on a.id=i.assignment_id
        and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
        and a.user_id=i.owner_id and a.active
      join allrice_employees e on e.id=a.employee_id
        and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id
        and e.status='active'
      where i.organization_id=${organizationId} and i.workspace_id=${workspaceId}
        and i.archived_at is null limit 1`;
    if (activeInstance) tools.push('browser.workspace');
  }
  if (!tools.length) return;
  await tx`select pg_advisory_xact_lock(hashtextextended(${`runtime-policy:${organizationId}:${workspaceId}`},0))`;
  const [row] =
    await tx`select version,controls from allrice_runtime_policy_controls where organization_id=${organizationId} and workspace_id=${workspaceId} for update`;
  const previous = RuntimePolicyControlsSchema.safeParse(row?.controls);
  if (row && !previous.success) return;
  const defaults = employeePublicationPolicy(
    undefined,
    tools,
    (row?.version ?? 0) + 1,
  );
  const missing = defaults.rules.filter(
    (rule) =>
      !previous.success ||
      !previous.data.rules.some((r) => r.action === rule.action),
  );
  if (previous.success && !missing.length) return;
  const controls = previous.success
    ? {
        ...previous.data,
        version: defaults.version,
        rules: [...previous.data.rules, ...missing],
      }
    : defaults;
  await tx`insert into allrice_runtime_policy_controls(organization_id,workspace_id,version,controls)
    values(${organizationId},${workspaceId},${controls.version},${tx.json(controls)})
    on conflict(organization_id,workspace_id) do update set version=excluded.version,controls=excluded.controls,updated_at=clock_timestamp()`;
}

/** Bootstrap managed cloud browser target, runtime policy defaults, and grants
 * for a brand-new 4.2-only workspace immediately after its first employee
 * instance is created, avoiding a cold-start wait for the periodic Worker
 * heartbeat. Runs in a standalone outer-lock-free transaction using the
 * standard deployment lock order:
 * employee-deployments -> runtime-policy -> targets -> cloud-grant-prepare. */
export async function ensureWorkspaceManagedBrowserReady(
  scope: Scope,
  personId: string,
  db = getDatabase(),
) {
  const { organizationId, workspaceId } = scope;
  const [status] = await db<
    {
      has_browser_target: boolean;
      has_browser_policy: boolean;
      has_recent_report: boolean;
    }[]
  >`
    select
      exists(
        select 1 from allrice_execution_targets
        where organization_id=${organizationId} and workspace_id=${workspaceId}
          and kind='cloud_sandbox' and metadata->>'managedBy'='allrice'
          and (target_key='allrice.cloud.browser' or capabilities ? 'browser.navigate')
      ) as has_browser_target,
      exists(
        select 1 from allrice_runtime_policy_controls
        where organization_id=${organizationId} and workspace_id=${workspaceId}
          and exists(
            select 1 from jsonb_array_elements(
              case when jsonb_typeof(controls->'rules')='array' then controls->'rules' else '[]'::jsonb end
            ) rule where rule->>'action'='cloud.browser.act'
          )
      ) as has_browser_policy,
      exists(
        select 1 from allrice_runtime_metadata
        where starts_with(key,'managed-cloud-environments:')
          and updated_at between clock_timestamp()-interval '120 seconds' and clock_timestamp()
      ) as has_recent_report`;
  if (!status) return;
  const browserAvailable =
    status.has_browser_target || status.has_recent_report;
  if (!browserAvailable) return;
  if (status.has_browser_target && status.has_browser_policy) return;
  try {
    await db.begin(async (tx) => {
      await tx`set local lock_timeout = '1500ms'`;
      await tx`set local statement_timeout = '5000ms'`;
      if ((await readDEntryCutoverState(tx)) !== 'new-open') return;
      const [activeWorkspace] = await tx`
        select w.id from allrice_workspaces w
        join allrice_organizations o on o.id=w.organization_id
        where w.id=${workspaceId} and w.organization_id=${organizationId}
          and w.archived_at is null and o.archived_at is null`;
      if (!activeWorkspace) return;
      await tx`select pg_advisory_xact_lock(hashtextextended(${`employee-deployments:${organizationId}:${workspaceId}`},0))`;
      await prepareTenantExecutionDefaults(tx, scope);
      if (!status.has_browser_target)
        await prepareManagedCloudTargets(tx, scope);
      await prepareTenantCloudGrants(tx, {
        ...scope,
        personIds: [personId],
        kinds: ['browser'],
      });
    });
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : null;
    if (code === '55P03' || code === '57014') {
      console.warn('[4.2] managed browser readiness deferred', {
        organizationId,
        workspaceId,
        code,
      });
      return;
    }
    throw error;
  }
}
