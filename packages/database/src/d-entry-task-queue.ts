import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Sql, TransactionSql } from 'postgres';
import {
  D_ENTRY_DEFAULT_ACTIVE_TASK_LIMIT,
  DEntryDelegationOriginSchema,
  DEntryGoalCloseReceiptSchema,
  DEntryGoalModelReceiptSchema,
  DEntryGoalMutationReceiptSchema,
  DEntryGoalMutationSchema,
  DEntryGoalRoundReceiptSchema,
  DEntryGoalScopeSchema,
  DEntryTaskActiveLimitSchema,
  DEntryTaskEnqueueSchema,
  DEntryTaskQueueCursorSchema,
  DEntryTaskQueueViewSchema,
  DEntryTeamReturnAuthorizationSchema,
  UuidSchema,
  type DEntryAccountHostKey,
  sameDEntryAccountHost,
  type DEntryEmployeeSessionAddress,
  type DEntryEmployeeSessionBinding,
  type DEntryGoalCloseReceipt,
  type DEntryGoalModelReceipt,
  type DEntryGoalMutation,
  type DEntryGoalMutationReceipt,
  type DEntryGoalRoundReceipt,
  type DEntryGoalScope,
  type DEntryTaskEnqueue,
  type DEntryTaskQueueState,
  type DEntryTaskSource,
  type RequestContext,
} from '@allrice/contracts';
import type { PersonVmBinding } from '@allrice/person-vm';
import {
  readCurrentPersonVmWakeEmployee,
  readPersonVmWakeRoster,
} from './capabilities/person-vm-scheduled-wake.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { getDatabase } from './core/client.ts';
import {
  assertDEntryA2WriteOpen,
  DEntryA2WriteFrozenError,
  hasUnfinishedDEntryA2Writes,
  hasUnfinishedDEntryTaskWrites,
} from './d-entry-a2-write-revocation.ts';
import {
  assertDEntryAccountHostWriter,
  DEntryAccountHostLeaseBusy,
} from './d-entry-account-host.ts';
import { hasUnsettledDEntryRootEffects } from './d-entry-business-authority.ts';
import { assertDEntryCutoverAdmission } from './d-entry-account-cutover.ts';
import { readDEntryEmployeeSessionOrigin } from './d-entry-employee-session.ts';
import {
  appendsGoalRound,
  closedGoalEvidence,
  goalEvidence,
  goalPauseIntent,
  goalRetirement,
  matchesGoalMutation,
  newGoalEvidence,
  sameGoalScope,
  splitGoalAttempt,
  type DEntryGoalPauseIntent,
  type GoalEvidence,
} from './d-entry-goal-evidence.ts';
import { DataAccessError } from './data.ts';
import { accountBrandMediaRoot } from './brand-media/account-root.ts';
import { requireDEntryDelegationIssuer } from './d-entry-delegation.ts';
import {
  dEntryTeamReturnContext,
  dEntryTeamReturnRequestId,
  readDEntryTeamReturns,
  type DEntryTeamReturn,
} from './d-entry-team-returns.ts';
import {
  EmployeeInstanceError,
  getEmployeeInstance,
} from './employees/employee-instances.ts';
import {
  lockTeamTaskEmployee,
  readTeamTaskPluginGrant,
  TeamTaskPluginConflict,
} from './team-task-plugin.ts';

export {
  dEntryGoalRoundFromModelReceipt,
  dEntryGoalRunId,
  type DEntryGoalPauseIntent,
} from './d-entry-goal-evidence.ts';

type Source = DEntryTaskSource;
type Row = {
  id: string;
  position: string;
  person_id: string;
  organization_id: string;
  workspace_id: string;
  employee_instance_id: string;
  thread_id: string;
  vm_id: string;
  native_session_id: string;
  source: Source;
  request_id: string;
  login_session_id: string | null;
  input: DEntryTaskEnqueue['input'];
  state: DEntryTaskQueueState;
  claim_id: string | null;
  claim_instance_id: string | null;
  claim_epoch: string | null;
  claim_generation: string | null;
  native_attempt_id: string | null;
  native_operation: 'dispatch' | 'resume' | null;
  native_instance_id: string | null;
  native_epoch: string | null;
  native_generation: string | null;
  checkpoint: DEntryTaskCheckpoint | null;
  native_receipt_id: string | null;
  native_message_id: string | null;
  native_cursor: string | null;
  no_acceptance_retryable: boolean | null;
  no_acceptance_receipt: string | null;
  enqueued_at: Date;
};

const active = [
  'reserved',
  'dispatching',
  'running',
  'recovering',
  'uncertain',
] as const;
type Active = (typeof active)[number];

type Ticket = Readonly<{ id: string; claimId: string }>;
export type DEntryQueuedNativeAttempt = Readonly<{
  attemptId: string;
  operation: 'dispatch' | 'resume';
  instanceId: string;
  leaseEpoch: number;
  generation: string;
  receiptId: string | null;
  messageId: string | null;
  cursor: number | null;
}>;
export type DEntryTaskCheckpoint = Readonly<{
  checkpointId: string;
  source: DEntryQueuedNativeAttempt;
  evidenceId: string;
}>;
export type DEntryTaskHost = PersonVmBinding & Readonly<{ generation: string }>;

export type DEntryTaskExecutionTransition = Readonly<{
  source: Source;
  executionId: string;
  nativeSessionId: string;
  previousGeneration: string;
  previousState: DEntryTaskQueueState;
  previousAttempt: DEntryQueuedNativeAttempt | null;
  priorNoAcceptance: boolean;
  notAcceptedReceiptId: string | null;
  acceptance: DEntryTaskNativeAcceptance | null;
  state: DEntryTaskQueueState;
  attempt: DEntryQueuedNativeAttempt | null;
  checkpoint: DEntryTaskCheckpoint | null;
}>;

/** This adapter uses A3's exact writer. advance records the execution fence
 * in that same transaction using only evidence already held by the caller. */
export interface DEntryTaskHostWriter {
  tx: TransactionSql;
  touch(): void;
  advance(transition: DEntryTaskExecutionTransition): Promise<void>;
}

