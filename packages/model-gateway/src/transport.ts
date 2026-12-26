import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
  type LinkedAbortSignal,
} from '@allrice/person-vm';
import {
  DEEPSEEK_CHAT_URL,
  DEEPSEEK_RESPONSES_URL,
  prepareDeepSeekChatRequest,
} from './deepseek-api.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import type { Sql } from 'postgres';
import { addAbortListener } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { ModelGatewayError } from './contract.ts';
import { isModelConnectionClosed } from './connection-read.ts';
import type {
  ModelCallBinding,
  ModelGatewayStore,
  GatewayProvider,
  ModelDispatchAuthority,
  ModelDispatchRetryBudget,
  ModelFirstWriteProof,
  ModelFirstWriteProofReason,
  ModelGatewayAuthority,
  ModelAttemptReceipt,
  ModelPredispatchFailure,
} from './contract.ts';
import { unknownUsage, WireUsageObserver } from './usage.ts';
import {
  installNativeCloseObserver,
  observeNativeClose,
} from './native-close.ts';
import {
  OPENAI_RESPONSES_URL,
  prepareOpenAiResponsesRequest,
  projectOpenAiResponsesSse,
  readModelJsonRequest,
  replaceModelJsonRequest,
} from './openai-responses.ts';
import {
  createOwnedModelTransport,
  observeOwnedFirstWrite,
} from './owned-transport.ts';

type Fetch = typeof globalThis.fetch;
const gatewayTiming = channel('allrice:model-gateway:timing');

export function measureGatewayStage<T>(
  nativeCallId: string,
  stage: string,
  work: () => Promise<T>,
): Promise<T> {
  return gatewayTiming.hasSubscribers ? measure() : work();

  async function measure() {
    const started = performance.now();
    let ok = false;
    try {
      const value = await work();
      ok = true;
      return value;
    } finally {
      gatewayTiming.publish({
        nativeCallId,
        stage,
        durationMs: performance.now() - started,
        ok,
      });
    }
  }
}

function codexBearerDeadline(request: Request) {
  const token = request.headers
    .get('authorization')
    ?.match(/^Bearer (\S+)$/i)?.[1];
  const parts = token?.split('.');
  if (parts?.length !== 3 || !parts[1]) return;
  let expiry: unknown;
  try {
    expiry = (
      JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
        exp?: unknown;
      }
    ).exp;
  } catch {
    throw new ModelGatewayError('AUTHORIZATION_DENIED');
  }
  if (expiry === undefined) return;
  if (typeof expiry !== 'number' || !Number.isSafeInteger(expiry))
    throw new ModelGatewayError('AUTHORIZATION_DENIED');
  return () => {
    if (expiry * 1000 <= Date.now())
      throw new ModelGatewayError('AUTHORIZATION_DENIED');
  };
}
async function waitForWire<T>(
  observed: Promise<T>,
  signal: AbortSignal,
  sending?: Promise<Response>,
) {
  if (signal.aborted) {
    // The observation can reject synchronously with the signal.
    void observed.catch(() => {});
    signal.throwIfAborted();
  }
  let rejectStopped!: (reason: unknown) => void;
  const stopped = new Promise<never>((_, reject) => {
    rejectStopped = reject;
  });
  const abort = addAbortListener(signal, () => rejectStopped(signal.reason));
  try {
    const value = await Promise.race([
      observed,
      stopped,
      ...(sending
        ? [
            sending.then(() => {
              throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
            }),
          ]
        : []),
    ]);
    signal.throwIfAborted();
    return value;
  } finally {
    abort[Symbol.dispose]();
  }
}
type FetchScope = {
  authTransaction<T>(operation: () => Promise<T>): Promise<T>;
  fetch(
    original: Fetch,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response>;
};
const scopes = new AsyncLocalStorage<FetchScope>();
const authTransactions = new AsyncLocalStorage<symbol>();
const dispatchRetryBudgets = new AsyncLocalStorage<
  (budget: ModelDispatchRetryBudget) => void
>();

export function registerModelDispatchRetryBudget(
  budget: ModelDispatchRetryBudget,
) {
  dispatchRetryBudgets.getStore()?.(budget);
}
let users = 0;
let original: Fetch;
let wrapper: Fetch;
let deactivate: () => void;

/** The host credential owner wraps its existing public modify/modifyRecord
 * operation, including durable persistence. No credential enters the gateway.
 * Native refresh may outlive its canceled caller; the gateway must await that
 * whole transaction before detaching its meter or disposing the host loader. */
export function withGatewayAuthTransaction<T>(
  operation: () => Promise<T>,
): Promise<T> {
  const scope = scopes.getStore();
  return scope ? scope.authTransaction(operation) : operation();
}

/** Explicitly installed by an opt-in host gateway, never at module import.
 * Shared scopes allow multiple gateway instances without stacking meters. */
export function installScopedFetch(): () => void {
  if (users++ === 0) {
    original = globalThis.fetch;
    const fallback = original;
    const disposeCloseObserver = installNativeCloseObserver();
    let enabled = true;
    deactivate = () => {
      enabled = false;
      disposeCloseObserver();
    };
    wrapper = (input, init) => {
      const scope = enabled ? scopes.getStore() : undefined;
      return scope ? scope.fetch(fallback, input, init) : fallback(input, init);
    };
    globalThis.fetch = wrapper;
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (--users === 0) {
      deactivate();
      if (globalThis.fetch === wrapper) globalThis.fetch = original;
    }
  };
}

/** One bounded native provider POST, with its own actual dispatcher lifetime.
 * A returned outcome certifies join; rejection means the caller cannot release
 * a durable reservation on the assumption that the socket is gone. */
export async function runWithOwnedNativeFetch<T>(
  endpoint: URL,
  maxBytes: number,
  signal: AbortSignal,
  operation: () => Promise<T>,
  withRequestWrite?: (
    signal: AbortSignal,
    write: (signal: AbortSignal) => Promise<void>,
  ) => Promise<void>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  const owner = createOwnedModelTransport(randomUUID(), 1);
  const release = installScopedFetch();
  let closed = false;
  let pending: Promise<Response> | undefined;
  let requestLifetime: LinkedAbortSignal | undefined;
  const scope: FetchScope = {
    async authTransaction() {
      throw new ModelGatewayError('AUTH_TRANSACTION_REQUIRED');
    },
    async fetch(nativeFetch, input, init) {
      if (closed || pending) throw new ModelGatewayError('ADMISSION_CLOSED');
      const request = new Request(input, { ...init, redirect: 'error' });
      const body = request.body;
      if (request.method !== 'POST' || request.url !== endpoint.href || !body)
        throw new ModelGatewayError('UNCLASSIFIED_UPSTREAM');
      const stop = withRequestWrite ? new AbortController() : undefined;
      requestLifetime = createLinkedAbortSignal(
        stop ? [signal, request.signal, stop.signal] : [signal, request.signal],
      );
      const active = requestLifetime.signal;
      active.throwIfAborted();
      pending = (async () => {
        const dispatch: RequestInit & { duplex: 'half' } = {
          signal: active,
          body,
          duplex: 'half',
        };
        const response = withRequestWrite
          ? await fetchWithRequestWrite(
              (guarded, signal) =>
                owner.fetchOwned(nativeFetch, request, {
                  ...dispatch,
                  signal,
                  body: guarded,
                }),
              body,
              active,
              withRequestWrite,
              stop!,
            )
          : await owner.fetchOwned(nativeFetch, request, dispatch);
        if (!response.body) return response;
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
          for (;;) {
            active.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > maxBytes)
              throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
            chunks.push(value);
          }
        } finally {
          reader.releaseLock();
        }
        return new Response(Buffer.concat(chunks), {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      })();
      return pending;
    },
  };
  try {
    return { ok: true, value: await scopes.run(scope, operation) };
  } catch (error) {
    return { ok: false, error };
  } finally {
    closed = true;
    try {
      await owner.close();
      await pending?.catch(() => {});
    } finally {
      requestLifetime?.dispose();
      release();
    }
  }
}

async function fetchWithRequestWrite(
  send: (
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
  ) => Promise<Response>,
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  withWrite: (
    signal: AbortSignal,
    write: (signal: AbortSignal) => Promise<void>,
  ) => Promise<void>,
  stop: AbortController,
) {
  const active = signal;
  let releaseBody!: () => void;
  const ready = new Promise<void>((resolve) => {
    releaseBody = resolve;
  });
  let writing: LinkedAbortSignal | undefined;
  const wire = observeNativeClose(() => {
    if (!writing) throw new ModelGatewayError('AUTHORIZATION_DENIED');
    writing.signal.throwIfAborted();
  }, true);
  const guarded = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk, controller) {
        await waitForWire(ready, active);
        controller.enqueue(chunk);
      },
    }),
    { signal: active },
  );
  const sending = wire.run(() => send(guarded, active));
  void sending.catch(() => {});
  const stopWrites = async (error: unknown) => {
    stop.abort(error);
    await wire.abortRequestWrites();
  };
  try {
    await waitForWire(wire.headersReady, active, sending);
    await withWrite(active, async (proof) => {
      if (writing) throw new ModelGatewayError('AUTHORIZATION_DENIED');
      writing = createLinkedAbortSignal([proof, active], { timeoutMs: 3_000 });
      releaseBody();
      try {
        await waitForWire(wire.bodyCompleted, writing.signal, sending);
      } catch (error) {
        // The authorization transaction stays held until a failed write joins.
        await stopWrites(error);
        throw error;
      }
    });
    if (!writing) throw new ModelGatewayError('AUTHORIZATION_DENIED');
    return await sending;
  } catch (error) {
    await stopWrites(error);
    throw error;
  } finally {
    writing?.dispose();
  }
}

