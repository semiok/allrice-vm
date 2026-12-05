import type {
  DEntryEmployeeSessionBinding,
  DEntryIdentity,
  RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryTaskNativeAcceptance,
  DataAccessError,
  databaseErrorCode,
  DEntryAccountHostFenceError,
  DEntryEmployeeVmUnavailableError,
  EmployeeInstanceError,
  getDatabase,
  IdentityError,
  readDEntryEmployeeSessionOrigin,
  type DEntryTaskCheckpoint,
  type DEntryTaskClaim,
  type DEntryTaskHost,
  type DEntryTaskNativeAcceptance,
  type DEntryTaskNoAcceptance,
  type DEntryTaskQueue,
} from '@allrice/database';
import {
  createDEntryEmployeeSessionGate,
  type DEntryEmployeeSessionNativePort,
} from '@allrice/d-entry-principal/policy';
import { ApiSessionNotFound } from '@deepseek-ai/dsh-api-session-controller';
import type {
  createEmployeeSessionAuthority,
  EmployeeInboxTransaction,
} from './employee-session-authority.js';
import {
  NativePromptReprepare,
  nativePromptPreparationMs,
} from './employee-session-authority.js';
import { PersonVmError } from '@allrice/person-vm';
import { ZodError } from 'zod';
import { waitForPromptFact } from './prompt-observation.js';
import { accountControlDiagnostic } from './startup-diagnostic.js';
import { AccountTeamReturnRevoked } from './account-team-return-authority.js';

export function accountTaskDatabaseUnavailable(error: unknown) {
  const code = databaseErrorCode(error);
  return (
    code?.startsWith('08') ||
    code?.startsWith('CONNECTION_') ||
    [
      '57P01',
      '57P02',
      '57P03',
      '53300',
      'CONNECT_TIMEOUT',
      'ECONNREFUSED',
      'ECONNRESET',
      'EPIPE',
    ].includes(code ?? '')
  );
}

/** A transient failure can retry only before the native inbox is offered. */
export function retryAccountPromptPreparation(error: unknown) {
  return (
    (error instanceof DOMException && error.name === 'TimeoutError') ||
    error instanceof DEntryEmployeeVmUnavailableError ||
    error instanceof DEntryAccountHostFenceError ||
    error instanceof NativePromptReprepare ||
    accountTaskDatabaseUnavailable(error) ||
    ['55P03', '57014', '40001', '40P01'].includes(
      databaseErrorCode(error) ?? '',
    ) ||
    (error instanceof PersonVmError &&
      ['PROVIDER_FAILED', 'RUNTIME_NOT_READY', 'LEASE_CONFLICT'].includes(
        error.code,
      ))
  );
}

type Witness = Readonly<{
  executionId: string;
  attemptId: string;
  receiptId: string;
}>;
export type DEntryTaskInboxReceipt = Witness &
  (
    | (Readonly<{ kind: 'accepted' }> & DEntryTaskNativeAcceptance)
    | Readonly<{ kind: 'not-accepted'; retryable: boolean }>
  );
export type DEntryTaskTerminalReceipt = Witness &
  Readonly<{
    kind: 'succeeded' | 'failed';
    acceptance: DEntryTaskNativeAcceptance;
  }>;
type DelegationRecoveryReceipt = Witness &
  DEntryTaskNativeAcceptance &
  Readonly<{
    kind: 'delegation-receipt';
    terminal: boolean;
    claimed?: boolean;
    checkpointId?: string;
  }>;
export type DEntryTaskRecoveryObservation =
  | DEntryTaskInboxReceipt
  | DEntryTaskTerminalReceipt
  | DelegationRecoveryReceipt
  | (Witness & Readonly<{ kind: 'team-return-pending'; checkpointId: string }>)
  | (Witness &
      Readonly<{
        kind: 'checkpoint';
        checkpointId: string;
        acceptance: DEntryTaskNativeAcceptance;
      }>)
  | Readonly<{ kind: 'unknown' }>;

/** Dispatch input for one armed task and Guest job. withInboxAuthority still
 * obtains live authority before the inbox offer. */
type PreparedPrompt = Readonly<{
  binding: DEntryEmployeeSessionBinding;
  host: DEntryTaskHost;
  jobId: string;
  task: DEntryTaskClaim;
}>;

type PromptAuthority = Pick<
  DEntryIdentity,
  'employeeRevision' | 'employeeVersionId'
