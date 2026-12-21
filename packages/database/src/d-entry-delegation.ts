import { createHash } from 'node:crypto';
import {
  DEntryDelegationOriginSchema,
  DEntryDelegationTeamSchema,
  DEntryTeamReturnAuthorizationSchema,
  EmployeeAccentColorSchema,
  readDEntryAdmittedTeamIntent,
  readBuiltInDelegationEvidence,
  selectDEntryGeneration,
  type DEntryAccountDirectory,
  type DEntryAccountHostKey,
  type DEntryDelegationOrigin,
  type DEntryDelegationTeam,
  type DEntryEmployeeSessionBinding,
  type DEntryTaskQueueState,
  type RequestContext,
} from '@allrice/contracts';
import type { Sql, TransactionSql } from 'postgres';
import { ZodError } from 'zod';
import type { DEntryAccountPublicationSource } from './d-entry-account-publication.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data-access-error.ts';
import {
  DEntryA2WriteFrozenError,
  lockDEntryA2WriteScopes,
} from './d-entry-a2-write-revocation.ts';
import {
  matchesDEntryTeamAuthorization,
  readDEntryTeamAccess,
  readDEntryTeamEpochs,
  teamTaskPluginSettingKey,
} from './team-task-plugin.ts';
import {
  assertDEntryAccountHostWriter,
  withDEntryAccountReadPublication,
  type DEntryAccountReadBudget,
} from './d-entry-account-host.ts';
import { readDEntryEmployeeSessionOrigin } from './d-entry-employee-session.ts';
import {
  assertDEntryNativeDistribution,
  projectDEntryEmployeeOrigin,
  type DEntryEmployeeOriginRow,
} from './d-entry-native-root.ts';
import {
  readDEntryOrganizationRelease,
  readDEntryReleasePolicy,
} from './d-entry-release-policy.ts';
import { getEmployeeInstance } from './employees/employee-instances.ts';

export class DEntryDelegationIssuerRevoked extends DataAccessError {
  constructor() {
    super('authorization_denied');
  }
}

// Both member gates select the issuing queue row as q. Hold the matching Run
// through the handoff so a concurrent stop either wins first or waits for it.
export function dEntryDelegationIssuerRunCancelled(tx: Sql | TransactionSql) {
  return tx`coalesce((
    select r.state='canceled' from allrice_runs r
    where r.id=q.id and r.organization_id=q.organization_id
      and r.workspace_id=q.workspace_id and r.owner_id=q.person_id
    for share of r nowait
  ), false)`;
}

/** The accepted member keeps the lead's original intent and needs the same
 * live grant when it resumes, writes to the provider, or discloses a result. */
export async function assertDEntryMemberDelegationGrant(
  tx: Sql | TransactionSql,
  recipient: DEntryEmployeeSessionBinding,
  input: Record<string, unknown>,
  loginSessionId: string | null,
) {
  if (
    input.teamReturnToLead === true ||
    input.teamReturnAuthorization === undefined
  )
    return;
  const proof = DEntryTeamReturnAuthorizationSchema.safeParse(
    input.teamReturnAuthorization,
  );
  const issuer = DEntryDelegationOriginSchema.safeParse(input.delegation);
  const deny = () => {
    throw new DEntryDelegationIssuerRevoked();
  };
  if (!proof.success || !issuer.success || !loginSessionId) return deny();
  const builtIn = proof.data.kind === 'built-in';
  const { personId, organizationId, vmId } = recipient;
  const { nativeSessionId, runId } = issuer.data;
  const [lead] = await tx<
    {
      input: Record<string, unknown>;
      requestId: string;
      state: DEntryTaskQueueState;
      runCancelled: boolean;
      workspaceId: string;
      employeeInstanceId: string;
      employeeId: string;
    }[]
  >`
    select q.input,q.request_id as "requestId",q.state,q.workspace_id as "workspaceId",
      q.employee_instance_id as "employeeInstanceId",a.employee_id as "employeeId",
      ${builtIn ? dEntryDelegationIssuerRunCancelled(tx) : tx`false`} as "runCancelled"
    from allrice_d_entry_task_queue q
    join allrice_d_entry_employee_sessions s on s.vm_id=q.vm_id
      and s.native_session_id=q.native_session_id and s.thread_id=q.thread_id
      and s.person_id=q.person_id and s.organization_id=q.organization_id
      and s.workspace_id=q.workspace_id and s.employee_instance_id=q.employee_instance_id
      and s.parent_native_session_id is null
    join allrice_chat_sessions thread on thread.id=q.thread_id
      and thread.owner_id=q.person_id and thread.organization_id=q.organization_id
      and thread.workspace_id=q.workspace_id and thread.employee_instance_id=q.employee_instance_id
      and thread.archived_at is null and thread.visibility='private'
      and thread.execution_generation='4.0'
    join allrice_employee_instances i on i.id=q.employee_instance_id
      and i.owner_id=q.person_id and i.organization_id=q.organization_id
      and i.workspace_id=q.workspace_id and i.archived_at is null
    join allrice_employee_assignments a on a.id=i.assignment_id
      and a.user_id=q.person_id and a.organization_id=q.organization_id
      and a.workspace_id=q.workspace_id and a.active
    join allrice_employees e on e.id=a.employee_id and e.status='active'
      and e.organization_id=q.organization_id and e.workspace_id=q.workspace_id
    where q.id=${runId} and q.source='prompt'
      and q.person_id=${personId} and q.organization_id=${organizationId} and q.vm_id=${vmId}
      and q.native_session_id=${nativeSessionId} and q.login_session_id=${loginSessionId}
    for share of q,s,thread,i,a,e nowait`;
  if (!lead || (builtIn && (lead.state === 'cancelled' || lead.runCancelled)))
    return deny();
  const { workspaceId, employeeInstanceId } = lead;
  const deployments = await tx<{ active: boolean }[]>`
    select d.active from allrice_platform_employee_tenant_assignments d
    join allrice_employee_assignments a on a.employee_id=d.tenant_employee_id
      and a.organization_id=d.organization_id and a.workspace_id=d.workspace_id
    join allrice_employee_instances i on i.assignment_id=a.id
    where i.id=${employeeInstanceId} order by d.id for share of d nowait`;
  if (deployments.some(({ active }) => !active)) return deny();
  if (
    workspaceId !== recipient.workspaceId &&
    !(
      await readContentPrincipal(
        {
          actor: { type: 'user', id: personId },
          sessionId: loginSessionId,
          organizationId,
          workspaceId,
        },
        tx,
        true,
      )
    )?.writable
  )
    return deny();
  // The revoker may have committed only a freeze before releasing its row
  // locks. Pin its write scopes and recheck freezes on a fresh snapshot.
  await lockDEntryA2WriteScopes(
    tx,
    { personId, organizationId, workspaceId, employeeInstanceId },
    lead.employeeId,
  );
  const [frozen] = await tx`select 1 from allrice_employee_instances i
    join allrice_employee_assignments a on a.id=i.assignment_id
    where i.id=${employeeInstanceId} and not ${delegationA2Open(tx)}`;
  if (frozen) throw new DEntryA2WriteFrozenError();
  if (proof.data.kind === 'built-in') {
    const origin = await readDEntryEmployeeSessionOrigin(
      { personId, organizationId, vmId, nativeSessionId },
      tx,
    );
    if (
      !origin ||
      !readBuiltInDelegationEvidence(lead.input, origin.binding, {
        id: runId,
        requestId: lead.requestId,
        loginSessionId,
      })
    )
      return deny();
  } else {
    const intent = readDEntryAdmittedTeamIntent(lead.input, nativeSessionId);
    if (
      intent &&
      (!intent.enabled ||
        intent.grantEpoch !== proof.data.grantEpoch ||
        intent.preferenceRevision !== proof.data.preferenceRevision)
    )
      return deny();
  }
  if (
    !(await matchesDEntryTeamAuthorization(
      tx,
      { personId, organizationId, workspaceId, employeeInstanceId },
      proof.data,
      true,
    ))
  )
    return deny();
}

