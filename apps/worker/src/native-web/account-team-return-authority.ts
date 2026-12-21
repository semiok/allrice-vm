import {
  DEntryDelegationOriginSchema,
  readDEntryAdmittedTeamIntent,
  DEntryTeamReturnAuthorizationSchema,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import {
  assertDEntryA2WriteOpen,
  assertDEntryTeamReturnDisclosures,
  DataAccessError,
  DEntryA2WriteFrozenError,
  lockDEntryTeamEmployees,
  readDEntryTeamReturns,
  readDEntryDelegatedArtifactOffer,
  readDEntryReturnFileProofValidity,
  requireDEntryDelegatedArtifacts,
  pinDEntryHistoricalTeamAuthority,
  type DEntryTaskClaim,
  type DEntryTeamReturn,
} from '@allrice/database';
import {
  lockTeamTaskEmployee,
  readTeamTaskEmployeeVersion,
  matchesDEntryTeamAuthorization,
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
    threadId: z.uuid().optional(),
    result: z.string().nullable(),
    delegatedArtifactIds: z.array(z.uuid()).min(1).optional(),
  }),
  z.object({ status: z.literal('unavailable') }),
]);

export function teamReturnPreferenceMatches(
  raw: unknown,
  revision: number | undefined,
) {
  if (revision === undefined) return false;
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
    readDEntryAdmittedTeamIntent(task.input, binding.nativeSessionId) ||
    DEntryTeamReturnAuthorizationSchema.parse(
      task.input.teamReturnAuthorization,
    ).kind === 'built-in'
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
    readDEntryAdmittedTeamIntent(task.input, binding.nativeSessionId) ||
    DEntryTeamReturnAuthorizationSchema.parse(
      task.input.teamReturnAuthorization,
    ).kind === 'built-in'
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

export async function lockCurrentTeamEmployees(
  tx: EmployeeInboxTransaction,
  host: DEntryAccountHostKey,
  employeeInstanceIds: readonly string[],
  signal: AbortSignal,
  allowPartial = false,
): Promise<Map<string, string>> {
  const employees = await lockDEntryTeamEmployees(
    tx,
    host,
    employeeInstanceIds,
    signal,
    allowPartial,
  );
  return new Map(
    [...employees].map(([id, { workspaceId }]) => [id, workspaceId]),
  );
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
  pinFileSources?: (assertCurrent: () => void) => void,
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
      proof.kind === 'built-in' ||
      !admitted.enabled ||
      admitted.grantEpoch !== proof.grantEpoch ||
      admitted.preferenceRevision !== proof.preferenceRevision
    )
      throw denied();
  } else if (proof.kind !== 'built-in') {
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
    !(await matchesDEntryTeamAuthorization(tx, binding, proof, true))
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
    !isDeepStrictEqual(delivery.authorization, proof)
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
  const reportText = (
    task.input.request as
      | {
          content?: { text?: string }[];
        }
      | undefined
  )?.content?.[0]?.text;
  const reports =
    // r1-exempt(own-text): The Host writes this fixed marker when it seals a Team return.
    !allowRedaction && reportText?.startsWith(teamReturnInstruction + '\n')
      ? readTeamReturnReport(task).reports
      : undefined;
  const pinsRecipient = reports?.some(
    (item) => 'delegationId' in item && item.delegatedArtifactIds?.length,
  );
  // Freeze writers can lock each member's own deployment independently
  // from the lead, task and thread. Pin all members in deterministic sorted order.
  const lockedEmployees = await lockCurrentTeamEmployees(
    tx,
    host,
    [
      ...selectedMembers.map((member) => member.employeeInstanceId),
      ...(pinsRecipient ? [binding.employeeInstanceId] : []),
    ],
    signal,
    allowRedaction,
  );
  const eligible = selectedMembers.flatMap((member) =>
    lockedEmployees.get(member.employeeInstanceId) === member.workspaceId
      ? [member.id]
      : [],
  );
  const currentMembers = await assertDEntryTeamReturnDisclosures(
    tx,
    host,
    delivery,
    eligible,
    signal,
    true,
  );
  const currentIds = new Set(currentMembers);
  const fileDeadlines = new Map(
    (
      await readDEntryReturnFileProofValidity(
        tx,
        binding,
        [
          ...new Set(
            selectedMembers.flatMap((member) =>
              currentIds.has(member.id)
                ? (member.returnFileProofIds ?? [])
                : [],
            ),
          ),
        ],
        true,
      )
    ).map(({ id, deadline }) => [id, deadline]),
  );
  const now = Date.now();
  let fileDeadline = Infinity;
  const authorized = currentMembers.filter((id) => {
    const deadline = Math.min(
      ...(membersById.get(id)?.returnFileProofIds ?? []).map(
        (proof) => fileDeadlines.get(proof) ?? -Infinity,
      ),
    );
    if (now >= deadline) return false;
    fileDeadline = Math.min(fileDeadline, deadline);
    return true;
  });
  if (!allowRedaction && authorized.length !== memberIds.length)
    throw new AccountTeamReturnRevoked();
  if (reports) {
    const allowed = new Set(authorized);
    const ids = reports.flatMap((report) =>
      'delegationId' in report && allowed.has(report.delegationId)
        ? (report.delegatedArtifactIds ?? [])
        : [],
    );
    if (ids.length) {
      const artifacts = await requireDEntryDelegatedArtifacts(
        tx,
        binding,
        ids,
        {
          loginSessionId: delivery.loginSessionId,
          lock: true,
          signal,
          pinnedEmployees: new Map(
            [...lockedEmployees].map(([id, workspaceId]) => [
              id,
              { workspaceId },
            ]),
          ),
        },
      ).catch((error: unknown) => {
        if (
          error instanceof DataAccessError &&
          error.code === 'authorization_denied'
        )
          throw new AccountTeamReturnRevoked();
        throw error;
      });
      const byId = new Map(
        artifacts.map(({ reference, evidence, returnTaskId }) => [
          reference.id,
          { evidence, returnTaskId },
        ]),
      );
      for (const { deadline } of artifacts)
        fileDeadline = Math.min(fileDeadline, deadline);
      for (const report of reports) {
        if (!('delegationId' in report) || !allowed.has(report.delegationId))
          continue;
        for (const id of report.delegatedArtifactIds ?? []) {
          const source = byId.get(id);
          if (
            !source ||
            source.returnTaskId !== task.id ||
            source.evidence.issuerRunId !== delivery.runId ||
            source.evidence.memberTaskId !== report.delegationId
          )
            throw new AccountTeamReturnRevoked();
        }
      }
    }
  }
  const assertFileSources = () => {
    if (Date.now() >= fileDeadline) throw new AccountTeamReturnRevoked();
  };
  assertFileSources();
  if (fileDeadline !== Infinity) pinFileSources?.(assertFileSources);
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
    ...(proof.preferenceRevision !== undefined && {
      preferenceRevision: proof.preferenceRevision,
    }),
    memberIds,
  };
}