> & {
  context: RequestContext;
  prepared?: PreparedPrompt;
  withInboxAuthority?<T>(
    send: (active: AbortSignal, tx: EmployeeInboxTransaction) => Promise<T>,
  ): Promise<T>;
};

/** A8 binds this to the actual native inbox and A3 supervisor. Use task.id as
 * execution identity and task.attempt.attemptId for the exact attempted write.
 * A failed transport, timeout or lost caller is never a not-accepted receipt.
 * observe is read-only; not-accepted requires positive no-effect proof. A
 * recovery accepted means hosted by the current generation. A
 * checkpoint must prove the durable native position and resolved side effects.
 * resume continues that checkpoint without replaying the original input. */
export interface DEntryTaskNativeInbox {
  /** This inbox prepares its native scope before taking the final write fence. */
  prepareOutsideDispatchFence?: true;
  /** Job that will consume prepared dispatch input. */
  dispatchJobId?: string;
  send(
    task: DEntryTaskClaim,
    signal: AbortSignal,
    authority?: PromptAuthority,
  ): Promise<DEntryTaskInboxReceipt>;
  observe(
    task: DEntryTaskClaim,
    signal: AbortSignal,
  ): Promise<DEntryTaskRecoveryObservation>;
  resume(
    task: DEntryTaskClaim,
    checkpointId: string,
    signal: AbortSignal,
    markOffered: () => void,
  ): Promise<DEntryTaskInboxReceipt>;
  discardTeamReturn?(
    task: DEntryTaskClaim,
    checkpoint: DEntryTaskCheckpoint,
    signal: AbortSignal,
  ): Promise<DEntryTaskTerminalReceipt>;
}

/** A5 supplies its noninteractive occurrence and current business authority
 * while A3 supplies the Host lifetime. withCurrent retains that fence through
 * the joined inbox call. Never synthesize a login session for a schedule. */
export interface DEntryTaskScheduleAuthority {
  withCurrent<T>(
    host: DEntryTaskHost,
    binding: DEntryEmployeeSessionBinding,
    occurrenceId: string,
    signal: AbortSignal,
    operation: (active: AbortSignal) => Promise<T>,
  ): Promise<T>;
}

/** A5 revalidates an already accepted execution and its checkpoint against
 * current business authority. Recovery does not borrow a browser login. */
export interface DEntryTaskRecoveryAuthority {
  withCurrent<T>(
    host: DEntryTaskHost,
    binding: DEntryEmployeeSessionBinding,
    task: DEntryTaskClaim,
    checkpoint: DEntryTaskCheckpoint,
    signal: AbortSignal,
    operation: (active: AbortSignal) => Promise<T>,
  ): Promise<T>;
}

function assertWitness(task: DEntryTaskClaim, witness: Witness) {
  if (
    witness.executionId !== task.id ||
    witness.attemptId !== task.attempt?.attemptId ||
    typeof witness.receiptId !== 'string' ||
    !witness.receiptId ||
    witness.receiptId.length > 256
  )
    throw Error('D_ENTRY_TASK_RECEIPT_MISMATCH');
}

function isDenied(error: unknown) {
  if (error instanceof DEntryEmployeeVmUnavailableError) return false;
  return (
    error instanceof ApiSessionNotFound ||
    (error instanceof DataAccessError &&
      (error.code === 'authorization_denied' || error.code === 'not_found')) ||
    (error instanceof IdentityError && error.code === 'authorization_denied') ||
    (error instanceof EmployeeInstanceError &&
      error.code === 'instance_archived') ||
    (error instanceof Error &&
      error.message === 'PRINCIPAL_EMPLOYEE_SESSION_DENIED')
  );
}

/** A per-account Host seam. A8 routes every new root input here, uses the same
 * original execution ID for resume and connects terminal and idle observers. */
