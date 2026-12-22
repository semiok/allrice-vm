import { accountUpgradeAdmission } from '../person-vm/host-lifecycle/account-upgrade-drain.js';
import {
  DEntryTaskTerminalOutcomeSchema,
  isNativeContinuationRequest,
  sameDEntryAccountHost,
  type DEntryTaskTerminalOutcome,
} from '@allrice/contracts';
import type {
  DEntryEmployeeSessionBinding,
  DEntryIdentity,
  RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryTaskNativeAcceptance,
  DataAccessError,
  databaseErrorCode,
  DEntryA2WriteFrozenError,
  DEntryAccountHostFenceError,
  DEntryAccountModelPolicyBusy,
  DEntryDelegationIssuerRevoked,
  DEntryEmployeeVmUnavailableError,
  dispatchReplayedKey,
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
import {
  createLinkedAbortSignal,
  PersonVmError,
  postgresShortReadErrorCode,
  withLinkedAbortSignal,
} from '@allrice/person-vm';
import { ZodError } from 'zod';
import { waitForPromptFact } from './prompt-observation.js';
import { accountControlDiagnostic } from './startup-diagnostic.js';
import { AccountTeamReturnRevoked } from './account-team-return-authority.js';
import type { AuthorizeNativeSend } from './account-prompt-scope.js';

export function accountTaskDatabaseUnavailable(error: unknown) {
  const code = databaseErrorCode(error);
  return (
    Boolean(postgresShortReadErrorCode(error)) ||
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
      'ETIMEDOUT',
    ].includes(code ?? '')
  );
}

