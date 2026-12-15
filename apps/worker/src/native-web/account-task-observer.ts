import {
  isCurrentDEntryInboxDispatch,
  type DEntryTaskClaim,
  type DEntryTaskHost,
  type DEntryTaskNativeAcceptance,
} from '@allrice/database';
import type { NativeProfileActivity } from './activity.js';
import type {
  DEntryTaskInboxReceipt,
  DEntryTaskNativeInbox,
} from './employee-task-queue.js';
import type { NativeInboxLookup } from './account-guest-control.js';
import { sameDEntryAccountHost } from '@allrice/contracts';

type ReadInbox = (
  root: string,
  wanted: NativeInboxLookup,
  signal: AbortSignal,
) => Promise<{
  messageId: string;
  cursor: number;
  terminal: 'succeeded' | 'failed' | null;
  terminalTurn?: number;
} | null>;

export async function readAccountDispatchReceipt(
  readInbox: ReadInbox,
  task: DEntryTaskClaim,
  signal: AbortSignal,
  messageId?: string,
): Promise<Extract<DEntryTaskInboxReceipt, { kind: 'accepted' }> | null> {
  const { attempt, source } = task;
  if (
    attempt?.operation !== 'dispatch' ||
    (source !== 'prompt' && source !== 'delegation')
  )
    return null;
  const fact = await readInbox(
    task.nativeSessionId,
    {
      source,
      requestId: task.requestId,
      scopeId: attempt.attemptId,
      ...(messageId !== undefined && { messageId }),
    },
    signal,
  );
  if (!fact || (messageId !== undefined && fact.messageId !== messageId))
    return null;
  return {
    kind: 'accepted',
    executionId: task.id,
    attemptId: attempt.attemptId,
    receiptId: fact.messageId,
    messageId: fact.messageId,
    cursor: fact.cursor,
  };
}

export function createAccountTaskObserver(input: {
  host: DEntryTaskHost;
  readInbox: ReadInbox;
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
      task.source === 'prompt' &&
      (task.state === 'uncertain' || task.state === 'dispatching') &&
      !task.noAcceptance &&
      attempt?.operation === 'dispatch' &&
      !attempt.messageId &&
      sameDEntryAccountHost(input.host, { ...task, ...attempt })
    ) {
      // The immutable A4 request is unique for this account. Accept only a
      // positive durable splice in the exact current native Session.
      return (
        (await readAccountDispatchReceipt(input.readInbox, task, signal)) ?? {
          kind: 'unknown',
        }
      );
    }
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
        source: task.source,
        terminalDetails: true,
        ...(task.source !== 'schedule' && { requestId: task.requestId }),
        ...(task.input.teamReturnToLead === true && {
          teamReturn: true as const,
        }),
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
      isCurrentDEntryInboxDispatch(input.host, task)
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
    return {
      kind: fact.terminal,
      ...accepted,
      terminalTurn: fact.terminalTurn,
    };
  };
}