/** Retries of one delivery can have different native call IDs. Both the
 * queue key and provisional thread identify the same task in the source Run. */
export function dEntryDelegationDeliveryIds(
  runId: string,
  employeeInstanceId: string,
  instructions: string,
) {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'allrice-delegation',
        runId,
        employeeInstanceId,
        instructions.trim(),
      ]),
    )
    .digest();
  const requestId = digest.toString('hex');
  digest[6] = (digest[6]! & 0x0f) | 0x80;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.toString('hex', 0, 16);
  const operationId = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
  return { requestId, operationId };
}

/** Locate the human issuer without a Queue lock. Hold its current login and
 * both eligible roots before callers take the Quota and Queue locks. */
export async function prepareDEntryDelegationIssuer(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  input: DEntryDelegationOrigin,
  recipient?: DEntryEmployeeSessionBinding,
) {
  const origin = DEntryDelegationOriginSchema.parse(input);
  const deny = () => {
    throw new DataAccessError('authorization_denied');
  };
  const [located] = await tx<{ login_session_id: string }[]>`
    select login_session_id from allrice_d_entry_task_queue
    where id=${origin.runId} and native_session_id=${origin.nativeSessionId}
      and person_id=${host.personId} and organization_id=${host.organizationId}
      and vm_id=${host.vmId} and source='prompt' and state='running'`;
  if (!located) return deny();
  const native = await readDEntryEmployeeSessionOrigin(
    { ...host, nativeSessionId: origin.nativeSessionId },
    tx,
  );
  if (!native || native.binding.parentNativeSessionId !== null) return deny();
  const binding = native.binding;
  if (recipient?.employeeInstanceId === binding.employeeInstanceId)
    return deny();
  const context: RequestContext & { sessionId: string } = {
    actor: { type: 'user', id: host.personId },
    requestId: origin.runId,
    sessionId: located.login_session_id,
    organizationId: host.organizationId,
    workspaceId: binding.workspaceId,
    memberships: [],
    authenticatedAt: new Date().toISOString(),
  };
  const roots = recipient ? [binding, recipient] : [binding];
  const workspaceIds = [...new Set(roots.map((root) => root.workspaceId))];
  // Pin the same principal rows in writer order for both workspaces at once.
  const [principal] = await tx`
    with organization as materialized (
      select id from allrice_organizations where id=${host.organizationId}
        and archived_at is null for share nowait
    ), workspace as materialized (
      select w.id from organization o join allrice_workspaces w on w.organization_id=o.id
      where w.id=any(${workspaceIds}::uuid[]) and w.archived_at is null
      order by w.id for share of w nowait
    ), person as materialized (
      select u.id from allrice_users u where u.id=${host.personId} and u.status='active'
        and (select count(*) from workspace)=${workspaceIds.length} for share of u nowait
    ), login as materialized (
      select s.id from person u join allrice_sessions s on s.user_id=u.id
      where s.id=${context.sessionId} and s.revoked_at is null
        and s.expires_at>clock_timestamp() for share of s nowait
    ), memberships as materialized (
      select m.workspace_id from login, allrice_memberships m
      where m.organization_id=${host.organizationId} and m.user_id=${host.personId}
        and m.active and m.role in ('admin','member')
        and (m.workspace_id is null or m.workspace_id=any(${workspaceIds}::uuid[]))
      order by m.id for share of m nowait
    )
    select login.id from login where (select count(*) from workspace w where exists (
      select from memberships m where m.workspace_id is null or m.workspace_id=w.id
    ))=${workspaceIds.length}`;
  if (!principal) return deny();
  await lockDEntryDelegationPublicationSources(
    tx,
    { ...host, workspaceId: binding.workspaceId },
    roots.map((root) => ({
      delegationWorkspaceId: root.workspaceId,
      employeeInstanceId: root.employeeInstanceId,
      threadId: root.threadId,
      nativeSessionId: root.nativeSessionId,
      nativeWorkspaceId: root.nativeWorkspaceId,
    })),
    workspaceIds,
    false,
  );

  return {
    context,
    binding,
    async lockQueue() {
      // Take a fresh snapshot after acquiring the Quota lock. The initial
      // lookup conveys no authority to act on a cancelled/replaced Run.
      const [row] = await tx`
        select q.id from allrice_d_entry_task_queue q
        join allrice_d_entry_business_run_origins b on b.run_id=q.id
        join allrice_runs r on r.id=q.id
        join allrice_sessions login on login.id=q.login_session_id
          and login.user_id=q.person_id and login.revoked_at is null
          and login.expires_at>clock_timestamp()
        where q.id=${origin.runId} and q.native_session_id=${binding.nativeSessionId}
          and q.person_id=${host.personId} and q.organization_id=${host.organizationId}
          and q.vm_id=${host.vmId} and q.source='prompt'
          and q.workspace_id=${binding.workspaceId} and q.thread_id=${binding.threadId}
          and q.employee_instance_id=${binding.employeeInstanceId}
          and q.login_session_id=${context.sessionId}
          and q.native_message_id is not null and q.state='running' and r.state='running'
          and q.claim_generation=${host.generation} and q.native_generation=${host.generation}
          and q.claim_instance_id=${host.instanceId} and q.claim_epoch=${host.leaseEpoch}
          and r.organization_id=q.organization_id and r.owner_id=q.person_id
          and r.workspace_id=q.workspace_id
          and b.origin->'source'->>'kind'='human'
          and b.origin->'source'->>'loginSessionId'=q.login_session_id::text
          and b.origin->'employee'->>'rootNativeSessionId'=q.native_session_id
          and b.origin->'employee'->'session'->>'employeeInstanceId'=q.employee_instance_id::text
          and b.origin->'employee'->'session'->>'threadId'=q.thread_id::text
        for share of q,r,b nowait`;
      if (!row) return deny();
    },
  };
}

/** The caller has pinned VM/Host (and Quota when it needs it) before it takes
 * the issuing Queue lock. */
export async function requireDEntryDelegationIssuer(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  input: DEntryDelegationOrigin,
) {
  const { context, binding, lockQueue } = await prepareDEntryDelegationIssuer(
    tx,
    host,
    input,
  );
  await lockQueue();
  return { context, binding };
}

/** The account directory uses alias s for its chat Session row. */
export function accountDelegationPrepared(sql: Sql | TransactionSql) {
  return sql`exists (
      select 1 from allrice_audit_events marker
      where marker.organization_id=s.organization_id and marker.workspace_id=s.workspace_id
        and marker.actor_id=s.owner_id and marker.resource_id=s.id
        and marker.action='session.delegation.prepare' and marker.resource_type='chat_session'
    )`;
}

/** The private provisional thread may be retried. Its A4 receipt publishes
 * it in the authoritative directory for explicit navigation. */
export function accountDelegationPublished(sql: Sql | TransactionSql) {
  return sql`(
    not ${accountDelegationPrepared(sql)} or exists (
      select 1 from allrice_d_entry_task_queue q
      where q.organization_id=s.organization_id and q.workspace_id=s.workspace_id
        and q.person_id=s.owner_id and q.thread_id=s.id
        and q.employee_instance_id=s.employee_instance_id and q.source='delegation'
    )
  )`;
}