type FirstWriteStage =
  | 'pre-connect-observation'
  | 'body-read'
  | 'socket-connect'
  | 'headers-ready'
  | 'authority'
  | 'enqueue'
  | 'write-join';
type FirstWriteTrace = {
  stage: FirstWriteStage;
  preparationEntered: boolean;
  enqueued: boolean;
  proof?: ReturnType<ModelFirstWriteProof>;
  retry?: {
    count: number;
    error: unknown;
    proof?: ReturnType<ModelFirstWriteProof>;
  };
  timing: Partial<
    Record<
      | 'proofWaitMs'
      | 'poolWaitMs'
      | 'pinMs'
      | 'preparationMs'
      | 'dispatchLockMs'
      | 'enqueueMs'
      | 'wroteBodyMs',
      number
    >
  >;
  cleanup: { stage: 'body-read' | 'write-join'; error: unknown }[];
  owned?: ReturnType<typeof observeOwnedFirstWrite>;
  writeJoinFailed?: true;
};
export type ModelFirstWriteFailure = Omit<
  FirstWriteTrace,
  'owned' | 'writeJoinFailed'
> & {
  attemptId: string;
  wroteBody: boolean;
  mayHaveDispatched: boolean;
  cancellation?: unknown;
  wireRefusal?: unknown;
};

type PreparationCheckpoint = NonNullable<
  Parameters<NonNullable<ModelGatewayAuthority['withFirstWritePreparation']>>[3]
>;

class FirstWriteProofUnavailable extends Error {
  readonly code: string;

  constructor(reason: ModelFirstWriteProofReason) {
    const code = {
      proof_pending: 'D_ENTRY_FOLLOW_AUTHORITY_PENDING',
      proof_expired: 'D_ENTRY_FOLLOW_AUTHORITY_EXPIRED',
      proof_changed: 'D_ENTRY_FOLLOW_AUTHORITY_CHANGED',
    }[reason];
    super(code);
    this.code = code;
  }
}

// Match the account authority read budget, across all proof-only retries of
// this one metered attempt. A short-lived proof can repeatedly outlast only
// part of preparation even when both operations are succeeding.
const firstWriteProofRecoveryMs = 5_000;

