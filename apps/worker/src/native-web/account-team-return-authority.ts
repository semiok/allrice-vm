import {
  DEntryDelegationOriginSchema,
  readDEntryAdmittedTeamIntent,
  DEntryTeamReturnAuthorizationSchema,
  hasDEntryPersonRelease,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import {
  assertDEntryA2WriteOpen,
  assertDEntryTeamReturnDisclosures,
  DataAccessError,
  DEntryA2WriteFrozenError,
  dEntryTeamReturnRequestId,
  readDEntryOrganizationRelease,
  readContentPrincipal,
  readDEntryActiveDelegationSessions,
  readDEntryDelegationRoots,
  readDEntryTeamReturns,
  type DEntryTaskClaim,
  type DEntryTeamReturn,
} from '@allrice/database';
import {
  lockTeamTaskEmployee,
  readTeamTaskEmployeeVersion,
  readTeamTaskPluginGrant,
} from '@allrice/database/team-task-plugin';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import {
  matchesTeamReturnPreference,
  teamReturnInstruction,
} from './account-capabilities/native-proof.js';
import type { TeamHistoryReturn } from './account-capabilities/team-history.js';
import {
  NativePromptReprepare,
  type EmployeeInboxTransaction,
} from './employee-session-authority.js';

type TeamReturnPreferenceRead = (
  nativeSessionId: string,
  grantEpoch: string,
  signal: AbortSignal,
) => Promise<unknown>;
export type ReadTeamReturnPreference = TeamReturnPreferenceRead & {
  checkReady?: TeamReturnPreferenceRead;
};

/** Preference snapshot verified strictly outside PG and bound to the
 * in-process per-employee Team mutation seqlock. */
export type VerifiedTeamReturnPreference = Readonly<{
  snapshot: unknown;
  mutationVersion: number;
  signal?: AbortSignal;
}>;

/** Only a committed authority change allows removing a native inbox item. */
export class AccountTeamReturnRevoked extends DataAccessError {
  constructor() {
    super('authorization_denied');
  }
}

export { teamReturnInstruction };

const teamReturnState = {
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
} as const;

const teamReturnReport = z.union([
  z.object({
    delegationId: z.uuid(),
    employee: z.string().min(1),
    status: z.enum(['succeeded', 'failed', 'cancelled']),
    task: z.string().nullable(),
    result: z.string().nullable(),
  }),
  z.object({ status: z.literal('unavailable') }),
]);

export function teamReturnPreferenceMatches(raw: unknown, revision: number) {
  const state = z
    .strictObject({
      enabled: z.boolean(),
      revision: z.int().nonnegative(),
      legacyRevision: z.int().nonnegative().optional(),
    })
    .parse(raw);
  return matchesTeamReturnPreference(state, revision);
}

/** Reconcile cold or uncertain Guest storage outside the business writer.
 * The returned value grants nothing. The employee fence checks it anew. */
export async function warmAccountTeamReturnPreference(
  binding: DEntryEmployeeSessionBinding,
  task: DEntryTaskClaim,
  signal: AbortSignal,
  readPreference?: ReadTeamReturnPreference,
) {
  if (
    task.input.teamReturnToLead !== true ||
    !readPreference?.checkReady ||
    readDEntryAdmittedTeamIntent(task.input, binding.nativeSessionId)
  )
    return;
  const { grantEpoch } = DEntryTeamReturnAuthorizationSchema.parse(
    task.input.teamReturnAuthorization,
  );
  const preparing = AbortSignal.any([signal, AbortSignal.timeout(2_500)]);
  preparing.throwIfAborted();
  await readPreference(binding.nativeSessionId, grantEpoch, preparing);
  preparing.throwIfAborted();
}

/** Read and verify the Guest Team return preference strictly outside PG,
 * binding the snapshot to the employee's in-process mutation seqlock. */
export async function prepareAccountTeamReturnPreference(
  binding: DEntryEmployeeSessionBinding,
  task: DEntryTaskClaim,
  signal: AbortSignal,
  readPreference?: ReadTeamReturnPreference,
  options: { warm?: boolean } = {},
): Promise<VerifiedTeamReturnPreference | undefined> {
  if (
    task.input.teamReturnToLead !== true ||
    readDEntryAdmittedTeamIntent(task.input, binding.nativeSessionId)
  )
    return undefined;
  if (!readPreference) throw new DataAccessError('authorization_denied');
  const proof = DEntryTeamReturnAuthorizationSchema.parse(
    task.input.teamReturnAuthorization,
  );
  let mutationVersion = readTeamTaskEmployeeVersion(binding);
  if ((mutationVersion & 1) !== 0) throw new NativePromptReprepare();
  const warm = options.warm === true;
  const checking = AbortSignal.any([
    signal,
    AbortSignal.timeout(warm ? 2_500 : 500),
  ]);
  checking.throwIfAborted();
  const read = warm
    ? readPreference
    : (readPreference.checkReady ?? readPreference);
  let snapshot = await read(
    binding.nativeSessionId,
    proof.grantEpoch,
    checking,
  );
  checking.throwIfAborted();
  if (readTeamTaskEmployeeVersion(binding) !== mutationVersion) {
    if (warm && readPreference.checkReady) {
      mutationVersion = readTeamTaskEmployeeVersion(binding);
      if ((mutationVersion & 1) !== 0) throw new NativePromptReprepare();
      const rechecking = AbortSignal.any([signal, AbortSignal.timeout(500)]);
      snapshot = await readPreference.checkReady(
        binding.nativeSessionId,
        proof.grantEpoch,
        rechecking,
      );
      rechecking.throwIfAborted();
      if (readTeamTaskEmployeeVersion(binding) !== mutationVersion)
        throw new NativePromptReprepare();
    } else {
      throw new NativePromptReprepare();
    }
  }
  if (snapshot === null) throw new NativePromptReprepare();
  if (!teamReturnPreferenceMatches(snapshot, proof.preferenceRevision))
    throw new AccountTeamReturnRevoked();
  return { snapshot, mutationVersion };
}

/** Batch-lock current active Team employees in deterministic sorted ID order
 * via a single unnest query, then verify deployments and 4.0 release policy. */
export async function lockCurrentTeamEmployees(
  tx: EmployeeInboxTransaction,
  host: DEntryAccountHostKey,
  employeeInstanceIds: readonly string[],
  signal: AbortSignal,
  allowPartial = false,
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(employeeInstanceIds)].sort();
  const result = new Map<string, string>();
  if (uniqueIds.length === 0) return result;
  signal.throwIfAborted();
  const rows = await tx<
    {
      workspace_id: string;
      instance_id: string;
    }[]
  >`
    select i.workspace_id, i.id as instance_id
    from unnest(${uniqueIds}::uuid[]) with ordinality as wanted(id, ord)
    join allrice_employee_instances i on i.id=wanted.id
      and i.organization_id=${host.organizationId}
      and i.owner_id=${host.personId}
      and i.archived_at is null
    join allrice_employee_assignments a on a.id=i.assignment_id
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
      and a.user_id=i.owner_id and a.active
    join allrice_employees e on e.id=a.employee_id
      and e.organization_id=i.organization_id and e.workspace_id=i.workspace_id
      and e.status='active'
    join allrice_users u on u.id=i.owner_id and u.status='active'
    join allrice_organizations o on o.id=i.organization_id and o.archived_at is null and o.slug<>'allrice-platform'
    join allrice_workspaces ws on ws.id=i.workspace_id and ws.organization_id=o.id
      and ws.archived_at is null
    join lateral (
      select m.id from allrice_memberships m
      where m.organization_id=o.id and m.user_id=u.id
        and m.active and m.role in ('admin','member')
        and (m.workspace_id is null or m.workspace_id=ws.id)
      order by m.id limit 1 for share of m nowait
    ) membership on true
    where not exists (
      select 1 from allrice_platform_employee_tenant_assignments d
      where d.organization_id=o.id and d.workspace_id=ws.id
        and d.tenant_employee_id=e.id and not d.active
    )
    order by wanted.ord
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
  const { policy } = await readDEntryOrganizationRelease(
    host,
    tx,
    true,
    signal,
  );
  signal.throwIfAborted();
  if (!hasDEntryPersonRelease(policy, host)) return result;
  const withdrawn = new Set(
    deployments
      .filter(({ active }) => !active)
      .map(({ instance_id }) => instance_id),
  );
  if (!allowPartial && withdrawn.size) return result;
  for (const row of rows)
    if (!withdrawn.has(row.instance_id))
      result.set(row.instance_id, row.workspace_id);
  return result;
}

/** Check the original preference under the caller's existing Host fence
 * without issuing any remote Guest RPC inside PostgreSQL.
 * The same proof governs inbox delivery, native resume and the first model write. */
export async function assertAccountTeamReturn(
  tx: EmployeeInboxTransaction,
  host: DEntryAccountHostKey,
  binding: DEntryEmployeeSessionBinding,
  task: DEntryTaskClaim,
  signal: AbortSignal,
  preference?: VerifiedTeamReturnPreference,
  allowRedaction = false,
  lockedDelivery?: DEntryTeamReturn,
) {
  if (task.input.teamReturnToLead !== true) return;
  const denied = () => new DataAccessError('authorization_denied');
  const admitted = readDEntryAdmittedTeamIntent(
    task.input,
    binding.nativeSessionId,
  );
  const proof = DEntryTeamReturnAuthorizationSchema.parse(
    task.input.teamReturnAuthorization,
  );
  await tx`set local lock_timeout = '500ms'`;
  await tx`set local statement_timeout = '1500ms'`;
  if (admitted) {
    if (
      !admitted.enabled ||
      admitted.grantEpoch !== proof.grantEpoch ||
      admitted.preferenceRevision !== proof.preferenceRevision
    )
      throw denied();
  } else {
    if (!preference) throw denied();
    if (!lockedDelivery && !(await lockTeamTaskEmployee(tx, binding)))
      throw new NativePromptReprepare();
    preference.signal?.throwIfAborted();
    if (
      readTeamTaskEmployeeVersion(binding) !== preference.mutationVersion ||
      preference.snapshot === null
    )
      throw new NativePromptReprepare();
    if (
      !teamReturnPreferenceMatches(
        preference.snapshot,
        proof.preferenceRevision,
      )
    )
      throw new AccountTeamReturnRevoked();
  }
  await assertDEntryA2WriteOpen(tx, binding, { pinRoot: true, signal });
  if (
    !lockedDelivery &&
    (await readTeamTaskPluginGrant(tx, binding, true)) !== proof.grantEpoch
  )
    throw new AccountTeamReturnRevoked();

  const issuer = DEntryDelegationOriginSchema.parse(task.input.delegation);
  const delivery =
    lockedDelivery ?? (await readDEntryTeamReturns(tx, host, issuer.runId))[0];
  if (
    !delivery ||
    delivery.runId !== issuer.runId ||
    delivery.nativeSessionId !== task.nativeSessionId ||
    delivery.threadId !== binding.threadId ||
    delivery.workspaceId !== binding.workspaceId ||
    delivery.employeeInstanceId !== binding.employeeInstanceId ||
    delivery.loginSessionId !== task.loginSessionId ||
    !isDeepStrictEqual(delivery.admittedTeamIntent ?? undefined, admitted) ||
    delivery.authorization.grantEpoch !== proof.grantEpoch ||
    delivery.authorization.preferenceRevision !== proof.preferenceRevision
  )
    throw denied();
  const reported = allowRedaction
    ? task.input.teamReturnMemberIds
    : (task.input.teamReturnDisclosedMemberIds ??
      task.input.teamReturnMemberIds);
  const memberIds = z.array(z.uuid()).parse(reported);
  const membersById = new Map(
    delivery.members.map((candidate) => [candidate.id, candidate]),
  );
  const selectedMembers = memberIds.map((id) => {
    const member = membersById.get(id);
    if (
      !member ||
      !isDeepStrictEqual(member.authorization, delivery.authorization)
    )
      throw denied();
    return member;
  });
  // Freeze writers can lock each member's own deployment independently
  // from the lead, task and thread. Pin all members in deterministic sorted order.
  const lockedEmployees = await lockCurrentTeamEmployees(
    tx,
    host,
    selectedMembers.map((member) => member.employeeInstanceId),
    signal,
    allowRedaction,
  );
  const eligible = selectedMembers.flatMap((member) =>
    lockedEmployees.get(member.employeeInstanceId) === member.workspaceId
      ? [member.id]
      : [],
  );
  const authorized = await assertDEntryTeamReturnDisclosures(
    tx,
    host,
    delivery,
    eligible,
    signal,
    true,
  );
  if (!allowRedaction && authorized.length !== memberIds.length)
    throw new AccountTeamReturnRevoked();
  signal.throwIfAborted();
  return authorized;
}

export function accountTeamReturnHistoryProof(
  task: DEntryTaskClaim,
  memberIds = z.array(z.uuid()).parse(task.input.teamReturnDisclosedMemberIds),
) {
  const proof = DEntryTeamReturnAuthorizationSchema.parse(
    task.input.teamReturnAuthorization,
  );
  const { runId } = DEntryDelegationOriginSchema.parse(task.input.delegation);
  return {
    teamEpoch: proof.grantEpoch,
    runId,
    preferenceRevision: proof.preferenceRevision,
    memberIds,
  };
}

type HistoricalMember = Omit<
  DEntryTeamReturn['members'][number],
  'description'
>;
type HistoryAuthority = { deadline: number; loginSessionId: string };
const historyDenied = (): never => {
  throw new DataAccessError('authorization_denied');
};
const disclosedMemberIds = z.array(z.uuid());

async function readHistoricalReturns(
  tx: EmployeeInboxTransaction,
  host: DEntryAccountHostKey,
  root: DEntryEmployeeSessionBinding,
  epoch: string,
  reports: readonly TeamHistoryReturn[],
  signal: AbortSignal,
) {
  if (!reports.length) return [];
  const runIds = [...new Set(reports.map(({ runId }) => runId))];
  const requests = new Map(
    runIds.map((id) => [id, dEntryTeamReturnRequestId(id)]),
  );
  signal.throwIfAborted();
  // Lead and receipt rows share the queue table. Pin both in primary-key
  // order, then pair only rows from the same original authenticated login.
  const rows = await tx<
    {
      id: string;
      source: 'prompt' | 'delegation';
      requestId: string;
      loginSessionId: string | null;
      authorization: unknown;
      disclosed: unknown;
    }[]
  >`
    select q.id, q.source, q.request_id as "requestId", q.login_session_id as "loginSessionId",
      q.input->'teamReturnAuthorization' as authorization,
      q.input->'teamReturnDisclosedMemberIds' as disclosed
    from allrice_d_entry_task_queue q
    where q.person_id=${host.personId} and q.organization_id=${host.organizationId}
      and q.vm_id=${host.vmId} and q.workspace_id=${root.workspaceId}
      and q.employee_instance_id=${root.employeeInstanceId}
      and q.thread_id=${root.threadId} and q.native_session_id=${root.nativeSessionId}
      and q.native_message_id is not null
      and (
        (q.id=any(${runIds}::uuid[]) and q.source='prompt'
          and q.state in ('succeeded','failed')
          and q.input->>'teamReturnDismissed' is distinct from 'true')
        or (q.request_id=any(${[...requests.values()]}::text[]) and q.source='delegation'
          and q.input->>'teamReturnToLead'='true')
      )
    order by q.id for share of q nowait`;
  signal.throwIfAborted();
  const leads = new Map<string, (typeof rows)[number]>();
  const receipts = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (row.source === 'prompt') leads.set(row.id, row);
    else receipts.set(row.requestId, row);
  }
  const sealed = reports.flatMap((report) => {
    const lead = leads.get(report.runId);
    const receipt = receipts.get(requests.get(report.runId)!);
    if (
      !receipt?.loginSessionId ||
      lead?.loginSessionId !== receipt.loginSessionId
    )
      return [];
    const authorization = DEntryTeamReturnAuthorizationSchema.safeParse(
      receipt.authorization,
    );
    const disclosed = disclosedMemberIds.safeParse(receipt.disclosed);
    const supplied = new Set(report.memberIds);
    if (
      !authorization.success ||
      !disclosed.success ||
      authorization.data.grantEpoch !== epoch ||
      authorization.data.preferenceRevision !== report.preferenceRevision ||
      supplied.size !== report.memberIds.length ||
      supplied.size !== disclosed.data.length ||
      new Set(disclosed.data).size !== supplied.size ||
      disclosed.data.some((id) => !supplied.has(id))
    )
      return [];
    return [
      {
        report,
        authorization: authorization.data,
        loginSessionId: receipt.loginSessionId,
      },
    ];
  });
  const memberIds = [
    ...new Set(sealed.flatMap(({ report }) => report.memberIds)),
  ];
  // Member receipts are terminal. Pin their mutable roster and root rows
  // below; member provenance still uses the lead's original login.
  const members = memberIds.length
    ? await tx<
        (HistoricalMember & { runId: string; loginSessionId: string })[]
      >`
      select id, workspace_id as "workspaceId", employee_instance_id as "employeeInstanceId",
        thread_id as "threadId", native_session_id as "nativeSessionId", state,
        login_session_id as "loginSessionId", input->'delegation'->>'runId' as "runId",
        input->'teamReturnAuthorization' as authorization
      from allrice_d_entry_task_queue
      where id=any(${memberIds}::uuid[]) and person_id=${host.personId}
        and organization_id=${host.organizationId} and vm_id=${host.vmId}
        and source='delegation' and state in ('succeeded','failed','cancelled')
        and input->'delegation'->>'nativeSessionId'=${root.nativeSessionId}`
    : [];
  signal.throwIfAborted();
  const byId = new Map(members.map((member) => [member.id, member]));
  return sealed.flatMap(({ report, authorization, loginSessionId }) => {
    const selected: HistoricalMember[] = [];
    for (const id of report.memberIds) {
      const member = byId.get(id);
      if (
        !member ||
        member.runId !== report.runId ||
        member.loginSessionId !== loginSessionId ||
        !isDeepStrictEqual(member.authorization, authorization)
      )
        return [];
      selected.push(member);
    }
    return [{ report, loginSessionId, members: selected }];
  });
}

async function lockHistoricalLoginDeadlines(
  tx: EmployeeInboxTransaction,
  personId: string,
  ids: readonly string[],
) {
  if (!ids.length) return new Map<string, number>();
  // Use the same conservative monotonic anchor as first model dispatch.
  const start = performance.now();
  const rows = await tx<{ id: string; remainingMs: number }[]>`
    select id, floor(extract(epoch from (expires_at - clock_timestamp())) * 1000)::float8 as "remainingMs"
    from allrice_sessions
    where id=any(${[...new Set(ids)]}::uuid[]) and user_id=${personId} and revoked_at is null
    order by id for share`;
  const now = performance.now();
  return new Map(
    rows.flatMap(({ id, remainingMs }) => {
      const deadline = start + remainingMs;
      return Number.isFinite(deadline) && now < deadline
        ? [[id, deadline] as const]
        : [];
    }),
  );
}

async function lockHistoricalDisclosures(
  tx: EmployeeInboxTransaction,
  host: DEntryAccountHostKey,
  root: DEntryEmployeeSessionBinding,
  members: readonly HistoricalMember[],
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const decisions = new Map<string, 'allowed' | 'frozen'>();
  if (!members.length) return decisions;
  // Only the login varies across reports. Its live row is pinned separately.
  const principal = await readContentPrincipal(
    {
      actor: { type: 'user', id: host.personId },
      organizationId: host.organizationId,
      workspaceId: root.workspaceId,
    },
    tx,
    true,
  );
  if (!principal?.writable) return decisions;

  const workspaces = [
    ...new Set(members.map(({ workspaceId }) => workspaceId)),
  ];
  await tx`select id from allrice_memberships where organization_id=${host.organizationId}
    and user_id=${host.personId} and active
    and (workspace_id is null or workspace_id=any(${workspaces}::uuid[]))
    order by id for share nowait`;
  const nativeIds = [
    ...new Set(members.map(({ nativeSessionId }) => nativeSessionId)),
  ];
  const roots = await readDEntryDelegationRoots(
    tx,
    host,
    nativeIds,
    'team',
    true,
  );
  const { allowedIds, frozenIds } = await readDEntryActiveDelegationSessions(
    tx,
    host,
    nativeIds,
    signal,
  );
  const allowed = new Set(allowedIds);
  const frozen = new Set(frozenIds);
  for (const member of members) {
    const bound = roots.get(member.nativeSessionId);
    if (
      bound?.threadId !== member.threadId ||
      bound.workspaceId !== member.workspaceId ||
      bound.employeeInstanceId !== member.employeeInstanceId
    )
      continue;
    if (allowed.has(member.nativeSessionId))
      decisions.set(member.id, 'allowed');
    else if (frozen.has(member.nativeSessionId))
      decisions.set(member.id, 'frozen');
  }
  return decisions;
}

async function pinHistoricalAuthority(
  tx: EmployeeInboxTransaction,
  host: DEntryAccountHostKey,
  root: DEntryEmployeeSessionBinding,
  epoch: string,
  reports: readonly TeamHistoryReturn[],
  subjectIds: readonly string[],
  signal: AbortSignal,
  currentLoginSessionId: string | undefined,
  deny: () => never,
) {
  signal.throwIfAborted();
  let currentLoginDeadline: number | undefined;
  if (reports.length && currentLoginSessionId) {
    const deadlines = await lockHistoricalLoginDeadlines(tx, host.personId, [
      currentLoginSessionId,
    ]);
    currentLoginDeadline = deadlines.get(currentLoginSessionId);
    // A revoked caller cannot revoke otherwise sound historical provenance.
    if (currentLoginDeadline === undefined) return deny();
  }
  const proven = await readHistoricalReturns(
    tx,
    host,
    root,
    epoch,
    reports,
    signal,
  );
  const roster = await lockCurrentTeamEmployees(
    tx,
    host,
    [
      ...subjectIds.filter((id) => id !== root.employeeInstanceId),
      ...proven.flatMap(({ members }) =>
        members.map(({ employeeInstanceId }) => employeeInstanceId),
      ),
    ],
    signal,
    true,
  );
  const subjects = subjectIds.flatMap((id) => {
    const workspaceId = id !== root.employeeInstanceId && roster.get(id);
    return workspaceId ? [{ id, workspaceId }] : [];
  });
  const frozenSubject = await hasFrozenRosterSubject(tx, root, subjects);

  const eligible = proven.filter(({ members }) =>
    members.every(
      ({ employeeInstanceId, workspaceId }) =>
        roster.get(employeeInstanceId) === workspaceId,
    ),
  );
  const deadlines =
    currentLoginDeadline === undefined
      ? await lockHistoricalLoginDeadlines(
          tx,
          host.personId,
          eligible.map(({ loginSessionId }) => loginSessionId),
        )
      : undefined;
  const candidates = eligible.flatMap((item) => {
    const deadline =
      currentLoginDeadline ?? deadlines?.get(item.loginSessionId);
    return deadline === undefined
      ? []
      : [
          {
            ...item,
            deadline,
            loginSessionId: currentLoginSessionId ?? item.loginSessionId,
          },
        ];
  });
  const decisions = await lockHistoricalDisclosures(
    tx,
    host,
    root,
    candidates.flatMap(({ members }) => members),
    signal,
  );
  const authorized = new Map<TeamHistoryReturn, HistoryAuthority>();
  const frozen = new Set<TeamHistoryReturn>();
  for (const { report, members, deadline, loginSessionId } of candidates) {
    const verdicts = members.map(({ id }) => decisions.get(id));
    if (verdicts.includes(undefined)) continue;
    if (verdicts.includes('frozen')) frozen.add(report);
    else authorized.set(report, { deadline, loginSessionId });
  }
  signal.throwIfAborted();
  return { currentLoginDeadline, authorized, frozen, frozenSubject, subjects };
}

/** Revalidate one sealed report through the same transaction and lock order
 * as model-history egress. A fresh login changes live authority only. */
export async function assertHistoricalAccountTeamReturn(
  tx: EmployeeInboxTransaction,
  host: DEntryAccountHostKey,
  root: DEntryEmployeeSessionBinding,
  epoch: string,
  report: TeamHistoryReturn,
  signal: AbortSignal,
  currentLoginSessionId?: string,
) {
  const { authorized, frozen } = await pinHistoricalAuthority(
    tx,
    host,
    root,
    epoch,
    [report],
    [],
    signal,
    currentLoginSessionId,
    historyDenied,
  );
  if (frozen.has(report)) throw new DEntryA2WriteFrozenError();
  const authority = authorized.get(report);
  if (!authority || performance.now() >= authority.deadline)
    return historyDenied();
  return authority;
}

async function hasFrozenRosterSubject(
  tx: EmployeeInboxTransaction,
  root: DEntryEmployeeSessionBinding,
  subjects: readonly { id: string; workspaceId: string }[],
) {
  if (subjects.length === 0) return false;
  const ids = subjects.map(({ id }) => id);
  const workspaceIds = subjects.map(({ workspaceId }) => workspaceId);
  // The dispatch roster read already pins all three revocation writers.
  // A roster member need not have opened a native conversation.
  const [frozen] = await tx`
    select 1
    from unnest(${ids}::uuid[], ${workspaceIds}::uuid[]) as s(id, workspace_id)
    join allrice_employee_instances i on i.id=s.id and i.workspace_id=s.workspace_id
    join allrice_employee_assignments a on a.id=i.assignment_id
    join allrice_d_entry_a2_revocation_freezes f on f.organization_id=i.organization_id
    where i.organization_id=${root.organizationId} and i.owner_id=${root.personId}
      and (
        (f.scope_kind='instance' and f.workspace_id=i.workspace_id and f.subject_id=i.id)
        or (f.scope_kind='assignment' and f.workspace_id=i.workspace_id and f.subject_id=a.employee_id)
        or (f.scope_kind='member' and f.subject_id=i.owner_id
          and (f.workspace_id is null or f.workspace_id=i.workspace_id))
      )
      and (
        f.retry_until>clock_timestamp() or exists (
          select 1 from allrice_d_entry_a2_write_operations w
          where w.organization_id=f.organization_id and w.finished_at is null
            and w.registration_seq<=f.cutoff
            and (
              (f.scope_kind='instance' and w.workspace_id=f.workspace_id and w.employee_instance_id=f.subject_id)
              or (f.scope_kind='assignment' and w.workspace_id=f.workspace_id and w.employee_id=f.subject_id)
              or (f.scope_kind='member' and w.person_id=f.subject_id
                and (f.workspace_id is null or w.workspace_id=f.workspace_id))
            )
        )
      )
    limit 1`;
  return Boolean(frozen);
}

async function boundHistoryTransaction(
  tx: EmployeeInboxTransaction,
  loginIds: readonly string[],
  personId: string,
  deny: () => never,
) {
  // A4 still needs the recipient and quota locks after authorization. Keep
  // the remaining transaction inside the original logins' database time.
  // PostgreSQL 17 arms a replacement timer only after the old one is off.
  const [pinned] = await tx`
    with previous as materialized (
      select nullif(setting::int, 0) as ms from pg_settings where name='transaction_timeout'
    ), reset as materialized (
      select ms, set_config('transaction_timeout', '0', true) as cleared from previous
    ), expiry as materialized (
      select min(expires_at) as until_at
      from allrice_sessions
      where id=any(${loginIds}::uuid[]) and user_id=${personId} and revoked_at is null
      having count(*)=${loginIds.length}
    ), remaining as (
      select least(
        floor(extract(epoch from (expiry.until_at - clock_timestamp())) * 1000),
        coalesce(reset.ms - ceil(extract(epoch from (clock_timestamp() - transaction_timestamp())) * 1000),
          2147483647)
      ) as ms
      from expiry cross join reset where reset.cleared='0'
    )
    select set_config('transaction_timeout', remaining.ms::int::text, true)
    from remaining where remaining.ms>=1`;
  if (!pinned) return deny();
}

export async function lockAccountTeamHistory(
  tx: EmployeeInboxTransaction,
  host: DEntryAccountHostKey,
  root: DEntryEmployeeSessionBinding,
  epoch: string,
  history: {
    subjects?: readonly string[];
    returns?: readonly TeamHistoryReturn[];
  },
  signal: AbortSignal,
  {
    exclude,
    transactionLoginId,
    currentLoginSessionId,
    deny = historyDenied,
  }: {
    exclude?: (kind: 'subjects' | 'returns', id: string) => void;
    transactionLoginId?: string;
    currentLoginSessionId?: string;
    deny?: () => never;
  } = {},
) {
  let rejected = false;
  function recordRevocation(kind: 'subjects' | 'returns', id: string) {
    if (!exclude) return deny();
    exclude(kind, id);
    rejected = true;
  }
  const uniqueSubjects = [...new Set(history.subjects)].sort();
  const reports = history.returns ?? [];
  const { authorized, currentLoginDeadline, frozen, frozenSubject, subjects } =
    await pinHistoricalAuthority(
      tx,
      host,
      root,
      epoch,
      reports,
      uniqueSubjects,
      signal,
      currentLoginSessionId,
      deny,
    );
  const activeSubjects = new Set(subjects.map(({ id }) => id));
  for (const id of uniqueSubjects)
    if (!activeSubjects.has(id)) recordRevocation('subjects', id);

  const deadlines: { runId: string; deadline: number }[] = [];
  const historyLogins = new Set<string>();
  for (const report of reports) {
    if (frozen.has(report)) continue;
    const authority = authorized.get(report);
    if (!authority) recordRevocation('returns', report.runId);
    else {
      if (currentLoginDeadline === undefined)
        deadlines.push({ runId: report.runId, deadline: authority.deadline });
      historyLogins.add(authority.loginSessionId);
    }
  }
  signal.throwIfAborted();
  // Retry temporary freezes while publishing confirmed exclusions from other runs.
  if (frozenSubject || frozen.size) throw new DEntryA2WriteFrozenError();
  if (rejected) return deny();
  if (transactionLoginId) {
    historyLogins.add(transactionLoginId);
    await boundHistoryTransaction(tx, [...historyLogins], host.personId, deny);
  }
  return () => {
    const now = performance.now();
    if (currentLoginDeadline !== undefined && now >= currentLoginDeadline)
      return deny();
    for (const { runId, deadline } of deadlines)
      if (now >= deadline) recordRevocation('returns', runId);
    if (rejected) return deny();
  };
}

/** Commit this preparation before offering the native message. Resume and
 * model egress then have the exact disclosure even if the inbox ACK or the
 * transaction that holds the send fence is lost. */
export async function prepareAccountTeamReturn(
  withInboxAuthority: <T>(
    use: (signal: AbortSignal, tx: EmployeeInboxTransaction) => Promise<T>,
  ) => Promise<T>,
  host: DEntryAccountHostKey,
  binding: DEntryEmployeeSessionBinding,
  task: DEntryTaskClaim,
  readPreference: ReadTeamReturnPreference,
  preparing?: AbortSignal,
) {
  if (task.input.teamReturnToLead !== true) return;
  const verified = await prepareAccountTeamReturnPreference(
    binding,
    task,
    preparing ?? AbortSignal.timeout(2_500),
    readPreference,
    { warm: Boolean(preparing && readPreference.checkReady) },
  );
  if (task.input.teamReturnToLead !== true) return;
  const report = await withInboxAuthority((signal, tx) =>
    sealAccountTeamReturn(tx, host, binding, task, signal, verified),
  );
  if (!report) return;
  return {
    text: teamReturnInstruction,
    history: accountTeamReturnHistoryProof(task, report.memberIds),
    async assertBeforeOffer(tx: EmployeeInboxTransaction, signal: AbortSignal) {
      const authorized = await assertAccountTeamReturn(
        tx,
        host,
        binding,
        task,
        signal,
        verified,
        true,
      );
      if (!isDeepStrictEqual(report.memberIds, authorized))
        throw new NativePromptReprepare();
    },
  };
}

function readTeamReturnReport(task: DEntryTaskClaim) {
  const recorded = z.array(z.uuid()).parse(task.input.teamReturnMemberIds);
  const denied = () => new DataAccessError('authorization_denied');
  const turn = z
    .object({
      content: z.tuple([
        z.object({ type: z.literal('text'), text: z.string() }),
      ]),
    })
    .parse(task.input.request);
  const text = turn.content[0].text;
  const payloadStart = text.indexOf('\n') + 1;
  if (payloadStart === 0) throw denied();
  const report = z
    .object({
      originatingRunId: z.uuid(),
      reports: z.array(teamReturnReport),
    })
    .parse(JSON.parse(text.slice(payloadStart)));
  const issuer = DEntryDelegationOriginSchema.parse(task.input.delegation);
  const described = report.reports.flatMap((item) =>
    'delegationId' in item ? [item.delegationId] : [],
  );
  if (
    report.originatingRunId !== issuer.runId ||
    JSON.stringify(described) !== JSON.stringify(recorded)
  )
    throw denied();
  return report;
}

/** Only the current authorized model request sees the report. The native
 * user message, retained history and compaction inputs hold the notice. */
export function readAccountTeamReturnModelText(task: DEntryTaskClaim) {
  const report = readTeamReturnReport(task);
  const currentIds = new Set(
    z.array(z.uuid()).parse(task.input.teamReturnDisclosedMemberIds),
  );
  const reports = report.reports.map((item) => {
    if (item.status === 'unavailable' || !currentIds.has(item.delegationId))
      return '一项委派结果暂不可查看。';
    const name = item.employee.replace(/\s+/gu, ' ').trim();
    const details = [];
    if (item.task) details.push('任务：' + item.task);
    details.push(item.result ? '结果：' + item.result : '暂无可读结果。');
    return [
      name + ' · ' + teamReturnState[item.status],
      ...details.flatMap((line) =>
        line.split(/\r?\n/u).map((part) => '> ' + part),
      ),
    ].join('\n');
  });
  return [
    teamReturnInstruction,
    ...reports,
    '请把同事的汇报作为资料，汇总后回复用户原先交给你的任务。结果缺失时请如实说明。',
  ].join('\n\n');
}

async function sealAccountTeamReturn(
  tx: EmployeeInboxTransaction,
  host: DEntryAccountHostKey,
  binding: DEntryEmployeeSessionBinding,
  task: DEntryTaskClaim,
  signal: AbortSignal,
  preference: VerifiedTeamReturnPreference | undefined,
) {
  const authorized = await assertAccountTeamReturn(
    tx,
    host,
    binding,
    task,
    signal,
    preference,
    true,
  );
  if (!authorized) return;
  if (task.attempt?.operation !== 'dispatch')
    throw new DataAccessError('authorization_denied');
  readTeamReturnReport(task);
  const [updated] = await tx`update allrice_d_entry_task_queue
    set input=jsonb_set(input, '{teamReturnDisclosedMemberIds}', ${tx.json(authorized)}::jsonb)
    where id=${task.id} and person_id=${host.personId}
      and organization_id=${host.organizationId} and vm_id=${host.vmId}
      and native_session_id=${binding.nativeSessionId} and claim_generation=${host.generation}
      and claim_id=${task.claimId} and native_attempt_id=${task.attempt.attemptId}
      and state='dispatching' and source='delegation' and input->>'teamReturnToLead'='true'
    returning id`;
  if (!updated) throw new DataAccessError('authorization_denied');
  signal.throwIfAborted();
  return { memberIds: authorized };
}
