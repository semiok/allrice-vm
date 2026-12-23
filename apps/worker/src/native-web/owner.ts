import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types';
import { TYPERT_REMOTE as ModelsRemote } from '@deepseek-ai/dsh-api-settings-controller/remote';
import {
  isFixedSessionSchedule,
  projectNativeScheduleSnapshot,
} from '../d-entry/schedule-snapshot.js';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { Context } from '@deepseek-ai/cordis';
import { SessionId } from '@deepseek-ai/dsh-session';
import { WorkspaceId } from '@deepseek-ai/dsh-workspace';
import TypertRegistry from '@deepseek-ai/dsh-typert-registry';
import {
  RemoteError,
  type RemoteErrorCode,
  type RemoteErrorDetailsMap,
  type RemoteFailure,
} from '@deepseek-ai/dsh-typert-protocol';
import {
  clientRequestSchema,
  serverResponseSchema,
} from '@deepseek-ai/dsh-client-connection';
import { installConnection } from '@deepseek-ai/dsh-client-connection/client';
import * as GatewayClient from '@deepseek-ai/dsh-api-gateway/client';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { TYPERT_REMOTE as JOB_REMOTE } from '@deepseek-ai/dsh-api-job-controller/remote';
import { TYPERT_REMOTE as GOAL_REMOTE } from '@deepseek-ai/dsh-goal/remote';
import type { ScheduleDeliveryRecord } from '@deepseek-ai/dsh-schedule';
import { TYPERT_REMOTE as SCHEDULE_REMOTE } from '@deepseek-ai/dsh-schedule/remote';
import { TYPERT_REMOTE as PRINCIPAL_REMOTE } from '@allrice/d-entry-principal/remote';
import { nativeSessionRoot } from '@allrice/d-entry-principal/policy';
import {
  createDEntryPrincipalControl,
  type PrincipalInvocationObservation,
} from '../d-entry/principal-control.js';
import type {
  DEntryPrincipalIssue,
  DEntryScopeIssue,
} from '@allrice/d-entry-principal/types';
import {
  DEntryGoalRoundReceiptSchema,
  UuidSchema,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import { REMOTE_EVENT_STREAM_PAYLOAD } from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import {
  DEntryNativeTurnEndSchema,
  type DEntryNativeDeliveryClaim,
  getDEntryPageNativeRoot,
} from '@allrice/database';
import type {
  SessionFollowFrame,
  SessionAddress,
  SessionCreateRequest,
} from '@deepseek-ai/dsh-api-session-controller/types';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
  NativeWebGuestLaunchUnacknowledged,
  PersonVmError,
  sameVmBinding,
  type PersonVmBinding,
  type PersonVmJobExit,
  type PersonVmBootstrapScope,
  type NativeWebSetupFailure,
} from '@allrice/person-vm';
import type {
  ImageAttachmentRef,
  ImageRequestTarget,
} from '@deepseek-ai/dsh-attachment';
import { decodeProductionModelImage } from '../person-vm/production-model-images.js';
import type { NativeWebLaunch } from './launch.js';
import type {
  ManagedCarrierOffer,
  OpenManagedCarrier,
} from './account-capabilities/managed-carrier-wire.js';
import type {
  AccountTurnCandidate,
  AccountTurnLocator,
} from './account-capabilities/turn-context-wire.js';
import type { GuestSearchRequest } from '../person-vm/production-web-search.js';
import {
  isNativeActivityProjection,
  readNativeProfileActivity,
} from './activity.js';
import {
  nativeFullSessionCatalogByteLimit,
  nativePageRpcByteLimit,
  nativeWebTransport,
  type NativeOwnedUnary,
  type NativeWebSocketTiming,
} from './transport.js';
import type { NativeScheduleAction } from '../d-entry/schedules.js';
import {
  accountControlDiagnostic,
  nativeFirstWriteDiagnostic,
  nativeModelPinTiming,
  nativeSetupError,
  nativeSetupTarget,
} from './startup-diagnostic.js';
import {
  deferredPromptFact,
  NativePromptOccurrenceSchema,
  NativeRequestObservationSchema,
  observeNativePrompt,
  waitForPromptFact,
  type NativePromptOccurrence,
  type NativePromptObservation,
  type NativeToolObservation,
  type PublishNativeMemoryCall,
  type NativeManagedToolObservation,
} from './prompt-observation.js';

import type { DEntryFixedProfileSource } from '../d-entry/released-profile.js';
import {
  nativeWebSkillSource,
  type NativeWebVmAuthority,
} from './skill-source.js';
import {
  DEntryNativeRootRejected,
  DEntryScheduleJoinUnknown,
  DEntryScheduleSnapshotTooLarge,
} from '../d-entry/native-owner.js';
import { AccountAuthorityLeaseBusy } from '../person-vm/model-authorization/authority-read.js';

export class NativeRootJoinUnknown extends Error {
  constructor(cause: unknown) {
    super('NATIVE_ROOT_JOIN_UNKNOWN', { cause });
  }
}

/** The original account job exited because the wire lane could not be joined. */
export class NativeAccountWriteCarrierRetired extends PersonVmError {
  constructor() {
    super('RUNTIME_NOT_READY');
  }
}

type EditorEvidence<T> = (
  profile: DEntryFixedProfileSource,
  models: () => Promise<{ ok: true; value: ModelCatalog }>,
  signal: AbortSignal,
  modelAdapterId?: string,
) => Promise<T>;

export type NativeModelAttemptKind =
  'assistant' | 'compaction' | 'session-title';

/** Join the exact Guest pin even when begin lost its reply. The caller still
 * receives its original failure if both dispatch and the pin join fail. */
export async function withNativeModelWritePin(input: {
  begin(): Promise<string | null>;
  write(): Promise<void>;
  release(): Promise<void>;
  signal: AbortSignal;
  purpose: NativeModelAttemptKind;
  nativeAttemptId: string;
}) {
  let needsRelease = true;
  let failed: { error: unknown } | undefined;
  let writeEntered = false;
  let pinMs: number | undefined;
  const report = (
    stage: 'guest-pin' | 'authority' | 'pin-release',
    error: unknown,
  ) => {
    try {
      console.warn('[native-model] first-write checkpoint failed', {
        dispatchPhase: 'first-write',
        firstWriteStage: stage,
        purpose: input.purpose,
        nativeAttemptId: createHash('sha256')
          .update(input.nativeAttemptId)
          .digest('hex'),
        pinMs,
        writeEntered,
        ...(stage === 'pin-release'
          ? { cleanup: nativeFirstWriteDiagnostic(error) }
          : { failure: nativeFirstWriteDiagnostic(error, input.signal) }),
      });
    } catch {
      // Diagnostics must not replace the failure or prevent the join.
    }
  };
  try {
    const started = performance.now();
    let accepted;
    try {
      accepted = await input.begin();
    } finally {
      pinMs = performance.now() - started;
      try {
        nativeModelPinTiming.getStore()?.(pinMs);
      } catch {
        // Timing must preserve the pin result and its release.
      }
    }
    if (accepted !== 'true') {
      needsRelease = false;
      if (accepted === '"busy"') throw new AccountAuthorityLeaseBusy();
      throw new PersonVmError('AUTHORIZATION_DENIED');
    }
    input.signal.throwIfAborted();
    writeEntered = true;
    await input.write();
  } catch (error) {
    failed = { error };
    report(writeEntered ? 'authority' : 'guest-pin', error);
  }
  if (needsRelease)
    try {
      await input.release();
    } catch (error) {
      report('pin-release', error);
      if (!failed) throw error;
      // Preserve both causes and the unresolved owner-join contract. A
      // primary pre-write error alone does not authorize reuse of this pin.
      throw new PersonVmError('CLEANUP_INCOMPLETE', {
        cause: new AggregateError(
          [failed.error, error],
          'Native model dispatch and pin release failed',
          { cause: failed.error },
        ),
      });
    }
  if (failed) throw failed.error;
}

export type NativeTeamWritePreference = Readonly<{
  rootSessionId: string;
  grantEpoch: string;
  revision: number;
  legacy: boolean;
}>;

const nativeTerminalInventory = z.array(
  z.object({
    id: z.string().min(1).max(128),
    state: z.enum(['running', 'exited', 'failed']).optional(),
  }),
);

const scheduledMessages = z
  .array(
    z
      .object({
        messageId: z.string().min(1).max(256),
        scheduleIds: z
          .array(z.string().min(1).max(256))
          .min(1)
          .refine((ids) => new Set(ids).size === ids.length),
        digest: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict(),
  )
  .min(1)
  .max(64)
  .refine(
    (messages) =>
      new Set(messages.map(({ messageId }) => messageId)).size ===
      messages.length,
  );

export type NativeScheduledMessage = z.infer<typeof scheduledMessages>[number];

const goalModelInput = DEntryGoalRoundReceiptSchema.pick({
  goalId: true,
  revision: true,
  round: true,
  messageId: true,
  cursor: true,
  nativeTurn: true,
  nativeTurnStartSequence: true,
});

export type NativeGoalModelInput = z.infer<typeof goalModelInput>;

const nativePrompts = z
  .array(NativePromptOccurrenceSchema)
  .max(64)
  .refine(
    (prompts) =>
      new Set(
        prompts.map(({ sessionId, messageId }) =>
          JSON.stringify([sessionId, messageId]),
        ),
      ).size === prompts.length,
  );
const nativeRootWake = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('clear') }).strict(),
  z.object({ kind: z.literal('unproven') }).strict(),
  z
    .object({
      kind: z.literal('delegated'),
      turn: z.number().int().positive(),
      prompts: nativePrompts,
    })
    .strict(),
]);

const searchCallProof = z
  .object({
    brandMediaGrant: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional(),
    callId: z.string().min(1).max(256),
    sessionId: z.string().min(1).max(256),
    rootSessionId: z.string().min(1).max(256),
    claims: nativePrompts.refine((claims) => claims.length > 0),
    turn: z.number().int().positive(),
    cursor: z.number().int().nonnegative().optional(),
  })
  .strict();

export function readNativeModelAttempt(
  snapshot: Pick<
    Extract<SessionFollowFrame, { type: 'snapshot' }>,
    'records' | 'assistantStream'
  >,
  kind: NativeModelAttemptKind,
) {
  if (kind === 'assistant') {
    const attempt = snapshot.assistantStream?.activeAttempt;
    return attempt
      ? {
          kind,
          id: attempt.attemptId,
          turn: attempt.turn,
          cursor: attempt.startedAfterSeq,
        }
      : null;
  }
  if (kind === 'session-title') {
    for (const { event } of [...snapshot.records].reverse()) {
      if (event.type === 'session/end-seed') break;
      if (event.type === 'session/title-llm-request')
        return { kind, id: String(event.seq), turn: null, cursor: event.seq };
    }
    return null;
  }
  // Native automatic and manual compaction own a real journal bracket before
  // their summarizer enters Llm. A seed cut closes a prior lifecycle.
  for (const { event } of [...snapshot.records].reverse()) {
    if (event.type === 'session/end-seed' || event.type === 'compaction/end')
      break;
    if (event.type !== 'compaction/start') continue;
    const data = event.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const { compactionId, turn } = data;
    if (
      typeof compactionId !== 'string' ||
      !compactionId ||
      !(
        turn === null ||
        (typeof turn === 'number' && Number.isSafeInteger(turn))
      )
    )
      return null;
    return { kind, id: compactionId, turn, cursor: event.seq };
  }
  return null;
}

type ReusableNativeAttempt = {
  key: string;
  attempt: NonNullable<ReturnType<typeof readNativeModelAttempt>>;
  managedId: string;
  recipient: string;
};

/** Real public Node control owner for one already published native Web job.
 * This is not Runtime.ready, editor readiness, or a VM-wide activity producer. */