export async function readDEntryDelegationEmployee(
  context: RequestContext,
  employeeInstanceId: string,
  sql: Sql | TransactionSql = getDatabase(),
) {
  const employee = await getEmployeeInstance(context, employeeInstanceId, sql);
  const version = employee.profile.name
    ? undefined
    : (
        await sql<{ name: string }[]>`select name from allrice_employee_versions
        where id=${employee.source.employeeVersionId}
          and organization_id=${employee.organizationId} and workspace_id=${employee.workspaceId}`
      )[0];
  const employeeName = employee.profile.name ?? version?.name;
  if (!employeeName) throw new DataAccessError('not_found');
  return {
    employeeName,
    accentColor: employee.profile.appearance?.accentColor,
  };
}

type HistoryRoot = Pick<
  DEntryAccountDirectory['roots'][number],
  'threadId' | 'nativeSessionId'
>;
type CheckHistoryDelivery = () => void;

type TeamRead = {
  budget?: DEntryAccountReadBudget;
  source?: Pick<
    DEntryAccountDirectory['roots'][number],
    'workspaceId' | 'employeeInstanceId' | 'nativeSessionId'
  >;
  targetThreadId?: string;
  directoryRoots?: DEntryAccountDirectory['roots'];
  write?(
    team: DEntryDelegationTeam,
    ordinaryRoots: ReadonlySet<string>,
    assertLive: CheckHistoryDelivery,
  ): void;
};

export class DEntryDelegationHistoryUnavailable extends DataAccessError {
  constructor() {
    super('authorization_denied');
  }
}

function assertAccountHistoryContext(
  context: RequestContext,
  host: DEntryAccountHostKey,
) {
  if (
    context.actor.type !== 'user' ||
    context.actor.id !== host.personId ||
    context.organizationId !== host.organizationId ||
    !context.sessionId
  )
    throw new DataAccessError('authorization_denied');
}

export type DEntryDelegationReadRoot = {
  workspaceId: string;
  employeeInstanceId: string;
  threadId: string;
  nativeSessionId: string;
  nativeWorkspaceId: string;
};

/** Uses the instance (i) and assignment (a) in the caller's authorized projection. */
function delegationA2Open(tx: Sql | TransactionSql) {
  return tx`not exists (
    select from allrice_d_entry_a2_revocation_freezes f
    where f.organization_id=i.organization_id and (
      (f.scope_kind='instance' and f.workspace_id=i.workspace_id and f.subject_id=i.id)
      or (f.scope_kind='assignment' and f.workspace_id=i.workspace_id and f.subject_id=a.employee_id)
      or (f.scope_kind='member' and f.subject_id=i.owner_id
        and (f.workspace_id is null or f.workspace_id=i.workspace_id))
    ) and (f.retry_until>clock_timestamp() or exists (
      select from allrice_d_entry_a2_write_operations w
      where w.organization_id=f.organization_id and w.finished_at is null
        and w.registration_seq<=f.cutoff and (
          (f.scope_kind='instance' and w.workspace_id=f.workspace_id and w.employee_instance_id=f.subject_id)
          or (f.scope_kind='assignment' and w.workspace_id=f.workspace_id and w.employee_id=f.subject_id)
          or (f.scope_kind='member' and w.person_id=f.subject_id
            and (f.workspace_id is null or w.workspace_id=f.workspace_id))
        )
    ))
  )`;
}

/** The current recipient's roster rows are already locked. Pin its private
 * root and read freezes on a fresh snapshot before releasing protected output. */
export async function lockDEntryTeamHistoryDeliveryRoot(
  tx: TransactionSql,
  root: DEntryEmployeeSessionBinding,
) {
  const [current] = await tx<{ open: boolean }[]>`
    select (${delegationA2Open(tx)}) as open
    from allrice_chat_sessions s
    join allrice_employee_instances i on i.id=s.employee_instance_id
      and i.organization_id=s.organization_id and i.workspace_id=s.workspace_id and i.owner_id=s.owner_id
    join allrice_employee_assignments a on a.id=i.assignment_id
    where s.id=${root.threadId} and s.workspace_id=${root.workspaceId}
      and s.organization_id=${root.organizationId} and s.owner_id=${root.personId}
      and s.employee_instance_id=${root.employeeInstanceId}
      and s.visibility='private' and s.archived_at is null and s.execution_generation='4.0'
    for share of s nowait`;
  if (!current) return false;
  if (!current.open) throw new DEntryA2WriteFrozenError();
  return true;
}

/** Batch-lock current active Team employees in deterministic sorted ID order
 * via a single unnest query, then verify deployments and 4.0 release policy.
 * The issuer pins the shared login. Each colleague needs a writable seat in
 * their workspace, backed by a locked active organization or workspace member. */
export async function lockDEntryTeamEmployees(
  tx: TransactionSql,
  host: Pick<DEntryAccountHostKey, 'organizationId' | 'personId'>,
  employeeInstanceIds: readonly string[],
  signal: AbortSignal,
  allowPartial = false,
) {
  const uniqueIds = [...new Set(employeeInstanceIds)].sort();
  const result = new Map<string, { workspaceId: string; name: string }>();
  if (uniqueIds.length === 0) return result;
  signal.throwIfAborted();
  const rows = await tx<
    {
      workspace_id: string;
      instance_id: string;
      name: string;
    }[]
  >`
    with wanted as materialized (
      select i.id,i.workspace_id
      from unnest(${uniqueIds}::uuid[]) as requested(id)
      join allrice_employee_instances i on i.id=requested.id
      where i.organization_id=${host.organizationId}
        and i.owner_id=${host.personId} and i.archived_at is null
    ), writable as materialized (
      select m.workspace_id
      from allrice_memberships m
      where m.organization_id=${host.organizationId} and m.user_id=${host.personId}
        and m.active and m.role in ('admin','member')
        and (m.workspace_id is null or m.workspace_id in (select workspace_id from wanted))
      order by m.id for share of m nowait
    )
    select i.workspace_id,i.id as instance_id,coalesce(nullif(i.profile->>'name',''),v.name) as name
    from wanted
    join allrice_employee_instances i on i.id=wanted.id and i.workspace_id=wanted.workspace_id
      and i.organization_id=${host.organizationId}
      and i.owner_id=${host.personId}
      and i.archived_at is null
    join allrice_employee_assignments a on a.id=i.assignment_id
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
      and a.user_id=i.owner_id and a.active
    join allrice_employees e on e.id=a.employee_id
      and e.organization_id=i.organization_id and e.workspace_id=i.workspace_id
      and e.status='active'
    join allrice_employee_versions v on v.id=a.employee_version_id and v.employee_id=a.employee_id
      and v.organization_id=a.organization_id and v.workspace_id=a.workspace_id
    join allrice_users u on u.id=i.owner_id and u.status='active'
    join allrice_organizations o on o.id=i.organization_id and o.archived_at is null and o.slug<>'allrice-platform'
    join allrice_workspaces ws on ws.id=i.workspace_id and ws.organization_id=o.id
      and ws.archived_at is null
    where exists (select from writable m where m.workspace_id is null or m.workspace_id=ws.id)
    and not exists (
      select 1 from allrice_platform_employee_tenant_assignments d
      where d.organization_id=o.id and d.workspace_id=ws.id
        and d.tenant_employee_id=e.id and not d.active
    )
    order by i.id
    for share of i,a,u,o,ws,e nowait`;
  signal.throwIfAborted();
  if (!rows.length || (!allowPartial && rows.length !== uniqueIds.length))
    return result;
  // Read again after the employee locks in READ COMMITTED: a deployment
  // withdrawal can have committed while the roster statement was taking locks.
  const deployments = await tx<{ instance_id: string; active: boolean }[]>`
    select i.id as instance_id,d.active
    from allrice_platform_employee_tenant_assignments d
    join allrice_employee_assignments a on a.employee_id=d.tenant_employee_id
      and a.organization_id=d.organization_id and a.workspace_id=d.workspace_id
    join allrice_employee_instances i on i.assignment_id=a.id
    where i.id=any(${rows.map(({ instance_id }) => instance_id)}::uuid[])
    order by d.id for share of d nowait`;
  const { released } = await readDEntryOrganizationRelease(
    host,
    tx,
    true,
    signal,
  );
  signal.throwIfAborted();
  if (!released) return result;
  const withdrawn = new Set(
    deployments
      .filter(({ active }) => !active)
      .map(({ instance_id }) => instance_id),
  );
  if (!allowPartial && withdrawn.size) return result;
  for (const row of rows)
    if (!withdrawn.has(row.instance_id))
      result.set(row.instance_id, {
        workspaceId: row.workspace_id,
        name: row.name,
      });
  return result;
}

