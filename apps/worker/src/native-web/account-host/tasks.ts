import { matchesDEntryTeamAuthorization } from '@allrice/database/team-task-plugin';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  accountModelSelectionEnabled,
  assertAccountPreparedModelRoute,
  type AccountPreparedModelRoute,
  readAccountModelForRoot,
  readAccountTaskModelSelection,
  recordAccountTaskModelSelection,
} from '../account-model-selection.js';
import { reconcileAdoptedBrandMediaImage } from '../account-brand-media-image-meter.js';
import {
  DEntryDelegationOriginSchema,
  DEntryDraftModelSchema,
  dEntryDraftModelKey,
  readDEntryAdmittedTeamIntent,
  readBuiltInDelegationEvidence,
  DEntryTeamReturnAuthorizationSchema,
  BrandMediaAiTicketSchema,
  sameDEntryAccountVm,
  UuidSchema,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionBinding,
  type DEntryTaskSteer,
  type RequestContext,
} from '@allrice/contracts';
import {
  createDEntryTaskQueue,
  MAX_ADMITTED_STEERS_PER_TURN,
  DEntryA2WriteFrozenError,
  DataAccessError,
  dispatchReplayedKey,
  readContentPrincipal,
  withDatabaseShortRead,
  DEntryAccountModelChoiceSchema,
  DEntryAccountHostFenceError,
  assertDEntryA2WriteOpen,
  assertBrandMediaAiTicket,
  brandMediaAiScope,
  readBrandMediaAiReceipt,
  dEntryBusinessRootDigest,
  dEntryDelegationIssuerRunCancelled,
  dEntryTeamReturnRequestId,
  getDatabase,
  hasUnsettledDEntryRootEffects,
  recordDEntryA2ModelSync,
  settleDEntryA2ModelSync,
  readDEntryEmployeeSessionOrigin,
  readCurrentPersonVmWakeEmployee,
  readDEntryLoginDispatchDeadline,
  pinDEntryReturnFileProofValidity,
  withRetryableTransaction,
  type DEntrySteerAttempt,
  type DEntryTaskClaim,
} from '@allrice/database';
import {
  createLinkedAbortSignal,
  PersonVmError,
  PostgresPersonVmStore,
} from '@allrice/person-vm';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { z } from 'zod';
import { isCertainNativePromptRejection } from '../../d-entry/principal-control.js';
import type { StageAAccountGuestControl } from '../account-runtime.js';
import { createAccountTaskRuntime } from '../account-task-runtime.js';
import {
  accountTeamReturnHistoryProof,
  prepareAccountTeamReturn,
} from '../account-team-return-authority.js';
import type { NativeDelegationInboxLookup } from '../account-guest-control.js';
import {
  accountModelSyncJoinOutcomes,
  accountModelSyncOutcomes,
  accountModelSyncPreparation,
  type AccountModelSyncOperation,
} from '../account-capabilities/model-wire.js';
import {
  accountTaskContinuation,
  accountTaskContinuationCut,
  accountTaskInboxAcceptance,
  createAccountTaskObserver,
  readAccountDispatchReceipt,
} from '../account-task-observer.js';
import type { NativeProfileActivity } from '../activity.js';
import {
  joinFailedAccountPrompt,
  withAccountPromptOfferWire,
  withAccountPromptScope,
  type AuthorizeNativeSend,
  type PromptOfferWire,
} from '../account-prompt-scope.js';
import { accountControlDiagnostic } from '../startup-diagnostic.js';
import {
  accountSkipRequested,
  assertAccountRecoveryArm,
  createAccountRecoveryAuthority,
  readAccountRecoveryDecision,
  settleRequestedAccountSkip,
} from '../production-account-recovery.js';
import {
  createEmployeeSessionAuthority,
  NativePromptReprepare,
  nativePromptPreparationMs,
  type EmployeeInboxTransaction,
} from '../employee-session-authority.js';
import {
  assertEmployeeInboxClaim,
  isUnconfirmedAccountDispatch,
  JoinedAccountInboxOffer,
  retryAccountPromptPreparation,
  usesDelegationRecoveryCut,
  type DEntryTaskNativeInbox,
} from '../employee-task-queue.js';
import type { NativeWebOwner } from '../owner.js';
import {
  deferredPromptFact,
  waitForPromptFact,
  type NativePromptObservation,
} from '../prompt-observation.js';
import {
  accountDiscardTurnPreparation,
  accountStageTurnPreparation,
  accountTurnPreparationWire,
  type AccountTurnCandidate,
} from '../account-capabilities/turn-context-wire.js';
import {
  assertAccountHostJobAttached,
  type AccountHostNative,
} from './native.js';
import {
  lockAccountTeamDelegationSender,
  resolveAccountTeamReturn,
} from './delegation.js';
import {
  currentOrigin,
  readCurrentAccountGuestSessionOrigin,
} from './sessions.js';
import {
  pushAccountTurnPreparation,
  trackAccountTurnClaim,
} from './turn-context.js';
import {
  address,
  denied,
  unavailable,
  type AccountHostInput,
  type Entry,
} from './state.js';
import { inboxFacts, nativeId } from './wire.js';
import {
  notifyAccountToolGrantTaskWake,
  touchAccountToolGrants,
} from './team-lease.js';

const ownerSkipDispatchMs = 3_000;
const nativeInboxOfferMs = 8_000;
const turnPreparationExpired = 'D_ENTRY_ACCOUNT_TURN_PREPARATION_EXPIRED';
const stageTurnReply = accountTurnPreparationWire(z).staged;
const settlementInboxFacts = inboxFacts.extend({
  coldReminder: z.literal(true).optional(),
  interruptedSteers: z
    .array(
      z.strictObject({
        taskId: z.uuid(),
        requestId: nativeId,
        scopeId: z.uuid(),
        messageId: nativeId,
        cursor: z.int().nonnegative(),
      }),
    )
    .max(MAX_ADMITTED_STEERS_PER_TURN)
    .optional(),
});
const steerReconcileTimeoutMs = 3_000;

export class AccountSteerUnconfirmedError extends Error {
  readonly code = 'steer_unconfirmed' as const;
  constructor(options?: ErrorOptions) {
    super('Queued steer outcome is unconfirmed', options);
    this.name = 'AccountSteerUnconfirmedError';
  }
}

const nativeSteerResult = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('steered'),
    messageId: nativeId,
    cursor: z.int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal('not-steered'),
    reason: z.enum(['steer_unavailable', 'attachment_invalid']),
  }),
]);

const nativeSkipResult = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('pending'),
      guestMonoMs: z.number().nonnegative(),
    }),
    z.strictObject({
      kind: z.literal('discarded'),
      messageId: nativeId,
      cursor: z.int().nonnegative(),
      checkpointId: z.hex().length(64),
    }),
  ])
  .nullable();

export async function isAccountSkipQuiescent(
  readTeam: () => Promise<{ busy: boolean; revision: number }>,
  readActivity: () => Promise<NativeProfileActivity>,
) {
  const before = await readTeam();
  if (before.busy) return false;
  const activity = await readActivity();
  const after = await readTeam();
  return (
    activity.complete &&
    activity.work.size === 0 &&
    !after.busy &&
    before.revision === after.revision
  );
}

export async function modelForRoot(
  entry: Entry,
  binding: DEntryEmployeeSessionBinding,
  tx: EmployeeInboxTransaction,
) {
  return readAccountModelForRoot(binding, entry.adapter, tx, true);
}

/** Bound retry inside the inbox fence. The same task can reconcile the
 * receipt outside that fence until its Host stops. */
export async function completeAccountModelSync(
  settle: () => Promise<void>,
  report: (error: unknown) => void,
  until?: AbortSignal,
  attempts = Infinity,
) {
  let pauseMs = 100;
  for (let attempt = 1; ; attempt++) {
    try {
      await settle();
      return true;
    } catch (error) {
      if (attempt === 1) report(error);
    }
    if (!until || until.aborted || attempt === attempts) return false;
    await delay(pauseMs, undefined, { signal: until }).catch(() => {});
    if (until.aborted) return false;
    pauseMs = Math.min(2 * pauseMs, 1_000);
  }
}

/** A lost transport receipt never authorizes the inbox offer. Settle its
 * issued write only with an exact native maintenance join or Guest exit. */
export async function joinAccountModelSync(
  operation: AccountModelSyncOperation,
  invoke: (beforeSend: () => void) => Promise<unknown>,
  retireGuest: () => Promise<void>,
  maintenance?: {
    sessionId: string;
    deadline: number;
    readJoin: () => Promise<unknown>;
  },
) {
  let sent = false;
  try {
    const receipt = await invoke(() => {
      sent = true;
    });
    const outcome = accountModelSyncOutcomes.find((outcome) =>
      isDeepStrictEqual(receipt, { ...operation, outcome }),
    );
    if (!outcome) throw unavailable();
    if (outcome === 'deferred')
      return {
        ok: false,
        joined: true,
        outcome,
        error: new NativePromptReprepare(),
      } as const;
    return { ok: true, joined: true, outcome } as const;
  } catch (error) {
    if (sent) {
      try {
        const receipt = await Promise.resolve()
          .then(() => maintenance?.readJoin())
          .catch(() => undefined);
        const outcome =
          maintenance &&
          accountModelSyncJoinOutcomes.find((outcome) =>
            isDeepStrictEqual(receipt, {
              ...operation,
              sessionId: maintenance.sessionId,
              deadline: maintenance.deadline,
              outcome,
            }),
          );
        if (outcome)
          return {
            ok: false,
            joined: true,
            outcome,
            recovered: true,
            error:
              outcome === 'written'
                ? error
                : new NativePromptReprepare(undefined, { cause: error }),
          } as const;
        await retireGuest();
      } catch (joinError) {
        return { ok: false, joined: false, error, joinError } as const;
      }
    }
    return { ok: false, joined: true, error } as const;
  }
}

const inboxErrorCodes = new Set([
  'gateway/bad-request',
  'gateway/cancelled',
  'gateway/internal',
  'gateway/unavailable',
  'session/agent-busy',
  'session/attachment-invalid',
  'session/invalid-time-zone',
  'session/model-unavailable',
  'session/not-found',
  'session/writer-held',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ERR_STREAM_DESTROYED',
  'PRINCIPAL_JOIN_UNKNOWN',
  'PRINCIPAL_REMOTE_RESULT_INVALID',
  'PRINCIPAL_SCOPE_CLOSED',
  turnPreparationExpired,
  'D_ENTRY_ACCOUNT_TURN_PREPARATION_MISSING',
  'D_ENTRY_ACCOUNT_TURN_BINDING_MISMATCH',
  'D_ENTRY_ACCOUNT_GUEST_REVOKED',
  'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE',
]);

/** The transport and principal can both wrap an error. Keep its coded
 * causes without logging native messages, remote details or payloads. */