const historyDenied = (): never => {
  throw new DataAccessError('authorization_denied');
};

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
  const { authorized, frozen } = await pinDEntryHistoricalTeamAuthority(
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

async function boundHistoryTransaction(
  tx: EmployeeInboxTransaction,
  loginIds: readonly string[],
  personId: string,
  deny: () => never,
) {
  // A4 still needs the recipient and quota locks after authorization. Keep
  // the remaining transaction inside the original logins' database time.
  // PostgreSQL 17 arms a replacement timer only after the old one is off.
  const started = performance.now();
  const [pinned] = await tx<{ remaining_ms: number }[]>`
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
    select remaining.ms::float8 as remaining_ms,
      set_config('transaction_timeout', remaining.ms::int::text, true)
    from remaining where remaining.ms>=1`;
  if (!pinned) return deny();
  return started + pinned.remaining_ms;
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
    pinnedLoginDeadline,
    deny = historyDenied,
  }: {
    exclude?: (kind: 'subjects' | 'returns', id: string) => void;
    transactionLoginId?: string;
    currentLoginSessionId?: string;
    pinnedLoginDeadline?: number;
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
    await pinDEntryHistoricalTeamAuthority(
      tx,
      host,
      root,
      epoch,
      reports,
      uniqueSubjects,
      signal,
      currentLoginSessionId,
      deny,
      pinnedLoginDeadline,
    );
  const activeSubjects = new Set(subjects.map(({ id }) => id));
  for (const id of uniqueSubjects)
    if (!activeSubjects.has(id)) recordRevocation('subjects', id);

  const deadlines: { runId: string; deadline: number; fileDeadline: number }[] =
    [];
  const historyLogins = new Set<string>();
  for (const report of reports) {
    if (frozen.has(report)) continue;
    const authority = authorized.get(report);
    if (!authority) recordRevocation('returns', report.runId);
    else {
      deadlines.push({
        runId: report.runId,
        deadline:
          currentLoginDeadline === undefined ? authority.deadline : Infinity,
        fileDeadline: authority.fileDeadline,
      });
      historyLogins.add(authority.loginSessionId);
    }
  }
  signal.throwIfAborted();
  // Retry temporary freezes while publishing confirmed exclusions from other runs.
  if (frozenSubject || frozen.size) throw new DEntryA2WriteFrozenError();
  if (rejected) return deny();
  let transactionDeadline: number | undefined;
  if (transactionLoginId) {
    historyLogins.add(transactionLoginId);
    transactionDeadline = await boundHistoryTransaction(
      tx,
      [...historyLogins],
      host.personId,
      deny,
    );
  }
  const assertCurrent = () => {
    const now = performance.now();
    const wallTime = Date.now();
    if (transactionDeadline !== undefined && now >= transactionDeadline)
      return deny();
    if (currentLoginDeadline !== undefined && now >= currentLoginDeadline)
      return deny();
    for (const { runId, deadline, fileDeadline } of deadlines)
      if (now >= deadline || wallTime >= fileDeadline)
        recordRevocation('returns', runId);
    if (rejected) return deny();
  };
  return Object.assign(assertCurrent, {
    fileProofIds: [
      ...new Set(
        [...authorized.values()].flatMap(({ fileProofIds }) => fileProofIds),
      ),
    ].sort(),
  });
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
    if (item.delegatedArtifactIds?.length)
      details.push(
        '交付物只读引用（需要正文时，把引用 ID 传给 workspace.document.read 的 objectId；新建成果时不要把引用用作父版本）：' +
          item.delegatedArtifactIds.join('、'),
      );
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
  const report = readTeamReturnReport(task);
  const disclosed = new Set(authorized);
  const ids = report.reports.flatMap((member) =>
    'delegationId' in member && disclosed.has(member.delegationId)
      ? (member.delegatedArtifactIds ?? [])
      : [],
  );
  const artifacts = ids.length
    ? await readDEntryDelegatedArtifactOffer(
        tx,
        binding,
        ids,
        {
          taskId: task.id,
          claimId: task.claimId,
          generation: host.generation,
          attemptId: task.attempt.attemptId,
          memberIds: authorized,
        },
        { loginSessionId: task.loginSessionId ?? undefined, signal },
      )
    : [];
  const current = new Map(
    artifacts.map(({ reference, evidence }) => [
      reference.id,
      evidence.memberTaskId,
    ]),
  );
  const reports = report.reports.map((member) => {
    if (!('delegationId' in member) || !member.delegatedArtifactIds)
      return member;
    const { delegatedArtifactIds, ...details } = member;
    const visible = delegatedArtifactIds.filter(
      (id) =>
        disclosed.has(member.delegationId) &&
        current.get(id) === member.delegationId,
    );
    return {
      ...details,
      ...(visible.length && { delegatedArtifactIds: visible }),
    };
  });
  const reportText = isDeepStrictEqual(reports, report.reports)
    ? undefined
    : teamReturnInstruction + '\n' + JSON.stringify({ ...report, reports });
  const sealed = tx`jsonb_set(input, '{teamReturnDisclosedMemberIds}', ${tx.json(authorized)}::jsonb)`;
  const [updated] = await tx`update allrice_d_entry_task_queue
    set input=${
      reportText
        ? tx`jsonb_set(${sealed}, '{request,content,0,text}', to_jsonb(${reportText}::text))`
        : sealed
    }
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
