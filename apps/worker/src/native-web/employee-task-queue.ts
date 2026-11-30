import type {
  DEntryEmployeeSessionBinding,
  RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  EmployeeInstanceError,
  readDEntryEmployeeSessionOrigin,
  type DEntryTaskClaim,
  type DEntryTaskQueue,
} from '@allrice/database';
import {
  createDEntryEmployeeSessionGate,
  type DEntryEmployeeSessionNativePort,
} from '@allrice/d-entry-principal/policy';
import type { PersonVmBinding } from '@allrice/person-vm';
import type { createEmployeeSessionAuthority } from './employee-session-authority.js';

type Witness = Readonly<{
  executionId: string;
  attemptId: string;
  receiptId: string;
}>;
export type DEntryTaskInboxReceipt = Witness &
  Readonly<{ kind: 'accepted' | 'not-accepted' }>;
export type DEntryTaskTerminalReceipt = Witness &
  Readonly<{ kind: 'succeeded' | 'failed' }>;
export type DEntryTaskRecoveryObservation =
  | DEntryTaskInboxReceipt
  | DEntryTaskTerminalReceipt
  | (Witness & Readonly<{ kind: 'checkpoint'; checkpointId: string }>)
  | Readonly<{ kind: 'unknown' }>;

/** A8 binds this to the actual native inbox and A3 supervisor. Use task.id as
 * execution identity and task.attempt.attemptId for the exact attempted write.
 * A failed transport, timeout or lost caller is never a not-accepted receipt.
 * observe is read-only; not-accepted requires positive no-effect proof. A
 * recovery accepted means hosted by the current generation. A
 * checkpoint must prove the durable native position and resolved side effects.
 * resume continues that checkpoint without replaying the original input. */
export interface DEntryTaskNativeInbox {
  send(
    task: DEntryTaskClaim,
    signal: AbortSignal,
  ): Promise<DEntryTaskInboxReceipt>;
  observe(
    task: DEntryTaskClaim,
    signal: AbortSignal,
  ): Promise<DEntryTaskRecoveryObservation>;
  resume(
    task: DEntryTaskClaim,
    checkpointId: string,
    signal: AbortSignal,
  ): Promise<DEntryTaskInboxReceipt>;
}

/** A5 supplies its noninteractive occurrence and current business authority
 * while A3 supplies the Host lifetime. withCurrent retains that fence through
 * the joined inbox call. Never synthesize a login session for a schedule. */
export interface DEntryTaskScheduleAuthority {
  withCurrent<T>(
    host: PersonVmBinding,
    binding: DEntryEmployeeSessionBinding,
    occurrenceId: string,
    signal: AbortSignal,
    operation: (active: AbortSignal) => Promise<T>,
  ): Promise<T>;
}

function assertWitness(task: DEntryTaskClaim, witness: Witness) {
  if (
    witness.executionId !== task.id ||
    witness.attemptId !== task.attempt?.attemptId ||
    !witness.receiptId ||
    witness.receiptId.length > 256
  )
    throw Error('D_ENTRY_TASK_RECEIPT_MISMATCH');
}

function isDenied(error: unknown) {
  return (
    (error instanceof DataAccessError &&
      (error.code === 'authorization_denied' || error.code === 'not_found')) ||
    (error instanceof EmployeeInstanceError &&
      error.code === 'instance_archived') ||
    (error instanceof Error &&
      error.message === 'PRINCIPAL_EMPLOYEE_SESSION_DENIED')
  );
}

/** A per-account Host seam. A8 routes every new root input here, uses the same
 * original execution ID for resume and connects terminal and idle observers. */