export interface DEntryTaskHostAuthority {
  withEvidenceWriter<T>(
    host: DEntryTaskHost,
    operation: (tx: TransactionSql) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  withWriter<T>(
    host: DEntryTaskHost,
    operation: (writer: DEntryTaskHostWriter) => Promise<T>,
    assertCommit?: () => void,
  ): Promise<T>;
}

export type DEntryTaskNativeAcceptance = Readonly<{
  receiptId: string;
  messageId: string;
  cursor: number;
}>;

export type DEntryTaskScheduleTurn = Readonly<{
  turn: number;
  messages: readonly (DEntryTaskNativeAcceptance & {
    readonly scheduleIds: readonly string[];
  })[];
}>;

export type DEntryTaskNoAcceptance = Readonly<{
  retryable: boolean;
  receiptId: string | null;
}>;

/** The original Goal activation remains the owner even after Host rollover. */
export type DEntryGoalActivation = Readonly<{
  scope: DEntryGoalScope;
  requestId: string;
  request: DEntryGoalMutation;
  state: DEntryTaskQueueState;
  mutation: DEntryGoalMutationReceipt | null;
  rounds: readonly DEntryGoalRoundReceipt[];
  pause: DEntryGoalPauseIntent | null;
}>;
export type DEntryGoalSettlement = 'settled' | 'pending' | 'unverified';

export type DEntryTaskClaim = Ticket &
  DEntryEmployeeSessionAddress &
  Readonly<{
    workspaceId: string;
    employeeInstanceId: string;
    threadId: string;
    source: Source;
    requestId: string;
    loginSessionId: string | null;
    input: DEntryTaskEnqueue['input'];
    state: Active;
    generation: string;
    attempt: DEntryQueuedNativeAttempt | null;
    noAcceptance: DEntryTaskNoAcceptance | null;
    checkpoint: DEntryTaskCheckpoint | null;
  }>;

/** Only an ordinary dispatch still owned by its original Host can settle
 * independently of a browser PTY. Adoption changes the claim, not the attempt. */
export function isCurrentDEntryInboxDispatch(
  host: DEntryTaskHost,
  task: DEntryTaskClaim,
): boolean {
  return (
    (task.source === 'prompt' || task.source === 'delegation') &&
    task.state === 'running' &&
    task.generation === host.generation &&
    task.attempt?.operation === 'dispatch' &&
    sameDEntryAccountHost(host, { ...task, ...task.attempt })
  );
}

function deny(): never {
  throw new DataAccessError('authorization_denied');
}

function nativeAttempt(row: Row): DEntryQueuedNativeAttempt | null {
  if (!row.native_attempt_id) return null;
  return {
    attemptId: row.native_attempt_id,
    operation: row.native_operation!,
    instanceId: row.native_instance_id!,
    leaseEpoch: Number(row.native_epoch),
    generation: row.native_generation!,
    receiptId: row.native_receipt_id,
    messageId: row.native_message_id,
    cursor: row.native_cursor === null ? null : Number(row.native_cursor),
  };
}

function advance(
  writer: DEntryTaskHostWriter,
  previous: Row,
  row: Row,
  notAcceptedReceiptId: string | null = null,
  acceptance: DEntryTaskNativeAcceptance | null = null,
) {
  return writer.advance({
    source: row.source,
    executionId: row.id,
    nativeSessionId: row.native_session_id,
    previousGeneration: previous.claim_generation!,
    previousState: previous.state,
    previousAttempt: nativeAttempt(previous),
    priorNoAcceptance: previous.no_acceptance_retryable !== null,
    notAcceptedReceiptId,
    acceptance,
    state: row.state,
    attempt: nativeAttempt(row),
    checkpoint: row.checkpoint,
  });
}

export function assertDEntryTaskNativeAcceptance(
  acceptance: DEntryTaskNativeAcceptance,
) {
  if (
    typeof acceptance.receiptId !== 'string' ||
    !acceptance.receiptId ||
    acceptance.receiptId.length > 256 ||
    typeof acceptance.messageId !== 'string' ||
    !acceptance.messageId ||
    acceptance.messageId.length > 256 ||
    !Number.isSafeInteger(acceptance.cursor) ||
    acceptance.cursor < 0
  )
    throw Error('D_ENTRY_TASK_INVALID_RECEIPT');
}

function assertScheduleTurn(proof: DEntryTaskScheduleTurn, cursor: number) {
  if (
    !Number.isSafeInteger(proof.turn) ||
    proof.turn < 1 ||
    !proof.messages.length ||
    proof.messages.length > 64
  )
    return deny();
  const ids = new Set<string>();
  for (const message of proof.messages) {
    assertDEntryTaskNativeAcceptance(message);
    if (
      ids.has(message.messageId) ||
      message.cursor > cursor ||
      !/^[a-f0-9]{64}$/.test(message.receiptId) ||
      !message.scheduleIds.length ||
      new Set(message.scheduleIds).size !== message.scheduleIds.length ||
      message.scheduleIds.some((id) => !id || id.length > 256)
    )
      return deny();
    ids.add(message.messageId);
  }
  return [...ids];
}

/** Each accepted schedule shares the existing A4 root slot. The original
 * step ledger prevents a receipt from moving to a different task or turn. */
async function assertModelScheduleReceipts(
  tx: TransactionSql,
  root: Row,
  schedule: DEntryTaskScheduleTurn,
  ids: string[],
) {
  const first = schedule.messages[0]!;
  if (
    root.source === 'schedule'
      ? root.native_message_id !== first.messageId ||
        root.native_receipt_id !== first.receiptId ||
        Number(root.native_cursor) !== first.cursor
      : ids.includes(root.native_message_id!)
  )
    return deny();
  const [claimedElsewhere] = await tx`select id from allrice_d_entry_task_queue
    where person_id=${root.person_id} and organization_id=${root.organization_id}
      and id<>${root.id} and (native_message_id=any(${ids}::text[])
        or (source='schedule' and request_id=any(${ids}::text[])))
    limit 1 for share`;
  if (claimedElsewhere) return deny();
  const [recordedElsewhere] = await tx`select e.id
    from allrice_run_events e join allrice_runs r on r.id=e.run_id
    cross join lateral jsonb_array_elements(e.payload->'accountScheduleContributors') recorded(receipt)
    join jsonb_array_elements(${tx.json(schedule.messages)}) wanted(receipt)
      on wanted.receipt->>'messageId'=recorded.receipt->>'messageId'
    where e.organization_id=${root.organization_id} and r.owner_id=${root.person_id}
      and e.event_type='step.started' and e.payload->'scheduledMessageIds' ?| ${ids}::text[]
      and (e.run_id<>${root.id} or e.payload->>'accountScheduleTurn' is distinct from ${String(schedule.turn)}
        or recorded.receipt<>wanted.receipt)
    limit 1`;
  if (recordedElsewhere) return deny();
}

function claim(row: Row): DEntryTaskClaim {
  if (!row.claim_id || !active.some((state) => state === row.state))
    throw Error('D_ENTRY_TASK_QUEUE_INVALID_CLAIM');
  return {
    id: row.id,
    personId: row.person_id,
    organizationId: row.organization_id,
    vmId: row.vm_id,
    nativeSessionId: row.native_session_id,
    workspaceId: row.workspace_id,
    employeeInstanceId: row.employee_instance_id,
    threadId: row.thread_id,
    source: row.source,
    requestId: row.request_id,
    loginSessionId: row.login_session_id,
    input: row.input,
    state: row.state as Active,
    claimId: row.claim_id,
    generation: row.claim_generation!,
    attempt: nativeAttempt(row),
    noAcceptance:
      row.no_acceptance_retryable === null
        ? null
        : {
            retryable: row.no_acceptance_retryable,
            receiptId: row.no_acceptance_receipt,
          },
    checkpoint: row.checkpoint,
  };
}

async function lockQuota(tx: TransactionSql, personId: string) {
  const [row] = await tx<{ active_limit: number }[]>`select active_limit
    from allrice_d_entry_task_quotas where person_id=${personId} for update`;
  return row?.active_limit ?? null;
}

// After replacement, an unarmed old-VM reservation in this organization
// can never write. Keep the record for the eventual Goal owner to reconcile.
function countsAgainstQuota(tx: TransactionSql, host: DEntryTaskHost) {
  return tx`not (source='goal' and state='reserved'
    and native_attempt_id is null and native_message_id is null and checkpoint is null
    and organization_id=${host.organizationId} and vm_id<>${host.vmId})`;
}

async function currentStopLease(
  tx: TransactionSql,
  host: DEntryTaskHost,
  ownerToken: string,
) {
  const [row] = await tx`select vm_id from person_virtual_machines
    where person_id=${host.personId} and organization_id=${host.organizationId}
      and vm_id=${host.vmId} and instance_id=${host.instanceId}
      and lease_epoch=${host.leaseEpoch} and phase='running'
      and disk_retained and lease_owner=${ownerToken} and lease_expires_at>clock_timestamp() for share`;
  return Boolean(row);
}

function visible(tx: TransactionSql, context: RequestContext) {
  return tx`q.source<>'goal' and not (q.input ? 'brandMediaAi')
    and q.person_id=${context.actor.id} and q.organization_id=${context.organizationId}
    and (${context.workspaceId}::uuid is null or q.workspace_id=${context.workspaceId})
    and exists (select 1 from allrice_memberships m
      where m.user_id=q.person_id and m.organization_id=q.organization_id and m.active
        and (m.workspace_id is null or m.workspace_id=q.workspace_id))
    and exists (select 1 from allrice_workspaces w
      join allrice_employee_instances e on e.workspace_id=w.id and e.organization_id=w.organization_id
      join allrice_employee_assignments a on a.id=e.assignment_id and a.active
      join allrice_employees employee on employee.id=a.employee_id and employee.status='active'
      join allrice_chat_sessions s on s.employee_instance_id=e.id and s.workspace_id=w.id
      where w.id=q.workspace_id and w.organization_id=q.organization_id and w.archived_at is null
        and e.id=q.employee_instance_id and e.owner_id=q.person_id and e.archived_at is null
        and not exists(select 1 from allrice_platform_employee_tenant_assignments withdrawn
          where withdrawn.organization_id=a.organization_id and withdrawn.workspace_id=a.workspace_id
            and withdrawn.tenant_employee_id=a.employee_id and not withdrawn.active)
        and s.id=q.thread_id and s.organization_id=q.organization_id and s.owner_id=q.person_id
        and s.archived_at is null and s.visibility='private' and s.execution_generation='4.0')`;
}

/** Schedule callers provide the A5 transactional check of the exact occurrence.
 * No browser claims, guessed login sessions or native side effects in this callback. */
export type AuthorizeQueuedSchedule = (
  tx: TransactionSql,
  binding: DEntryEmployeeSessionBinding,
  requestId: string,
) => Promise<void>;

export async function assertDEntryTeamReturnDisclosures(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  delivery: DEntryTeamReturn,
  disclosedMemberIds: readonly string[],
  signal: AbortSignal,
  allowRedaction = false,
) {
  const context = dEntryTeamReturnContext(host, delivery);
  const authorized: string[] = [];
  const workspaces = new Set<string>();
  for (const id of disclosedMemberIds) {
    signal.throwIfAborted();
    const member = delivery.members.find((candidate) => candidate.id === id);
    if (
      !member ||
      !isDeepStrictEqual(member.authorization, delivery.authorization)
    )
      return deny();
    try {
      const scope = { ...context, workspaceId: member.workspaceId };
      if (!workspaces.has(member.workspaceId)) {
        if (!(await readContentPrincipal(scope, tx, true))?.writable) deny();
        workspaces.add(member.workspaceId);
      }
      signal.throwIfAborted();
      await getEmployeeInstance(scope, member.employeeInstanceId, tx);
      signal.throwIfAborted();
      const origin = await readDEntryEmployeeSessionOrigin(
        { ...host, nativeSessionId: member.nativeSessionId },
        tx,
      );
      if (
        !origin ||
        origin.binding.threadId !== member.threadId ||
        origin.binding.workspaceId !== member.workspaceId ||
        origin.binding.employeeInstanceId !== member.employeeInstanceId ||
        origin.binding.parentNativeSessionId !== null
      )
        deny();
      await assertDEntryA2WriteOpen(tx, origin.binding);
      signal.throwIfAborted();
      const [thread] = await tx`select t.id from allrice_chat_sessions t
      join allrice_employee_instances e on e.id=t.employee_instance_id and e.archived_at is null
      join allrice_employee_assignments a on a.id=e.assignment_id and a.active
      where t.id=${member.threadId} and t.organization_id=${host.organizationId}
        and t.workspace_id=${member.workspaceId} and t.owner_id=${host.personId}
        and t.employee_instance_id=${member.employeeInstanceId}
        and t.archived_at is null and t.visibility='private' and t.execution_generation='4.0'
      for share of t,e,a`;
      if (!thread) deny();
      authorized.push(id);
    } catch (error) {
      if (
        !allowRedaction ||
        error instanceof DEntryA2WriteFrozenError ||
        !(
          (error instanceof DataAccessError &&
            ['authorization_denied', 'not_found'].includes(error.code)) ||
          (error instanceof EmployeeInstanceError &&
            error.code === 'instance_archived')
        )
      )
        throw error;
    }
  }
  return authorized;
}

/** Exact account inbox acceptance and execution fence in the caller transaction. */
export async function readLockedDEntryTaskModelAdmission(
  tx: Sql | TransactionSql,
  host: DEntryTaskHost,
  binding: DEntryEmployeeSessionBinding,
  source: Exclude<Source, 'goal'>,
  messageId: string,
  cursor: number,
) {
  const [row] = await tx<Row[]>`select q.* from allrice_d_entry_task_queue q
    join allrice_d_entry_account_execution_fences f
      on f.person_id=q.person_id and f.organization_id=q.organization_id
      and f.execution_id=q.id and f.generation=q.claim_generation
      and f.vm_id=q.vm_id and f.native_session_id=q.native_session_id
      and f.message_id=q.native_message_id and f.cursor=q.native_cursor
    where q.person_id=${host.personId} and q.organization_id=${host.organizationId}
      and q.vm_id=${host.vmId} and q.workspace_id=${binding.workspaceId}
      and q.employee_instance_id=${binding.employeeInstanceId}
      and q.thread_id=${binding.threadId} and q.native_session_id=${binding.nativeSessionId}
      and q.claim_generation=${host.generation} and q.claim_epoch=${host.leaseEpoch}
      and q.claim_instance_id=${host.instanceId} and q.native_generation=${host.generation}
      and q.native_epoch=${host.leaseEpoch} and q.native_instance_id=${host.instanceId}
      and q.state='running' and q.source=${source} and q.native_receipt_id is not null
      and q.native_message_id=${messageId} and q.native_cursor<=${cursor}
      and f.stage in ('accepted','streaming') and f.superseded_by is null
      for share of q,f`;
  if (row?.input.teamReturnToLead === true) {
    const proof = DEntryTeamReturnAuthorizationSchema.safeParse(
      row.input.teamReturnAuthorization,
    );
    if (
      !proof.success ||
      (await readTeamTaskPluginGrant(tx, binding)) !== proof.data.grantEpoch
    )
      return null;
  }
  return row ?? null;
}

function goalScope(row: Row) {
  if (row.source !== 'goal' || row.native_operation !== 'dispatch') return null;
  const scope = DEntryGoalScopeSchema.safeParse({
    host: {
      personId: row.person_id,
      organizationId: row.organization_id,
      vmId: row.vm_id,
      instanceId: row.native_instance_id,
      leaseEpoch: Number(row.native_epoch),
      generation: row.native_generation,
    },
    nativeSessionId: row.native_session_id,
    employeeInstanceId: row.employee_instance_id,
    loginSessionId: row.login_session_id,
    executionId: row.id,
    attemptId: row.native_attempt_id,
  });
  return scope.data ?? null;
}

function goalActivation(row: Row): DEntryGoalActivation | null {
  const scope = goalScope(row);
  const evidence = goalEvidence.safeParse(row.input.goal).data;
  return scope && evidence
    ? {
        scope,
        requestId: row.request_id,
        request: evidence.request,
        state: row.state,
        mutation: evidence.mutation,
        rounds: evidence.rounds,
        pause:
          evidence.pause && sameGoalScope(evidence.pause.scope, scope)
            ? evidence.pause
            : null,
      }
    : null;
}

function exactGoalScope(tx: TransactionSql, scope: DEntryGoalScope) {
  const { host } = scope;
  return tx`q.id=${scope.executionId} and q.source='goal'
    and q.person_id=${host.personId} and q.organization_id=${host.organizationId}
    and q.vm_id=${host.vmId} and q.native_session_id=${scope.nativeSessionId}
    and q.employee_instance_id=${scope.employeeInstanceId} and q.login_session_id=${scope.loginSessionId}
    and q.native_attempt_id=${scope.attemptId} and q.native_operation='dispatch'
    and q.native_instance_id=${host.instanceId} and q.native_epoch=${host.leaseEpoch}
    and q.native_generation=${host.generation}`;
}

function exactGoalClaim(tx: TransactionSql, scope: DEntryGoalScope) {
  return tx`q.claim_id=${scope.attemptId} and q.claim_generation=${scope.host.generation}
    and q.claim_instance_id=${scope.host.instanceId} and q.claim_epoch=${scope.host.leaseEpoch}`;
}

async function lockGoal(tx: TransactionSql, scope: DEntryGoalScope) {
  const [row] = await tx<Row[]>`select q.* from allrice_d_entry_task_queue q
    where ${exactGoalScope(tx, scope)} and ${exactGoalClaim(tx, scope)}
      and q.state in ${tx(active)} for update`;
  return row ?? null;
}

async function writeGoalEvidence(
  tx: TransactionSql,
  id: string,
  evidence: GoalEvidence,
) {
  await tx`update allrice_d_entry_task_queue
    set input=jsonb_set(input, '{goal}', ${tx.json(evidence)}), updated_at=clock_timestamp()
    where id=${id}`;
}

async function assertGoalLogin(
  tx: TransactionSql,
  host: DEntryTaskHost,
  binding: DEntryEmployeeSessionBinding,
  loginSessionId: string,
) {
  if (
    binding.parentNativeSessionId !== null ||
    binding.personId !== host.personId ||
    binding.organizationId !== host.organizationId ||
    binding.vmId !== host.vmId
  )
    return deny();
  await tx`set local lock_timeout = '500ms'`;
  await tx`set local statement_timeout = '1500ms'`;
  const context = {
    actor: { type: 'user', id: host.personId } as const,
    organizationId: host.organizationId,
    workspaceId: binding.workspaceId,
    sessionId: loginSessionId,
  };
  if (!(await readContentPrincipal(context, tx, true))?.writable) return deny();
  const employee = await readCurrentPersonVmWakeEmployee(
    tx,
    host,
    binding.employeeInstanceId,
  );
  if (
    employee?.workspaceId !== binding.workspaceId ||
    !(await readPersonVmWakeRoster(tx, host, [employee], 'dispatch'))
  )
    return deny();
  const [thread] = await tx`select id from allrice_chat_sessions
    where id=${binding.threadId} and organization_id=${binding.organizationId}
      and workspace_id=${binding.workspaceId} and owner_id=${binding.personId}
      and employee_instance_id=${binding.employeeInstanceId}
      and archived_at is null and visibility='private' and execution_generation='4.0'
    for share`;
  if (!thread) return deny();
  await assertDEntryA2WriteOpen(tx, binding);
}

function hasGoalFirstAcceptance(row: Row, evidence: GoalEvidence) {
  const first = evidence.rounds[0];
  return (
    row.native_receipt_id === (first?.receiptId ?? null) &&
    row.native_message_id === (first?.messageId ?? null) &&
    (row.native_cursor === null ? null : Number(row.native_cursor)) ===
      (first?.cursor ?? null)
  );
}

async function readGoalModelRow(
  tx: TransactionSql,
  host: DEntryTaskHost,
  binding: DEntryEmployeeSessionBinding,
  receipt: DEntryGoalModelReceipt,
  lockForRecord = false,
) {
  const { scope } = receipt;
  if (
    !sameDEntryAccountHost(host, scope.host) ||
    binding.parentNativeSessionId !== null ||
    binding.personId !== host.personId ||
    binding.organizationId !== host.organizationId ||
    binding.vmId !== host.vmId ||
    scope.nativeSessionId !== binding.nativeSessionId ||
    scope.employeeInstanceId !== binding.employeeInstanceId ||
    receipt.nativeAttemptCursor < receipt.cursor
  )
    return null;
  const [row] = await tx<Row[]>`select q.* from allrice_d_entry_task_queue q
    join allrice_d_entry_account_execution_fences f
      on f.person_id=q.person_id and f.organization_id=q.organization_id
      and f.execution_id=q.id and f.vm_id=q.vm_id and f.native_session_id=q.native_session_id
      and f.generation=q.claim_generation and f.message_id=q.native_message_id and f.cursor=q.native_cursor
    join allrice_d_entry_account_hosts h
      on h.person_id=q.person_id and h.organization_id=q.organization_id
      and h.vm_id=q.vm_id and h.generation=q.claim_generation
      and h.instance_id=q.claim_instance_id and h.lease_epoch=q.claim_epoch
    where ${exactGoalScope(tx, scope)} and ${exactGoalClaim(tx, scope)}
      and q.workspace_id=${binding.workspaceId} and q.thread_id=${binding.threadId}
      and q.state='running' and f.stage in ('accepted','streaming') and f.superseded_by is null
      and h.phase='running' and h.job_id=${receipt.nativeInstanceId}
    ${lockForRecord ? tx`for update of q for share of f,h` : tx`for share of q,f,h`}`;
  const evidence = row && goalEvidence.safeParse(row.input.goal).data;
  if (
    !row ||
    !evidence ||
    evidence.close ||
    !hasGoalFirstAcceptance(row, evidence)
  )
    return null;
  const { round, attempt } = splitGoalAttempt(receipt);
  if (!isDeepStrictEqual(evidence.rounds.at(-1), round)) return null;
  const recorded = evidence.modelAttempts.find(
    (entry) => entry.nativeAttemptId === attempt.nativeAttemptId,
  );
  if (recorded ? !isDeepStrictEqual(recorded, attempt) : !lockForRecord)
    return null;
  await assertGoalLogin(tx, host, binding, scope.loginSessionId);
  return { row, evidence, attempt, recorded };
}

/** Match the durable receipt for this exact native attempt in the A5 transaction. */
export async function readLockedDEntryGoalModelAdmission(
  tx: TransactionSql,
  host: DEntryTaskHost,
  binding: DEntryEmployeeSessionBinding,
  proof: DEntryGoalModelReceipt,
  requireCutover = false,
) {
  const receipt = DEntryGoalModelReceiptSchema.parse(proof);
  await assertDEntryAccountHostWriter(tx, host, requireCutover);
  const current = await readGoalModelRow(tx, host, binding, receipt);
  return current ? claim(current.row) : null;
}

async function currentGoal(
  tx: TransactionSql,
  host: DEntryTaskHost,
  scope: DEntryGoalScope,
) {
  if (!sameDEntryAccountHost(host, scope.host)) return null;
  const row = await lockGoal(tx, scope);
  if (!row || (row.state !== 'dispatching' && row.state !== 'running'))
    return null;
  const evidence = goalEvidence.safeParse(row.input.goal).data;
  if (!evidence || evidence.close || !hasGoalFirstAcceptance(row, evidence))
    return null;
  const [fence] =
    await tx`select execution_id from allrice_d_entry_account_execution_fences
    where person_id=${host.personId} and organization_id=${host.organizationId}
      and vm_id=${host.vmId} and generation=${host.generation}
      and execution_id=${scope.executionId} and native_session_id=${scope.nativeSessionId}
      and superseded_by is null
      and stage in ${tx(row.state === 'dispatching' ? ['dispatching'] : ['accepted', 'streaming'])}
      and message_id is not distinct from ${row.native_message_id}
      and cursor is not distinct from ${row.native_cursor}::bigint
    for share`;
  if (!fence) return null;
  await assertGoalRowLogin(tx, host, scope, row);
  return { row, evidence };
}

async function assertGoalRowLogin(
  tx: TransactionSql,
  host: DEntryTaskHost,
  scope: DEntryGoalScope,
  row: Row,
) {
  const origin = await readDEntryEmployeeSessionOrigin(
    { ...host, nativeSessionId: scope.nativeSessionId },
    tx,
  );
  if (
    !origin ||
    origin.binding.workspaceId !== row.workspace_id ||
    origin.binding.employeeInstanceId !== row.employee_instance_id ||
    origin.binding.threadId !== row.thread_id
  )
    return deny();
  await assertGoalLogin(tx, host, origin.binding, scope.loginSessionId);
}

function hasGoalRetirement(row: Row, scope: DEntryGoalScope) {
  const proof = goalRetirement.safeParse(row.input.retired).data;
  return Boolean(
    proof &&
    proof.generation === scope.host.generation &&
    proof.vmId === scope.host.vmId &&
    proof.instanceId === scope.host.instanceId &&
    proof.leaseEpoch === scope.host.leaseEpoch,
  );
}

/** The current writer can retire the original fence with positive scope-bound
 * evidence. The claim and native attempt never move to the successor. */
async function settleGoalEvidence(
  tx: TransactionSql,
  host: DEntryTaskHost,
  row: Row,
  scope: DEntryGoalScope,
  evidence: GoalEvidence | null,
): Promise<Exclude<DEntryGoalSettlement, 'unverified'> | null> {
  const first = evidence?.rounds[0];
  const root = {
    ...scope.host,
    nativeSessionId: row.native_session_id,
    workspaceId: row.workspace_id,
    threadId: row.thread_id,
  };
  const release =
    !(await hasUnsettledDEntryRootEffects(tx, root)) &&
    !(await hasUnfinishedDEntryA2Writes(scope.host, tx));
  const receiptId = first?.receiptId ?? row.native_receipt_id;
  const messageId = first?.messageId ?? row.native_message_id;
  const cursor = first?.cursor ?? row.native_cursor;
  const oldGeneration = scope.host.generation !== host.generation;
  const [fence] = await tx`update allrice_d_entry_account_execution_fences
    set stage=${release ? 'finished' : 'effect-unknown'},
      message_id=${messageId}, cursor=${cursor}
      ${
        release && oldGeneration
          ? tx`, recovery='finished', recovery_generation=${host.generation}, recovery_cursor=null`
          : tx``
      }
    where person_id=${root.personId} and organization_id=${root.organizationId}
      and vm_id=${root.vmId} and native_session_id=${root.nativeSessionId}
      and execution_id=${scope.executionId} and generation=${scope.host.generation}
      and superseded_by is null and stage in ('dispatching','accepted','streaming','effect-unknown')
      and message_id is not distinct from ${row.native_message_id}
      and cursor is not distinct from ${row.native_cursor}::bigint
    returning execution_id`;
  if (!fence) {
    // A purged A1 root cascades the original A3 fence. Its exact retired
    // address can account for the absence when positive Goal close also exists.
    const [purged] =
      await tx`select 1 from allrice_d_entry_retired_session_addresses a
      where a.person_id=${root.personId} and a.organization_id=${root.organizationId}
        and a.vm_id=${root.vmId} and a.native_session_id=${root.nativeSessionId}
        and a.workspace_id=${root.workspaceId} and a.employee_instance_id=${row.employee_instance_id}
        and not exists (select 1 from allrice_d_entry_account_execution_fences
          where person_id=a.person_id and execution_id=${scope.executionId})
        and not exists (select 1 from allrice_d_entry_employee_sessions
          where vm_id=a.vm_id and native_session_id=a.native_session_id)`;
    if (!purged) return null;
  }
  const outcome = evidence?.close?.completion ? 'succeeded' : 'failed';
  await tx`update allrice_d_entry_task_queue set state=${release ? outcome : 'uncertain'},
    ${
      release
        ? tx`claim_id=null, claim_generation=null, claim_epoch=null, claim_instance_id=null,
        no_acceptance_retryable=null, no_acceptance_receipt=null,`
        : tx``
    }
    ${evidence ? tx`input=jsonb_set(input, '{goal}', ${tx.json(evidence)}),` : tx``}
    native_receipt_id=${receiptId}, native_message_id=${messageId}, native_cursor=${cursor},
    updated_at=clock_timestamp()
    where id=${scope.executionId}`;
  return release ? 'settled' : 'pending';
}

export function createDEntryTaskQueue(
  db = getDatabase(),
  authority?: DEntryTaskHostAuthority,
  options: { requireCutover?: boolean } = {},
) {
  async function transaction<T>(fn: (tx: TransactionSql) => Promise<T>) {
    const { value } = await db.begin(async (tx) => ({
      value: await fn(tx),
    }));
    return value;
  }

  async function hostTransaction<T>(
    host: DEntryTaskHost,
    fn: (writer: DEntryTaskHostWriter, limit: number) => Promise<T>,
    options?: { assertCommit?: () => void; reportLeaseBusy?: true },
  ) {
    if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
    try {
      return await authority.withWriter(
        host,
        async (writer) => {
          const limit = await lockQuota(writer.tx, host.personId);
          if (limit === null) return null;
          const result = await fn(writer, limit);
          if (result) writer.touch();
          return result;
        },
        options?.assertCommit,
      );
    } catch (error) {
      if (
        options?.reportLeaseBusy &&
        error instanceof DEntryAccountHostLeaseBusy
      )
        throw error;
      if (
        error instanceof Error &&
        error.message === 'D_ENTRY_ACCOUNT_HOST_FENCE'
      )
        return null;
      throw error;
    }
  }

  async function enqueue(
    address: DEntryEmployeeSessionAddress,
    submitted: DEntryTaskEnqueue,
    source: Exclude<Source, 'goal'>,
    authorize: (
      tx: TransactionSql,
      binding: DEntryEmployeeSessionBinding,
      requestId: string,
    ) => Promise<string | null>,
    signal: AbortSignal,
    teamReturnHost?: DEntryTaskHost,
  ) {
    signal.throwIfAborted();
    const input = DEntryTaskEnqueueSchema.parse(submitted);
    return transaction(async (tx) => {
      if (options.requireCutover)
        await assertDEntryCutoverAdmission(tx, 'account');
      const origin = await readDEntryEmployeeSessionOrigin(address, tx);
      if (!origin || origin.binding.parentNativeSessionId !== null)
        return deny();
      const binding = origin.binding;
      const login = await authorize(tx, binding, input.requestId);
      // Ordered against publication of the physical idle-stop owner. A task
      // that commits first is seen by the stop guard. A later submit retries
      // the same request after the lifecycle owner leaves.
      const [vm] = await tx<{ lease_owner: string | null }[]>`select lease_owner
        from person_virtual_machines where person_id=${binding.personId}
          and organization_id=${binding.organizationId} and vm_id=${binding.vmId}
          and disk_retained and phase<>'deleted' for share`;
      if (!vm) return deny();
      if (vm.lease_owner !== null) throw Error('D_ENTRY_TASK_VM_TRANSITION');
      const [available] = await tx`select s.id from allrice_chat_sessions s
        join allrice_employee_instances e on e.id=s.employee_instance_id
        where s.id=${binding.threadId} and s.organization_id=${binding.organizationId}
          and s.workspace_id=${binding.workspaceId} and s.owner_id=${binding.personId}
          and s.employee_instance_id=${binding.employeeInstanceId} and s.archived_at is null
          and s.visibility='private' and s.execution_generation='4.0' and e.archived_at is null
          and ${source === 'prompt' && input.input.brandMediaAi !== undefined}
            = ${accountBrandMediaRoot(tx)}
        for share of s,e`;
      if (!available) return deny();
      await tx`insert into allrice_d_entry_task_quotas(person_id)
        values (${binding.personId}) on conflict (person_id) do nothing`;
      // Allocate a cursor within the account; a queue reader cannot infer
      // submissions in unrelated accounts from gaps in a global sequence.
      const [quota] = await tx<
        { next_position: string }[]
      >`update allrice_d_entry_task_quotas
        set next_position=next_position+1 where person_id=${binding.personId} returning next_position`;
      if (!quota) return deny();
      if (source === 'delegation') {
        const issuer = DEntryDelegationOriginSchema.parse(
          input.input.delegation,
        );
        const [conflict] = await tx`select id from allrice_d_entry_task_queue
          where person_id=${binding.personId} and organization_id=${binding.organizationId}
            and source='delegation' and input->'delegation'->>'runId'=${issuer.runId}
            and input->'delegation'->>'callId'=${issuer.callId} and request_id<>${input.requestId}`;
        if (conflict) throw Error('D_ENTRY_TASK_REQUEST_CONFLICT');
      }

      // Member, Session and quota contention precede the Host fence.
      // Do not wait on a Host writer already holding the usual lock order.
      if (teamReturnHost)
        await assertDEntryAccountHostWriter(tx, teamReturnHost, false, true);
      signal.throwIfAborted();
      const [inserted] = await tx<
        { id: string; state: DEntryTaskQueueState }[]
      >`
        insert into allrice_d_entry_task_queue
          (person_id,position,dispatch_position,organization_id,workspace_id,employee_instance_id,thread_id,vm_id,native_session_id,
           source,request_id,login_session_id,input)
        values (${binding.personId},${quota.next_position},${quota.next_position},${binding.organizationId},${binding.workspaceId},
          ${binding.employeeInstanceId},${binding.threadId},${binding.vmId},${binding.nativeSessionId},
          ${source},${input.requestId},${login},${tx.json(input.input)})
        on conflict (person_id,organization_id,source,request_id) do nothing
        returning id,state`;
      if (inserted) return inserted;
      const [prior] = await tx<{ id: string; state: DEntryTaskQueueState }[]>`
        select id,state from allrice_d_entry_task_queue where person_id=${binding.personId}
          and organization_id=${binding.organizationId} and source=${source} and request_id=${input.requestId}
          and vm_id=${binding.vmId} and native_session_id=${binding.nativeSessionId}
          and ${
            source === 'delegation'
              ? tx`((input - 'nativeDispatchScopeId' - 'teamReturnAuthorization' - 'teamReturnDisclosedMemberIds') #- '{delegation,callId}') =
                ((${tx.json(input.input)}::jsonb - 'teamReturnAuthorization') #- '{delegation,callId}')`
              : source === 'prompt'
                ? tx`input - 'teamReturnDismissed' = ${tx.json(input.input)}::jsonb`
                : tx`input=${tx.json(input.input)}`
          }`;
      if (!prior) throw Error('D_ENTRY_TASK_REQUEST_CONFLICT');
      return prior;
    });
  }

  function change(
    host: DEntryTaskHost,
    ticket: DEntryTaskClaim,
    from: readonly Active[],
    to: DEntryTaskQueueState,
    options: {
      arm?: DEntryQueuedNativeAttempt['operation'];
      resetAttempt?: true;
      receiptId?: string;
      checkpoint?: DEntryTaskCheckpoint;
      acceptance?: DEntryTaskNativeAcceptance;
      missingAcceptance?: true;
      delegationAcceptance?: true;
      notAcceptedReceiptId?: string;
      clearCheckpoint?: true;
      matchAttemptOnly?: true;
      confirmExternalEffects?: true;
      postpone?: true;
    } = {},
  ) {
    return hostTransaction(host, async (writer) => {
      const { tx } = writer;
      const release = !active.some((state) => state === to);
      const [previous] = await tx<
        Row[]
      >`select * from allrice_d_entry_task_queue
        where id=${ticket.id} and person_id=${host.personId} and organization_id=${host.organizationId}
          and vm_id=${host.vmId} and claim_instance_id=${host.instanceId} and claim_epoch=${host.leaseEpoch}
          and claim_generation=${host.generation} and state in ${tx(from)}
          and source<>'goal'
          ${options.matchAttemptOnly ? tx`` : tx`and claim_id=${ticket.claimId}`}
          and native_attempt_id is not distinct from ${ticket.attempt?.attemptId ?? null}::uuid
          ${options.missingAcceptance ? tx`and native_message_id is null` : tx``}
        for update`;
      if (!previous) return null;
      // Delegation recovers its original receipt under its own witness checks.
      // The ordinary prompt path still requires a current dispatch attempt.
      if (
        options.delegationAcceptance &&
        (previous.source !== 'delegation' ||
          previous.no_acceptance_retryable !== null)
      )
        return null;
      if (
        previous.state === 'uncertain' &&
        to === 'running' &&
        !options.delegationAcceptance &&
        (previous.source !== 'prompt' ||
          previous.native_operation !== 'dispatch' ||
          previous.native_generation !== host.generation ||
          previous.native_instance_id !== host.instanceId ||
          Number(previous.native_epoch) !== host.leaseEpoch ||
          previous.native_message_id !== null ||
          previous.no_acceptance_retryable !== null)
      )
        return null;
      if (options.confirmExternalEffects) {
        const current = claim(previous);
        // A witnessed rejection before the inbox could accept this input
        // owns no namespace work. Preserve the existing failure settlement
        // even while the same Session independently has an open page PTY.
        const rejectedBeforeAcceptance =
          to === 'failed' &&
          !options.acceptance &&
          previous.native_message_id === null &&
          current.noAcceptance?.retryable === false &&
          current.noAcceptance.receiptId === options.receiptId;
        if (
          (await hasUnsettledDEntryRootEffects(
            tx,
            current,
            to === 'succeeded' &&
              (previous.source === 'prompt' ||
                previous.source === 'delegation') &&
              previous.state === 'running',
          )) ||
          (!rejectedBeforeAcceptance &&
            (await hasUnfinishedDEntryTaskWrites(
              tx,
              host,
              current,
              isCurrentDEntryInboxDispatch(host, current),
            )))
        )
          return null;
      }
      if (
        options.acceptance &&
        previous.native_message_id &&
        (previous.native_message_id !== options.acceptance.messageId ||
          Number(previous.native_cursor) > options.acceptance.cursor)
      )
        throw Error('D_ENTRY_TASK_RECEIPT_MISMATCH');
      const [priority] = options.postpone
        ? await tx<{ next_position: string }[]>`
        update allrice_d_entry_task_quotas set next_position=next_position+1
        where person_id=${host.personId} returning next_position`
        : [];
      const [row] = await tx<Row[]>`
        update allrice_d_entry_task_queue set
          ${
            options.arm
              ? tx`native_attempt_id=claim_id,native_instance_id=claim_instance_id,
                native_epoch=claim_epoch,native_generation=claim_generation,
                native_operation=${options.arm},native_receipt_id=null,native_message_id=null,native_cursor=null,`
              : options.resetAttempt
                ? tx`native_attempt_id=null,native_instance_id=null,native_epoch=null,native_generation=null,native_operation=null,native_receipt_id=null,native_message_id=null,native_cursor=null,`
                : options.receiptId !== undefined
                  ? tx`native_receipt_id=${options.receiptId},`
                  : tx``
          }
          ${
            options.acceptance
              ? tx`native_message_id=${options.acceptance.messageId},native_cursor=${options.acceptance.cursor},`
              : tx``
          }
          ${
            options.arm === 'dispatch' && previous.source === 'delegation'
              ? tx`input=jsonb_set(input,'{nativeDispatchScopeId}',to_jsonb(claim_id::text)),`
              : tx``
          }
          ${
            options.arm || options.acceptance || release
              ? tx`no_acceptance_retryable=null,no_acceptance_receipt=null,`
              : tx``
          }
          ${release ? tx`claim_id=null,claim_instance_id=null,claim_epoch=null,claim_generation=null,` : tx``}
          ${
            options.checkpoint
              ? tx`checkpoint=${tx.json(options.checkpoint)},`
              : options.clearCheckpoint || options.resetAttempt
                ? tx`checkpoint=null,`
                : tx``
          }
          ${priority ? tx`dispatch_position=${priority.next_position},eligible_at=clock_timestamp()+interval '1 second',` : tx``}
          state=${to}, updated_at=clock_timestamp()
        where id=${previous.id}
        returning *`;
      if (!row) throw Error('D_ENTRY_TASK_QUEUE_LOST_TRANSITION');
      await advance(
        writer,
        previous,
        row,
        options.notAcceptedReceiptId,
        options.acceptance,
      );
      return row;
    });
  }

  return {
    /** Commit exactly one A4 slot and its A3 fence before the Guest can mutate. */
    async reserveGoal(
      host: DEntryTaskHost,
      context: RequestContext,
      address: DEntryEmployeeSessionAddress,
      submitted: { requestId: string; mutation: DEntryGoalMutation },
      signal: AbortSignal,
    ): Promise<DEntryGoalActivation | null> {
      if (
        !authority ||
        !context.sessionId ||
        context.actor.type !== 'user' ||
        context.actor.id !== host.personId ||
        context.organizationId !== host.organizationId ||
        address.personId !== host.personId ||
        address.organizationId !== host.organizationId ||
        address.vmId !== host.vmId
      )
        return deny();
      const loginSessionId = context.sessionId;
      const { requestId } = DEntryTaskEnqueueSchema.parse({
        requestId: submitted.requestId,
        input: {},
      });
      const mutation = DEntryGoalMutationSchema.parse(submitted.mutation);
      signal.throwIfAborted();
      return authority.withWriter(host, async (writer) => {
        const { tx } = writer;
        if (options.requireCutover)
          await assertDEntryCutoverAdmission(tx, 'account');
        const origin = await readDEntryEmployeeSessionOrigin(address, tx);
        if (
          !origin ||
          (context.workspaceId !== null &&
            context.workspaceId !== origin.binding.workspaceId)
        )
          return deny();
        const { binding } = origin;
        await assertGoalLogin(tx, host, binding, loginSessionId);
        await tx`insert into allrice_d_entry_task_quotas(person_id)
          values (${host.personId}) on conflict (person_id) do nothing`;
        const limit = await lockQuota(tx, host.personId);
        const [capacity] = await tx<{ used: number; busy: boolean }[]>`
          select count(*) filter (where state in ${tx(active)})::int as used,
            coalesce(bool_or(vm_id=${host.vmId}
              and native_session_id=${binding.nativeSessionId}), false) as busy
          from allrice_d_entry_task_queue
          where person_id=${host.personId} and ${countsAgainstQuota(tx, host)}
            and (state in ${tx(active)} or (state='queued' and (source<>'goal'
              or native_attempt_id is not null or native_message_id is not null or checkpoint is not null)))`;
        if (
          limit === null ||
          !capacity ||
          capacity.used >= limit ||
          capacity.busy
        )
          return null;
        // A repeated request may observe the old activation, but it cannot arm
        // a second mutation, even after its original activation has finished.
        const [duplicate] = await tx`select id from allrice_d_entry_task_queue
          where person_id=${host.personId} and organization_id=${host.organizationId}
            and source='goal' and request_id=${requestId}`;
        if (duplicate) return null;
        const [quota] = await tx<{ next_position: string }[]>`
          update allrice_d_entry_task_quotas set next_position=next_position+1
          where person_id=${host.personId} returning next_position`;
        if (!quota) return deny();
        const id = randomUUID();
        signal.throwIfAborted();
        const [row] = await tx<Row[]>`insert into allrice_d_entry_task_queue
          (person_id,position,dispatch_position,organization_id,workspace_id,employee_instance_id,thread_id,
           vm_id,native_session_id,source,request_id,login_session_id,input,state,
           claim_id,claim_instance_id,claim_epoch,claim_generation,native_attempt_id,
           native_operation,native_instance_id,native_epoch,native_generation)
          values (${host.personId},${quota.next_position},${quota.next_position},
            ${host.organizationId},${binding.workspaceId},${binding.employeeInstanceId},
            ${binding.threadId},${host.vmId},${binding.nativeSessionId},'goal',
            ${requestId},${loginSessionId},${tx.json({ goal: newGoalEvidence(mutation) })},'dispatching',
            ${id},${host.instanceId},${host.leaseEpoch},${host.generation},
            ${id},'dispatch',${host.instanceId},${host.leaseEpoch},${host.generation})
          returning *`;
        const activation = row && goalActivation(row);
        if (!activation) throw Error('D_ENTRY_TASK_QUEUE_LOST_TRANSITION');
        await advance(writer, { ...row, state: 'reserved' }, row);
        signal.throwIfAborted();
        writer.touch();
        return activation;
      });
    },

    /** Recheck the original login before issuing its single-use native permit. */
    async assertGoalActivationCurrent(
      host: DEntryTaskHost,
      activation: DEntryGoalActivation,
      signal: AbortSignal,
    ) {
      signal.throwIfAborted();
      const allowed = await hostTransaction(host, async ({ tx }) => {
        const current = await currentGoal(tx, host, activation.scope);
        signal.throwIfAborted();
        return (
          current?.row.state === 'dispatching' && !current.evidence.mutation
        );
      });
      if (!allowed) return deny();
    },

    async readGoalActivationCurrent(
      host: DEntryTaskHost,
      activation: DEntryGoalActivation,
      signal: AbortSignal,
    ) {
      if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
      signal.throwIfAborted();
      try {
        const current = await authority.withWriter(host, ({ tx }) =>
          currentGoal(tx, host, activation.scope),
        );
        signal.throwIfAborted();
        return Boolean(current);
      } catch (error) {
        // A temporary physical lease is no evidence that the Goal was revoked.
        // Let the observer leave this activation alone until its next read.
        if (error instanceof DEntryAccountHostLeaseBusy) throw error;
        if (
          (error instanceof Error &&
            error.message === 'D_ENTRY_ACCOUNT_HOST_FENCE') ||
          (error instanceof DataAccessError &&
            error.code === 'authorization_denied')
        )
          return false;
        throw error;
      }
    },

    async recordGoalMutation(
      host: DEntryTaskHost,
      activation: DEntryGoalActivation,
      proof: DEntryGoalMutationReceipt,
      signal?: AbortSignal,
    ) {
      const receipt = DEntryGoalMutationReceiptSchema.parse(proof);
      if (
        !sameGoalScope(receipt.scope, activation.scope) ||
        !sameDEntryAccountHost(host, receipt.scope.host)
      )
        return false;
      signal?.throwIfAborted();
      return Boolean(
        await hostTransaction(
          host,
          async ({ tx }) => {
            // A mutation may have committed immediately before the login was
            // revoked. This receipt alone cannot authorize a Goal input or model.
            const row = await lockGoal(tx, receipt.scope);
            const evidence = row && goalEvidence.safeParse(row.input.goal).data;
            if (
              !row ||
              !evidence ||
              !matchesGoalMutation(receipt.scope, evidence.request, receipt)
            )
              return false;
            signal?.throwIfAborted();
            if (evidence.mutation)
              return isDeepStrictEqual(evidence.mutation, receipt);
            if (evidence.close) return false;
            await writeGoalEvidence(tx, row.id, {
              ...evidence,
              mutation: receipt,
            });
            signal?.throwIfAborted();
            return true;
          },
          { reportLeaseBusy: true },
        ),
      );
    },

    /** First input mirrors a native acceptance onto A3. Later rounds keep
     * that anchor and the original A4 slot. */
    async recordGoalRound(
      host: DEntryTaskHost,
      activation: DEntryGoalActivation,
      proof: DEntryGoalRoundReceipt,
      signal?: AbortSignal,
    ) {
      const receipt = DEntryGoalRoundReceiptSchema.parse(proof);
      if (!sameGoalScope(receipt.scope, activation.scope)) return false;
      signal?.throwIfAborted();
      return Boolean(
        await hostTransaction(host, async (writer) => {
          const { tx } = writer;
          const current = await currentGoal(tx, host, receipt.scope);
          if (!current?.evidence.mutation) return false;
          const { row, evidence } = current;
          const prior = evidence.rounds.find(
            (round) => round.round === receipt.round,
          );
          if (prior) return isDeepStrictEqual(prior, receipt);
          if (
            !appendsGoalRound(
              current.evidence.mutation,
              evidence.rounds,
              receipt,
            )
          )
            return false;
          signal?.throwIfAborted();
          const updated = {
            ...evidence,
            rounds: [...evidence.rounds, receipt],
          };
          if (evidence.rounds.length) {
            await writeGoalEvidence(tx, row.id, updated);
            return true;
          }
          const [accepted] = await tx<Row[]>`
          update allrice_d_entry_task_queue set state='running',
            input=jsonb_set(input, '{goal}', ${tx.json(updated)}),
            native_receipt_id=${receipt.receiptId}, native_message_id=${receipt.messageId},
            native_cursor=${receipt.cursor}, updated_at=clock_timestamp()
          where id=${row.id} returning *`;
          if (!accepted) throw Error('D_ENTRY_TASK_QUEUE_LOST_TRANSITION');
          await advance(writer, row, accepted, null, receipt);
          return true;
        }),
      );
    },

    async recordGoalModelAttempt(
      host: DEntryTaskHost,
      binding: DEntryEmployeeSessionBinding,
      proof: DEntryGoalModelReceipt,
      signal: AbortSignal,
    ) {
      const receipt = DEntryGoalModelReceiptSchema.parse(proof);
      signal.throwIfAborted();
      return Boolean(
        await hostTransaction(host, async ({ tx }) => {
          const current = await readGoalModelRow(
            tx,
            host,
            binding,
            receipt,
            true,
          );
          if (!current) return false;
          signal.throwIfAborted();
          if (!current.recorded) {
            await writeGoalEvidence(tx, current.row.id, {
              ...current.evidence,
              modelAttempts: [
                ...current.evidence.modelAttempts,
                current.attempt,
              ],
            });
          }
          return true;
        }),
      );
    },

    readGoalModelAdmission(
      host: DEntryTaskHost,
      binding: DEntryEmployeeSessionBinding,
      receipt: DEntryGoalModelReceipt,
      tx?: TransactionSql,
    ) {
      if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
      const read = (sql: TransactionSql) =>
        readLockedDEntryGoalModelAdmission(
          sql,
          host,
          binding,
          receipt,
          options.requireCutover,
        );
      return tx ? read(tx) : transaction(read);
    },

    /** Disable further admission while the original Guest joins out of band. */
    async fenceGoalClose(
      host: DEntryTaskHost,
      activation: DEntryGoalActivation,
      pause?: Omit<DEntryGoalPauseIntent, 'scope'>,
      requireMissingMutation = false,
      intentSignal?: AbortSignal,
    ) {
      const { scope } = activation;
      if (!sameDEntryAccountHost(host, scope.host)) return false;
      const intent = pause && goalPauseIntent.parse({ ...pause, scope });
      intentSignal?.throwIfAborted();
      return Boolean(
        await hostTransaction(
          host,
          async (writer) => {
            const { tx } = writer;
            const row = await lockGoal(tx, scope);
            if (!row) return false;
            const evidence = goalEvidence.safeParse(row.input.goal).data;
            if (requireMissingMutation && (!evidence || evidence.mutation))
              return false;
            if (evidence?.pause)
              return isDeepStrictEqual(evidence.pause, intent);
            if (row.state === 'uncertain') return !intent;
            if (intent) {
              if (
                (row.state !== 'dispatching' && row.state !== 'running') ||
                !evidence ||
                evidence.close ||
                evidence.mutation?.goalId !== intent.expected.id ||
                evidence.mutation.revision !== intent.expected.revision
              )
                return false;
              await assertGoalRowLogin(tx, host, scope, row);
            }
            intentSignal?.throwIfAborted();
            const [fenced] = await tx<Row[]>`
          update allrice_d_entry_task_queue set state='uncertain', updated_at=clock_timestamp()
            ${
              intent && evidence
                ? tx`, input=jsonb_set(input, '{goal}', ${tx.json({ ...evidence, pause: intent })})`
                : tx``
            }
          where id=${row.id} returning *`;
            if (!fenced) throw Error('D_ENTRY_TASK_QUEUE_LOST_TRANSITION');
            await advance(writer, row, fenced);
            intentSignal?.throwIfAborted();
            return true;
          },
          { assertCommit: () => intentSignal?.throwIfAborted() },
        ),
      );
    },

    listGoalActivations(
      host: DEntryTaskHost,
      filters: { nativeSessionId?: string; previousGenerations?: boolean } = {},
      transaction?: TransactionSql,
    ) {
      if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
      const list = async (tx: TransactionSql) => {
        const rows = await tx<Row[]>`
          select * from allrice_d_entry_task_queue
          where source='goal' and person_id=${host.personId} and organization_id=${host.organizationId}
            and state in ${tx(active)} and native_attempt_id is not null
            ${filters.previousGenerations ? tx`` : tx`and claim_generation=${host.generation} and vm_id=${host.vmId}`}
            ${filters.nativeSessionId === undefined ? tx`` : tx`and native_session_id=${filters.nativeSessionId}`}
          order by position`;
        return rows.flatMap((row) => {
          const activation = goalActivation(row);
          return activation ? [activation] : [];
        });
      };
      return transaction
        ? list(transaction)
        : authority.withWriter(host, ({ tx }) => list(tx));
    },

    /** Preserve a positive close while business effects settle. A later
     * observer can finish the same activation even if the Guest has exited. */
    async settleGoal(
      host: DEntryTaskHost,
      activation: DEntryGoalActivation,
      proof: DEntryGoalCloseReceipt,
      disposition?: 'natural' | 'pause' | 'revoke',
    ): Promise<DEntryGoalSettlement> {
      const receipt = DEntryGoalCloseReceiptSchema.parse(proof);
      const { scope } = receipt;
      if (
        !sameGoalScope(scope, activation.scope) ||
        host.personId !== scope.host.personId ||
        host.organizationId !== scope.host.organizationId
      )
        return 'unverified';
      const result = await hostTransaction(host, async ({ tx }) => {
        const row = await lockGoal(tx, scope);
        if (!row) {
          const [finished] = await tx`
            select q.id from allrice_d_entry_task_queue q
            where ${exactGoalScope(tx, scope)} and q.state in ('succeeded','failed')
              and (${disposition === 'pause'} or jsonb_typeof(q.input->'goal'->'pause') is distinct from 'object')
              and q.input->'goal'->'close'=${tx.json(receipt)}`;
          return finished ? ('settled' as const) : null;
        }
        const evidence = goalEvidence.safeParse(row.input.goal).data;
        if (
          !evidence ||
          !hasGoalFirstAcceptance(row, evidence) ||
          (evidence.pause && disposition !== 'pause')
        )
          return null;
        const closed = closedGoalEvidence(scope, evidence, receipt);
        return closed ? settleGoalEvidence(tx, host, row, scope, closed) : null;
      });
      return result ?? 'unverified';
    },

    /** A current writer may release original slots with durable positive
     * family-join or A3 job/VM retirement evidence after A2 and A5 settle. */
    async settleRetiredGoals(host: DEntryTaskHost, signal: AbortSignal) {
      signal.throwIfAborted();
      const settled = await hostTransaction(host, async ({ tx }) => {
        const rows = await tx<Row[]>`
          select q.* from allrice_d_entry_task_queue q
          where q.source='goal' and q.person_id=${host.personId} and q.organization_id=${host.organizationId}
            and q.state in ${tx(active)} and q.native_attempt_id is not null
            and (q.input ? 'retired' or jsonb_typeof(q.input->'goal'->'close')='object')
          order by q.position for update`;
        let released = 0;
        for (const row of rows) {
          signal.throwIfAborted();
          const scope = goalScope(row);
          if (
            !scope ||
            row.claim_id !== scope.attemptId ||
            row.claim_generation !== scope.host.generation ||
            row.claim_instance_id !== scope.host.instanceId ||
            Number(row.claim_epoch) !== scope.host.leaseEpoch
          )
            continue;
          const evidence = goalEvidence.safeParse(row.input.goal).data;
          const closed =
            evidence?.close && hasGoalFirstAcceptance(row, evidence)
              ? closedGoalEvidence(scope, evidence, evidence.close)
              : null;
          if (!closed && !hasGoalRetirement(row, scope)) continue;
          if (
            (await settleGoalEvidence(tx, host, row, scope, closed)) ===
            'settled'
          )
            released += 1;
        }
        signal.throwIfAborted();
        return released;
      });
      return settled ?? 0;
    },

    /** Resolve a billable attempt only from the current A4 acceptance and its
     * matching A3 fence. A reservation, unacknowledged dispatch or recovered
     * old generation is not an admission. */
    async readModelAdmission(
      host: DEntryTaskHost,
      binding: DEntryEmployeeSessionBinding,
      source: Exclude<Source, 'goal'>,
      messageId: string,
      cursor: number,
      transaction?: TransactionSql,
      schedule?: DEntryTaskScheduleTurn,
    ) {
      if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
      if (source === 'schedule' && !schedule) return deny();
      const scheduleIds = schedule && assertScheduleTurn(schedule, cursor);
      async function read(tx: TransactionSql) {
        const row = await readLockedDEntryTaskModelAdmission(
          tx,
          host,
          binding,
          source,
          messageId,
          cursor,
        );
        if (!row) return null;
        if (schedule && scheduleIds)
          await assertModelScheduleReceipts(tx, row, schedule, scheduleIds);
        return claim(row);
      }
      return transaction
        ? read(transaction)
        : db.begin(async (tx) => {
            await tx`select set_config('lock_timeout', '500ms', true),
              set_config('statement_timeout', '1500ms', true)`;
            await assertDEntryAccountHostWriter(
              tx,
              host,
              options.requireCutover,
            );
            return read(tx);
          });
    },

    /** Stock rc.2 has already adopted this delivery. Atomically reserve its
     * model slot and mirror its authenticated acceptance, with no second inbox
     * dispatch. A busy account or an existing task on this Session denies the
     * model request. */
    async adoptDeliveredSchedule(
      host: DEntryTaskHost,
      binding: DEntryEmployeeSessionBinding,
      schedule: DEntryTaskScheduleTurn,
      modelCursor: number,
      authorize: (tx: TransactionSql) => Promise<void>,
      signal: AbortSignal,
    ) {
      signal.throwIfAborted();
      const ids = assertScheduleTurn(schedule, modelCursor);
      const acceptance = schedule.messages[0]!;
      if (
        !authority ||
        binding.personId !== host.personId ||
        binding.organizationId !== host.organizationId ||
        binding.vmId !== host.vmId ||
        binding.parentNativeSessionId !== null
      )
        return deny();
      return authority.withWriter(host, async (writer) => {
        const { tx } = writer;
        await authorize(tx);
        await tx`insert into allrice_d_entry_task_quotas(person_id)
          values (${host.personId}) on conflict (person_id) do nothing`;
        const limit = await lockQuota(tx, host.personId);
        if (limit === null) return deny();
        const [have] = await tx<Row[]>`select * from allrice_d_entry_task_queue
          where person_id=${host.personId} and organization_id=${host.organizationId}
            and source='schedule' and request_id=${acceptance.messageId} for share`;
        if (have) {
          if (
            have.claim_generation !== host.generation ||
            have.native_session_id !== binding.nativeSessionId ||
            have.state !== 'running'
          )
            return deny();
          return assertModelScheduleReceipts(tx, have, schedule, ids);
        }
        const [count] = await tx<{ used: number; busy: boolean }[]>`select
          count(*)::integer as used, coalesce(bool_or(vm_id=${host.vmId}
            and native_session_id=${binding.nativeSessionId}),false) as busy
          from allrice_d_entry_task_queue where person_id=${host.personId}
            and state in ${tx(active)} and ${countsAgainstQuota(tx, host)}`;
        if (!count || count.used >= limit || count.busy) return deny();
        const [quota] = await tx<{ next_position: string }[]>`
          update allrice_d_entry_task_quotas set next_position=next_position+1
          where person_id=${host.personId} returning next_position`;
        if (!quota) return deny();
        const id = randomUUID();
        signal.throwIfAborted();
        const [row] = await tx<Row[]>`insert into allrice_d_entry_task_queue
          (person_id,position,dispatch_position,organization_id,workspace_id,employee_instance_id,thread_id,
            vm_id,native_session_id,source,request_id,input,state,claim_id,claim_instance_id,claim_epoch,claim_generation,
            native_attempt_id,native_operation,native_instance_id,native_epoch,native_generation,
            native_receipt_id,native_message_id,native_cursor)
          values (${host.personId},${quota.next_position},${quota.next_position},${host.organizationId},${binding.workspaceId},
            ${binding.employeeInstanceId},${binding.threadId},${host.vmId},${binding.nativeSessionId},'schedule',
            ${acceptance.messageId},'{"alreadyDelivered":true}'::jsonb,'running',${id},${host.instanceId},${host.leaseEpoch},
            ${host.generation},${id},'dispatch',${host.instanceId},${host.leaseEpoch},${host.generation},
            ${acceptance.receiptId},${acceptance.messageId},${acceptance.cursor}) returning *`;
        if (!row) return deny();
        await assertModelScheduleReceipts(tx, row, schedule, ids);
        const armed = {
          ...row,
          state: 'dispatching' as const,
          native_receipt_id: null,
          native_message_id: null,
          native_cursor: null,
        };
        await advance(writer, { ...armed, state: 'reserved' }, armed);
        await advance(writer, armed, row, null, acceptance);
        signal.throwIfAborted();
        writer.touch();
      });
    },

    /** Existing inbox attempts drain after a reduction. Return excess
     * unarmed reservations to the queue before they can start new work. */
    async configureAccount(personId: string, requestedLimit: number) {
      const id = UuidSchema.parse(personId);
      const limit = DEntryTaskActiveLimitSchema.parse(requestedLimit);
      await transaction(async (tx) => {
        const [created] =
          await tx`insert into allrice_d_entry_task_quotas(person_id,active_limit)
          values (${id},${limit}) on conflict (person_id) do nothing returning person_id`;
        if (created) return;
        const previous = await lockQuota(tx, id);
        if (previous !== null && previous > limit) {
          const [alreadyArmed] = await tx<
            { count: number }[]
          >`select count(*)::integer as count
            from allrice_d_entry_task_queue where person_id=${id}
              and (state in ${tx(['dispatching', 'running', 'recovering', 'uncertain'])}
                or (source='goal' and state='reserved'))`;
          const keep = Math.max(0, limit - (alreadyArmed?.count ?? 0));
          await tx`update allrice_d_entry_task_queue set state='queued',
            claim_id=null, claim_instance_id=null, claim_epoch=null, claim_generation=null,
            updated_at=clock_timestamp()
            where id in (select id from allrice_d_entry_task_queue where person_id=${id}
              and source<>'goal' and state='reserved' order by position offset ${keep})`;
        }
        await tx`update allrice_d_entry_task_quotas set active_limit=${limit} where person_id=${id}`;
      });
    },

    enqueuePrompt(
      context: RequestContext,
      address: DEntryEmployeeSessionAddress,
      input: DEntryTaskEnqueue,
      signal: AbortSignal,
      authorizeBrandMedia?: (
        tx: TransactionSql,
        binding: DEntryEmployeeSessionBinding,
      ) => Promise<void>,
    ) {
      if (
        !context.sessionId ||
        context.actor.type !== 'user' ||
        context.actor.id !== address.personId ||
        context.organizationId !== address.organizationId ||
        (input.input.brandMediaAi !== undefined) !==
          Boolean(authorizeBrandMedia)
      )
        return deny();
      return enqueue(
        address,
        input,
        'prompt',
        async (tx, binding) => {
          if (
            (context.workspaceId &&
              context.workspaceId !== binding.workspaceId) ||
            !(
              await readContentPrincipal(
                { ...context, workspaceId: binding.workspaceId },
                tx,
                true,
              )
            )?.writable
          )
            return deny();
          await getEmployeeInstance(
            { ...context, workspaceId: binding.workspaceId },
            binding.employeeInstanceId,
            tx,
          );
          await authorizeBrandMedia?.(tx, binding);
          return context.sessionId;
        },
        signal,
      );
    },

    enqueueDelegation(
      host: DEntryAccountHostKey,
      address: DEntryEmployeeSessionAddress,
      input: DEntryTaskEnqueue,
      signal: AbortSignal,
      authorizeIssuer?: (
        tx: TransactionSql,
        issuer: DEntryEmployeeSessionBinding,
      ) => Promise<void>,
    ) {
      const origin = DEntryDelegationOriginSchema.parse(input.input.delegation);
      return enqueue(
        address,
        input,
        'delegation',
        async (tx, binding) => {
          await assertDEntryAccountHostWriter(tx, host, options.requireCutover);
          const issuer = await requireDEntryDelegationIssuer(tx, host, origin);
          await authorizeIssuer?.(tx, issuer.binding);
          if (
            binding.vmId !== host.vmId ||
            binding.organizationId !== host.organizationId ||
            binding.personId !== host.personId ||
            binding.employeeInstanceId === issuer.binding.employeeInstanceId
          )
            return deny();
          const context = {
            ...issuer.context,
            workspaceId: binding.workspaceId,
          };
          if (!(await readContentPrincipal(context, tx, true))?.writable)
            return deny();
          await getEmployeeInstance(context, binding.employeeInstanceId, tx);
          return context.sessionId;
        },
        signal,
      );
    },

    enqueueTeamReturn(
      host: DEntryTaskHost,
      delivery: DEntryTeamReturn,
      text: string,
      grantEpoch: string,
      disclosedMemberIds: readonly string[],
      confirmPreference: (signal: AbortSignal) => Promise<boolean>,
      signal: AbortSignal,
    ) {
      const requestId = dEntryTeamReturnRequestId(delivery.runId);
      return enqueue(
        { ...host, nativeSessionId: delivery.nativeSessionId },
        {
          requestId,
          input: {
            teamReturnToLead: true,
            teamReturnAuthorization: delivery.authorization,
            teamReturnMemberIds: [...disclosedMemberIds],
            delegation: {
              runId: delivery.runId,
              nativeSessionId: delivery.nativeSessionId,
              callId: requestId,
            },
            request: {
              requestId,
              sessionId: delivery.nativeSessionId,
              mode: 'queue',
              content: [{ type: 'text', text }],
            },
          },
        },
        'delegation',
        async (tx, binding) => {
          await tx`set local lock_timeout = '500ms'`;
          await tx`set local statement_timeout = '1500ms'`;
          if (!(await lockTeamTaskEmployee(tx, binding)))
            throw new TeamTaskPluginConflict();
          // Check the Guest preference before taking the Host row fence.
          if (
            !(await confirmPreference(
              AbortSignal.any([signal, AbortSignal.timeout(500)]),
            ))
          )
            return deny();
          const [current] = await readDEntryTeamReturns(
            tx,
            host,
            delivery.runId,
          );
          if (
            !current ||
            !isDeepStrictEqual(current, delivery) ||
            binding.threadId !== current.threadId ||
            binding.workspaceId !== current.workspaceId ||
            binding.employeeInstanceId !== current.employeeInstanceId ||
            grantEpoch !== current.authorization.grantEpoch
          )
            return deny();
          const context = dEntryTeamReturnContext(host, current);
          if (
            !(await readContentPrincipal(context, tx, true))?.writable ||
            (await readTeamTaskPluginGrant(tx, binding, true)) !== grantEpoch
          )
            return deny();
          await assertDEntryA2WriteOpen(tx, binding);
          await getEmployeeInstance(context, binding.employeeInstanceId, tx);
          await assertDEntryTeamReturnDisclosures(
            tx,
            host,
            current,
            disclosedMemberIds,
            signal,
          );
          return current.loginSessionId;
        },
        signal,
        host,
      );
    },

    async dismissTeamReturn(
      host: DEntryTaskHost,
      runId: string,
      signal: AbortSignal,
    ) {
      return transaction(async (tx) => {
        await tx`set local lock_timeout = '500ms'`;
        await tx`set local statement_timeout = '1500ms'`;
        if (options.requireCutover)
          await assertDEntryCutoverAdmission(tx, 'account');
        signal.throwIfAborted();
        await tx`update allrice_d_entry_task_queue
          set input=jsonb_set(input,'{teamReturnDismissed}','true'::jsonb)
          where id=${runId} and person_id=${host.personId} and organization_id=${host.organizationId}
            and vm_id=${host.vmId} and source='prompt' and state in ('succeeded','failed')`;
        await assertDEntryAccountHostWriter(tx, host, false, true);
        signal.throwIfAborted();
      });
    },

    /** Return only acknowledgement state for the original current login.
     * An A4 ticket by itself is not an rc.2 inbox acknowledgement. */
    readPromptAcceptance(
      context: RequestContext,
      address: DEntryEmployeeSessionAddress,
      id: string,
    ) {
      if (
        !context.sessionId ||
        context.actor.type !== 'user' ||
        address.organizationId !== context.organizationId ||
        address.personId !== context.actor.id
      )
        return deny();
      const taskId = UuidSchema.parse(id);
      return transaction(async (tx) => {
        if (options.requireCutover)
          await assertDEntryCutoverAdmission(tx, 'account');
        const [row] = await tx<
          Pick<Row, 'workspace_id' | 'state' | 'native_message_id'>[]
        >`
          select q.workspace_id,q.state,q.native_message_id from allrice_d_entry_task_queue q
          where q.id=${taskId} and q.source='prompt' and q.vm_id=${address.vmId}
            and q.native_session_id=${address.nativeSessionId}
            and q.login_session_id=${context.sessionId} and ${visible(tx, context)}`;
        if (
          !row ||
          !(
            await readContentPrincipal(
              { ...context, workspaceId: row.workspace_id },
              tx,
              true,
            )
          )?.writable
        )
          return deny();
        return {
          state: row.state,
          nativeAccepted: row.native_message_id !== null,
        };
      });
    },

    enqueueSchedule(
      address: DEntryEmployeeSessionAddress,
      input: DEntryTaskEnqueue,
      authorize: AuthorizeQueuedSchedule,
      signal: AbortSignal,
    ) {
      return enqueue(
        address,
        input,
        'schedule',
        async (tx, binding, requestId) => {
          await authorize(tx, binding, requestId);
          return null;
        },
        signal,
      );
    },

    reserve(host: DEntryTaskHost) {
      return hostTransaction(host, async ({ tx }, limit) => {
        // Under A3's exact current VM fence, an old VM identifier cannot
        // write on this account. Retire only work that never reached intake.
        await tx`update allrice_d_entry_task_queue set state='failed',
          claim_id=null,claim_instance_id=null,claim_epoch=null,claim_generation=null,
          updated_at=clock_timestamp()
          where person_id=${host.personId} and organization_id=${host.organizationId}
            and vm_id<>${host.vmId} and source<>'goal' and state in ('queued','reserved')`;
        const [count] = await tx<
          { used: number }[]
        >`select count(*)::integer as used
          from allrice_d_entry_task_queue where person_id=${host.personId} and state in ${tx(active)}
            and ${countsAgainstQuota(tx, host)}`;
        const newClaim = randomUUID();
        if (count && count.used < limit) {
          const [next] = await tx<Row[]>`update allrice_d_entry_task_queue set
            state='reserved', claim_id=${newClaim}, claim_instance_id=${host.instanceId},
            claim_epoch=${host.leaseEpoch}, claim_generation=${host.generation},
            updated_at=clock_timestamp()
            where id=(
              select q.id from allrice_d_entry_task_queue q
              where q.person_id=${host.personId} and q.organization_id=${host.organizationId}
                and q.vm_id=${host.vmId} and q.source<>'goal'
                and q.state='queued' and q.eligible_at<=clock_timestamp()
                and not exists (select 1 from allrice_d_entry_task_queue incoming
                  where incoming.vm_id=q.vm_id and incoming.native_session_id=q.native_session_id
                    and (incoming.state in ${tx(active)}
                      or (incoming.state='queued' and incoming.position<q.position
                        and (incoming.source<>'goal' or incoming.native_message_id is not null
                          or incoming.checkpoint is not null))))
              order by q.dispatch_position limit 1
            ) returning *`;
          if (next) return claim(next);
        }
        // The old ticket can no longer arm after this CAS. No native call can
        // have started while the exclusive row is still reserved.
        const [reserved] = await tx<Row[]>`update allrice_d_entry_task_queue
          set claim_id=${newClaim},updated_at=clock_timestamp()
          where id=(select id from allrice_d_entry_task_queue
            where person_id=${host.personId} and organization_id=${host.organizationId}
              and vm_id=${host.vmId} and source<>'goal'
              and claim_generation=${host.generation} and state='reserved'
            order by position limit 1) returning *`;
        return reserved ? claim(reserved) : null;
      });
    },

    /** Record positive no-intake evidence without changing any authority,
     * queue state or quota. The task stays active until the A3 writer can
     * settle it. This CAS can run while the physical VM lease is frozen. */
    async noteNoAcceptance(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      proof: DEntryTaskNoAcceptance,
      signal?: AbortSignal,
    ) {
      if (
        typeof proof.retryable !== 'boolean' ||
        (proof.receiptId !== null &&
          (typeof proof.receiptId !== 'string' ||
            !proof.receiptId ||
            proof.receiptId.length > 256))
      )
        throw Error('D_ENTRY_TASK_INVALID_RECEIPT');
      if (!ticket.attempt) throw Error('D_ENTRY_TASK_INVALID_ATTEMPT');
      const attempt = ticket.attempt.attemptId;
      if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
      try {
        return await authority.withEvidenceWriter(
          host,
          async (tx) => {
            if ((await lockQuota(tx, host.personId)) === null) return false;
            signal?.throwIfAborted();
            const [result] = await tx`update allrice_d_entry_task_queue
          set no_acceptance_retryable=${proof.retryable},no_acceptance_receipt=${proof.receiptId},
            updated_at=clock_timestamp()
          where id=${ticket.id} and person_id=${host.personId}
            and organization_id=${host.organizationId} and vm_id=${host.vmId}
            and claim_generation=${host.generation} and claim_id=${ticket.claimId}
            and source<>'goal' and state in ('dispatching','recovering','uncertain') and native_attempt_id=${attempt}
            and native_message_id is null and no_acceptance_retryable is null
          returning id`;
            return Boolean(result);
          },
          signal,
        );
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === 'D_ENTRY_ACCOUNT_HOST_FENCE'
        )
          return false;
        throw error;
      }
    },

    readUnacceptedDispatch(host: DEntryTaskHost) {
      return hostTransaction(host, async ({ tx }) => {
        const [row] = await tx<Row[]>`select * from allrice_d_entry_task_queue
          where person_id=${host.personId} and organization_id=${host.organizationId}
            and vm_id=${host.vmId} and claim_generation=${host.generation}
            and source<>'goal' and state in ('dispatching','recovering','uncertain') and native_operation='dispatch'
            and no_acceptance_retryable is not null order by dispatch_position limit 1`;
        return row ? claim(row) : null;
      });
    },

    async arm(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      operation: DEntryQueuedNativeAttempt['operation'],
      checkpoint?: DEntryTaskCheckpoint,
      notAcceptedReceiptId?: string,
    ) {
      if ((operation === 'resume') !== Boolean(checkpoint))
        throw Error('D_ENTRY_TASK_INVALID_CHECKPOINT');
      const recoveredDelegation =
        operation === 'resume' &&
        ticket.source === 'delegation' &&
        ticket.attempt?.operation === 'dispatch' &&
        ticket.attempt.generation !== host.generation &&
        ticket.attempt.messageId === null;
      const from: readonly Active[] = recoveredDelegation
        ? ['recovering', 'uncertain']
        : [operation === 'dispatch' ? 'reserved' : 'recovering'];
      const row = await change(host, ticket, from, 'dispatching', {
        arm: operation,
        checkpoint,
        notAcceptedReceiptId,
        ...(recoveredDelegation && { missingAcceptance: true }),
      });
      return row ? claim(row) : null;
    },

    async accepted(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      acceptance: DEntryTaskNativeAcceptance,
    ) {
      assertDEntryTaskNativeAcceptance(acceptance);
      return Boolean(
        await change(
          host,
          ticket,
          ['dispatching', 'recovering', 'uncertain'],
          'running',
          {
            acceptance,
            receiptId: acceptance.receiptId,
            clearCheckpoint: true,
          },
        ),
      );
    },

    async recoverDelegationAcceptance(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      acceptance: DEntryTaskNativeAcceptance,
      proof: { terminal: boolean; claimed?: boolean },
    ) {
      assertDEntryTaskNativeAcceptance(acceptance);
      const attempt = ticket.attempt;
      const resumed = ticket.checkpoint?.source;
      if (
        ticket.source !== 'delegation' ||
        (ticket.state !== 'uncertain' &&
          ticket.state !== 'dispatching' &&
          ticket.state !== 'recovering') ||
        !attempt ||
        attempt.messageId ||
        (attempt.operation === 'resume' &&
          (!proof.claimed ||
            resumed?.messageId !== acceptance.messageId ||
            resumed.cursor !== acceptance.cursor))
      )
        return null;
      const state =
        attempt.generation !== host.generation && !proof.terminal
          ? 'uncertain'
          : 'running';
      const row = await change(
        host,
        ticket,
        ['uncertain', 'dispatching', 'recovering'],
        state,
        {
          acceptance,
          receiptId: acceptance.receiptId,
          missingAcceptance: true,
          delegationAcceptance: true,
          clearCheckpoint: true,
        },
      );
      return row ? claim(row) : null;
    },

    async uncertain(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      notAcceptedReceiptId?: string,
    ) {
      return Boolean(
        await change(host, ticket, ['dispatching', 'recovering'], 'uncertain', {
          notAcceptedReceiptId,
        }),
      );
    },

    /** Only the owner with positive proof of no native acceptance calls this. */
    async unsent(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      retry: boolean,
      notAcceptedReceiptId?: string,
    ) {
      if (
        notAcceptedReceiptId !== undefined &&
        (!notAcceptedReceiptId || notAcceptedReceiptId.length > 256)
      )
        throw Error('D_ENTRY_TASK_INVALID_RECEIPT');
      return Boolean(
        await change(
          host,
          ticket,
          ['reserved', 'dispatching', 'recovering', 'uncertain'],
          retry ? 'queued' : 'failed',
          {
            resetAttempt: retry ? true : undefined,
            postpone: retry ? true : undefined,
            notAcceptedReceiptId,
          },
        ),
      );
    },

    async terminal(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      outcome: 'succeeded' | 'failed',
      receiptId: string,
      acceptance?: DEntryTaskNativeAcceptance,
    ) {
      if (!ticket.attempt || !receiptId || receiptId.length > 256)
        throw Error('D_ENTRY_TASK_INVALID_RECEIPT');
      if (acceptance) assertDEntryTaskNativeAcceptance(acceptance);
      return Boolean(
        await change(
          host,
          ticket,
          ['dispatching', 'running', 'recovering', 'uncertain'],
          outcome,
          {
            receiptId,
            acceptance,
            matchAttemptOnly: true,
            confirmExternalEffects: true,
            clearCheckpoint: true,
          },
        ),
      );
    },

    /** A3 has fenced the predecessor before publishing this Host generation.
     * Pure reservations have never entered the inbox. */
    recoverNext(host: DEntryTaskHost) {
      return hostTransaction(host, async (writer) => {
        const { tx } = writer;
        const [row] = await tx<Row[]>`select * from allrice_d_entry_task_queue
          where person_id=${host.personId} and organization_id=${host.organizationId}
            and vm_id=${host.vmId} and state in ${tx(active)} and claim_generation<>${host.generation}
            and source<>'goal'
          order by position limit 1`;
        if (!row) return null;
        if (row.state === 'reserved') {
          await tx`update allrice_d_entry_task_queue set state='queued', claim_id=null,
            claim_instance_id=null, claim_epoch=null, claim_generation=null, updated_at=clock_timestamp() where id=${row.id}`;
          return { kind: 'requeued', id: row.id } as const;
        }
        const [adopted] = await tx<Row[]>`update allrice_d_entry_task_queue
          set state='recovering', claim_id=${randomUUID()}, claim_instance_id=${host.instanceId},
            claim_epoch=${host.leaseEpoch}, claim_generation=${host.generation}, updated_at=clock_timestamp() where id=${row.id} returning *`;
        if (!adopted) throw Error('D_ENTRY_TASK_QUEUE_LOST_RECOVERY');
        await advance(writer, row, adopted);
        return { kind: 'reconcile', task: claim(adopted) } as const;
      });
    },

    /** Supervisors can rebuild observers after joining the previous Worker.
     * Listing an attempt only identifies it. It grants no replay permission. */
    async readActiveAttempts(
      host: DEntryTaskHost,
      evidenceSignal?: AbortSignal,
    ) {
      if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
      async function read(tx: TransactionSql) {
        const rows = await tx<Row[]>`select * from allrice_d_entry_task_queue
          where person_id=${host.personId} and organization_id=${host.organizationId}
            and vm_id=${host.vmId} and claim_generation=${host.generation}
            and source<>'goal' and state in ${tx(active)} and native_attempt_id is not null
          order by position`;
        return rows.map(claim);
      }
      return evidenceSignal
        ? authority.withEvidenceWriter(host, read, evidenceSignal)
        : authority.withWriter(host, ({ tx }) => read(tx));
    },

    reconcileUncertain(
      host: DEntryTaskHost,
      id: string,
      joined?: DEntryTaskClaim,
    ) {
      const taskId = UuidSchema.parse(id);
      return hostTransaction(host, async (writer) => {
        const { tx } = writer;
        const [previous] = await tx<
          Row[]
        >`select * from allrice_d_entry_task_queue
          where id=${taskId} and person_id=${host.personId} and organization_id=${host.organizationId}
            and vm_id=${host.vmId} and claim_instance_id=${host.instanceId} and claim_epoch=${host.leaseEpoch}
            and claim_generation=${host.generation} and source<>'goal'
            and (state='uncertain'
              or (state in ('dispatching','recovering') and no_acceptance_retryable is not null)
              ${
                joined
                  ? tx`or (state in ('dispatching','running','recovering') and claim_id=${joined.claimId}
                and native_attempt_id=${joined.attempt?.attemptId ?? null})`
                  : tx``
              })
          for update`;
        if (!previous) return null;
        const [row] = await tx<Row[]>`update allrice_d_entry_task_queue
          set state='recovering', claim_id=${randomUUID()}, updated_at=clock_timestamp()
          where id=${previous.id} returning *`;
        if (!row) throw Error('D_ENTRY_TASK_QUEUE_LOST_RECOVERY');
        await advance(writer, previous, row);
        return claim(row);
      });
    },

    /** Idle inspection normally uses the live A3 writer fence. During the
     * physical idle-stop callback, pass its exact private freeze owner token. */
    readHostActivity(host: DEntryTaskHost, freezeOwner?: string) {
      async function counts(tx: TransactionSql) {
        const [row] = await tx<
          { queued: number; active: number; uncertain: number }[]
        >`
          select (count(*) filter (where state='queued'
              and (source<>'goal' or native_attempt_id is not null
                or native_message_id is not null or checkpoint is not null)))::integer as queued,
            (count(*) filter (where state in ${tx(active)}))::integer as active,
            (count(*) filter (where state='uncertain'))::integer as uncertain
          from allrice_d_entry_task_queue where person_id=${host.personId}
            and organization_id=${host.organizationId} and vm_id=${host.vmId}`;
        await tx`set local statement_timeout = '1500ms'`;
        const pendingReturn =
          (await readDEntryTeamReturns(tx, host)).length > 0;
        return { ...row!, queued: row!.queued + Number(pendingReturn) };
      }
      if (!freezeOwner) {
        if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
        return authority.withWriter(host, ({ tx }) => counts(tx));
      }
      return transaction(async (tx) =>
        (await currentStopLease(tx, host, freezeOwner)) ? counts(tx) : null,
      );
    },

    read(context: RequestContext, cursor?: string, threadId?: string) {
      if (!context.sessionId || context.actor.type !== 'user') return deny();
      const after =
        cursor === undefined ? '0' : DEntryTaskQueueCursorSchema.parse(cursor);
      const thread = threadId === undefined ? null : UuidSchema.parse(threadId);
      return transaction(async (tx) => {
        let access = context;
        if (!context.workspaceId) {
          // An account can read across workspace-only memberships. Select a
          // valid login scope; each task still checks its own workspace.
          const [scope] = await tx<{ workspace_id: string | null }[]>`
            select m.workspace_id from allrice_memberships m
            where m.user_id=${context.actor.id} and m.organization_id=${context.organizationId}
              and m.active and (m.workspace_id is null or exists (
                select 1 from allrice_workspaces w where w.id=m.workspace_id
                  and w.organization_id=m.organization_id and w.archived_at is null))
            order by m.workspace_id nulls first limit 1`;
          if (!scope) return deny();
          access = { ...context, workspaceId: scope.workspace_id };
        }
        if (!(await readContentPrincipal(access, tx))) return deny();
        const [quota] = await tx<{ active_limit: number }[]>`select active_limit
          from allrice_d_entry_task_quotas where person_id=${context.actor.id}`;
        const tasks = await tx<
          Pick<
            Row,
            | 'id'
            | 'workspace_id'
            | 'employee_instance_id'
            | 'thread_id'
            | 'source'
            | 'state'
            | 'enqueued_at'
            | 'position'
          >[]
        >`
          select id,workspace_id,employee_instance_id,thread_id,source,state,enqueued_at,position
          from allrice_d_entry_task_queue q where ${visible(tx, context)}
            and (${thread}::uuid is null or q.thread_id=${thread})
            and q.state in ${tx(['queued', ...active])} and q.position>${after}::bigint
          order by q.position limit 101`;
        // Check the whole page at a fresh read snapshot. Account views can
        // span other workspaces, so a valid login scope alone does not suffice.
        if (!(await readContentPrincipal(access, tx))) return deny();
        // The lookahead row authorizes the presence of the next cursor.
        if (tasks.length) {
          const current = await tx`
            select q.id from allrice_d_entry_task_queue q
            where q.id in ${tx(tasks.map(({ id }) => id))} and ${visible(tx, context)}
              and exists (
                select 1 from allrice_sessions login
                join allrice_users person on person.id=login.user_id and person.status='active'
                join allrice_organizations organization on organization.id=q.organization_id
                  and organization.archived_at is null
                where login.id=${context.sessionId} and login.user_id=q.person_id
                  and login.revoked_at is null and login.expires_at>clock_timestamp()
              )`;
          if (current.length !== tasks.length) return deny();
        }
        const page = tasks.slice(0, 100);
        return DEntryTaskQueueViewSchema.parse({
          activeLimit: quota?.active_limit ?? D_ENTRY_DEFAULT_ACTIVE_TASK_LIMIT,
          tasks: page.map((row) => ({
            id: row.id,
            workspaceId: row.workspace_id,
            employeeInstanceId: row.employee_instance_id,
            threadId: row.thread_id,
            source: row.source,
            state: row.state,
            enqueuedAt: row.enqueued_at.toISOString(),
          })),
          nextCursor: tasks.length > 100 ? page.at(-1)!.position : null,
        });
      });
    },

    cancel(context: RequestContext, id: string) {
      if (!context.sessionId || context.actor.type !== 'user') return deny();
      const taskId = UuidSchema.parse(id);
      return transaction(async (tx) => {
        const [target] = await tx<
          { workspace_id: string }[]
        >`select workspace_id
          from allrice_d_entry_task_queue q where q.id=${taskId} and ${visible(tx, context)}`;
        if (!target) throw new DataAccessError('not_found');
        if (
          !(
            await readContentPrincipal(
              { ...context, workspaceId: target.workspace_id },
              tx,
              true,
            )
          )?.writable
        )
          return deny();
        if ((await lockQuota(tx, context.actor.id)) === null)
          throw new DataAccessError('not_found');
        const [row] = await tx<{ state: DEntryTaskQueueState }[]>`select state
          from allrice_d_entry_task_queue q where q.id=${taskId} and ${visible(tx, context)}`;
        if (!row) throw new DataAccessError('not_found');
        if (row.state === 'cancelled') return 'cancelled' as const;
        if (row.state !== 'queued') return 'already_started' as const;
        const [cancelled] =
          await tx`update allrice_d_entry_task_queue set state='cancelled', updated_at=clock_timestamp()
          where id=${taskId} and source<>'goal' and state='queued' returning id`;
        if (!cancelled) throw new DataAccessError('not_found');
        return 'cancelled' as const;
      });
    },
  };
}
export type DEntryTaskQueue = ReturnType<typeof createDEntryTaskQueue>;
