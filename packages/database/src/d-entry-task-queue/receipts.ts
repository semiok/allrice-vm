import {
  DEntryGoalScopeSchema,
  isNativeContinuationRequest,
  sameDEntryAccountHost,
  type DEntryGoalScope,
} from '@allrice/contracts';
import {
  goalEvidence,
  goalRetirement,
  sameGoalScope,
  type GoalEvidence,
} from '../d-entry-goal-evidence.ts';
import { active, type Active } from './transitions.ts';
import type {
  DEntryGoalActivation,
  DEntryQueuedNativeAttempt,
  DEntryTaskClaim,
  DEntryTaskHost,
  DEntryTaskNativeAcceptance,
  DEntryTaskScheduleTurn,
  Row,
} from './types.ts';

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

export function nativeAttempt(row: Row): DEntryQueuedNativeAttempt | null {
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

export function readNoAcceptance(row: Row) {
  return row.no_acceptance_retryable === null
    ? null
    : {
        retryable: row.no_acceptance_retryable,
        receiptId: row.no_acceptance_receipt,
      };
}

export function claim(row: Row): DEntryTaskClaim {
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
    noAcceptance: readNoAcceptance(row),
    checkpoint: row.checkpoint,
  };
}

export function hasGoalFirstAcceptance(row: Row, evidence: GoalEvidence) {
  const first = evidence.rounds[0];
  return (
    row.native_receipt_id === (first?.receiptId ?? null) &&
    row.native_message_id === (first?.messageId ?? null) &&
    (row.native_cursor === null ? null : Number(row.native_cursor)) ===
      (first?.cursor ?? null)
  );
}

export function goalScope(row: Row) {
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

export function goalActivation(row: Row): DEntryGoalActivation | null {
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

export function hasGoalRetirement(row: Row, scope: DEntryGoalScope) {
  const proof = goalRetirement.safeParse(row.input.retired).data;
  return Boolean(
    proof &&
    proof.generation === scope.host.generation &&
    proof.vmId === scope.host.vmId &&
    proof.instanceId === scope.host.instanceId &&
    proof.leaseEpoch === scope.host.leaseEpoch,
  );
}

export function scheduleTurnMessageIds(
  proof: DEntryTaskScheduleTurn,
  cursor: number,
) {
  if (
    !Number.isSafeInteger(proof.turn) ||
    proof.turn < 1 ||
    !proof.messages.length ||
    proof.messages.length > 64
  )
    return null;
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
      return null;
    ids.add(message.messageId);
  }
  return [...ids];
}

/** An uncertain prompt can bind its original intake once, on its own Host. */
export function matchesCurrentUncertainDispatch(
  row: Row,
  host: DEntryTaskHost,
) {
  return (
    row.source === 'prompt' &&
    row.native_operation === 'dispatch' &&
    row.native_generation === host.generation &&
    row.native_instance_id === host.instanceId &&
    Number(row.native_epoch) === host.leaseEpoch &&
    row.native_message_id === null &&
    row.no_acceptance_retryable === null
  );
}

/** A resume clears its current receipt until the Guest acknowledges it.
 * The checkpoint independently retains the original Inbox receipt. */
export function promptResumeSource(row: Row) {
  const source = row.checkpoint?.source;
  return row.source === 'prompt' &&
    row.native_operation === 'resume' &&
    source?.messageId &&
    source.cursor !== null &&
    source.receiptId === source.messageId
    ? source
    : undefined;
}

export function unofferedPromptResume(row: Row) {
  return row.no_acceptance_retryable === false &&
    row.no_acceptance_receipt === row.checkpoint?.checkpointId
    ? promptResumeSource(row)
    : undefined;
}

export function promptInboxAcceptance(row: Row) {
  if (row.native_message_id && row.native_cursor !== null)
    return {
      messageId: row.native_message_id,
      cursor: Number(row.native_cursor),
    };
  const source = promptResumeSource(row);
  return source && { messageId: source.messageId!, cursor: source.cursor! };
}

export function matchesUncertainContinuationResume(
  row: Row,
  host: DEntryTaskHost,
  acceptance: DEntryTaskNativeAcceptance | null,
) {
  const source = isNativeContinuationRequest(row.input.request)
    ? promptResumeSource(row)
    : undefined;
  return (
    acceptance !== null &&
    row.native_generation === host.generation &&
    row.native_instance_id === host.instanceId &&
    Number(row.native_epoch) === host.leaseEpoch &&
    row.no_acceptance_retryable === null &&
    source?.messageId === acceptance.messageId &&
    source.receiptId === acceptance.receiptId &&
    source.cursor === acceptance.cursor
  );
}

export function matchesStoredAcceptance(
  row: Row,
  receipt: DEntryTaskNativeAcceptance,
) {
  return (
    !row.native_message_id ||
    (row.native_message_id === receipt.messageId &&
      !(Number(row.native_cursor) > receipt.cursor))
  );
}

export function recoverableDelegationAttempt(
  ticket: DEntryTaskClaim,
  acceptance: DEntryTaskNativeAcceptance,
  proof: { claimed?: boolean },
) {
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
  return attempt;
}

export function matchesScheduleRootReceipt(
  root: Row,
  schedule: DEntryTaskScheduleTurn,
  ids: string[],
) {
  const first = schedule.messages[0]!;
  return root.source === 'schedule'
    ? root.native_message_id === first.messageId &&
        root.native_receipt_id === first.receiptId &&
        Number(root.native_cursor) === first.cursor
    : !ids.includes(root.native_message_id!);
}
