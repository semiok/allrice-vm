import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  sameDEntryAccountHost,
  DEntryAccountWorkbenchRootSchema,
  DEntryPageRpcRequestSchema,
  type AccountNativeDraftCatalog,
  type DEntryAccountBootstrap,
  type DEntryAccountDirectory,
  type DEntryAccountWorkbenchRoot,
  type DEntryAccountHostKey,
  type DEntryIdentity,
  type DEntrySelectionInput,
  type RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryAccountBrowserRelease,
  archiveUnavailableDEntryAccountSession,
  assertDEntryAccountHostReader,
  assertDEntryBrandMediaCutoverAdmission,
  authorizeSessionHistoryOwner,
  DataAccessError,
  DEntryAccountHostLeaseBusy,
  EmployeeInstanceError,
  findExistingDEntryAccountThread,
  requireDEntryAccountStartupIdentity,
  createDEntryFirstEmployee,
  isDEntryFirstEmployee,
  observeAccountRead,
  prepareDEntryAccountThread,
  publishDEntryBrandMediaBootstrap,
  readDEntryAccountDirectory,
  readDEntryDelegationTeam,
  readDEntrySessionPublicationSource,
  subscribeDEntryEmployeeArchive,
  subscribeDEntryTaskWakeups,
  waitForDEntryAccountRead,
  writeDEntryAccountSessionMetadata,
} from '@allrice/database';
import { EgressError } from '@allrice/egress-gateway';
import {
  PERSON_VM_DISJOINT_START_PHASES,
  createLinkedAbortSignal,
  createPersonVmStartupTimingScope,
  PersonVmError,
  PersonVmHostCapacityUnavailable,
  PostgresPersonVmStore,
  readActivePersonVmStartupTimingTotal,
  withLinkedAbortSignal,
} from '@allrice/person-vm';
import { TYPERT_REMOTE as Workspace } from '@deepseek-ai/dsh-api-workspace-controller/remote';
import { ApiSessionNotFound } from '@deepseek-ai/dsh-api-session-controller';
import { clientRequestSchema } from '@deepseek-ai/dsh-client-connection';
import type { VmStartupMemoryWait } from '../memory-gate.js';
import type { BusinessTransaction } from '../person-vm/production-dentry-business.js';
import { awaitAccountAuthorityRead } from './account-stream-authority.js';
import { joinsAccountPresentationWrite } from '../native-web/account-presentation-rpc.js';
import { createEmployeeSessionAuthority } from '../native-web/employee-session-authority.js';
import { encodeResult } from './principal-page-rpc.js';
import {
  AccountWorkbenchHostLost,
  type createStageAAccountPersonVm,
} from '../native-web/account-runtime.js';
import type { createAccountTaskRuntime } from '../native-web/account-task-runtime.js';
import {
  accountCarrierLost,
  accountNeedsPreparation,
  captureDEntryAccountPublicationSource,
  type DEntryAccountDocument,
  type DEntryAccountWorkbenchOwner,
} from './account-workbench-http.js';
import {
  DEntryNativeHostReplaced,
  DEntryNativeUnavailable,
} from './native-owner.js';
import { nativeSessionActiveFailure } from './session-change.js';
import { observeThreadStartup } from '../thread-diagnostics/record.js';
import { startAccountBrandMedia } from './account-brand-media-start.js';
import {
  dEntryStartupTiming,
  type DEntryStartupTimingReport,
} from './startup-timing.js';

type NativeCarrier = Pick<
  DEntryAccountDocument,
  | 'bundle'
  | 'mux'
  | 'rpc'
  | 'uploadAttachment'
  | 'delegationStatus'
  | 'delegationTeam'
> &
  Readonly<{
    host: DEntryAccountHostKey;
    jobId: string;
    profile: DEntryAccountBootstrap['profile'];
    revoked: AbortSignal;
    assertCurrent(context: RequestContext, signal: AbortSignal): Promise<void>;
    setSelection?(
      selection: DEntryAccountWorkbenchRoot,
      directoryRevision?: number,
      activeDraftThreadId?: string,
      admittedDirectory?: DEntryAccountDirectory,
    ): void;
    publishedDirectoryRootIds?(): string[];
    didPublishDirectory?(
      directory: DEntryAccountDirectory,
      cursor?: string,
    ): void;
    task: Pick<ReturnType<typeof createAccountTaskRuntime>, 'prompt'> &
      Partial<Pick<ReturnType<typeof createAccountTaskRuntime>, 'steerQueued'>>;
    close(): Promise<void>;
  }>;

/** Supplies a sealed profile and scoped native operations for a resolved Host.
 * The physical job ID and exact A3 key originate in account-runtime. */
export type OpenAccountNativeCarrier = (
  input: {
    host: DEntryAccountHostKey;
    jobId: string;
    context: RequestContext;
    workspaceId: string;
    signal: AbortSignal;
  } & (
    | { initial: DEntryAccountWorkbenchRoot; draftEmployeeInstanceId?: never }
    | { draftEmployeeInstanceId: string; initial?: never }
  ),
) => Promise<NativeCarrier>;

export function routeDEntryAccountWorkbenchRpc(
  carrier: Pick<NativeCarrier, 'rpc'> & {
    task: Pick<NativeCarrier['task'], 'prompt'>;
  },
): DEntryAccountDocument['rpc'] {
  return (context, request, signal, receiptDeadline) =>
    request.endpoint === 'session/prompt'
      ? request.promptReceipt ||
        request.draftModel ||
        request.draftSkills ||
        receiptDeadline !== undefined
        ? carrier.task.prompt(context, request.envelope, signal, {
            lookup: request.promptReceipt,
            deadline: receiptDeadline,
            ...(request.draftModel && { draftModel: request.draftModel }),
            ...(request.draftSkills && { draftSkills: request.draftSkills }),
          })
        : carrier.task.prompt(context, request.envelope, signal)
      : carrier.rpc(context, request, signal);
}

const denied = () => new DataAccessError('authorization_denied');
const archiveEndpoint = Workspace.methods['workspace/archiveSession'];
const archiveInput = archiveEndpoint.input({ strict: true }).create();
const archiveResult = archiveEndpoint.result.create();
const defaultReconnectGraceMs = 60_000;
const maxReconnectGraceMs = 2_147_483_647;
// Bounded long-poll ceiling for an already in-flight first-entry / prepare
// attempt (runs with 0 PG transactions held). Sized below Next.js proxy
// observation (12_000 ms, 4 s headroom) and prewarmHttpTimeoutMs (15_000 ms,
// 7 s headroom) for pre/post re-authentication and RTT, while bounding
// orphaned SSR waits.
const accountPreparationLongPollMs = 8_000;
type WorkbenchRuntime = ReturnType<typeof createStageAAccountPersonVm>;

type AttemptWaitSignal = {
  readonly settled: Promise<void>;
  settle(): void;
  wait(timeoutMs: number, caller: AbortSignal): Promise<void>;
};

function createAttemptWaitSignal(): AttemptWaitSignal {
  let done = false;
  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const waiters = new Set<() => void>();
  return {
    settled,
    settle() {
      if (done) return;
      done = true;
      resolveSettled();
      for (const wake of waiters) wake();
      waiters.clear();
    },
    async wait(timeoutMs: number, caller: AbortSignal) {
      caller.throwIfAborted();
      if (done) return;
      const stop = new AbortController();
      using waitLink = createLinkedAbortSignal([caller, stop.signal]);
      let wake: (() => void) | undefined;
      const woken = new Promise<void>((resolve) => {
        wake = resolve;
        waiters.add(resolve);
      });
      try {
        if (!done) {
          await Promise.race([
            woken,
            delay(timeoutMs, undefined, {
              signal: waitLink.signal,
              ref: false,
            }).catch(() => {}),
          ]);
        }
      } finally {
        if (wake) waiters.delete(wake);
        stop.abort();
      }
      caller.throwIfAborted();
    },
  };
}