export async function openNativeWebOwner(input: {
  scope: PersonVmBootstrapScope;
  dispatchLaunch?: Parameters<PersonVmBootstrapScope['launch']>[1];
  launch: NativeWebLaunch;
  context?: RequestContext;
  vm: NativeWebVmAuthority;
  lifetime: AbortSignal;
  cleanupTimeoutMs: number;
  account?: true;
  /** Reattach to an already acknowledged account Host without dispatching a job. */
  retainedAccountJob?: true;
  openManagedCarrier?(
    adapterId: string,
    carrier: string,
    lifetime: AbortSignal,
  ): ReturnType<OpenManagedCarrier> | undefined;
  startupPending?(): boolean;
  recordStartupFailure?(
    failure: NativeWebSetupFailure,
    signal: AbortSignal,
  ): Promise<void>;
  prepareAccountTurn?(
    locator: AccountTurnLocator,
    signal: AbortSignal,
  ): Promise<AccountTurnCandidate | undefined> | undefined;
  beforePrompt?(
    input: {
      binding: PersonVmBinding;
      adapterId: string;
      context: RequestContext;
      issue: DEntryPrincipalIssue;
    } & (
      | {
          endpoint: 'session/prompt' | 'subagents/prompt';
          requestId: string;
          mode: 'queue' | 'steer';
          child?: { sessionId: string; parentSessionId: string };
          observe(
            signal: AbortSignal,
            onTool?: (fact: NativeToolObservation) => void,
            onMemoryCall?: PublishNativeMemoryCall,
          ): NativePromptObservation;
        }
      | {
          endpoint: 'session/updateQueue';
          child?: { sessionId: string; parentSessionId: string };
          itemId: string;
          action: 'edit' | 'remove' | 'steer';
        }
    ),
    signal: AbortSignal,
  ): Promise<PrincipalInvocationObservation | undefined>;
}) {
  let step = 'validate-setup';
  let transportStatus: number | undefined;
  let controlHandshakeStatus: number | undefined;
  let startupFailureAudit: Promise<void> | undefined;
  let startupComplete = false;
  function stage(next: string) {
    step = next;
    transportStatus = undefined;
  }
  function recordingStartup() {
    return !startupComplete || input.startupPending?.() === true;
  }
  function recordFailure(reason: unknown, failedStep = step) {
    if (!recordingStartup() || startupFailureAudit) return;
    startupFailureAudit = Promise.resolve();
    const diagnostic: NativeWebSetupFailure = {
      step: failedStep,
      ...nativeSetupError(
        reason,
        (failedStep === step ? transportStatus : undefined) ??
          (failedStep === 'control-first-frame'
            ? controlHandshakeStatus
            : undefined),
      ),
      target: nativeSetupTarget(input.launch.auth.origin),
    };
    try {
      console.warn('[MET-273] native Web startup failed', {
        requestId: UuidSchema.safeParse(input.context?.requestId).data,
        vmId: UuidSchema.safeParse(input.scope.binding.vmId).data,
        leaseEpoch: input.scope.binding.leaseEpoch,
        ...diagnostic,
        ...(failedStep === 'startup-authority' &&
          accountControlDiagnostic(reason)),
      });
    } catch {
      // Logging cannot change the failure or its cleanup.
    }
    if (input.recordStartupFailure) {
      // A stalled diagnostic writer must not delay the cause or cleanup.
      const budget = new AbortController();
      let timer: ReturnType<typeof setTimeout>;
      const deadline = new Promise<void>((done) => {
        timer = setTimeout(() => {
          budget.abort();
          done();
        }, 250);
      });
      const audit = Promise.resolve().then(() =>
        input.recordStartupFailure!(diagnostic, budget.signal),
      );
      startupFailureAudit = Promise.race([
        audit.catch(() => {}),
        deadline,
      ]).finally(() => clearTimeout(timer));
    }
  }
  if (
    !input.scope.readNativeWebAuth ||
    !Number.isSafeInteger(input.cleanupTimeoutMs) ||
    input.cleanupTimeoutMs <= 0
  ) {
    const error = new PersonVmError('PROVIDER_FAILED');
    recordFailure(error);
    await startupFailureAudit;
    throw error;
  }
  const binding = Object.freeze({ ...input.scope.binding });
  if (!sameVmBinding(input.launch.binding, binding)) {
    const error = new PersonVmError('LEASE_LOST');
    recordFailure(error);
    await startupFailureAudit;
    throw error;
  }
  stage('startup-authority');
  const stale = new AbortController(),
    carrier = new AbortController(),
    waitAbort = new AbortController(),
    serviceReady = new AbortController(),
    jobExited = new AbortController();
  // Business cancellation fences calls; the separate carrier survives to carry
  // typed close/closed/end until normal cleanup, actual loss or exact stop.
  const lifetime = createLinkedAbortSignal([input.lifetime, stale.signal]);
  const signal = lifetime.signal;
  let installedModelAdapter: string | undefined;
  const writeCarrier = randomUUID();
  let writeCarrierReady = false;
  let managedStreamCarrier: ManagedCarrierOffer | undefined;
  const scheduleWrites = new Map<
    string,
    { pending: boolean; current: boolean; readers: number }
  >();
  let activityRevision = 0;
  // job/list is a visibility filter, with unowned Jobs visible to every
  // selector. This fresh selector creates no native Session.
  const unownedJobSelector = SessionId(randomUUID());
  let ready = false,
    closing: Promise<void> | undefined,
    hostClosing: Promise<void> | undefined;
  let job: Awaited<ReturnType<PersonVmBootstrapScope['launch']>> | undefined;
  let starting: Promise<NonNullable<typeof job>> | undefined;
  let unacknowledgedLaunch: PersonVmError | undefined;
  let nativeWait: Promise<PersonVmJobExit> | undefined;
  let nativeJobExited = false;
  let nativeStopConfirmed = false;
  const root = new Context();
  const principals = createDEntryPrincipalControl(root, {
    carrier: carrier.signal,
    cleanupTimeoutMs: input.cleanupTimeoutMs,
    terminalDispatched: () => activityRevision++,
  });
  const operations = new Set<Promise<unknown>>();
  // The account model owns this address for one request. The opening
  // coordinates are released with that address.
  const managedAttempts = new WeakMap<SessionAddress, ReusableNativeAttempt>();
  const managedWriteProofs = new WeakMap<
    object,
    Omit<ReusableNativeAttempt, 'key'> & {
      address: SessionAddress;
      fenced: boolean;
    }
  >();
  const accountPrompts = new Map<
    string,
    {
      observer: NativePromptObservation;
      calls: Map<string, PublishNativeMemoryCall<NativeManagedToolObservation>>;
      revoked: AbortSignal;
    }
  >();
  const accountPromptKey = ({
    sessionId,
    scopeId,
    requestId,
  }: Pick<NativePromptOccurrence, 'sessionId' | 'scopeId' | 'requestId'>) =>
    JSON.stringify([sessionId, scopeId, requestId]);
  function own<T>(operation: Promise<T>): Promise<T> {
    operations.add(operation);
    void operation.then(
      () => operations.delete(operation),
      () => operations.delete(operation),
    );
    return operation;
  }
  function setup<T>(work: () => PromiseLike<T>): Promise<T> {
    signal.throwIfAborted();
    return own(
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return work();
      }),
    );
  }
  async function joinOperations() {
    while (operations.size) await Promise.allSettled([...operations]);
  }
  let disconnected: Promise<void> | undefined;
  let carrierReleased: Promise<void> | undefined;
  let unconfirmedAccountWrite = false;
  let unconfirmedWriteStop: Promise<void> | undefined;
  const lost = (
    source:
      | 'websocket'
      | 'control-stream'
      | 'native-observation'
      | 'native-exit'
      | 'binding-check'
      | 'unconfirmed-native-write'
      | 'startup-deadline',
    reason: unknown = new PersonVmError('PROVIDER_FAILED'),
    details?: {
      diagnosticError?: unknown;
      closeCode?: number;
      httpStatus?: number;
      websocketTiming?: NativeWebSocketTiming;
      exitCode?: number;
      timedOut?: boolean;
    },
  ) => {
    if (disconnected) return;
    if (input.account && ready && !closing) {
      const jobId = job?.jobId;
      try {
        console.warn('[person-vm] account Host control lost', {
          at: new Date().toISOString(),
          vmId: binding.vmId,
          leaseEpoch: binding.leaseEpoch,
          jobIdSha256: jobId
            ? createHash('sha256').update(jobId).digest('hex')
            : undefined,
          phase: 'after-native-control-baseline',
          source,
          ...(source !== 'websocket' || details?.diagnosticError !== undefined
            ? nativeSetupError(
                details?.diagnosticError ?? reason,
                details?.httpStatus === 101 ? undefined : details?.httpStatus,
              )
            : {}),
          handshakeStatus: details?.httpStatus,
          closeCode: details?.closeCode,
          websocketTiming: details?.websocketTiming,
          exitCode: details?.exitCode,
          timedOut: details?.timedOut,
        });
      } catch {
        // Diagnostics never hold the authority fence or interrupt cleanup.
      }
    }
    recordFailure(reason);
    const abortCarrier = () => {
      carrier.abort(new PersonVmError('PROVIDER_FAILED'));
    };
    const audit = startupFailureAudit;
    // Publish before abort callbacks can reenter. Local drain is not remote ACK.
    disconnected = Promise.resolve().then(async () => {
      if (audit) {
        await audit;
        abortCarrier();
      }
      // A lost Web connection is not a guest exit. Keep the exact native
      // waiter owned until it observes completion or final Host cleanup.
      await Promise.allSettled([starting]);
      const results = await Promise.allSettled([
        principals.drainLocal(),
        transport.close(),
      ]);
      await joinOperations();
      const [fiber] = await Promise.allSettled([root.fiber.dispose()]);
      if (
        fiber.status === 'rejected' ||
        results.some((r) => r.status === 'rejected')
      )
        throw new PersonVmError('CLEANUP_INCOMPLETE');
    });
    ready = false;
    const withdrawal = new PersonVmError('PROVIDER_FAILED');
    principals.fence(withdrawal);
    stale.abort(withdrawal);
    if (!audit) abortCarrier();
    void disconnected.catch(() => {});
  };
  function joinUnconfirmedAccountWrite() {
    if (unconfirmedWriteStop) return unconfirmedWriteStop;
    const currentJob = job;
    if (!currentJob) throw new PersonVmError('CLEANUP_INCOMPLETE');
    const stop = Promise.resolve().then(async () => {
      if (nativeJobExited) return;
      await currentJob.cancelAndWait(
        AbortSignal.timeout(input.cleanupTimeoutMs),
      );
      nativeJobExited = true;
    });
    unconfirmedWriteStop = stop;
    void stop.catch(() => {
      if (unconfirmedWriteStop === stop) unconfirmedWriteStop = undefined;
    });
    return stop;
  }
  function fenceUnconfirmedAccountWrite(error: unknown) {
    if (!input.account) return;
    // A new carrier cannot adopt a Guest with an unjoined native mutation or
    // a pinned provider write. Stop the exact job, never expire its proof.
    unconfirmedAccountWrite = true;
    lost('unconfirmed-native-write', error);
    if (job) void joinUnconfirmedAccountWrite().catch(() => {});
  }
  const transport = nativeWebTransport(
    input.launch.auth.origin,
    carrier.signal,
    ({ error, closeCode, httpStatus, timing }) =>
      lost('websocket', undefined, {
        diagnosticError: error,
        closeCode,
        httpStatus,
        websocketTiming: timing,
      }),
    (error, status, failed, source) => {
      if (!recordingStartup()) return;
      if (startupFailureAudit) return failed ? startupFailureAudit : undefined;
      if (source === 'websocket') {
        if (!failed) {
          controlHandshakeStatus = status;
          return;
        }
        if (step !== 'control-first-frame') stage('control-websocket');
      }
      transportStatus = status;
      if (failed) {
        recordFailure(error);
        return startupFailureAudit;
      }
    },
  );
  function joinHost() {
    if (hostClosing) return hostClosing;
    ready = false;
    hostClosing = Promise.resolve().then(async () => {
      // This function proves LOCAL join only. Normal close separately requires
      // the scope stream ACK; exact-stop retirement must not ask a dead Host.
      stale.abort();
      carrier.abort();
      waitAbort.abort();
      await Promise.allSettled([starting, nativeWait, disconnected]);
      const results = await Promise.allSettled([
        principals.drainLocal(),
        transport.close(),
      ]);
      await joinOperations();
      const [fiber] = await Promise.allSettled([root.fiber.dispose()]);
      if (
        fiber.status === 'rejected' ||
        results.some((r) => r.status === 'rejected')
      )
        throw new PersonVmError('CLEANUP_INCOMPLETE');
    });
    const attempt = hostClosing;
    void attempt.catch(() => {
      if (hostClosing === attempt) hostClosing = undefined;
    });
    return attempt;
  }
  function close() {
    if (closing) return closing;
    // Publish before fence/abort: nested close must join this exact attempt.
    closing = Promise.resolve().then(async () => {
      if (startupFailureAudit) await startupFailureAudit;
      const [scopes] = await Promise.allSettled([principals.close()]);
      // Even an unknown remote scope must get a real local drain. Only this
      // shared owner's close owns job cancellation; page scopes never do.
      const results = await Promise.allSettled([
        joinHost(),
        (async () => {
          await Promise.allSettled([starting]);
          // No await between this private stop-fact check and first dispatch.
          if (job && !nativeStopConfirmed && !nativeJobExited) {
            if (unconfirmedAccountWrite) return joinUnconfirmedAccountWrite();
            await job.cancelAndWait(
              AbortSignal.timeout(input.cleanupTimeoutMs),
            );
            nativeJobExited = true;
          }
        })(),
      ]);
      const failures = [scopes, ...results].flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      if (failures.length)
        throw new PersonVmError('CLEANUP_INCOMPLETE', {
          cause: new AggregateError(failures, 'Native owner cleanup failed'),
        });
    });
    ready = false;
    // Both authority paths describe the same withdrawal. The page carrier
    // can then match the admitted operation's terminal to this exact reason.
    const reason = new PersonVmError('LEASE_LOST');
    principals.fence(reason);
    stale.abort(reason);
    return closing;
  }
  function retireExitedOwner() {
    const previous = closing;
    // Join the exact exited owner locally. Only a confirmed VM stop can
    // resolve an otherwise unconfirmed native PTY exit.
    closing = Promise.resolve().then(async () => {
      await Promise.allSettled([previous, hostClosing, disconnected]);
      hostClosing = undefined;
      await joinHost();
      if (nativeStopConfirmed) await principals.retireAfterNativeStop();
      else await principals.retireAfterJobExit();
      input.lifetime.removeEventListener('abort', aborted);
    });
    ready = false;
    const reason = new PersonVmError('LEASE_LOST');
    principals.fence(reason);
    stale.abort(reason);
    carrier.abort();
    waitAbort.abort();
    return closing;
  }
  function releaseCarrier() {
    if (!closing) {
      closing = Promise.resolve().then(async () => {
        await joinHost();
        input.lifetime.removeEventListener('abort', aborted);
      });
      ready = false;
      principals.fence();
    }
    return closing;
  }
  async function joinLostAccountCarrier(current: PersonVmBinding) {
    if (!input.account || !sameVmBinding(binding, current))
      throw new PersonVmError('LEASE_LOST');
    if (nativeJobExited || (!carrierReleased && (!disconnected || closing)))
      throw new PersonVmError('RUNTIME_NOT_READY');
    carrierReleased ??= releaseCarrier();
    await carrierReleased;
    if (nativeJobExited) throw new PersonVmError('RUNTIME_NOT_READY');
  }
  const aborted = () => {
    recordFailure(
      input.scope.signal.aborted
        ? input.scope.signal.reason
        : input.lifetime.reason,
    );
    void (
      !startupComplete && input.retainedAccountJob ? releaseCarrier() : close()
    ).catch(() => {});
  };
  input.lifetime.addEventListener('abort', aborted, { once: true });
  input.scope.signal.addEventListener('abort', aborted, { once: true });
  if (input.lifetime.aborted || input.scope.signal.aborted) aborted();
  const startupTimer = setTimeout(
    () =>
      lost(
        'startup-deadline',
        new DOMException('Native Web startup timed out', 'TimeoutError'),
      ),
    input.launch.auth.timeoutMs,
  );
  async function readCurrentSessions(
    requestSignal: AbortSignal,
    assertCurrent: (signal: AbortSignal) => Promise<void>,
    readSettled?: () => void,
  ) {
    using currentLink = createLinkedAbortSignal([signal, requestSignal]);
    const current = currentLink.signal;
    if (current.aborted) {
      readSettled?.();
      return Promise.reject(current.reason);
    }
    // Register before entering either asynchronous guard, including reentrant close.
    return await own(
      Promise.resolve().then(async () => {
        try {
          current.throwIfAborted();
          await assertCurrent(current);
          current.throwIfAborted();
        } catch (error) {
          readSettled?.();
          throw error;
        }
        const result = readSettled
          ? await readOwnedSessions(current, readSettled).catch(() =>
              GatewayClient.carrierFailure(
                'session/list',
                new Error('Native catalog reply could not be verified'),
              ),
            )
          : await root.remote.session.list({}, current);
        await assertCurrent(current);
        current.throwIfAborted();
        return result;
      }),
    );
  }
  async function readChildPromptTarget(
    context: RequestContext,
    sessionId: string,
    active: AbortSignal,
    expectedParent: string | undefined,
    readSettled: () => void,
  ) {
    const result = await readCurrentSessions(
      active,
      (current) => input.vm.assertCurrentBinding(context, binding, current),
      readSettled,
    );
    if (!result.ok) throw result.error;
    const rows = result.value.items;
    const entries = new Map(
      rows.map((entry) => [String(entry.sessionId), entry]),
    );
    const target = entries.get(sessionId);
    const rootEntry = nativeSessionRoot(entries, sessionId);
    const parent =
      target?.parentSessionId && entries.get(target.parentSessionId);
    if (
      entries.size !== rows.length ||
      target?.origin !== 'subagent' ||
      !rootEntry ||
      !parent?.agentAvailable ||
      (expectedParent !== undefined && expectedParent !== parent.sessionId)
    )
      throw new PersonVmError('AUTHORIZATION_DENIED');
    return {
      rootSessionId: rootEntry.sessionId,
      child: {
        sessionId: target.sessionId,
        parentSessionId: parent.sessionId,
      },
    };
  }
  function readGraph(current: AbortSignal) {
    return transport.readIndex(current).then((html): unknown => {
      const rows = [
        ...html.matchAll(
          /<script>globalThis\["__DSH_BOOT__"\] = ([^<]+)<\/script>/g,
        ),
      ];
      if (rows.length !== 1) throw new PersonVmError('RUNTIME_NOT_READY');
      return JSON.parse(rows[0]![1]!);
    });
  }
  function readBundle(
    reference: string,
    expectedBytes: number,
    current: AbortSignal,
  ) {
    if (
      !/^plugins\/\?\?(?:[@a-z\d._/-]+(?:,[@a-z\d._/-]+)*)&rev=[a-f\d]+$/i.test(
        reference,
      )
    )
      throw new PersonVmError('RUNTIME_NOT_READY');
    const url = new URL(reference, input.launch.auth.origin);
    if (url.pathname !== '/plugins/' || url.hash)
      throw new PersonVmError('RUNTIME_NOT_READY');
    return transport.readExact(url, expectedBytes, current);
  }
  async function readCurrent<T>(
    requestSignal: AbortSignal,
    assertCurrent: (active: AbortSignal) => Promise<void>,
    read: (active: AbortSignal) => Promise<T>,
  ) {
    using currentLink = createLinkedAbortSignal([signal, requestSignal]);
    const current = currentLink.signal;
    return await own(
      Promise.resolve().then(async () => {
        current.throwIfAborted();
        if (!ready || closing) throw new PersonVmError('RUNTIME_NOT_READY');
        await assertCurrent(current);
        current.throwIfAborted();
        const result = await read(current);
        await assertCurrent(current);
        current.throwIfAborted();
        return result;
      }),
    );
  }

  function assertVmForRead(context: RequestContext, active: AbortSignal) {
    return input.account
      ? input.vm.assertCurrentBinding(context, binding, active, {
          shortRead: true,
        })
      : input.vm.assertCurrentBinding(context, binding, active);
  }

  async function readManagedAttempt(
    adapterId: string,
    address: SessionAddress,
    attempt: NonNullable<ReturnType<typeof readNativeModelAttempt>>,
    active: AbortSignal,
    expected?: { managedId: string; recipient: string },
  ) {
    const canFenceWrite = attempt.kind !== 'session-title';
    const proof = await transport.readManagedModelProof(
      JSON.stringify({
        adapterId,
        sessionId:
          address.kind === 'session'
            ? address.sessionId
            : address.childSessionId,
        purpose: attempt.kind,
        ...(attempt.kind !== 'session-title' && {
          nativeAttemptId: attempt.id,
        }),
        cursor: attempt.cursor,
        turn: attempt.turn,
        ...(canFenceWrite && { firstWriteFence: true }),
      }),
      active,
    );
    if (!proof) return null;
    const value = JSON.parse(proof) as {
      id?: unknown;
      recipient?: unknown;
      sourceTurn?: unknown;
      priorAssistantSequence?: unknown;
      prompts?: unknown;
      continuedTurns?: unknown;
      scheduled?: unknown;
      goal?: unknown;
      rootSessionId?: unknown;
      delegated?: unknown;
      inheritedPromptIndexes?: unknown;
      teamRootRelay?: unknown;
      teamChild?: unknown;
      subagentGrantEpoch?: unknown;
      observation?: unknown;
      firstWriteFence?: unknown;
    };
    const id = UuidSchema.safeParse(value?.id);
    if (
      !id.success ||
      typeof value.recipient !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(value.recipient)
    )
      throw new PersonVmError('PROVIDER_FAILED');
    // A different native call may have taken the session's slot. Its receipt
    // cannot validate the opening frame of the previous call.
    if (
      expected &&
      (id.data !== expected.managedId || value.recipient !== expected.recipient)
    )
      return null;
    const prompts = nativePrompts.safeParse(value?.prompts);
    const continued = z
      .array(nativePrompts.min(1))
      .min(1)
      .optional()
      .safeParse(value?.continuedTurns);
    const scheduled = scheduledMessages.optional().safeParse(value?.scheduled);
    const goal = goalModelInput.optional().safeParse(value?.goal);
    const inherited = z
      .array(z.number().int().nonnegative())
      .max(64)
      .safeParse(value?.inheritedPromptIndexes);
    if (
      Object.keys(value).length !==
        (Object.hasOwn(value, 'observation') ? 8 : 7) +
          (Object.hasOwn(value, 'scheduled') ? 1 : 0) +
          (Object.hasOwn(value, 'teamRootRelay') ? 1 : 0) +
          (Object.hasOwn(value, 'teamChild') ? 1 : 0) +
          (Object.hasOwn(value, 'subagentGrantEpoch') ? 1 : 0) +
          (Object.hasOwn(value, 'goal') ? 1 : 0) +
          (Object.hasOwn(value, 'continuedTurns') ? 1 : 0) +
          (Object.hasOwn(value, 'priorAssistantSequence') ? 1 : 0) +
          (Object.hasOwn(value, 'firstWriteFence') ? 1 : 0) ||
      (Object.hasOwn(value, 'firstWriteFence') &&
        (!canFenceWrite || value.firstWriteFence !== true)) ||
      !Number.isSafeInteger(value.sourceTurn) ||
      (attempt.turn !== null && value.sourceTurn !== attempt.turn) ||
      typeof value.rootSessionId !== 'string' ||
      !value.rootSessionId ||
      value.rootSessionId.length > 256 ||
      (address.kind === 'session' &&
        value.rootSessionId !== address.sessionId) ||
      typeof value.delegated !== 'boolean' ||
      (address.kind === 'subagent' && !value.delegated) ||
      !prompts.success ||
      !continued.success ||
      !scheduled.success ||
      !goal.success ||
      (goal.data &&
        (scheduled.data !== undefined ||
          prompts.data.length !== 0 ||
          value.observation != null ||
          goal.data.nativeTurn !== attempt.turn ||
          goal.data.nativeTurnStartSequence >= goal.data.cursor ||
          goal.data.cursor > attempt.cursor)) ||
      (scheduled.data || goal.data
        ? attempt.kind === 'session-title' ||
          address.kind !== 'session' ||
          value.delegated
        : !prompts.data.length) ||
      !inherited.success ||
      (value.teamRootRelay !== undefined &&
        (value.teamRootRelay !== true ||
          address.kind !== 'session' ||
          attempt.kind === 'session-title' ||
          scheduled.data !== undefined ||
          inherited.data.length === 0)) ||
      (value.teamChild !== undefined &&
        (value.teamChild !== true ||
          address.kind !== 'subagent' ||
          !value.delegated)) ||
      (value.subagentGrantEpoch !== undefined &&
        (!UuidSchema.safeParse(value.subagentGrantEpoch).success ||
          value.teamChild !== undefined ||
          value.teamRootRelay !== undefined ||
          scheduled.data !== undefined ||
          goal.data !== undefined ||
          inherited.data.length === 0 ||
          attempt.kind === 'session-title')) ||
      (value.delegated && address.kind === 'session' && !inherited.data.length)
    )
      throw new PersonVmError('PROVIDER_FAILED');
    const observation = NativeRequestObservationSchema.nullable().safeParse(
      value.observation ?? null,
    );
    const references = new Set(inherited.data);
    if (
      references.size !== inherited.data.length ||
      ((scheduled.data || goal.data) && inherited.data.length !== 0) ||
      inherited.data.some((index) => index >= prompts.data.length) ||
      prompts.data.some((prompt, index) => {
        if (references.has(index))
          return (
            (prompt.sessionId === value.rootSessionId) ===
            !!prompt.parentSessionId
          );
        return address.kind === 'session'
          ? prompt.sessionId !== address.sessionId ||
              prompt.parentSessionId !== undefined
          : prompt.sessionId !== address.childSessionId ||
              prompt.parentSessionId !== address.parentSessionId;
      })
    )
      throw new PersonVmError('PROVIDER_FAILED');
    const witness = observation.success ? observation.data : null;
    const priorAssistantSequence = value.priorAssistantSequence;
    if (
      priorAssistantSequence !== undefined &&
      (attempt.kind !== 'assistant' ||
        typeof priorAssistantSequence !== 'number' ||
        !Number.isSafeInteger(priorAssistantSequence) ||
        priorAssistantSequence <= 0 ||
        priorAssistantSequence > attempt.cursor ||
        (witness?.originalHuman &&
          priorAssistantSequence <= witness.originalHuman.sequence) ||
        !prompts.data[0] ||
        references.has(0))
    )
      throw new PersonVmError('PROVIDER_FAILED');
    const continuedTurns = continued.data;
    if (
      continuedTurns &&
      (attempt.kind === 'session-title' ||
        attempt.turn === null ||
        address.kind !== 'session' ||
        value.delegated ||
        scheduled.data ||
        goal.data ||
        (prompts.data.length === 1 && witness?.human) ||
        continuedTurns.some((round, index) => {
          const { turn } = round[0]!;
          return (
            turn >= attempt.turn! ||
            (index > 0 && continuedTurns[index - 1]![0]!.turn >= turn) ||
            round.some(
              (item) =>
                item.turn !== turn ||
                item.sessionId !== address.sessionId ||
                item.parentSessionId !== undefined ||
                prompts.data.some(
                  (current) =>
                    current.messageId === item.messageId ||
                    current.requestId === item.requestId,
                ),
            )
          );
        }))
    )
      throw new PersonVmError('PROVIDER_FAILED');
    return {
      managedId: id.data,
      fenced: value.firstWriteFence === true,
      adopted:
        !value.delegated &&
        witness?.proofState === 'adopted' &&
        witness.human !== null,
      proof: {
        ...attempt,
        id: attempt.kind === 'assistant' || goal.data ? attempt.id : id.data,
        ...(goal.data && {
          goal: goal.data,
          ...(attempt.kind === 'compaction' && { managedAttemptId: id.data }),
        }),
        recipient: value.recipient,
        sourceTurn: value.sourceTurn as number,
        rootSessionId: value.rootSessionId,
        delegated: value.delegated,
        ...(priorAssistantSequence !== undefined && { priorAssistantSequence }),
        inheritedPromptIndexes: inherited.data,
        ...(value.teamRootRelay === true && { teamRootRelay: true }),
        ...(value.teamChild === true && { teamChild: true }),
        ...(typeof value.subagentGrantEpoch === 'string' && {
          subagentGrantEpoch: value.subagentGrantEpoch,
        }),
        observation: witness,
        promptIds: prompts.data.map(({ requestId }) => requestId),
        prompts: prompts.data,
        ...(continuedTurns && { continuedTurns }),
        scheduled: scheduled.data,
      },
    };
  }
  async function readNativeTerminalIds(
    sessionId: string,
    signal: AbortSignal,
    reader = transport,
  ) {
    const result = await readUnaryReply(
      'terminal/list',
      { sessionId },
      signal,
      undefined,
      reader,
    );
    // rc.2 lists committed terminals and failed allocations whose cleanup
    // remains unconfirmed. The Account provider publishes exit only after
    // the exact A2 namespace join and Worker receipt both settle.
    const terminals = nativeTerminalInventory.parse(replyValue(result));
    const ids = new Set(terminals.map(({ id }) => id));
    if (ids.size !== terminals.length)
      throw new PersonVmError('PROVIDER_FAILED');
    return input.account
      ? new Set(
          terminals
            .filter(({ state }) => state !== 'exited')
            .map(({ id }) => id),
        )
      : ids;
  }

  async function readUnaryReply(
    method: NativeOwnedUnary,
    args: object,
    signal: AbortSignal,
    maxBytes?: number,
    reader = transport,
  ) {
    const rpcId = randomUUID();
    const body = JSON.stringify(
      clientRequestSchema.parse({
        type: 'client-request',
        method,
        rpcId,
        payload: { args },
      }),
    );
    const wire = await reader.readUnaryReply(method, body, signal, maxBytes);
    const reply = serverResponseSchema.parse(JSON.parse(wire));
    if (reply.rpcId !== rpcId) throw new PersonVmError('PROVIDER_FAILED');
    return reply.result;
  }
  function replyValue(result: Awaited<ReturnType<typeof readUnaryReply>>) {
    if (result.ok) return result.value;
    throw new PersonVmError('PROVIDER_FAILED');
  }
  let scheduleChanges: Promise<void> | undefined;
  function watchScheduleChanges(identity: DEntryIdentity, notify: () => void) {
    if (scheduleChanges) return scheduleChanges;
    const initial = deferredPromptFact<void>();
    scheduleChanges = initial.promise;
    async function observeChanges() {
      const scopeId = randomUUID();
      const readiness = new AbortController();
      using currentLink = createLinkedAbortSignal([signal, readiness.signal]);
      const current = currentLink.signal;
      const timeout = setTimeout(
        () => readiness.abort(new PersonVmError('RUNTIME_NOT_READY')),
        input.launch.auth.timeoutMs,
      ).unref();
      const activity = principals.acquire(
        {
          access: 'page',
          scopeId,
          identity: { ...identity, threadId: null },
        },
        current,
      );
      let observed = false;
      try {
        const scope = await activity.run(current);
        const events = scope.stream(
          { kind: 'events', scopeId, payload: REMOTE_EVENT_STREAM_PAYLOAD },
          current,
        );
        for await (const event of events) {
          current.throwIfAborted();
          const value = event.value;
          if (!value || typeof value !== 'object' || !('type' in value))
            continue;
          if (value.type === 'ready' && !observed) {
            clearTimeout(timeout);
            observed = true;
            initial.resolve(undefined);
            // Close gaps before first admission and after reconnecting.
            notify();
          } else if (
            value.type === 'emit' &&
            'event' in value &&
            value.event === 'schedule/changed'
          ) {
            notify();
          }
        }
      } catch {
        // The next joined attempt resynchronizes the current catalog.
      } finally {
        clearTimeout(timeout);
        // Do not reacquire if this scope's release could not be confirmed.
        await activity.close();
      }
    }
    const work = own(
      Promise.resolve().then(async () => {
        while (!signal.aborted) {
          await observeChanges();
          // The connector is optional for catalog reads. Retry a joined
          // watcher on the running owner, independent of further page reads.
          if (!signal.aborted)
            await delay(1_000, undefined, { signal, ref: false });
        }
      }),
    );
    void work.then(
      () => initial.reject(signal.reason),
      (error: unknown) => initial.reject(error),
    );
    return initial.promise;
  }
  async function readAfterDispatch<T>(
    caller: AbortSignal,
    timeoutMs: number,
    read: (signal: AbortSignal) => Promise<T>,
  ) {
    // Keep the original lifetime for a live request. Only a disconnected
    // caller switches to a bounded wait for independently owned retirement.
    const retirement = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const disconnected = () => {
      if (timer || signal.aborted) return;
      timer = setTimeout(
        () =>
          retirement.abort(
            new DOMException(
              'Native reply retirement timed out',
              'TimeoutError',
            ),
          ),
        timeoutMs,
      );
      timer.unref();
    };
    caller.addEventListener('abort', disconnected, { once: true });
    if (caller.aborted) disconnected();
    try {
      return await withLinkedAbortSignal([signal, retirement.signal], read);
    } finally {
      caller.removeEventListener('abort', disconnected);
      clearTimeout(timer);
    }
  }
  const scheduleSelector = z.object({
    request: z.object({ id: z.string().min(1) }),
  });
  async function readFixedSchedule(id: string, signal: AbortSignal) {
    const method = SCHEDULE_REMOTE.methods['schedule/view'];
    const args = method
      .input({ strict: true })
      .create()
      .parse({ request: { id } });
    const result = await readUnaryReply('schedule/view', args, signal);
    const row = method.result.create().parse(replyValue(result));
    if (row.id === id && !('code' in row) && isFixedSessionSchedule(row))
      return row;
  }
  async function fixedSchedule(
    id: string,
    sessionId: string,
    signal: AbortSignal,
  ) {
    const row = await readFixedSchedule(id, signal);
    if (!row || row.target.sessionId !== sessionId)
      throw new PersonVmError('AUTHORIZATION_DENIED');
    return row;
  }
  async function readScheduleCatalogWire(active: AbortSignal) {
    const method = SCHEDULE_REMOTE.methods['schedule/catalog'];
    const args = method.input({ strict: true }).create().parse({});
    const result = await readUnaryReply('schedule/catalog', args, active);
    const value = replyValue(result);
    const parsed = method.result.create().parse(value);
    // Reject protocol normalization before the observer hashes rows.
    if (!isDeepStrictEqual(value, parsed))
      throw new PersonVmError('PROVIDER_FAILED');
    return parsed;
  }
  async function readScheduleDeliveries(
    sessionId: string,
    messages: readonly Pick<
      NativeScheduledMessage,
      'scheduleIds' | 'messageId'
    >[],
    assertCurrent: (signal: AbortSignal) => Promise<void>,
    caller: AbortSignal,
  ) {
    const method = SCHEDULE_REMOTE.methods['schedule/history'];
    using current = createLinkedAbortSignal([caller], {
      timeoutMs: input.launch.auth.timeoutMs,
    });
    return await readCurrent(current.signal, assertCurrent, async (active) => {
      const wanted = new Map<string, Set<string>>();
      for (const { scheduleIds, messageId } of messages)
        for (const id of scheduleIds) {
          const existing = wanted.get(id);
          if (existing) existing.add(messageId);
          else wanted.set(id, new Set([messageId]));
        }
      const catalog = await readScheduleCatalogWire(active);
      const tasks = new Map(catalog.map((row) => [String(row.id), row]));
      if (tasks.size !== catalog.length)
        throw new PersonVmError('PROVIDER_FAILED');
      const receipts = new Map<string, ScheduleDeliveryRecord>();
      // One owner check before and after this whole scoped native read.
      for (const [id, missing] of wanted) {
        const row = tasks.get(id);
        if (
          !row ||
          !isFixedSessionSchedule(row) ||
          row.target.sessionId !== sessionId
        )
          throw new PersonVmError('AUTHORIZATION_DENIED');
        const seen = new Set<string>();
        let before: string | undefined;
        do {
          active.throwIfAborted();
          const args = method
            .input({ strict: true })
            .create()
            .parse({ request: { id, limit: 16, ...(before && { before }) } });
          const result = await readUnaryReply('schedule/history', args, active);
          const value = replyValue(result);
          const page = method.result.create().parse(value);
          if (page.id !== id || !isDeepStrictEqual(value, page))
            throw new PersonVmError('PROVIDER_FAILED');
          if (!('records' in page)) break;
          for (const receipt of page.records) {
            if (receipt.targetSessionId !== sessionId)
              throw new PersonVmError('AUTHORIZATION_DENIED');
            if (missing.delete(receipt.messageId))
              receipts.set(JSON.stringify([id, receipt.messageId]), receipt);
          }
          before = page.nextBefore;
          if (before && seen.has(before))
            throw new PersonVmError('PROVIDER_FAILED');
          if (before) seen.add(before);
        } while (before && missing.size);
      }
      return receipts;
    });
  }
  type ScheduleWriteAdmission = (
    signal: AbortSignal,
    offer: () => void,
  ) => Promise<void>;
  async function mutateSchedule<T>(
    { sessionId, id }: { sessionId: string; id: string },
    caller: AbortSignal,
    deadline: AbortSignal,
    current: AbortSignal,
    read: (signal: AbortSignal) => Promise<T>,
    admitWrite?: ScheduleWriteAdmission,
  ) {
    if (admitWrite && !writeCarrierReady)
      throw new PersonVmError('RUNTIME_NOT_READY');
    const key = JSON.stringify([sessionId, id]);
    caller.throwIfAborted();
    const previous = scheduleWrites.get(key);
    if (previous?.pending) throw new PersonVmError('LEASE_CONFLICT');
    if (previous && !admitWrite) previous.current = false;
    const write = { pending: true, current: true, readers: 0 };
    scheduleWrites.set(key, write);
    const mark = (action: string, checking: AbortSignal) =>
      transport.readManagedModelProof(
        JSON.stringify({
          adapterId: installedModelAdapter,
          carrier: writeCarrier,
          sessionId,
          scheduleId: id,
          pin,
          action,
        }),
        checking,
      );
    const pin = randomUUID();
    const uncertain = (error: unknown): never => {
      if (previous) previous.current = false;
      fenceUnconfirmedAccountWrite(error);
      throw new DEntryScheduleJoinUnknown(error);
    };
    const settle = async () => {
      if (!writeCarrierReady) return;
      const joined = await withLinkedAbortSignal(
        [carrier.signal],
        (current) => mark('finish-schedule-write', current),
        { timeoutMs: 2_500 },
      );
      if (joined !== 'true') throw new PersonVmError('RUNTIME_NOT_READY');
    };
    let offered: Promise<T> | undefined;
    const offer = () => {
      current.throwIfAborted();
      if (offered) throw new PersonVmError('LEASE_CONFLICT');
      if (previous) previous.current = false;
      offered = readAfterDispatch(caller, input.cleanupTimeoutMs, (active) =>
        withLinkedAbortSignal([active, deadline], read),
      );
      // Admission may still be committing while the exact reply arrives.
      void offered.catch(() => {});
    };
    const finish = async (reply: Promise<T>) => {
      try {
        const result = await reply;
        await settle();
        return result;
      } catch (error) {
        return uncertain(error);
      }
    };
    try {
      if (writeCarrierReady) {
        const entered = await withLinkedAbortSignal(
          [carrier.signal, deadline],
          (current) => mark('begin-schedule-write', current),
          { timeoutMs: 2_500 },
        ).catch(uncertain);
        if (entered !== 'true') {
          if (previous) previous.current = false;
          throw new PersonVmError('LEASE_LOST');
        }
      }
      try {
        current.throwIfAborted();
        // The admission owns the synchronous offer. Join the exact reply
        // after admission ends and keep the marker through that join.
        if (admitWrite) await admitWrite(current, offer);
        else offer();
        if (!offered) throw new PersonVmError('RUNTIME_NOT_READY');
      } catch (error) {
        if (offered) await finish(offered);
        else await settle().catch(uncertain);
        throw error;
      }
      return await finish(offered);
    } finally {
      write.pending = false;
      if (write.readers === 0) {
        if (previous?.current && previous.readers > 0)
          scheduleWrites.set(key, previous);
        else scheduleWrites.delete(key);
      }
    }
  }
  async function readOwnedSessions(
    caller: AbortSignal,
    readSettled: () => void,
  ) {
    // Only the exact wire reply, including a native fault, proves settlement.
    const method = TYPERT_REMOTE.methods['session/list'];
    const args = method
      .input({ strict: true })
      .create()
      .parse({ _request: {} });
    const result = await readAfterDispatch(
      caller,
      input.launch.auth.timeoutMs,
      (active) =>
        readUnaryReply(
          'session/list',
          args,
          active,
          nativeFullSessionCatalogByteLimit,
        ),
    );
    readSettled();
    if (!result.ok) {
      // Match the native client's reconstruction of a validated JSON fault,
      // including fault codes from a newer Host.
      const { code, message, details } = result.error;
      return {
        ok: false as const,
        error: new RemoteError(
          code as RemoteErrorCode,
          message,
          details as RemoteErrorDetailsMap[RemoteErrorCode],
        ) as RemoteFailure,
      };
    }
    return {
      ok: true as const,
      value: method.result.create().parse(result.value),
    };
  }
  // The same exported object is used by startup proof and admitted page reads.
  // It is replaced with the actual native owner at every new VM epoch.
  const profileVerificationOwner = {};
  async function verifyEditor<T>(
    caller: AbortSignal,
    guard: (signal: AbortSignal) => Promise<void>,
    verify: EditorEvidence<T>,
    duringStartup = false,
  ) {
    function editorRead<R>(name: string, read: () => Promise<R>) {
      if (!duringStartup) return read();
      stage(name);
      return read().then(
        (value) => {
          stage('editor-proof');
          return value;
        },
        (error: unknown) => {
          recordFailure(error, name);
          throw error;
        },
      );
    }
    using currentLink = createLinkedAbortSignal([caller], {
      timeoutMs: input.launch.auth.timeoutMs,
    });
    const current = currentLink.signal;
    return await readCurrent(current, guard, (active) =>
      verify(
        {
          revoked: active,
          verificationOwner: profileVerificationOwner,
          readImmutableGraph: (signal) =>
            editorRead('editor-index', () =>
              readCurrent(signal, guard, readGraph),
            ),
          readImmutableBundle: (reference, bytes, signal) =>
            editorRead('editor-bundle', () =>
              readCurrent(signal, guard, (reading) =>
                readBundle(reference, bytes, reading),
              ),
            ),
        },
        () =>
          editorRead('editor-model-catalog', () =>
            readCurrent(active, guard, async (signal) => {
              const method = ModelsRemote.methods['models/catalog'];
              const args = method.input({ strict: true }).create().parse({});
              const result = await readUnaryReply(
                'models/catalog',
                args,
                signal,
              );
              return {
                ok: true as const,
                value: method.result.create().parse(replyValue(result)),
              };
            }),
          ),
        active,
        installedModelAdapter,
      ),
    );
  }
  try {
    signal.throwIfAborted();
    await setup(() => input.scope.assertCurrent());
    stage('launch');
    starting = setup(async () => {
      try {
        const dispatch = input.dispatchLaunch;
        job = await input.scope.launch(
          input.launch.command,
          dispatch
            ? (active, issue) =>
                withLinkedAbortSignal([active, signal], (current) =>
                  dispatch(current, issue),
                )
            : undefined,
          (launched) => {
            if (!sameVmBinding(launched.binding, binding))
              throw new PersonVmError('LEASE_LOST');
            job = launched;
          },
        );
        return job;
      } catch (error) {
        if (
          error instanceof PersonVmError &&
          error.code === 'CLEANUP_INCOMPLETE'
        )
          unacknowledgedLaunch = error;
        throw error;
      }
    });
    const started = await starting;
    if (!sameVmBinding(started.binding, binding))
      throw new PersonVmError('LEASE_LOST');
    signal.throwIfAborted();
    const observeExit = started.observeExit?.bind(started);
    const startingWait = observeExit
      ? AbortSignal.any([waitAbort.signal, serviceReady.signal])
      : waitAbort.signal;
    nativeWait = Promise.resolve()
      .then(() => started.wait(startingWait))
      .catch(async (error: unknown) => {
        if (
          !observeExit ||
          !serviceReady.signal.aborted ||
          waitAbort.signal.aborted
        )
          throw error;
        // The CLI runner has joined the cancelled startup waiter. The ready
        // service now needs only sparse checks and a check on carrier loss.
        try {
          return await observeExit(waitAbort.signal, carrier.signal);
        } catch (observationError) {
          if (waitAbort.signal.aborted) throw observationError;
          // An invalid observation revokes access, but the exact original job
          // can still exit later and release the employee slot.
          lost('native-observation', observationError);
          // A short-lived provider failure must not give up ownership of the
          // exit proof. Keep retrying only this job until Host cleanup joins.
          for (let backoff = 1_000; ; backoff = Math.min(backoff * 2, 60_000)) {
            waitAbort.signal.throwIfAborted();
            try {
              return await started.wait(waitAbort.signal);
            } catch {
              await delay(backoff, undefined, {
                signal: waitAbort.signal,
                ref: false,
              });
            }
          }
        }
      });
    void nativeWait.then(
      ({ exitCode, timedOut }) => {
        if (waitAbort.signal.aborted) return;
        nativeJobExited = true;
        lost('native-exit', 'NATIVE_JOB_EXITED', { exitCode, timedOut });
        jobExited.abort();
      },
      (error: unknown) => {
        if (!waitAbort.signal.aborted) lost('native-observation', error);
      },
    );
    stage('auth-artifact');
    // Loss of this exact CLI job aborts the attached artifact read. Keep it
    // tracked in setup so close still waits for the native reader to join.
    const auth = await setup(() =>
      input.scope.readNativeWebAuth!(input.launch.auth, signal),
    );
    stage('auth-authority');
    signal.throwIfAborted();
    await setup(() => input.scope.assertCurrent());
    stage('auth-adapter-proof');
    if (auth.modelAdapterId !== input.launch.auth.modelAdapterId)
      throw new PersonVmError('RUNTIME_NOT_READY');
    installedModelAdapter = auth.modelAdapterId;
    stage('authenticate');
    await setup(() => transport.authenticate(auth.authenticatedUrl));
    stage('authenticate-index');
    await setup(() => transport.authenticateIndex(auth.authenticatedUrl));
    stage('install-registry');
    await setup(() => root.plugin(TypertRegistry));
    stage('install-connection');
    signal.throwIfAborted();
    installConnection(root, {
      interactions: 'none',
      transport: {
        fetch: transport.fetch,
        createWebSocket: transport.createWebSocket,
        streamBaseUrl: input.launch.auth.origin,
      },
    });
    stage('install-gateway');
    await setup(() => root.plugin(GatewayClient));
    stage('mount-session');
    await setup(() => root.remote.$mount(TYPERT_REMOTE));
    stage('mount-models');
    await setup(() => root.remote.$mount(ModelsRemote));
    stage('mount-job');
    await setup(() => root.remote.$mount(JOB_REMOTE));
    stage('mount-principal');
    await setup(() => root.remote.$mount(PRINCIPAL_REMOTE));
    stage('session-list');
    const list = await own(root.remote.session.list({}, signal));
    if (!list.ok) throw new PersonVmError('PROVIDER_FAILED');
    stage('control-first-frame');
    const stream = root.remote.session.control(signal);
    const iterator = stream[Symbol.asyncIterator]();
    const first = await own(iterator.next());
    if (first.done || first.value.type !== 'baseline')
      throw new PersonVmError('PROVIDER_FAILED');
    if (input.account && installedModelAdapter) {
      const offered = input.openManagedCarrier?.(
        installedModelAdapter,
        writeCarrier,
        AbortSignal.any([signal, carrier.signal, jobExited.signal]),
      );
      try {
        const joined = await setup(() =>
          transport.readManagedModelProof(
            JSON.stringify({
              adapterId: installedModelAdapter,
              action: 'open-write-carrier',
              carrier: writeCarrier,
              ...(offered && { managed: offered.proof }),
            }),
            signal,
          ),
        );
        if (offered) {
          const ack: unknown = joined === null ? null : JSON.parse(joined);
          if (!offered.confirm(ack))
            throw new NativeAccountWriteCarrierRetired();
          if (ack !== true) managedStreamCarrier = offered.proof;
          writeCarrierReady = true;
        } else {
          if (
            joined === 'false' ||
            (joined === null && input.retainedAccountJob)
          )
            throw new NativeAccountWriteCarrierRetired();
          if (joined !== null && joined !== 'true')
            throw new PersonVmError('PROVIDER_FAILED');
          writeCarrierReady = joined === 'true';
        }
      } catch (error) {
        offered?.close();
        if (offered || error instanceof NativeAccountWriteCarrierRetired) {
          fenceUnconfirmedAccountWrite(error);
          await joinUnconfirmedAccountWrite();
        }
        throw error;
      }
    }
    stage('final-authority');
    await setup(() => input.scope.assertCurrent());
    signal.throwIfAborted();
    stage('awaiting-group-ready');
    startupComplete = true;
    ready = true;
    serviceReady.abort();
    own(
      (async () => {
        try {
          for (
            let next = await iterator.next();
            !next.done;
            next = await iterator.next()
          ) {
            signal.throwIfAborted();
            const frame = next.value;
            if (
              frame.type === 'projection' &&
              frame.changes.some(({ key, val }) =>
                isNativeActivityProjection(key, val),
              )
            )
              activityRevision++;
          }
        } catch (error) {
          if (!closing)
            lost('control-stream', undefined, { diagnosticError: error });
          throw error;
        } finally {
          // Expected business cancellation must leave cleanup carrier alive.
          if (!closing) lost('control-stream');
          await iterator.return?.();
        }
      })(),
    ).catch(() => {});
    // The bootstrap capability expires normally after the enclosing start
    // callback. The adopted native job belongs to the Host lifetime from here.
    input.scope.signal.removeEventListener('abort', aborted);
    return Object.freeze({
      binding,
      revoked: signal,
      /** Positive exact managed wait. Transport loss cannot signal job exit. */
      jobExited: jobExited.signal,
      modelAdapterId: installedModelAdapter,
      ...(auth.rootModelRouting && {
        rootModelRouting: auth.rootModelRouting,
      }),
      ...(managedStreamCarrier && { managedStreamCarrier }),
      ...(writeCarrierReady &&
        !managedStreamCarrier && { legacyModelCarrier: true as const }),
      profileVerificationOwner,
      nativeInstanceId: job!.jobId,
      /** Connectivity only; never conveys current execution authorization. */
      controlReady: () => ready && !signal.aborted,
      /** The Worker first proves a newer revision under current authority.
       * Join old scoped invocations before sampling work for replacement. */
      uploadAccountAttachment(
        secret: string,
        request: Parameters<typeof transport.uploadAccountAttachment>[1],
        bytes: Parameters<typeof transport.uploadAccountAttachment>[2],
        assertCurrent: (signal: AbortSignal) => Promise<void>,
        caller: AbortSignal,
      ) {
        if (!input.account) throw new PersonVmError('AUTHORIZATION_DENIED');
        return readCurrent(caller, assertCurrent, (current) =>
          transport.uploadAccountAttachment(secret, request, bytes, current),
        );
      },
      readAccountPreview(
        secret: string,
        body: string,
        assertCurrent: (signal: AbortSignal) => Promise<void>,
        caller: AbortSignal,
      ) {
        if (!input.account) throw new PersonVmError('AUTHORIZATION_DENIED');
        return withLinkedAbortSignal(
          [caller],
          (active) =>
            readCurrent(active, assertCurrent, (current) =>
              transport.readAccountPreview(secret, body, current),
            ),
          { timeoutMs: input.launch.auth.timeoutMs },
        );
      },
      async readAccountControl(
        secret: string,
        body: string,
        assertCurrent: (signal: AbortSignal) => Promise<void>,
        caller: AbortSignal,
        beforeSend?: () => void,
        authorizeSend?: Parameters<typeof transport.readAccountControl>[4],
      ) {
        if (!input.account) throw new PersonVmError('AUTHORIZATION_DENIED');
        using activeLink = createLinkedAbortSignal([caller], {
          timeoutMs: input.launch.auth.timeoutMs,
        });
        const active = activeLink.signal;
        return await readCurrent(active, assertCurrent, (current) => {
          current.throwIfAborted();
          return transport.readAccountControl(
            secret,
            body,
            current,
            beforeSend,
            authorizeSend,
          );
        });
      },
      observeAccountPrompt(
        requested: Parameters<typeof observeNativePrompt>[1] & {
          prepareTurn?: boolean;
        },
        caller: AbortSignal,
        memory = false,
        vocational = false,
      ) {
        const { prepareTurn, ...wanted } = requested;
        const key = accountPromptKey(wanted);
        if (
          !input.account ||
          installedModelAdapter !== wanted.adapterId ||
          accountPrompts.has(key)
        )
          throw new PersonVmError('AUTHORIZATION_DENIED');
        const stop = new AbortController();
        const calls = new Map<
          string,
          PublishNativeMemoryCall<NativeManagedToolObservation>
        >();
        const revoked = createLinkedAbortSignal([signal, stop.signal]).signal;
        const observation = observeNativePrompt(
          transport,
          wanted,
          caller,
          input.launch.auth.timeoutMs,
          undefined,
          memory || vocational
            ? async (fact, active, args) =>
                (await calls.get(fact.attemptId)?.(fact, active, args)) ?? null
            : undefined,
          vocational,
          revoked,
        );
        if (memory || vocational)
          accountPrompts.set(key, { observer: observation, calls, revoked });
        own(
          observation.settled.finally(() => {
            accountPrompts.delete(key);
            stop.abort();
          }),
        );
        const preparing =
          wanted.parentSessionId === undefined &&
          wanted.allowPreStepCompaction &&
          prepareTurn !== false
            ? input.prepareAccountTurn?.(
                {
                  sessionId: wanted.sessionId,
                  scopeId: wanted.scopeId,
                  requestId: wanted.requestId,
                },
                AbortSignal.any([caller, revoked]),
              )
            : undefined;
        if (!preparing) return observation;
        return {
          ...observation,
          preparation: preparing,
          // A4 awaits readiness before it can mark or send the inbox offer.
          ready: own(
            Promise.all([observation.ready, preparing]).then(() => {}),
          ),
          async close() {
            stop.abort();
            await Promise.all([observation.close(), preparing.catch(() => {})]);
          },
        };
      },
      async accountMemoryPrompt(
        expected: NativePromptOccurrence,
        caller: AbortSignal,
        root = expected,
      ) {
        if (
          !input.account ||
          expected.parentSessionId !== undefined ||
          root.parentSessionId !== undefined ||
          root.sessionId !== expected.sessionId ||
          root.turn !== expected.turn
        )
          throw new PersonVmError('AUTHORIZATION_DENIED');
        const entry = accountPrompts.get(accountPromptKey(expected));
        const rootEntry = accountPrompts.get(accountPromptKey(root));
        if (!entry || !rootEntry) return null;
        const revoked =
          entry === rootEntry
            ? entry.revoked
            : AbortSignal.any([entry.revoked, rootEntry.revoked]);
        using claim = createLinkedAbortSignal([caller, revoked]);
        await entry.observer.assertClaimed(claim.signal, expected);
        if (!isDeepStrictEqual(root, expected))
          await rootEntry.observer.assertClaimed(claim.signal, root);
        revoked.throwIfAborted();
        return {
          revoked,
          register(
            attemptId: string,
            publish: PublishNativeMemoryCall<NativeManagedToolObservation>,
          ) {
            revoked.throwIfAborted();
            if (entry.calls.has(attemptId))
              throw new PersonVmError('AUTHORIZATION_DENIED');
            entry.calls.set(attemptId, publish);
          },
        };
      },
      joinStaleProfilePrincipals() {
        return principals.close();
      },
      async verifyStartingEditor<T>(
        startingScope: PersonVmBootstrapScope,
        caller: AbortSignal,
        verify: EditorEvidence<T>,
      ) {
        if (startingScope !== input.scope)
          throw new PersonVmError('LEASE_LOST');
        startupComplete = false;
        stage('editor-proof');
        try {
          using opening = createLinkedAbortSignal([
            caller,
            startingScope.signal,
          ]);
          return await verifyEditor(
            opening.signal,
            () => startingScope.assertCurrent(),
            verify,
            true,
          );
        } catch (error) {
          recordFailure(error);
          await startupFailureAudit;
          throw error;
        } finally {
          stage('awaiting-group-ready');
          startupComplete = true;
        }
      },
      verifyRunningEditor<T>(
        context: RequestContext,
        caller: AbortSignal,
        verify: EditorEvidence<T>,
      ) {
        return verifyEditor(
          caller,
          (active) => input.vm.assertCurrentBinding(context, binding, active),
          verify,
        );
      },
      createRootFor(
        context: RequestContext,
        request: SessionCreateRequest,
        caller: AbortSignal,
      ) {
        return readCurrent(
          caller,
          (active) => input.vm.assertCurrentBinding(context, binding, active),
          async (active) => {
            const path = input.launch.command.workdir;
            if (!path) throw new PersonVmError('PROVIDER_FAILED');
            // Native create is idempotent for the current real directory.
            // Resolve it from this authenticated Host rather than retaining a
            // workspace ID that may have been removed by the native UI.
            const registration = await withLinkedAbortSignal(
              [active],
              (current) =>
                readUnaryReply(
                  'workspace/create',
                  { request: { path } },
                  current,
                ),
              { timeoutMs: input.cleanupTimeoutMs },
            );
            const { workspace } = z
              .object({
                workspace: z.object({ workspaceId: UuidSchema }),
              })
              .parse(replyValue(registration));
            await input.vm.assertCurrentBinding(context, binding, active);
            active.throwIfAborted();
            const method = TYPERT_REMOTE.methods['session/create'];
            const args = method
              .input({ strict: true })
              .create()
              .parse({
                request: {
                  ...request,
                  workspaceId: WorkspaceId(workspace.workspaceId),
                  agentPreset: 'standard',
                },
              });
            // rc.2 create has no native cancellation slot. Let a dispatched
            // create settle independently of page cancellation. The scoped
            // transport confirms the matching reply AND physical HTTP close.
            const result = await readUnaryReply(
              'session/create',
              args,
              AbortSignal.timeout(input.cleanupTimeoutMs),
            ).catch((error: unknown) => {
              throw new NativeRootJoinUnknown(error);
            });
            if (!result.ok) throw new DEntryNativeRootRejected();
            try {
              return {
                ok: true as const,
                value: method.result.create().parse(result.value),
              };
            } catch (error) {
              throw new NativeRootJoinUnknown(error);
            }
          },
        );
      },
      acquirePrincipal(
        issue: DEntryScopeIssue,
        requestSignal: AbortSignal,
        context?: RequestContext,
      ) {
        if (!ready || closing || signal.aborted)
          throw new PersonVmError('RUNTIME_NOT_READY');
        let childCatalogFailure: { error: unknown } | undefined;
        async function childTarget(
          current: RequestContext,
          sessionId: string,
          active: AbortSignal,
          parent?: string,
        ) {
          let joined = false;
          try {
            return await readChildPromptTarget(
              current,
              sessionId,
              active,
              parent,
              () => {
                joined = true;
              },
            );
          } catch (error) {
            if (!joined) childCatalogFailure = { error };
            throw error;
          }
        }
        const principalLifetime = createLinkedAbortSignal([
          requestSignal,
          signal,
        ]);
        const activity = (() => {
          try {
            return principals.acquire(
              issue,
              principalLifetime.signal,
              async (call, active) => {
                if (
                  call.endpoint !== 'session/prompt' &&
                  call.endpoint !== 'subagents/prompt' &&
                  call.endpoint !== 'session/updateQueue'
                )
                  return;
                if (!input.beforePrompt) {
                  if (issue.access === 'page')
                    throw new PersonVmError('RUNTIME_NOT_READY');
                  return;
                }
                if (!context || !installedModelAdapter)
                  throw new PersonVmError('AUTHORIZATION_DENIED');
                const readPagePin = (sessionId: string) =>
                  getDEntryPageNativeRoot(
                    context,
                    issue.identity,
                    binding.vmId,
                    sessionId,
                  );
                let authorized: DEntryPrincipalIssue;
                let child:
                  { sessionId: string; parentSessionId: string } | undefined;
                let pin: Awaited<ReturnType<typeof readPagePin>>;
                let rootSessionId: string;
                if (call.endpoint === 'subagents/prompt') {
                  if (issue.access !== 'page')
                    throw new PersonVmError('AUTHORIZATION_DENIED');
                  const { childSessionId } = call.args.request;
                  ({ rootSessionId, child } = await childTarget(
                    context,
                    childSessionId,
                    active,
                  ));
                } else {
                  rootSessionId = call.args.request.sessionId;
                  if (
                    issue.access === 'page' &&
                    call.endpoint === 'session/updateQueue'
                  ) {
                    pin = await readPagePin(rootSessionId);
                    if (!pin)
                      ({ rootSessionId, child } = await childTarget(
                        context,
                        rootSessionId,
                        active,
                      ));
                  }
                }
                if (issue.access === 'page') {
                  pin ??= await readPagePin(rootSessionId);
                  if (
                    !pin ||
                    pin.vmId !== binding.vmId ||
                    pin.rootNativeSessionId !== rootSessionId
                  )
                    throw new PersonVmError('AUTHORIZATION_DENIED');
                  authorized = {
                    scopeId: issue.scopeId,
                    identity: pin.identity,
                    access: 'execute',
                    root: {
                      nativeSessionId: pin.rootNativeSessionId,
                      rootBindingRef: pin.rootBindingRef,
                      rootOriginDigest: pin.rootOriginDigest,
                      ...(pin.forkedFromNativeSessionId && {
                        forkedFromNativeSessionId:
                          pin.forkedFromNativeSessionId,
                      }),
                    },
                  };
                } else {
                  if (rootSessionId !== issue.root.nativeSessionId)
                    throw new PersonVmError('AUTHORIZATION_DENIED');
                  authorized = issue;
                }
                await input.vm.assertCurrentBinding(context, binding, active);
                active.throwIfAborted();
                const adapterId = installedModelAdapter;
                const write = {
                  binding,
                  adapterId,
                  context,
                  issue: authorized,
                };
                if (call.endpoint === 'session/updateQueue')
                  return input.beforePrompt(
                    {
                      ...write,
                      endpoint: call.endpoint,
                      child,
                      itemId: call.args.request.itemId,
                      action: call.args.request.action.kind,
                    },
                    active,
                  );
                const wireRequestId = call.args.request.requestId;
                const requeued =
                  issue.access === 'execute' ? issue.requeuedPrompt : undefined;
                if (
                  requeued &&
                  (call.endpoint !== 'session/prompt' ||
                    call.args.request.mode !== 'queue' ||
                    requeued.nativeRequestId !== wireRequestId)
                )
                  throw new PersonVmError('AUTHORIZATION_DENIED');
                const requestId = requeued?.requestId ?? wireRequestId;
                let observed: NativePromptObservation | undefined;
                const admission = await input.beforePrompt(
                  {
                    ...write,
                    endpoint: call.endpoint,
                    requestId,
                    mode:
                      call.endpoint === 'subagents/prompt'
                        ? call.args.request.delivery
                        : call.args.request.mode,
                    child,
                    observe(current, onTool, onMemoryCall) {
                      observed = observeNativePrompt(
                        transport,
                        {
                          adapterId,
                          sessionId: child?.sessionId ?? rootSessionId,
                          ...(child && {
                            parentSessionId: child.parentSessionId,
                          }),
                          scopeId: issue.scopeId,
                          requestId,
                        },
                        current,
                        input.launch.auth.timeoutMs,
                        onTool,
                        onMemoryCall &&
                          ((fact, active, args) =>
                            'teamReturn' in fact
                              ? Promise.resolve(null)
                              : onMemoryCall(fact, active, args)),
                        false,
                        signal,
                      );
                      own(observed.settled);
                      return observed;
                    },
                  },
                  active,
                );
                if (!child || !admission) return admission;
                return {
                  ...admission,
                  assertInserted(messageId, signal) {
                    if (!observed) throw new PersonVmError('PROVIDER_FAILED');
                    return observed.assertInserted(messageId, signal);
                  },
                };
              },
              context &&
                nativeWebSkillSource(
                  context,
                  issue,
                  binding,
                  input.vm,
                  input.account,
                ),
            );
          } catch (error) {
            principalLifetime.dispose();
            throw error;
          }
        })();
        return {
          run: activity.run,
          async close() {
            try {
              await activity.close();
            } finally {
              principalLifetime.dispose();
            }
            if (childCatalogFailure)
              throw new PersonVmError('CLEANUP_INCOMPLETE', {
                cause: childCatalogFailure.error,
              });
          },
        };
      },
      readSessions(requestSignal: AbortSignal) {
        const context = input.context;
        if (!context)
          return Promise.reject(new PersonVmError('AUTHORIZATION_DENIED'));
        const assertCurrent = async (current: AbortSignal) => {
          try {
            await input.vm.assertCurrentBinding(context, binding, current);
          } catch (error) {
            // Normal closing/retirement owns this business abort; keep ACK carrier.
            if (!closing && !requestSignal.aborted)
              lost('binding-check', undefined, { diagnosticError: error });
            throw error;
          }
        };
        return readCurrentSessions(requestSignal, assertCurrent);
      },
      /** Request denial does not certify loss of this shared native owner. */
      readSessionsFor(
        context: RequestContext,
        requestSignal: AbortSignal,
        readSettled?: () => void,
      ) {
        return readCurrentSessions(
          requestSignal,
          (current) => input.vm.assertCurrentBinding(context, binding, current),
          readSettled,
        );
      },
      nativeActivityRevision: () => activityRevision,
      watchScheduleChanges,
      /** Activity samples from this authenticated, exact Host. None of
       * these public queries activates or waits for a Session's runtime. */
      async readNativeActivity(
        assertCurrent: (signal: AbortSignal) => Promise<void>,
        caller: AbortSignal,
        taskRoot?: string,
        purpose?: 'task-settlement',
      ) {
        using currentLink = createLinkedAbortSignal([caller], {
          timeoutMs: input.launch.auth.timeoutMs,
        });
        const current = currentLink.signal;
        return await readCurrent(current, assertCurrent, (active) =>
          readNativeProfileActivity(
            {
              holdsTerminal: principals.holdsTerminal,
              reconcileTerminals: (signal, sessions) =>
                principals.reconcileTerminals(
                  readNativeTerminalIds,
                  signal,
                  sessions,
                ),
              sessions: async (signal) => {
                const method = TYPERT_REMOTE.methods['session/list'];
                const args = method
                  .input({ strict: true })
                  .create()
                  .parse({ _request: {} });
                const result = await readUnaryReply(
                  'session/list',
                  args,
                  signal,
                );
                return method.result.create().parse(replyValue(result)).items;
              },
              jobs: async (sessionId, signal) => {
                const stream = root.remote.job.list(
                  { sessionId: sessionId ?? unownedJobSelector },
                  signal,
                );
                const rows = stream[Symbol.asyncIterator]();
                try {
                  const first = await rows.next();
                  if (first.done) throw new PersonVmError('RUNTIME_NOT_READY');
                  return JOB_REMOTE.methods['job/list'].result
                    .create()
                    .parse(first.value);
                } finally {
                  stream.dispose();
                  await rows.return?.();
                }
              },
              projections: async (sessionId, signal) => {
                const method = TYPERT_REMOTE.methods['session/projections'];
                const args = method
                  .input({ strict: true })
                  .create()
                  .parse({ request: { sessionId } });
                const result = await readUnaryReply(
                  'session/projections',
                  args,
                  signal,
                );
                return method.result.create().parse(replyValue(result));
              },
              goal: async (agentId, signal) => {
                const method = GOAL_REMOTE.methods['goals/get'];
                const args = method
                  .input({ strict: true })
                  .create()
                  .parse({ agentId });
                const result = await readUnaryReply('goals/get', args, signal);
                return method.result.create().parse(replyValue(result));
              },
            },
            active,
            taskRoot === undefined ? undefined : SessionId(taskRoot),
            purpose,
          ),
        );
      },
      /** The host supplies its guard under the current physical lease. */
      async readScheduleCatalog(
        assertCurrent: (signal: AbortSignal) => Promise<void>,
        caller: AbortSignal,
      ) {
        using current = createLinkedAbortSignal([caller], {
          timeoutMs: input.launch.auth.timeoutMs,
        });
        return readCurrent(
          current.signal,
          assertCurrent,
          readScheduleCatalogWire,
        );
      },
      async resolveScheduleTarget(
        id: string,
        assertCurrent: (signal: AbortSignal) => Promise<void>,
        caller: AbortSignal,
      ) {
        using currentLink = createLinkedAbortSignal([caller], {
          timeoutMs: input.launch.auth.timeoutMs,
        });
        return await readCurrent(
          currentLink.signal,
          assertCurrent,
          async (active) =>
            (await readFixedSchedule(id, active))?.target.sessionId,
        );
      },
      async readScheduleTask(
        id: string,
        assertCurrent: (signal: AbortSignal) => Promise<void>,
        caller: AbortSignal,
      ) {
        using current = createLinkedAbortSignal([caller], {
          timeoutMs: input.launch.auth.timeoutMs,
        });
        return await readCurrent(current.signal, assertCurrent, (active) =>
          readFixedSchedule(id, active),
        );
      },
      async readScheduleDelivery(
        sessionId: string,
        id: string,
        messageId: string,
        assertCurrent: (signal: AbortSignal) => Promise<void>,
        caller: AbortSignal,
      ) {
        const receipts = await readScheduleDeliveries(
          sessionId,
          [{ scheduleIds: [id], messageId }],
          assertCurrent,
          caller,
        );
        return receipts.get(JSON.stringify([id, messageId]));
      },
      readScheduleDeliveries,
      async readScheduleSnapshot(
        employeeId: string,
        assertCurrent: (signal: AbortSignal) => Promise<void>,
        caller: AbortSignal,
      ) {
        using currentLink = createLinkedAbortSignal([caller], {
          timeoutMs: input.launch.auth.timeoutMs,
        });
        const current = currentLink.signal;
        return await readCurrent(current, assertCurrent, async (active) => {
          if (!installedModelAdapter)
            throw new PersonVmError('RUNTIME_NOT_READY');
          const wire = await transport.readManagedModelProof(
            JSON.stringify({
              action: 'schedule-snapshot',
              adapterId: installedModelAdapter,
              employeeId,
            }),
            active,
            false,
            undefined,
            32 * 1024 * 1024 + 256,
          );
          if (!wire) throw new PersonVmError('RUNTIME_NOT_READY');
          try {
            const response = z
              .discriminatedUnion('kind', [
                z.strictObject({
                  kind: z.literal('snapshot'),
                  document: z.json(),
                }),
                z.strictObject({ kind: z.literal('oversized') }),
              ])
              .parse(JSON.parse(wire));
            if (response.kind === 'oversized')
              throw new DEntryScheduleSnapshotTooLarge();
            return projectNativeScheduleSnapshot(response.document);
          } catch (cause) {
            if (cause instanceof DEntryScheduleSnapshotTooLarge) throw cause;
            throw new PersonVmError('PROVIDER_FAILED', { cause });
          }
        });
      },
      async runSchedule(
        endpoint: NativeScheduleAction,
        args: Record<string, unknown>,
        assertCurrent: (signal: AbortSignal) => Promise<void>,
        caller: AbortSignal,
        admitWrite?: ScheduleWriteAdmission,
      ) {
        const { boundSessionId, ...nativeArgs } = args;
        const method = SCHEDULE_REMOTE.methods[endpoint];
        const parsed = method
          .input({ strict: true })
          .create()
          .parse(nativeArgs);
        const selector =
          endpoint === 'schedule/catalog'
            ? undefined
            : {
                ...scheduleSelector.parse(parsed).request,
                sessionId: z.string().min(1).parse(boundSessionId),
              };
        const write = endpoint === 'schedule/edit';
        using deadlineLink = createLinkedAbortSignal([], {
          timeoutMs: input.launch.auth.timeoutMs,
        });
        const deadline = deadlineLink.signal;
        using currentLink = createLinkedAbortSignal([caller, deadline]);
        const current = currentLink.signal;
        return await readCurrent(current, assertCurrent, async (active) => {
          const snapshot =
            selector &&
            (await fixedSchedule(selector.id, selector.sessionId, active));
          const wire =
            write && snapshot
              ? (() => {
                  const { request } = SCHEDULE_REMOTE.methods['schedule/edit']
                    .input({ strict: true })
                    .create()
                    .parse(nativeArgs);
                  if (
                    request.action === 'update' &&
                    request.patch.target !== undefined
                  )
                    throw new PersonVmError('AUTHORIZATION_DENIED');
                  return {
                    request: {
                      ...request,
                      expectedUpdatedAt:
                        request.expectedUpdatedAt === undefined
                          ? (snapshot.updatedAt ?? null)
                          : request.expectedUpdatedAt,
                    },
                  };
                })()
              : parsed;
          const read = async (signal: AbortSignal) => {
            const reply = await readUnaryReply(
              endpoint,
              wire,
              signal,
              nativePageRpcByteLimit,
            );
            if (!reply.ok) return reply;
            const value = method.result.create().parse(reply.value);
            if (selector) {
              if ('id' in value && value.id !== selector.id)
                throw new PersonVmError('PROVIDER_FAILED');
              if (
                'records' in value &&
                value.records.some(
                  (record) => record.targetSessionId !== selector.sessionId,
                )
              )
                throw new PersonVmError('AUTHORIZATION_DENIED');
              if (
                'target' in value &&
                (!isFixedSessionSchedule(value) ||
                  value.target.sessionId !== selector.sessionId)
              )
                throw new PersonVmError('AUTHORIZATION_DENIED');
            }
            return { ok: true as const, value };
          };
          return write
            ? mutateSchedule(
                selector!,
                caller,
                deadline,
                active,
                read,
                admitWrite,
              )
            : read(active);
        });
      },
      scheduleWriteGuard(
        sessionId: string,
        ids: Iterable<string>,
        lifetime = signal,
      ) {
        const keys = [...new Set(ids)].map((id) =>
          JSON.stringify([sessionId, id]),
        );
        if (
          lifetime.aborted ||
          keys.some((key) => scheduleWrites.get(key)?.pending)
        )
          return () => false;
        const snapshot = keys.map((key) => {
          const write = scheduleWrites.get(key) ?? {
            pending: false,
            current: true,
            readers: 0,
          };
          write.readers++;
          scheduleWrites.set(key, write);
          return { key, write };
        });
        lifetime.addEventListener(
          'abort',
          () => {
            for (const { key, write } of snapshot) {
              write.readers--;
              if (
                write.readers === 0 &&
                !write.pending &&
                scheduleWrites.get(key) === write
              )
                scheduleWrites.delete(key);
            }
          },
          { once: true },
        );
        return () =>
          !lifetime.aborted && snapshot.every(({ write }) => write.current);
      },
      /** The existing native index supplies the running Host's own graph.
       * The release publisher independently verifies its complete code graph and
       * new document bytes. The native index is never forwarded or executed. */
      readImmutableGraphFor(
        context: RequestContext,
        requestSignal: AbortSignal,
      ) {
        return readCurrent(
          requestSignal,
          (current) => assertVmForRead(context, current),
          readGraph,
        );
      },
      /** Exact rc.2 static plugin combo roots. This never forwards a guest
       * URL, filesystem path, normal API request or browser authority. */
      readImmutableBundleFor(
        context: RequestContext,
        reference: string,
        expectedBytes: number,
        requestSignal: AbortSignal,
      ) {
        return readCurrent(
          requestSignal,
          (current) => assertVmForRead(context, current),
          (current) => readBundle(reference, expectedBytes, current),
        );
      },
      async readNativeRootWakeFor(
        context: RequestContext,
        sessionId: string,
        caller: AbortSignal,
      ) {
        using currentLink = createLinkedAbortSignal([caller], {
          timeoutMs: input.launch.auth.timeoutMs,
        });
        const current = currentLink.signal;
        return await readCurrent(
          current,
          (active) => input.vm.assertCurrentBinding(context, binding, active),
          async (active) => {
            if (!installedModelAdapter)
              throw new PersonVmError('RUNTIME_NOT_READY');
            const proof = await transport.readManagedModelProof(
              JSON.stringify({
                action: 'read-root-wake',
                adapterId: installedModelAdapter,
                sessionId,
              }),
              active,
            );
            if (!proof) throw new PersonVmError('PROVIDER_FAILED');
            const wake = nativeRootWake.safeParse(JSON.parse(proof));
            if (!wake.success) throw new PersonVmError('PROVIDER_FAILED');
            if (
              wake.data.kind === 'delegated' &&
              (!wake.data.prompts.length ||
                wake.data.prompts.some(
                  (prompt) =>
                    (prompt.sessionId === sessionId) ===
                    !!prompt.parentSessionId,
                ))
            )
              throw new PersonVmError('PROVIDER_FAILED');
            return wake.data;
          },
        );
      },
      async observeNativeSearchCallFor(
        context: RequestContext,
        wanted: GuestSearchRequest,
        caller: AbortSignal,
      ) {
        const stop = new AbortController();
        const ended = new AbortController();
        const observed = deferredPromptFact<z.infer<typeof searchCallProof>>();
        const failure = () => new PersonVmError('AUTHORIZATION_DENIED');
        let settled: Promise<unknown> | undefined;
        let proofSeen = false;
        let tail = Buffer.alloc(0);
        const observation = createLinkedAbortSignal([
          signal,
          caller,
          stop.signal,
        ]);
        const current = observation.signal;
        using setupLink = createLinkedAbortSignal([current], {
          timeoutMs: input.launch.auth.timeoutMs,
        });
        const setup = setupLink.signal;
        const close = async () => {
          stop.abort();
          await settled?.catch(() => {});
          observation.dispose();
        };
        try {
          const proof = await readCurrent(
            setup,
            (active) => input.vm.assertCurrentBinding(context, binding, active),
            async (active) => {
              if (installedModelAdapter !== wanted.adapterId) throw failure();
              settled = own(
                transport.readManagedModelProof(
                  JSON.stringify({ ...wanted, action: 'observe-search-call' }),
                  current,
                  false,
                  (chunk) => {
                    tail = Buffer.concat([tail, chunk]);
                    for (
                      let split = tail.indexOf(10);
                      split >= 0;
                      split = tail.indexOf(10)
                    ) {
                      const line = tail.subarray(0, split).toString('utf8');
                      tail = tail.subarray(split + 1);
                      if (ended.signal.aborted) throw failure();
                      if (!proofSeen) {
                        const parsed = searchCallProof.parse(JSON.parse(line));
                        if (parsed.sessionId !== wanted.sessionId)
                          throw failure();
                        proofSeen = true;
                        observed.resolve(parsed);
                      } else if (line === 'ended') ended.abort(failure());
                      else throw failure();
                    }
                  },
                ),
              );
              void settled.then(
                () => {
                  ended.abort(failure());
                  observed.reject(failure());
                },
                () => {
                  ended.abort(failure());
                  observed.reject(failure());
                },
              );
              return waitForPromptFact(observed.promise, active);
            },
          );
          ended.signal.throwIfAborted();
          return { proof, signal: ended.signal, close };
        } catch (error) {
          await close();
          throw error;
        }
      },
      async observeNativeScienceProxyCallFor(
        context: RequestContext,
        wanted: {
          readonly adapterId: string;
          readonly sessionId: string;
          readonly ticket: string;
          readonly endpoint: string;
        },
        caller: AbortSignal,
      ) {
        const stop = new AbortController();
        const ended = new AbortController();
        const observed = deferredPromptFact<z.infer<typeof searchCallProof>>();
        const failure = () => new PersonVmError('AUTHORIZATION_DENIED');
        let settled: Promise<unknown> | undefined;
        let proofSeen = false;
        let tail = Buffer.alloc(0);
        const observation = createLinkedAbortSignal([
          signal,
          caller,
          stop.signal,
        ]);
        const current = observation.signal;
        using setupLink = createLinkedAbortSignal([current], {
          timeoutMs: input.launch.auth.timeoutMs,
        });
        const setup = setupLink.signal;
        const close = async () => {
          stop.abort();
          await settled?.catch(() => {});
          observation.dispose();
        };
        try {
          const proof = await readCurrent(
            setup,
            (active) => input.vm.assertCurrentBinding(context, binding, active),
            async (active) => {
              if (installedModelAdapter !== wanted.adapterId) throw failure();
              settled = own(
                transport.readManagedModelProof(
                  JSON.stringify({
                    ...wanted,
                    action: 'observe-science-proxy-call',
                  }),
                  current,
                  false,
                  (chunk) => {
                    tail = Buffer.concat([tail, chunk]);
                    for (
                      let split = tail.indexOf(10);
                      split >= 0;
                      split = tail.indexOf(10)
                    ) {
                      const line = tail.subarray(0, split).toString('utf8');
                      tail = tail.subarray(split + 1);
                      if (ended.signal.aborted) throw failure();
                      if (!proofSeen) {
                        const parsed = searchCallProof.parse(JSON.parse(line));
                        if (parsed.sessionId !== wanted.sessionId)
                          throw failure();
                        proofSeen = true;
                        observed.resolve(parsed);
                      } else if (line === 'ended') ended.abort(failure());
                      else throw failure();
                    }
                  },
                ),
              );
              void settled.then(
                () => {
                  ended.abort(failure());
                  observed.reject(failure());
                },
                () => {
                  ended.abort(failure());
                  observed.reject(failure());
                },
              );
              return waitForPromptFact(observed.promise, active);
            },
          );
          ended.signal.throwIfAborted();
          return { proof, signal: ended.signal, close };
        } catch (error) {
          await close();
          throw error;
        }
      },
      async readNativeAttemptFor(
        context: RequestContext,
        address: SessionAddress,
        caller: AbortSignal,
        kind: NativeModelAttemptKind = 'assistant',
        assertCurrent = (active: AbortSignal) =>
          input.vm.assertCurrentBinding(context, binding, active),
        freshOpening = false,
      ) {
        using currentLink = createLinkedAbortSignal([caller], {
          timeoutMs: input.launch.auth.timeoutMs,
        });
        const current = currentLink.signal;
        const target = { ...address };
        const adapterId = installedModelAdapter;
        const key =
          !freshOpening &&
          adapterId &&
          input.account &&
          kind === 'assistant' &&
          target.kind === 'session'
            ? JSON.stringify([
                adapterId,
                target.sessionId,
                context.requestId,
                context.organizationId,
                context.workspaceId,
                context.actor.type,
                context.actor.id,
              ])
            : undefined;
        const previous =
          key === undefined ? undefined : managedAttempts.get(address);
        let next: ReusableNativeAttempt | undefined;
        let opening:
          | (Omit<ReusableNativeAttempt, 'key'> & { fenced: boolean })
          | undefined;
        return await readCurrent(current, assertCurrent, async (active) => {
          if (adapterId && previous && previous.key === key) {
            const result = await readManagedAttempt(
              adapterId,
              target,
              previous.attempt,
              active,
              previous,
            );
            // Retained Guests without an exact adopted witness still need
            // the live native opening frame. Never reuse the proof body.
            if (result?.adopted) {
              next = previous;
              opening = { ...previous, fenced: result.fenced };
              return result.proof;
            }
          }

          const protocol = TYPERT_REMOTE.methods['session/follow'];
          const { request } = protocol
            .input({ strict: true })
            .create()
            .parse({
              request: {
                address: target,
                maxMessages: 32,
                turnWindow: { minMessages: 1, minTurns: 1 },
                assistantStream: true,
              },
            });
          const follow = root.remote.session.follow(request, active);
          const frames = follow[Symbol.asyncIterator]();
          try {
            const first = await frames.next();
            active.throwIfAborted();
            if (first.done) throw new PersonVmError('RUNTIME_NOT_READY');
            const snapshot = protocol.result.create().parse(first.value);
            if (snapshot.type !== 'snapshot')
              throw new PersonVmError('RUNTIME_NOT_READY');
            const attempt = readNativeModelAttempt(snapshot, kind);
            if (!attempt) return null;
            if (!adapterId)
              return {
                ...attempt,
                recipient: undefined,
                promptIds: [] as string[],
                prompts: [],
                scheduled: undefined,
                sourceTurn: null,
                priorAssistantSequence: undefined,
                rootSessionId: null,
                delegated: false,
                inheritedPromptIndexes: [] as number[],
                observation: null,
              };
            const result = await readManagedAttempt(
              adapterId,
              target,
              attempt,
              active,
            );
            if (result)
              opening = {
                attempt,
                managedId: result.managedId,
                recipient: result.proof.recipient,
                fenced: result.fenced,
              };
            if (key && result?.adopted) {
              next = {
                key,
                attempt,
                managedId: result.managedId,
                recipient: result.proof.recipient,
              };
            }
            return result?.proof ?? null;
          } finally {
            // Dispose this logical read on its original carrier. The
            // shared owner still owns actual socket close at retirement.
            follow.dispose();
            await frames.return?.();
          }
        }).then((proof) => {
          if (proof && opening && kind !== 'session-title')
            managedWriteProofs.set(proof, { ...opening, address: target });
          // Only publish an opening frame once the final Host guard passes.
          // Concurrent reads still each obtain and authorize their own proof.
          if (key !== undefined && managedAttempts.get(address) === previous) {
            if (next) managedAttempts.set(address, next);
            else if (previous) managedAttempts.delete(address);
          }
          return proof;
        });
      },
      /** Serialize this write with retirement of the exact native recipient.
       * Only the proof minted by this owner can acquire the Guest fence. */
      async withNativeModelFirstWrite(
        address: SessionAddress,
        proof: object,
        caller: AbortSignal,
        write: (fenced?: AbortSignal) => Promise<void>,
        teamPreference?: NativeTeamWritePreference,
      ) {
        const opening = managedWriteProofs.get(proof);
        const adapterId = installedModelAdapter;
        if (
          !adapterId ||
          !opening ||
          !isDeepStrictEqual(address, opening.address)
        )
          throw new PersonVmError('AUTHORIZATION_DENIED');
        if (!opening.fenced) return write();
        using activeLink = createLinkedAbortSignal([signal, caller]);
        const active = activeLink.signal;
        active.throwIfAborted();
        if (!ready || closing || !writeCarrierReady)
          throw new PersonVmError('RUNTIME_NOT_READY');
        const args = {
          adapterId,
          carrier: writeCarrier,
          sessionId:
            address.kind === 'session'
              ? address.sessionId
              : address.childSessionId,
          purpose: opening.attempt.kind,
          nativeAttemptId: opening.attempt.id,
          turn: opening.attempt.turn,
          cursor: opening.attempt.cursor,
          managedAttemptId: opening.managedId,
          recipient: opening.recipient,
          pin: randomUUID(),
          ...(teamPreference && { teamPreference }),
        };
        const statement = (action: string, checking: AbortSignal) =>
          transport.readManagedModelProof(
            JSON.stringify({ ...args, action }),
            checking,
          );
        const release = async () => {
          // Even when acquisition lost its reply, finish fences a late
          // arrival. The call cancellation must not cancel this cleanup.
          for (let attempt = 0; ; attempt++) {
            try {
              const released = await withLinkedAbortSignal(
                [carrier.signal],
                (current) => statement('finish-first-write', current),
                { timeoutMs: 1_250 },
              );
              if (released === 'true') return;
              throw new PersonVmError('RUNTIME_NOT_READY');
            } catch (error) {
              if (attempt === 0 && !carrier.signal.aborted) continue;
              fenceUnconfirmedAccountWrite(error);
              throw error;
            }
          }
        };
        await own(
          withNativeModelWritePin({
            signal: active,
            purpose: args.purpose,
            nativeAttemptId: args.nativeAttemptId,
            begin: () =>
              withLinkedAbortSignal(
                [active],
                (current) => statement('begin-first-write', current),
                { timeoutMs: 1_000 },
              ),
            write: () => write(active),
            release,
          }),
        );
      },
      waitNativeTurnEnd(
        context: RequestContext,
        address: SessionAddress,
        turn: number,
        caller: AbortSignal,
      ) {
        return readCurrent(
          caller,
          (active) => input.vm.assertCurrentBinding(context, binding, active),
          async (active) => {
            const protocol = TYPERT_REMOTE.methods['session/follow'];
            const { request } = protocol
              .input({ strict: true })
              .create()
              .parse({
                request: {
                  address,
                  maxMessages: 32,
                  turnWindow: { minMessages: 1, minTurns: 1 },
                },
              });
            const follow = root.remote.session.follow(request, active);
            const frames = follow[Symbol.asyncIterator]();
            try {
              for (;;) {
                const next = await frames.next();
                active.throwIfAborted();
                if (next.done) throw new PersonVmError('RUNTIME_NOT_READY');
                const frame = protocol.result.create().parse(next.value);
                const events =
                  frame.type === 'snapshot'
                    ? frame.records.map(({ event }) => event)
                    : frame.type === 'event'
                      ? [frame.event]
                      : [];
                for (const event of events) {
                  if (event.type !== 'turn/end') continue;
                  const data = event.data as {
                    turn?: unknown;
                    reason?: { kind?: unknown };
                  } | null;
                  if (
                    data?.turn !== turn ||
                    typeof data.reason?.kind !== 'string'
                  )
                    continue;
                  return { sequence: event.seq, reason: data.reason.kind };
                }
              }
            } finally {
              follow.dispose();
              await frames.return?.();
            }
          },
        );
      },
      async exchangeNativeDeliveryFor(
        request:
          | { action: 'delivery-pending' }
          | (DEntryNativeDeliveryClaim & {
              action: 'delivery-read' | 'delivery-live' | 'delivery-ack';
            })
          | (DEntryNativeDeliveryClaim & {
              action: 'delivery-reject';
              message: string;
            }),
        caller: AbortSignal,
      ) {
        using activeLink = createLinkedAbortSignal([caller], {
          timeoutMs: 5_000,
        });
        const active = activeLink.signal;
        return await readCurrent(
          active,
          async () => {},
          async (signal) => {
            if (!installedModelAdapter)
              throw new PersonVmError('RUNTIME_NOT_READY');
            const wire = await transport.readManagedModelProof(
              JSON.stringify({ ...request, adapterId: installedModelAdapter }),
              signal,
              false,
              undefined,
              request.action === 'delivery-read' ? 22_000_000 : undefined,
            );
            return wire ? (JSON.parse(wire) as unknown) : null;
          },
        );
      },
      async readPersistedRunTerminalFor(
        selection: {
          sessionId: string;
          nativeRequestId: string;
          purpose: NativeModelAttemptKind;
          cursor: number;
          turn: number | null;
          delegated?: boolean;
          parentSessionId?: string | null;
          forkedFromNativeSessionId?: string;
          scheduledMessageIds?: readonly string[];
          goal?: NativeGoalModelInput;
          nativeAttemptId?: string;
        },
        assertCurrent: (active: AbortSignal) => Promise<void>,
        caller: AbortSignal,
        retiredGoal?: true,
      ) {
        using currentLink = createLinkedAbortSignal([caller], {
          timeoutMs: input.launch.auth.timeoutMs,
        });
        const current = currentLink.signal;
        return await readCurrent(current, assertCurrent, async (active) => {
          if (
            !installedModelAdapter ||
            (retiredGoal && (!input.account || !selection.goal))
          )
            throw new PersonVmError('RUNTIME_NOT_READY');
          const wire = await transport.readManagedModelProof(
            JSON.stringify({
              ...selection,
              action: retiredGoal
                ? 'read-retired-goal-terminal'
                : 'read-run-terminal',
              adapterId: installedModelAdapter,
            }),
            active,
          );
          if (!wire) return null;
          const end = DEntryNativeTurnEndSchema.parse(JSON.parse(wire));
          if (end.sessionId !== selection.sessionId)
            throw new PersonVmError('PROVIDER_FAILED');
          if (retiredGoal && end.reason === 'interrupted') return null;
          return end;
        });
      },
      async readVocationalFilesFor(
        context: RequestContext,
        proof: {
          recipient: string;
          nativeAttemptId: string;
          cursor: number;
          turn: number;
          occurrence: NativePromptOccurrence;
          fileScope: 'all' | 'document' | 'csv';
        },
        caller: AbortSignal,
      ) {
        if (!input.account || proof.occurrence.parentSessionId !== undefined)
          throw new PersonVmError('AUTHORIZATION_DENIED');
        using currentLink = createLinkedAbortSignal([caller], {
          timeoutMs: input.launch.auth.timeoutMs,
        });
        const current = currentLink.signal;
        return await readCurrent(
          current,
          (active) => input.vm.assertCurrentBinding(context, binding, active),
          async (active) => {
            if (!installedModelAdapter)
              throw new PersonVmError('RUNTIME_NOT_READY');
            const result = await transport.readManagedModelProof(
              JSON.stringify({
                action: 'read-adopted-vocational-files',
                adapterId: installedModelAdapter,
                sessionId: proof.occurrence.sessionId,
                purpose: 'assistant',
                recipient: proof.recipient,
                nativeAttemptId: proof.nativeAttemptId,
                cursor: proof.cursor,
                turn: proof.turn,
                occurrence: proof.occurrence,
                fileScope: proof.fileScope,
              }),
              active,
              false,
              undefined,
              28_000_000,
            );
            if (!result) throw new PersonVmError('AUTHORIZATION_DENIED');
            return z
              .array(
                z.strictObject({
                  name: z.string().min(1).max(124),
                  checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/),
                  data: z.string().min(4).max(28_000_000),
                }),
              )
              .max(16)
              .parse(JSON.parse(result));
          },
        );
      },
      async readManagedModelImageFor(
        context: RequestContext,
        attempt: {
          sessionId: string;
          kind: NativeModelAttemptKind;
          id: string;
        },
        ref: ImageAttachmentRef,
        target: ImageRequestTarget | null,
        caller: AbortSignal,
      ) {
        using currentLink = createLinkedAbortSignal([caller], {
          timeoutMs: input.launch.auth.timeoutMs,
        });
        const current = currentLink.signal;
        return await readCurrent(
          current,
          (active) => input.vm.assertCurrentBinding(context, binding, active),
          async (active) => {
            if (!installedModelAdapter)
              throw new PersonVmError('RUNTIME_NOT_READY');
            const result = await transport.readManagedModelProof(
              JSON.stringify({
                action: 'read-image',
                adapterId: installedModelAdapter,
                sessionId: attempt.sessionId,
                purpose: attempt.kind,
                attemptId: attempt.id,
                ref,
                target,
              }),
              active,
              true,
            );
            active.throwIfAborted();
            return decodeProductionModelImage(result, ref, target);
          },
        );
      },
      /** Running Host catalog only; never startup readiness or a browser grant.
       * Native modelCatalog has zero arguments and no wire cancellation slot. */
      async readModelCatalogFor(
        context: RequestContext,
        requestSignal: AbortSignal,
      ) {
        using currentLink = createLinkedAbortSignal([signal, requestSignal]);
        const current = currentLink.signal;
        if (current.aborted) return Promise.reject(current.reason);
        if (!ready || closing)
          return Promise.reject(new PersonVmError('RUNTIME_NOT_READY'));
        // Register synchronously before either current guard or native dispatch.
        return await own(
          Promise.resolve().then(async () => {
            current.throwIfAborted();
            if (!ready || closing) throw new PersonVmError('RUNTIME_NOT_READY');
            await input.vm.assertCurrentBinding(context, binding, current);
            current.throwIfAborted();
            const result = await root.remote.models.catalog();
            // Join the actual zero-argument Promise before withholding cancelled output.
            current.throwIfAborted();
            await input.vm.assertCurrentBinding(context, binding, current);
            current.throwIfAborted();
            return result;
          }),
        );
      },
      /** An authenticated read on the original sealed Guest can finish a
       * known page terminal's local reservation after the control WS is lost.
       * No replacement owner is admitted until this caller returns. */
      async releaseLostAccountCarrier(current: PersonVmBinding) {
        const requireJoinedWrites = async () => {
          if (unconfirmedAccountWrite) {
            if (!sameVmBinding(current, binding))
              throw new PersonVmError('AUTHORIZATION_DENIED');
            await joinUnconfirmedAccountWrite();
            throw new PersonVmError('CLEANUP_INCOMPLETE');
          }
        };
        await requireJoinedWrites();
        await joinLostAccountCarrier(current);
        await requireJoinedWrites();
        if (!principals.holdsTerminal()) return;
        using activeLink = createLinkedAbortSignal([input.lifetime], {
          timeoutMs: input.cleanupTimeoutMs,
        });
        const active = activeLink.signal;
        // Reuse the original sealed connect address. The independent transport
        // makes only authenticated unary reads and owns no Host or PTY work.
        const inventory = nativeWebTransport(
          input.launch.auth.origin,
          active,
          () => {},
        );
        try {
          await inventory.authenticate(auth.authenticatedUrl);
          await principals.reconcileTerminals(
            (sessionId, reading) =>
              readNativeTerminalIds(sessionId, reading, inventory),
            active,
          );
          active.throwIfAborted();
        } catch (cause) {
          input.lifetime.throwIfAborted();
          throw new PersonVmError('RUNTIME_NOT_READY', { cause });
        } finally {
          await inventory.close();
        }
        if (nativeJobExited || principals.holdsTerminal())
          throw new PersonVmError('RUNTIME_NOT_READY');
      },
      releasedAccountCarrier: () => carrierReleased !== undefined,
      async releaseUnpublishedAccountCarrier(current: PersonVmBinding) {
        if (!input.retainedAccountJob || !sameVmBinding(binding, current))
          throw new PersonVmError('LEASE_LOST');
        await releaseCarrier();
        if (principals.holdsTerminal())
          throw new PersonVmError('CLEANUP_INCOMPLETE');
      },
      /** Trusted account supervisor has inspected and waited for this job. */
      async retireAfterConfirmedJobExit(
        current: PersonVmBinding,
        jobId: string,
        cleanup: AbortSignal,
      ) {
        if (
          !input.account ||
          job?.jobId !== jobId ||
          !sameVmBinding(binding, current)
        )
          throw new PersonVmError('LEASE_LOST');
        cleanup.throwIfAborted();
        nativeJobExited = true;
        await retireExitedOwner();
        cleanup.throwIfAborted();
      },
      /** The retained managed job itself supplies the successful wait. */
      retireAfterJobExit(current: PersonVmBinding) {
        if (!sameVmBinding(binding, current))
          throw new PersonVmError('LEASE_LOST');
        if (nativeJobExited && !principals.holdsTerminal())
          return retireExitedOwner();
      },
      /** Only the trusted runtime's confirmed-native-stop hook may use this. */
      async retireAfterNativeStop(
        current: PersonVmBinding,
        cleanup: AbortSignal,
      ) {
        if (!sameVmBinding(binding, current))
          throw new PersonVmError('LEASE_LOST');
        cleanup.throwIfAborted();
        // Trusted exact-stop fact only; it does not certify any local I/O join.
        nativeStopConfirmed = true;
        await retireExitedOwner();
        cleanup.throwIfAborted();
      },
      async close() {
        try {
          await close();
        } finally {
          input.lifetime.removeEventListener('abort', aborted);
        }
      },
    });
  } catch (error) {
    recordFailure(error);
    try {
      if (input.retainedAccountJob) await releaseCarrier();
      else await close();
    } finally {
      input.lifetime.removeEventListener('abort', aborted);
    }
    if (unacknowledgedLaunch && error === unacknowledgedLaunch)
      throw new NativeWebGuestLaunchUnacknowledged(
        binding,
        unacknowledgedLaunch,
      );
    if (error instanceof NativeAccountWriteCarrierRetired) throw error;
    if (
      error instanceof PersonVmError &&
      (error.code === 'CLEANUP_INCOMPLETE' ||
        (input.dispatchLaunch && error.code === 'LEASE_CONFLICT'))
    )
      throw error;
    throw new PersonVmError('PROVIDER_FAILED');
  } finally {
    clearTimeout(startupTimer);
    input.scope.signal.removeEventListener('abort', aborted);
  }
}

export type NativeWebOwner = Awaited<ReturnType<typeof openNativeWebOwner>>;
