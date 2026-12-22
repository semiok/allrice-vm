import type {
  DEntryEmployeeSessionAddress,
  DEntryGoalMutation,
  DEntryGoalMutationReceipt,
  DEntryGoalRoundReceipt,
  DEntryGoalScope,
  DEntryTaskEnqueue,
  DEntryTaskQueueState,
  DEntryTaskSource,
} from '@allrice/contracts';
import type { PersonVmBinding } from '@allrice/person-vm';
import type { TransactionSql } from 'postgres';
import type { DEntryGoalPauseIntent } from '../d-entry-goal-evidence.ts';
import type { Active } from './transitions.ts';

export type Source = DEntryTaskSource;
export const terminalTurnKey = 'nativeTerminalTurn';
export const dispatchReplayedKey = 'nativeDispatchReplayed';
export type Row = {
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
  priorNoAcceptance: DEntryTaskNoAcceptance | null;
  closeUnconfirmedDispatch?: true;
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