function accountHostNeedsPreparation(error: unknown) {
  return (
    accountNeedsPreparation(error) ||
    // A Worker can read the persisted binding before its local gateway has
    // been restored. Only preparation may recover it; existing writes still
    // require the active gateway and exact admitted Host.
    (error instanceof EgressError && error.code === 'STALE_BINDING')
  );
}

/** Real business-side producer of the A6 documents. The injected carrier must
 * come from the joined authenticated Guest and A4/A5, never the old page mux. */
export function createStageAAccountWorkbenchOwner(input: {
  runtime: Omit<WorkbenchRuntime, 'checkWorkbenchRoute'> &
    Partial<Pick<WorkbenchRuntime, 'checkWorkbenchRoute'>>;
  openCarrier: OpenAccountNativeCarrier;
  withPresentationWrite?<T>(
    host: DEntryAccountHostKey,
    write: () => Promise<T>,
  ): Promise<T>;
  admitAttempt?: (
    context: RequestContext,
    signal: AbortSignal,
    attempt: object,
    identity?: DEntryIdentity,
  ) => Promise<void>;
  startVm?: (
    context: RequestContext,
    identity: DEntryIdentity,
    signal: AbortSignal,
    attempt?: object,
  ) => Promise<unknown>;
  startFirstVm?: (
    context: RequestContext,
    signal: AbortSignal,
    attempt?: object,
  ) => Promise<unknown>;
  resumeRunningVm?: (
    context: RequestContext,
    signal: AbortSignal,
    identity?: DEntryIdentity,
    attempt?: object,
  ) => Promise<boolean>;
  lifetime: AbortSignal;
  reconnectGraceMs?: number;
  waitForStartupMemory?: VmStartupMemoryWait | undefined;
  trackBrowserPresence?(
    host: DEntryAccountHostKey,
    connection: AbortSignal,
    checking: AbortSignal,
    proof: Promise<unknown>,
  ): Promise<void>;
  onStartupTiming?: (report: DEntryStartupTimingReport) => void;
}) {
  const graceMs =
    input.reconnectGraceMs === undefined
      ? defaultReconnectGraceMs
      : input.reconnectGraceMs;
  if (
    !Number.isSafeInteger(graceMs) ||
    graceMs <= 0 ||
    graceMs > maxReconnectGraceMs
  )
    throw new RangeError('D_ENTRY_ACCOUNT_RECONNECT_GRACE_INVALID');
  const closing = new AbortController();
  const setups = new Map<
    string,
    {
      state: 'preparing' | 'ready' | 'failed';
      expires: number;
      proofId: string;
      logins: Set<string>;
      settled: Promise<void>;
      settle: () => void;
      wait: (timeoutMs: number, caller: AbortSignal) => Promise<void>;
      ready?: { host: DEntryAccountHostKey; jobId: string };
    }
  >();

  const preparations = new Map<
    string,
    {
      state: 'preparing' | 'failed';
      login: string;
      employeeInstanceId: string;
      threadId?: string;
      settled: Promise<void>;
      settle: () => void;
      wait: (timeoutMs: number, caller: AbortSignal) => Promise<void>;
    }
  >();
  const expired = new Map<
    string,
    Pick<DEntryAccountDocument, 'scope' | 'personId' | 'loginSessionId'> & {
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const shutdown = () => {
    closing.abort(new DEntryNativeUnavailable());
    for (const attempt of setups.values()) attempt.settle();
    for (const attempt of preparations.values()) attempt.settle();
    for (const { timer } of expired.values()) clearTimeout(timer);
    expired.clear();
  };
  input.lifetime.addEventListener('abort', shutdown, { once: true });
  if (input.lifetime.aborted) shutdown();
  const lifetime = closing.signal;
  const documents = new Map<string, DEntryAccountDocument>();
  const joined = new Set<Promise<void>>();
  const { runtime } = input;

  async function readyHost(context: RequestContext, signal: AbortSignal) {
    const binding = await runtime.service.resolve(context, signal);
    const control = await runtime.runningControl(binding, signal);
    return { binding, control };
  }

  async function readyOrResume<T>(
    context: RequestContext,
    signal: AbortSignal,
    current: () => Promise<T>,
    identity?: DEntryIdentity,
    openAttempt?: object,
  ) {
    try {
      return await current();
    } catch (error) {
      signal.throwIfAborted();
      const resume = input.resumeRunningVm;
      if (!accountHostNeedsPreparation(error) || !resume) throw error;
      // Retained inspection can wait on native I/O before the supervisor
      // begins. Use the same bounded attempt as a physical start.
      await withLinkedAbortSignal(
        [signal],
        async (attempt) => {
          try {
            if (
              !(await resume.call(
                input,
                context,
                attempt,
                identity,
                openAttempt,
              ))
            )
              throw error;
          } finally {
            attempt.throwIfAborted();
          }
        },
        { timeoutMs: 300_000 },
      );
      return current();
    }
  }

  async function startWhenAdmitted<T>(
    current: (signal: AbortSignal) => Promise<T>,
    start: (signal: AbortSignal) => Promise<T>,
    timing?: ReturnType<typeof dEntryStartupTiming>,
    recordStartOverhead = false,
    onPhase?: (phase: 'preflight' | 'retryWait') => void,
  ) {
    const observation: { confirmed?: { ready: T } } = {};
    async function alreadyReady() {
      try {
        observation.confirmed = { ready: await current(lifetime) };
        return true;
      } catch (error) {
        lifetime.throwIfAborted();
        if (!accountHostNeedsPreparation(error)) throw error;
        return false;
      }
    }

    let leaseWaitMs = 0;
    for (;;) {
      onPhase?.('preflight');
      const preflightStartedAt = timing ? performance.now() : 0;
      const disjointBeforePreflight = timing
        ? readActivePersonVmStartupTimingTotal(PERSON_VM_DISJOINT_START_PHASES)
        : 0;
      try {
        if (!(await alreadyReady()))
          await input.waitForStartupMemory?.(lifetime, alreadyReady);
      } finally {
        if (timing) {
          const disjointDelta =
            readActivePersonVmStartupTimingTotal(
              PERSON_VM_DISJOINT_START_PHASES,
            ) - disjointBeforePreflight;
          timing.addPhase(
            'preflight',
            Math.max(0, performance.now() - preflightStartedAt - disjointDelta),
          );
        }
      }
      lifetime.throwIfAborted();
      if (observation.confirmed) return observation.confirmed.ready;
      using budget = createLinkedAbortSignal([lifetime], {
        timeoutMs: 300_000,
      });
      const boot = budget.signal;
      const startedAt = performance.now();
      const disjointBeforeStart =
        timing && recordStartOverhead
          ? readActivePersonVmStartupTimingTotal(
              PERSON_VM_DISJOINT_START_PHASES,
            )
          : 0;
      const recordOverhead = () => {
        if (!timing || !recordStartOverhead) return;
        const disjointDelta =
          readActivePersonVmStartupTimingTotal(
            PERSON_VM_DISJOINT_START_PHASES,
          ) - disjointBeforeStart;
        timing.addPhase(
          'startOverhead',
          Math.max(0, performance.now() - startedAt - disjointDelta),
        );
      };
      try {
        const result = await start(boot);
        recordOverhead();
        return result;
      } catch (error) {
        recordOverhead();
        boot.throwIfAborted();
        if (error instanceof PersonVmHostCapacityUnavailable) {
          // The store rejected before reservation and released its lease.
          leaseWaitMs = 0;
          onPhase?.('retryWait');
          const retryStartedAt = performance.now();
          try {
            await delay(2_000, undefined, { signal: lifetime, ref: false });
          } finally {
            timing?.addPhase('retryWait', performance.now() - retryStartedAt);
          }
          continue;
        }
        if (
          !(error instanceof PersonVmError) ||
          error.code !== 'LEASE_CONFLICT'
        )
          throw error;
        // A wake can be admitted while an idle stop still owns the VM lease.
        leaseWaitMs += performance.now() - startedAt + 1_000;
        if (leaseWaitMs >= 300_000) throw error;
        onPhase?.('retryWait');
        const retryStartedAt = performance.now();
        try {
          await delay(1_000, undefined, { signal: lifetime, ref: false });
        } finally {
          timing?.addPhase('retryWait', performance.now() - retryStartedAt);
        }
      }
    }
  }

  async function firstHost(context: RequestContext, signal: AbortSignal) {
    const binding = await runtime.service.resolve(context, signal);
    await runtime.service.assertCurrentBinding(context, binding, signal);
    return runtime.runningControl(binding, signal);
  }

  const owner: DEntryAccountWorkbenchOwner = {
    startBrandMediaAi(context, ticket, signal) {
      return startAccountBrandMedia(runtime, context, ticket, signal);
    },
    async firstEntry(context, fields, signal) {
      using callerLink = createLinkedAbortSignal([signal, lifetime]);
      const caller = callerLink.signal;
      const workspaceId = fields.workspaceId;
      if (
        context.actor.type !== 'user' ||
        !context.sessionId ||
        context.workspaceId !== workspaceId
      )
        throw denied();
      const key = context.organizationId + ':' + context.actor.id;
      const login = context.sessionId + ':' + workspaceId;
      if (!(await isDEntryFirstEmployee(context, workspaceId, caller))) {
        setups.delete(key);
        return { state: 'existing' };
      }
      const prior = setups.get(key);
      if (fields.phase === 'create') {
        if (
          !prior?.ready ||
          prior.expires <= Date.now() ||
          prior.proofId !== fields.proofId ||
          !prior.logins.has(login)
        )
          throw denied();
        const host = await firstHost(context, caller);
        if (
          !sameDEntryAccountHost(host.host, prior.ready.host) ||
          host.jobId !== prior.ready.jobId
        )
          throw new DEntryNativeUnavailable();
        using current =
          host.revoked && createLinkedAbortSignal([caller, host.revoked]);
        const selection = await createDEntryFirstEmployee(
          context,
          workspaceId,
          host.host,
          host.jobId,
          current?.signal ?? caller,
        );
        return selection
          ? { state: 'created', selection }
          : { state: 'existing' };
      }
      const start = input.startFirstVm;
      if (!start) throw new DEntryNativeUnavailable();
      let currentPrior = prior;
      let waited = false;
      if (currentPrior?.state === 'preparing') {
        waited = true;
        await currentPrior.wait(accountPreparationLongPollMs, caller);
        if (!(await isDEntryFirstEmployee(context, workspaceId, caller))) {
          setups.delete(key);
          return { state: 'existing' };
        }
        currentPrior = setups.get(key);
        if (!currentPrior || currentPrior.state === 'preparing')
          return { state: 'preparing' };
      }
      if (currentPrior && currentPrior.expires > Date.now()) {
        if (currentPrior.ready) {
          const current = await firstHost(context, caller).catch(() => null);
          caller.throwIfAborted();
          if (setups.get(key) !== currentPrior) return { state: 'preparing' };
          if (
            current &&
            sameDEntryAccountHost(current.host, currentPrior.ready.host) &&
            current.jobId === currentPrior.ready.jobId
          ) {
            currentPrior.logins.add(login);
            return { state: 'ready', proofId: currentPrior.proofId };
          }
        } else if (!fields.retry) return { state: 'failed' };
      }
      if (waited) {
        // Never spawn a new detached VM cold start with a potentially stale
        // post-wait context; return to HTTP so a fresh authenticated call
        // admits any replacement attempt.
        return currentPrior &&
          !currentPrior.ready &&
          currentPrior.expires > Date.now()
          ? { state: 'failed' }
          : { state: 'preparing' };
      }
      const waitSignal = createAttemptWaitSignal();
      const attempt: NonNullable<typeof prior> = {
        state: 'preparing',
        expires: 0,
        proofId: randomUUID(),
        logins: new Set(),
        settled: waitSignal.settled,
        settle: waitSignal.settle,
        wait: waitSignal.wait,
      };
      const { settle } = waitSignal;
      if (input.admitAttempt) {
        await input.admitAttempt(context, caller, attempt);
        caller.throwIfAborted();
        if (setups.get(key)?.state === 'preparing')
          return { state: 'preparing' };
      }
      setups.set(key, attempt);
      const task = (async () => {
        let timingScope:
          ReturnType<typeof createPersonVmStartupTimingScope> | undefined;
        try {
          const timing = dEntryStartupTiming(
            'account-first-entry',
            observeThreadStartup(
              context,
              attempt.proofId,
              null,
              input.onStartupTiming,
              accountPreparationLongPollMs,
            ),
          );
          timingScope = createPersonVmStartupTimingScope(
            timing.observePersonVm,
          );
          let failedPhase = 'preflight';
          try {
            const { host, jobId } = await timingScope.run(() =>
              startWhenAdmitted(
                (active) =>
                  readyOrResume(
                    context,
                    active,
                    () => firstHost(context, active),
                    undefined,
                    attempt,
                  ),
                async (boot) => {
                  failedPhase = 'start';
                  const startStartedAt = performance.now();
                  const disjointBeforeStart =
                    readActivePersonVmStartupTimingTotal(
                      PERSON_VM_DISJOINT_START_PHASES,
                    );
                  try {
                    await start(context, boot, attempt);
                  } finally {
                    const disjointDelta =
                      readActivePersonVmStartupTimingTotal(
                        PERSON_VM_DISJOINT_START_PHASES,
                      ) - disjointBeforeStart;
                    timing.addPhase(
                      'startOverhead',
                      Math.max(
                        0,
                        performance.now() - startStartedAt - disjointDelta,
                      ),
                    );
                  }
                  failedPhase = 'firstHost';
                  const firstHostStartedAt = performance.now();
                  try {
                    return await firstHost(context, boot);
                  } finally {
                    timing.addPhase(
                      'firstHost',
                      performance.now() - firstHostStartedAt,
                    );
                  }
                },
                timing,
                false,
                (phase) => {
                  failedPhase = phase;
                },
              ),
            );
            attempt.ready = { host, jobId };
            attempt.state = 'ready';
            timing.ready();
          } catch (error) {
            attempt.state = 'failed';
            timing.fail(failedPhase, error);
          } finally {
            attempt.expires = Date.now() + 60_000;
            setTimeout(() => {
              if (setups.get(key) === attempt) setups.delete(key);
            }, 60_000).unref();
          }
        } catch {
          attempt.state = 'failed';
          attempt.expires = Date.now() + 60_000;
          setTimeout(() => {
            if (setups.get(key) === attempt) setups.delete(key);
          }, 60_000).unref();
        } finally {
          try {
            timingScope?.close();
          } finally {
            settle();
          }
        }
      })();
      joined.add(task);
      void task.then(() => joined.delete(task));
      return { state: 'preparing' };
    },
    async prepare(context, { selection, retry }, signal, options) {
      using callerLink = createLinkedAbortSignal([signal, lifetime]);
      const caller = callerLink.signal;
      if (!context.sessionId || context.workspaceId !== selection.workspaceId)
        throw denied();
      const readIdentity = () =>
        requireDEntryAccountStartupIdentity(context, selection).catch(
          (error: unknown) => {
            if (
              error instanceof EmployeeInstanceError &&
              error.code === 'instance_archived'
            )
              throw new DataAccessError('not_found');
            throw error;
          },
        );
      const identity = await readIdentity();
      const threadId = identity.threadId ?? undefined;
      caller.throwIfAborted();
      const allowLongPoll = options?.longPoll !== false;
      const key = identity.organizationId + ':' + identity.personId;
      let waited = false;
      const inFlight = preparations.get(key);
      if (inFlight?.state === 'preparing') {
        if (!allowLongPoll) return { state: 'preparing' };
        waited = true;
        await inFlight.wait(accountPreparationLongPollMs, caller);
        if (preparations.get(key)?.state === 'preparing')
          return { state: 'preparing' };
      }
      for (;;) {
        try {
          await readyHost(context, caller);
          caller.throwIfAborted();
          if (waited) {
            await readIdentity();
            caller.throwIfAborted();
          }
          if (preparations.get(key)?.state === 'failed')
            preparations.delete(key);
          return { state: 'ready' };
        } catch (error) {
          caller.throwIfAborted();
          if (!accountHostNeedsPreparation(error)) throw error;
        }
        const prior = preparations.get(key);
        if (prior?.state === 'preparing') {
          if (!allowLongPoll || waited) return { state: 'preparing' };
          waited = true;
          await prior.wait(accountPreparationLongPollMs, caller);
          if (preparations.get(key)?.state === 'preparing')
            return { state: 'preparing' };
          continue;
        }
        if (
          prior?.login === context.sessionId &&
          prior.employeeInstanceId === identity.employeeInstanceId &&
          prior.threadId === threadId &&
          !retry
        )
          return { state: 'failed' };
        if (waited) {
          // Never spawn a new detached VM cold start with a potentially stale
          // post-wait context; return to HTTP so a fresh authenticated call
          // admits any replacement attempt.
          return prior?.state === 'failed' &&
            prior.login === context.sessionId &&
            prior.employeeInstanceId === identity.employeeInstanceId &&
            prior.threadId === threadId
            ? { state: 'failed' }
            : { state: 'preparing' };
        }
        break;
      }

      const waitSignal = createAttemptWaitSignal();
      const attempt: NonNullable<ReturnType<typeof preparations.get>> = {
        state: 'preparing',
        login: context.sessionId,
        employeeInstanceId: identity.employeeInstanceId,
        threadId,
        settled: waitSignal.settled,
        settle: waitSignal.settle,
        wait: waitSignal.wait,
      };
      const { settle } = waitSignal;
      if (input.admitAttempt) {
        await input.admitAttempt(context, caller, attempt, identity);
        caller.throwIfAborted();
        if (preparations.get(key)?.state === 'preparing')
          return { state: 'preparing' };
      }
      preparations.set(key, attempt);
      const start = input.startVm;
      // The admitted tenant and login travel to the Worker owner. The HTTP
      // connection owns only its observation, including on a cold document GET.
      const task = (async () => {
        let timingScope:
          ReturnType<typeof createPersonVmStartupTimingScope> | undefined;
        try {
          const timing = dEntryStartupTiming(
            'account-prepare',
            observeThreadStartup(
              context,
              context.requestId,
              threadId,
              input.onStartupTiming,
              accountPreparationLongPollMs,
            ),
          );
          timingScope = createPersonVmStartupTimingScope(
            timing.observePersonVm,
          );
          let failedPhase = 'preflight';
          try {
            await timingScope.run(() =>
              startWhenAdmitted(
                async (active) => {
                  await readyOrResume(
                    context,
                    active,
                    () => readyHost(context, active),
                    identity,
                    attempt,
                  );
                },
                (boot) => {
                  failedPhase = 'start';
                  return start
                    ? start(context, identity, boot, attempt)
                    : runtime.service.start(context, boot);
                },
                timing,
                true,
                (phase) => {
                  failedPhase = phase;
                },
              ),
            );
            if (preparations.get(key) === attempt) preparations.delete(key);
            timing.ready();
          } catch (error) {
            timing.fail(failedPhase, error);
            if (lifetime.aborted) {
              if (preparations.get(key) === attempt) preparations.delete(key);
              return;
            }
            attempt.state = 'failed';
            console.warn('[d-entry] account preparation failed', {
              code: error instanceof PersonVmError ? error.code : 'UNAVAILABLE',
            });
            setTimeout(() => {
              if (preparations.get(key) === attempt) preparations.delete(key);
            }, 60_000).unref();
          }
        } catch {
          if (lifetime.aborted) {
            if (preparations.get(key) === attempt) preparations.delete(key);
          } else {
            attempt.state = 'failed';
            setTimeout(() => {
              if (preparations.get(key) === attempt) preparations.delete(key);
            }, 60_000).unref();
          }
        } finally {
          try {
            timingScope?.close();
          } finally {
            settle();
          }
        }
      })();
      joined.add(task);
      void task.then(() => joined.delete(task));
      return { state: 'preparing' };
    },
    async bootstrap(context, initial, signal) {
      using callerLink = createLinkedAbortSignal([signal, lifetime]);
      const caller = callerLink.signal;
      caller.throwIfAborted();
      const identity =
        'threadId' in initial
          ? (
              await prepareDEntryAccountThread(
                context,
                initial,
                undefined,
                caller,
              )
            ).identity
          : await requireDEntryAccountStartupIdentity(context, initial);
      const { binding, control } = await readyHost(context, caller);
      const root =
        'threadId' in initial
          ? await runtime.openWorkbenchRoot(
              context,
              binding,
              identity,
              caller,
              undefined,
              'workbench',
            )
          : undefined;
      const carrier = await input.openCarrier({
        ...(root
          ? { initial: root }
          : { draftEmployeeInstanceId: initial.employeeInstanceId }),
        host: control.host,
        jobId: control.jobId,
        context,
        workspaceId: initial.workspaceId,
        signal: caller,
      });
      const documentStop = new AbortController();
      const revokeCarrier = () =>
        documentStop.abort(
          input.lifetime.aborted
            ? new DEntryNativeUnavailable()
            : carrier.revoked.reason,
        );
      carrier.revoked.addEventListener('abort', revokeCarrier, { once: true });
      if (carrier.revoked.aborted) revokeCarrier();
      const documentLifetime = createLinkedAbortSignal([
        lifetime,
        documentStop.signal,
      ]);
      const revoked = documentLifetime.signal;
      const accountId = randomUUID();
      const scope = {
        accountId,
        organizationId: identity.organizationId,
        workspaceId: identity.workspaceId,
      };
      let pendingClose: Promise<void> | undefined;
      let pendingRetirement: Promise<void> | undefined;
      let detachTimer: ReturnType<typeof setTimeout> | undefined;
      let retiring = false;
      const writes = new Set<Promise<unknown>>();
      const rpc = routeDEntryAccountWorkbenchRpc(carrier);
      function trackWrite<T>(operation: Promise<T>) {
        writes.add(operation);
        const settled = () => writes.delete(operation);
        void operation.then(settled, settled);
        return operation;
      }
      function trackPresentationWrite<T>(write: () => Promise<T>) {
        const tracked = () => trackWrite(write());
        return input.withPresentationWrite
          ? input.withPresentationWrite(control.host, tracked)
          : tracked();
      }
      function dispose() {
        documentLifetime.dispose();
        carrier.revoked.removeEventListener('abort', revokeCarrier);
        clearTimeout(detachTimer);
        detachTimer = undefined;
        if (
          documents.delete(accountId) &&
          accountCarrierLost(revoked.reason) &&
          !lifetime.aborted
        ) {
          expired.set(accountId, {
            scope,
            personId: identity.personId,
            loginSessionId: context.sessionId,
            timer: setTimeout(() => expired.delete(accountId), graceMs).unref(),
          });
        }
        if (!pendingClose) {
          pendingClose = Promise.allSettled([...writes]).then(() =>
            carrier.close(),
          );
          joined.add(pendingClose);
          const closed = pendingClose;
          // Preserve a failed close as evidence for the owner shutdown.
          void closed.then(
            () => joined.delete(closed),
            () => {},
          );
        }
        return pendingClose;
      }
      const revoke = () => {
        void dispose().catch(() => {});
      };
      revoked.addEventListener('abort', revoke, { once: true });

      function retire() {
        if (pendingRetirement) return pendingRetirement;
        retiring = true;
        clearTimeout(detachTimer);
        detachTimer = undefined;
        documents.delete(accountId);
        pendingRetirement = Promise.allSettled([...writes]).then(async () => {
          documentStop.abort(denied());
          await dispose();
        });
        return pendingRetirement;
      }

      function setConnected(connected: boolean) {
        clearTimeout(detachTimer);
        detachTimer = undefined;
        // Keep the same authorized document during an ordinary native reconnect.
        // A failed bootstrap or a permanently disconnected tab cannot pin it.
        if (!connected && !revoked.aborted && !retiring)
          detachTimer = setTimeout(() => {
            // dispose tracks a failed close for the owner shutdown.
            void retire().catch(() => {});
          }, graceMs).unref();
      }

      async function assertCurrent(
        next: RequestContext,
        signal: AbortSignal,
        observe?: true,
        read?: (tx: BusinessTransaction, active: AbortSignal) => Promise<void>,
      ) {
        using activeLink = createLinkedAbortSignal([signal, revoked]);
        const active = activeLink.signal;
        active.throwIfAborted();
        if (
          retiring ||
          next.actor.type !== 'user' ||
          next.actor.id !== identity.personId ||
          next.sessionId !== context.sessionId ||
          next.organizationId !== scope.organizationId ||
          next.workspaceId !== scope.workspaceId
        )
          throw denied();
        const currentControl = async () => {
          try {
            return await runtime.runningControl(
              binding,
              active,
              control,
              observe,
            );
          } catch (error) {
            if (
              error instanceof AccountWorkbenchHostLost ||
              error instanceof DEntryNativeHostReplaced
            )
              documentStop.abort(error);
            throw error;
          }
        };
        let checked: typeof control | undefined;
        const checkCarrier = async (
          current: typeof control,
          checking: AbortSignal,
        ) => {
          if (
            !sameDEntryAccountHost(current.host, control.host) ||
            current.jobId !== control.jobId
          ) {
            const replaced = new DEntryNativeHostReplaced();
            documentStop.abort(replaced);
            throw replaced;
          }
          await carrier.assertCurrent(next, checking);
          checking.throwIfAborted();
          checked = current;
        };
        for (let retried = false; ; retried = true) {
          let bindingFailure: unknown;
          let publishAccess: (() => void) | undefined;
          const verifyBinding = async (
            transaction?: BusinessTransaction,
            checking = active,
          ) => {
            try {
              if (transaction)
                publishAccess =
                  await runtime.service.assertCurrentBindingInTransaction(
                    next,
                    binding,
                    checking,
                    transaction,
                  );
              else
                await PostgresPersonVmStore.withProofReadSignal(
                  binding.personId,
                  checking,
                  () =>
                    runtime.service.assertCurrentBinding(
                      next,
                      binding,
                      checking,
                    ),
                );
            } catch (error) {
              bindingFailure = error;
              throw error;
            }
            if (transaction) await read?.(transaction, checking);
          };
          try {
            if (runtime.checkWorkbenchRoute)
              await runtime.checkWorkbenchRoute(
                {
                  root: activeRoot ?? {
                    ...scope,
                    personId: identity.personId,
                    employeeInstanceId: identity.employeeInstanceId,
                    vmId: binding.vmId,
                  },
                  loginId: next.sessionId,
                  host: control.host,
                  jobId: control.jobId,
                },
                binding,
                active,
                checkCarrier,
                observe,
                verifyBinding,
              );
            else {
              await verifyBinding();
              await checkCarrier(await currentControl(), active);
            }
            active.throwIfAborted();
            publishAccess?.();
            break;
          } catch (error) {
            if (
              error instanceof AccountWorkbenchHostLost ||
              error instanceof DEntryNativeHostReplaced
            )
              documentStop.abort(error);
            active.throwIfAborted();
            if (
              error !== bindingFailure ||
              !(error instanceof PersonVmError) ||
              (error.code !== 'LEASE_CONFLICT' && error.code !== 'LEASE_LOST')
            )
              throw error;
            // The read has joined. Check the exact Host before retrying a
            // possibly ended VM lease.
            await currentControl();
            if (retried || error.code === 'LEASE_LOST') throw error;
          }
        }
        active.throwIfAborted();
        return checked;
      }

      let revision = 0;
      let selectionOrder = 0;
      let publishedRevision = 0;
      let publishedThreadIds = new Set<string>();
      const directoryReads = new Set<Promise<void>>();
      function reserveDirectoryRevision() {
        const gate = createAttemptWaitSignal();
        directoryReads.add(gate.settled);
        return {
          mark: ++revision,
          [Symbol.dispose]() {
            directoryReads.delete(gate.settled);
            gate.settle();
          },
        };
      }
      let activeSelection: DEntrySelectionInput = {
        workspaceId: initial.workspaceId,
        employeeInstanceId: initial.employeeInstanceId,
        ...('threadId' in initial && { threadId: initial.threadId }),
      };
      let activeRoot = root;
      // Workspace placement is fixed on this authenticated Guest. A change
      // of control lifetime or employee revision requires fresh enrollment.
      let enrollment = root && {
        employee: identity,
        nativeWorkspaceId: root.nativeWorkspaceId,
        lifetime: control.revoked,
      };
      let activeDraftThreadId: string | undefined;
      let creationSourceThread: string | undefined;
      function readDirectory(
        next: RequestContext,
        signal: AbortSignal,
        query?: { cursor?: string; nativeSessionIds?: readonly string[] },
        transaction?: BusinessTransaction,
      ) {
        return readDEntryAccountDirectory(
          next,
          activeSelection,
          binding.vmId,
          signal,
          {
            ...query,
            retainThreadId: query ? undefined : creationSourceThread,
            ...(activeSelection.threadId
              ? { allowArchivedAnchor: true }
              : { draftStartup: true }),
            activeDraftThreadId,
            transaction,
          },
        );
      }
      async function directory(
        next: RequestContext,
        signal: AbortSignal,
        query?: { cursor?: string; nativeSessionIds?: readonly string[] },
        reservedMark?: number,
      ) {
        // Only a fresh first page supersedes a directory / selection.
        using reserved =
          query || reservedMark !== undefined
            ? undefined
            : reserveDirectoryRevision();
        const mark = reservedMark ?? reserved?.mark ?? publishedRevision;
        const read = (active: AbortSignal, transaction?: BusinessTransaction) =>
          readDirectory(next, active, query, transaction);
        if (runtime.checkWorkbenchRoute) {
          let result:
            Awaited<ReturnType<typeof readDEntryAccountDirectory>> | undefined;
          await assertCurrent(next, signal, undefined, async (tx, active) => {
            result = await read(active, tx);
          });
          if (!result) throw denied();
          return { revision: mark, ...result };
        }
        await assertCurrent(next, signal);
        const result = await read(signal);
        await assertCurrent(next, signal);
        return { revision: mark, ...result };
      }
      async function prepareRoot(
        next: RequestContext,
        selection: DEntrySelectionInput,
        operationId: string | undefined,
        signal: AbortSignal,
        observer?: 'brand-media' | 'navigation',
        checked?: typeof control,
        measure?: (checkpoint: string) => void,
        draft?: true,
      ) {
        let target = selection;
        if (observer === 'brand-media' && !selection.threadId && !operationId) {
          const threadId = await findExistingDEntryAccountThread(
            next,
            selection,
            signal,
          );
          if (!threadId) throw new DataAccessError('not_found');
          target = { ...selection, threadId };
        }
        const readThread = () =>
          draft || activeDraftThreadId
            ? prepareDEntryAccountThread(
                next,
                target,
                operationId,
                signal,
                undefined,
                draft ? 'draft' : undefined,
                activeDraftThreadId,
              )
            : prepareDEntryAccountThread(next, target, operationId, signal);
        const { chosen, identity: employee } =
          observer && !operationId
            ? await observeAccountRead(signal, readThread)
            : await readThread();
        signal.throwIfAborted();
        measure?.('thread');
        const known = enrollment?.employee;
        const enrolled =
          checked?.revoked &&
          enrollment?.lifetime === checked.revoked &&
          known?.employeeInstanceId === employee.employeeInstanceId &&
          known.workspaceId === employee.workspaceId &&
          known.employeeRevision === employee.employeeRevision &&
          known.employeeVersionId === employee.employeeVersionId;
        if ((operationId || enrolled) && checked?.revoked && checked.sessions) {
          using scope = createLinkedAbortSignal([
            signal,
            revoked,
            checked.revoked,
          ]);
          const active = scope.signal;
          active.throwIfAborted();
          const nativeWorkspaceId =
            enrolled && enrollment
              ? enrollment.nativeWorkspaceId
              : checked.enrollEmployee
                ? await checked.enrollEmployee(next, employee, active)
                : await checked.employeeWorkspace(
                    employee.employeeInstanceId,
                    active,
                  );
          active.throwIfAborted();
          if (!nativeWorkspaceId) throw new DEntryNativeUnavailable();
          measure?.('enrollment');
          const address = {
            organizationId: employee.organizationId,
            personId: employee.personId,
            vmId: binding.vmId,
            workspaceId: employee.workspaceId,
            employeeInstanceId: employee.employeeInstanceId,
            threadId: chosen.threadId,
            nativeWorkspaceId,
          };
          // The native root authority rechecks the login, employee preset,
          // cutover and exact Host in SQL before creating or pinning the root.
          const sessions = checked.sessions;
          let nativeDraft: AccountNativeDraftCatalog | undefined;
          const stored = await createEmployeeSessionAuthority(
            draft && operationId
              ? {
                  ...sessions,
                  async create(args) {
                    const created = await sessions.create(args);
                    nativeDraft = created.nativeDraft;
                    return created;
                  },
                }
              : sessions,
            checked.host,
            true,
          ).open(
            next,
            binding,
            {
              ...address,
              cwd: '/work/employees/' + employee.employeeInstanceId,
            },
            active,
            undefined,
            undefined,
            'workbench',
          );
          active.throwIfAborted();
          measure?.('native-root');
          return {
            chosen,
            root: DEntryAccountWorkbenchRootSchema.parse({
              ...address,
              nativeSessionId: stored.nativeSessionId,
            }),
            nativeDraft,
            enrollment: {
              employee,
              nativeWorkspaceId,
              lifetime: checked.revoked,
            },
          };
        }
        const root = await runtime.openWorkbenchRoot(
          next,
          binding,
          employee,
          signal,
          observer ? true : undefined,
          'workbench',
        );
        return {
          chosen,
          root,
          nativeDraft: undefined,
          ...(checked?.revoked && {
            enrollment: {
              employee,
              nativeWorkspaceId: root.nativeWorkspaceId,
              lifetime: checked.revoked,
            },
          }),
        };
      }
      function selectPrepared(
        prepared: Awaited<ReturnType<typeof prepareRoot>>,
        mark = publishedRevision,
        retainThreadId?: string,
        draftThreadId?: string,
        admittedDirectory?: DEntryAccountDirectory,
      ) {
        if (prepared.chosen.threadId !== activeSelection.threadId)
          creationSourceThread = retainThreadId;
        activeSelection = prepared.chosen;
        activeRoot = prepared.root;
        activeDraftThreadId = draftThreadId;
        if (prepared.enrollment) enrollment = prepared.enrollment;
        if (admittedDirectory)
          carrier.setSelection?.(
            prepared.root,
            mark,
            draftThreadId,
            admittedDirectory,
          );
        else if (draftThreadId)
          carrier.setSelection?.(prepared.root, mark, draftThreadId);
        else carrier.setSelection?.(prepared.root, mark);
      }

      function notePublished(snapshot: DEntryAccountDirectory) {
        if (snapshot.revision <= publishedRevision) return;
        carrier.didPublishDirectory?.(snapshot);
        publishedRevision = snapshot.revision;
        publishedThreadIds = new Set(
          snapshot.workspace.sessions
            .filter((row) => !row.awaitingFirstPrompt)
            .map(({ id }) => id),
        );
      }

      async function archiveShortcut(
        next: RequestContext,
        envelope: string,
        signal: AbortSignal,
        changeSession: NonNullable<DEntryAccountDocument['changeSession']>,
      ) {
        const { method, rpcId, payload } = clientRequestSchema.parse(
          JSON.parse(envelope),
        );
        if (method !== 'workspace/archiveSession') throw denied();
        const { request } = archiveInput.parse(
          DEntryPageRpcRequestSchema.shape.payload.parse(payload).args,
        );
        const target = activeRoot;
        if (
          !target ||
          request.sessionId !== target.nativeSessionId ||
          next.actor.type !== 'user' ||
          next.actor.id !== target.personId ||
          next.organizationId !== target.organizationId ||
          next.workspaceId !== target.workspaceId
        )
          throw denied();
        const selection = {
          workspaceId: target.workspaceId,
          employeeInstanceId: target.employeeInstanceId,
          threadId: target.threadId,
        };
        const source = await readDEntrySessionPublicationSource(
          {
            organizationId: target.organizationId,
            workspaceId: target.workspaceId,
            personId: target.personId,
          },
          {
            employeeInstanceId: target.employeeInstanceId,
            threadId: target.threadId,
          },
          control.host.vmId,
        );
        if (
          !source ||
          source.employeeArchived ||
          source.nativeSessionId !== target.nativeSessionId ||
          source.nativeWorkspaceId !== target.nativeWorkspaceId
        )
          throw denied();
        const result = await changeSession(
          next,
          {
            accountId: scope.accountId,
            organizationId: scope.organizationId,
            selection,
            change: {
              archived: true,
              ...(request.stopActivity && { stopActivity: true }),
            },
          },
          signal,
        );
        if (result.state === 'employee_archived') throw denied();
        if (result.state === 'changed' && !result.session.archivedAt)
          throw denied();
        captureDEntryAccountPublicationSource(() => ({
          ...source,
          ...(result.state === 'changed' && {
            threadArchivedAt: result.session.archivedAt,
          }),
        }));
        signal.throwIfAborted();
        if (result.state === 'active')
          return Response.json({
            type: 'server-response',
            rpcId,
            result: {
              ok: false,
              error: {
                code: 'workspace/session-active',
                message: 'Session has active work.',
                details: { activity: result.activity },
              },
            },
          });
        // The native archive set is Host-wide. The account receives this
        // exact root's newly committed archive acknowledgement.
        const { archivedSessionIds } = archiveResult.parse({
          archivedSessionIds: [request.sessionId],
        });
        return encodeResult(
          rpcId,
          { archivedSessionIds: [...archivedSessionIds] },
          [],
        );
      }

      try {
        if (
          !sameDEntryAccountHost(carrier.host, control.host) ||
          carrier.jobId !== control.jobId
        )
          throw denied();
        const snapshot = await directory(context, caller);
        const document: DEntryAccountDocument = {
          diagnosticThreadId: () => activeRoot?.threadId ?? null,
          scope,
          personId: identity.personId,
          loginSessionId: context.sessionId,
          vmId: binding.vmId,
          revoked,
          setConnected,
          ...(input.trackBrowserPresence && {
            browserPresence: {
              assertEligible: assertDEntryAccountBrowserRelease,
              track: (connection, checking, proof) =>
                input.trackBrowserPresence!(
                  control.host,
                  connection,
                  checking,
                  proof,
                ),
            },
          }),
          retire,
          async assertCurrent(next, signal, observe, read) {
            await assertCurrent(next, signal, observe, read);
          },
          projectDirectory: directory,
          didPublishDirectory: notePublished,
          selectionChecksCurrent: true,
          async directory(next, signal, query) {
            using reserved = query ? undefined : reserveDirectoryRevision();
            const snapshot = await directory(
              next,
              signal,
              query,
              reserved?.mark,
            );
            signal.throwIfAborted();
            if (!query) notePublished(snapshot);
            else if (query.cursor)
              carrier.didPublishDirectory?.(snapshot, query.cursor);
            return snapshot;
          },
          async select(
            next,
            { selection, operationId, navigation, timingId, draft },
            signal,
            publish,
          ) {
            const order = ++selectionOrder;
            const began = performance.now();
            const measure = (checkpoint: string) => {
              if (timingId)
                console.info('[d-entry.action-timing]', {
                  timingId,
                  stage: 'owner-select',
                  checkpoint,
                  elapsedMs: Math.round(performance.now() - began),
                });
            };
            const observe = navigation ? true : undefined;
            const checked = await assertCurrent(next, signal, observe);
            measure('current-carrier');
            const prepared = await prepareRoot(
              next,
              selection,
              operationId,
              signal,
              navigation ? 'navigation' : undefined,
              runtime.checkWorkbenchRoute ? checked : undefined,
              measure,
              draft,
            );
            const draftThreadId =
              draft || activeDraftThreadId === prepared.chosen.threadId
                ? prepared.chosen.threadId
                : undefined;
            // Reserve before reading so a newer directory publication wins.
            using reserved = reserveDirectoryRevision();
            const { mark } = reserved;
            // Keep the source of a new conversation in first-page refreshes. The
            // browser can still be handing off the previous native view.
            const retainThreadId =
              prepared.chosen.threadId === activeSelection.threadId
                ? creationSourceThread
                : draft ||
                    (operationId &&
                      (!activeDraftThreadId ||
                        publishedThreadIds.has(activeDraftThreadId)))
                  ? activeSelection.threadId
                  : undefined;
            const read = (
              active: AbortSignal,
              transaction?: BusinessTransaction,
            ) =>
              readDEntryAccountDirectory(
                next,
                prepared.chosen,
                binding.vmId,
                active,
                {
                  transaction,
                  retainThreadId,
                  activeDraftThreadId: draftThreadId,
                  ...(transaction && { requireActiveAnchor: true }),
                },
              );
            let snapshot: Awaited<ReturnType<typeof read>> | undefined;
            if (runtime.checkWorkbenchRoute) {
              await assertCurrent(next, signal, observe, async (tx, active) => {
                snapshot = await read(active, tx);
              });
              if (!snapshot) throw denied();
            } else {
              snapshot = await read(signal);
              await assertCurrent(next, signal, observe);
            }
            if (
              !snapshot.roots.some(
                (root) =>
                  root.threadId === prepared.root.threadId &&
                  root.employeeInstanceId ===
                    prepared.root.employeeInstanceId &&
                  root.vmId === prepared.root.vmId &&
                  root.nativeSessionId === prepared.root.nativeSessionId &&
                  root.nativeWorkspaceId === prepared.root.nativeWorkspaceId,
              )
            )
              throw new DataAccessError('not_found');
            measure('directory');
            const receipt = {
              threadId: prepared.chosen.threadId,
              directory: { revision: mark, ...snapshot },
              ...(prepared.nativeDraft && {
                nativeDraft: prepared.nativeDraft,
              }),
            };
            const commit = () => {
              signal.throwIfAborted();
              if (retiring || order !== selectionOrder) throw denied();
              selectPrepared(
                prepared,
                mark,
                retainThreadId,
                draftThreadId,
                draft && operationId ? receipt.directory : undefined,
              );
            };
            if (publish) await publish(receipt, commit);
            else commit();
            notePublished(receipt.directory);
            return receipt;
          },
          async brandMediaBootstrap(
            next,
            { selection, calendar },
            signal,
            publish,
          ) {
            using activeLink = createLinkedAbortSignal([signal, revoked]);
            const active = activeLink.signal;
            const original = activeSelection;
            const focused =
              !!activeRoot &&
              selection.workspaceId === original.workspaceId &&
              selection.employeeInstanceId === original.employeeInstanceId &&
              (selection.threadId === undefined ||
                selection.threadId === original.threadId);
            const order = ++selectionOrder;
            function assertFocus() {
              active.throwIfAborted();
              if (
                retiring ||
                order !== selectionOrder ||
                original !== activeSelection
              )
                throw denied();
            }
            assertFocus();
            const prepared = focused
              ? undefined
              : await prepareRoot(
                  next,
                  selection,
                  undefined,
                  active,
                  'brand-media',
                ).catch(async (error: unknown) => {
                  if (accountNeedsPreparation(error))
                    await assertCurrent(next, active, true);
                  throw error;
                });
            const target = prepared?.root ?? activeRoot;
            if (!target) throw denied();
            await assertCurrent(next, active, true);
            captureDEntryAccountPublicationSource(() => ({
              employeeInstanceId: target.employeeInstanceId,
              threadId: target.threadId,
              nativeSessionId: target.nativeSessionId,
              nativeWorkspaceId: target.nativeWorkspaceId,
            }));
            let hostSnapshotConflict = false;
            await publishDEntryBrandMediaBootstrap(
              next,
              target,
              calendar,
              active,
              async (tx) => {
                assertFocus();
                await assertDEntryBrandMediaCutoverAdmission(tx);
                try {
                  await assertDEntryAccountHostReader(
                    tx,
                    control.host,
                    control.jobId,
                  );
                } catch (error) {
                  hostSnapshotConflict = Boolean(
                    error &&
                    typeof error === 'object' &&
                    'code' in error &&
                    error.code === '40001',
                  );
                  throw error;
                }
              },
              (view, assertFresh) => {
                assertFocus();
                publish(view, () => {
                  assertFocus();
                  assertFresh();
                  if (prepared) selectPrepared(prepared);
                });
              },
            ).catch(async (error: unknown) => {
              if (!hostSnapshotConflict) throw error;
              // The failed snapshot no longer holds any row locks. Distinguish
              // a replaced Host from a transient change on the same live job.
              await assertCurrent(next, active, true);
              throw new DEntryAccountHostLeaseBusy();
            });
          },
          changeSession(next, { selection, change }, signal) {
            if (retiring) throw denied();
            return trackPresentationWrite(
              async (): ReturnType<
                NonNullable<DEntryAccountDocument['changeSession']>
              > => {
                // assertCurrent proves identity, binding and the exact Host/job.
                // The metadata write still checks authority at dispatch and publication.
                const current = await assertCurrent(next, signal);
                if (!current?.history) throw new DEntryNativeUnavailable();
                const history = current.history;
                const session = () =>
                  authorizeSessionHistoryOwner(
                    next,
                    selection.workspaceId,
                    selection.threadId,
                  );
                using operationLink = createLinkedAbortSignal([
                  signal,
                  revoked,
                  ...(current.revoked ? [current.revoked] : []),
                ]);
                const active = operationLink.signal;
                let result;
                try {
                  if ('unavailable' in change) {
                    const before = await session();
                    if (
                      before.employeeInstanceId !==
                        selection.employeeInstanceId ||
                      before.visibility !== 'private'
                    )
                      throw denied();
                    await archiveUnavailableDEntryAccountSession(
                      next,
                      selection,
                      control.host,
                      current.jobId,
                      active,
                      async ({ rootNativeSessionId, nativeWorkspaceId }) => {
                        try {
                          await current.sessions.inspect(
                            rootNativeSessionId,
                            nativeWorkspaceId,
                            active,
                          );
                          return false;
                        } catch (error) {
                          if (error instanceof ApiSessionNotFound) return true;
                          throw error;
                        }
                      },
                    );
                    await assertCurrent(next, active);
                    return { state: 'changed', session: await session() };
                  }
                  result = await writeDEntryAccountSessionMetadata(
                    next,
                    selection,
                    control.host,
                    change,
                    active,
                    async (id, active, beforeNativeWrite) => {
                      if ('title' in change) {
                        // An explicit rename pins even an identical automatic title.
                        return history.rename(
                          id,
                          change.title,
                          active,
                          beforeNativeWrite,
                        );
                      }
                      try {
                        return await history.archive(
                          id,
                          change.archived,
                          'stopActivity' in change && !!change.stopActivity,
                          active,
                          beforeNativeWrite,
                        );
                      } catch (error) {
                        const fault =
                          nativeSessionActiveFailure.safeParse(error);
                        if (
                          change.archived &&
                          !change.stopActivity &&
                          fault.success
                        )
                          return { activity: fault.data.details.activity };
                        throw error;
                      }
                    },
                    current.jobId,
                  );
                } catch (error) {
                  if (
                    'archived' in change &&
                    error instanceof EmployeeInstanceError &&
                    error.code === 'instance_archived'
                  )
                    return { state: 'employee_archived' };
                  throw error;
                }
                await assertCurrent(next, signal);
                return result
                  ? { state: 'active', activity: result.activity }
                  : { state: 'changed', session: await session() };
              },
            );
          },
          rpc(next, request, signal, receiptDeadline) {
            if (request.endpoint === 'workspace/archiveSession')
              return trackWrite(
                archiveShortcut(
                  next,
                  request.envelope,
                  signal,
                  document.changeSession!,
                ),
              );
            if (!joinsAccountPresentationWrite(request))
              return rpc(next, request, signal, receiptDeadline);
            if (retiring) throw denied();
            return trackPresentationWrite(() => rpc(next, request, signal));
          },
          ...(carrier.task.steerQueued && {
            steerQueued(next, input, signal) {
              if (retiring) throw denied();
              const operation = (async () => {
                await assertCurrent(next, signal);
                return carrier.task.steerQueued!(
                  next,
                  input.taskId,
                  input.threadId,
                  signal,
                );
              })();
              return trackWrite(operation);
            },
          }),
          ...(carrier.delegationStatus && {
            delegationStatus: carrier.delegationStatus,
          }),
          async delegationTeam(next, threadId, signal, deliver) {
            if (carrier.delegationTeam)
              return carrier.delegationTeam(next, threadId, signal, deliver);
            return readDEntryDelegationTeam(
              next,
              control.host,
              threadId,
              signal,
              deliver
                ? {
                    write: (team, _roots, assertLive) =>
                      deliver(team, assertLive),
                  }
                : undefined,
            );
          },
          ...(carrier.uploadAttachment && {
            uploadAttachment: carrier.uploadAttachment,
          }),
          bundle: (request, active) => carrier.bundle(request, active),
          async mux(request) {
            const publishDirectory = AsyncResource.bind(async () => {
              using reserved = reserveDirectoryRevision();
              let projected:
                Awaited<ReturnType<typeof readDirectory>> | undefined;
              const current = await request.current(
                request.signal,
                { observe: true },
                async (next, tx, active) => {
                  projected = await readDirectory(next, active, undefined, tx);
                },
              );
              const snapshot = projected
                ? { revision: reserved.mark, ...projected }
                : await awaitAccountAuthorityRead(request.signal, (reading) =>
                    directory(current, reading, undefined, reserved.mark),
                  );
              const published = await request.publish(snapshot);
              if (published !== null) notePublished(published ?? snapshot);
            });
            const unsubscribe = await subscribeDEntryEmployeeArchive(
              identity,
              async () => {},
              request.signal,
              publishDirectory,
              publishDirectory,
            );
            const publishTaskStatus = AsyncResource.bind(async () => {
              const reserved = revision;
              // A reserved revision is not ready for incremental refresh
              // until its full directory has finished reading.
              await awaitAccountAuthorityRead(request.signal, (reading) =>
                waitForDEntryAccountRead(Promise.all(directoryReads), reading),
              );
              if (revision !== reserved) return true;
              const mark = publishedRevision;
              const roots = carrier.publishedDirectoryRootIds?.();
              if (!roots) {
                await publishDirectory();
                return false;
              }
              if (!roots.length) return false;
              const current = await request.current(request.signal, {
                observe: true,
              });
              for (let start = 0; start < roots.length; start += 200) {
                if (revision !== reserved || publishedRevision !== mark)
                  return true;
                const nativeSessionIds = roots.slice(start, start + 200);
                const snapshot = await awaitAccountAuthorityRead(
                  request.signal,
                  (reading) =>
                    directory(current, reading, { nativeSessionIds }),
                );
                if (
                  revision !== reserved ||
                  publishedRevision !== mark ||
                  snapshot.revision !== mark
                )
                  return true;
                await request.publish({
                  ...snapshot,
                  taskStatusFor: nativeSessionIds,
                });
              }
              return revision !== reserved || publishedRevision !== mark;
            });
            // A task wake refreshes the granted roots without replacing a
            // paginated directory or changing the active cursor.
            let directoryReady = false;
            let refreshAgain = false;
            let discoverNewThread = false;
            let refreshing: Promise<void> | undefined;
            const refresh = () => {
              refreshAgain = true;
              if (!directoryReady || refreshing || request.signal.aborted)
                return;
              refreshing = Promise.resolve()
                .then(async () => {
                  while (refreshAgain && !request.signal.aborted) {
                    refreshAgain = false;
                    // A newer directory or selection invalidated this read.
                    // Recover the same wake on its current grants and revision.
                    if (discoverNewThread) {
                      discoverNewThread = false;
                      await publishDirectory();
                    } else {
                      discoverNewThread = false;
                      if (await publishTaskStatus()) refreshAgain = true;
                    }
                  }
                })
                .catch(() => {
                  if (!request.signal.aborted)
                    console.warn(
                      '[d-entry-workbench] task directory refresh failed',
                    );
                })
                .finally(() => {
                  refreshing = undefined;
                  if (refreshAgain) refresh();
                });
            };
            const stopTasks = subscribeDEntryTaskWakeups(identity.personId, {
              receive({ kind, acceptedThreadId }) {
                // An A4 ACK can publish a draft after the user has switched
                // away. The wake is a lookup hint; the full directory
                // still checks the current release and ownership.
                if (
                  acceptedThreadId &&
                  !publishedThreadIds.has(acceptedThreadId)
                )
                  discoverNewThread = true;
                if (
                  kind === 'receipt' ||
                  kind === 'ready' ||
                  kind === 'settled'
                )
                  refresh();
              },
              rescan: refresh,
            });
            try {
              // A change between the upgrade snapshot and LISTEN is covered
              // by the first read after the subscription is live.
              await publishDirectory();
              directoryReady = true;
              if (refreshAgain) refresh();
              await carrier.mux(request);
            } finally {
              await stopTasks();
              await refreshing;
              await unsubscribe();
            }
          },
        };
        caller.throwIfAborted();
        revoked.throwIfAborted();
        documents.set(accountId, document);
        setConnected(false);
        return {
          accountId,
          vmId: binding.vmId,
          initial,
          profile: carrier.profile,
          directory: snapshot,
        };
      } catch (error) {
        documentStop.abort();
        await dispose();
        throw error;
      }
    },
    lookup(id) {
      if (lifetime.aborted) throw new DEntryNativeUnavailable();
      return documents.get(id);
    },
    expired: (id) => expired.get(id),
  };

  return Object.assign(owner, {
    async close() {
      shutdown();
      input.lifetime.removeEventListener('abort', shutdown);
      try {
        const results = await Promise.allSettled([...joined]);
        const errors = results.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : [],
        );
        if (errors.length)
          throw new AggregateError(errors, 'Account workbench shutdown failed');
      } finally {
        for (const attempt of setups.values()) attempt.settle();
        for (const attempt of preparations.values()) attempt.settle();
        setups.clear();
        preparations.clear();
        for (const { timer } of expired.values()) clearTimeout(timer);
        expired.clear();
      }
    },
  });
}