/** Delegations can bind several workspaces to the same exact account. The
 * publisher already holds the VM, Host and all applicable memberships. */
export async function lockDEntryDelegationPublicationSources(
  tx: TransactionSql,
  scope: Pick<DEntryAccountHostKey, 'organizationId' | 'personId' | 'vmId'> & {
    workspaceId: string;
  },
  sources: readonly DEntryAccountPublicationSource[],
  workspaceIds: string[],
  checkFreeze: boolean,
) {
  const deny = () => new DataAccessError('authorization_denied');
  if (
    sources.some(
      (source) =>
        !source.threadId ||
        !source.nativeSessionId ||
        source.employeeArchived ||
        source.threadArchivedAt,
    )
  )
    throw deny();
  const { organizationId, personId, vmId, workspaceId } = scope;
  const ids = [
    ...new Set(sources.map(({ employeeInstanceId }) => employeeInstanceId)),
  ];
  // A pending deployment withdrawal can commit only its A2 freeze. Pin
  // that deployment before assignment and instance, in the writer's order.
  const instances = await tx<{ id: string; workspace_id: string }[]>`
    with deployed as materialized (
      select d.active from allrice_platform_employee_tenant_assignments d
      where d.organization_id=${organizationId} and d.workspace_id=any(${workspaceIds}::uuid[]) and exists (
        select from allrice_employee_instances i
        join allrice_employee_assignments a on a.id=i.assignment_id
        where i.id=any(${ids}::uuid[]) and a.employee_id=d.tenant_employee_id
          and a.organization_id=d.organization_id and a.workspace_id=d.workspace_id
      )
      order by d.id for share of d
    ), assigned as materialized (
      select a.id from allrice_employee_assignments a
      where a.organization_id=${organizationId} and a.workspace_id=any(${workspaceIds}::uuid[])
        and a.user_id=${personId} and a.active
        and not exists(select from deployed where not active)
        and a.id in (select i.assignment_id from allrice_employee_instances i
          where i.id=any(${ids}::uuid[]) and i.organization_id=a.organization_id
            and i.workspace_id=a.workspace_id and i.owner_id=a.user_id)
      order by a.id for share of a
    )
    select i.id,i.workspace_id from allrice_employee_instances i
    join assigned a on a.id=i.assignment_id
    where i.id=any(${ids}::uuid[]) and i.organization_id=${organizationId}
      and i.workspace_id=any(${workspaceIds}::uuid[]) and i.owner_id=${personId} and i.archived_at is null
    order by i.id for share of i`;
  const employees = new Map(instances.map((row) => [row.id, row.workspace_id]));
  if (
    sources.some(
      (source) =>
        employees.get(source.employeeInstanceId) !==
        (source.delegationWorkspaceId ?? workspaceId),
    )
  )
    throw deny();
  const roots = await tx<
    {
      thread_id: string;
      employee_instance_id: string;
      workspace_id: string;
      native_session_id: string;
      native_workspace_id: string;
    }[]
  >`
    with catalog as materialized (
      select e.id,e.organization_id,e.workspace_id,e.status
      from allrice_employee_instances i
      join allrice_employee_assignments a on a.id=i.assignment_id
      join allrice_employees e on e.id=a.employee_id
        and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id
      where i.id=any(${ids}::uuid[]) and i.organization_id=${organizationId}
        and i.workspace_id=any(${workspaceIds}::uuid[]) and i.owner_id=${personId}
      order by e.id for share of e nowait
    ), sessions as materialized (
      select s.id,s.workspace_id,s.employee_instance_id from allrice_chat_sessions s
      join allrice_employee_instances i on i.id=s.employee_instance_id
        and i.organization_id=s.organization_id and i.workspace_id=s.workspace_id and i.owner_id=s.owner_id
      join allrice_employee_assignments a on a.id=i.assignment_id
      where s.id=any(${[...new Set(sources.map(({ threadId }) => threadId!))]}::uuid[])
        and s.organization_id=${organizationId} and s.workspace_id=any(${workspaceIds}::uuid[])
        and s.owner_id=${personId} and s.employee_instance_id=any(${ids}::uuid[])
        and s.visibility='private' and s.archived_at is null and s.execution_generation='4.0'
        and exists (
          select from catalog e where e.id=a.employee_id
            and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id
            and e.status='active'
        )
      order by s.id for share of s
    )
    select n.thread_id,n.employee_instance_id,n.workspace_id,n.native_session_id,n.native_workspace_id
    from allrice_d_entry_employee_sessions n join sessions s on s.id=n.thread_id
      and s.workspace_id=n.workspace_id and s.employee_instance_id=n.employee_instance_id
    where n.vm_id=${vmId} and n.organization_id=${organizationId} and n.person_id=${personId}
      and n.parent_native_session_id is null
    order by n.thread_id for share of n`;
  const current = new Map(roots.map((root) => [root.thread_id, root]));
  for (const source of sources) {
    const root = current.get(source.threadId!);
    if (
      !root ||
      root.employee_instance_id !== source.employeeInstanceId ||
      root.workspace_id !== (source.delegationWorkspaceId ?? workspaceId) ||
      root.native_session_id !== source.nativeSessionId ||
      (source.nativeWorkspaceId !== undefined &&
        root.native_workspace_id !== source.nativeWorkspaceId)
    )
      throw deny();
  }
  if (checkFreeze) {
    // A revoker can commit a freeze without changing the row it locked.
    // This statement must take a new snapshot after the parent locks.
    const [frozen] = await tx`
      select 1 from allrice_employee_instances i
      join allrice_employee_assignments a on a.id=i.assignment_id
      where i.id=any(${ids}::uuid[]) and not ${delegationA2Open(tx)}
      limit 1`;
    if (frozen) throw deny();
  }
}

function participantJoins(tx: TransactionSql) {
  return tx`join allrice_d_entry_employee_presets p on p.id=n.preset_id
    join allrice_chat_sessions s on s.id=n.thread_id and s.owner_id=n.person_id
      and s.organization_id=n.organization_id and s.workspace_id=n.workspace_id
      and s.employee_instance_id=n.employee_instance_id and s.archived_at is null
      and s.visibility='private' and s.execution_generation='4.0'
    join allrice_employee_instances i on i.id=n.employee_instance_id
      and i.owner_id=n.person_id and i.organization_id=n.organization_id
      and i.workspace_id=n.workspace_id and i.archived_at is null
    join allrice_employee_assignments a on a.id=i.assignment_id and a.active
      and a.user_id=i.owner_id and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
    join allrice_employees e on e.id=a.employee_id and e.status='active'
      and e.organization_id=i.organization_id and e.workspace_id=i.workspace_id
    join allrice_workspaces w on w.id=n.workspace_id and w.organization_id=n.organization_id and w.archived_at is null
    left join allrice_employee_versions v on v.id=a.employee_version_id
      and v.organization_id=i.organization_id and v.workspace_id=i.workspace_id`;
}

