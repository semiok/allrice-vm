import { isDeepStrictEqual } from 'node:util';
import { accountBrandMediaRoot } from '../brand-media/account-root.ts';
import { accountDelegationPublished } from '../d-entry-delegation.ts';
import { assertDEntryCutoverAdmission } from '../d-entry-account-cutover.ts';
import { createHash, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import {
  DefaultPartnerProfile,
  EmployeeInstanceProfileSchema,
  EmployeeManifestSchema,
  selectDEntryGeneration,
} from '@allrice/contracts';
import {
  PersonVmError,
  PERSON_VM_WAKE_RESUME_AUDIT,
  type PersonVmBinding,
  type PersonVmWakeStartup,
  type PersonVmWebRoster,
} from '@allrice/person-vm';
import type { ISql, Sql, TransactionSql } from 'postgres';
import { joinCallerSave } from '../business-runtime/caller-transaction.ts';
import { createDedicatedDatabase, getDatabase } from '../core/client.ts';
import { readDEntryOrganizationRelease } from '../d-entry-release-policy.ts';
import { readNativeWebEmployeeIds } from '../employees/native-web-roster.ts';
import {
  readNativeScheduleSnapshotReceipts,
  type NativeScheduleLedgerOrigin,
} from './native-schedule-observation-ledger.ts';

type WakeLane = 'account' | 'legacy';
type LeaseTransaction = <T>(
  work: (tx: TransactionSql) => Promise<T>,
) => Promise<T>;

/** Receipt provenance comes solely from the owning Worker. */
export const accountScheduleWakeRef = 'account-schedule:';

type Identity = PersonVmBinding & { planId: string };
type WakePlan = Identity & {
  receiptIds: readonly string[];
  targetAt: Date | null;
  wakeAt: Date | null;
};
type WakeState =
  'empty' | 'waiting' | 'claimed' | 'ready' | 'blocked' | 'unknown';
type PlanRow = {
  person_id: string;
  organization_id: string;
  vm_id: string;
  instance_id: string;
  lease_epoch: string;
  plan_id: string;
  receipt_ids: string[];
  target_at: Date | null;
  wake_at: Date | null;
  state: WakeState;
  attempts: number;
  reason: string | null;
  revoked_at: Date | null;
};
export type ScheduledWakeClaim = Identity & {
  claimId: string;
  receiptIds: readonly string[];
  targetAt: Date;
  attempts: number;
  retryAtBeforeClaim?: Date | null;
};
export type ScheduledWakeOutcome =
  | { state: 'ready' }
  | { state: 'waiting'; reason: 'START_UNAVAILABLE'; retryDelayMs: number }
  | {
      state: 'blocked';
      reason: 'CURRENT_AUTHORITY_DENIED' | 'STALE_PLAN' | 'RETRY_LIMIT';
    }
  | { state: 'unknown'; reason: 'START_UNCONFIRMED' };
export const PERSON_VM_WAKE_CLAIM_MS = 5 * 60_000;
export const PERSON_VM_RELEASE_WAKE_RESERVE_MS = 2 * 60_000;

function planBinding(plan: PlanRow): PersonVmBinding {
  return {
    personId: plan.person_id,
    organizationId: plan.organization_id,
    vmId: plan.vm_id,
    instanceId: plan.instance_id,
    leaseEpoch: Number(plan.lease_epoch),
  };
}

function claimForBinding(
  plan: PlanRow,
  binding: PersonVmBinding,
  claimId: string,
): ScheduledWakeClaim {
  return {
    ...binding,
    planId: plan.plan_id,
    receiptIds: plan.receipt_ids,
    targetAt: plan.target_at!,
    attempts: plan.attempts,
    claimId,
  };
}

function equalPlan(row: PlanRow, plan: WakePlan) {
  const receipts = plan.receiptIds.map((id) => id.toLowerCase()).sort();
  return (
    row.plan_id === plan.planId.toLowerCase() &&
    row.organization_id === plan.organizationId.toLowerCase() &&
    row.vm_id === plan.vmId.toLowerCase() &&
    row.instance_id === plan.instanceId.toLowerCase() &&
    Number(row.lease_epoch) === plan.leaseEpoch &&
    row.receipt_ids.length === receipts.length &&
    [...row.receipt_ids].sort().every((id, index) => id === receipts[index]) &&
    row.target_at?.getTime() === plan.targetAt?.getTime() &&
    row.wake_at?.getTime() === plan.wakeAt?.getTime()
  );
}

function matchesWakeLane(sql: ISql, lane: WakeLane | undefined) {
  return lane
    ? sql`exists (
    select 1 from allrice_native_schedule_observation_receipts r
    where r.receipt_id=any(p.receipt_ids)
    having count(*)=cardinality(p.receipt_ids)
      and bool_and((left(r.input_payload #>> '{origin,bindingRef}',${accountScheduleWakeRef.length})
        =${accountScheduleWakeRef})=(${lane === 'account'}::boolean))
  )`
    : sql`true`;
}

function hasInvalidation(sql: ISql, receiptIds: readonly string[]) {
  return sql`exists (
    select 1 from allrice_native_schedule_observation_receipts original
    join allrice_native_schedule_observation_receipts revision
      using (organization_id,workspace_id,person_id,vm_id,employee_instance_id)
    where original.receipt_id=any(${[...receiptIds]}::uuid[])
      and exists (
        select 1
        from jsonb_array_elements_text(revision.input_payload->'invalidateReceiptIds') invalidated(id)
        where lower(invalidated.id)=original.receipt_id::text))`;
}

async function readWakeRosterEntries(
  tx: TransactionSql,
  binding: Pick<PersonVmBinding, 'organizationId' | 'personId'>,
  ids: readonly string[],
  lock: boolean | 'dispatch' | 'publication',
  allowEmpty = false,
  signal?: AbortSignal,
  allowPartial = false,
  proofs?: Map<string, string>,
): Promise<PersonVmWebRoster | null> {
  signal?.throwIfAborted();
  const { personId, organizationId } = binding;
  if (!ids.length && !allowEmpty) return null;
  const shareEmployee = lock === 'dispatch' || lock === 'publication';
  const lockWait = lock === 'publication' ? tx`` : tx`nowait`;
  const rows = await tx<
    {
      workspace_id: string;
      instance_id: string;
      revision: number;
      version_id: string;
      authorization?: unknown;
    }[]
  >`select i.workspace_id,i.id as instance_id,i.revision,a.employee_version_id as version_id
  ${
    proofs
      ? tx`, jsonb_build_array(
    extract(epoch from i.updated_at)::text,a.id,extract(epoch from a.updated_at)::text,e.id,extract(epoch from e.updated_at)::text,
    extract(epoch from u.updated_at)::text,membership.id,extract(epoch from membership.updated_at)::text,
    (select jsonb_agg(jsonb_build_array(d.id,d.revision_id,extract(epoch from d.updated_at)::text) order by d.id)
       from allrice_platform_employee_tenant_assignments d where d.organization_id=o.id
         and d.workspace_id=ws.id and d.tenant_employee_id=e.id and d.active)
  ) as authorization`
      : tx``
  }
  from allrice_employee_instances i
  join allrice_employee_assignments a on a.id=i.assignment_id
    and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
    and a.user_id=i.owner_id and a.active
  join allrice_employees e on e.id=a.employee_id
    and e.organization_id=i.organization_id and e.workspace_id=i.workspace_id and e.status='active'
  join allrice_users u on u.id=i.owner_id and u.status='active'
  join allrice_organizations o on o.id=i.organization_id and o.archived_at is null
  join allrice_workspaces ws on ws.id=i.workspace_id and ws.organization_id=o.id and ws.archived_at is null
  join lateral (
    select m.id,m.updated_at from allrice_memberships m where m.organization_id=o.id and m.user_id=u.id
      and m.active and m.role in ('admin','member')
      and (m.workspace_id is null or m.workspace_id=ws.id)
    order by m.id limit 1 ${lock ? tx`for share of m ${lockWait}` : tx``}
  ) membership on true
  where i.id=any(${ids}::uuid[])
    and i.organization_id=${organizationId} and i.owner_id=${personId} and i.archived_at is null
    and o.slug<>'allrice-platform'
    and not exists(select 1 from allrice_platform_employee_tenant_assignments d
      where d.organization_id=o.id and d.workspace_id=ws.id and d.tenant_employee_id=e.id and not d.active)
  ${
    shareEmployee
      ? tx`for share of i,a,u,o,ws,e ${lockWait}`
      : lock
        ? tx`for share of i,a,u,o,ws nowait for update of e nowait`
        : tx``
  }`;
  signal?.throwIfAborted();
  if (!allowPartial && rows.length !== ids.length) return null;
  const withdrawn = new Set<string>();
  if (lock) {
    // The dispatch share lock allows other current deliveries. The production
    // deployment writer upserts the same employee before inserting a deployment.
    // Wake/stop also fence new rows through the foreign key with FOR UPDATE.
    // Withdrawal locks existing deployments first. Publication already
    // bounds lock waits and can restart its read-only transaction.
    const deployments = await tx<{ active: boolean; employee: string }[]>`
      select d.active, i.id as employee from allrice_platform_employee_tenant_assignments d
      join allrice_employee_assignments a on a.employee_id=d.tenant_employee_id
        and a.organization_id=d.organization_id and a.workspace_id=d.workspace_id
      join allrice_employee_instances i on i.assignment_id=a.id
      where i.id=any(${allowPartial ? rows.map(({ instance_id }) => instance_id) : ids}::uuid[])
      order by d.id for share of d ${lockWait}`;
    signal?.throwIfAborted();
    for (const { active, employee } of deployments)
      if (!active) withdrawn.add(employee);
    if (!allowPartial && withdrawn.size) return null;
  }
  const { policy, released } = await readDEntryOrganizationRelease(
    binding,
    tx,
    Boolean(lock),
    signal,
    Boolean(lock) && lock !== 'publication',
  );
  signal?.throwIfAborted();
  if (!ids.length && !released) return null;
  const entries = rows
    .filter(({ instance_id }) => !withdrawn.has(instance_id))
    .map((row) => ({
      workspaceId: row.workspace_id,
      employeeInstanceId: row.instance_id,
      employeeRevision: row.revision,
      employeeVersionId: row.version_id,
    }))
    .sort((a, b) => a.employeeInstanceId.localeCompare(b.employeeInstanceId));
  const eligible = entries.filter(
    (entry) =>
      selectDEntryGeneration(policy, {
        ...entry,
        personId,
        organizationId,
        threadId: null,
      }) === '4.0',
  );
  if (
    !eligible.length ||
    (!allowPartial && eligible.length !== entries.length)
  ) {
    if (!(allowEmpty && !entries.length && released)) return null;
  }
  const facts = { personId, organizationId, entries: eligible };
  if (proofs)
    for (const row of rows) {
      if (row.authorization && !withdrawn.has(row.instance_id))
        proofs.set(
          row.instance_id,
          createHash('sha256')
            .update(JSON.stringify([row.authorization, policy.revision]))
            .digest('hex'),
        );
    }
  return {
    ...facts,
    digest: `sha256:${createHash('sha256').update(JSON.stringify(facts)).digest('hex')}`,
  };
}

/** Read the current authority for every employee covered by the observations. */
export async function readPersonVmWakeRoster(
  tx: TransactionSql,
  binding: Pick<PersonVmBinding, 'organizationId' | 'personId'>,
  expected: readonly Pick<
    NativeScheduleLedgerOrigin,
    | 'workspaceId'
    | 'employeeInstanceId'
    | 'employeeVersionId'
    | 'employeeRevision'
  >[],
  lock: boolean | 'dispatch' = false,
): Promise<PersonVmWebRoster | null> {
  const wanted = new Map(
    expected.map((entry) => [entry.employeeInstanceId, entry]),
  );
  if (wanted.size !== expected.length) return null;
  const roster = await readWakeRosterEntries(
    tx,
    binding,
    [...wanted.keys()],
    lock,
  );
  return roster?.entries.every((entry) => {
    const prior = wanted.get(entry.employeeInstanceId);
    return (
      prior?.workspaceId === entry.workspaceId &&
      prior.employeeRevision === entry.employeeRevision &&
      prior.employeeVersionId === entry.employeeVersionId
    );
  })
    ? roster
    : null;
}

/** Resolve the account-wide native catalog against current published root
 * sessions in one scoped query. Child, archived and provisional roots cannot
 * authorize a host-only wake. */
export async function readAccountScheduleWakeRoster(
  tx: TransactionSql,
  binding: PersonVmBinding,
  sessionIds: readonly string[],
  lock = false,
  allowPartial = false,
) {
  const ids = [...new Set(sessionIds)];
  const rows = await tx<
    {
      sessionId: string;
      workspaceId: string;
      employeeInstanceId: string;
    }[]
  >`
    select n.native_session_id "sessionId", n.workspace_id "workspaceId",
      n.employee_instance_id "employeeInstanceId"
    from allrice_d_entry_employee_sessions n
    join allrice_chat_sessions s on s.id=n.thread_id and s.owner_id=n.person_id
      and s.organization_id=n.organization_id and s.workspace_id=n.workspace_id
      and s.employee_instance_id=n.employee_instance_id
    where n.vm_id=${binding.vmId} and n.person_id=${binding.personId}
      and n.organization_id=${binding.organizationId} and n.native_session_id=any(${ids}::text[])
      and n.parent_native_session_id is null and s.archived_at is null
      and s.visibility='private' and s.execution_generation='4.0'
      and not ${accountBrandMediaRoot(tx)} and ${accountDelegationPublished(tx)}
    order by n.native_session_id ${lock ? tx`for share of n,s nowait` : tx``}`;
  if (!allowPartial && rows.length !== ids.length) return null;
  const proofs = new Map<string, string>();
  const roster = await readWakeRosterEntries(
    tx,
    binding,
    [...new Set(rows.map(({ employeeInstanceId }) => employeeInstanceId))],
    lock,
    false,
    undefined,
    allowPartial,
    proofs,
  );
  if (!roster) return null;
  const byEmployee = new Map(
    roster.entries.map((employee) => [employee.employeeInstanceId, employee]),
  );
  const roots = new Map(
    rows.map(({ sessionId, workspaceId, employeeInstanceId }) => [
      sessionId,
      byEmployee.get(employeeInstanceId)?.workspaceId === workspaceId
        ? byEmployee.get(employeeInstanceId)!
        : null,
    ]),
  );
  return allowPartial ||
    (roots.size === ids.length && [...roots.values()].every(Boolean))
    ? { roster, roots, proofs }
    : null;
}

/** Read the complete roster for an exact running VM without creating employees.
 * Any expected assignment that has yet to materialize makes the read unknown. */
export async function readCurrentPersonVmWakeRoster(
  tx: TransactionSql,
  binding: PersonVmBinding,
  signal?: AbortSignal,
  options?: { allowEmpty: true },
) {
  const census = await readNativeWebEmployeeIds(tx, binding, false, signal);
  signal?.throwIfAborted();
  return readWakeRosterEntries(
    tx,
    binding,
    [...census.keys()],
    false,
    options?.allowEmpty,
  );
}

/** Existing employees retain their own current authority while another
 * assignment is still being materialized for this running account. */
export async function readCurrentPersonVmWakeEmployee(
  tx: TransactionSql,
  binding: Pick<PersonVmBinding, 'organizationId' | 'personId'>,
  employeeInstanceId: string,
  lock: false | 'dispatch' | 'publication' = false,
  signal?: AbortSignal,
) {
  const roster = await readWakeRosterEntries(
    tx,
    binding,
    [employeeInstanceId],
    lock,
    false,
    signal,
  );
  return roster?.entries[0] ?? null;
}

/** Stop needs a current census, including employees with no local owner. */
export async function readCompletePersonVmWakeRoster(
  tx: TransactionSql,
  binding: PersonVmBinding,
  expected: PersonVmWebRoster['entries'],
  lock = false,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const roster = await readPersonVmWakeRoster(tx, binding, expected, lock);
  if (!roster) return null;
  const census = await readNativeWebEmployeeIds(tx, binding, false, signal);
  return census.size === roster.entries.length &&
    roster.entries.every(({ employeeInstanceId }) =>
      census.has(employeeInstanceId),
    )
    ? roster
    : null;
}

/** Host launch material for one exact roster entry, including sessionless
 * retained wake. Keep personal fields out of the public endpoint receipt. */
export async function readPersonVmEmployeeInstructions(
  binding: PersonVmBinding,
  employee: PersonVmWebRoster['entries'][number],
  sql = getDatabase(),
) {
  return sql.begin('isolation level repeatable read read only', async (tx) => {
    // Like the wake scan, keep a blocked read from holding the Worker drain.
    await tx`set local statement_timeout = '2s'`;
    if (!(await readPersonVmWakeRoster(tx, binding, [employee])))
      throw new PersonVmError('AUTHORIZATION_DENIED');
    return readLockedPersonVmEmployeeInstructions(tx, employee);
  });
}

/** Read persona material for the same employee revision already fenced by
 * the caller. Keep the current-authority checks at the owning transaction. */
export async function readLockedPersonVmEmployeeInstructions(
  tx: TransactionSql,
  employee: Pick<
    PersonVmWebRoster['entries'][number],
    'employeeInstanceId' | 'employeeVersionId'
  >,
) {
  const [row] = await tx<
    {
      profile: unknown;
      name: string;
      description: string;
      manifest: unknown;
    }[]
  >`select i.profile,v.name,v.description,v.manifest
    from allrice_employee_instances i
    join allrice_employee_versions v on v.id=${employee.employeeVersionId}
      and v.organization_id=i.organization_id and v.workspace_id=i.workspace_id
    where i.id=${employee.employeeInstanceId}`;
  if (!row) throw new PersonVmError('AUTHORIZATION_DENIED');
  const { name, description, role, mission, workStyle, expressionStyle } =
    EmployeeInstanceProfileSchema.parse(row.profile);
  const version = EmployeeManifestSchema.safeParse(row.manifest).data;
  const identity = version?.schemaVersion === 2 ? version.identity : undefined;
  const partner = version?.partnerProfile ?? DefaultPartnerProfile;
  return {
    name: name ?? row.name,
    description: description ?? row.description,
    role: role ?? identity?.role ?? partner.role,
    mission: mission ?? identity?.mission ?? partner.mission,
    workStyle: workStyle ?? identity?.workStyle,
    expressionStyle: expressionStyle ?? partner.communicationStyle,
  };
}

async function readWakeStartup(
  tx: TransactionSql,
  binding: PersonVmBinding,
  planId: string,
  receiptIds: readonly string[],
  targetAt: Date,
  lane?: WakeLane,
  lock = false,
): Promise<PersonVmWakeStartup | null> {
  const [stop] = await tx`
    select a.request_id from person_vm_audit a
    where a.person_id=${binding.personId} and a.organization_id=${binding.organizationId}
      and a.vm_id=${binding.vmId} and a.lease_epoch=${binding.leaseEpoch}
      and a.action='stop' and a.result='succeeded'
    order by a.id desc limit 1`;
  if (stop?.request_id !== planId) return null;
  const [row] = await tx<{ invalidated: boolean }[]>`
    select ${hasInvalidation(tx, receiptIds)} as invalidated`;
  if (row?.invalidated !== false) return null;
  const snapshots = await readNativeScheduleSnapshotReceipts(
    tx,
    binding,
    receiptIds,
  );
  if (!snapshots) return null;
  const account = snapshots.every(({ origin }) =>
    origin.bindingRef.startsWith(accountScheduleWakeRef),
  );
  if (
    (lane && account !== (lane === 'account')) ||
    (!account &&
      snapshots.some(({ origin }) =>
        origin.bindingRef.startsWith(accountScheduleWakeRef),
      ))
  )
    return null;
  const roster = await readPersonVmWakeRoster(
    tx,
    binding,
    snapshots.map(({ origin }) => origin),
  );
  if (!roster) return null;
  // The original plan is claimed once at its earliest occurrence. Keep the
  // other active schedulers alive for later occurrences after that claim settles.
  const employeeInstanceIds: string[] = [];
  let earliest = Infinity;
  for (const { origin, batch } of snapshots) {
    const active = batch.items.filter((item) => item.status === 'active');
    if (!active.length) continue;
    employeeInstanceIds.push(origin.employeeInstanceId);
    for (const item of active)
      earliest = Math.min(earliest, Date.parse(item.scheduledAt));
  }
  if (earliest !== targetAt.getTime()) return null;
  employeeInstanceIds.sort();
  const items = snapshots.flatMap(({ origin, batch }) =>
    batch.items
      .filter(({ status }) => status === 'active')
      .map((item) => ({ origin, item })),
  );
  if (account) {
    const current = await readAccountScheduleWakeRoster(
      tx,
      binding,
      items.map(({ item }) => item.sessionId),
      lock,
    );
    if (
      current?.roster.digest !== roster.digest ||
      items.some(
        ({ origin, item }) =>
          current.roots.get(item.sessionId)?.employeeInstanceId !==
          origin.employeeInstanceId,
      )
    )
      return null;
  }
  const digest = createHash('sha256')
    .update(
      JSON.stringify([planId, receiptIds, roster.digest, employeeInstanceIds]),
    )
    .digest('hex');
  return {
    planId,
    roster,
    employeeInstanceIds,
    digest,
    ...(account && { accountSchedules: items.map(({ item }) => item) }),
  };
}

/** An explicit resume intent is written with the new instance. It supersedes
 * absence of an ordinary stop; only a joined no-dispatch receipt can carry
 * the original immutable plan across that instance. */
function wakeReceipt(sql: ISql, pendingIdleStop = false) {
  return sql`select a.request_id,a.action,a.result from person_vm_audit a
    where a.person_id=vm.person_id and a.organization_id=vm.organization_id
      and a.vm_id=vm.vm_id and a.lease_epoch=vm.lease_epoch
      and ((a.action='stop' and a.result='succeeded')
        or (a.action=${PERSON_VM_WAKE_RESUME_AUDIT} and a.error_code=vm.instance_id::text)
        ${pendingIdleStop ? sql`or (vm.phase in ('running','failed') and a.action='stop.idle-dispatch')` : sql``})
    order by a.id desc limit 1`;
}

function wakePlanMatchesReceipt(sql: ISql) {
  return sql`p.plan_id=receipt.request_id
    and p.person_id=vm.person_id and p.organization_id=vm.organization_id and p.vm_id=vm.vm_id
    and (receipt.action=${PERSON_VM_WAKE_RESUME_AUDIT} or
      (p.instance_id=vm.instance_id and p.lease_epoch=vm.lease_epoch))`;
}

function stoppedWakeCanTransfer(sql: ISql) {
  return sql`coalesce(vm.phase in ('stopped','cold') and vm.disk_retained
    and vm.egress_receipt is null and vm.lease_owner is null
    and receipt.result='succeeded',false)`;
}

function expiredFrozenWakeCanReturnToWaiting(sql: ISql) {
  return sql`coalesce(p.state='claimed' and p.claim_until<=clock_timestamp()
    and p.revoked_at is null
    and (p.reason='ACCOUNT_DISABLED' or u.status='disabled')
    and ${stoppedWakeCanTransfer(sql)} and ${wakePlanMatchesReceipt(sql)},false)`;
}

function wakeBinding(sql: ISql, binding: PersonVmBinding) {
  return sql`(select ${binding.personId}::uuid as person_id,
    ${binding.organizationId}::uuid as organization_id, ${binding.vmId}::uuid as vm_id,
    ${binding.instanceId}::uuid as instance_id, ${binding.leaseEpoch}::bigint as lease_epoch)`;
}

async function readClaimStartup(
  tx: TransactionSql,
  claim: ScheduledWakeClaim,
  lock = false,
  lane?: WakeLane,
): Promise<PersonVmWakeStartup | null> {
  // The physical owner can already have advanced the current epoch.
  // Recheck the immutable stopped source and its original receipt here.
  const [plan] = await tx<PlanRow[]>`
  select p.* from ${wakeBinding(tx, claim)} vm
  join allrice_users u on u.id=vm.person_id and u.status='active'
  cross join lateral (${wakeReceipt(tx)}) receipt
  join person_vm_scheduled_wakes p on ${wakePlanMatchesReceipt(tx)}
  where p.plan_id=${claim.planId} and p.claim_id=${claim.claimId}
    and receipt.result='succeeded' and p.state='claimed'
    and p.claim_until>clock_timestamp() and p.revoked_at is null
    and p.reason is distinct from 'ACCOUNT_DISABLED'
    and p.target_at=${claim.targetAt}
    ${lock ? tx`for share of p` : tx``}`;
  if (
    !plan ||
    plan.receipt_ids.length !== claim.receiptIds.length ||
    plan.receipt_ids.some((id, index) => id !== claim.receiptIds[index])
  )
    return null;
  return readWakeStartup(
    tx,
    planBinding(plan),
    claim.planId,
    plan.receipt_ids,
    claim.targetAt,
    lane,
    lock,
  );
}

async function readRetainedWake(
  tx: TransactionSql,
  binding: PersonVmBinding,
  lock = false,
  lane?: WakeLane,
): Promise<PersonVmWakeStartup | null> {
  // The caller owns the physical lease and pins the predecessor before it
  // changes epoch. A confirmed withdrawal cannot authorize an old launch.
  const [plan] = await tx<(PlanRow & { resume_result: string })[]>`
    select p.*,receipt.result as resume_result from ${wakeBinding(tx, binding)} vm
    cross join lateral (${wakeReceipt(tx)}) receipt
    join person_vm_scheduled_wakes p on ${wakePlanMatchesReceipt(tx)}
    ${lock ? tx`for share of p` : tx``}`;
  if (!plan?.target_at) return null;
  if (plan.resume_result !== 'succeeded' || plan.state === 'unknown')
    throw new PersonVmError('RUNTIME_NOT_READY');
  if (plan.revoked_at) {
    if (lane === 'account' && plan.reason === 'STALE_PLAN')
      throw new PersonVmError('RUNTIME_NOT_READY');
    return null;
  }
  // A claim issued before the physical lease still owns the scheduler's
  // attempt. Let it settle or expire without racing the foreground resume.
  if (plan.state === 'claimed') throw new PersonVmError('LEASE_CONFLICT');
  if (
    plan.state === 'blocked' &&
    ['CURRENT_AUTHORITY_DENIED', 'STALE_PLAN', 'RETRY_LIMIT'].includes(
      plan.reason ?? '',
    )
  )
    return null;
  if (plan.state !== 'waiting') throw new PersonVmError('RUNTIME_NOT_READY');
  const startup = await readWakeStartup(
    tx,
    planBinding(plan),
    plan.plan_id,
    plan.receipt_ids,
    plan.target_at,
    lane,
    lock,
  );
  if (!startup) throw new PersonVmError('AUTHORIZATION_DENIED');
  return startup;
}

function stoppedWakeSource(sql: ISql, claim: ScheduledWakeClaim) {
  return sql`from person_virtual_machines vm
    cross join lateral (${wakeReceipt(sql)}) receipt
    join person_vm_scheduled_wakes p on ${wakePlanMatchesReceipt(sql)}
    where p.plan_id=${claim.planId}
      and vm.person_id=${claim.personId} and vm.organization_id=${claim.organizationId}
      and vm.vm_id=${claim.vmId} and vm.phase in ('stopped','cold')
      and vm.disk_retained and vm.egress_receipt is null and receipt.result='succeeded'`;
}

async function audit(
  tx: TransactionSql,
  row: PlanRow,
  request: string,
  action: 'prepare' | 'claim' | 'settle' | 'rescope',
  result: 'started' | 'succeeded' | 'failed' | 'denied',
  reason: string | null = null,
) {
  await tx`insert into person_vm_audit
    (person_id,organization_id,vm_id,request_id,action,result,error_code,lease_epoch)
    values (${row.person_id},${row.organization_id},${row.vm_id},${request},
      ${'scheduled-wake.' + action},${result},${reason},${row.lease_epoch})`;
}

/** Revocation invalidates the old plan as a unit. On the account lane only,
 * project a fresh authorization for still-current roots on the exact stopped
 * disk. Keep the original snapshots and invalidate audit as historical proof. */
async function rescopeRevokedAccountWake(
  tx: TransactionSql,
  owner?: { binding: PersonVmBinding; token: string },
) {
  const scope = owner
    ? tx`vm.person_id=${owner.binding.personId} and vm.organization_id=${owner.binding.organizationId}
      and vm.vm_id=${owner.binding.vmId} and vm.instance_id=${owner.binding.instanceId}
      and vm.lease_epoch=${owner.binding.leaseEpoch}
      and vm.lease_owner=${owner.token} and vm.lease_expires_at>clock_timestamp()`
    : tx`vm.lease_owner is null and p.wake_at<=clock_timestamp()`;
  const [prior] = await tx<(PlanRow & { revoked_at: Date })[]>`
    select p.* from person_virtual_machines vm
    join allrice_users u on u.id=vm.person_id and u.status='active'
    cross join lateral (${wakeReceipt(tx)}) receipt
    join person_vm_scheduled_wakes p on ${wakePlanMatchesReceipt(tx)}
    where vm.phase in ('stopped','cold') and vm.disk_retained and vm.native_created
      and vm.egress_receipt is null and jsonb_array_length(vm.holds)=0
      and receipt.result='succeeded'
      and p.state='blocked' and p.reason='STALE_PLAN' and p.revoked_at is not null
      and ${scope} and ${matchesWakeLane(tx, 'account')}
    order by p.wake_at,p.person_id limit 1 for update of p skip locked for share of vm skip locked`;
  if (!prior?.target_at || !prior.wake_at) return;
  const binding = planBinding(prior);
  const snapshots = await readNativeScheduleSnapshotReceipts(
    tx,
    binding,
    prior.receipt_ids,
  );
  if (!snapshots) throw new PersonVmError('ACTIVITY_UNKNOWN');
  const active = (snapshot: (typeof snapshots)[number]) =>
    snapshot.batch.items.filter(({ status }) => status === 'active');
  const current = await readAccountScheduleWakeRoster(
    tx,
    binding,
    snapshots.flatMap((snapshot) =>
      active(snapshot).map(({ sessionId }) => sessionId),
    ),
    true,
    true,
  );
  const invalidated = await tx<{ id: string }[]>`
    select original.receipt_id id from allrice_native_schedule_observation_receipts original
      where original.receipt_id=any(${prior.receipt_ids}::uuid[])
        and exists (
          select 1 from allrice_native_schedule_observation_receipts revision
          where revision.organization_id=original.organization_id and revision.workspace_id=original.workspace_id
            and revision.person_id=original.person_id and revision.vm_id=original.vm_id
            and revision.employee_instance_id=original.employee_instance_id
            and exists(select 1 from jsonb_array_elements_text(revision.input_payload->'invalidateReceiptIds') as item(id)
              where lower(item.id)=original.receipt_id::text)
        )`;
  const rejected = new Set(invalidated.map(({ id }) => id));
  const allowed = snapshots.filter((snapshot) => {
    const { origin, receiptId } = snapshot;
    const proof = current?.proofs.get(origin.employeeInstanceId);
    return (
      !rejected.has(receiptId) &&
      proof !== undefined &&
      origin.bindingRef.endsWith(':' + proof) &&
      active(snapshot).every(({ sessionId }) => {
        const root = current?.roots.get(sessionId);
        return (
          root?.employeeInstanceId === origin.employeeInstanceId &&
          root.workspaceId === origin.workspaceId &&
          root.employeeVersionId === origin.employeeVersionId &&
          root.employeeRevision === origin.employeeRevision
        );
      })
    );
  });
  const ids = allowed.map(({ receiptId }) => receiptId).sort();
  if (!ids.length) {
    await tx`update person_vm_scheduled_wakes set reason='CURRENT_AUTHORITY_DENIED',
      updated_at=clock_timestamp() where plan_id=${prior.plan_id}`;
    await audit(
      tx,
      prior,
      prior.plan_id,
      'rescope',
      'denied',
      'CURRENT_AUTHORITY_DENIED',
    );
    return;
  }
  const target = allowed
    .flatMap(active)
    .reduce(
      (earliest, { scheduledAt }) =>
        Math.min(earliest, Date.parse(scheduledAt)),
      Infinity,
    );
  if (!Number.isFinite(target)) throw new PersonVmError('ACTIVITY_UNKNOWN');
  const lead = prior.target_at.getTime() - prior.wake_at.getTime();
  await tx`update person_vm_scheduled_wakes set receipt_ids=${ids}::uuid[],
    target_at=${new Date(target)},wake_at=${new Date(target - lead)},attempts=0,retry_at=null,
    state='waiting',reason=null,revoked_at=null,updated_at=clock_timestamp()
    where plan_id=${prior.plan_id}`;
  await audit(
    tx,
    prior,
    prior.plan_id,
    'rescope',
    'succeeded',
    'CURRENT_ROOTS_CONFIRMED',
  );
}

export async function withOwnedPersonVmAuthorityTransaction<T>(
  sql: Sql,
  isolation:
    'isolation level read committed' | 'isolation level repeatable read',
  signal: AbortSignal,
  work: (tx: TransactionSql, active: AbortSignal) => Promise<T>,
) {
  signal.throwIfAborted();
  const dedicated = createDedicatedDatabase(sql);
  const disconnected = new AbortController();
  let closing = false;
  dedicated.options.onclose = () => {
    if (!closing)
      disconnected.abort(new Error('SCHEDULE_WAKE_AUTHORITY_CONNECTION_LOST'));
  };
  const active = AbortSignal.any([signal, disconnected.signal]);
  let pending: Promise<{ value: T }> | undefined;
  try {
    const transaction = dedicated.begin(isolation, (tx) => {
      pending = (async () => {
        active.throwIfAborted();
        const lockTimeout =
          isolation === 'isolation level read committed' ? '100ms' : '5s';
        await tx`select set_config('lock_timeout', ${lockTimeout}, true)`;
        const value = await work(tx, active);
        active.throwIfAborted();
        return { value };
      })();
      return pending;
    });
    const result = await joinCallerSave(transaction, () => pending);
    return result.value;
  } finally {
    // A successful native start can return a capacity handle that retains
    // the dispatch signal through bootstrap. Normal SQL close is not loss.
    closing = true;
    await dedicated.end({ timeout: 5 });
  }
}

/** Roster and login reads in VM stop preparation may hold the physical
 * lease. Bound SQL lock waits and join the dedicated connection. */
export function withBoundedPersonVmWakeAuthorityRead<T>(
  sql: Sql,
  signal: AbortSignal,
  read: (tx: TransactionSql, active: AbortSignal) => Promise<T>,
) {
  return withOwnedPersonVmAuthorityTransaction(
    sql,
    'isolation level repeatable read',
    signal,
    async (tx, active) => {
      await tx`set local statement_timeout = '2s'`;
      active.throwIfAborted();
      return read(tx, active);
    },
  );
}

/** Stores host boot intent. The eventual boot caller must hold the ordinary VM
 * lifecycle lease and establish current authority independently of this store. */
export function createPostgresPersonVmScheduledWakeStore(
  sql: Sql,
  lane?: WakeLane,
) {
  return {
    /** An expired frozen claim with proof of the stopped disk has the same
     * handoff as its waiting plan. An unresolved start still blocks release. */
    async readUpgradeHandoff(signal: AbortSignal, minimumLeadMs?: number) {
      return withBoundedPersonVmWakeAuthorityRead(
        sql,
        signal,
        async (tx, active) => {
          const rows = await tx<
            {
              vm_id: string;
              instance_id: string;
              lease_epoch: string;
              plan_id: string;
              receipt_ids: string[];
              target_at: Date | null;
              wake_at: Date | null;
              retry_at: Date | null;
              attempts: number;
              stopped_instance_id: string | null;
              stopped_lease_epoch: string | null;
              transferable: boolean;
              eligible: boolean;
            }[]
          >`
          select p.vm_id,p.instance_id,p.lease_epoch,p.plan_id,p.receipt_ids,
            p.target_at,p.wake_at,p.retry_at,
            case when frozen.parked then greatest(p.attempts-1,0) else p.attempts end as attempts,
            vm.instance_id stopped_instance_id,vm.lease_epoch stopped_lease_epoch,
            (p.state='waiting' or (p.state='blocked' and p.reason='STALE_PLAN'
              and ${matchesWakeLane(tx, 'account')}) or frozen.parked)
              and ${stoppedWakeCanTransfer(tx)} as transferable,
            (${minimumLeadMs ?? null}::bigint is null or
              u.status='disabled' or
              p.target_at > clock_timestamp() + ${minimumLeadMs ?? 0}::bigint * interval '1 millisecond')
              and ${matchesWakeLane(tx, lane)} as eligible
          from person_vm_scheduled_wakes p
          left join allrice_users u on u.id=p.person_id
          left join person_virtual_machines vm on vm.person_id=p.person_id
            and vm.vm_id=p.vm_id and vm.organization_id=p.organization_id
            and vm.disk_retained
          left join lateral (${wakeReceipt(tx, true)}) receipt on ${wakePlanMatchesReceipt(tx)}
          cross join lateral (select ${expiredFrozenWakeCanReturnToWaiting(tx)} as parked) frozen
          left join lateral (
            select a.result from person_vm_audit a
            where a.person_id=p.person_id and a.organization_id=p.organization_id
              and a.vm_id=p.vm_id and a.lease_epoch=p.lease_epoch and a.request_id=p.plan_id
              and a.action in ('stop.idle-dispatch','stop.upgrade-dispatch')
            order by a.id desc limit 1
          ) dispatch on p.state='waiting'
          where p.state in ('claimed','unknown')
            or (p.state='waiting' and p.revoked_at is null
              and (receipt.result='succeeded' or dispatch.result in ('started','succeeded')))
            or (p.state='blocked' and p.reason='STALE_PLAN' and p.revoked_at is not null
              and receipt.result='succeeded' and ${matchesWakeLane(tx, 'account')})
          order by p.person_id
        `;
          active.throwIfAborted();
          if (
            rows.some(
              ({ transferable, eligible }) => !transferable || !eligible,
            )
          )
            throw new PersonVmError('ACTIVITY_UNKNOWN');
          const evidence = JSON.stringify(rows, (field, value) =>
            field === 'eligible' ? undefined : value,
          );
          return {
            count: rows.length,
            digest:
              'sha256:' + createHash('sha256').update(evidence).digest('hex'),
          };
        },
      );
    },
    /** Includes joined native stops awaiting lifecycle publication. Release
     * must leave their recovery and wake with the current Worker. */
    async nextCommittedWakeAt(signal: AbortSignal): Promise<Date | null> {
      const active = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
      active.throwIfAborted();
      const dedicated = createDedicatedDatabase(sql);
      let closing: Promise<void> | undefined;
      const close = () => (closing ??= dedicated.end({ timeout: 0 }));
      let scan: { cancel(): void } | undefined;
      let cancellation: Promise<void> | undefined;
      // This transaction is strictly read-only. It can safely be terminated
      // after sending a CancelRequest for the exact query. Closing the socket
      // alone may leave its backend waiting for a lock until statement_timeout.
      const abort = addAbortListener(active, () => {
        if (scan) cancellation = Promise.resolve(scan.cancel()).catch(() => {});
        void close().catch(() => {});
      });
      try {
        return await dedicated.begin('read only', async (tx) => {
          await tx`set local statement_timeout = '2s'`;
          active.throwIfAborted();
          const pending = tx<{ earliest: Date | null }[]>`
        select min(at) as earliest from (
        select greatest(p.wake_at,p.retry_at) as at
        from person_virtual_machines vm
        left join allrice_users u on u.id=vm.person_id
        cross join lateral (${wakeReceipt(tx, true)}) receipt
        join person_vm_scheduled_wakes p on ${wakePlanMatchesReceipt(tx)}
        where vm.disk_retained and p.revoked_at is null
          and p.wake_at is not null and p.state='waiting'
          and receipt.result='succeeded'
          and (u.status is distinct from 'disabled' or not ${stoppedWakeCanTransfer(tx)})
          and ((vm.phase in ('stopped','cold') and vm.egress_receipt is null)
            or (vm.phase in ('running','failed') and receipt.action='stop.idle-dispatch'))
        union all
        -- An in-flight claim can already be starting the next epoch.
        select greatest(p.wake_at,p.claim_until) as at
        from person_vm_scheduled_wakes p
        left join allrice_users u on u.id=p.person_id
        left join person_virtual_machines vm on vm.person_id=p.person_id
          and vm.vm_id=p.vm_id and vm.organization_id=p.organization_id
        left join lateral (${wakeReceipt(tx)}) receipt on ${wakePlanMatchesReceipt(tx)}
        where p.state='claimed'
          and (u.status is distinct from 'disabled' or not ${expiredFrozenWakeCanReturnToWaiting(tx)})
        ) committed`;
          scan = pending;
          const [row] = await pending;
          scan = undefined;
          active.throwIfAborted();
          return row?.earliest ?? null;
        });
      } catch (error) {
        active.throwIfAborted();
        throw error;
      } finally {
        abort[Symbol.dispose]();
        await Promise.all([cancellation, close()]);
      }
    },
    stage(plan: WakePlan): Promise<boolean> {
      return sql.begin(async (tx) => {
        const [row] = await tx<
          PlanRow[]
        >`insert into person_vm_scheduled_wakes as w
          (person_id,organization_id,vm_id,instance_id,lease_epoch,plan_id,receipt_ids,
           target_at,wake_at,state)
          select vm.person_id,vm.organization_id,vm.vm_id,vm.instance_id,vm.lease_epoch,
            ${plan.planId},${[...plan.receiptIds]}::uuid[],${plan.targetAt},${plan.wakeAt},
            case when ${plan.targetAt}::timestamptz is null then 'empty' else 'waiting' end
          from person_virtual_machines vm
          join allrice_users u on u.id=vm.person_id and u.status='active'
          where vm.person_id=${plan.personId} and vm.organization_id=${plan.organizationId}
            and vm.vm_id=${plan.vmId} and vm.instance_id=${plan.instanceId}
            and vm.lease_epoch=${plan.leaseEpoch} and vm.phase='running'
            and not ${hasInvalidation(tx, plan.receiptIds)}
            and (select count(*) from allrice_native_schedule_observation_receipts r
              where r.receipt_id=any(${[...plan.receiptIds]}::uuid[])
                and r.person_id=vm.person_id and r.organization_id=vm.organization_id
                and r.vm_id=vm.vm_id and r.input_payload->>'kind'='snapshot'
                and lower(r.input_payload #>> '{origin,instanceId}')=vm.instance_id::text
                and r.input_payload #>> '{origin,leaseEpoch}'=vm.lease_epoch::text)
              =cardinality(${[...plan.receiptIds]}::uuid[])
          on conflict(plan_id) do nothing
          returning w.*`;
        if (row) {
          await audit(tx, row, row.plan_id, 'prepare', 'succeeded');
          return true;
        }
        const [existing] = await tx<
          PlanRow[]
        >`select w.* from person_vm_scheduled_wakes w
          join person_virtual_machines vm using (person_id,organization_id,vm_id,instance_id,lease_epoch)
          join allrice_users u on u.id=vm.person_id and u.status='active'
          where w.plan_id=${plan.planId} and w.person_id=${plan.personId}
            and w.revoked_at is null and vm.phase='running'
            and not ${hasInvalidation(tx, plan.receiptIds)}`;
        return (
          !!existing &&
          ['empty', 'waiting'].includes(existing.state) &&
          equalPlan(existing, plan)
        );
      });
    },

    /** Expiry permits reclaim of intent only. The boot port checks the claim
     * again under the VM lease before touching the exact stopped source.
     * Start from the VM's committed stop so abandoned preparations stay in
     * the audit history without becoming candidates on every tick. Try the
     * person advisory lock in due order before the limit. OFFSET 0 keeps the
     * try-lock filter outside the sorted row-lock stream. */
    async claim(leaseMs: number): Promise<ScheduledWakeClaim | null> {
      const admitAccountClaim = async (tx: TransactionSql) => {
        await tx`select set_config('lock_timeout','500ms',true),
          set_config('statement_timeout','2s',true)`;
        await assertDEntryCutoverAdmission(tx, 'account');
      };
      if (lane === 'account') {
        try {
          // Rescoping owns a different plan row. Release its locks before
          // taking the account locks for admission of a due claim.
          await sql.begin(async (tx) => {
            await admitAccountClaim(tx);
            await rescopeRevokedAccountWake(tx);
          });
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !('code' in error) ||
            !['55P03', '57014', '40001', '40P01'].includes(String(error.code))
          )
            throw error;
        }
      }
      return sql.begin(async (tx) => {
        if (lane === 'account') await admitAccountClaim(tx);
        const due = tx`p.revoked_at is null and coalesce(p.retry_at,p.wake_at)<=now()
          and (p.state='waiting' or (p.state='claimed' and p.claim_until<=now()))`;
        const claimId = randomUUID();
        const [row] = await tx<
          (PlanRow & { stopped_instance: string; stopped_epoch: string })[]
        >`with due_plans as materialized (
          select p.plan_id,p.person_id,p.receipt_ids,vm.instance_id,vm.lease_epoch
          from person_virtual_machines vm
          cross join lateral (${wakeReceipt(tx)}) receipt
          join person_vm_scheduled_wakes p on ${wakePlanMatchesReceipt(tx)}
          where vm.phase in ('stopped','cold') and vm.disk_retained
            and vm.egress_receipt is null and vm.lease_owner is null
            and jsonb_array_length(vm.holds)=0 and receipt.result='succeeded'
            and ${matchesWakeLane(tx, lane)} and ${due}
        ), active_accounts as materialized (
          select u.id from allrice_users u
          where u.status='active'
            and exists(select 1 from due_plans d where d.person_id=u.id)
          order by u.id for share of u skip locked
        )
          update person_vm_scheduled_wakes as w
          set state='claimed',claim_id=${claimId},
            claim_until=now()+${leaseMs}::double precision * interval '1 millisecond',
            retry_at=null,attempts=case when w.state='claimed' and w.reason='ACCOUNT_DISABLED'
              then greatest(w.attempts,1) else w.attempts+1 end,
            reason=null,updated_at=now()
          from (
            select eligible.plan_id, eligible.instance_id, eligible.lease_epoch
            from (
              select p.plan_id,p.person_id,d.instance_id,d.lease_epoch
              from due_plans d join active_accounts u on u.id=d.person_id
              join person_vm_scheduled_wakes p on p.plan_id=d.plan_id and p.person_id=u.id
              where p.receipt_ids=d.receipt_ids and ${due}
              order by coalesce(p.retry_at,p.wake_at),p.person_id,p.plan_id
              offset 0 for update of p skip locked
            ) as eligible
            where pg_try_advisory_xact_lock(hashtextextended('person-vm:' || eligible.person_id::text,0))
            limit 1
          ) as due where w.plan_id=due.plan_id
          returning w.*,due.instance_id as stopped_instance,due.lease_epoch as stopped_epoch`;
        if (!row?.target_at) return null;
        await audit(tx, row, claimId, 'claim', 'started');
        return claimForBinding(
          row,
          {
            ...planBinding(row),
            instanceId: row.stopped_instance,
            leaseEpoch: Number(row.stopped_epoch),
          },
          claimId,
        );
      });
    },

    /** Recover a frozen claim only while its stopped source is proven.
     * A missing stopped generation leaves the prior start unconfirmed. */
    recordExpiredUnrecoverableClaim(): Promise<boolean> {
      return sql.begin('isolation level read committed', async (tx) => {
        const expiredClaimSource = tx`
          from person_vm_scheduled_wakes p
          left join allrice_users u on u.id=p.person_id
          left join person_virtual_machines vm on vm.person_id=p.person_id
          left join lateral (${wakeReceipt(tx)}) receipt on true
          cross join lateral (
            select coalesce(${wakePlanMatchesReceipt(tx)}
              and receipt.result='succeeded'
              and vm.phase in ('stopped','cold') and vm.disk_retained
              and vm.egress_receipt is null,false) as stopped,
              ${expiredFrozenWakeCanReturnToWaiting(tx)} as parked
          ) as source
          where p.state='claimed' and p.claim_until<=now()
            and (p.revoked_at is not null or not source.stopped or source.parked)
            and (vm.lease_owner is null or (
              vm.organization_id=p.organization_id and vm.vm_id=p.vm_id
              and vm.lease_epoch>p.lease_epoch
              and vm.lease_expires_at<=clock_timestamp()
            ))`;
        // Keep the try-lock outside the ordered plan locks with OFFSET 0.
        // Account freeze uses NOWAIT on these rows, so recovery can read the
        // account without taking a user lock after the plan lock.
        const [candidate] = await tx<{ plan_id: string }[]>`
          select eligible.plan_id from (
            select p.plan_id,p.person_id
            ${expiredClaimSource}
            order by p.claim_until,p.plan_id
            offset 0 for update of p skip locked
          ) as eligible
          where pg_try_advisory_xact_lock(hashtextextended('person-vm:' || eligible.person_id::text,0))
          limit 1`;
        if (!candidate) return false;

        // The VM or its stop receipt may have changed before we acquired
        // the advisory lock. Re-evaluate the source with a fresh snapshot.
        const [row] = await tx<
          (PlanRow & { expired_claim: string; reason: string })[]
        >`
          update person_vm_scheduled_wakes as w
          set state=case when expired.parked then 'waiting'
              when expired.denied then 'blocked' else 'unknown' end,
            claim_id=null,claim_until=null,
            attempts=case when expired.parked then greatest(w.attempts-1,0) else w.attempts end,
            reason=case when expired.parked then 'ACCOUNT_DISABLED'
              when expired.denied then 'STALE_PLAN' else 'START_UNCONFIRMED' end,
            updated_at=now()
          from (
            select p.plan_id,p.claim_id,source.parked,p.revoked_at is not null and source.stopped as denied
            ${expiredClaimSource} and p.plan_id=${candidate.plan_id}
          ) as expired where w.plan_id=expired.plan_id
          returning w.*,expired.claim_id as expired_claim`;
        if (!row) return false;
        await audit(
          tx,
          row,
          row.expired_claim,
          'settle',
          row.state === 'blocked' ? 'denied' : 'failed',
          row.reason,
        );
        return true;
      });
    },

    async isCurrent(claim: ScheduledWakeClaim): Promise<boolean> {
      const [row] = await sql`select 1 from ${wakeBinding(sql, claim)} vm
        join allrice_users u on u.id=vm.person_id and u.status='active'
        cross join lateral (${wakeReceipt(sql)}) receipt
        join person_vm_scheduled_wakes p on ${wakePlanMatchesReceipt(sql)}
        where p.plan_id=${claim.planId} and receipt.result='succeeded'
          and p.claim_id=${claim.claimId} and p.state='claimed' and p.claim_until>now()
          and p.revoked_at is null
          and p.reason is distinct from 'ACCOUNT_DISABLED'
          and not ${hasInvalidation(sql, claim.receiptIds)}`;
      return !!row;
    },

    readClaimStartup(claim: ScheduledWakeClaim, transaction?: TransactionSql) {
      const read = (tx: TransactionSql) =>
        readClaimStartup(tx, claim, false, lane);
      return transaction
        ? read(transaction)
        : sql.begin('isolation level repeatable read read only', read);
    },

    async readClaimRoster(claim: ScheduledWakeClaim) {
      return (await this.readClaimStartup(claim))?.roster ?? null;
    },

    async readRetainedWake(
      binding: PersonVmBinding,
      signal: AbortSignal,
      ownerToken?: string,
      withTransaction?: LeaseTransaction,
    ) {
      signal.throwIfAborted();
      if (lane === 'account' && ownerToken) {
        if (!withTransaction) throw new PersonVmError('LEASE_LOST');
        return withTransaction(async (tx) => {
          await assertDEntryCutoverAdmission(tx, 'account', signal);
          await rescopeRevokedAccountWake(tx, { binding, token: ownerToken });
          const startup = await readRetainedWake(tx, binding, false, lane);
          signal.throwIfAborted();
          return startup;
        });
      }
      const startup = await sql.begin(
        'isolation level repeatable read read only',
        (tx) => readRetainedWake(tx, binding, false, lane),
      );
      signal.throwIfAborted();
      return startup;
    },

    claimRetainedWake(
      binding: PersonVmBinding,
      digest: string,
      ownerToken: string,
      signal: AbortSignal,
      withTransaction?: LeaseTransaction,
    ) {
      const claim = async (tx: TransactionSql, active: AbortSignal) => {
        if (lane === 'account')
          await assertDEntryCutoverAdmission(tx, 'account', active);
        const [account] = await tx`select u.id from allrice_users u
          where u.id=${binding.personId} and u.status='active'
          for share of u nowait`;
        if (!account) throw new PersonVmError('AUTHORIZATION_DENIED');
        const startup = await readRetainedWake(tx, binding, true, lane);
        active.throwIfAborted();
        if (startup?.digest !== digest)
          throw new PersonVmError('AUTHORIZATION_DENIED');
        const claimId = randomUUID();
        const [row] = await tx<
          (PlanRow & { previous_retry_at: Date | null })[]
        >`
          update person_vm_scheduled_wakes p
          set state='claimed',claim_id=${claimId},
            claim_until=clock_timestamp()+${PERSON_VM_WAKE_CLAIM_MS}::double precision * interval '1 millisecond',
            retry_at=null,attempts=p.attempts+1,reason=null,updated_at=now()
          from person_virtual_machines vm, person_vm_scheduled_wakes previous
          where p.plan_id=${startup.planId} and p.state='waiting' and p.revoked_at is null
            and previous.plan_id=p.plan_id
            and vm.person_id=${binding.personId} and vm.organization_id=${binding.organizationId}
            and vm.vm_id=${binding.vmId} and vm.instance_id=${binding.instanceId}
            and vm.lease_epoch=${binding.leaseEpoch} and vm.phase in ('stopped','cold')
            and vm.lease_owner=${ownerToken} and vm.lease_expires_at>clock_timestamp()
            and vm.disk_retained and vm.native_created and vm.egress_receipt is null
            and jsonb_array_length(vm.holds)=0
          returning p.*, previous.retry_at as previous_retry_at`;
        if (!row?.target_at) throw new PersonVmError('LEASE_LOST');
        await audit(tx, row, claimId, 'claim', 'started');
        return {
          ...claimForBinding(row, binding, claimId),
          retryAtBeforeClaim: row.previous_retry_at,
        };
      };
      if (lane === 'account') {
        if (!withTransaction) throw new PersonVmError('LEASE_LOST');
        return withTransaction((tx) => claim(tx, signal));
      }
      return withOwnedPersonVmAuthorityTransaction(
        sql,
        'isolation level repeatable read',
        signal,
        claim,
      );
    },

    /** Order native dispatch and running publication against commits that
     * update this same row to invalidate authority or native receipts. */
    async withClaimAuthority<T>(
      claim: ScheduledWakeClaim,
      signal: AbortSignal,
      work: (startup: PersonVmWakeStartup, active: AbortSignal) => Promise<T>,
      transaction?: TransactionSql,
    ): Promise<T | null> {
      const authorize = async (tx: TransactionSql, active: AbortSignal) => {
        await assertDEntryCutoverAdmission(tx, lane ?? 'legacy', active);
        const startup = await readClaimStartup(tx, claim, true, lane);
        active.throwIfAborted();
        return startup ? work(startup, active) : null;
      };
      return transaction
        ? authorize(transaction, signal)
        : withOwnedPersonVmAuthorityTransaction(
            sql,
            lane === 'account'
              ? 'isolation level read committed'
              : 'isolation level repeatable read',
            signal,
            authorize,
          );
    },

    /** Keep the current employee facts and prepared stop plan pinned through
     * the native command. The caller holds the physical lease. */
    withPreparedStopAuthority(
      binding: PersonVmBinding,
      expected: PersonVmWebRoster,
      requestId: string,
      signal: AbortSignal,
      stop: (active: AbortSignal) => Promise<void>,
      authorizeDispatch?: (
        tx: TransactionSql,
        active: AbortSignal,
      ) => Promise<void>,
      account?: {
        sessions: readonly string[];
        proofs: ReadonlyMap<string, string>;
      },
    ): Promise<boolean> {
      // Read deployments after taking the employee key lock so the next
      // statement also sees any deployments inserted before that lock.
      return withOwnedPersonVmAuthorityTransaction(
        sql,
        'isolation level read committed',
        signal,
        async (tx, active) => {
          const accountRoster =
            account &&
            (await readAccountScheduleWakeRoster(
              tx,
              binding,
              account.sessions,
              true,
            ));
          if (
            account &&
            (!accountRoster ||
              !isDeepStrictEqual(accountRoster.proofs, account.proofs))
          )
            return false;
          const roster =
            accountRoster?.roster ??
            (await readCompletePersonVmWakeRoster(
              tx,
              binding,
              expected.entries,
              true,
            ));
          if (roster?.digest !== expected.digest) return false;
          const [plan] = await tx<
            { receipt_ids: string[]; wake_at: Date | null }[]
          >`select p.receipt_ids, p.wake_at
          from person_vm_scheduled_wakes p
          join person_virtual_machines vm using (person_id,organization_id,vm_id,instance_id,lease_epoch)
          where p.plan_id=${requestId} and p.person_id=${binding.personId}
            and p.organization_id=${binding.organizationId} and p.vm_id=${binding.vmId}
            and p.instance_id=${binding.instanceId} and p.lease_epoch=${binding.leaseEpoch}
            and p.revoked_at is null and p.state in ('empty','waiting')
            and vm.phase='running' and vm.lease_owner is not null
          for share of p nowait`;
          if (!plan) return false;
          const [current] = await tx<{ authorized: boolean }[]>`
            select not ${hasInvalidation(tx, plan.receipt_ids)}
              and (${plan.wake_at}::timestamptz is null or
                ${plan.wake_at}::timestamptz>clock_timestamp()) as authorized
            from person_virtual_machines vm
            where vm.person_id=${binding.personId} and vm.organization_id=${binding.organizationId}
              and vm.vm_id=${binding.vmId} and vm.instance_id=${binding.instanceId}
              and vm.lease_epoch=${binding.leaseEpoch} and vm.phase='running'
              and vm.lease_owner is not null and vm.lease_expires_at>clock_timestamp()`;
          if (current?.authorized !== true) return false;
          await authorizeDispatch?.(tx, active);
          active.throwIfAborted();
          await stop(active);
          return true;
        },
      );
    },

    releaseUnusedClaim(
      claim: ScheduledWakeClaim,
      transaction?: TransactionSql,
    ): Promise<boolean> {
      const release = async (tx: TransactionSql) => {
        const [source] = await tx`select 1 ${stoppedWakeSource(tx, claim)}`;
        const stopped = !!source;
        const [row] = await tx<
          (PlanRow & { reason: string })[]
        >`update person_vm_scheduled_wakes
          set state=case when revoked_at is not null then 'blocked'
              when ${stopped} then 'waiting' else 'unknown' end,
            claim_id=null,claim_until=null,attempts=case when ${stopped} then attempts-1 else attempts end,
            retry_at=case when revoked_at is null and ${stopped}
              then ${claim.retryAtBeforeClaim ?? null}::timestamptz end,
            reason=case when revoked_at is not null then 'STALE_PLAN'
              when ${stopped} then 'DISPATCH_CANCELLED' else 'START_UNCONFIRMED' end,
            updated_at=now()
          where plan_id=${claim.planId} and claim_id=${claim.claimId} and state='claimed'
            and person_id=${claim.personId} and organization_id=${claim.organizationId} and vm_id=${claim.vmId}
          returning *`;
        if (!row) return false;
        await audit(
          tx,
          row,
          claim.claimId,
          'settle',
          row.state === 'blocked' ? 'denied' : 'failed',
          row.reason,
        );
        return true;
      };
      return transaction ? release(transaction) : sql.begin(release);
    },

    settle(
      claim: ScheduledWakeClaim,
      result: ScheduledWakeOutcome,
      transaction?: TransactionSql,
    ): Promise<boolean> {
      const settle = async (tx: TransactionSql) => {
        let outcome = result;
        const [source] =
          outcome.state === 'waiting' || outcome.state === 'blocked'
            ? await tx<{ account_status: string | null }[]>`
              select (select u.status from allrice_users u where u.id=vm.person_id
                for share of u nowait) as account_status
              ${stoppedWakeSource(tx, claim)}`
            : [];
        const stopped = !!source;
        if (
          (outcome.state === 'waiting' ||
            (outcome.state === 'blocked' &&
              outcome.reason === 'RETRY_LIMIT')) &&
          !stopped
        )
          outcome = { state: 'unknown', reason: 'START_UNCONFIRMED' };
        const reason = 'reason' in outcome ? outcome.reason : null;
        const retryDelayMs =
          outcome.state === 'waiting' ? outcome.retryDelayMs : null;
        const suspended = tx`(reason='ACCOUNT_DISABLED' or ${source?.account_status === 'disabled'}) and ${stopped}`;
        const [row] = await tx<
          (PlanRow & { reason: string | null })[]
        >`update person_vm_scheduled_wakes
          set state=case when revoked_at is not null then 'blocked'
              when ${suspended} then 'waiting' else ${outcome.state} end,
            claim_id=null,claim_until=null,
            attempts=case when revoked_at is null and ${suspended} then greatest(attempts-1,0) else attempts end,
            reason=case when revoked_at is not null then 'STALE_PLAN'
              when ${suspended} then 'ACCOUNT_DISABLED' else ${reason} end,
            retry_at=case when revoked_at is null then
              now()+${retryDelayMs}::double precision * interval '1 millisecond' end,
            updated_at=now()
          where person_id=${claim.personId} and plan_id=${claim.planId}
            and organization_id=${claim.organizationId} and vm_id=${claim.vmId}
            and claim_id=${claim.claimId} and state='claimed' and claim_until>now()
          returning *`;
        if (!row) return false;
        await audit(
          tx,
          row,
          claim.claimId,
          'settle',
          row.state === 'ready'
            ? 'succeeded'
            : row.state === 'blocked'
              ? 'denied'
              : 'failed',
          row.reason,
        );
        return true;
      };
      return transaction ? settle(transaction) : sql.begin(settle);
    },
  };
}
