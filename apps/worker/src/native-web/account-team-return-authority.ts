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
  readDEntryTeamReturns,
  type DEntryTaskClaim,
} from '@allrice/database';
import {
  lockTeamTaskEmployee,
  readTeamTaskPluginGrant,
} from '@allrice/database/team-task-plugin';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import {
  NativePromptReprepare,
  type EmployeeInboxTransaction,
} from './employee-session-authority.js';

export type ReadTeamReturnPreference = (
  nativeSessionId: string,
  grantEpoch: string,
  signal: AbortSignal,
) => Promise<unknown>;

/** Only a committed authority change allows removing a native inbox item. */
export class AccountTeamReturnRevoked extends DataAccessError {
  constructor() {
    super('authorization_denied');
  }
}

export const teamReturnInstruction = '团队任务的结果已返回。';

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
  return (
    (state.enabled && state.revision === revision) ||
    state.legacyRevision === revision
  );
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
  await assertDEntryA2WriteOpen(tx, binding);
  if (
    (await readTeamTaskPluginGrant(tx, binding, true)) !== proof.grantEpoch ||
    !teamReturnPreferenceMatches(
      await readPreference(
        binding.nativeSessionId,
        proof.grantEpoch,
        AbortSignal.any([signal, AbortSignal.timeout(500)]),
      ),
      proof.preferenceRevision,
    )
  )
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
  const authorized = await assertDEntryTeamReturnDisclosures(
    tx,
    host,
    delivery,
    memberIds,
    signal,
    true,
  );
  if (!allowRedaction && authorized.length !== memberIds.length)
    throw new AccountTeamReturnRevoked();
  signal.throwIfAborted();
  return authorized;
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
) {
  const report = await withInboxAuthority((signal, tx) =>
    sealAccountTeamReturn(tx, host, binding, task, signal, readPreference),
  );
  if (!report) return;
  return {
    text: teamReturnInstruction,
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