function currentParticipant(
  tx: TransactionSql,
  host: Pick<DEntryAccountHostKey, 'vmId' | 'personId' | 'organizationId'>,
  vmIds?: readonly string[],
) {
  return tx`${vmIds ? tx`n.vm_id=any(${[...vmIds]}::uuid[])` : tx`n.vm_id=${host.vmId}`} and n.person_id=${host.personId} and n.organization_id=${host.organizationId}
      and n.parent_native_session_id is null
      and exists(select from allrice_memberships m where m.user_id=n.person_id
        and m.organization_id=n.organization_id and m.active and m.role in ('admin','member')
        and (m.workspace_id is null or m.workspace_id=n.workspace_id))
      and not exists(select from allrice_platform_employee_tenant_assignments d
        where d.organization_id=n.organization_id and d.workspace_id=n.workspace_id
          and d.tenant_employee_id=e.id and not d.active)`;
}

function participantColumns(tx: TransactionSql) {
  return tx`n.workspace_id as "workspaceId",n.employee_instance_id as "employeeInstanceId",
    n.thread_id as "threadId",n.native_session_id as "nativeSessionId",
    coalesce(i.profile->>'name',v.name) as "employeeName",i.profile->'appearance'->>'accentColor' as accent`;
}

function participantOrigin(tx: TransactionSql) {
  return tx`to_jsonb(n) || jsonb_build_object(
    'employee_revision',p.employee_revision,'employee_version_id',p.employee_version_id)`;
}

function hasCompatibleDelegationOrigin(row: DEntryEmployeeOriginRow) {
  try {
    assertDEntryNativeDistribution(
      projectDEntryEmployeeOrigin(row),
      row.birth_artifact,
    );
    return true;
  } catch (error) {
    if (
      error instanceof ZodError ||
      (error instanceof Error &&
        (error.message === 'DSH_NATIVE_D_ENTRY_CONTEXT_INCOMPATIBLE' ||
          error.message === 'DSH_NATIVE_D_ENTRY_BIRTH_EVIDENCE_CONFLICT'))
    )
      return false;
    throw error;
  }
}

type ParticipantRow = Omit<DEntryDelegationReadRoot, 'nativeWorkspaceId'> & {
  employeeName: string;
  accent: unknown;
};

function participantView<T extends ParticipantRow>({ accent, ...row }: T) {
  return {
    ...row,
    accentColor:
      accent === null ? undefined : EmployeeAccentColorSchema.parse(accent),
  };
}

/** Exact roots and current employee authority in one short snapshot. */
export async function readDEntryDelegationRoots(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  nativeIds: string[],
  mode: 'status' | 'team',
  lock = false,
) {
  type Row = ParticipantRow & {
    nativeWorkspaceId: string;
    origin: DEntryEmployeeOriginRow;
  };
  const columns = tx`${participantColumns(tx)},
    n.native_workspace_id as "nativeWorkspaceId", ${participantOrigin(tx)} as origin`;
  const allowedParticipant = tx`${participantJoins(tx)}
    where ${currentParticipant(tx, host)}
      ${mode === 'status' ? tx`and ${delegationA2Open(tx)}` : tx``}`;
  // Keep the read-only joins correlated to each matched root. Flattening
  // them can repeatedly scan unrelated employee and session rows.
  const rows = await (lock
    ? tx<Row[]>`select ${columns}
      from allrice_d_entry_employee_sessions n ${allowedParticipant}
      and n.native_session_id=any(${nativeIds}::text[])
      order by n.thread_id for share of n,s,i,a,e,w`
    : tx<Row[]>`select participant.*
      from allrice_d_entry_employee_sessions root
      cross join lateral (
        select ${columns} from (select root.*) n ${allowedParticipant}
        offset 0
      ) participant
      where root.vm_id=${host.vmId} and root.person_id=${host.personId}
        and root.organization_id=${host.organizationId}
        and root.native_session_id=any(${nativeIds}::text[])
        and root.parent_native_session_id is null`);
  return new Map(
    rows.flatMap(({ origin, ...row }) =>
      hasCompatibleDelegationOrigin(origin)
        ? [[row.nativeSessionId, participantView(row)] as const]
        : [],
    ),
  );
}

/** Batch O(1) read-only verification of root delegation sessions for Guest
 * reverse `read-sessions`, enforcing every predicate of single-session origin +
 * wake-roster + A2 freeze + 4.0 release policy without taking row locks.
 * Separates transient A2 write freezes (`frozenIds`) from permanent denials so
 * callers retain retryable semantics during A2 freeze windows. */
export async function readDEntryActiveDelegationSessions(
  tx: TransactionSql,
  host: Pick<DEntryAccountHostKey, 'vmId' | 'personId' | 'organizationId'>,
  nativeIds: readonly string[],
  signal?: AbortSignal,
  vmIds?: readonly string[],
): Promise<{ allowedIds: string[]; frozenIds: string[] }> {
  const unique = [...new Set(nativeIds)];
  if (!unique.length) return { allowedIds: [], frozenIds: [] };
  signal?.throwIfAborted();
  const rows = await tx<
    {
      native_session_id: string;
      workspace_id: string;
      employee_instance_id: string;
      revision: number;
      version_id: string;
      a2_open: boolean;
      origin: DEntryEmployeeOriginRow;
    }[]
  >`
    select n.native_session_id,n.workspace_id,n.employee_instance_id,
      i.revision,a.employee_version_id as version_id,
      (${delegationA2Open(tx)}) as a2_open,${participantOrigin(tx)} as origin
    from allrice_d_entry_employee_sessions n
    join allrice_d_entry_employee_presets p on p.id=n.preset_id
    join allrice_chat_sessions s on s.id=n.thread_id and s.owner_id=n.person_id
      and s.organization_id=n.organization_id and s.workspace_id=n.workspace_id
      and s.employee_instance_id=n.employee_instance_id and s.archived_at is null
      and s.visibility='private' and s.execution_generation='4.0'
    join allrice_employee_instances i on i.id=n.employee_instance_id
      and i.owner_id=n.person_id and i.organization_id=n.organization_id
      and i.workspace_id=n.workspace_id and i.archived_at is null
    join allrice_employee_assignments a on a.id=i.assignment_id and a.active
      and a.user_id=i.owner_id and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
    join allrice_employees e on e.id=a.employee_id and e.status='active'
      and e.organization_id=i.organization_id and e.workspace_id=i.workspace_id
    join allrice_users u on u.id=i.owner_id and u.status='active'
    join allrice_organizations o on o.id=i.organization_id and o.archived_at is null and o.slug<>'allrice-platform'
    join allrice_workspaces w on w.id=n.workspace_id and w.organization_id=o.id and w.archived_at is null
    where ${currentParticipant(tx, host, vmIds)}
      and n.native_session_id=any(${unique}::text[])`;
  signal?.throwIfAborted();
  if (!rows.length) return { allowedIds: [], frozenIds: [] };
  const policy = await readDEntryReleasePolicy(tx, false, signal);
  signal?.throwIfAborted();
  const allowedIds: string[] = [];
  const frozenIds: string[] = [];
  for (const row of rows) {
    if (!hasCompatibleDelegationOrigin(row.origin)) continue;
    if (
      selectDEntryGeneration(policy, {
        organizationId: host.organizationId,
        personId: host.personId,
        workspaceId: row.workspace_id,
        employeeInstanceId: row.employee_instance_id,
        employeeRevision: row.revision,
        employeeVersionId: row.version_id,
        threadId: null,
      }) !== '4.0'
    )
      continue;
    if (row.a2_open) allowedIds.push(row.native_session_id);
    else frozenIds.push(row.native_session_id);
  }
  return { allowedIds, frozenIds };
}