export function accountInboxFailureDiagnostic(
  error: unknown,
  signal: AbortSignal,
  wireError?: Error,
) {
  function causeChain(reason: unknown) {
    const chain = [];
    const seen = new Set<Error>();
    while (reason instanceof Error && !seen.has(reason) && chain.length < 8) {
      seen.add(reason);
      const detail = accountControlDiagnostic(reason);
      const code: unknown =
        Object.getOwnPropertyDescriptor(reason, 'code')?.value ??
        reason.message;
      chain.push({
        errorType:
          reason instanceof RemoteError ? 'RemoteError' : detail.errorType,
        errorCode:
          typeof code === 'string' && inboxErrorCodes.has(code)
            ? code
            : detail.errorCode,
        ...('httpStatus' in detail && { httpStatus: detail.httpStatus }),
      });
      reason = Object.getOwnPropertyDescriptor(reason, 'cause')?.value;
    }
    return chain;
  }
  return {
    ...accountControlDiagnostic(error, signal),
    failureChain: causeChain(error),
    ...(wireError && { transportChain: causeChain(wireError) }),
    ...(signal.aborted && { cancellationChain: causeChain(signal.reason) }),
  };
}

/** An insertion notification is only a wake-up. The exact persisted splice
 * can prove acceptance while the original RPC reply is still in flight. */
export async function waitForAccountInboxReply<T>(
  reply: Promise<unknown>,
  writeJoined: Promise<void>,
  inserted: () => boolean,
  readDurable: () => Promise<T | null | undefined>,
  signal: AbortSignal,
) {
  const stop = new AbortController();
  const watching = AbortSignal.any([signal, stop.signal]);
  const acknowledged = reply.then(() =>
    waitForPromptFact(writeJoined, watching),
  );
  const observed = (async () => {
    await waitForPromptFact(writeJoined, watching);
    // The native observer exposes a local insertion flag. No control RPC
    // runs while waiting for it or for the original reply.
    while (!inserted())
      await delay(25, undefined, { signal: watching, ref: false });
    watching.throwIfAborted();
    return await readDurable();
  })().then<T | void, T | void>(
    (receipt) => receipt ?? acknowledged,
    () => acknowledged,
  );
  const completion = Promise.race([acknowledged, observed]);
  // The caller can already be cancelled when the original reply is wired in.
  void completion.catch(() => {});
  try {
    return await waitForPromptFact(completion, signal);
  } finally {
    stop.abort();
  }
}

type InboxOfferStage =
  | 'attach'
  | 'authorize'
  | 'wire-send'
  | 'durable-splice'
  | 'reply'
  | 'reconcile';
type InboxOfferTiming = {
  stage: InboxOfferStage;
  offsetMs: number;
  elapsedMs?: number;
  outcome?: 'ok' | 'absent' | 'error';
};

export async function readAccountMemberDelegationGrant(
  tx: EmployeeInboxTransaction,
  host: DEntryAccountHostKey,
  task: DEntryTaskClaim,
  signal: AbortSignal,
  pin = false,
) {
  const origin = DEntryDelegationOriginSchema.parse(task.input.delegation);
  const authorization = DEntryTeamReturnAuthorizationSchema.safeParse(
    task.input.teamReturnAuthorization,
  );
  const issuer = await readCurrentAccountGuestSessionOrigin(
    host,
    origin.nativeSessionId,
    signal,
    { transaction: tx },
  );
  if (!issuer || issuer.binding.parentNativeSessionId !== null) throw denied();
  const binding = issuer.binding;
  if (
    binding.workspaceId !== task.workspaceId &&
    !(
      await readContentPrincipal(
        {
          actor: { type: 'user', id: task.personId },
          sessionId: task.loginSessionId!,
          organizationId: task.organizationId,
          workspaceId: binding.workspaceId,
        },
        tx,
        pin,
      )
    )?.writable
  )
    throw denied();
  if (pin) {
    if (!authorization.success) throw denied();
    await lockAccountTeamDelegationSender(
      tx,
      host,
      binding,
      authorization.data,
    );
    const builtIn = authorization.data.kind === 'built-in';
    const [lead] = await tx<
      {
        id: string;
        requestId: string;
        loginSessionId: string;
        state: string;
        runCancelled: boolean;
        input: Record<string, unknown>;
      }[]
    >`
      select q.id,q.request_id as "requestId",q.login_session_id as "loginSessionId",q.state,q.input,
        ${builtIn ? dEntryDelegationIssuerRunCancelled(tx) : tx`false`} as "runCancelled"
      from allrice_d_entry_task_queue q
      where id=${origin.runId} and source='prompt' and person_id=${task.personId}
        and organization_id=${task.organizationId} and vm_id=${task.vmId}
        and native_session_id=${origin.nativeSessionId} and thread_id=${binding.threadId}
        and employee_instance_id=${binding.employeeInstanceId}
        and workspace_id=${binding.workspaceId} and login_session_id=${task.loginSessionId}
      for share of q nowait`;
    if (!lead) throw denied();
    if (
      builtIn &&
      (lead.state === 'cancelled' ||
        lead.runCancelled ||
        !readBuiltInDelegationEvidence(lead.input, binding, lead))
    )
      throw denied();
    const intent = readDEntryAdmittedTeamIntent(
      lead.input,
      origin.nativeSessionId,
    );
    if (
      intent &&
      (!intent.enabled ||
        intent.grantEpoch !== authorization.data.grantEpoch ||
        intent.preferenceRevision !== authorization.data.preferenceRevision)
    )
      throw denied();
  } else if (
    authorization.success &&
    !(await matchesDEntryTeamAuthorization(tx, binding, authorization.data))
  ) {
    throw denied();
  }
  const forwardProofIds = z
    .array(z.uuid())
    .min(1)
    .optional()
    .parse(task.input.returnFileProofIds);
  const files = forwardProofIds
    ? await pinDEntryReturnFileProofValidity(
        tx,
        binding,
        forwardProofIds,
        () => {
          throw denied();
        },
        pin,
      )
    : undefined;
  return {
    binding,
    authorization: authorization.data,
    ...(files && { assertFileSources: files.assertCurrent }),
  };
}