export function createMeteredTransport(options: {
  binding: ModelCallBinding;
  callId: string;
  ownerId: string;
  store: ModelGatewayStore;
  provider: GatewayProvider;
  requireCompleteBody?: boolean;
  visualInput?: boolean;
  signal: AbortSignal;
  assertCurrent(signal: AbortSignal): Promise<void>;
  withFirstWritePreparation?(
    signal: AbortSignal,
    send: () => Promise<void>,
    checkpoint: PreparationCheckpoint,
  ): Promise<void>;
  withScheduledDispatch?(
    signal: AbortSignal,
    dispatch: (
      signal: AbortSignal,
      assertScheduledCurrent?: () => void,
    ) => Promise<void>,
    transaction?: Sql,
  ): Promise<void>;
  withGoalFirstWrite?(
    signal: AbortSignal,
    dispatch: (
      signal: AbortSignal,
      transaction: Sql,
      assertLoginCurrent: () => void,
    ) => Promise<void>,
  ): Promise<void>;
  withContextCurrent?(
    signal: AbortSignal,
    authority: ModelDispatchAuthority | void,
    dispatch: (
      transaction?: Sql,
      assertLoginCurrent?: () => void,
      transactionSignal?: AbortSignal,
    ) => Promise<void>,
    transaction?: Sql,
  ): Promise<void>;
  onPredispatchFailure?: ModelPredispatchFailure;
  onFirstWriteFailure?(error: unknown, evidence: ModelFirstWriteFailure): void;
  onFirstWriteRecovery?(evidence: ModelFirstWriteFailure): void;
  observeModelDelivery?(signal: AbortSignal): Promise<void>;
  firstWriteProof?(signal: AbortSignal): Promise<ModelFirstWriteProof>;
  canDispatchModel?(): boolean;
  reuseModelDeliveryObservation?: boolean;
  waitForModelDelivery?: boolean;
  retryModelDelivery?(error: unknown): boolean | ModelDispatchRetryBudget;
  activate(): Promise<void>;
}) {
  const controller = new AbortController();
  const lifetime = createLinkedAbortSignal([options.signal, controller.signal]);
  const signal = lifetime.signal;
  const pending = new Set<Promise<void>>();
  const cancellations = new Set<() => Promise<void>>();
  const activeAuth = new Set<symbol>();
  let ledgerFailure: unknown;
  let closureKnown = true;
  let stopped = false;
  let hasStartedAttempt = false;
  let preparedReasoning: { effort: string | undefined } | undefined;
  const unsentFailures = new Map<
    string,
    { stage: FirstWriteStage; error: unknown }
  >();
  const scope: FetchScope = {
    async authTransaction(operation) {
      if (stopped) throw new ModelGatewayError('ADMISSION_CLOSED');
      signal.throwIfAborted();
      const token = Symbol();
      activeAuth.add(token);
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      pending.add(done);
      try {
        // Own the complete credential mutation before acquiring its native
        // writer lock or starting refresh. Keep its independent signal intact.
        await options.activate();
        signal.throwIfAborted();
        return await authTransactions.run(token, operation);
      } finally {
        activeAuth.delete(token);
        pending.delete(done);
        resolveDone();
      }
    },
    async fetch(nativeFetch, input, init) {
      const classification = options.provider.classify(input, init);
      if (!classification) throw new ModelGatewayError('UNCLASSIFIED_UPSTREAM');
      const refreshing = classification.kind === 'auth-refresh';
      if (refreshing) {
        const token = authTransactions.getStore();
        if (!token || !activeAuth.has(token))
          throw new ModelGatewayError('AUTH_TRANSACTION_REQUIRED');
      } else {
        if (stopped) throw new ModelGatewayError('ADMISSION_CLOSED');
        signal.throwIfAborted();
      }
      const incoming =
        init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();
      if (method === 'GET' || method === 'HEAD')
        throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
      // pi-ai supplies its own independent 15s timeout after refresh starts.
      // Never merge model/client/revocation/close cancellation into it.
      const callerLifetime =
        !refreshing && incoming
          ? createLinkedAbortSignal([signal, incoming])
          : undefined;
      const callerSignal = refreshing
        ? (incoming ??
          AbortSignal.abort(new ModelGatewayError('AUTH_TRANSACTION_REQUIRED')))
        : (callerLifetime?.signal ?? signal);
      const contextStop =
        !refreshing && options.withContextCurrent
          ? new AbortController()
          : undefined;
      const requestLifetime = contextStop
        ? createLinkedAbortSignal([callerSignal, contextStop.signal])
        : undefined;
      const requestSignal = requestLifetime?.signal ?? callerSignal;
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      pending.add(done);
      const attempt = {
        id: randomUUID(),
        callId: options.callId,
        ownerId: options.ownerId,
        personId: options.binding.vm.personId,
        ...classification,
      };
      const observer = new WireUsageObserver(
        classification.protocol,
        classification.kind === 'model' &&
          options.binding.provider === 'openai' &&
          options.binding.native.attemptKind === 'assistant' &&
          !options.binding.native.brandMediaAi &&
          options.provider.hostedWebSearch?.provider ===
            options.binding.provider &&
          options.provider.hostedWebSearch.model === options.binding.model,
      );
      const modelWrite = classification.kind === 'model';
      const observedDispatch =
        modelWrite &&
        contextStop !== undefined &&
        options.reuseModelDeliveryObservation === true;
      const goalWrite = modelWrite && options.binding.native.goal !== undefined;
      const proofPending = new FirstWriteProofUnavailable('proof_pending');
      let assertFirstPayload: (() => void) | undefined;
      let wireRefusal: { error: unknown } | undefined;
      let wireProofPending = false;
      let wireMayHaveQueued = false;
      let firstWrite: FirstWriteTrace | undefined;
      const observeWire = () =>
        observeNativeClose(
          modelWrite && contextStop
            ? () => {
                try {
                  requestSignal.throwIfAborted();
                  if (!assertFirstPayload)
                    throw new ModelGatewayError('AUTHORIZATION_DENIED');
                  assertFirstPayload();
                } catch (error) {
                  if (!wireRefusal) {
                    wireRefusal = { error };
                    wireProofPending =
                      error instanceof FirstWriteProofUnavailable;
                  }
                  if (firstWrite && !nativeClose.wroteBody)
                    firstWrite.stage = 'authority';
                  throw error;
                }
                // Even corked headers can enter the socket's write queue.
                wireMayHaveQueued = true;
              }
            : undefined,
          modelWrite && options.requireCompleteBody,
        );
      let nativeClose = observeWire();
      const confirmedClose = async () =>
        (await nativeClose.confirmed()) ||
        (!refreshing &&
          (await options.provider.confirmTransportClosed?.()) === true);
      let started = false;
      let dispatched = false;
      let transportJoined = false;
      let status: number | null = null;
      const writeEvidence = (
        trace: FirstWriteTrace,
      ): ModelFirstWriteFailure => ({
        stage: trace.stage,
        preparationEntered: trace.preparationEntered,
        enqueued: trace.enqueued,
        proof: trace.proof,
        retry: trace.retry,
        timing: trace.timing,
        cleanup: trace.cleanup,
        attemptId: attempt.id,
        wroteBody: nativeClose.wroteBody,
        mayHaveDispatched:
          dispatched || nativeClose.mayHaveDispatched || wireMayHaveQueued,
        ...(wireRefusal && { wireRefusal: wireRefusal.error }),
        ...(requestSignal.aborted && { cancellation: requestSignal.reason }),
      });
      let completed: Promise<void> | undefined;
      let forwardReconnectAbort: Disposable | undefined;
      let wireLifetime: LinkedAbortSignal | undefined;
      let proofRecovery: LinkedAbortSignal | undefined;
      const finish = (outcome: ModelAttemptReceipt['outcome']) =>
        (completed ??= (async () => {
          try {
            if (started)
              await options.store.finishAttempt({
                ...attempt,
                dispatchObserved: dispatched,
                httpStatus: status,
                terminal: observer.terminal,
                terminalReason: observer.terminalReason,
                ...(observer.hostedWebSearchCallsObserved !== undefined && {
                  hostedWebSearchCallsObserved:
                    observer.hostedWebSearchCallsObserved,
                }),
                outcome,
                usage:
                  classification.kind === 'model'
                    ? observer.usage
                    : unknownUsage(),
              });
          } catch (error) {
            ledgerFailure ??= error;
            throw error;
          } finally {
            forwardReconnectAbort?.[Symbol.dispose]();
            nativeClose.dispose();
            wireLifetime?.dispose();
            requestLifetime?.dispose();
            callerLifetime?.dispose();
            pending.delete(done);
            resolveDone();
          }
        })());
      let dispatchPhase: NonNullable<
        Parameters<ModelPredispatchFailure>[2]
      >['phase'];
      let registrationStage: Parameters<ModelPredispatchFailure>[0] =
        'watch-capacity';
      const measure = <T>(stage: string, work: () => Promise<T>) =>
        measureGatewayStage(options.binding.native.callId, stage, work);
      try {
        // Listen first, then atomically try admission: a release between those
        // operations is remembered, so a waiter cannot lose its wakeup.
        const watch =
          classification.kind === 'model'
            ? await measure('capacity-listen', () =>
                options.store.watchCapacity(attempt.personId, requestSignal),
              )
            : null;
        try {
          for (;;) {
            registrationStage = 'attempt-authorization';
            requestSignal.throwIfAborted();
            if (!refreshing)
              await measure('attempt-authorization', () =>
                options.assertCurrent(requestSignal),
              );
            registrationStage = 'register-attempt';
            if (
              await measure('register-attempt', () =>
                options.store.tryStartAttempt(attempt),
              )
            ) {
              started = true;
              hasStartedAttempt = true;
              break;
            }
            if (!watch) throw new ModelGatewayError('LEDGER_UNAVAILABLE');
            registrationStage = 'watch-capacity';
            // Real capacity waiting already follows native preparation. Keep
            // this waiter revocable without timing preparation itself.
            if (!refreshing)
              await options.observeModelDelivery?.(requestSignal);
            await measure('capacity-wait', () => watch.wait());
          }
        } finally {
          await watch?.close();
        }
        registrationStage = 'dispatch-authorization';
        dispatchPhase = 'post-intent';
        // The owned model path checks live authority after activation and
        // still holds the grant through the first write. Its admission owns
        // activation itself, so a second read between these checkpoints adds
        // no proof to the provider write.
        if (!refreshing && !observedDispatch)
          await measure('post-intent-authorization', () =>
            options.assertCurrent(requestSignal),
          );
        requestSignal.throwIfAborted();
        // A pre-freeze 8-slot waiter remains queued until its first actual
        // transport. The activation owns the entire request and final drain.
        dispatchPhase = 'activate';
        await measure('activate', () => options.activate());
        dispatchPhase = 'post-activate';
        if (!refreshing)
          await measure('post-activate-authorization', () =>
            options.assertCurrent(requestSignal),
          );
        requestSignal.throwIfAborted();
        // Construct only after admission and durable intent. A replayable body
        // (including null) lets native Fetch resend 421 inside one call. Send the
        // prepared Request as a one-shot stream, without tee.
        dispatchPhase = 'prepare-request';
        const requestInit: RequestInit & { duplex: 'half' } = {
          ...init,
          signal: requestSignal,
          redirect: 'manual',
          duplex: 'half',
        };
        let request = new Request(input, requestInit);
        const approved = options.provider.hostedWebSearch;
        const publicResponses =
          ((options.binding.provider === 'openai' &&
            request.url === OPENAI_RESPONSES_URL) ||
            (options.binding.provider === 'deepseek' &&
              request.url === DEEPSEEK_RESPONSES_URL)) &&
          request.method === 'POST' &&
          classification.kind === 'model' &&
          classification.protocol === 'openai-responses';
        const requireCloseProof =
          publicResponses || options.provider.requireTransportProof;
        const managedHostedSearch =
          publicResponses &&
          approved?.provider === options.binding.provider &&
          approved.model === options.binding.model;
        const hostedSearch =
          managedHostedSearch &&
          options.binding.native.attemptKind === 'assistant' &&
          !options.binding.native.brandMediaAi;
        if (publicResponses)
          request = await prepareOpenAiResponsesRequest(
            request,
            options.binding.model,
            hostedSearch,
            options.binding.provider === 'deepseek',
            managedHostedSearch,
            options.visualInput,
            preparedReasoning?.effort,
          );
        else if (
          options.binding.provider === 'deepseek' &&
          request.url === DEEPSEEK_CHAT_URL &&
          options.binding.accountModelSelection?.credentialRevision ===
            undefined &&
          classification.protocol === 'openai-chat-completions'
        )
          request = await prepareDeepSeekChatRequest(
            request,
            options.binding.model,
            options.visualInput,
          );
        else if (classification.kind === 'model' && request.body) {
          if (classification.protocol === 'opaque')
            throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
          const body = await readModelJsonRequest(
            request,
            options.binding.provider === 'openai-codex' &&
              classification.protocol === 'openai-responses',
          );
          if (
            classification.protocol === 'anthropic-messages' &&
            Object.hasOwn(body, 'thread')
          )
            throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
          if (
            options.binding.accountModelSelection?.credentialRevision !==
              undefined &&
            classification.protocol !== 'google-generate-content' &&
            (body.model !== options.binding.model || body.stream !== true)
          )
            throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
          request = await replaceModelJsonRequest(
            request,
            body,
            classification.protocol,
            options.visualInput,
          );
        }
        const dispatchInit: RequestInit & { duplex: 'half' } = {
          body:
            request.body ??
            new ReadableStream({
              start(value) {
                value.close();
              },
            }),
          duplex: 'half',
        };
        dispatchPhase = 'credential';
        const authority = options.provider.assertDispatchCurrent
          ? await measure('credential-authorization', () =>
              options.provider.assertDispatchCurrent!(requestSignal),
            )
          : undefined;
        const assertProviderCredential =
          modelWrite && options.binding.provider === 'openai-codex'
            ? codexBearerDeadline(request)
            : undefined;
        const trace: FirstWriteTrace = (firstWrite = {
          stage: 'pre-connect-observation',
          preparationEntered: false,
          enqueued: false,
          timing: {},
          cleanup: [],
        });
        const addTime = (
          phase: keyof FirstWriteTrace['timing'],
          start: number,
        ) => {
          trace.timing[phase] =
            (trace.timing[phase] ?? 0) + performance.now() - start;
        };
        const recordRetry = (error: unknown) => {
          trace.retry = {
            count: (trace.retry?.count ?? 0) + 1,
            error,
            proof: trace.proof,
          };
          if (
            error instanceof FirstWriteProofUnavailable &&
            options.firstWriteProof
          )
            proofRecovery ??= createLinkedAbortSignal([requestSignal], {
              timeoutMs: firstWriteProofRecoveryMs,
              timeoutReason: error,
            });
        };
        // Preparation and intent are complete. Observe revocation while connecting.
        dispatchPhase = 'pre-connect';
        if (!refreshing && options.observeModelDelivery) {
          const began = performance.now();
          try {
            await measure('pre-connect-observation', () =>
              options.observeModelDelivery!(requestSignal),
            );
          } finally {
            addTime('proofWaitMs', began);
          }
        }
        const scheduledWrite =
          modelWrite &&
          options.binding.native.scheduledMessageIds !== undefined;
        const send = (init: RequestInit) => {
          if (firstWrite) {
            firstWrite.owned = observeOwnedFirstWrite(init);
            firstWrite.stage = 'socket-connect';
          }
          // Disable redirects and hidden 421 replay. Each later SDK fetch
          // gets its own durable attempt.
          return nativeClose.run(() =>
            options.provider.fetchOwned
              ? options.provider.fetchOwned(
                  nativeFetch,
                  request,
                  init,
                  authority || undefined,
                )
              : nativeFetch(request, init),
          );
        };
        let response: Response;
        dispatchPhase = 'first-write';
        if (contextStop && options.withContextCurrent) {
          trace.stage = 'body-read';
          // Authority held through the first write requires the owned HTTP/1 dispatcher.
          // Node's implicit dispatcher does not provide first-chunk proof.
          if (!options.provider.fetchOwned || !request.body)
            throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
          const source = request.body.getReader();
          let sourceReleased = false;
          let sourceCancellation: Promise<void> | undefined;
          function releaseSource() {
            if (sourceReleased) return;
            source.releaseLock();
            sourceReleased = true;
          }
          async function cancelSource(reason: unknown) {
            if (sourceReleased) return;
            await (sourceCancellation ??= source
              .cancel(reason)
              .catch((error: unknown) => {
                trace.cleanup.push({ stage: 'body-read', error });
                throw error;
              })
              .finally(releaseSource));
          }
          let head: ReadableStreamReadResult<Uint8Array>;
          const abortRead = addAbortListener(requestSignal, () => {
            void cancelSource(requestSignal.reason).catch(() => {});
          });
          try {
            do {
              requestSignal.throwIfAborted();
              head = await source.read();
            } while (!head.done && head.value.byteLength === 0);
            requestSignal.throwIfAborted();
            if (head.done) throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
          } catch (error) {
            await cancelSource(error).catch(() => {});
            throw error;
          } finally {
            abortRead[Symbol.dispose]();
          }
          const first = head.value;
          let retryBudget: ModelDispatchRetryBudget | undefined;
          let reconnectOwned = false;
          let retriedConnection = false;
          for (let retriedWire = false; ; retriedWire = true) {
            const wire = nativeClose;
            const stopWire = new AbortController();
            wireLifetime = createLinkedAbortSignal([
              requestSignal,
              stopWire.signal,
            ]);
            const wireSignal = wireLifetime.signal;
            let releaseBody!: () => void;
            const readyBody = new Promise<void>((resolve) => {
              releaseBody = resolve;
            });
            let bodyController!: ReadableStreamDefaultController<Uint8Array>;
            const body = new ReadableStream(
              {
                start(controller) {
                  bodyController = controller;
                },
                async pull(controller) {
                  await readyBody;
                  // Before the first native write joins, only `first` may
                  // leave the source. A proven zero-byte retry needs no tee.
                  await waitForWire(wire.bodyWritten, wireSignal);
                  const chunk = await source.read();
                  wireSignal.throwIfAborted();
                  if (chunk.done) {
                    releaseSource();
                    controller.close();
                  } else {
                    controller.enqueue(chunk.value);
                  }
                },
                async cancel(reason) {
                  if (wire.wroteBody) await cancelSource(reason);
                },
              },
              { highWaterMark: 0 },
            );
            let authorized = false;
            let retryDeadlineListener: Disposable | undefined;
            const observeRetryBudget = (budget: ModelDispatchRetryBudget) => {
              wireSignal.throwIfAborted();
              retryBudget ??= budget;
              const current = retryBudget;
              try {
                current.assertCurrent();
                current.signal.throwIfAborted();
              } catch (error) {
                stopWire.abort(error);
                throw error;
              }
              retryDeadlineListener ??= addAbortListener(current.signal, () =>
                stopWire.abort(current.signal.reason),
              );
            };
            let sending: Promise<Response> | undefined;
            try {
              wireSignal.throwIfAborted();
              retryBudget?.assertCurrent();
              retryBudget?.signal.throwIfAborted();
              // Injected fetchers without an owned lane need sendHeaders to
              // prove their socket closed. Owned lanes can join during TLS.
              const waitForSocket = retriedWire && !reconnectOwned;
              const connecting = waitForSocket ? stopWire.signal : wireSignal;
              if (reconnectOwned && retryBudget)
                observeRetryBudget(retryBudget);
              sending = send({ ...dispatchInit, signal: connecting, body });
              void sending.then(
                () => {
                  if (!authorized)
                    stopWire.abort(
                      new ModelGatewayError('UNSUPPORTED_UPSTREAM'),
                    );
                },
                (error: unknown) => {
                  if (!authorized) stopWire.abort(error);
                },
              );
              await waitForWire(wire.headersReady, connecting, sending).catch(
                (error: unknown) => {
                  trace.stage = wire.owned
                    ? trace.owned!.stage
                    : 'headers-ready';
                  if (waitForSocket) requestSignal.throwIfAborted();
                  throw error;
                },
              );
              trace.stage = 'authority';
              if (waitForSocket) {
                forwardReconnectAbort = addAbortListener(requestSignal, () =>
                  stopWire.abort(requestSignal.reason),
                );
                requestSignal.throwIfAborted();
              }
              if (retryBudget) observeRetryBudget(retryBudget);
              let observedProof: ModelFirstWriteProof | undefined;
              let preparingSince: number | undefined;
              let lockingSince: number | undefined;
              const prepared = () => {
                if (preparingSince !== undefined)
                  addTime('preparationMs', preparingSince);
                preparingSince = undefined;
              };
              const dispatchLocked = () => {
                if (lockingSince !== undefined)
                  addTime('dispatchLockMs', lockingSince);
                lockingSince = undefined;
              };
              const assertWritable = (active: AbortSignal) => {
                active.throwIfAborted();
                wireSignal.throwIfAborted();
                if (!wire.wroteBody) proofRecovery?.signal.throwIfAborted();
                if (observedProof) {
                  const proof = observedProof();
                  trace.proof = proof;
                  if (proof.poolWaitMs !== undefined)
                    trace.timing.poolWaitMs = proof.poolWaitMs;
                  if (proof.reason)
                    throw new FirstWriteProofUnavailable(proof.reason);
                }
                if (options.canDispatchModel?.() === false) throw proofPending;
              };
              const writeFirst = async (
                active: AbortSignal,
                assertLoginCurrent?: () => void,
              ) => {
                dispatchLocked();
                assertWritable(active);
                authority?.assertCurrent();
                assertProviderCredential?.();
                if (authorized)
                  throw new ModelGatewayError('AUTHORIZATION_DENIED');
                assertLoginCurrent?.();
                retryBudget?.assertCurrent();
                assertFirstPayload = () => {
                  assertWritable(active);
                  authority?.assertCurrent();
                  assertProviderCredential?.();
                  assertLoginCurrent?.();
                  if (!wire.wroteBody) retryBudget?.assertCurrent();
                };
                authorized = true;
                trace.stage = 'enqueue';
                const enqueueStarted = performance.now();
                bodyController.enqueue(first);
                trace.enqueued = true;
                addTime('enqueueMs', enqueueStarted);
                releaseBody();
                void wire.bodyWritten.then(() => {
                  addTime('wroteBodyMs', enqueueStarted);
                  retryDeadlineListener?.[Symbol.dispose]();
                });
                try {
                  trace.stage = 'write-join';
                  using deadline = createLinkedAbortSignal([active], {
                    timeoutMs: 3000,
                  });
                  await waitForWire(
                    options.requireCompleteBody
                      ? wire.bodyCompleted
                      : wire.bodyWritten,
                    deadline.signal,
                    sending,
                  );
                } catch (error) {
                  // Normalize only the denial from this guarded socket.
                  // The outer transaction can still report a failed rollback.
                  const denial =
                    wireRefusal && wire.rejectedBeforeFlush
                      ? wireRefusal.error
                      : error;
                  stopWire.abort(denial);
                  if (
                    options.requireCompleteBody ||
                    options.withFirstWritePreparation
                  )
                    await wire
                      .abortRequestWrites()
                      .catch((cleanup: unknown) => {
                        trace.writeJoinFailed = true;
                        trace.cleanup.push({
                          stage: 'write-join',
                          error: cleanup,
                        });
                      });
                  throw denial;
                }
              };
              const withContext: typeof options.withContextCurrent = (
                ...args
              ) =>
                dispatchRetryBudgets.run(observeRetryBudget, () =>
                  options.withContextCurrent!(...args),
                );
              const dispatchFirst = async () => {
                trace.stage = 'authority';
                prepared();
                // Preparation can outlast the observed grant. Unwind it
                // before waiting for proof or taking more dispatch locks.
                if (observedDispatch) assertWritable(wireSignal);
                lockingSince = performance.now();
                try {
                  if (goalWrite) {
                    if (!options.withGoalFirstWrite)
                      throw new ModelGatewayError('AUTHORIZATION_DENIED');
                    // Acquire A3/A4 before route and reference policy locks.
                    await options.withGoalFirstWrite(
                      wireSignal,
                      (active, tx, assertLoginCurrent) =>
                        withContext(
                          active,
                          authority,
                          (
                            _transaction,
                            assertAccountLogin,
                            transactionSignal,
                          ) => {
                            const write = (current: AbortSignal) =>
                              writeFirst(current, () => {
                                assertLoginCurrent();
                                assertAccountLogin?.();
                              });
                            return transactionSignal
                              ? withLinkedAbortSignal(
                                  [active, transactionSignal],
                                  write,
                                )
                              : write(active);
                          },
                          tx,
                        ),
                    );
                  } else {
                    await withContext(
                      wireSignal,
                      authority,
                      async (
                        transaction,
                        assertLoginCurrent,
                        transactionSignal,
                      ) => {
                        using proof = transactionSignal
                          ? createLinkedAbortSignal([
                              wireSignal,
                              transactionSignal,
                            ])
                          : undefined;
                        const active = proof?.signal ?? wireSignal;
                        if (!scheduledWrite)
                          return await writeFirst(active, assertLoginCurrent);
                        if (observedDispatch) assertWritable(active);
                        if (!options.withScheduledDispatch)
                          throw new ModelGatewayError('AUTHORIZATION_DENIED');
                        return await options.withScheduledDispatch(
                          active,
                          (active, assertScheduledCurrent) =>
                            writeFirst(
                              active,
                              assertScheduledCurrent
                                ? () => {
                                    assertLoginCurrent?.();
                                    assertScheduledCurrent();
                                  }
                                : assertLoginCurrent,
                            ),
                          transaction,
                        );
                      },
                    );
                  }
                } finally {
                  dispatchLocked();
                }
              };
              const prepareFirst = async () => {
                trace.stage = 'authority';
                if (observedProof) assertWritable(wireSignal);
                trace.preparationEntered = true;
                preparingSince = performance.now();
                try {
                  await options.withFirstWritePreparation!(
                    wireSignal,
                    dispatchFirst,
                    {
                      ...(observedProof && {
                        assertProofCurrent: () => assertWritable(wireSignal),
                      }),
                      recordPinMs(durationMs) {
                        trace.timing.pinMs =
                          (trace.timing.pinMs ?? 0) + durationMs;
                      },
                    },
                  );
                } finally {
                  prepared();
                }
              };
              const retryDelay = () =>
                delay(100, undefined, { signal: wireSignal }).catch(
                  (error: unknown) => {
                    wireSignal.throwIfAborted();
                    throw error;
                  },
                );
              let reuseSettledProof = false;
              for (let retried = false; ; retried = true) {
                wireSignal.throwIfAborted();
                retryBudget?.assertCurrent();
                const observeDelivery = options.observeModelDelivery;
                const observeProof =
                  observedDispatch && options.firstWriteProof;
                const joinsPendingProof =
                  observedDispatch &&
                  (observeProof ||
                    (options.waitForModelDelivery && observeDelivery));
                if (observeProof) {
                  proofRecovery?.signal.throwIfAborted();
                  const began = performance.now();
                  const checking = proofRecovery
                    ? AbortSignal.any([wireSignal, proofRecovery.signal])
                    : wireSignal;
                  try {
                    observedProof = await waitForWire(
                      observeProof(checking),
                      checking,
                    );
                  } finally {
                    addTime('proofWaitMs', began);
                  }
                } else if (
                  observeDelivery &&
                  (((retried || retriedWire) && !reuseSettledProof) ||
                    !observedDispatch ||
                    options.canDispatchModel?.() !== true)
                ) {
                  await waitForWire(observeDelivery(wireSignal), wireSignal);
                  while (
                    joinsPendingProof &&
                    options.canDispatchModel?.() === false
                  ) {
                    // Another renewal can start as the joined read settles.
                    // Keep waiting outside preparation and dispatch locks.
                    await setImmediate();
                    wireSignal.throwIfAborted();
                    retryBudget?.assertCurrent();
                    await waitForWire(observeDelivery(wireSignal), wireSignal);
                  }
                }
                try {
                  if (options.withFirstWritePreparation) await prepareFirst();
                  else await dispatchFirst();
                  break;
                } catch (error) {
                  // Once a block is enqueued, this socket is never reused for
                  // retry.
                  if (
                    authorized ||
                    wire.wroteBody ||
                    (observeProof &&
                      (wire.mayHaveDispatched ||
                        wireMayHaveQueued ||
                        proofRecovery?.signal.aborted)) ||
                    (retried && !options.waitForModelDelivery)
                  )
                    throw error;
                  if (error === proofPending && joinsPendingProof) {
                    if (
                      observeProof ||
                      options.onFirstWriteFailure ||
                      options.onFirstWriteRecovery
                    )
                      recordRetry(error);
                    // The grant has unwound. Join the renewal now if it is
                    // still pending. It may have settled during rollback.
                    reuseSettledProof = true;
                    // Process socket errors even when the proof is ready and
                    // this retry would otherwise run only in microtasks.
                    await setImmediate();
                    continue;
                  }
                  if (
                    observeProof &&
                    error instanceof FirstWriteProofUnavailable
                  ) {
                    recordRetry(error);
                    await setImmediate();
                    continue;
                  }
                  const connectionClosed = isModelConnectionClosed(error);
                  if (
                    connectionClosed &&
                    (retriedConnection || wireSignal.aborted)
                  )
                    throw error;
                  const retry =
                    error === proofPending ||
                    options.retryModelDelivery?.(error);
                  if (!retry) throw error;
                  if (
                    observeProof ||
                    options.onFirstWriteFailure ||
                    options.onFirstWriteRecovery
                  )
                    recordRetry(error);
                  if (connectionClosed) retriedConnection = true;
                  if (typeof retry === 'object') observeRetryBudget(retry);
                  reuseSettledProof = false;
                  if (options.waitForModelDelivery) await retryDelay();
                }
              }
              if (!wire.wroteBody)
                throw new ModelGatewayError('AUTHORIZATION_DENIED');
              dispatched = true;
            } catch (error) {
              stopWire.abort(error);
              releaseBody();
              await sending?.then(
                async (value) => {
                  try {
                    await value.body?.cancel(error);
                  } catch (cleanup) {
                    trace.cleanup.push({ stage: 'write-join', error: cleanup });
                  }
                },
                () => {},
              );
              dispatched = wire.mayHaveDispatched;
              if (
                !retriedWire &&
                !requestSignal.aborted &&
                !proofRecovery?.signal.aborted &&
                !dispatched &&
                !wireMayHaveQueued &&
                !trace.cleanup.length &&
                !trace.owned?.closeFailure &&
                ((wireProofPending &&
                  error === wireRefusal?.error &&
                  wire.rejectedBeforeFlush &&
                  (await withLinkedAbortSignal(
                    [],
                    (settlement) => wire.waitForSettlement(settlement, true),
                    { timeoutMs: 3_000 },
                  ))) ||
                  (modelWrite &&
                    !wireRefusal &&
                    !retriedConnection &&
                    isModelConnectionClosed(error) &&
                    (await wire.joinedBeforeFirstWrite()))) &&
                !requestSignal.aborted
              ) {
                // The original lane joined without any HTTP write. Continue
                // the same metered attempt with a fresh authority proof.
                if (isModelConnectionClosed(error)) retriedConnection = true;
                recordRetry(error);
                wire.dispose();
                wireLifetime.dispose();
                reconnectOwned = wire.owned;
                assertFirstPayload = undefined;
                wireRefusal = undefined;
                wireProofPending = false;
                trace.preparationEntered = false;
                trace.enqueued = false;
                nativeClose = observeWire();
                continue;
              }
              const failure =
                error instanceof FirstWriteProofUnavailable &&
                requestSignal.aborted
                  ? requestSignal.reason
                  : error;
              await cancelSource(failure).catch(() => {});
              if (
                modelWrite &&
                !requestSignal.aborted &&
                !wireMayHaveQueued &&
                !trace.cleanup.length &&
                !trace.owned?.closeFailure &&
                (await wire.joinedBeforeFirstWrite())
              )
                unsentFailures.set(attempt.id, {
                  stage: trace.stage,
                  error: failure,
                });
              throw failure;
            } finally {
              retryDeadlineListener?.[Symbol.dispose]();
            }
            response = await sending;
            break;
          }
        } else {
          trace.stage = 'authority';
          if (goalWrite || scheduledWrite)
            throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
          requestSignal.throwIfAborted();
          if (!refreshing && options.canDispatchModel?.() === false)
            throw proofPending;
          authority?.assertCurrent();
          assertProviderCredential?.();
          dispatched = true;
          try {
            response = await send(dispatchInit);
          } catch (error) {
            trace.stage = nativeClose.owned
              ? (trace.owned?.stage ?? 'socket-connect')
              : 'headers-ready';
            if (nativeClose.owned) dispatched = nativeClose.mayHaveDispatched;
            throw error;
          }
        }
        proofRecovery?.dispose();
        if (trace.retry) options.onFirstWriteRecovery?.(writeEvidence(trace));
        firstWrite = undefined;
        status = response.status;
        if (!response.body) {
          if (
            requireCloseProof &&
            !(await nativeClose.waitForSettlement(requestSignal))
          )
            throw new ModelGatewayError('LEDGER_UNAVAILABLE');
          transportJoined = true;
          await finish('closed');
          return response;
        }
        const reader = response.body.getReader();
        const responsesSse =
          modelWrite &&
          classification.protocol === 'openai-responses' &&
          response.ok &&
          /^text\/event-stream(?:\s*;|$)/i.test(
            response.headers.get('content-type') ?? '',
          );
        let canceled: Promise<void> | undefined;
        let target: ReadableStreamDefaultController<Uint8Array> | undefined;
        const cleanup = () => {
          requestSignal.removeEventListener('abort', onAbort);
          cancellations.delete(cancel);
        };
        const read = async (): Promise<
          ReadableStreamReadResult<Uint8Array>
        > => {
          const result = await reader.read();
          requestSignal.throwIfAborted();
          if (canceled) return { done: true, value: undefined };
          if (result.done) transportJoined = true;
          else observer.push(result.value);
          return result;
        };
        const projection = responsesSse
          ? projectOpenAiResponsesSse(read, requestSignal, hostedSearch, {
              nativeCallId: options.binding.native.callId,
              attemptId: attempt.id,
            })
          : undefined;
        const cancel = () =>
          (canceled ??= (async () => {
            const reachedEof = transportJoined;
            // reader.cancel is awaited; an abort request alone never releases a slot.
            try {
              const closing = reader.cancel(requestSignal.reason);
              if (projection) await Promise.all([closing, projection.return()]);
              else await closing;
              if (!reachedEof && requireCloseProof && !(await confirmedClose()))
                throw new ModelGatewayError('LEDGER_UNAVAILABLE');
              transportJoined = true;
            } catch (error) {
              if (reachedEof || (await confirmedClose())) {
                transportJoined = true;
                cleanup();
                await finish(
                  !reachedEof && !refreshing && options.signal.aborted
                    ? 'canceled'
                    : 'closed',
                );
                return;
              }
              // Neither cancel rejection nor an errored reader proves closure.
              // Preserve observed wire facts, retaining the exact durable slot.
              closureKnown = false;
              ledgerFailure ??= error;
              cleanup();
              await finish('unknown');
              throw error;
            }
            // Native pi-ai closes its private consumer signal after it has parsed
            // a terminal frame, sometimes before reading HTTP EOF. That is a
            // confirmed transport close, not a user cancellation. The host's
            // actual client/revoke signal remains authoritative for cancellation.
            cleanup();
            await finish(
              reachedEof
                ? 'closed'
                : !refreshing && options.signal.aborted
                  ? 'canceled'
                  : observer.terminal !== null
                    ? 'closed'
                    : requestSignal.aborted
                      ? 'canceled'
                      : 'failed',
            );
          })());
        const onAbort = () => {
          void cancel().then(
            () => {
              try {
                target?.error(requestSignal.reason);
              } catch {
                /* already settled */
              }
            },
            () => {
              try {
                target?.error(new ModelGatewayError('LEDGER_UNAVAILABLE'));
              } catch {
                /* settled */
              }
            },
          );
        };
        if (!refreshing) cancellations.add(cancel);
        requestSignal.addEventListener('abort', onAbort, { once: true });
        const body = new ReadableStream<Uint8Array>(
          {
            start(value) {
              target = value;
              if (requestSignal.aborted) onAbort();
            },
            async pull(value) {
              try {
                for (;;) {
                  const result = await (projection
                    ? projection.next()
                    : read());
                  requestSignal.throwIfAborted();
                  if (canceled) return;
                  if (result.done) {
                    // Keep cancellation linked while the projection still has
                    // wire bytes to deliver, even after physical EOF.
                    cleanup();
                    await finish('closed');
                    requestSignal.throwIfAborted();
                    value.close();
                    return;
                  }
                  if (result.value.byteLength) {
                    value.enqueue(result.value);
                    return;
                  }
                }
              } catch (error) {
                try {
                  // Read failure and signal abort can race. Both must await
                  // the same actual close confirmation before finalizing facts.
                  await cancel();
                } catch {
                  value.error(new ModelGatewayError('LEDGER_UNAVAILABLE'));
                  return;
                }
                value.error(error);
              }
            },
            cancel,
          },
          { highWaterMark: 0 },
        );
        const headers = new Headers(response.headers);
        if (projection) headers.delete('content-length');
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      } catch (error) {
        proofRecovery?.dispose();
        if (firstWrite && options.onFirstWriteFailure) {
          const { cleanup } = firstWrite;
          const closeFailure = firstWrite.owned?.closeFailure;
          if (
            closeFailure &&
            !cleanup.some((failure) => failure.error === closeFailure.error)
          )
            cleanup.push({
              stage: 'write-join',
              error: closeFailure.error,
            });
          options.onFirstWriteFailure(error, writeEvidence(firstWrite));
        } else if (!dispatched)
          options.onPredispatchFailure?.(registrationStage, error, {
            phase: dispatchPhase,
            ...(requestSignal.aborted && {
              cancellation: requestSignal.reason,
            }),
          });
        // A held first write can already own a socket when refused. A fetch
        // rejection proves neither that socket nor a dispatched request joined.
        const refusedSocket =
          !dispatched && !!contextStop && nativeClose.attachedSocket;
        const mustJoin =
          dispatched ||
          refusedSocket ||
          firstWrite?.owned?.closeFailure !== undefined ||
          firstWrite?.writeJoinFailed === true;
        if (mustJoin && !transportJoined) {
          transportJoined = refusedSocket
            ? await withLinkedAbortSignal(
                [],
                (settlement) => nativeClose.waitForSettlement(settlement, true),
                { timeoutMs: 3_000 },
              )
            : await confirmedClose();
          if (!transportJoined) {
            closureKnown = false;
            ledgerFailure ??= error;
          }
        }
        await finish(
          mustJoin && !transportJoined
            ? 'unknown'
            : callerSignal.aborted
              ? 'canceled'
              : 'failed',
        );
        throw error;
      }
    },
  };
  return {
    bindPreparedReasoningEffort(effort: string | undefined) {
      if (preparedReasoning) throw new ModelGatewayError('BINDING_INVALID');
      preparedReasoning = { effort };
    },
    unsentFailure(attemptId: string) {
      return unsentFailures.get(attemptId);
    },
    get hasStartedAttempt() {
      return hasStartedAttempt;
    },
    /** Actual transport/transaction settlement, independent of a failed
     * receipt write. Read only after drain has joined its owned callbacks. */
    get joinKnown() {
      return stopped && pending.size === 0 && closureKnown;
    },
    run<T>(callback: () => T): T {
      return scopes.run(scope, callback);
    },
    async drain() {
      stopped = true;
      controller.abort(new Error('model_gateway_transport_closed'));
      await Promise.allSettled([...cancellations].map((cancel) => cancel()));
      await Promise.all([...pending]);
      if (ledgerFailure)
        throw new ModelGatewayError('LEDGER_UNAVAILABLE', {
          cause: ledgerFailure,
        });
    },
  };
}