/** Keep the employee and epoch pins ahead of the observer's queue rows. */
export async function lockTeamParticipantsAndEpochs<Row>(
  tx: TransactionSql,
  account: Pick<DEntryAccountHostKey, 'organizationId' | 'personId' | 'vmId'>,
  options: {
    lock: boolean;
    employeeIds: readonly string[];
    signal?: AbortSignal | undefined;
    pinnedEmployees?: ReadonlyMap<string, { workspaceId: string }> | undefined;
    discovered: Row[];
    readPinnedRows(): Promise<Row[]>;
    nativeSessionIds: readonly string[];
    vmIds: readonly string[];
  },
) {
  const { lock, employeeIds, signal, pinnedEmployees } = options;
  const pinned =
    pinnedEmployees ??
    (lock
      ? await lockDEntryTeamEmployees(
          tx,
          account,
          employeeIds,
          signal ?? AbortSignal.timeout(1_500),
          true,
        )
      : undefined);
  const epochs = await readDEntryTeamEpochs(tx, account, lock, true);
  const rows = options.lock
    ? await options.readPinnedRows()
    : options.discovered;
  const { allowedIds } = await readDEntryActiveDelegationSessions(
    tx,
    account,
    options.nativeSessionIds,
    signal,
    options.vmIds,
  );
  return { pinned, epochs, rows, active: new Set(allowedIds) };
}

/** The caller has already scoped q to the account. Leave pre-proof links on
 * their original current-participant path. A recorded grant is never replaced
 * by the built-in capability when interpreting a historical member. */
export function currentDEntryDelegationEvidence(
  tx: TransactionSql,
  scope: Pick<DEntryAccountHostKey, 'organizationId' | 'personId'>,
) {
  return tx`(
    not (q.input ? 'teamReturnAuthorization')
    or exists (
      select 1 from allrice_d_entry_task_queue issuer
      where issuer.id=case when pg_input_is_valid(q.input->'delegation'->>'runId','uuid')
        then (q.input->'delegation'->>'runId')::uuid end
        and issuer.source='prompt' and issuer.person_id=q.person_id
        and issuer.organization_id=q.organization_id and issuer.vm_id=q.vm_id
        and issuer.login_session_id=q.login_session_id
        and issuer.native_session_id=q.input->'delegation'->>'nativeSessionId'
        and issuer.employee_instance_id<>q.employee_instance_id
        and issuer.native_message_id is not null
        and (
          (q.input->'teamReturnAuthorization'->>'kind'='built-in'
            and issuer.input->'builtInDelegation'->>'kind'='built-in'
            and issuer.input->'builtInDelegation'->>'taskId'=issuer.id::text
            and issuer.input->'builtInDelegation'->>'loginSessionId'=issuer.login_session_id::text
            and issuer.input->'builtInDelegation'->>'requestId'=issuer.request_id
            and issuer.input->'builtInDelegation'->'binding'->>'nativeSessionId'=issuer.native_session_id
            and issuer.input->'builtInDelegation'->'binding'->>'threadId'=issuer.thread_id::text)
          or (not (issuer.input ? 'builtInDelegation')
            and q.input->'teamReturnAuthorization'->>'kind' is null
            and (not (issuer.input ? 'admittedTeamIntent') or (
              issuer.input->'admittedTeamIntent'->>'enabled'='true'
              and issuer.input->'admittedTeamIntent'->>'rootSessionId'=issuer.native_session_id
              and issuer.input->'admittedTeamIntent'->>'grantEpoch'=q.input->'teamReturnAuthorization'->>'grantEpoch'
              and issuer.input->'admittedTeamIntent'->>'preferenceRevision'=q.input->'teamReturnAuthorization'->>'preferenceRevision'
            ))
            and exists (
              select 1 from allrice_settings plugin where plugin.scope_type='user'
                and plugin.scope_id=${scope.personId} and plugin.key=${teamTaskPluginSettingKey(scope)}
                and plugin.value->>'installed'='true'
                and plugin.value->'grants' @> jsonb_build_array(jsonb_build_object(
                  'workspaceId',issuer.workspace_id, 'employeeInstanceId',issuer.employee_instance_id,
                  'epoch',q.input->'teamReturnAuthorization'->>'grantEpoch'
                ))
            )
          )
        )
    )
  )`;
}

/** Verify in one O(1) query that a selected colleague root was genuinely
 * delegated from the claimed lead session within the same account Host. */
export async function hasDEntryDelegationLink(
  tx: TransactionSql,
  scope: Pick<DEntryAccountHostKey, 'vmId' | 'personId' | 'organizationId'> & {
    workspaceId: string;
  },
  selected: Pick<
    DEntryAccountPublicationSource,
    'employeeInstanceId' | 'threadId' | 'nativeSessionId'
  >,
  leadNativeSessionId: string,
): Promise<boolean> {
  if (!selected.threadId || !selected.nativeSessionId) return false;
  const [row] = await tx`
    select 1 from allrice_d_entry_task_queue q
    where q.source='delegation'
      and q.thread_id=${selected.threadId}
      and q.native_session_id=${selected.nativeSessionId}
      and q.employee_instance_id=${selected.employeeInstanceId}
      and q.workspace_id=${scope.workspaceId}
      and q.vm_id=${scope.vmId}
      and q.person_id=${scope.personId}
      and q.organization_id=${scope.organizationId}
      and q.input->>'teamReturnToLead' is distinct from 'true'
      and q.input->'delegation'->>'nativeSessionId'=${leadNativeSessionId}
      and ${currentDEntryDelegationEvidence(tx, scope)}
    limit 1`;
  return Boolean(row);
}

export type DEntryDelegationTeamRoot = Omit<
  DEntryDelegationReadRoot,
  'nativeWorkspaceId'
>;

export function dEntryDelegationTeamDigest(
  roots: readonly DEntryDelegationTeamRoot[],
) {
  const addresses = [
    ...new Set(
      roots.map(
        ({ workspaceId, employeeInstanceId, threadId, nativeSessionId }) =>
          JSON.stringify([
            workspaceId,
            employeeInstanceId,
            threadId,
            nativeSessionId,
          ]),
      ),
    ),
  ].sort();
  return createHash('sha256').update(JSON.stringify(addresses)).digest('hex');
}

/** Only the lead's published tasks reach the cursor. The same projection
 * recovers the exact authorized root set at the browser publication edge. */