export function createEmployeeTaskDispatcher(input: {
  host: PersonVmBinding;
  lifetime: AbortSignal;
  queue: DEntryTaskQueue;
  sessionAuthority: Pick<
    ReturnType<typeof createEmployeeSessionAuthority>,
    'dispatch'
  >;
  sessionNative: DEntryEmployeeSessionNativePort;
  scheduleAuthority: DEntryTaskScheduleAuthority;
  nativeInbox: DEntryTaskNativeInbox;
  readOrigin?: typeof readDEntryEmployeeSessionOrigin;
}) {
  const {
    host,
    lifetime,
    queue,
    sessionAuthority,
    scheduleAuthority,
    nativeInbox,
  } = input;
  const readOrigin = input.readOrigin ?? readDEntryEmployeeSessionOrigin;
  const gate = createDEntryEmployeeSessionGate(input.sessionNative);

  async function guardedSend(
    task: DEntryTaskClaim,
    signal: AbortSignal,
    send: (active: AbortSignal) => Promise<DEntryTaskInboxReceipt>,
  ) {
    const origin = await readOrigin(task);
    if (
      !origin ||
      origin.binding.parentNativeSessionId !== null ||
      origin.binding.threadId !== task.threadId ||
      origin.binding.employeeInstanceId !== task.employeeInstanceId ||
      origin.binding.workspaceId !== task.workspaceId
    )
      throw new DataAccessError('authorization_denied');
    const { binding, preset } = origin;
    if (task.source === 'prompt') {
      if (!task.loginSessionId)
        throw new DataAccessError('authorization_denied');
      // All authority comes from the original live login row and A1's current
      // checks. No stored claims or copied cookie authorizes a later dispatch.
      const context: RequestContext = {
        requestId: task.id,
        sessionId: task.loginSessionId,
        actor: { type: 'user', id: task.personId },
        organizationId: task.organizationId,
        workspaceId: task.workspaceId,
        memberships: [],
        authenticatedAt: new Date().toISOString(),
      };
      return sessionAuthority.dispatch(
        context,
        host,
        binding,
        task.nativeSessionId,
        signal,
        (_id, active) => send(active),
      );
    }
    const withCurrent = <T>(operation: (active: AbortSignal) => Promise<T>) =>
      scheduleAuthority.withCurrent(
        host,
        binding,
        task.requestId,
        signal,
        operation,
      );
    await withCurrent(async (active) => active.throwIfAborted());
    await gate.beforeDispatch(binding, preset, signal, () =>
      withCurrent(async (active) => active.throwIfAborted()),
    );
    return withCurrent(async (active) => {
      await gate.assertPreset(binding, active);
      active.throwIfAborted();
      return send(active);
    });
  }

  async function dispatch(
    task: DEntryTaskClaim,
    signal: AbortSignal,
    checkpoint?: string,
  ) {
    const armed = await queue.arm(
      host,
      task,
      checkpoint === undefined ? 'dispatch' : 'resume',
    );
    if (!armed) return;
    let invoked = false;
    let receipt: DEntryTaskInboxReceipt;
    try {
      receipt = await guardedSend(armed, signal, (active) => {
        active.throwIfAborted();
        invoked = true;
        return checkpoint === undefined
          ? nativeInbox.send(armed, active)
          : nativeInbox.resume(armed, checkpoint, active);
      });
      assertWitness(armed, receipt);
      if (receipt.kind !== 'accepted' && receipt.kind !== 'not-accepted')
        throw Error('D_ENTRY_TASK_RECEIPT_MISMATCH');
    } catch (error) {
      if (invoked || checkpoint !== undefined)
        await queue.uncertain(host, armed);
      else await queue.unsent(host, armed, !isDenied(error));
      throw error;
    }
    if (receipt.kind === 'accepted') {
      await queue.accepted(host, armed, receipt.receiptId);
    } else if (checkpoint !== undefined) {
      // A rejected resume does not disprove the original attempt's effects.
      await queue.uncertain(host, armed);
    } else {
      await queue.terminal(host, armed, 'failed', receipt.receiptId);
    }
  }

  async function reconcile(task: DEntryTaskClaim, signal: AbortSignal) {
    try {
      const observed = await nativeInbox.observe(task, signal);
      if (observed.kind === 'unknown') {
        await queue.uncertain(host, task);
        return;
      }
      assertWitness(task, observed);
      switch (observed.kind) {
        case 'not-accepted':
          if (task.attempt?.operation === 'dispatch')
            await queue.unsent(host, task, true);
          else await queue.uncertain(host, task);
          break;
        case 'accepted':
          await queue.accepted(host, task, observed.receiptId);
          break;
        case 'checkpoint':
          if (!observed.checkpointId)
            throw Error('D_ENTRY_TASK_INVALID_CHECKPOINT');
          await dispatch(task, signal, observed.checkpointId);
          break;
        case 'succeeded':
        case 'failed':
          await queue.terminal(host, task, observed.kind, observed.receiptId);
          break;
      }
    } catch (error) {
      await queue.uncertain(host, task);
      throw error;
    }
  }

  return {
    async dispatchOne(signal: AbortSignal) {
      const active = AbortSignal.any([lifetime, signal]);
      active.throwIfAborted();
      const next = await queue.reserve(host);
      if (!next) return false;
      await dispatch(next, active);
      return true;
    },
    async recoverOne(signal: AbortSignal) {
      const active = AbortSignal.any([lifetime, signal]);
      active.throwIfAborted();
      const recovered = await queue.recoverNext(host);
      if (!recovered) return false;
      if (recovered.kind === 'reconcile')
        await reconcile(recovered.task, active);
      return true;
    },
    async recheckUncertain(executionId: string, signal: AbortSignal) {
      const active = AbortSignal.any([lifetime, signal]);
      active.throwIfAborted();
      const task = await queue.reconcileUncertain(host, executionId);
      if (!task) return false;
      await reconcile(task, active);
      return true;
    },
    finish(task: DEntryTaskClaim, receipt: DEntryTaskTerminalReceipt) {
      assertWitness(task, receipt);
      if (receipt.kind !== 'succeeded' && receipt.kind !== 'failed')
        throw Error('D_ENTRY_TASK_RECEIPT_MISMATCH');
      return queue.terminal(host, task, receipt.kind, receipt.receiptId);
    },
  };
}
