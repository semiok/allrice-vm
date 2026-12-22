import {
  isCurrentDEntryInboxDispatch,
  readAdmittedSteers,
  type DEntryTaskClaim,
  type DEntryTaskHost,
  type DEntryTaskNativeAcceptance,
} from '@allrice/database';
import type { NativeProfileActivity } from './activity.js';
import type {
  DEntryTaskInboxReceipt,
  DEntryTaskNativeInbox,
} from './employee-task-queue.js';
import type {
  InterruptedSteerReceipt,
  NativeInboxLookup,
} from './account-capabilities/native-proof.js';
import {
  isNativeContinuationRequest,
  sameDEntryAccountHost,
  UuidSchema,
  type DEntryTaskTerminalOutcome,
} from '@allrice/contracts';

export function accountTaskContinuation(
  task: Pick<DEntryTaskClaim, 'source' | 'input'>,
) {
  return task.source === 'prompt' &&
    isNativeContinuationRequest(task.input.request)
    ? { continuation: true as const }
    : {};
}

export function accountTaskContinuationCut(
  task: Pick<DEntryTaskClaim, 'source' | 'input' | 'attempt' | 'checkpoint'>,
) {
  if (!accountTaskContinuation(task).continuation) return;
  const dispatch =
    task.attempt?.operation === 'dispatch'
      ? task.attempt
      : task.checkpoint?.source;
  const scopeId =
    dispatch?.operation === 'dispatch'
      ? dispatch.attemptId
      : UuidSchema.safeParse(task.input.nativeDispatchScopeId).data;
  if (scopeId) return { continuation: true as const, scopeId };
}

export function accountTaskInboxAcceptance(task: DEntryTaskClaim) {
  const attempt = task.attempt;
  if (!attempt) return;
  const receipt = attempt.messageId
    ? attempt
    : attempt.operation === 'resume' && task.source === 'prompt'
      ? task.checkpoint?.source
      : undefined;
  if (!receipt?.messageId || receipt.cursor === null || !receipt.receiptId)
    return;
  return {
    messageId: receipt.messageId,
    cursor: receipt.cursor,
    receiptId: receipt.receiptId,
  };
}

type ReadInbox = (
  root: string,
  wanted: NativeInboxLookup,
  signal: AbortSignal,
) => Promise<{
  messageId: string;
  cursor: number;
  terminal: DEntryTaskTerminalOutcome | null;
  terminalTurn?: number | null;
  coldReminder?: true;
  interruptedSteers?: InterruptedSteerReceipt[];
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
      ...(source === 'prompt' &&
        task.input.requeuedPromptRequestId !== undefined && {
          nativeRequestId: UuidSchema.parse(task.input.requeuedPromptRequestId),
        }),
      ...accountTaskContinuation(task),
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
  mayAttachForReminder?(
    task: DEntryTaskClaim,
    signal: AbortSignal,
  ): Promise<boolean>;
  requeueInterruptedSteers?(
    task: DEntryTaskClaim,
    receipts: readonly InterruptedSteerReceipt[],
    signal: AbortSignal,
  ): Promise<boolean>;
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
    const receipt = accountTaskInboxAcceptance(task);
    if (task.source === 'goal' || !attempt || !receipt)
      return { kind: 'unknown' };
    if (
      task.source === 'delegation' &&
      attempt.operation === 'dispatch' &&
      task.input.nativeDispatchScopeId !== undefined &&
      task.input.nativeDispatchScopeId !== attempt.attemptId
    )
      return { kind: 'unknown' };
    const root = task.nativeSessionId;
    // Adopted claims carry the successor generation with the predecessor's
    // immutable acceptance. The Host writer has already fenced that claim.
    const currentClaim =
      task.generation === input.host.generation &&
      task.personId === input.host.personId &&
      task.organizationId === input.host.organizationId &&
      task.vmId === input.host.vmId &&
      (attempt.generation !== input.host.generation ||
        sameDEntryAccountHost(input.host, { ...task, ...attempt }));
    const continuation = accountTaskContinuationCut(task);
    if (accountTaskContinuation(task).continuation && !continuation)
      return { kind: 'unknown' };
    const dispatchScopeId =
      task.source === 'delegation'
        ? UuidSchema.safeParse(task.input.nativeDispatchScopeId).data
        : task.source === 'prompt' && attempt.operation === 'dispatch'
          ? attempt.attemptId
          : continuation?.scopeId;
    const steers =
      input.requeueInterruptedSteers && task.source === 'prompt'
        ? readAdmittedSteers(task.input).map(
            ({ taskId, requestId, scopeId }) => ({
              taskId,
              requestId,
              scopeId,
            }),
          )
        : [];
    const settlement = currentClaim
      ? {
          cursor: receipt.cursor,
          ...(steers.length && { steers }),
          ...(dispatchScopeId && { dispatchScopeId }),
        }
      : undefined;
    const wanted: NativeInboxLookup = {
      messageId: receipt.messageId,
      source: task.source,
      terminalDetails: true,
      ...continuation,
      ...(task.source !== 'schedule' && { requestId: task.requestId }),
      ...(task.input.teamReturnToLead === true && { teamReturn: true }),
      ...(settlement && { settlement }),
    };
    let fact = await input.readInbox(root, wanted, signal);
    if (
      fact?.coldReminder &&
      settlement &&
      (await input.mayAttachForReminder?.(task, signal))
    )
      fact = await input.readInbox(
        root,
        { ...wanted, settlement: { ...settlement, attach: true } },
        signal,
      );
    if (
      !fact ||
      fact.cursor !== receipt.cursor ||
      fact.messageId !== receipt.messageId
    )
      return { kind: 'unknown' };
    if (
      fact.interruptedSteers?.length &&
      (fact.terminal !== 'failed' ||
        !(await input.requeueInterruptedSteers?.(
          task,
          fact.interruptedSteers,
          signal,
        )))
    )
      return { kind: 'unknown' };
    const accepted = {
      executionId: task.id,
      attemptId: attempt.attemptId,
      receiptId: receipt.receiptId,
      acceptance: {
        receiptId: receipt.receiptId,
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
    if (!activity.complete || activity.work.size) return { kind: 'unknown' };
    if (steers.length && fact.terminal === 'failed') {
      // A concurrent sweep can finish the durable transfer while the
      // activity probe is running. Read that receipt before closing A4.
      const confirmed = await input.readInbox(root, wanted, signal);
      if (
        confirmed?.messageId !== fact.messageId ||
        confirmed.cursor !== fact.cursor ||
        confirmed.terminalTurn !== fact.terminalTurn ||
        confirmed.terminal !== fact.terminal ||
        confirmed.interruptedSteers?.some(
          ({ scopeId }) =>
            !fact?.interruptedSteers?.some(
              (prior) => prior.scopeId === scopeId,
            ),
        )
      )
        return { kind: 'unknown' };
    }
    const teamAfter = await input.readTeam(root, signal);
    if (teamAfter.busy || teamBefore.revision !== teamAfter.revision)
      return { kind: 'unknown' };
    return {
      kind: fact.terminal,
      ...accepted,
      terminalTurn: fact.terminalTurn,
    };
  };
}
