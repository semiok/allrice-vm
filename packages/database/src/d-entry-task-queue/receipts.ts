import { sameDEntryAccountHost } from '@allrice/contracts';
import type { GoalEvidence } from '../d-entry-goal-evidence.ts';
import { active, type Active } from './transitions.ts';
import type {
  DEntryQueuedNativeAttempt,
  DEntryTaskClaim,
  DEntryTaskHost,
  DEntryTaskNativeAcceptance,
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

export function hasGoalFirstAcceptance(row: Row, evidence: GoalEvidence) {
  const first = evidence.rounds[0];
  return (
    row.native_receipt_id === (first?.receiptId ?? null) &&
    row.native_message_id === (first?.messageId ?? null) &&
    (row.native_cursor === null ? null : Number(row.native_cursor)) ===
      (first?.cursor ?? null)
  );
}