export async function readDEntryDelegationTeamMembers(
  tx: TransactionSql,
  host: Pick<DEntryAccountHostKey, 'vmId' | 'personId' | 'organizationId'>,
  leadNativeSessionId: string,
  options: {
    targetThreadId?: string | undefined;
    firstTaskId?: string;
    cancellationLoginId?: string | undefined;
    legacyLead?: { workspaceId: string; employeeInstanceId: string };
  } = {},
  check?: () => void,
) {
  const { legacyLead } = options;
  const query = tx<
    (ParticipantRow & {
      id: string;
      state: DEntryTaskQueueState;
      description: string;
      canCancel: boolean;
      origin: DEntryEmployeeOriginRow;
      preProof: boolean;
      legacyGrantEpoch: string | null;
    })[]
  >`select q.id,q.state,
      not (q.input ? 'teamReturnAuthorization') as "preProof",
      case when q.input->'teamReturnAuthorization'->>'kind' is null
        then q.input->'teamReturnAuthorization'->>'grantEpoch' end as "legacyGrantEpoch",
      ${participantColumns(tx)},${participantOrigin(tx)} as origin,
      ${
        options.cancellationLoginId
          ? tx`q.login_session_id=${options.cancellationLoginId}
            and q.state in ('queued','running')
            and exists (
              select 1 from allrice_d_entry_task_queue issuer
              where issuer.id=case
                when pg_input_is_valid(q.input->'delegation'->>'runId','uuid')
                then (q.input->'delegation'->>'runId')::uuid
              end
                and issuer.source='prompt' and issuer.login_session_id=q.login_session_id
                and issuer.person_id=q.person_id and issuer.organization_id=q.organization_id
                and issuer.vm_id=q.vm_id and issuer.native_session_id=${leadNativeSessionId}
                and issuer.employee_instance_id<>q.employee_instance_id
                and issuer.native_message_id is not null
            )`
          : tx`false`
      } as "canCancel",
      left(case when q.input ? 'returnFileProofIds' then ''
        else coalesce(q.input->'request'->'content'->0->>'text','') end,1000) as description
    from allrice_d_entry_task_queue q
    join allrice_d_entry_employee_sessions n on n.thread_id=q.thread_id
      and n.native_session_id=q.native_session_id and n.vm_id=q.vm_id
      and n.employee_instance_id=q.employee_instance_id
      and n.person_id=q.person_id and n.organization_id=q.organization_id and n.workspace_id=q.workspace_id
    ${participantJoins(tx)}
    where q.person_id=${host.personId} and q.organization_id=${host.organizationId} and q.vm_id=${host.vmId}
      and q.source='delegation' and q.input->>'teamReturnToLead' is distinct from 'true'
      and q.input->'delegation'->>'nativeSessionId'=${leadNativeSessionId}
      and ${currentDEntryDelegationEvidence(tx, host)}
      ${
        legacyLead
          ? tx`and (q.input ? 'teamReturnAuthorization' or exists (
              select 1 from allrice_settings plugin
              where plugin.scope_type='user' and plugin.scope_id=${host.personId}
                and plugin.key=${teamTaskPluginSettingKey(host)}
                and plugin.value->>'installed'='true'
                and plugin.value->'grants' @> jsonb_build_array(jsonb_build_object(
                  'workspaceId',${legacyLead.workspaceId}::text,
                  'employeeInstanceId',${legacyLead.employeeInstanceId}::text
                ))
            ))`
          : tx``
      }
      and ${currentParticipant(tx, host)} and coalesce(i.profile->>'name',v.name) is not null
      ${options.targetThreadId ? tx`and q.thread_id=${options.targetThreadId}` : tx``}
      ${
        options.firstTaskId
          ? tx`and q.position<=(select position from allrice_d_entry_task_queue
        where id=${options.firstTaskId} and person_id=${host.personId}
          and organization_id=${host.organizationId} and vm_id=${host.vmId} and source='delegation'
          and input->'delegation'->>'nativeSessionId'=${leadNativeSessionId})`
          : tx``
      }
    order by q.position desc`;
  const tasks: DEntryDelegationTeam['tasks'] = [];
  const legacyEpochs = new Set<string>();
  let hasPreProof = false;
  const pages = options.targetThreadId ? [await query] : query.cursor(64);
  for await (const page of pages) {
    check?.();
    for (const {
      canCancel,
      origin,
      preProof,
      legacyGrantEpoch,
      ...row
    } of page) {
      if (!hasCompatibleDelegationOrigin(origin)) continue;
      hasPreProof ||= preProof;
      if (legacyGrantEpoch) legacyEpochs.add(legacyGrantEpoch);
      tasks.push({
        ...participantView(row),
        description: row.description.slice(0, 1000),
        ...(canCancel && { canCancel: true }),
      });
    }
  }
  return { tasks, legacyEpochs, hasPreProof };
}

/** A task's model Run uses the queue id. Aggregate after the board has applied
 * its participant grants. Auth refresh attempts and never-dispatched calls
 * are outside the token count. The clock starts with the first model attempt. */
async function readDelegationTaskMetrics(
  tx: TransactionSql,
  host: Pick<DEntryAccountHostKey, 'vmId' | 'personId' | 'organizationId'>,
  ids: string[],
) {
  if (!ids.length)
    return new Map<string, { tokenUsage?: number; durationMs?: number }>();
  const rows = await tx<
    { id: string; tokenUsage: number | null; durationMs: number | null }[]
  >`select q.id,
      case when bool_and(jsonb_typeof(a.receipt#>'{usage,totalTokens}')='number' and
            a.receipt#>>'{usage,totalTokens}' is not null)
        then sum(case when jsonb_typeof(a.receipt#>'{usage,totalTokens}')='number'
          then (a.receipt#>>'{usage,totalTokens}')::numeric end)::float8 end as "tokenUsage",
      floor(greatest(0, extract(epoch from (
        case when q.state in ('succeeded','failed','cancelled') then q.updated_at else statement_timestamp() end
        - min(a.intent_at))) * 1000))::float8 as "durationMs"
    from allrice_d_entry_task_queue q
    join allrice_model_gateway_calls c on c.person_id=q.person_id and c.organization_id=q.organization_id
      and c.binding->'execution'->>'runId'=q.id::text
      and c.binding->>'allriceThreadRef'=q.thread_id::text
      and c.binding#>>'{vm,vmId}'=q.vm_id::text
    join allrice_model_gateway_attempts a on a.call_id=c.id and a.person_id=q.person_id
      and a.kind='model' and a.receipt->>'dispatchObserved' is distinct from 'false'
    where q.id=any(${ids}::uuid[]) and q.person_id=${host.personId} and q.organization_id=${host.organizationId}
      and q.vm_id=${host.vmId} and q.native_message_id is not null
    group by q.id`;
  return new Map(
    rows.map(({ id, tokenUsage, durationMs }) => [
      id,
      {
        ...(tokenUsage !== null &&
          Number.isSafeInteger(tokenUsage) &&
          tokenUsage >= 0 && { tokenUsage }),
        ...(durationMs !== null &&
          Number.isSafeInteger(durationMs) &&
          durationMs >= 0 && { durationMs }),
      },
    ]),
  );
}

async function lockAccountHistoryRoots(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  roots: readonly HistoryRoot[],
) {
  const ids = [...new Set(roots.map(({ threadId }) => threadId))];
  const rows = await tx<
    { thread_id: string; native_session_id: string }[]
  >`select n.thread_id,n.native_session_id
    from allrice_d_entry_employee_sessions n
    join allrice_chat_sessions s on s.id=n.thread_id and s.owner_id=n.person_id
      and s.organization_id=n.organization_id and s.workspace_id=n.workspace_id
      and s.employee_instance_id=n.employee_instance_id and s.archived_at is null
      and s.visibility='private' and s.execution_generation='4.0'
    join allrice_employee_instances i on i.id=n.employee_instance_id
      and i.owner_id=n.person_id and i.organization_id=n.organization_id and i.workspace_id=n.workspace_id
      and i.archived_at is null
    join allrice_employee_assignments a on a.id=i.assignment_id
      and a.active and a.user_id=n.person_id
      and a.organization_id=n.organization_id and a.workspace_id=n.workspace_id
    join allrice_employees e on e.id=a.employee_id and e.status='active'
      and e.organization_id=n.organization_id and e.workspace_id=n.workspace_id
    where n.person_id=${host.personId} and n.organization_id=${host.organizationId}
      and n.vm_id=${host.vmId} and n.parent_native_session_id is null
      and n.thread_id=any(${ids}::uuid[])
    order by n.thread_id for share of n,s,i,a,e`;
  const locked = new Map(
    rows.map((row) => [row.thread_id, row.native_session_id]),
  );
  return (root: HistoryRoot) =>
    locked.get(root.threadId) === root.nativeSessionId;
}

async function historyDeliveryCheck(
  tx: TransactionSql,
  context: RequestContext,
  host: DEntryAccountHostKey,
  check: () => void,
) {
  // The login row is held by readContentPrincipal. The monotonic deadline
  // conservatively includes transit from the database and serialization work.
  const checkedAt = performance.now();
  const [login] = await tx<{ remaining: number }[]>`select
    (1000 * extract(epoch from (expires_at - clock_timestamp())))::double precision as remaining
    from allrice_sessions where id=${context.sessionId} and user_id=${host.personId}
      and revoked_at is null`;
  return () => {
    check();
    if (!login || performance.now() - checkedAt >= login.remaining)
      throw new DataAccessError('authorization_denied');
  };
}

