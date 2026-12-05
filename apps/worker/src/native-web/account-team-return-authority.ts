import {
  DEntryDelegationOriginSchema,
  DEntryTeamReturnAuthorizationSchema,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import {
  assertDEntryA2WriteOpen,
  assertDEntryTeamReturnDisclosures,
  DataAccessError,
  DEntryA2WriteFrozenError,
  EmployeeInstanceError,
  dEntryTeamReturnContext,
  dEntryTeamReturnRequestId,
  readCurrentPersonVmWakeEmployee,
  readDEntryLoginDispatchDeadline,
  readDEntryTeamReturns,
  type DEntryTaskClaim,
  type DEntryTeamReturn,
} from '@allrice/database';
import {
  lockTeamTaskEmployee,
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
  if (task.input.teamReturnToLead !== true || !readPreference?.checkReady)
    return;
  const { grantEpoch } = DEntryTeamReturnAuthorizationSchema.parse(
    task.input.teamReturnAuthorization,
  );
  const preparing = AbortSignal.any([signal, AbortSignal.timeout(2_500)]);
  preparing.throwIfAborted();
  await readPreference(binding.nativeSessionId, grantEpoch, preparing);
  preparing.throwIfAborted();
}

/** Check the original preference under the caller's existing Host fence.
 * The same proof governs inbox delivery, native resume and the first model write. */
export async function assertAccountTeamReturn(
  tx: EmployeeInboxTransaction,
  host: DEntryAccountHostKey,
  binding: DEntryEmployeeSessionBinding,
  task: DEntryTaskClaim,
  signal: AbortSignal,
  readPreference?: ReadTeamReturnPreference,
  allowRedaction = false,
) {
  if (task.input.teamReturnToLead !== true) return;
  const denied = () => new DataAccessError('authorization_denied');
  if (!readPreference) throw denied();
  const proof = DEntryTeamReturnAuthorizationSchema.parse(
    task.input.teamReturnAuthorization,
  );
  await tx`set local lock_timeout = '500ms'`;
  await tx`set local statement_timeout = '1500ms'`;
  if (!(await lockTeamTaskEmployee(tx, binding)))
    throw new NativePromptReprepare();
  await assertDEntryA2WriteOpen(tx, binding, { pinRoot: true, signal });
  if ((await readTeamTaskPluginGrant(tx, binding, true)) !== proof.grantEpoch)
    throw new AccountTeamReturnRevoked();
  const checking = AbortSignal.any([signal, AbortSignal.timeout(500)]);
  const preference = await (readPreference.checkReady ?? readPreference)(
    binding.nativeSessionId,
    proof.grantEpoch,
    checking,
  );
  checking.throwIfAborted();
  if (preference === null) throw new NativePromptReprepare();
  if (!teamReturnPreferenceMatches(preference, proof.preferenceRevision))
    throw new AccountTeamReturnRevoked();

  const issuer = DEntryDelegationOriginSchema.parse(task.input.delegation);
  const [delivery] = await readDEntryTeamReturns(tx, host, issuer.runId);
  if (
    !delivery ||
    delivery.nativeSessionId !== task.nativeSessionId ||
    delivery.loginSessionId !== task.loginSessionId ||
    delivery.authorization.grantEpoch !== proof.grantEpoch ||
    delivery.authorization.preferenceRevision !== proof.preferenceRevision
  )
    throw denied();
  const reported = allowRedaction
    ? task.input.teamReturnMemberIds
    : (task.input.teamReturnDisclosedMemberIds ??
      task.input.teamReturnMemberIds);
  const memberIds = z.array(z.uuid()).parse(reported);
  const eligible: string[] = [];
  for (const id of memberIds) {
    signal.throwIfAborted();
    const member = delivery.members.find((candidate) => candidate.id === id);
    if (
      !member ||
      !isDeepStrictEqual(member.authorization, delivery.authorization)
    )
      throw denied();
    // Freeze writers can lock each member's own deployment independently
    // from the lead, task and thread. Keep that authority pinned to first write.
    const current = await readCurrentPersonVmWakeEmployee(
      tx,
      host,
      member.employeeInstanceId,
      'dispatch',
    );
    if (current?.workspaceId === member.workspaceId) eligible.push(id);
  }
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

/** Revalidate the members actually sealed on one accepted historical report
 * under the caller's first-write transaction, without reading other results. */
export async function assertHistoricalAccountTeamReturn(
  tx: EmployeeInboxTransaction,
  host: DEntryAccountHostKey,
  root: DEntryEmployeeSessionBinding,
  epoch: string,
  { runId, preferenceRevision, memberIds }: TeamHistoryReturn,
  signal: AbortSignal,
) {
  const denied = () => new DataAccessError('authorization_denied');
  const [receipt] = await tx<
    {
      loginSessionId: string;
      authorization: unknown;
      disclosed: unknown;
    }[]
  >`
    select report.login_session_id as "loginSessionId",
      report.input->'teamReturnAuthorization' as authorization,
      report.input->'teamReturnDisclosedMemberIds' as disclosed
    from allrice_d_entry_task_queue report
    join allrice_d_entry_task_queue lead on lead.id=${runId}
      and lead.person_id=report.person_id and lead.organization_id=report.organization_id
      and lead.vm_id=report.vm_id and lead.login_session_id=report.login_session_id
      and lead.workspace_id=report.workspace_id and lead.employee_instance_id=report.employee_instance_id
      and lead.thread_id=report.thread_id and lead.native_session_id=report.native_session_id
    where report.person_id=${host.personId} and report.organization_id=${host.organizationId}
      and report.vm_id=${host.vmId} and report.workspace_id=${root.workspaceId}
      and report.employee_instance_id=${root.employeeInstanceId}
      and report.thread_id=${root.threadId} and report.native_session_id=${root.nativeSessionId}
      and report.request_id=${dEntryTeamReturnRequestId(runId)}
      and report.source='delegation' and report.input->>'teamReturnToLead'='true'
      and report.native_message_id is not null
      and lead.source='prompt' and lead.native_message_id is not null
      and lead.state in ('succeeded','failed') and lead.input->>'teamReturnDismissed' is distinct from 'true'
    for share of report,lead nowait`;
  const authorization = DEntryTeamReturnAuthorizationSchema.safeParse(
    receipt?.authorization,
  );
  const disclosed = z.array(z.uuid()).safeParse(receipt?.disclosed);
  const supplied = new Set(memberIds);
  if (
    !receipt ||
    !authorization.success ||
    !disclosed.success ||
    authorization.data.grantEpoch !== epoch ||
    authorization.data.preferenceRevision !== preferenceRevision ||
    supplied.size !== disclosed.data.length ||
    disclosed.data.some((id) => !supplied.has(id))
  )
    throw denied();
  signal.throwIfAborted();
  const members = memberIds.length
    ? await tx<Omit<DEntryTeamReturn['members'][number], 'description'>[]>`
    select id, workspace_id as "workspaceId", employee_instance_id as "employeeInstanceId",
      thread_id as "threadId", native_session_id as "nativeSessionId", state,
      input->'teamReturnAuthorization' as authorization
    from allrice_d_entry_task_queue
    where id=any(${memberIds}::uuid[]) and person_id=${host.personId}
      and organization_id=${host.organizationId} and vm_id=${host.vmId}
      and login_session_id=${receipt.loginSessionId}
      and source='delegation' and state in ('succeeded','failed','cancelled')
      and input->'delegation'->>'runId'=${runId}
      and input->'delegation'->>'nativeSessionId'=${root.nativeSessionId}
    order by employee_instance_id, id`
    : [];
  // Pin the roster, deployments and membership before checking A2 freezes.
  // Their revocation writers acquire those rows before publishing a freeze.
  if (members.length !== memberIds.length) throw denied();
  for (const member of members) {
    signal.throwIfAborted();
    const current = await readCurrentPersonVmWakeEmployee(
      tx,
      host,
      member.employeeInstanceId,
      'dispatch',
    );
    if (current?.workspaceId !== member.workspaceId) throw denied();
  }
  const delivery: DEntryTeamReturn = {
    runId,
    workspaceId: root.workspaceId,
    employeeInstanceId: root.employeeInstanceId,
    threadId: root.threadId,
    nativeSessionId: root.nativeSessionId,
    loginSessionId: receipt.loginSessionId,
    authorization: authorization.data,
    members: members.map((member) => ({ ...member, description: null })),
  };
  const deadline = await readDEntryLoginDispatchDeadline(
    tx,
    dEntryTeamReturnContext(host, delivery),
  );
  await assertDEntryTeamReturnDisclosures(
    tx,
    host,
    delivery,
    memberIds,
    signal,
  );
  return { deadline, loginSessionId: receipt.loginSessionId };
}

async function assertRosterSubjectWriteOpen(
  tx: EmployeeInboxTransaction,
  root: DEntryEmployeeSessionBinding,
  id: string,
  workspaceId: string,
) {
  // The dispatch roster read already pins all three revocation writers.
  // A roster member need not have opened a native conversation.
  const [frozen] = await tx`
    select 1
    from allrice_employee_instances i
    join allrice_employee_assignments a on a.id=i.assignment_id
    join allrice_d_entry_a2_revocation_freezes f on f.organization_id=i.organization_id
    where i.id=${id} and i.workspace_id=${workspaceId}
      and i.organization_id=${root.organizationId} and i.owner_id=${root.personId}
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
  if (frozen) throw new DEntryA2WriteFrozenError();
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
    deny = (): never => {
      throw new DataAccessError('authorization_denied');
    },
  }: {
    exclude?: (kind: 'subjects' | 'returns', id: string) => void;
    transactionLoginId?: string;
    deny?: () => never;
  } = {},
) {
  let rejected = false;
  function recordRevocation(kind: 'subjects' | 'returns', id: string) {
    if (!exclude) return deny();
    exclude(kind, id);
    rejected = true;
  }
  for (const id of [...new Set(history.subjects)].sort()) {
    signal.throwIfAborted();
    const employee =
      id !== root.employeeInstanceId &&
      (await readCurrentPersonVmWakeEmployee(tx, host, id, 'dispatch'));
    if (employee)
      await assertRosterSubjectWriteOpen(tx, root, id, employee.workspaceId);
    else recordRevocation('subjects', id);
  }
  const deadlines: { runId: string; deadline: number }[] = [];
  const historyLogins = new Set<string>();
  for (const report of history.returns ?? []) {
    signal.throwIfAborted();
    try {
      const { deadline, loginSessionId } =
        await assertHistoricalAccountTeamReturn(
          tx,
          host,
          root,
          epoch,
          report,
          signal,
        );
      deadlines.push({ runId: report.runId, deadline });
      historyLogins.add(loginSessionId);
    } catch (error) {
      if (
        (error instanceof DataAccessError &&
          !(error instanceof DEntryA2WriteFrozenError) &&
          (error.code === 'authorization_denied' ||
            error.code === 'not_found')) ||
        (error instanceof EmployeeInstanceError &&
          error.code === 'instance_archived')
      )
        recordRevocation('returns', report.runId);
      else throw error;
    }
  }
  signal.throwIfAborted();
  if (rejected) return deny();
  if (transactionLoginId) {
    historyLogins.add(transactionLoginId);
    await boundHistoryTransaction(tx, [...historyLogins], host.personId, deny);
  }
  return () => {
    const now = performance.now();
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
  if (preparing)
    await warmAccountTeamReturnPreference(
      binding,
      task,
      preparing,
      readPreference,
    );
  const report = await withInboxAuthority((signal, tx) =>
    sealAccountTeamReturn(tx, host, binding, task, signal, readPreference),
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
        readPreference,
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
  readPreference: ReadTeamReturnPreference,
) {
  const authorized = await assertAccountTeamReturn(
    tx,
    host,
    binding,
    task,
    signal,
    readPreference,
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
