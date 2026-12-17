import { getDatabase } from './core/client.ts';
import { createExecutionMethods } from './d-entry-task-queue/execution.ts';
import { createGoalMethods } from './d-entry-task-queue/goal.ts';
import { createIntakeMethods } from './d-entry-task-queue/intake.ts';
import { createModelAdmissionMethods } from './d-entry-task-queue/model-admission.ts';
import { createSteerMethods } from './d-entry-task-queue/steer.ts';
import { createQueueTransactions } from './d-entry-task-queue/transactions.ts';
import type { DEntryTaskHostAuthority } from './d-entry-task-queue/types.ts';

export { dispatchReplayedKey } from './d-entry-task-queue/types.ts';
export {
  readDEntryBacklogWakeBatch,
  subscribeDEntryTaskWakeups,
} from './d-entry-task-queue/wakeups.ts';
export {
  readLockedDEntryTaskModelAdmission,
  readLockedDEntryTaskSucceededTerminal,
} from './d-entry-task-queue/model-admission.ts';
export {
  assertDEntryTeamReturnDisclosures,
  DEntryDraftPromptConflict,
} from './d-entry-task-queue/intake.ts';
export type { AuthorizeQueuedSchedule } from './d-entry-task-queue/intake.ts';
export { readLockedDEntryGoalModelAdmission } from './d-entry-task-queue/goal-admission.ts';
export {
  assertDEntryTaskNativeAcceptance,
  isCurrentDEntryInboxDispatch,
} from './d-entry-task-queue/receipts.ts';
export {
  MAX_ADMITTED_STEERS_PER_TURN,
  readAdmittedSteers,
  readSteerAttempt,
  readSteeredInto,
  type BeginSteerQueuedResult,
  type DEntryAdmittedSteer,
  type DEntrySteerAttempt,
  type DEntrySteeredInto,
  type PendingSteerAttempt,
} from './d-entry-task-queue/steer.ts';
export type {
  DEntryGoalActivation,
  DEntryGoalSettlement,
  DEntryQueuedNativeAttempt,
  DEntryTaskCheckpoint,
  DEntryTaskClaim,
  DEntryTaskExecutionTransition,
  DEntryTaskHost,
  DEntryTaskHostAuthority,
  DEntryTaskHostWriter,
  DEntryTaskNativeAcceptance,
  DEntryTaskNoAcceptance,
  DEntryTaskScheduleTurn,
} from './d-entry-task-queue/types.ts';

export {
  dEntryGoalRoundFromModelReceipt,
  dEntryGoalRunId,
  type DEntryGoalPauseIntent,
} from './d-entry-goal-evidence.ts';

/** Assemble the queue without eagerly loading the authority modules that
 * consume the compatible receipt readers exported here. */
export function createDEntryTaskQueue(
  db = getDatabase(),
  authority?: DEntryTaskHostAuthority,
  options: { requireCutover?: boolean } = {},
) {
  const transactions = createQueueTransactions(db, authority);
  return {
    ...createGoalMethods(transactions, authority, options),
    ...createModelAdmissionMethods(db, authority, options),
    ...createIntakeMethods(transactions, options),
    ...createSteerMethods(transactions, authority),
    ...createExecutionMethods(transactions, authority),
  };
}

export type DEntryTaskQueue = ReturnType<typeof createDEntryTaskQueue>;

export * from './d-entry-task-queue/upgrade.ts';