/** A transient failure can retry only before the native inbox is offered. */
export function retryAccountPromptPreparation(
  error: unknown,
  attempt?: AbortSignal,
  source?: DEntryTaskClaim['source'],
) {
  return (
    attempt?.aborted === true ||
    (source === 'delegation' && error instanceof DEntryA2WriteFrozenError) ||
    (error instanceof DOMException && error.name === 'TimeoutError') ||
    error instanceof DEntryEmployeeVmUnavailableError ||
    error instanceof DEntryAccountHostFenceError ||
    error instanceof DEntryAccountModelPolicyBusy ||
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
    | Readonly<{
        kind: 'not-accepted';
        retryable: boolean;
        verifiedDispatch?: true;
        localNoOffer?: true;
      }>
  );

function noAcceptanceProof(
  receipt: Extract<DEntryTaskInboxReceipt, { kind: 'not-accepted' }>,
): DEntryTaskNoAcceptance {
  return {
    retryable: receipt.retryable,
    receiptId: receipt.localNoOffer ? null : receipt.receiptId,
  };
}
export type DEntryTaskTerminalReceipt = Witness &
  Readonly<{
    kind: DEntryTaskTerminalOutcome;
    acceptance: DEntryTaskNativeAcceptance;
    terminalTurn?: number | null;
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
  | (Witness & Readonly<{ kind: 'delegation-pending'; checkpointId: string }>)
  | (Witness &
      Readonly<{
        kind: 'checkpoint';
        checkpointId: string;
        acceptance: DEntryTaskNativeAcceptance;
      }>)
  | Readonly<{ kind: 'unknown' }>
  | Readonly<{ kind: 'revoked' }>;

export function usesDelegationRecoveryCut(task: DEntryTaskClaim) {
  return (
    task.source === 'delegation' &&
    (task.input.teamReturnToLead === true ||
      task.input.teamReturnAuthorization !== undefined)
  );
}

// The scoped Guest RPC has joined. Its journal can now distinguish a
// missing intake from one that was accepted before the reply was lost.
export class JoinedAccountInboxOffer extends Error {
  constructor(cause: unknown) {
    super('D_ENTRY_ACCOUNT_INBOX_OFFER_JOINED', { cause });
  }
}

export function isUnconfirmedAccountDispatch(
  host: DEntryTaskHost,
  task: DEntryTaskClaim,
) {
  const { attempt } = task;
  return (
    (task.source === 'prompt' || task.source === 'delegation') &&
    (task.state === 'dispatching' || task.state === 'uncertain') &&
    attempt?.operation === 'dispatch' &&
    !attempt.messageId &&
    !task.noAcceptance &&
    sameDEntryAccountHost(host, { ...task, ...attempt })
  );
}

const maxDispatchChecks = 5;
const dispatchCheckTimeoutMs = 3_000;

/** A8 binds this to the actual native inbox and A3 supervisor. Use task.id as
 * execution identity and task.attempt.attemptId for the exact attempted write.
 * A failed transport, timeout or lost caller is never a not-accepted receipt.
 * observe may retire native helper reminders with exact terminal evidence;
 * not-accepted requires positive no-effect proof. A
 * recovery accepted means hosted by the current generation. A
 * checkpoint must prove the durable native position and resolved side effects.
 * resume continues that checkpoint without replaying the original input. */
type PromptAuthority = Pick<
  DEntryIdentity,
  'employeeRevision' | 'employeeVersionId'
> & {
  context: RequestContext;
  binding?: DEntryEmployeeSessionBinding;
  sessionStarted?: boolean;
  withInboxAuthority?<T>(
    send: (active: AbortSignal, tx: EmployeeInboxTransaction) => Promise<T>,
    offer?: 'exact-job' | 'prepare-exact-job',
  ): Promise<T>;
};

type CommitTaskWrite = <T>(operation: () => Promise<T>) => Promise<T>;
const commitInline: CommitTaskWrite = (operation) => operation();

export interface DEntryTaskNativeInbox {
  /** This inbox prepares its native scope before taking the final write fence. */
  prepareOutsideDispatchFence?: true;
  authorizeResumeAtSend?: true;
  send(
    task: DEntryTaskClaim,
    signal: AbortSignal,
    authority?: PromptAuthority,
  ): Promise<DEntryTaskInboxReceipt>;
  observe(
    task: DEntryTaskClaim,
    signal: AbortSignal,
    joinedOffer?: true,
  ): Promise<DEntryTaskRecoveryObservation>;
  resume(
    task: DEntryTaskClaim,
    checkpointId: string,
    signal: AbortSignal,
    markOffered: () => void,
    transaction?: EmployeeInboxTransaction,
    authorizeSend?: AuthorizeNativeSend,
  ): Promise<DEntryTaskInboxReceipt>;
  retireUnsentSteerUploads?(
    task: DEntryTaskClaim,
    signal: AbortSignal,
  ): Promise<void>;
  discardRevokedRecovery?(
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
    operation: (
      active: AbortSignal,
      tx?: EmployeeInboxTransaction,
    ) => Promise<T>,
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

/** The arm commit locates an offer. Only its still-current claim can send. */
export async function assertEmployeeInboxClaim(
  tx: EmployeeInboxTransaction,
  host: DEntryTaskHost,
  task: DEntryTaskClaim,
  signal: AbortSignal,
) {
  if (task.attempt?.operation !== 'dispatch')
    throw new DataAccessError('authorization_denied');
  signal.throwIfAborted();
  const [current] = await tx`select id from allrice_d_entry_task_queue
    where id=${task.id} and person_id=${host.personId}
      and organization_id=${host.organizationId} and vm_id=${host.vmId}
      and workspace_id=${task.workspaceId} and employee_instance_id=${task.employeeInstanceId}
      and thread_id=${task.threadId} and native_session_id=${task.nativeSessionId}
      and login_session_id is not distinct from ${task.loginSessionId}::uuid
      and source=${task.source} and request_id=${task.requestId}
      and input->>'requeuedPromptRequestId' is not distinct from
        ${typeof task.input.requeuedPromptRequestId === 'string' ? task.input.requeuedPromptRequestId : null}::text
      and claim_id=${task.claimId} and claim_generation=${host.generation}
      and claim_instance_id=${host.instanceId} and claim_epoch=${host.leaseEpoch}
      and native_attempt_id=${task.attempt.attemptId} and native_operation='dispatch'
      and native_generation=${host.generation}
      and native_instance_id=${host.instanceId} and native_epoch=${host.leaseEpoch}
      and state='dispatching' and native_message_id is null and no_acceptance_retryable is null
    for share nowait`;
  signal.throwIfAborted();
  if (!current) throw new DataAccessError('authorization_denied');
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
  assertRecoveryHostCurrent?(
    active: AbortSignal,
    tx: EmployeeInboxTransaction,
  ): Promise<void>;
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
  const offering = new Set<string>();
  const terminalPhases = new Map<string, string>();
  const dispatchChecks = new Map<
    string,
    {
      attemptId: string;
      joined?: true;
      checks: number;
      next: number;
    }
  >();

  function dispatchCheck(task: DEntryTaskClaim) {
    const attemptId = task.attempt!.attemptId;
    const prior = dispatchChecks.get(task.id);
    if (prior?.attemptId === attemptId) return prior;
    const check: NonNullable<typeof prior> = { attemptId, checks: 0, next: 0 };
    dispatchChecks.set(task.id, check);
    return check;
  }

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
    caller: AbortSignal,
    send: (
      active: AbortSignal,
      authority?: PromptAuthority,
      tx?: EmployeeInboxTransaction,
      authorizeSend?: AuthorizeNativeSend,
    ) => Promise<DEntryTaskInboxReceipt>,
    checkpoint?: DEntryTaskCheckpoint,
  ) {
    // The native dispatch and inbox authorities combine their input signals.
    // Keep their dependencies on this attempt, rather than the dispatcher.
    using attempt = createLinkedAbortSignal([caller], { ownSignal: true });
    const signal = attempt.signal;
    using readingLink = createLinkedAbortSignal([signal], {
      timeoutMs: nativePromptPreparationMs,
    });
    const reading = readingLink.signal;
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
            if (
              !signal.aborted &&
              retryAccountPromptPreparation(error, undefined, task.source)
            )
              return null;
            throw error;
          });
        if (!authority) return retryUnsent(task);
        return await send(signal, authority);
      }
      return await sessionAuthority.dispatch(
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
    const withCurrent = <T>(
      operation: (
        active: AbortSignal,
        tx?: EmployeeInboxTransaction,
      ) => Promise<T>,
    ) =>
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
    if (checkpoint && nativeInbox.authorizeResumeAtSend) {
      await gate.assertPreset(binding, reading);
      return send(signal, undefined, undefined, (write) =>
        withCurrent(async (active, tx) => {
          if (tx && input.assertRecoveryHostCurrent)
            await input.assertRecoveryHostCurrent(active, tx);
          active.throwIfAborted();
          signal.throwIfAborted();
          write();
        }),
      );
    }
    return await withCurrent(async (active, tx) => {
      const assertCurrent = input.assertRecoveryHostCurrent;
      if (tx && assertCurrent)
        await gate.assertPreset(binding, active, (checking) =>
          assertCurrent(checking, tx),
        );
      else await gate.assertPreset(binding, active);
      active.throwIfAborted();
      return tx ? send(active, undefined, tx) : send(active);
    });
  }

  async function settleUnacceptedDispatch(
    task: DEntryTaskClaim,
    proof: DEntryTaskNoAcceptance,
  ) {
    // A local no-offer witness allows the reserved replay to reach the
    // original Inbox once. The queue keeps the replay bit on that ticket.
    const unusedOffer =
      task.source === 'delegation' && proof.receiptId === null;
    const retry =
      proof.retryable &&
      (task.input[dispatchReplayedKey] !== true || unusedOffer);
    const settled =
      proof.receiptId && !proof.retryable
        ? await settleTerminal(task, 'failed', proof.receiptId)
        : await queue.unsent(host, task, retry, proof.receiptId ?? undefined);
    if (settled && !retry) await retireFailedSteerUploads(task);
    return settled;
  }

  async function settleVerifiedDispatch(
    task: DEntryTaskClaim,
    proof: { receiptId: string; retryable: boolean },
  ) {
    const state = await queue.requeueVerifiedDispatch(host, task, proof);
    if (!state) return;
    dispatchChecks.delete(task.id);
    if (state === 'failed') await retireFailedSteerUploads(task);
  }

  async function retireFailedSteerUploads(task: DEntryTaskClaim) {
    if (
      task.source === 'prompt' &&
      typeof task.input.requeuedPromptRequestId === 'string'
    )
      await nativeInbox
        .retireUnsentSteerUploads?.(task, lifetime)
        .catch((error: unknown) =>
          console.warn(
            '[person-vm] failed steer upload retirement unconfirmed',
            {
              executionId: task.id,
              ...accountControlDiagnostic(error, lifetime),
            },
          ),
        );
  }

  async function settleTerminal(
    task: DEntryTaskClaim,
    outcome: DEntryTaskTerminalOutcome,
    receiptId: string,
    acceptance?: DEntryTaskNativeAcceptance,
    terminalTurn?: number | null,
  ) {
    const attemptId = task.attempt?.attemptId;
    const settled = await queue.terminal(
      host,
      task,
      outcome,
      receiptId,
      acceptance,
      terminalTurn,
      (stage) => {
        const phase = `${attemptId}:${stage}`;
        if (terminalPhases.get(task.id) === phase) return;
        terminalPhases.set(task.id, phase);
        console.info('[person-vm] account task terminal deferred', {
          executionId: task.id,
          attemptId,
          stage,
        });
      },
    );
    if (settled) terminalPhases.delete(task.id);
    return settled;
  }

  async function observeInbox(
    task: DEntryTaskClaim,
    signal: AbortSignal,
    joinedOffer?: true,
  ) {
    try {
      return await nativeInbox.observe(task, signal, joinedOffer);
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
    const proof = noAcceptanceProof(receipt);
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

  async function arm(
    task: DEntryTaskClaim,
    checkpoint?: DEntryTaskCheckpoint,
    notAcceptedReceiptId?: string,
  ) {
    return queue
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
        if (
          !checkpoint ||
          task.source === 'delegation' ||
          task.source === 'prompt'
        )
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
  }

  async function dispatch(
    task: DEntryTaskClaim,
    signal: AbortSignal,
    checkpoint?: DEntryTaskCheckpoint,
    notAcceptedReceiptId?: string,
  ): Promise<boolean> {
    const armed = await accountUpgradeAdmission.run(() =>
      arm(task, checkpoint, notAcceptedReceiptId),
    );
    return armed ? offer(armed, signal, checkpoint) : false;
  }

  async function offer(
    armed: DEntryTaskClaim,
    signal: AbortSignal,
    checkpoint?: DEntryTaskCheckpoint,
    commit = commitInline,
  ): Promise<boolean> {
    let invoked = false;
    const markOffered = () => {
      invoked = true;
    };
    try {
      const receipt = await guardedSend(
        armed,
        signal,
        async (active, authority, tx, authorizeSend) => {
          active.throwIfAborted();
          if (!checkpoint || (!authorizeSend && armed.source !== 'delegation'))
            markOffered();
          const result = await (checkpoint
            ? nativeInbox.resume(
                armed,
                checkpoint.checkpointId,
                active,
                markOffered,
                tx,
                authorizeSend,
              )
            : nativeInbox.send(armed, active, authority));
          assertWitness(armed, result);
          // Retain positive no-intake evidence before an outer authority
          // transaction can lose its completion acknowledgement.
          if (armed.source === 'delegation' && result.kind === 'not-accepted')
            unoffered.set(armed.id, {
              ticket: armed,
              proof: noAcceptanceProof(result),
            });
          return result;
        },
        checkpoint,
      );
      if (receipt.kind === 'accepted') {
        assertDEntryTaskNativeAcceptance(receipt);
        // The exact claim CAS serializes in PG. Publish the ACK without
        // waiting behind a different Session's checkpoint recovery.
        await queue.accepted(host, armed, receipt).catch((error: unknown) => {
          if (
            armed.source !== 'prompt' ||
            checkpoint ||
            signal.aborted ||
            !input.onUncertainDispatch ||
            !accountTaskDatabaseUnavailable(error)
          )
            throw error;
          // The native receipt is positive. A lost PG reply leaves the
          // dispatch eligible for receipt observation without a failed RPC.
          input.onUncertainDispatch(armed, error);
        });
      } else if (receipt.kind === 'not-accepted') {
        if (receipt.verifiedDispatch) {
          dispatchCheck(armed).joined = true;
          await commit(() => settleVerifiedDispatch(armed, receipt));
        } else await commit(() => disposeRejection(armed, receipt));
      } else {
        throw Error('D_ENTRY_TASK_RECEIPT_MISMATCH');
      }
      return true;
    } catch (error) {
      if (error instanceof JoinedAccountInboxOffer)
        dispatchCheck(armed).joined = true;
      return await commit(() =>
        settleDispatchFailure(armed, signal, invoked, checkpoint, error),
      );
    }
  }

  async function settleDispatchFailure(
    armed: DEntryTaskClaim,
    signal: AbortSignal,
    invoked: boolean,
    checkpoint: DEntryTaskCheckpoint | undefined,
    error: unknown,
  ): Promise<boolean> {
    // A confirmed no-offer or rejection can outlive a failed PG receipt
    // write. Retry that exact proof before considering the ticket again.
    if (unoffered.has(armed.id) && armed.source !== 'delegation') throw error;
    // Keep a durable dispatching marker if the database is unreachable.
    // Preserve the original error even if recording uncertainty also fails.
    try {
      if (!invoked && checkpoint && armed.source === 'prompt') {
        const retryable = !isDenied(error);
        const proof = { retryable, receiptId: checkpoint.checkpointId };
        unoffered.set(armed.id, { ticket: armed, proof });
        if (await queue.noteNoAcceptance(host, armed, proof)) {
          unoffered.delete(armed.id);
          if (retryable) await queue.reconcileUncertain(host, armed.id, armed);
          else if (
            !signal.aborted &&
            (await discardRevokedRecovery(armed, checkpoint, signal))
          )
            return true;
        }
        if (!signal.aborted) input.onUncertainDispatch?.(armed, error);
        return true;
      }
      const teamReturn = armed.input.teamReturnToLead === true;
      if (
        !invoked &&
        checkpoint &&
        usesDelegationRecoveryCut(armed) &&
        (teamReturn
          ? error instanceof AccountTeamReturnRevoked
          : error instanceof DEntryDelegationIssuerRevoked) &&
        !signal.aborted &&
        nativeInbox.discardRevokedRecovery
      ) {
        // Record the permanent denial of this unoffered resume. A successor
        // can retry removing the original item, never resume it on this proof.
        await disposeRejection(armed, {
          kind: 'not-accepted',
          executionId: armed.id,
          attemptId: armed.attempt!.attemptId,
          receiptId: checkpoint.checkpointId,
          retryable: false,
        });
        await discardRevokedRecovery(armed, checkpoint, signal);
        return true;
      }
      if (
        !invoked &&
        checkpoint &&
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
        if (await queue.noteNoAcceptance(host, armed, proof))
          unoffered.delete(armed.id);
        await settleUnacceptedDispatch(armed, proof);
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

  async function discardRevokedRecovery(
    task: DEntryTaskClaim,
    checkpoint: DEntryTaskCheckpoint,
    signal: AbortSignal,
  ) {
    const retired = await nativeInbox
      .discardRevokedRecovery?.(task, checkpoint, signal)
      .catch((cause: unknown) => {
        input.onUncertainDispatch?.(task, cause);
        return null;
      });
    if (!retired) return false;
    assertWitness(task, retired);
    assertDEntryTaskNativeAcceptance(retired.acceptance);
    if (
      retired.kind !== 'failed' ||
      retired.receiptId !== checkpoint.source.receiptId ||
      retired.acceptance.messageId !== checkpoint.source.messageId ||
      retired.acceptance.cursor !== checkpoint.source.cursor
    )
      throw Error('D_ENTRY_TASK_RECEIPT_MISMATCH');
    return settleTerminal(
      task,
      retired.kind,
      retired.receiptId,
      retired.acceptance,
    );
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

  function unofferedPromptCheckpoint(task: DEntryTaskClaim) {
    return task.source === 'prompt' &&
      task.attempt?.operation === 'resume' &&
      task.checkpoint &&
      task.noAcceptance?.retryable === false &&
      task.noAcceptance.receiptId === task.checkpoint.checkpointId
      ? task.checkpoint
      : undefined;
  }

  async function settleUnofferedPrompt(
    task: DEntryTaskClaim,
    checkpoint: DEntryTaskCheckpoint,
    signal: AbortSignal,
  ) {
    if (
      !(await discardRevokedRecovery(task, checkpoint, signal)) &&
      task.input.ownerSkipRequest
    )
      await observeInbox(task, signal);
  }

  async function reconcile(
    task: DEntryTaskClaim,
    signal: AbortSignal,
    inspection?: DEntryTaskRecoveryObservation,
  ) {
    const declinedCheckpoint = unofferedPromptCheckpoint(task);
    if (declinedCheckpoint)
      return settleUnofferedPrompt(task, declinedCheckpoint, signal);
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
        !usesDelegationRecoveryCut(task)
      ) {
        await dispatch(task, signal, task.checkpoint, proof.receiptId);
        return;
      }
      const observed = inspection ?? (await observeInbox(task, signal));
      if (!observed) return;
      if (observed.kind === 'unknown' || observed.kind === 'revoked') {
        await queue.uncertain(host, task);
        return;
      }
      assertWitness(task, observed);
      switch (observed.kind) {
        case 'delegation-pending': {
          const { attempt, checkpoint } = task;
          if (
            !usesDelegationRecoveryCut(task) ||
            attempt?.operation !== 'resume' ||
            attempt.messageId !== null ||
            checkpoint?.checkpointId !== observed.checkpointId ||
            checkpoint.source.messageId !== observed.receiptId
          )
            throw Error('D_ENTRY_TASK_INVALID_CHECKPOINT');
          if (proof?.retryable === false) {
            if (proof.receiptId === checkpoint.checkpointId)
              await discardRevokedRecovery(task, checkpoint, signal);
            return;
          }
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
        case 'cancelled':
          assertDEntryTaskNativeAcceptance(observed.acceptance);
          await settleTerminal(
            task,
            observed.kind,
            observed.receiptId,
            observed.acceptance,
            observed.terminalTurn,
          );
          break;
        default:
          throw Error('D_ENTRY_TASK_RECEIPT_MISMATCH');
      }
    } catch (error) {
      // The arm threw before a Guest call. Its proposed attempt owns the
      // only no-offer CAS. If the arm rolled back, leave the prior recovery
      // decision intact so the original checkpoint can be tried again.
      if (unoffered.has(task.id)) throw error;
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
    if (task.state === 'recovering' || observed.kind === 'delegation-pending') {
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
    if (
      observed.kind !== 'succeeded' &&
      observed.kind !== 'failed' &&
      observed.kind !== 'cancelled'
    )
      return;
    assertWitness(task, observed);
    assertDEntryTaskNativeAcceptance(observed.acceptance);
    await settleTerminal(
      task,
      observed.kind,
      observed.receiptId,
      observed.acceptance,
      observed.terminalTurn,
    );
  }

  return {
    hasUnoffered() {
      return unoffered.size > 0;
    },
    async settleUnoffered() {
      for (const { ticket, proof } of unoffered.values())
        if (!(await persistUnoffered(ticket, proof))) return false;
      return true;
    },
    async dispatchOne(
      signal: AbortSignal,
      deferUntil?: (deadline: number) => void,
      lane?: {
        commit: CommitTaskWrite;
        start(ticket: string, offer: () => Promise<void>): void;
      },
    ) {
      const commit = lane?.commit ?? commitInline;
      return withLinkedAbortSignal([lifetime, signal], async (active) => {
        const next = await commit(async () => {
          active.throwIfAborted();
          for (const { ticket, proof } of unoffered.values())
            if (!(await persistUnoffered(ticket, proof))) return false;
          const started = performance.now();
          const scan = await queue.prepareDispatch(host);
          if (!scan) return false;
          if (scan.kind === 'unaccepted')
            return settleUnacceptedDispatch(scan.task, scan.task.noAcceptance!);
          if (scan.kind === 'idle') {
            if (scan.retryAfterMs !== null)
              deferUntil?.(started + scan.retryAfterMs);
            return false;
          }
          const armed = await arm(scan.task);
          if (!armed) return false;
          if (!lane) return armed;
          // A4 already owns both the quota slot and the Session order. Only
          // the exact sender can reconcile this attempt until it joins.
          offering.add(armed.id);
          lane.start(armed.id, () =>
            withLinkedAbortSignal([lifetime, signal], async (current) => {
              try {
                await offer(armed, current, undefined, commit);
              } finally {
                offering.delete(armed.id);
              }
            }),
          );
          return true;
        });
        return typeof next === 'boolean' ? next : offer(next, active);
      });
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
      using activeLink = createLinkedAbortSignal([lifetime, signal]);
      const active = activeLink.signal;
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
      using activeLink = createLinkedAbortSignal([lifetime, signal]);
      const active = activeLink.signal;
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
              (!task.attempt?.messageId ||
                (task.attempt.operation === 'resume' &&
                  isNativeContinuationRequest(task.input.request)))) ||
            task.state === 'recovering' ||
            task.state === 'uncertain' ||
            (task.source === 'delegation' && task.state === 'dispatching')),
      );
      if (!wantedIds && terminalPhases.size) {
        const observing = new Set(observedAttempts.map(({ id }) => id));
        for (const id of terminalPhases.keys())
          if (!observing.has(id)) terminalPhases.delete(id);
      }
      async function observe(task: DEntryTaskClaim, active: AbortSignal) {
        active.throwIfAborted();
        if (offering.has(task.id)) return;
        const check = isUnconfirmedAccountDispatch(host, task)
          ? dispatchCheck(task)
          : undefined;
        if (check && check.next > performance.now()) return;
        const declinedCheckpoint = unofferedPromptCheckpoint(task);
        if (declinedCheckpoint) {
          await settleUnofferedPrompt(task, declinedCheckpoint, active);
          return;
        }
        const retryResume =
          (task.source === 'prompt' || task.source === 'delegation') &&
          !usesDelegationRecoveryCut(task) &&
          task.attempt?.operation === 'resume' &&
          task.noAcceptance?.retryable &&
          task.checkpoint;
        let observed: DEntryTaskRecoveryObservation | null = null;
        if (check) {
          using checking = createLinkedAbortSignal([active], {
            timeoutMs: dispatchCheckTimeoutMs,
          });
          observed = await observeInbox(
            task,
            checking.signal,
            check.joined,
          ).catch((error: unknown) => {
            active.throwIfAborted();
            if (!checking.signal.aborted) throw error;
            return { kind: 'unknown' } as const;
          });
          check.checks++;
          check.next =
            performance.now() +
            Math.min(8_000, 1_000 * 2 ** Math.min(check.checks - 1, 3));
        } else if (!retryResume) {
          observed = await observeInbox(task, active);
        }
        const closeUnconfirmed =
          check &&
          (observed?.kind === 'revoked' ||
            (observed?.kind === 'unknown' &&
              check.checks >= maxDispatchChecks));
        if (
          !closeUnconfirmed &&
          !retryResume &&
          (!observed ||
            (observed.kind === 'unknown' && task.state !== 'recovering'))
        )
          return;
        const apply = async () => {
          active.throwIfAborted();
          if (offering.has(task.id)) return;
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
          if (closeUnconfirmed) {
            if (await queue.closeUnconfirmedDispatch(host, task)) {
              dispatchChecks.delete(task.id);
              console.warn('[person-vm] account inbox verification closed', {
                executionId: task.id,
                reason:
                  observed?.kind === 'revoked'
                    ? 'authority-revoked'
                    : 'verification-exhausted',
              });
            }
          } else if (check && observed?.kind === 'not-accepted') {
            assertWitness(task, observed);
            await settleVerifiedDispatch(task, observed);
          } else if (retryResume) {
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
      if (!wantedIds) {
        const current = new Set(observedAttempts.map(({ id }) => id));
        for (const id of dispatchChecks.keys())
          if (!current.has(id) && !offering.has(id)) dispatchChecks.delete(id);
      }
      if (start) {
        for (const task of observedAttempts)
          start(task.id, () =>
            withLinkedAbortSignal([lifetime, signal], (current) =>
              observe(task, current),
            ),
          );
        return observedAttempts.length > 0 || unoffered.size > 0;
      }
      // Join every read and settlement. One transient read must not hide
      // an independent native receipt violation in the same batch.
      const outcomes = await Promise.allSettled(
        observedAttempts.map((task) => observe(task, active)),
      );
      const failures = outcomes.flatMap((outcome) =>
        outcome.status === 'rejected' ? [outcome.reason as unknown] : [],
      );
      if (failures.length === 1) throw failures[0];
      if (failures.length)
        throw new AggregateError(failures, 'D_ENTRY_TASK_OBSERVATION_FAILED');
      return observedAttempts.length > 0 || unoffered.size > 0;
    },
    async recheckUncertain(executionId: string, signal: AbortSignal) {
      using activeLink = createLinkedAbortSignal([lifetime, signal]);
      const active = activeLink.signal;
      active.throwIfAborted();
      const task = await queue.reconcileUncertain(host, executionId);
      if (!task) return false;
      await reconcile(task, active);
      return true;
    },
    /** Only the supervisor that has joined the previous sender/observer can
     * call this. A caller timeout or transport closure is not a join. */
    async recheckJoinedAttempt(joined: DEntryTaskClaim, signal: AbortSignal) {
      using activeLink = createLinkedAbortSignal([lifetime, signal]);
      const active = activeLink.signal;
      active.throwIfAborted();
      if (!joined.attempt) return false;
      const task = await queue.reconcileUncertain(host, joined.id, joined);
      if (!task) return false;
      await reconcile(task, active);
      return true;
    },
    finish(task: DEntryTaskClaim, receipt: DEntryTaskTerminalReceipt) {
      assertWitness(task, receipt);
      if (!DEntryTaskTerminalOutcomeSchema.safeParse(receipt.kind).success)
        throw Error('D_ENTRY_TASK_RECEIPT_MISMATCH');
      assertDEntryTaskNativeAcceptance(receipt.acceptance);
      return settleTerminal(
        task,
        receipt.kind,
        receipt.receiptId,
        receipt.acceptance,
        receipt.terminalTurn,
      );
    },
  };
}