export function createEmployeeTaskDispatcher(input: {
  host: DEntryTaskHost;
  lifetime: AbortSignal;
  queue: DEntryTaskQueue;
  sessionAuthority: Pick<
    ReturnType<typeof createEmployeeSessionAuthority>,
    'dispatch'
  > &
    Partial<
      Pick<ReturnType<typeof createEmployeeSessionAuthority>, 'prepareDispatch'>
    >;
  sessionNative: DEntryEmployeeSessionNativePort;
  scheduleAuthority: DEntryTaskScheduleAuthority;
  recoveryAuthority: DEntryTaskRecoveryAuthority;
  nativeInbox: DEntryTaskNativeInbox;
  readOrigin?(
    task: DEntryTaskClaim,
    signal: AbortSignal,
  ): ReturnType<typeof readDEntryEmployeeSessionOrigin>;
  onUncertainDispatch?(task: DEntryTaskClaim, error: unknown): void;
}) {
  const {
    host,
    lifetime,
    queue,
    sessionAuthority,
    scheduleAuthority,
    recoveryAuthority,
    nativeInbox,
  } = input;
  const readOrigin =
    input.readOrigin ??
    (async (task, signal) => {
      // Server-side timeouts apply only to this pooled transaction.
      const { origin } = await getDatabase().begin('read only', async (tx) => {
        signal.throwIfAborted();
        await tx`select set_config('lock_timeout', '500ms', true),
          set_config('statement_timeout', '1500ms', true)`;
        signal.throwIfAborted();
        return { origin: await readDEntryEmployeeSessionOrigin(task, tx) };
      });
      return origin;
    });
  const gate = createDEntryEmployeeSessionGate(input.sessionNative);
  const unoffered = new Map<
    string,
    { ticket: DEntryTaskClaim; proof: DEntryTaskNoAcceptance }
  >();

  function retryUnsent(task: DEntryTaskClaim): DEntryTaskInboxReceipt {
    const attemptId = task.attempt!.attemptId;
    return {
      kind: 'not-accepted',
      executionId: task.id,
      attemptId,
      receiptId: attemptId,
      retryable: true,
    };
  }

  async function guardedSend(
    task: DEntryTaskClaim,
    signal: AbortSignal,
    send: (
      active: AbortSignal,
      authority?: PromptAuthority,
    ) => Promise<DEntryTaskInboxReceipt>,
    checkpoint?: DEntryTaskCheckpoint,
  ) {
    const reading = AbortSignal.any([
      signal,
      AbortSignal.timeout(nativePromptPreparationMs),
    ]);
    reading.throwIfAborted();
    const started = performance.now();
    const origin = await waitForPromptFact(
      readOrigin(task, reading),
      reading,
    ).catch((error: unknown) => {
      console.warn('[person-vm] native prompt preparation failed', {
        executionId: task.id,
        stage: 'read-dispatch-origin',
        elapsedMs: Math.round(performance.now() - started),
        ...accountControlDiagnostic(error, reading),
      });
      if (
        !signal.aborted &&
        !checkpoint &&
        retryAccountPromptPreparation(error)
      )
        return undefined;
      throw error;
    });
    if (origin === undefined) return retryUnsent(task);
    if (
      !origin ||
      origin.binding.parentNativeSessionId !== null ||
      origin.binding.organizationId !== task.organizationId ||
      origin.binding.personId !== task.personId ||
      origin.binding.vmId !== task.vmId ||
      origin.binding.nativeSessionId !== task.nativeSessionId ||
      origin.binding.threadId !== task.threadId ||
      origin.binding.employeeInstanceId !== task.employeeInstanceId ||
      origin.binding.workspaceId !== task.workspaceId
    )
      throw new DataAccessError('authorization_denied');
    const { binding, preset } = origin;
    if (!checkpoint && task.source !== 'schedule') {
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
      if (nativeInbox.prepareOutsideDispatchFence) {
        if (!sessionAuthority.prepareDispatch)
          throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
        const attempt = task.attempt;
        if (
          task.organizationId !== host.organizationId ||
          task.personId !== host.personId ||
          task.vmId !== host.vmId ||
          task.generation !== host.generation ||
          attempt?.operation !== 'dispatch' ||
          attempt.attemptId !== task.claimId ||
          attempt.instanceId !== host.instanceId ||
          attempt.leaseEpoch !== host.leaseEpoch ||
          attempt.generation !== host.generation
        )
          throw new DataAccessError('authorization_denied');
        const started = performance.now();
        const authority = await sessionAuthority
          .prepareDispatch(context, host, binding, task.nativeSessionId, signal)
          .catch((error: unknown) => {
            console.warn('[person-vm] native prompt preparation failed', {
              executionId: task.id,
              stage: 'prepare-dispatch-authority',
              elapsedMs: Math.round(performance.now() - started),
              ...accountControlDiagnostic(error, signal),
            });
            if (!signal.aborted && retryAccountPromptPreparation(error))
              return null;
            throw error;
          });
        if (!authority) return retryUnsent(task);
        const jobId = nativeInbox.dispatchJobId;
        return send(
          signal,
          jobId
            ? { ...authority, prepared: { binding, host, jobId, task } }
            : authority,
        );
      }
      return sessionAuthority.dispatch(
        context,
        host,
        binding,
        task.nativeSessionId,
        signal,
        async (_id, active, authority) => {
          const currentContext = await authority.currentContext();
          active.throwIfAborted();
          return send(active, {
            ...authority.current,
            context: currentContext,
          });
        },
      );
    }
    const withCurrent = <T>(operation: (active: AbortSignal) => Promise<T>) =>
      checkpoint
        ? recoveryAuthority.withCurrent(
            host,
            binding,
            task,
            checkpoint,
            signal,
            operation,
          )
        : scheduleAuthority.withCurrent(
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

  function settleUnacceptedDispatch(
    task: DEntryTaskClaim,
    proof: DEntryTaskNoAcceptance,
  ) {
    return proof.receiptId && !proof.retryable
      ? queue.terminal(host, task, 'failed', proof.receiptId)
      : queue.unsent(host, task, proof.retryable, proof.receiptId ?? undefined);
  }

  async function observeInbox(task: DEntryTaskClaim, signal: AbortSignal) {
    try {
      return await nativeInbox.observe(task, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      // A temporary read error cannot revoke the recovery decision already
      // fenced by A3. A later observation must still be able to use it.
      const attempt = task.attempt;
      if (
        task.state === 'recovering' &&
        attempt?.generation !== host.generation &&
        (task.source === 'delegation' ||
          (task.source === 'prompt' &&
            attempt?.messageId &&
            attempt.cursor !== null &&
            !(error instanceof ZodError) &&
            !isDenied(error)))
      )
        return null;
      // A failed read proves no native outcome. Keep the attempt active so
      // a later observation can settle it under the same generation.
      return { kind: 'unknown' } as const;
    }
  }

  async function disposeRejection(
    task: DEntryTaskClaim,
    receipt: Extract<DEntryTaskInboxReceipt, { kind: 'not-accepted' }>,
  ) {
    const proof = {
      retryable: receipt.retryable,
      receiptId: receipt.receiptId,
    };
    if (task.attempt?.operation === 'dispatch' || task.source === 'delegation')
      unoffered.set(task.id, { ticket: task, proof });
    if (await queue.noteNoAcceptance(host, task, proof))
      unoffered.delete(task.id);
    if (task.attempt?.operation === 'resume')
      await queue.uncertain(host, task, receipt.receiptId);
    else await settleUnacceptedDispatch(task, proof);
  }

  async function persistUnoffered(
    ticket: DEntryTaskClaim,
    proof: DEntryTaskNoAcceptance,
    signal?: AbortSignal,
  ) {
    if (!(await queue.noteNoAcceptance(host, ticket, proof, signal))) {
      // A missing CAS can mean rollback, another generation, or a
      // temporarily frozen writer. Only discard after a current read.
      const [same] = await queue.readActiveAttempts(host, signal, { ticket });
      if (same && !same.noAcceptance && !same.attempt?.messageId) return false;
    }
    unoffered.delete(ticket.id);
    return true;
  }

  async function dispatch(
    task: DEntryTaskClaim,
    signal: AbortSignal,
    checkpoint?: DEntryTaskCheckpoint,
    notAcceptedReceiptId?: string,
  ): Promise<boolean> {
    const armed = await queue
      .arm(
        host,
        task,
        checkpoint ? 'resume' : 'dispatch',
        checkpoint,
        notAcceptedReceiptId,
      )
      .catch((error: unknown) => {
        const code = databaseErrorCode(error);
        // A server-side arm rollback happened before any native resume. The
        // original A3 recovery decision must remain available for the retry.
        if (checkpoint && (code === '55P03' || code === '57014')) return null;
        // The write may have committed without its PG reply. No native call
        // follows this error. Retain the original claim for an exact CAS.
        if (!checkpoint || task.source === 'delegation')
          unoffered.set(task.id, {
            proof: {
              retryable: true,
              receiptId: checkpoint?.checkpointId ?? null,
            },
            ticket: {
              ...task,
              checkpoint: checkpoint ?? null,
              attempt: {
                attemptId: task.claimId,
                operation: checkpoint ? 'resume' : 'dispatch',
                instanceId: host.instanceId,
                leaseEpoch: host.leaseEpoch,
                generation: host.generation,
                receiptId: null,
                messageId: null,
                cursor: null,
              },
            },
          });
        throw error;
      });
    if (!armed) return false;
    let invoked = false;
    const markOffered = () => {
      invoked = true;
    };
    try {
      const receipt = await guardedSend(
        armed,
        signal,
        async (active, authority) => {
          active.throwIfAborted();
          if (!checkpoint || armed.source !== 'delegation') markOffered();
          const result = await (checkpoint
            ? nativeInbox.resume(
                armed,
                checkpoint.checkpointId,
                active,
                markOffered,
              )
            : nativeInbox.send(armed, active, authority));
          assertWitness(armed, result);
          // Retain positive no-intake evidence before an outer authority
          // transaction can lose its completion acknowledgement.
          if (armed.source === 'delegation' && result.kind === 'not-accepted')
            unoffered.set(armed.id, {
              ticket: armed,
              proof: {
                retryable: result.retryable,
                receiptId: result.receiptId,
              },
            });
          return result;
        },
        checkpoint,
      );
      switch (receipt.kind) {
        case 'accepted':
          await queue.accepted(host, armed, receipt);
          break;
        case 'not-accepted':
          await disposeRejection(armed, receipt);
          break;
        default:
          throw Error('D_ENTRY_TASK_RECEIPT_MISMATCH');
      }
      return true;
    } catch (error) {
      // A confirmed no-offer or rejection can outlive a failed PG receipt
      // write. Retry that exact proof before considering the ticket again.
      if (unoffered.has(armed.id) && armed.source !== 'delegation') throw error;
      // Keep a durable dispatching marker if the database is unreachable.
      // Preserve the original error even if recording uncertainty also fails.
      try {
        const teamReturn = armed.input.teamReturnToLead === true;
        if (
          !invoked &&
          checkpoint &&
          armed.source === 'delegation' &&
          teamReturn &&
          error instanceof AccountTeamReturnRevoked &&
          !signal.aborted &&
          nativeInbox.discardTeamReturn
        ) {
          // This resume has made no native offer. Save that witness before
          // attempting the separate removal so a failed read/remove can retry
          // after a Worker restart from the same checkpoint.
          await disposeRejection(armed, {
            kind: 'not-accepted',
            executionId: armed.id,
            attemptId: armed.attempt!.attemptId,
            receiptId: checkpoint.checkpointId,
            retryable: true,
          });
          const retired = await nativeInbox
            .discardTeamReturn(armed, checkpoint, signal)
            .catch((cause: unknown) => {
              input.onUncertainDispatch?.(armed, cause);
              return null;
            });
          if (retired) {
            assertWitness(armed, retired);
            assertDEntryTaskNativeAcceptance(retired.acceptance);
            await queue.terminal(
              host,
              armed,
              retired.kind,
              retired.receiptId,
              retired.acceptance,
            );
          }
          return true;
        }
        if (
          !invoked &&
          checkpoint &&
          armed.source === 'delegation' &&
          armed.attempt &&
          (!isDenied(error) || teamReturn) &&
          !unoffered.has(armed.id)
        ) {
          const receipt = {
            kind: 'not-accepted' as const,
            executionId: armed.id,
            attemptId: armed.attempt.attemptId,
            receiptId: checkpoint.checkpointId,
            retryable: true,
          };
          await disposeRejection(armed, receipt);
          if (!signal.aborted) {
            input.onUncertainDispatch?.(armed, error);
            return true;
          }
        } else if (invoked || checkpoint) {
          const recorded = await queue.uncertain(host, armed);
          // A temporary freeze can leave the original durable dispatching
          // record in place. The same Host will read back its exact receipt.
          if (input.onUncertainDispatch && !signal.aborted) {
            input.onUncertainDispatch(armed, error);
            return true;
          }
          // The exact original receipt can be recovered from the joined
          // delegation inbox. Keep the observer running after loss of its ACK.
          if (
            recorded &&
            armed.source === 'delegation' &&
            invoked &&
            !checkpoint &&
            !signal.aborted
          )
            return true;
        } else {
          const proof = { retryable: !isDenied(error), receiptId: null };
          // The frozen VM may reject the A3 writer until idle stop unwinds.
          // Persist the local no-call proof first, without releasing quota.
          unoffered.set(armed.id, { ticket: armed, proof });
          const recorded = await queue.noteNoAcceptance(host, armed, proof);
          if (recorded) unoffered.delete(armed.id);
          const settled = await settleUnacceptedDispatch(armed, proof);
          if (
            nativeInbox.dispatchJobId !== undefined &&
            armed.source !== 'schedule' &&
            (recorded || settled) &&
            !proof.retryable &&
            !signal.aborted
          )
            return true;
        }
      } catch (settlementError) {
        const invalidResumeReceipt =
          checkpoint &&
          invoked &&
          (error instanceof ZodError ||
            (error instanceof Error &&
              (error.message === 'D_ENTRY_TASK_RECEIPT_MISMATCH' ||
                error.message === 'D_ENTRY_TASK_INVALID_RECEIPT')));
        if (
          unoffered.has(armed.id) ||
          (accountTaskDatabaseUnavailable(settlementError) &&
            !invalidResumeReceipt)
        )
          throw settlementError;
        throw new AggregateError(
          [error, settlementError],
          'D_ENTRY_TASK_SETTLEMENT_FAILED',
        );
      }
      throw error;
    }
  }

  async function recoverDelegation(
    task: DEntryTaskClaim,
    receipt: DelegationRecoveryReceipt,
    signal: AbortSignal,
  ) {
    assertWitness(task, receipt);
    assertDEntryTaskNativeAcceptance(receipt);
    if (!receipt.checkpointId) {
      await queue.recoverDelegationAcceptance(host, task, receipt, receipt);
      return;
    }
    const attempt = task.attempt;
    if (
      task.source !== 'delegation' ||
      attempt?.operation !== 'dispatch' ||
      attempt.generation === host.generation ||
      attempt.messageId ||
      receipt.terminal ||
      !/^[a-f0-9]{64}$/.test(receipt.checkpointId)
    )
      throw Error('D_ENTRY_TASK_INVALID_CHECKPOINT');
    await dispatch(task, signal, {
      checkpointId: receipt.checkpointId,
      source: {
        ...attempt,
        receiptId: receipt.receiptId,
        messageId: receipt.messageId,
        cursor: receipt.cursor,
      },
      evidenceId: receipt.receiptId,
    });
  }

  async function reconcile(
    task: DEntryTaskClaim,
    signal: AbortSignal,
    inspection?: DEntryTaskRecoveryObservation,
  ) {
    try {
      const proof = task.noAcceptance;
      if (proof && task.attempt?.operation === 'dispatch') {
        await settleUnacceptedDispatch(task, proof);
        return;
      }
      if (
        proof?.retryable &&
        proof.receiptId &&
        task.checkpoint &&
        task.input.teamReturnToLead !== true
      ) {
        await dispatch(task, signal, task.checkpoint, proof.receiptId);
        return;
      }
      const observed = inspection ?? (await observeInbox(task, signal));
      if (!observed) return;
      if (observed.kind === 'unknown') {
        await queue.uncertain(host, task);
        return;
      }
      assertWitness(task, observed);
      switch (observed.kind) {
        case 'team-return-pending': {
          const { attempt, checkpoint } = task;
          if (
            task.source !== 'delegation' ||
            task.input.teamReturnToLead !== true ||
            attempt?.operation !== 'resume' ||
            attempt.messageId !== null ||
            checkpoint?.checkpointId !== observed.checkpointId ||
            checkpoint.source.messageId !== observed.receiptId
          )
            throw Error('D_ENTRY_TASK_INVALID_CHECKPOINT');
          const unsent =
            proof?.retryable && proof.receiptId === checkpoint.checkpointId;
          // The published replacement has joined the predecessor. Only
          // an unchanged original inbox item proves its resume did not land.
          if (
            !unsent &&
            (attempt.generation === host.generation ||
              !(await queue.noteNoAcceptance(host, task, {
                retryable: true,
                receiptId: checkpoint.checkpointId,
              })))
          )
            return;
          const retry =
            task.state === 'recovering'
              ? task
              : await queue.reconcileUncertain(host, task.id);
          if (retry)
            await dispatch(retry, signal, checkpoint, checkpoint.checkpointId);
          return;
        }
        case 'not-accepted':
          if (
            observed.retryable === true &&
            task.attempt?.operation === 'resume' &&
            task.checkpoint
          )
            await dispatch(task, signal, task.checkpoint, observed.receiptId);
          else await disposeRejection(task, observed);
          break;
        case 'accepted':
          await queue.accepted(host, task, observed);
          break;
        case 'delegation-receipt':
          await recoverDelegation(task, observed, signal);
          break;
        case 'checkpoint':
          if (
            !task.attempt ||
            typeof observed.checkpointId !== 'string' ||
            !observed.checkpointId ||
            observed.checkpointId.length > 256
          )
            throw Error('D_ENTRY_TASK_INVALID_CHECKPOINT');
          assertDEntryTaskNativeAcceptance(observed.acceptance);
          if (
            task.attempt.messageId !== null &&
            (task.attempt.messageId !== observed.acceptance.messageId ||
              (task.attempt.cursor ?? 0) > observed.acceptance.cursor)
          )
            throw Error('D_ENTRY_TASK_RECEIPT_MISMATCH');
          await dispatch(task, signal, {
            checkpointId: observed.checkpointId,
            source: {
              ...task.attempt,
              receiptId: observed.acceptance.receiptId,
              messageId: observed.acceptance.messageId,
              cursor: observed.acceptance.cursor,
            },
            evidenceId: observed.receiptId,
          });
          break;
        case 'succeeded':
        case 'failed':
          assertDEntryTaskNativeAcceptance(observed.acceptance);
          await queue.terminal(
            host,
            task,
            observed.kind,
            observed.receiptId,
            observed.acceptance,
          );
          break;
        default:
          throw Error('D_ENTRY_TASK_RECEIPT_MISMATCH');
      }
    } catch (error) {
      try {
        await queue.uncertain(host, task);
      } catch (settlementError) {
        throw new AggregateError(
          [error, settlementError],
          'D_ENTRY_TASK_SETTLEMENT_FAILED',
        );
      }
      throw error;
    }
  }

  async function applyObservation(
    task: DEntryTaskClaim,
    observed: DEntryTaskRecoveryObservation,
    active: AbortSignal,
  ) {
    if (
      task.state === 'recovering' ||
      observed.kind === 'team-return-pending'
    ) {
      await reconcile(task, active, observed);
      return;
    }
    if (observed.kind === 'delegation-receipt') {
      await recoverDelegation(task, observed, active);
      return;
    }
    if (
      (task.state === 'uncertain' || task.state === 'dispatching') &&
      observed.kind === 'accepted'
    ) {
      assertWitness(task, observed);
      await queue.accepted(host, task, observed);
      return;
    }
    if (observed.kind !== 'succeeded' && observed.kind !== 'failed') return;
    assertWitness(task, observed);
    assertDEntryTaskNativeAcceptance(observed.acceptance);
    await queue.terminal(
      host,
      task,
      observed.kind,
      observed.receiptId,
      observed.acceptance,
    );
  }

  return {
    async dispatchOne(
      signal: AbortSignal,
      deferUntil?: (deadline: number) => void,
    ) {
      const active = AbortSignal.any([lifetime, signal]);
      active.throwIfAborted();
      for (const { ticket, proof } of unoffered.values())
        if (!(await persistUnoffered(ticket, proof))) return false;
      const started = performance.now();
      const scan = await queue.prepareDispatch(host);
      if (!scan) return false;
      if (scan.kind === 'unaccepted')
        return settleUnacceptedDispatch(scan.task, scan.task.noAcceptance!);
      if (scan.kind === 'reserved') return dispatch(scan.task, active);
      if (scan.retryAfterMs !== null) deferUntil?.(started + scan.retryAfterMs);
      return false;
    },
    async flushDelegationEvidence(signal: AbortSignal) {
      for (const { ticket, proof } of unoffered.values())
        if (
          ticket.source === 'delegation' &&
          !(await persistUnoffered(ticket, proof, signal))
        )
          throw Error('D_ENTRY_DELEGATION_EVIDENCE_UNCONFIRMED');
    },
    async recoverOne(
      signal: AbortSignal,
      observeLater?: (executionId: string) => void,
    ) {
      const active = AbortSignal.any([lifetime, signal]);
      active.throwIfAborted();
      const recovered = await queue.recoverNext(host);
      if (!recovered) return false;
      if (recovered.kind === 'reconcile') {
        if (observeLater) observeLater(recovered.task.id);
        else await reconcile(recovered.task, active);
      }
      return true;
    },
    /** The native log owns terminal status, including an already delivered
     * schedule admitted at model ingress. A missing read does not release
     * the account or Session slot. A native terminal may precede the A5
     * disposition, including after recovery; observe until both settle. */
    async observeRunning(
      signal: AbortSignal,
      wantedIds?: readonly string[],
      commit?: (operation: () => Promise<void>) => Promise<void>,
      start?: (taskId: string, observe: () => Promise<void>) => void,
    ) {
      const active = AbortSignal.any([lifetime, signal]);
      active.throwIfAborted();
      const observedAttempts = (
        await queue.readActiveAttempts(
          host,
          undefined,
          wantedIds ? { ids: wantedIds } : undefined,
        )
      ).filter(
        (task) =>
          task.source !== 'goal' &&
          !unoffered.has(task.id) &&
          !(task.attempt?.operation === 'dispatch' && task.noAcceptance) &&
          (task.state === 'running' ||
            (task.state === 'dispatching' &&
              task.source === 'prompt' &&
              !task.attempt?.messageId) ||
            task.state === 'recovering' ||
            task.state === 'uncertain' ||
            (task.source === 'delegation' && task.state === 'dispatching')),
      );
      async function observe(task: DEntryTaskClaim) {
        const retryResume =
          task.source === 'delegation' &&
          task.input.teamReturnToLead !== true &&
          task.attempt?.operation === 'resume' &&
          task.noAcceptance?.retryable &&
          task.checkpoint;
        const observed = retryResume ? null : await observeInbox(task, active);
        if (
          !retryResume &&
          (!observed ||
            (observed.kind === 'unknown' && task.state !== 'recovering'))
        )
          return;
        const apply = async () => {
          active.throwIfAborted();
          if (commit) {
            // The Guest read can overlap a dispatch on this Host. A late
            // read does not apply again after its claim or evidence moved.
            const current = await queue.readObservationAttempt(
              host,
              task,
              active,
            );
            if (
              !current ||
              current.state !== task.state ||
              current.attempt?.messageId !== task.attempt?.messageId ||
              current.noAcceptance?.receiptId !==
                task.noAcceptance?.receiptId ||
              current.noAcceptance?.retryable !== task.noAcceptance?.retryable
            )
              return;
          }
          if (retryResume) {
            const retry =
              task.state === 'recovering'
                ? task
                : await queue.reconcileUncertain(host, task.id);
            if (retry) await reconcile(retry, active);
          } else if (observed) {
            await applyObservation(task, observed, active);
          }
        };
        await (commit ? commit(apply) : apply());
      }
      if (start) {
        for (const task of observedAttempts)
          start(task.id, () => observe(task));
        return observedAttempts.length > 0 || unoffered.size > 0;
      }
      // Join every read and settlement. One transient read must not hide
      // an independent native receipt violation in the same batch.
      const outcomes = await Promise.allSettled(observedAttempts.map(observe));
      const failures = outcomes.flatMap((outcome) =>
        outcome.status === 'rejected' ? [outcome.reason as unknown] : [],
      );
      if (failures.length === 1) throw failures[0];
      if (failures.length)
        throw new AggregateError(failures, 'D_ENTRY_TASK_OBSERVATION_FAILED');
      return observedAttempts.length > 0 || unoffered.size > 0;
    },
    async recheckUncertain(executionId: string, signal: AbortSignal) {
      const active = AbortSignal.any([lifetime, signal]);
      active.throwIfAborted();
      const task = await queue.reconcileUncertain(host, executionId);
      if (!task) return false;
      await reconcile(task, active);
      return true;
    },
    /** Only the supervisor that has joined the previous sender/observer can
     * call this. A caller timeout or transport closure is not a join. */
    async recheckJoinedAttempt(joined: DEntryTaskClaim, signal: AbortSignal) {
      const active = AbortSignal.any([lifetime, signal]);
      active.throwIfAborted();
      if (!joined.attempt) return false;
      const task = await queue.reconcileUncertain(host, joined.id, joined);
      if (!task) return false;
      await reconcile(task, active);
      return true;
    },
    finish(task: DEntryTaskClaim, receipt: DEntryTaskTerminalReceipt) {
      assertWitness(task, receipt);
      if (receipt.kind !== 'succeeded' && receipt.kind !== 'failed')
        throw Error('D_ENTRY_TASK_RECEIPT_MISMATCH');
      assertDEntryTaskNativeAcceptance(receipt.acceptance);
      return queue.terminal(
        host,
        task,
        receipt.kind,
        receipt.receiptId,
        receipt.acceptance,
      );
    },
  };
}
