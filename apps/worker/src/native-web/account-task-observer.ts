import {
  isCurrentDEntryPromptDispatch,
  type DEntryTaskClaim,
  type DEntryTaskHost,
  type DEntryTaskNativeAcceptance,
} from '@allrice/database';
import type { NativeProfileActivity } from './activity.js';
import type { DEntryTaskNativeInbox } from './employee-task-queue.js';

export function createAccountTaskObserver(input: {
  host: DEntryTaskHost;
  readInbox(
    root: string,
    wanted: {
      messageId: string;
      source: 'prompt' | 'schedule';
      requestId?: string;
    },
    signal: AbortSignal,
  ): Promise<{
    messageId: string;
    cursor: number;
    terminal: 'succeeded' | 'failed' | null;
  } | null>;
  readCheckpoint(
    task: DEntryTaskClaim,
    acceptance: DEntryTaskNativeAcceptance,
    signal: AbortSignal,
  ): Promise<string | null>;
  readTeam(
    root: string,
    signal: AbortSignal,
  ): Promise<{ busy: boolean; revision: number }>;
  readActivity(
    root: string,
    signal: AbortSignal,
    purpose?: 'task-settlement',
  ): Promise<NativeProfileActivity>;
}): DEntryTaskNativeInbox['observe'] {
  return async (task, signal) => {
    const attempt = task.attempt;
    if (
      task.source === 'goal' ||
      !attempt?.messageId ||
      attempt.cursor === null ||
      !attempt.receiptId
    )
      return { kind: 'unknown' };
    const root = task.nativeSessionId;
    const fact = await input.readInbox(
      root,
      {
        messageId: attempt.messageId,
        source: task.source === 'schedule' ? 'schedule' : 'prompt',
        ...(task.source !== 'schedule' && { requestId: task.requestId }),
      },
      signal,
    );
    if (
      !fact ||
      fact.cursor !== attempt.cursor ||
      fact.messageId !== attempt.messageId
    )
      return { kind: 'unknown' };
    const accepted = {
      executionId: task.id,
      attemptId: attempt.attemptId,
      receiptId: attempt.receiptId,
      acceptance: {
        receiptId: attempt.receiptId,
        messageId: fact.messageId,
        cursor: fact.cursor,
      },
    };
    if (!fact.terminal) {
      const checkpointId = await input.readCheckpoint(
        task,
        accepted.acceptance,
        signal,
      );
      return checkpointId
        ? { kind: 'checkpoint', ...accepted, checkpointId }
        : { kind: 'unknown' };
    }
    const teamBefore = await input.readTeam(root, signal);
    if (teamBefore.busy) return { kind: 'unknown' };
    const activity = await input.readActivity(
      root,
      signal,
      isCurrentDEntryPromptDispatch(input.host, task)
        ? 'task-settlement'
        : undefined,
    );
    const teamAfter = await input.readTeam(root, signal);
    if (
      !activity.complete ||
      activity.work.size > 0 ||
      teamAfter.busy ||
      teamBefore.revision !== teamAfter.revision
    )
      return { kind: 'unknown' };
    return { kind: fact.terminal, ...accepted };
  };
}