export async function publishDEntryAccountHistoryCatalog(
  context: RequestContext,
  host: DEntryAccountHostKey,
  directory: DEntryAccountDirectory['roots'],
  signal: AbortSignal,
  write: (roots: ReadonlySet<string>, assertLive: CheckHistoryDelivery) => void,
  budget?: DEntryAccountReadBudget,
) {
  assertAccountHistoryContext(context, host);
  return withDEntryAccountReadPublication(
    getDatabase(),
    signal,
    async (tx, { check, publish }) => {
      await assertDEntryAccountHostWriter(tx, host, true);
      if (
        !(await readContentPrincipal(context, tx, true))?.writable ||
        !(await readDEntryOrganizationRelease(host, tx, true)).released
      )
        throw new DataAccessError('authorization_denied');
      const inScope = directory.filter(
        (root) => root.workspaceId === context.workspaceId,
      );
      const isLocked = await lockAccountHistoryRoots(tx, host, inScope);
      const assertLive = await historyDeliveryCheck(tx, context, host, check);
      const roots = new Set(
        inScope.filter(isLocked).map(({ threadId }) => threadId),
      );
      publish(() => {
        assertLive();
        write(roots, assertLive);
      });
    },
    { repeatableRead: true, budget },
  );
}

/** Read account delegation roots without opening a native scope. A delivery
 * callback runs synchronously while its source and recipient are still pinned. */
export async function readDEntryDelegationTeam(
  context: RequestContext,
  host: DEntryAccountHostKey,
  threadId: string,
  signal: AbortSignal,
  read?: TeamRead,
) {
  const deny = () => new DEntryDelegationHistoryUnavailable();
  assertAccountHistoryContext(context, host);
  return withDEntryAccountReadPublication(
    getDatabase(),
    signal,
    async (tx, { check, publish }) => {
      await assertDEntryAccountHostWriter(tx, host, true);
      type Root = Omit<DEntryDelegationReadRoot, 'nativeWorkspaceId'>;
      const roots = tx`select n.workspace_id as "workspaceId", n.employee_instance_id as "employeeInstanceId",
      n.thread_id as "threadId", n.native_session_id as "nativeSessionId"
      from allrice_d_entry_employee_sessions n
      join allrice_chat_sessions s on s.id=n.thread_id and s.owner_id=n.person_id
        and s.organization_id=n.organization_id and s.workspace_id=n.workspace_id
        and s.employee_instance_id=n.employee_instance_id and s.archived_at is null
        and s.visibility='private' and s.execution_generation='4.0'
      where n.person_id=${host.personId} and n.organization_id=${host.organizationId}
        and n.vm_id=${host.vmId} and n.parent_native_session_id is null`;
      const [selected] = await tx<Root[]>`${roots}
      and n.thread_id=${threadId} and n.workspace_id=${context.workspaceId}`;
      if (
        !selected ||
        (read?.source &&
          (selected.workspaceId !== read.source.workspaceId ||
            selected.employeeInstanceId !== read.source.employeeInstanceId ||
            selected.nativeSessionId !== read.source.nativeSessionId))
      )
        throw deny();
      const principal = await readContentPrincipal(
        context,
        tx,
        Boolean(read?.write),
      );
      if (!principal?.writable) throw deny();
      const [delegated] = await tx<{ issuer: unknown }[]>`
      select input->'delegation' as issuer from allrice_d_entry_task_queue q
      where source='delegation' and thread_id=${selected.threadId}
        and native_session_id=${selected.nativeSessionId}
        and vm_id=${host.vmId} and person_id=${host.personId} and organization_id=${host.organizationId}
        and input->>'teamReturnToLead' is distinct from 'true'
        and ${currentDEntryDelegationEvidence(tx, host)}
      order by position limit 1`;
      // A receiving root retains its original link. A lead without a
      // legacy grant can only present members admitted by the built-in path.
      const access = delegated
        ? undefined
        : await readDEntryTeamAccess(
            tx,
            { ...host, ...selected },
            Boolean(read?.write),
          );
      if (access && !access.available && !access.history) throw deny();
      const [upstream] = delegated
        ? await tx<
            Root[]
          >`${roots} and n.native_session_id=${DEntryDelegationOriginSchema.parse(delegated.issuer).nativeSessionId}`
        : [];
      const leadRoot = delegated ? upstream : selected;
      if (!leadRoot) throw deny();
      const [activity] = read?.targetThreadId
        ? []
        : await tx<{ id: string; running: boolean }[]>`
        select id, (state in ('dispatching','running','recovering')) as running
        from allrice_d_entry_task_queue
        where person_id=${host.personId} and organization_id=${host.organizationId}
          and vm_id=${host.vmId} and native_session_id=${leadRoot.nativeSessionId}
          and thread_id=${leadRoot.threadId}
        order by running desc, position desc limit 1`;
      const participants = await readDEntryDelegationRoots(
        tx,
        host,
        [...new Set([selected.nativeSessionId, leadRoot.nativeSessionId])],
        'team',
      );
      const leadRootView = participants.get(leadRoot.nativeSessionId);
      if (
        !participants.get(selected.nativeSessionId)?.employeeName ||
        !leadRootView?.employeeName
      )
        throw deny();
      const lead = DEntryDelegationTeamSchema.shape.lead
        .strip()
        .parse(leadRootView);
      const { tasks } = await readDEntryDelegationTeamMembers(
        tx,
        host,
        lead.nativeSessionId,
        {
          targetThreadId: read?.targetThreadId,
          cancellationLoginId: delegated ? undefined : context.sessionId,
          ...(!delegated && { legacyLead: selected }),
        },
        check,
      );
      const metrics = await readDelegationTaskMetrics(tx, host, [
        ...tasks.map(({ id }) => id),
        ...(activity ? [activity.id] : []),
      ]);
      check();
      const board = DEntryDelegationTeamSchema.parse({
        lead: activity ? { ...lead, ...metrics.get(activity.id) } : lead,
        leadRunning: activity?.running === true,
        tasks: tasks.map((task) => ({ ...task, ...metrics.get(task.id) })),
      });
      const write = read?.write;
      if (write) {
        if (!(await readDEntryOrganizationRelease(host, tx, true)).released)
          throw new DataAccessError('authorization_denied');

        // Both team roots and ordinary roots must still exist at write time.
        const required = [selected, lead, ...tasks];
        const foreign = [
          ...new Set(required.map((root) => root.workspaceId)),
        ].filter((id) => id !== context.workspaceId);
        if (foreign.length) {
          const memberships = await tx<{ id: string }[]>`
            select w.id from allrice_workspaces w
            join lateral (
              select m.id from allrice_memberships m
              where m.organization_id=w.organization_id and m.user_id=${host.personId}
                and m.active and m.role in ('admin','member') and (m.workspace_id is null or m.workspace_id=w.id)
              order by m.id limit 1 for share of m
            ) member on true
            where w.id=any(${foreign}::uuid[]) and w.organization_id=${host.organizationId} and w.archived_at is null
            order by w.id for share of w`;
          if (memberships.length !== foreign.length) throw deny();
        }
        const ordinary = (read.directoryRoots ?? []).filter(
          (root) => root.workspaceId === context.workspaceId,
        );
        const isLocked = await lockAccountHistoryRoots(tx, host, [
          ...required,
          ...ordinary,
        ]);
        if (!required.every(isLocked)) throw deny();
        const assertLive = await historyDeliveryCheck(tx, context, host, check);
        const roots = new Set(
          ordinary.filter(isLocked).map(({ threadId }) => threadId),
        );
        publish(() => {
          assertLive();
          write(board, roots, assertLive);
        });
      } else (await historyDeliveryCheck(tx, context, host, check))();
      return board;
    },
    { repeatableRead: true, budget: read?.budget },
  );
}
