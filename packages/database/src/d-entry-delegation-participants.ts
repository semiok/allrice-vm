import {
  selectDEntryGeneration,
  type DEntryAccountHostKey,
} from '@allrice/contracts';
import type { Sql, TransactionSql } from 'postgres';
import { ZodError } from 'zod';
import { activeDEntryA2Write } from './d-entry-a2-write-revocation.ts';
import {
  assertDEntryNativeDistribution,
  projectDEntryEmployeeOrigin,
  type DEntryEmployeeOriginRow,
} from './d-entry-native-birth.ts';
import {
  readDEntryOrganizationRelease,
  readDEntryReleasePolicy,
} from './d-entry-release-reads.ts';
import {
  readDEntryTeamEpochs,
  teamTaskPluginSettingKey,
} from './team-task-plugin.ts';

/** Uses the instance (i) and assignment (a) in the caller's authorized projection. */
export function delegationA2Open(tx: Sql | TransactionSql) {
  return tx`not exists (
    select from allrice_d_entry_a2_revocation_freezes f
    where f.organization_id=i.organization_id and (
      (f.scope_kind='instance' and f.workspace_id=i.workspace_id and f.subject_id=i.id)
      or (f.scope_kind='assignment' and f.workspace_id=i.workspace_id and f.subject_id=a.employee_id)
      or (f.scope_kind='member' and f.subject_id=i.owner_id
        and (f.workspace_id is null or f.workspace_id=i.workspace_id))
    ) and (f.retry_until>clock_timestamp() or exists (
      select from allrice_d_entry_a2_write_operations w
      where w.organization_id=f.organization_id and ${activeDEntryA2Write(tx, 'w')}
        and w.registration_seq<=f.cutoff and (
          (f.scope_kind='instance' and w.workspace_id=f.workspace_id and w.employee_instance_id=f.subject_id)
          or (f.scope_kind='assignment' and w.workspace_id=f.workspace_id and w.employee_id=f.subject_id)
          or (f.scope_kind='member' and w.person_id=f.subject_id
            and (f.workspace_id is null or w.workspace_id=f.workspace_id))
        )
    ))
  )`;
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
    true,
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

export function currentParticipant(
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

export function participantOrigin(tx: TransactionSql) {
  return tx`to_jsonb(n) || jsonb_build_object(
    'employee_revision',p.employee_revision,'employee_version_id',p.employee_version_id)`;
}

export function hasCompatibleDelegationOrigin(row: DEntryEmployeeOriginRow) {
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