export function createAccountHostTaskRuntime(
  input: AccountHostInput,
  entries: ReadonlyMap<string, Entry>,
  native: AccountHostNative,
) {
  const {
    assertCarrier,
    assertExact,
    call,
    readInbox,
    antActivity,
    goalRuntime,
    readStoredTeamPreference,
  } = native;
  async function taskOrigin(
    entry: Entry,
    task: DEntryTaskClaim,
    receiptOnly = false,
    transaction?: EmployeeInboxTransaction,
    active?: AbortSignal,
  ) {
    const origin = receiptOnly
      ? await readDEntryEmployeeSessionOrigin(
          address(entry, task.nativeSessionId),
        )
      : await currentOrigin(
          entry,
          task.nativeSessionId,
          active,
          transaction ? { transaction } : undefined,
        );
    if (!origin) throw denied();
    const { binding } = origin;
    if (
      binding.threadId !== task.threadId ||
      binding.employeeInstanceId !== task.employeeInstanceId ||
      binding.workspaceId !== task.workspaceId ||
      binding.parentNativeSessionId
    )
      throw denied();
    return origin;
  }

  return function taskRuntime(
    entry: Entry,
    guest: StageAAccountGuestControl,
    owner: NativeWebOwner,
  ) {
    owner.revoked.throwIfAborted();
    if (entry.owner !== owner) throw unavailable();
    if (entry.tasks) return entry.tasks;
    const job = entry.job;
    if (!job) throw unavailable();
    const assertAttached = (signal: AbortSignal) =>
      assertAccountHostJobAttached(entries, entry, owner, job, signal);
    const promptTerminals = new Map<
      string,
      {
        done: ReturnType<typeof deferredPromptFact<void>>;
        unconfirmed?: true;
      }
    >();
    const resumeReceipts = new Map<
      string,
      {
        kind: 'accepted';
        executionId: string;
        attemptId: string;
        receiptId: string;
        messageId: string;
        cursor: number;
      }
    >();
    const revokedPromptAttempts = new Set<string>();
    owner.revoked.addEventListener(
      'abort',
      () => {
        for (const { done } of promptTerminals.values()) done.resolve();
        revokedPromptAttempts.clear();
        resumeReceipts.clear();
      },
      { once: true },
    );
    const authority = createEmployeeSessionAuthority(
      guest.sessions,
      entry.host,
      true,
      { jobId: job.jobId, readHost: input.store.read, assertAttached },
    );
    const assertRecoveryHostCurrent = (
      active: AbortSignal,
      tx: EmployeeInboxTransaction,
    ) => assertExact(entry, active, true, job.jobId, { transaction: tx });
    const verify = (signal: AbortSignal) => assertCarrier(entry, owner, signal);
    const readCurrentInbox: Parameters<
      typeof readAccountDispatchReceipt
    >[0] = async (root, wanted, signal) => {
      await assertAttached(signal);
      const fact = wanted.settlement
        ? settlementInboxFacts
            .nullable()
            .parse(
              await call(
                entry,
                'read-inbox',
                { id: root, ...wanted },
                signal,
                owner,
              ),
            )
        : await readInbox(entry, root, wanted, signal, owner);
      await assertAttached(signal);
      return fact;
    };
    async function assertObservationCurrent(
      task: DEntryTaskClaim,
      signal: AbortSignal,
    ) {
      await withDatabaseShortRead(
        signal,
        async (tx, active) => {
          const { binding } = await taskOrigin(entry, task, false, tx, active);
          if (
            !task.loginSessionId ||
            !(
              await readContentPrincipal(
                {
                  actor: { type: 'user', id: binding.personId },
                  sessionId: task.loginSessionId,
                  organizationId: binding.organizationId,
                  workspaceId: binding.workspaceId,
                },
                tx,
              )
            )?.writable
          )
            throw denied();
          if (task.source === 'delegation')
            await readAccountMemberDelegationGrant(
              tx,
              entry.host,
              task,
              active,
            );
        },
        getDatabase(),
      );
    }

    async function readCheckpoint(
      binding: DEntryEmployeeSessionBinding,
      requestId: string,
      acceptance: { messageId: string; cursor: number },
      signal: AbortSignal,
      teamReturn = false,
      continuation?: { scopeId: string; continuation: true },
    ) {
      const proof = z
        .object({ checkpointId: z.hex().length(64) })
        .nullable()
        .parse(
          await call(
            entry,
            'read-resume',
            {
              binding,
              nativeSessionId: binding.nativeSessionId,
              requestId,
              messageId: acceptance.messageId,
              cursor: acceptance.cursor,
              ...(teamReturn && { teamReturn: true }),
              ...continuation,
            },
            signal,
            owner,
          ),
        );
      return proof?.checkpointId ?? null;
    }
    const observeCurrentTask = createAccountTaskObserver({
      host: entry.host,
      readInbox: readCurrentInbox,
      // A detached A5 Run can still own the original terminal attestation.
      // Leave the Session cold until that attestation has settled its effects.
      mayAttachForReminder: (task, signal) =>
        withDatabaseShortRead(
          signal,
          async (tx) => !(await hasUnsettledDEntryRootEffects(tx, task)),
        ),
      requeueInterruptedSteers: (task, receipts, signal) =>
        steerQueue.requeueInterruptedSteers(entry.host, task, receipts, signal),
      async readCheckpoint(task, acceptance, signal) {
        if (!(await readAccountRecoveryDecision(entry.host, task))) return null;
        const teamReturn = task.input.teamReturnToLead === true;
        const { binding } = await taskOrigin(
          entry,
          task,
          teamReturn || Boolean(task.input.brandMediaAi),
        );
        return readCheckpoint(
          binding,
          task.requestId,
          acceptance,
          signal,
          teamReturn,
          accountTaskContinuationCut(task),
        );
      },
      readTeam: (root, signal) => antActivity(entry, owner, signal, root),
      readActivity: (root, signal, purpose) =>
        owner.readNativeActivity(verify, signal, root, purpose),
    });
    async function observeNativeTask(
      task: DEntryTaskClaim,
      signal: AbortSignal,
      joinedOffer?: true,
    ) {
      const attempt = task.attempt;
      if (
        joinedOffer &&
        attempt &&
        (task.source === 'prompt' || task.source === 'delegation')
      ) {
        const result = z
          .discriminatedUnion('kind', [
            z.object({ kind: z.literal('accepted'), receipt: inboxFacts }),
            z.object({ kind: z.literal('not-accepted') }),
            z.object({ kind: z.literal('unknown') }),
          ])
          .parse(
            await call(
              entry,
              'read-dispatch-inbox',
              {
                id: task.nativeSessionId,
                source: task.source,
                requestId: task.requestId,
                scopeId: attempt.attemptId,
                ...(task.source === 'prompt' &&
                  task.input.requeuedPromptRequestId !== undefined && {
                    nativeRequestId: UuidSchema.parse(
                      task.input.requeuedPromptRequestId,
                    ),
                  }),
                ...accountTaskContinuation(task),
              },
              signal,
              owner,
            ),
          );
        if (result.kind === 'unknown') return result;
        const witness = {
          executionId: task.id,
          attemptId: attempt.attemptId,
        };
        if (result.kind === 'not-accepted')
          return {
            kind: 'not-accepted' as const,
            ...witness,
            receiptId: attempt.attemptId,
            retryable:
              !task.input.brandMediaAi &&
              (task.source === 'prompt' ||
                Boolean(task.input.teamReturnAuthorization)),
          };
        const receipt = {
          ...witness,
          messageId: result.receipt.messageId,
          cursor: result.receipt.cursor,
          receiptId: result.receipt.messageId,
        };
        return task.source === 'delegation'
          ? {
              kind: 'delegation-receipt' as const,
              ...receipt,
              terminal: result.receipt.terminal !== null,
            }
          : { kind: 'accepted' as const, ...receipt };
      }
      if (accountSkipRequested(task)) {
        if (
          await settleRequestedAccountSkip(
            input.store,
            entry.host,
            task,
            signal,
            async (target, active, { loginSessionId, send }) => {
              try {
                const { binding, preset } = await taskOrigin(entry, task, true);
                await assertAttached(active);
                const args = { ...target, binding, preset };
                const assertSkipHost = (checking: AbortSignal) =>
                  assertExact(entry, checking, false, undefined, {
                    shortRead: true,
                  });
                let result = nativeSkipResult.parse(
                  await call(
                    entry,
                    'discard-uncertain-prompt',
                    args,
                    active,
                    owner,
                    assertSkipHost,
                  ),
                );
                if (result?.kind === 'pending') {
                  // The Guest sampled before receipt. Its grant expires no
                  // later than the deadline rechecked at the Worker send.
                  const hostDeadline = performance.now() + ownerSkipDispatchMs;
                  const permit = {
                    loginSessionId,
                    deadline: result.guestMonoMs + ownerSkipDispatchMs,
                  };
                  let dispatched = false;
                  result = nativeSkipResult.parse(
                    await send(hostDeadline, active, (beforeSend) =>
                      call(
                        entry,
                        'discard-uncertain-prompt',
                        { ...args, permit },
                        active,
                        owner,
                        (checking) =>
                          dispatched
                            ? assertSkipHost(checking)
                            : assertAttached(checking),
                        () => {
                          beforeSend();
                          dispatched = true;
                        },
                      ),
                    ),
                  );
                }
                const root = target.nativeSessionId;
                if (
                  result?.kind !== 'discarded' ||
                  !(await isAccountSkipQuiescent(
                    () => antActivity(entry, owner, active, root),
                    () => owner.readNativeActivity(verify, active, root),
                  ))
                )
                  return null;
                return result;
              } catch {
                active.throwIfAborted();
                return null;
              }
            },
          )
        ) {
          if (attempt) promptTerminals.get(attempt.attemptId)?.done.resolve();
          return { kind: 'unknown' } as const;
        }
      }
      if (task.input.brandMediaAi)
        await reconcileAdoptedBrandMediaImage(entry.host, task, signal);
      if (
        task.source === 'delegation' &&
        (task.state === 'uncertain' ||
          task.state === 'dispatching' ||
          task.state === 'recovering') &&
        attempt &&
        !attempt.messageId
      ) {
        const resumed = task.checkpoint?.source;
        const requestId = task.requestId;
        let wanted: NativeDelegationInboxLookup;
        if (attempt.operation === 'resume') {
          if (!resumed?.messageId || resumed.cursor === null)
            return { kind: 'unknown' } as const;
          wanted = {
            requestId,
            messageId: resumed.messageId,
            cursor: resumed.cursor,
          };
        } else if (task.input.nativeDispatchScopeId === undefined) {
          // Earlier Workers used a random scope independent of the A4 attempt.
          wanted = { requestId, legacy: true };
        } else {
          if (task.input.nativeDispatchScopeId !== attempt.attemptId)
            return { kind: 'unknown' } as const;
          wanted = { requestId, scopeId: attempt.attemptId };
        }
        const { binding } = await taskOrigin(entry, task, true);
        const recovered = inboxFacts
          .extend({
            claimed: z.boolean(),
            recoveryCut: z
              .strictObject({
                kind: z.enum(['pending', 'discarded']),
                checkpointId: z.hex().length(64),
              })
              .optional(),
          })
          .nullable()
          .parse(
            await call(
              entry,
              'recover-delegation-inbox',
              {
                id: task.nativeSessionId,
                ...wanted,
                ...(task.input.teamReturnToLead === true && {
                  teamReturn: true,
                }),
              },
              signal,
              owner,
            ),
          );
        if (
          usesDelegationRecoveryCut(task) &&
          attempt.operation === 'resume' &&
          task.checkpoint &&
          recovered?.recoveryCut?.checkpointId ===
            task.checkpoint.checkpointId &&
          resumed?.messageId === recovered.messageId &&
          resumed.cursor === recovered.cursor
        ) {
          const receiptId = recovered.messageId;
          if (recovered.recoveryCut.kind === 'pending')
            return {
              kind: 'delegation-pending' as const,
              executionId: task.id,
              attemptId: attempt.attemptId,
              receiptId,
              checkpointId: recovered.recoveryCut.checkpointId,
            };
          return {
            kind: 'failed' as const,
            executionId: task.id,
            attemptId: attempt.attemptId,
            receiptId,
            acceptance: {
              receiptId,
              messageId: receiptId,
              cursor: recovered.cursor,
            },
          };
        }
        if (
          recovered &&
          (attempt.operation === 'dispatch' ||
            (recovered.claimed &&
              resumed?.messageId === recovered.messageId &&
              resumed.cursor === recovered.cursor))
        ) {
          const checkpointId =
            attempt.operation === 'dispatch' &&
            !recovered.claimed &&
            attempt.generation !== entry.host.generation
              ? await readCheckpoint(
                  binding,
                  task.requestId,
                  recovered,
                  signal,
                  task.input.teamReturnToLead === true,
                )
              : null;
          return {
            kind: 'delegation-receipt' as const,
            executionId: task.id,
            attemptId: attempt.attemptId,
            receiptId: recovered.messageId,
            messageId: recovered.messageId,
            cursor: recovered.cursor,
            terminal: recovered.terminal !== null,
            claimed: recovered.claimed,
            ...(checkpointId && { checkpointId }),
          };
        }
      }
      if (task.state === 'running' && task.input.brandMediaAi) {
        const scope = brandMediaAiScope(
          BrandMediaAiTicketSchema.parse(task.input.brandMediaAi),
        );
        const receipt = await getDatabase().begin((tx) =>
          readBrandMediaAiReceipt(tx, scope, task.id),
        );
        if (receipt?.state === 'cancelled') {
          const observed = await observeCurrentTask(task, signal);
          if (observed.kind === 'failed' || observed.kind === 'succeeded')
            return observed;
          try {
            const { binding } = await taskOrigin(entry, task, true);
            await call(
              entry,
              'cancel-brand-media',
              { binding, requestId: task.requestId },
              signal,
              owner,
            );
          } catch {
            // A denied or lost stop reply cannot seal a paid turn. Continue
            // reading the durable native terminal even after assignment loss.
            signal.throwIfAborted();
          }
        }
      }
      return observeCurrentTask(task, signal);
    }
    const observeTask: DEntryTaskNativeInbox['observe'] = async (
      task,
      signal,
      joinedOffer,
    ) => {
      const retained =
        task.attempt && promptTerminals.get(task.attempt.attemptId);
      const read = async (active: AbortSignal) => {
        const attempt = task.attempt;
        const resumed = attempt && resumeReceipts.get(attempt.attemptId);
        if (attempt && resumed) {
          const original = accountTaskInboxAcceptance(task);
          if (task.state === 'running')
            resumeReceipts.delete(resumed.attemptId);
          else if (
            (task.state === 'dispatching' || task.state === 'uncertain') &&
            !accountSkipRequested(task) &&
            resumed.executionId === task.id &&
            resumed.messageId === original?.messageId &&
            resumed.cursor === original.cursor
          )
            return resumed;
        }
        const observed = await observeNativeTask(task, active, joinedOffer);
        if (observed.kind === 'failed' || observed.kind === 'succeeded') {
          if (resumed) resumeReceipts.delete(resumed.attemptId);
          retained?.done.resolve();
        }
        return observed;
      };
      if (task.state === 'recovering')
        return PostgresPersonVmStore.withDedicatedReads(() => read(signal));
      if (!isUnconfirmedAccountDispatch(entry.host, task)) return read(signal);
      try {
        await assertObservationCurrent(task, signal);
        const observed = await read(signal);
        if (observed.kind !== 'unknown')
          await assertObservationCurrent(task, signal);
        return observed;
      } catch (error) {
        if (
          !signal.aborted &&
          error instanceof DataAccessError &&
          error.code === 'authorization_denied'
        ) {
          if (task.source === 'prompt' && task.attempt)
            revokedPromptAttempts.add(task.attempt.attemptId);
          retained?.done.resolve();
          return { kind: 'revoked' };
        }
        throw error;
      }
    };
    const nativeInbox: DEntryTaskNativeInbox = {
      prepareOutsideDispatchFence: true,
      async send(task, signal, authority) {
        const { attempt, source } = task;
        if ((source !== 'prompt' && source !== 'delegation') || !attempt)
          throw unavailable();
        const noAcceptance = (retryable: boolean, localNoOffer = false) => ({
          kind: 'not-accepted' as const,
          executionId: task.id,
          attemptId: attempt.attemptId,
          receiptId: randomUUID(),
          retryable,
          ...(localNoOffer && { localNoOffer: true as const }),
        });
        let offered = false;
        let rejected = false;
        let stagingSent = false;
        let provedLocalFailure = false;
        const terminal =
          source === 'prompt'
            ? {
                done: deferredPromptFact<void>(),
                unconfirmed: undefined as true | undefined,
              }
            : undefined;
        let modelSyncSent = false;
        let modelSyncConfirmed = false;
        let modelSyncJoined = true;
        let modelSyncRegistration:
          Parameters<typeof settleDEntryA2ModelSync>[3] | undefined;
        let modelSyncSettled = false;
        let stage = 'authority';
        const started = performance.now();
        const inboxTimings: InboxOfferTiming[] = [];
        const inboxIdentity = {
          executionId: task.id,
          attemptId: attempt.attemptId,
        };
        function startInboxStage(stage: InboxOfferStage) {
          const at = performance.now();
          const timing: InboxOfferTiming = {
            stage,
            offsetMs: Math.round(at - started),
          };
          inboxTimings.push(timing);
          return (outcome: InboxOfferTiming['outcome']) => {
            timing.elapsedMs = Math.round(performance.now() - at);
            timing.outcome = outcome;
          };
        }
        async function measureInboxStage<T>(
          stage: InboxOfferStage,
          read: () => Promise<T>,
        ) {
          const finish = startInboxStage(stage);
          try {
            const value = await read();
            finish(value == null ? 'absent' : 'ok');
            return value;
          } catch (error) {
            finish('error');
            throw error;
          }
        }
        const reportInboxFailure = (
          phase: string,
          error: unknown,
          active: AbortSignal,
          wireError?: Error,
        ) =>
          console.warn('[person-vm] account native inbox result unconfirmed', {
            ...inboxIdentity,
            stage: phase,
            elapsedMs: Math.round(performance.now() - started),
            inboxTimings,
            ...accountInboxFailureDiagnostic(error, active, wireError),
          });
        const settleModelSync = async (writer?: AbortSignal) => {
          const registration = modelSyncRegistration;
          if (!registration || modelSyncSettled) return true;
          if (modelSyncSent && !modelSyncJoined) return false;
          const outcome = modelSyncSent ? 'joined' : 'not-sent';
          modelSyncSettled = await completeAccountModelSync(
            () =>
              getDatabase().begin((tx) =>
                settleDEntryA2ModelSync(
                  tx,
                  entry.host,
                  job.jobId,
                  registration,
                  outcome,
                ),
              ),
            (error) =>
              reportInboxFailure('sync-model-write-completion', error, signal),
            writer ?? entry.stop.signal,
            writer ? 2 : undefined,
          );
          return modelSyncSettled;
        };
        const preparing = AbortSignal.any([
          signal,
          AbortSignal.timeout(nativePromptPreparationMs),
        ]);
        let modelSyncPreparation:
          | Promise<{
              operation: AccountModelSyncOperation;
              guestMonoMs: number;
              receivedAt: number;
            }>
          | undefined;
        try {
          if (
            !owner.modelAdapterId ||
            !authority?.withInboxAuthority ||
            !authority.binding
          )
            throw denied();
          if (
            source === 'delegation' &&
            task.input.nativeDispatchScopeId !== attempt.attemptId
          )
            throw denied();
          const withInboxAuthority = authority.withInboxAuthority;
          const { binding } = authority;
          if (
            !sameDEntryAccountVm(entry.host, { ...task, ...attempt }) ||
            binding.threadId !== task.threadId ||
            binding.employeeInstanceId !== task.employeeInstanceId ||
            binding.workspaceId !== task.workspaceId ||
            binding.nativeSessionId !== task.nativeSessionId ||
            binding.parentNativeSessionId !== null
          )
            throw denied();
          touchAccountToolGrants(
            entry,
            binding.nativeSessionId,
            source === 'delegation' ? task.id : undefined,
          );
          const nativeRequestId =
            task.source === 'prompt' &&
            task.input.requeuedPromptRequestId !== undefined
              ? UuidSchema.parse(task.input.requeuedPromptRequestId)
              : undefined;
          const requeuedPrompt = nativeRequestId
            ? { requestId: task.requestId, nativeRequestId }
            : undefined;
          const promptSchema = TYPERT_REMOTE.methods['session/prompt']
            .input({ strict: true })
            .create();
          const prompt = promptSchema.parse({ request: task.input.request });
          const receipts = [
            ...new Set(
              prompt.request.content
                .filter((part) => part.type === 'file')
                .map(({ receiptId }) => receiptId),
            ),
          ];
          const needsLiveModel = prompt.request.content.some(
            ({ type }) => type === 'file' || type === 'image',
          );
          const confirmAttachments = async (
            active: AbortSignal,
            tools?: { team: boolean; vocational: boolean },
          ) => {
            // Native staged receipts are one-use and live-Session scoped. Loss
            // during queueing requires a fresh upload. No prompt was dispatched.
            const count =
              tools?.team || tools?.vocational
                ? Math.max(1, receipts.length)
                : receipts.length;
            for (let offset = 0; offset < count; offset += 32) {
              const staged = z.boolean().parse(
                await call(
                  entry,
                  'has-attachment-receipts',
                  {
                    binding,
                    receipts: receipts.slice(offset, offset + 32),
                    ...(offset === 0 && {
                      ...(tools?.team && { prepareTeamStep: true }),
                      ...(tools?.vocational && { prepareVocationalStep: true }),
                    }),
                  },
                  active,
                  owner,
                  assertAttached,
                ),
              );
              if (!staged) return false;
            }
            return true;
          };
          if (receipts.length) {
            stage = 'attachment-receipts';
            let staged = true;
            let retryable = false;
            try {
              staged = await confirmAttachments(preparing);
            } catch {
              // The read cannot have offered anything to the native inbox.
              // Preserve the ticket for the existing A4 delayed retry.
              staged = false;
              retryable = true;
            }
            if (!staged) return noAcceptance(retryable);
          }
          const readTeamPreference = readStoredTeamPreference(entry, owner);
          const replayDelegation =
            source === 'delegation' &&
            task.input[dispatchReplayedKey] === true &&
            task.input.teamReturnToLead !== true;
          stage = 'team-return-preparation';
          const report =
            task.input.teamReturnToLead === true
              ? await prepareAccountTeamReturn(
                  withInboxAuthority,
                  entry.host,
                  binding,
                  task,
                  readTeamPreference,
                  preparing,
                )
              : undefined;
          stage = 'prompt-scope';
          const scopeId = attempt.attemptId;
          const continuation = accountTaskContinuation(task);
          if (!prompt.request.content.length && !continuation.continuation)
            return noAcceptance(false);
          const ordinaryText =
            prompt.request.content.length > 0 &&
            prompt.request.content.every((part) => part.type === 'text');
          const prepareTurn =
            source === 'prompt' &&
            !task.input.brandMediaAi &&
            !report &&
            ordinaryText;
          const carrier = prepareTurn ? owner.managedStreamCarrier : undefined;
          const needsPicker = accountModelSelectionEnabled(
            entry.adapter,
            binding.nativeSessionId,
          );
          const draftModel = DEntryDraftModelSchema.optional().parse(
            task.input[dEntryDraftModelKey],
          );
          if (draftModel && !needsPicker) return noAcceptance(false);
          const assertDraftRoute = (route: AccountPreparedModelRoute) => {
            if (!draftModel) return;
            const { revision, ...selected } = draftModel;
            if (
              route.pickerRevision !== revision ||
              !isDeepStrictEqual(route.selected, selected)
            )
              throw denied();
          };
          const previousModel = readAccountTaskModelSelection(task);
          const reuseSyncedModel = Boolean(
            previousModel?.synced && previousModel.jobId === job.jobId,
          );
          let modelSync:
            | {
                operation: AccountModelSyncOperation;
                guestMonoMs: number;
                receivedAt: number;
              }
            | undefined;
          async function prepareModelSync() {
            const operation = {
              id: task.id,
              scopeId,
              requestId: task.requestId,
            };
            const raw = await call(
              entry,
              'prepare-model-sync-v5',
              { binding, operation },
              preparing,
              owner,
              assertAttached,
            );
            const receivedAt = performance.now();
            const prepared = accountModelSyncPreparation(z).parse(raw);
            if (!isDeepStrictEqual(prepared.operation, operation))
              throw unavailable();
            return { ...prepared, receivedAt };
          }
          if (entry.modelSyncFence && needsPicker && !reuseSyncedModel) {
            // Both preparations identify the adopted Agent. Neither can
            // synchronize the model or send a prompt before the inbox fence.
            modelSyncPreparation = prepareModelSync();
            void modelSyncPreparation.catch(() => {});
          }
          return await withAccountPromptScope(
            owner,
            {
              scopeId,
              access: 'execute',
              ...(carrier && { managedTurn: 2 }),
              ...(requeuedPrompt && { requeuedPrompt }),
              identity: {
                organizationId: binding.organizationId,
                workspaceId: binding.workspaceId,
                personId: binding.personId,
                employeeInstanceId: binding.employeeInstanceId,
                employeeRevision: authority.employeeRevision,
                employeeVersionId: authority.employeeVersionId,
                threadId: binding.threadId,
              },
              root: {
                nativeSessionId: binding.nativeSessionId,
                rootOriginDigest: dEntryBusinessRootDigest(binding),
                rootBindingRef: binding.preset.agentPreset,
              },
            },
            authority.context,
            task.requestId,
            {
              ...continuation,
              memory:
                !continuation.continuation &&
                input.configuration.nativeMemoryEnabled,
              vocational:
                !continuation.continuation &&
                Boolean(entry.adapter?.vocationalTools?.length),
              allowPreStepCompaction:
                source === 'prompt' && task.input.brandMediaAi === undefined,
              prepareTurn: prepareTurn && !carrier,
            },
            signal,
            async (
              scope,
              observer,
              markInboxAccepted,
              beginInboxOffer,
              retainUnconfirmedOffer,
            ) => {
              if (terminal) {
                promptTerminals.set(scopeId, terminal);
                void terminal.done.promise.then(() =>
                  promptTerminals.delete(scopeId),
                );
                void observer.settled.then(
                  () => terminal.done.resolve(),
                  () => {},
                );
              }
              if (modelSyncPreparation) {
                stage = 'prepare-model-sync';
                modelSync = await modelSyncPreparation;
                stage = 'prompt-scope';
              }
              let preparedRoute: AccountPreparedModelRoute | null =
                previousModel?.route ?? null;
              if (preparedRoute) assertDraftRoute(preparedRoute);
              const assertPrepared = (staged: AccountTurnCandidate) => {
                if (!('authority' in staged)) throw unavailable();
                const { authority: proof, locator, preparation } = staged;
                if (
                  !isDeepStrictEqual(proof.carrier, carrier) ||
                  proof.taskId !== task.id ||
                  proof.loginSessionId !== authority.context.sessionId ||
                  proof.employeeRevision !== authority.employeeRevision ||
                  proof.employeeVersionId !== authority.employeeVersionId ||
                  locator.requestId !== task.requestId ||
                  locator.scopeId !== scopeId ||
                  locator.sessionId !== binding.nativeSessionId ||
                  !isDeepStrictEqual(
                    preparation.sessionBinding.binding,
                    binding,
                  ) ||
                  Boolean(proof.route) !== Boolean(preparation.modelRoute)
                )
                  throw denied();
                if (proof.route && preparation.modelRoute) {
                  const stagedRoute = {
                    ...proof.route,
                    selected: DEntryAccountModelChoiceSchema.parse(
                      preparation.modelRoute,
                    ),
                  };
                  if (
                    preparedRoute &&
                    !isDeepStrictEqual(preparedRoute, stagedRoute)
                  )
                    throw denied();
                  assertDraftRoute(stagedRoute);
                  preparedRoute = stagedRoute;
                }
                return staged;
              };
              const checkDispatch = async (
                active: AbortSignal,
                tx: EmployeeInboxTransaction,
              ) => {
                await assertEmployeeInboxClaim(tx, entry.host, task, active);
                const member =
                  replayDelegation ||
                  (source === 'delegation' &&
                    task.input.teamReturnToLead !== true &&
                    task.input.teamReturnAuthorization)
                    ? await readAccountMemberDelegationGrant(
                        tx,
                        entry.host,
                        task,
                        active,
                        true,
                      )
                    : undefined;
                if (task.input.brandMediaAi)
                  await assertBrandMediaAiTicket(
                    tx,
                    authority.context,
                    task.input.brandMediaAi,
                    active,
                    binding,
                    task.id,
                  );
                if (modelSync || carrier)
                  await assertDEntryA2WriteOpen(tx, binding, {
                    pinRoot: true,
                    publication: true,
                    signal: active,
                  });
                return member?.assertFileSources;
              };
              const authorizeOffer =
                (
                  caller: AbortSignal,
                  verify: (
                    active: AbortSignal,
                    tx: EmployeeInboxTransaction,
                  ) => Promise<void>,
                ): AuthorizeNativeSend =>
                async (write) => {
                  for (
                    let pauseMs = 100;
                    ;
                    pauseMs = Math.min(400, pauseMs * 2)
                  ) {
                    caller.throwIfAborted();
                    let handedOff = false;
                    try {
                      await withInboxAuthority(async (active, tx) => {
                        const assertFileSources = await checkDispatch(
                          active,
                          tx,
                        );
                        await verify(active, tx);
                        const loginDeadline =
                          await readDEntryLoginDispatchDeadline(
                            tx,
                            authority.context,
                          );
                        active.throwIfAborted();
                        caller.throwIfAborted();
                        if (performance.now() >= loginDeadline) throw denied();
                        assertFileSources?.();
                        // No remote preparation or ACK runs in this transaction.
                        // Holding current authority ends at the synchronous write.
                        handedOff = true;
                        write();
                      }, 'exact-job');
                      return;
                    } catch (error) {
                      if (handedOff || !retryAccountPromptPreparation(error))
                        throw error;
                      await delay(pauseMs, undefined, { signal: caller });
                    }
                  }
                };
              const checkRoute = async (tx: EmployeeInboxTransaction) => {
                if (!needsPicker) return null;
                if (preparedRoute) {
                  await assertAccountPreparedModelRoute(
                    binding,
                    entry.adapter,
                    tx,
                    preparedRoute,
                  );
                  return preparedRoute;
                }
                const route = await modelForRoot(entry, binding, tx);
                if (!route) throw denied();
                assertDraftRoute(route);
                return route;
              };
              const readPinnedInbox: Parameters<
                typeof readAccountDispatchReceipt
              >[0] = async (root, wanted, active) =>
                inboxFacts
                  .nullable()
                  .parse(
                    await call(
                      entry,
                      'read-inbox',
                      { id: root, ...wanted },
                      active,
                      owner,
                      assertAttached,
                    ),
                  );
              const recoverySignal = () =>
                AbortSignal.any([
                  signal,
                  AbortSignal.timeout(nativePromptPreparationMs),
                ]);
              const reconcileReceipt = (
                read: Parameters<typeof readAccountDispatchReceipt>[0],
                checking: AbortSignal,
                messageId?: string,
              ) =>
                measureInboxStage('reconcile', async () => {
                  const receipt = await readAccountDispatchReceipt(
                    read,
                    task,
                    checking,
                  );
                  return messageId && receipt?.messageId !== messageId
                    ? null
                    : receipt;
                }).catch((error: unknown) => {
                  reportInboxFailure('inbox-reconcile', error, checking);
                  return undefined;
                });
              const invocation = {
                endpoint: 'session/prompt',
                scopeId,
                args: promptSchema.parse({
                  ...prompt,
                  request: {
                    ...prompt.request,
                    ...(report && {
                      content: [{ type: 'text' as const, text: report.text }],
                    }),
                    ...(nativeRequestId && {
                      requestId: nativeRequestId,
                      mode: 'queue' as const,
                    }),
                  },
                }),
              } as const;
              if (needsPicker && !modelSync && !reuseSyncedModel)
                throw denied();
              if (reuseSyncedModel) {
                await withInboxAuthority(async (current, tx) => {
                  await checkDispatch(current, tx);
                  const route = await checkRoute(tx);
                  if (!route) throw denied();
                  await recordAccountTaskModelSelection(
                    tx,
                    task,
                    job.jobId,
                    route,
                    true,
                  );
                  preparedRoute = route;
                }, 'prepare-exact-job');
              }
              if (modelSync) {
                stage = 'model-route';
                const { route, loginDeadline } = await withInboxAuthority(
                  async (active, tx) => {
                    await checkDispatch(active, tx);
                    const route = await checkRoute(tx);
                    if (!route) throw denied();
                    await recordAccountTaskModelSelection(
                      tx,
                      task,
                      job.jobId,
                      route,
                      false,
                    );
                    const loginDeadline = await readDEntryLoginDispatchDeadline(
                      tx,
                      authority.context,
                    );
                    const sequence = await recordDEntryA2ModelSync(
                      tx,
                      entry.host,
                      job.jobId,
                      binding,
                      modelSync!.operation.id,
                      active,
                    );
                    // Keep the identity even if the registration's commit ACK is lost.
                    modelSyncRegistration = {
                      sessionId: binding.nativeSessionId,
                      operationId: modelSync!.operation.id,
                      sequence,
                    };
                    return { route, loginDeadline };
                  },
                  'prepare-exact-job',
                );
                preparedRoute = route;
                const selected = route.selected;
                const hostDeadline = Math.min(
                  loginDeadline,
                  performance.now() + nativePromptPreparationMs,
                );
                stage = 'sync-model';
                const { operation, guestMonoMs, receivedAt } = modelSync;
                // The Guest sends its anchor before this Worker receives it.
                // Subtracting from receipt time can only shorten the grant.
                const deadline =
                  guestMonoMs + Math.floor(hostDeadline - receivedAt);
                const target = {
                  id: binding.nativeSessionId,
                  binding,
                  operation,
                  deadline,
                };
                modelSyncJoined = false;
                const result = await joinAccountModelSync(
                  operation,
                  (beforeSend) =>
                    call(
                      entry,
                      'sync-model-v5',
                      {
                        ...target,
                        selected,
                        skipMatching: !needsLiveModel,
                        ...(receipts.length && { receipts }),
                      },
                      preparing,
                      owner,
                      assertAttached,
                      () => {
                        preparing.throwIfAborted();
                        if (performance.now() >= hostDeadline)
                          throw unavailable();
                        modelSyncSent = true;
                        beforeSend();
                      },
                      authorizeOffer(preparing, async (_active, tx) => {
                        await assertAccountPreparedModelRoute(
                          binding,
                          entry.adapter,
                          tx,
                          route,
                        );
                      }),
                    ),
                  async () => {
                    const exit = await job.cancelAndWait(
                      AbortSignal.timeout(input.configuration.cleanupTimeoutMs),
                    );
                    if (
                      !Number.isInteger(exit?.exitCode) ||
                      typeof exit?.timedOut !== 'boolean'
                    )
                      throw unavailable();
                  },
                  {
                    sessionId: target.id,
                    deadline,
                    readJoin: () =>
                      call(
                        entry,
                        'join-model-sync-v5',
                        target,
                        AbortSignal.timeout(
                          input.configuration.cleanupTimeoutMs,
                        ),
                        owner,
                        assertAttached,
                      ),
                  },
                );
                modelSyncJoined = result.joined;
                // A positive no-write receipt releases this unoffered task
                // for a fresh A4 attempt if its admission cannot continue.
                if (
                  result.outcome === 'deferred' ||
                  result.outcome === 'not-started' ||
                  result.outcome === 'unchanged'
                )
                  modelSyncSent = false;
                if (!result.joined) {
                  const failure = new PersonVmError('CLEANUP_INCOMPLETE', {
                    cause: result.joinError,
                  });
                  entry.failure = failure;
                  entry.stop.abort(failure);
                  reportInboxFailure('sync-model-join', failure, preparing);
                }
                if (
                  result.joined &&
                  (result.outcome === 'written' ||
                    result.outcome === 'unchanged')
                ) {
                  // This CAS records a completed local setup, tied to this job
                  // and attempt. A later retry still has to authorize the pin.
                  await recordAccountTaskModelSelection(
                    getDatabase(),
                    task,
                    job.jobId,
                    route,
                    true,
                  );
                  modelSyncConfirmed = true;
                }
                if (!(await settleModelSync(preparing))) throw unavailable();
                if (!result.ok && !modelSyncConfirmed) throw result.error;
              }
              stage = 'attachment-receipts';
              // The native offer freezes its tool declarations. Attached
              // prompts keep their own model and receipt setup. Prepare their
              // currently authorized tools before the final Queue write gate.
              const prepareAttachedTools =
                !prepareTurn &&
                !continuation.continuation &&
                source === 'prompt' &&
                !task.input.brandMediaAi &&
                !report;
              const attachedTools = prepareAttachedTools
                ? {
                    team: Boolean(
                      readBuiltInDelegationEvidence(
                        task.input,
                        binding,
                        task,
                      ) ??
                      readDEntryAdmittedTeamIntent(
                        task.input,
                        binding.nativeSessionId,
                      )?.enabled,
                    ),
                    vocational: Boolean(entry.adapter?.vocationalTools?.length),
                  }
                : undefined;
              if (!(await confirmAttachments(preparing, attachedTools)))
                throw denied();
              if (source === 'delegation') {
                // This tags the exact, still unoffered occurrence in the Guest.
                // The fresh SQL gate below authorizes the actual inbox write.
                stage = 'delegated-tool-prompt';
                await call(
                  entry,
                  'prepare-delegated-tool-prompt',
                  {
                    binding: {
                      nativeSessionId: binding.nativeSessionId,
                      parentNativeSessionId: null,
                      cwd: binding.cwd,
                      preset: binding.preset,
                    },
                    scopeId,
                    requestId: task.requestId,
                    ...(report && { teamReturn: report.history }),
                  },
                  preparing,
                  owner,
                  assertAttached,
                );
              }
              if (carrier) {
                stage = 'turn-preparation';
                const candidate = await pushAccountTurnPreparation({
                  entry,
                  jobId: job.jobId,
                  locator: {
                    sessionId: binding.nativeSessionId,
                    scopeId,
                    requestId: task.requestId,
                    ...continuation,
                  },
                  caller: preparing,
                  carrier,
                  async stage(candidate, active, beforeSend) {
                    const staged = assertPrepared(candidate);
                    const reply = stageTurnReply.parse(
                      await call(
                        entry,
                        accountStageTurnPreparation,
                        staged,
                        active,
                        owner,
                        assertAttached,
                        () => {
                          beforeSend();
                          stagingSent = true;
                        },
                      ),
                    );
                    if (reply.scopeId !== scopeId || !reply.staged)
                      throw unavailable();
                  },
                });
                if (!candidate || !terminal) throw unavailable();
                trackAccountTurnClaim(
                  entry,
                  assertPrepared(candidate),
                  terminal.done.promise,
                );
              }
              let joinedScope = false;
              let reply: Promise<unknown> | undefined;
              let replyPending = false;
              let insertedMessageId: string | undefined;
              let finishDurable: ReturnType<typeof startInboxStage> | undefined;
              let durable:
                ReturnType<typeof readAccountDispatchReceipt> | undefined;
              const readDurable = () => {
                if (durable) return durable;
                const read = (async () => {
                  const checking = recoverySignal();
                  try {
                    if (observer.inserted())
                      insertedMessageId =
                        await observer.readInsertedMessageId(checking);
                    const proof = await readAccountDispatchReceipt(
                      readPinnedInbox,
                      task,
                      checking,
                    );
                    const receipt =
                      insertedMessageId &&
                      proof?.messageId !== insertedMessageId
                        ? null
                        : proof;
                    finishDurable?.(receipt ? 'ok' : 'absent');
                    return receipt;
                  } catch (error) {
                    finishDurable?.('error');
                    throw error;
                  }
                })();
                durable = read;
                // An early miss or transport error does not outlive the
                // original reply. Only a positive witness is reusable.
                void read.then(
                  (receipt) => {
                    if (!receipt) durable = undefined;
                  },
                  () => {
                    durable = undefined;
                  },
                );
                return read;
              };
              const confirmed = (
                receipt: NonNullable<Awaited<typeof durable>>,
              ) => {
                markInboxAccepted();
                const identity = {
                  ...inboxIdentity,
                  receiptId: receipt.receiptId,
                  cursor: receipt.cursor,
                };
                const log = (event: string, error?: unknown) =>
                  console.info(event, {
                    ...identity,
                    inboxTimings,
                    replyPending,
                    ...(error === undefined
                      ? {}
                      : accountInboxFailureDiagnostic(error, signal)),
                  });
                log('[person-vm] account native inbox confirmed');
                if (replyPending)
                  void reply?.then(
                    () => log('[person-vm] account native inbox reply settled'),
                    (error: unknown) =>
                      log(
                        '[person-vm] account native inbox reply settled',
                        error,
                      ),
                  );
                return receipt;
              };
              const offer = (async () => {
                stage = 'inbox-offer';
                const deadline = AbortSignal.timeout(nativeInboxOfferMs);
                const stopUnsent = new AbortController();
                const active = AbortSignal.any([
                  signal,
                  owner.revoked,
                  owner.jobExited,
                  deadline,
                  stopUnsent.signal,
                ]);
                await measureInboxStage('attach', async () => {
                  await assertAttached(active);
                  return true;
                });
                const offering = beginInboxOffer(active);
                const writeJoined = deferredPromptFact<void>();
                let authorizing: Promise<void> | undefined;
                let finishReply: ReturnType<typeof startInboxStage> | undefined;
                let rejectedBeforeSend: { error: unknown } | undefined;
                const authorize = authorizeOffer(
                  offering,
                  async (current, tx) => {
                    await report?.assertBeforeOffer(tx, current);
                    if (preparedRoute)
                      await assertAccountPreparedModelRoute(
                        binding,
                        entry.adapter,
                        tx,
                        preparedRoute,
                      );
                  },
                );
                const wire: PromptOfferWire = {
                  authorize: (send) => {
                    const finish = startInboxStage('authorize');
                    authorizing = authorize(() => {
                      const finishSend = startInboxStage('wire-send');
                      offered = true;
                      try {
                        send();
                        finishSend('ok');
                        finishDurable = startInboxStage('durable-splice');
                        finishReply = startInboxStage('reply');
                      } catch (error) {
                        finishSend('error');
                        throw error;
                      } finally {
                        provedLocalFailure =
                          wire.destroyedBeforeWrite?.() === true;
                      }
                    }).then(
                      () => {
                        finish('ok');
                        writeJoined.resolve();
                      },
                      (error: unknown) => {
                        finish('error');
                        writeJoined.resolve();
                        if (!offered) rejectedBeforeSend = { error };
                        throw error;
                      },
                    );
                    return authorizing;
                  },
                };
                try {
                  replyPending = true;
                  reply = withAccountPromptOfferWire(wire, () =>
                    scope.invoke(invocation, offering),
                  ).then(
                    (value) => {
                      replyPending = false;
                      finishReply?.('ok');
                      if (!offered) throw unavailable();
                      return value;
                    },
                    (error: unknown) => {
                      replyPending = false;
                      finishReply?.('error');
                      throw error;
                    },
                  );
                  const durableReceipt = await waitForAccountInboxReply(
                    reply,
                    writeJoined.promise,
                    observer.inserted,
                    readDurable,
                    offering,
                  );
                  if (!offered) throw unavailable();
                  if (durableReceipt) return confirmed(durableReceipt);
                } catch (error) {
                  // A lost socket can precede the first write even after the
                  // authorization transaction started. Close the write gate
                  // and join that transaction before any A4 state change.
                  if (!offered) stopUnsent.abort(error);
                  await authorizing?.catch(() => {});
                  if (!offered && deadline.aborted && stagingSent)
                    throw Error(turnPreparationExpired, {
                      cause: deadline.reason,
                    });
                  if (!offered)
                    throw rejectedBeforeSend?.error ?? wire.error ?? error;
                  rejected =
                    !!error &&
                    typeof error === 'object' &&
                    'code' in error &&
                    typeof error.code === 'string' &&
                    isCertainNativePromptRejection(
                      invocation,
                      error.code,
                      'details' in error ? error.details : undefined,
                    );
                  if (rejected) throw error;
                  reportInboxFailure(
                    'inbox-offer',
                    error,
                    offering,
                    wire.error,
                  );
                  if (!signal.aborted) {
                    // An exact durable splice can keep the original scope
                    // serving tools while the acknowledged input runs.
                    const receipt =
                      (await durable?.catch(() => undefined)) ??
                      (await reconcileReceipt(
                        readPinnedInbox,
                        recoverySignal(),
                        insertedMessageId,
                      ));
                    if (receipt) return confirmed(receipt);
                  }
                  if (terminal && !provedLocalFailure) {
                    // Preserve the original execute principal and let the
                    // queue reconcile this attempt through its native proof.
                    terminal.unconfirmed = true;
                    retainUnconfirmedOffer();
                    throw error;
                  }
                  // Keep the A4 attempt occupied until scope join or exact job exit.
                  joinedScope = await joinFailedAccountPrompt({
                    closeScope: () => scope.close(),
                    async joinJob(signal) {
                      await job.cancelAndWait(signal);
                    },
                    quarantine(cause) {
                      stage = 'inbox-join';
                      const failure = new PersonVmError('CLEANUP_INCOMPLETE', {
                        cause,
                      });
                      entry.failure = failure;
                      entry.stop.abort(failure);
                      reportInboxFailure(stage, cause, offering);
                    },
                    cleanupTimeoutMs: input.configuration.cleanupTimeoutMs,
                    exactStop: AbortSignal.any([
                      (entry.exactStop ??= new AbortController()).signal,
                      owner.jobExited,
                    ]),
                  });
                  throw error;
                }
                markInboxAccepted();
              })();
              const reconciled = await offer.catch(async (error: unknown) => {
                if (!joinedScope || signal.aborted) throw error;
                const checking = recoverySignal();
                const receipt = await reconcileReceipt(
                  readCurrentInbox,
                  checking,
                );
                if (receipt) return confirmed(receipt);
                // The supervisor can retry the journal check after this
                // scope joins. Model sync must also be reconciled before replay.
                if (await settleModelSync()) {
                  if (
                    !modelSyncSent &&
                    source === 'prompt' &&
                    receipt === null
                  ) {
                    try {
                      const inserted =
                        await observer.readInsertedMessageId(checking);
                      await assertAttached(checking);
                      if (inserted === undefined)
                        return {
                          ...noAcceptance(!task.input.brandMediaAi),
                          verifiedDispatch: true as const,
                        };
                    } catch (cause) {
                      reportInboxFailure('inbox-reconcile', cause, checking);
                    }
                  }
                  throw new JoinedAccountInboxOffer(error);
                }
                throw error;
              });
              if (reconciled) return reconciled;
              stage = 'inbox-receipt';
              // This fact only reconciles the already offered attempt. Its
              // durable acceptance still goes through the current A3/A4
              // writer. The private read needs the exact original Guest.
              try {
                const early = await durable?.catch(() => undefined);
                const receipt = early ?? (await readDurable());
                if (!receipt) throw unavailable();
                return confirmed(receipt);
              } catch (error) {
                if (terminal) terminal.unconfirmed = true;
                reportInboxFailure(stage, error, signal);
                if (source === 'prompt' && !signal.aborted) {
                  const receipt = await reconcileReceipt(
                    readCurrentInbox,
                    recoverySignal(),
                    insertedMessageId,
                  );
                  if (receipt) return confirmed(receipt);
                }
                throw error;
              }
            },
            preparing,
            terminal?.done.promise,
          );
        } catch (error) {
          if (offered && !rejected) {
            reportInboxFailure(stage, error, signal);
            throw error;
          }
          const timedOut = [error, signal.reason, preparing.reason].some(
            (reason) =>
              (reason instanceof DOMException &&
                reason.name === 'TimeoutError') ||
              (reason instanceof Error &&
                reason.message === turnPreparationExpired),
          );
          // A joined shutdown before a native offer leaves the original
          // ticket eligible for the next Host. A lost ACK took the branch above.
          const retryable =
            !offered &&
            (!modelSyncSent || modelSyncConfirmed) &&
            (timedOut ||
              retryAccountPromptPreparation(error, signal, task.source)) &&
            (await settleModelSync());
          // The scope is still tracked independently if its join failed.
          // There is no inbox effect to hold this task's slot for.
          console.warn('[person-vm] native prompt preparation failed', {
            ...inboxIdentity,
            stage,
            elapsedMs: Math.round(performance.now() - started),
            inboxTimings,
            ...accountInboxFailureDiagnostic(error, signal),
            code:
              error instanceof PersonVmError
                ? error.code
                : timedOut
                  ? 'TIMEOUT'
                  : 'PROMPT_PREPARATION_FAILED',
          });
          return noAcceptance(
            retryable,
            retryable &&
              source === 'delegation' &&
              error instanceof DEntryA2WriteFrozenError,
          );
        } finally {
          const discardUninserted = async () => {
            if (stagingSent && !owner.revoked.aborted)
              await call(
                entry,
                accountDiscardTurnPreparation,
                {
                  sessionId: task.nativeSessionId,
                  scopeId: attempt.attemptId,
                  requestId: task.requestId,
                },
                AbortSignal.any([
                  owner.revoked,
                  AbortSignal.timeout(nativePromptPreparationMs),
                ]),
                owner,
                assertAttached,
              ).catch((error: unknown) =>
                reportInboxFailure('turn-preparation-discard', error, signal),
              );
          };
          if (!offered || rejected || provedLocalFailure) {
            terminal?.done.resolve();
            await discardUninserted();
          } else if (stagingSent && terminal?.unconfirmed) {
            void terminal.done.promise.then(discardUninserted);
          }
          await modelSyncPreparation?.catch(() => {});
          await settleModelSync();
        }
      },
      observe: observeTask,
      async retireUnsentSteerUploads(task, signal) {
        const { request } = TYPERT_REMOTE.methods['session/prompt']
          .input({ strict: true })
          .create()
          .parse({ request: task.input.request });
        if (!request.content.some(({ type }) => type === 'file')) return;
        const { binding } = await taskOrigin(entry, task, true);
        await call(
          entry,
          'retire-steer-uploads',
          { binding, requestId: task.requestId },
          signal,
          owner,
          assertAttached,
        );
      },
      async discardRevokedRecovery(task, checkpoint, signal) {
        const continuation = accountTaskContinuationCut(task);
        if (task.input.teamReturnToLead === true) {
          const issuer = DEntryDelegationOriginSchema.parse(
            task.input.delegation,
          );
          if (task.requestId !== dEntryTeamReturnRequestId(issuer.runId))
            throw denied();
        }
        const { messageId, cursor } = checkpoint.source;
        if (
          (task.source !== 'prompt' && !usesDelegationRecoveryCut(task)) ||
          (accountTaskContinuation(task).continuation && !continuation) ||
          task.checkpoint?.checkpointId !== checkpoint.checkpointId ||
          task.attempt?.operation !== 'resume' ||
          !messageId ||
          cursor === null
        )
          throw denied();
        const { binding, preset } = await taskOrigin(entry, task, true);
        const authorizeDiscard: AuthorizeNativeSend = (send) =>
          input.store.withWriter(entry.host, async ({ tx }) => {
            await assertRecoveryHostCurrent(signal, tx);
            await assertAccountRecoveryArm(
              tx,
              entry.host,
              binding,
              task,
              checkpoint,
              'discard',
            );
            signal.throwIfAborted();
            send();
          });
        const proof = z
          .strictObject({ messageId: nativeId, cursor: z.int().nonnegative() })
          .parse(
            await call(
              entry,
              continuation
                ? 'discard-unoffered-continuation'
                : task.source === 'prompt'
                  ? 'discard-unoffered-prompt'
                  : 'discard-team-return',
              {
                ...(continuation ??
                  (task.source === 'prompt' && {
                    scopeId: checkpoint.source.attemptId,
                  })),
                binding,
                preset,
                checkpointId: checkpoint.checkpointId,
                nativeSessionId: binding.nativeSessionId,
                requestId: task.requestId,
                messageId,
                cursor,
              },
              signal,
              owner,
              undefined,
              undefined,
              authorizeDiscard,
            ),
          );
        if (proof.messageId !== messageId || proof.cursor !== cursor)
          throw unavailable();
        return {
          kind: 'failed',
          executionId: task.id,
          attemptId: task.attempt.attemptId,
          receiptId: messageId,
          acceptance: { receiptId: messageId, ...proof },
        };
      },
      authorizeResumeAtSend: true,
      async resume(task, checkpointId, signal, markOffered, tx, authorizeSend) {
        const checkpoint = task.checkpoint;
        const attempt = task.attempt;
        const source = checkpoint?.source;
        const continuation = accountTaskContinuationCut(task);
        if (
          attempt?.operation !== 'resume' ||
          checkpoint?.checkpointId !== checkpointId ||
          !source?.messageId ||
          source.cursor === null ||
          (accountTaskContinuation(task).continuation && !continuation)
        )
          throw unavailable();
        const { messageId: resumeMessageId, cursor } = source;
        const { binding } = await taskOrigin(entry, task, false, tx, signal);
        const resume = async (active: AbortSignal, onOffer: () => void) => {
          const moved = await call(
            entry,
            'resume',
            {
              binding,
              checkpointId,
              nativeSessionId: binding.nativeSessionId,
              requestId: task.requestId,
              messageId: source.messageId,
              cursor: source.cursor,
              ...continuation,
              ...(task.source === 'delegation' && { delegated: true }),
              ...(task.input.teamReturnToLead === true && {
                teamReturn: accountTeamReturnHistoryProof(task),
              }),
            },
            active,
            owner,
            tx
              ? (checking) => assertRecoveryHostCurrent(checking, tx)
              : undefined,
            onOffer,
            authorizeSend,
          );
          const proof = z
            .strictObject({
              messageId: nativeId,
              cursor: z.number().int().nonnegative(),
            })
            .parse(moved);
          if (
            proof.messageId !== source.messageId ||
            proof.cursor !== source.cursor
          )
            throw unavailable();
          return {
            kind: 'accepted' as const,
            executionId: task.id,
            attemptId: attempt.attemptId,
            receiptId: proof.messageId,
            ...proof,
          };
        };
        if (!continuation) return resume(signal, markOffered);
        if (!task.loginSessionId || !authorizeSend) throw denied();
        const context: RequestContext = {
          requestId: task.id,
          sessionId: task.loginSessionId,
          actor: { type: 'user', id: binding.personId },
          organizationId: binding.organizationId,
          workspaceId: binding.workspaceId,
          memberships: [],
          authenticatedAt: new Date().toISOString(),
        };
        const employee = await withDatabaseShortRead(
          signal,
          async (database, active) => {
            await assertRecoveryHostCurrent(active, database);
            if (!(await readContentPrincipal(context, database))?.writable)
              throw denied();
            const current = await readCurrentPersonVmWakeEmployee(
              database,
              entry.host,
              binding.employeeInstanceId,
              false,
              active,
            );
            if (current?.workspaceId !== binding.workspaceId) throw denied();
            return current;
          },
          getDatabase(),
        );
        const terminal = { done: deferredPromptFact<void>() };
        const attemptId = attempt.attemptId;
        promptTerminals.set(attemptId, terminal);
        void terminal.done.promise.then(() =>
          promptTerminals.delete(attemptId),
        );
        const acceptResume = () => {
          const receipt = {
            kind: 'accepted' as const,
            executionId: task.id,
            attemptId,
            receiptId: resumeMessageId,
            messageId: resumeMessageId,
            cursor: cursor,
          };
          resumeReceipts.set(attemptId, receipt);
          return receipt;
        };
        let offered = false;
        try {
          return await withAccountPromptScope(
            owner,
            {
              scopeId: continuation.scopeId,
              access: 'execute',
              identity: {
                organizationId: binding.organizationId,
                workspaceId: binding.workspaceId,
                personId: binding.personId,
                employeeInstanceId: binding.employeeInstanceId,
                threadId: binding.threadId,
                employeeRevision: employee.employeeRevision,
                employeeVersionId: employee.employeeVersionId,
              },
              root: {
                nativeSessionId: binding.nativeSessionId,
                rootOriginDigest: dEntryBusinessRootDigest(binding),
                rootBindingRef: binding.preset.agentPreset,
              },
            },
            context,
            task.requestId,
            {
              continuation: true,
              resumeMessageId,
              memory: false,
              allowPreStepCompaction: true,
              prepareTurn: false,
            },
            signal,
            async (_scope, observer, _accept, beginOffer, retain) => {
              void observer.settled.then(
                () => terminal.done.resolve(),
                () => {},
              );
              try {
                await resume(beginOffer(signal), () => {
                  offered = true;
                  markOffered();
                });
                return acceptResume();
              } catch (error) {
                if (!offered) throw error;
                retain();
                // A positive receipt for the original request alone cannot
                // prove this wake ran. Require this observer's new insertion.
                const checking = AbortSignal.any([
                  owner.revoked,
                  AbortSignal.timeout(nativePromptPreparationMs),
                ]);
                const inserted = await observer
                  .readInsertedMessageId(checking)
                  .catch(() => undefined);
                if (inserted === source.messageId) {
                  const fact = await readCurrentInbox(
                    task.nativeSessionId,
                    {
                      source: 'prompt',
                      requestId: task.requestId,
                      messageId: inserted,
                      ...continuation,
                    },
                    checking,
                  ).catch(() => null);
                  if (
                    fact?.cursor === source.cursor &&
                    fact.messageId === inserted
                  )
                    return acceptResume();
                }
                throw error;
              }
            },
            signal,
            terminal.done.promise,
          );
        } finally {
          if (!offered) terminal.done.resolve();
        }
      },
    };
    const goalQueue = createDEntryTaskQueue(undefined, input.store, {
      requireCutover: true,
    });
    const steerQueue = createDEntryTaskQueue(undefined, input.store, {
      requireCutover: true,
    });
    const inFlightSteers = new Set<string>();
    const steerObservers = new Map<string, NativePromptObservation>();
    const terminalStates = new Set(['succeeded', 'failed', 'cancelled']);
    const retrySteerTx = <T>(
      site: string,
      operation: () => Promise<T>,
      retrySignal?: AbortSignal,
    ) =>
      withRetryableTransaction(
        {
          begin: (fn: (tx: never) => Promise<T>) => fn(undefined as never),
        } as unknown as Pick<ReturnType<typeof getDatabase>, 'begin'>,
        () => operation(),
        { site, signal: retrySignal },
      );

    async function reconcilePendingSteer(
      pending: {
        taskId: string;
        requestId: string;
        nativeSessionId: string;
        attempt: DEntrySteerAttempt;
        targetState: string | null;
      },
      signal: AbortSignal,
      source: 'request' | 'orphan-sweep',
    ): Promise<'steered' | 'steer_unavailable' | 'unconfirmed'> {
      const facts = await readCurrentInbox(
        pending.nativeSessionId,
        {
          source: 'prompt',
          requestId: pending.requestId,
          scopeId: pending.attempt.attemptId,
          steered: true,
        },
        signal,
      );
      if (facts) {
        const committed = await retrySteerTx(
          'account_steer_reconcile_commit',
          () =>
            steerQueue.commitSteerQueued(
              entry.host,
              pending.taskId,
              pending.attempt.attemptId,
              {
                receiptId: facts.messageId,
                messageId: facts.messageId,
                cursor: facts.cursor,
              },
            ),
          signal,
        );
        if (!committed) return 'unconfirmed';
        if (source === 'orphan-sweep') {
          console.info('[person-vm] account queued steer orphan reconciled', {
            executionId: pending.taskId,
            outcome: 'committed',
          });
        }
        return 'steered';
      }
      const targetEnded =
        pending.targetState === null ||
        terminalStates.has(pending.targetState) ||
        pending.attempt.targetGeneration !== entry.host.generation;
      if (targetEnded) {
        await retrySteerTx(
          'account_steer_reconcile_rollback',
          () =>
            steerQueue.rollbackSteerQueued(
              entry.host,
              pending.taskId,
              pending.attempt.attemptId,
            ),
          signal,
        );
        await steerObservers.get(pending.attempt.attemptId)?.close();
        if (source === 'orphan-sweep') {
          console.info('[person-vm] account queued steer orphan reconciled', {
            executionId: pending.taskId,
            outcome: 'rolled_back',
          });
        }
        return 'steer_unavailable';
      }
      return 'unconfirmed';
    }
    async function reconcilePendingSteers(signal: AbortSignal) {
      const pending = await steerQueue.readPendingSteerAttempts(
        entry.host,
        signal,
      );
      if (!pending.length) return false;
      let anyUnconfirmed = false;
      for (const item of pending) {
        signal.throwIfAborted();
        if (inFlightSteers.has(item.attempt.attemptId)) {
          anyUnconfirmed = true;
          continue;
        }
        try {
          using budget = createLinkedAbortSignal([signal], {
            timeoutMs: steerReconcileTimeoutMs,
          });
          const outcome = await reconcilePendingSteer(
            item,
            budget.signal,
            'orphan-sweep',
          );
          if (outcome === 'unconfirmed') anyUnconfirmed = true;
        } catch (error) {
          signal.throwIfAborted();
          anyUnconfirmed = true;
          console.warn('[person-vm] account queued steer orphan sweep failed', {
            executionId: item.taskId,
            ...accountControlDiagnostic(error, signal),
          });
        }
      }
      return anyUnconfirmed;
    }
    async function steerQueued(
      context: RequestContext,
      taskId: string,
      threadId: string,
      signal: AbortSignal,
    ): Promise<DEntryTaskSteer> {
      await assertAttached(signal);
      // Phase 1: short PG transaction — verify authorization & fence Q/R.
      const begin = await retrySteerTx(
        'account_steer_begin',
        () =>
          steerQueue.beginSteerQueued(entry.host, context, taskId, threadId),
        signal,
      );
      if (begin.kind === 'already_steered') return { outcome: 'steered' };
      if (begin.kind === 'already_started')
        return { outcome: 'already_started' };
      if (begin.kind === 'steer_unavailable') {
        console.info('[person-vm] account queued steer unavailable', {
          executionId: taskId,
          phase: 'begin',
        });
        return { outcome: 'steer_unavailable' };
      }
      if (begin.kind === 'in_flight') {
        // S3: never replay agent.steer when a steerAttempt fence is already
        // in flight; only run read-only reconciliation.
        try {
          using reconcileLink = createLinkedAbortSignal([signal], {
            timeoutMs: steerReconcileTimeoutMs,
          });
          const outcome = await reconcilePendingSteer(
            {
              taskId: begin.task.id,
              requestId: begin.task.requestId,
              nativeSessionId: begin.binding.nativeSessionId,
              attempt: begin.attempt,
              targetState: begin.targetState,
            },
            reconcileLink.signal,
            'request',
          );
          if (outcome === 'steered') return { outcome: 'steered' };
          if (outcome === 'steer_unavailable')
            return { outcome: 'steer_unavailable' };
        } catch (error) {
          console.warn('[person-vm] account queued steer unconfirmed', {
            executionId: begin.task.id,
            phase: 'in_flight_reconcile',
            ...accountControlDiagnostic(error, signal),
          });
          throw new AccountSteerUnconfirmedError({ cause: error });
        }
        console.warn('[person-vm] account queued steer unconfirmed', {
          executionId: begin.task.id,
          phase: 'in_flight',
        });
        throw new AccountSteerUnconfirmedError();
      }

      const { attempt, task, target, binding } = begin;
      inFlightSteers.add(attempt.attemptId);
      const rollbackAttempt = () =>
        retrySteerTx('account_steer_rollback', () =>
          steerQueue.rollbackSteerQueued(
            entry.host,
            task.id,
            attempt.attemptId,
          ),
        );
      let guestSent = false;
      let retainObserver = false;
      let observer: NativePromptObservation | undefined;
      try {
        // Phase 2: strictly outside PG TX — validate prompt content & receipts,
        // then invoke synchronous Guest steer-running-turn.
        let parsedPrompt: ReturnType<
          ReturnType<
            (typeof TYPERT_REMOTE)['methods']['session/prompt']['input']
          >['create']
        > extends { parse(v: unknown): infer T }
          ? T
          : never;
        try {
          parsedPrompt = TYPERT_REMOTE.methods['session/prompt']
            .input({ strict: true })
            .create()
            .parse({ request: task.input.request });
        } catch {
          await rollbackAttempt();
          return { outcome: 'attachment_invalid' };
        }
        const receipts = [
          ...new Set(
            parsedPrompt.request.content
              .filter((part) => part.type === 'file')
              .map(({ receiptId }) => receiptId),
          ),
        ];
        if (receipts.length) {
          for (let offset = 0; offset < receipts.length; offset += 32) {
            const staged = z
              .boolean()
              .parse(
                await call(
                  entry,
                  'has-attachment-receipts',
                  { binding, receipts: receipts.slice(offset, offset + 32) },
                  signal,
                  owner,
                  assertAttached,
                ),
              );
            if (!staged) {
              await rollbackAttempt();
              console.info('[person-vm] account queued steer unavailable', {
                executionId: task.id,
                phase: 'receipts',
                reason: 'attachment_invalid',
              });
              return { outcome: 'attachment_invalid' };
            }
          }
        }

        const adapterId = owner.modelAdapterId;
        if (!adapterId) throw unavailable();
        observer = owner.observeAccountPrompt(
          {
            adapterId,
            sessionId: binding.nativeSessionId,
            requestId: task.requestId,
            scopeId: attempt.attemptId,
            steerTargetMessageId: target.messageId,
            prepareTurn: false,
          },
          owner.revoked,
          input.configuration.nativeMemoryEnabled,
          Boolean(entry.adapter?.vocationalTools?.length),
        );
        await waitForPromptFact(observer.ready, signal);
        signal.throwIfAborted();
        owner.revoked.throwIfAborted();
        // A lost reply can still mean this exact occurrence reached the inbox.
        guestSent = true;
        retainObserver = true;
        const tracked = observer;
        steerObservers.set(attempt.attemptId, tracked);
        const forget = () => {
          if (steerObservers.get(attempt.attemptId) === tracked)
            steerObservers.delete(attempt.attemptId);
        };
        void tracked.settled.then(forget, forget);
        const steered = nativeSteerResult.parse(
          await call(
            entry,
            'steer-running-turn',
            {
              binding,
              sessionId: binding.nativeSessionId,
              requestId: task.requestId,
              scopeId: attempt.attemptId,
              allriceOccurrence: target.messageId,
              content: parsedPrompt.request.content,
            },
            signal,
            owner,
            assertAttached,
          ),
        );

        // Phase 3a: Guest confirmed steered -> converge Q to succeeded.
        if (steered.kind === 'steered') {
          const committed = await retrySteerTx('account_steer_commit', () =>
            steerQueue.commitSteerQueued(
              entry.host,
              task.id,
              attempt.attemptId,
              {
                receiptId: steered.messageId,
                messageId: steered.messageId,
                cursor: steered.cursor,
              },
            ),
          );
          if (!committed) throw new AccountSteerUnconfirmedError();
          return { outcome: 'steered' };
        }

        // Phase 3b: Guest confirmed NOT steered -> roll back fence cleanly.
        retainObserver = false;
        await rollbackAttempt();
        console.info('[person-vm] account queued steer unavailable', {
          executionId: task.id,
          phase: 'guest',
          reason: steered.reason,
        });
        return { outcome: steered.reason };
      } catch (error) {
        if (!guestSent) {
          // Failed before calling steer-running-turn: safe to roll back.
          try {
            await rollbackAttempt();
          } catch (rollbackError) {
            console.warn(
              '[person-vm] account queued steer pre-send rollback failed',
              {
                executionId: task.id,
                ...accountControlDiagnostic(rollbackError, signal),
              },
            );
          }
          throw error;
        }
        // S3: Guest call outcome unknown -> NEVER replay. Run one bounded
        // read-only read-inbox check; if confirmed, converge via Phase 3a.
        try {
          using recovery = createLinkedAbortSignal(
            [owner.revoked, entry.stop.signal],
            { timeoutMs: steerReconcileTimeoutMs },
          );
          const facts = await readCurrentInbox(
            binding.nativeSessionId,
            {
              source: 'prompt',
              requestId: task.requestId,
              scopeId: attempt.attemptId,
              steered: true,
            },
            recovery.signal,
          );
          if (facts) {
            const committed = await retrySteerTx(
              'account_steer_recovery_commit',
              () =>
                steerQueue.commitSteerQueued(
                  entry.host,
                  task.id,
                  attempt.attemptId,
                  {
                    receiptId: facts.messageId,
                    messageId: facts.messageId,
                    cursor: facts.cursor,
                  },
                ),
            );
            if (!committed) throw new AccountSteerUnconfirmedError();
            return { outcome: 'steered' };
          }
        } catch {
          // Leave steerAttempt fence intact for background orphan reconciliation.
        }
        console.warn('[person-vm] account queued steer unconfirmed', {
          executionId: task.id,
          phase: 'guest',
          ...accountControlDiagnostic(error, signal),
        });
        throw new AccountSteerUnconfirmedError({ cause: error });
      } finally {
        inFlightSteers.delete(attempt.attemptId);
        if (observer && !retainObserver) await observer.close();
      }
    }
    let inspectPriorGoals = true;
    entry.tasks = createAccountTaskRuntime({
      host: entry.host,
      store: {
        ...input.store,
        withWriter: (host, operation, assertCommit) =>
          input.store.withWriter(
            host,
            (writer) =>
              operation({
                ...writer,
                async advance(transition) {
                  const attemptId = transition.previousAttempt?.attemptId;
                  // Exhausting the observation budget is no evidence of
                  // prompt failure. Roll back the queue and fence together.
                  if (
                    transition.source === 'prompt' &&
                    transition.closeUnconfirmedDispatch &&
                    (!attemptId || !revokedPromptAttempts.has(attemptId))
                  )
                    throw new DEntryAccountHostFenceError();
                  if (attemptId) revokedPromptAttempts.delete(attemptId);
                  await writer.advance(transition);
                },
              }),
            assertCommit,
          ),
      },
      lifetime: owner.revoked,
      onTaskWake: (taskId) => notifyAccountToolGrantTaskWake(entry, taskId),
      reconcilePendingSteers,
      steerQueued,
      resolveTeamReturn: (delivery, signal) =>
        resolveAccountTeamReturn(
          entry.host,
          delivery,
          signal,
          (request, active) =>
            call(
              entry,
              'read-delegation-results',
              request,
              active,
              owner,
              assertAttached,
            ),
          (active) =>
            readStoredTeamPreference(entry, owner)(
              delivery.nativeSessionId,
              delivery.authorization.grantEpoch,
              active,
            ),
          (active, transaction) =>
            assertExact(entry, active, true, job.jobId, { transaction }),
        ),
      async observeGoalWork(signal) {
        try {
          if (entry.goalAvailable)
            await goalRuntime(entry, owner).observe(
              signal,
              input.configuration.nativeGoalEnabled === true,
            );
          else if (inspectPriorGoals) {
            const work = await goalQueue.readGoalWorkHint(
              entry.host,
              signal,
              true,
            );
            if (work.retired)
              await goalQueue.settleRetiredGoals(entry.host, signal);
            inspectPriorGoals =
              work.active &&
              (
                await goalQueue.listGoalActivations(entry.host, {
                  previousGenerations: true,
                })
              ).length > 0;
          }
        } catch (error) {
          // Missing family-join evidence leaves A3/A4 fenced. The same
          // observer retries while this Host still serves the account.
          if (signal.aborted || error instanceof DEntryAccountHostFenceError)
            throw error;
        }
      },
      ports: {
        sessionAuthority: authority,
        sessionNative: guest.sessions,
        nativeInbox,
        recoveryAuthority: createAccountRecoveryAuthority(
          input.store,
          readStoredTeamPreference(entry, owner),
        ),
        assertRecoveryHostCurrent,
      },
      businessProof: {
        async assertSource() {
          throw denied();
        },
        async assertScheduleAdmission() {
          throw denied();
        },
        async assertBuiltinModule() {
          throw denied();
        },
      },
      authorizePrompt: (context, id, signal) =>
        authority.authorizeEnqueue(context, entry.host, id, signal),
    });
    return entry.tasks;
  };
}
