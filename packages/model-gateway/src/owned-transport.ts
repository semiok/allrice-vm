import { createLinkedAbortSignal } from '@allrice/person-vm';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { connect, type Socket } from 'node:net';
import { isNativeError } from 'node:util/types';
import { Client, buildConnector, errors, type Dispatcher } from 'undici';
import {
  ModelGatewayError,
  type GatewayProvider,
  type ModelDispatchAuthority,
} from './contract.ts';
import { observeOwnedModelDispatch } from './native-close.ts';

const idleTimeoutMs = 35_000;
// This owner is shared by everyone on the route. The per-person limit is
// enforced separately by the gateway ledger, so one person cannot fill it.
const modelConnectionsPerRoute = 64;

type Connection = { socket: Socket; secure?: Socket; closed: Promise<void> };
type Lane = {
  client?: Client;
  connection?: Connection;
  signal?: AbortSignal;
  settled?: Promise<void>;
};

type OwnedFirstWrite = {
  stage: 'socket-connect' | 'headers-ready' | 'authority';
  closeFailure?: { error: unknown };
};
const firstWrites = new WeakMap<RequestInit, OwnedFirstWrite>();

/** The exact init object belongs to one physical dispatch, including reconnects. */
export function observeOwnedFirstWrite(init: RequestInit) {
  const checkpoint: OwnedFirstWrite = { stage: 'socket-connect' };
  firstWrites.set(init, checkpoint);
  return checkpoint;
}

/** One client per lane. Reserve that lane before native Fetch so Undici never
 * queues a second request in another request's diagnostics context. */
export function createOwnedModelTransport(
  ownerId: string,
  connections: number = modelConnectionsPerRoute,
) {
  if (!Number.isSafeInteger(connections) || connections < 1)
    throw new errors.InvalidArgumentError('Invalid upstream connection limit');
  const lanes = Array.from({ length: connections }, (): Lane => ({}));
  const idle = [...lanes];
  const waiters = new Set<(lane: Lane) => void>();
  const stop = new AbortController();
  const establishTls = buildConnector({ allowH2: false, timeout: 0 });
  let closing: Promise<void> | undefined;
  let origin: string | undefined;
  let evidence: string | undefined;

  async function acquire(signal: AbortSignal): Promise<Lane> {
    signal.throwIfAborted();
    if (closing) throw new ModelGatewayError('ADMISSION_CLOSED');
    const lane = idle.pop();
    if (lane) return lane;
    return new Promise<Lane>((resolve, reject) => {
      const ready = (value: Lane) => {
        waiters.delete(ready);
        subscription[Symbol.dispose]();
        resolve(value);
      };
      const subscription = addAbortListener(signal, () => {
        waiters.delete(ready);
        reject(signal.reason);
      });
      waiters.add(ready);
    });
  }

  function release(lane: Lane) {
    if (closing) return;
    const next = waiters.values().next().value;
    if (next) next(lane);
    else idle.push(lane);
  }

  async function retire(lane: Lane, error: Error) {
    const connection = lane.connection;
    try {
      await lane.client?.destroy(error);
    } finally {
      await connection?.closed;
    }
    lane.client = undefined;
  }

  function createClient(target: string, lane: Lane) {
    return new Client(target, {
      allowH2: false,
      pipelining: 1,
      keepAliveTimeout: idleTimeoutMs,
      keepAliveMaxTimeout: idleTimeoutMs,
      connect(options, callback) {
        const signal = lane.signal;
        const start = () => {
          if (closing || !signal || signal.aborted || lane.signal !== signal) {
            callback(
              signal?.reason ?? new ModelGatewayError('ADMISSION_CLOSED'),
              null,
            );
            return;
          }
          const secure = options.protocol === 'https:';
          const socket = connect({
            host: options.hostname,
            port: Number(options.port || (secure ? 443 : 80)),
            localAddress: options.localAddress ?? undefined,
          });
          let pending: typeof callback | undefined = callback;
          let failure: Error | undefined;
          const timer = setTimeout(
            () => fail(new errors.ConnectTimeoutError()),
            10_000,
          ).unref();
          const abort = addAbortListener(signal, () => fail(signal.reason));
          function settle(...result: Parameters<typeof callback>) {
            clearTimeout(timer);
            abort[Symbol.dispose]();
            const complete = pending;
            pending = undefined;
            complete?.(...result);
          }
          function fail(error: Error) {
            if (!pending || failure) return;
            failure = error;
            socket.destroy(error);
          }
          socket.on('error', fail);
          const connection: Connection = {
            socket,
            closed: new Promise<void>((resolve) => {
              socket.once('close', () => {
                if (lane.connection === connection) lane.connection = undefined;
                try {
                  settle(
                    failure ?? new ModelGatewayError('ADMISSION_CLOSED'),
                    null,
                  );
                } finally {
                  resolve();
                }
              });
            }),
          };
          lane.connection = connection;
          socket.once('connect', () => {
            if (signal.aborted || failure) return;
            if (!secure) {
              socket.setNoDelay(true).setKeepAlive(true, 60_000);
              settle(null, socket);
              return;
            }
            // Address fallback can replace the TCP handle. Wrap only the
            // winning connection and keep Undici's TLS validation and tickets.
            try {
              establishTls(
                { ...options, httpSocket: socket },
                (error, secureSocket) => {
                  if (error) fail(error);
                  else if (!pending || failure || signal.aborted) {
                    // The TLS wrapper arrived after the provisional TCP socket
                    // failed. Neither socket was handed off to the Client.
                    secureSocket.once('error', () => {});
                    secureSocket.destroy(
                      failure ??
                        signal.reason ??
                        new ModelGatewayError('ADMISSION_CLOSED'),
                    );
                  } else {
                    connection.secure = secureSocket;
                    settle(null, secureSocket);
                  }
                },
              );
            } catch (error) {
              fail(
                error instanceof Error ? error : new Error('TLS setup failed'),
              );
            }
          });
        };
        // A closing TLS wrapper can notify Undici before its raw TCP closes.
        const previous = lane.connection;
        if (previous) void previous.closed.then(start);
        else start();
      },
    });
  }

  const fetchOwned: NonNullable<GatewayProvider['fetchOwned']> = (
    fetch,
    request,
    init,
    authority,
  ) => {
    observeOwnedModelDispatch();
    if (closing) throw new ModelGatewayError('ADMISSION_CLOSED');
    return fetchInLane(
      fetch,
      request,
      init,
      init.signal ?? request.signal,
      authority,
    );
  };

  async function fetchInLane(
    fetch: typeof globalThis.fetch,
    request: Request,
    init: RequestInit,
    caller: AbortSignal,
    authority: ModelDispatchAuthority | undefined,
  ) {
    const firstWrite = firstWrites.get(init);
    const lifetime = createLinkedAbortSignal([caller, stop.signal]);
    const signal = lifetime.signal;
    const lane = await acquire(signal).catch((error: unknown) => {
      lifetime.dispose();
      throw error;
    });
    const cancellation = new AbortController();
    lane.signal = cancellation.signal;
    let resolveSettled!: () => void;
    let rejectSettled!: (error: unknown) => void;
    const settled = new Promise<void>((resolve, reject) => {
      resolveSettled = resolve;
      rejectSettled = reject;
    });
    void settled.catch(() => {});
    let submitted = false;
    const needsUploadJoin = observeOwnedModelDispatch(settled, {
      cancel,
      get canceling() {
        return cancellation.signal.aborted;
      },
      get didSubmit() {
        return submitted;
      },
    });
    lane.settled = settled;
    let finished = false;
    let cancelDispatched: ((error: Error) => void) | undefined;
    let sentCancellation = false;
    const abort = addAbortListener(signal, () => {
      // Fetch marks its response aborted before invoking onConnect's cancel.
      // Give it that turn first to preserve the caller's stream abort reason.
      if (cancelDispatched) queueMicrotask(() => cancel(signal.reason));
      else cancel(signal.reason);
    });
    function cancel(reason: unknown) {
      if (finished || cancellation.signal.aborted) return;
      if (signal.aborted) reason = signal.reason;
      const error =
        reason instanceof Error || isNativeError(reason)
          ? reason
          : reason === undefined
            ? new errors.RequestAbortedError()
            : new Error('Model request canceled', { cause: reason });
      // The connector listens only through handoff. Once dispatched, the
      // Client must mark this request canceled and close its own connection.
      cancellation.abort(error);
      deliverCancellation();
    }
    function deliverCancellation() {
      if (!cancelDispatched || sentCancellation || !cancellation.signal.aborted)
        return;
      sentCancellation = true;
      cancelDispatched(cancellation.signal.reason);
    }
    function finish(error?: Error) {
      if (finished) return false;
      finished = true;
      const connection = lane.connection;
      // Let the Client finish its terminal callback before retiring the lane.
      void Promise.resolve()
        .then(async () => {
          // The native abort may already be closing its HTTP/1 connection.
          if (connection?.secure?.destroyed || connection?.socket.destroyed)
            await connection.closed;
          // Response EOF can arrive while Node still has request bytes buffered.
          // Retire this socket if a guarded full upload lacks write proof.
          const failure = cancellation.signal.reason ?? error;
          if (failure) await retire(lane, failure);
          else if (submitted && needsUploadJoin?.())
            await retire(lane, new Error('MODEL_REQUEST_BODY_UNCONFIRMED'));
        })
        .finally(() => {
          abort[Symbol.dispose]();
          lifetime.dispose();
        })
        .then(() => {
          lane.signal = undefined;
          lane.settled = undefined;
          resolveSettled();
          release(lane);
        }, rejectSettled);
      return true;
    }
    const dispatcher: Pick<Dispatcher, 'dispatch'> = {
      dispatch(options, handler) {
        signal.throwIfAborted();
        if (finished || closing)
          throw new ModelGatewayError('ADMISSION_CLOSED');
        // Deny Fetch-internal redirects, upgrades and retries of a POST.
        if (submitted || options.upgrade || options.method === 'CONNECT')
          throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
        if (!options.origin)
          throw new errors.InvalidArgumentError('Missing upstream origin');
        const target = new URL(options.origin).origin;
        if (origin && origin !== target)
          throw new errors.MaxOriginsReachedError();
        try {
          authority?.assertCurrent();
        } catch (error) {
          if (firstWrite) firstWrite.stage = 'authority';
          throw error;
        }
        origin = target;
        lane.client ??= createClient(target, lane);
        submitted = true;
        try {
          return lane.client.dispatch(
            { ...options, idempotent: false },
            {
              onConnect(abortRequest) {
                if (finished) return;
                if (firstWrite) firstWrite.stage = 'headers-ready';
                cancelDispatched = abortRequest;
                if (cancellation.signal.aborted) {
                  deliverCancellation();
                  return;
                }
                try {
                  authority?.assertCurrent();
                } catch (error) {
                  if (firstWrite) firstWrite.stage = 'authority';
                  cancel(
                    error instanceof Error || isNativeError(error)
                      ? error
                      : new ModelGatewayError('AUTHORIZATION_DENIED'),
                  );
                  return;
                }
                handler.onConnect?.(cancel);
              },
              onResponseStarted: handler.onResponseStarted?.bind(handler),
              onHeaders: handler.onHeaders?.bind(handler),
              onData: handler.onData?.bind(handler),
              onBodySent: handler.onBodySent?.bind(handler),
              onComplete(trailers) {
                if (finish()) handler.onComplete?.(trailers);
              },
              onError(error) {
                if (finish(error)) handler.onError?.(error);
              },
            },
          );
        } catch (error) {
          finish(error instanceof Error ? error : new Error('Dispatch failed'));
          throw error;
        }
      },
    };
    try {
      signal.throwIfAborted();
      const owned = { ...init, signal, dispatcher };
      const response = await fetch(request, owned);
      if (!submitted) finish();
      return response;
    } catch (error) {
      if (!submitted) finish();
      else cancel(error);
      // Fetch can reject before a TLS handshake has produced a native HTTP
      // socket. A refused or aborted fetch returns only after its lane joins.
      try {
        await settled;
      } catch (cleanup) {
        if (!firstWrite) throw cleanup;
        firstWrite.closeFailure = { error: cleanup };
      }
      throw error;
    }
  }

  return {
    fetchOwned,
    close() {
      return (closing ??= Promise.resolve().then(async () => {
        const reason = new ModelGatewayError('ADMISSION_CLOSED');
        stop.abort(reason);
        await Promise.all(
          lanes.map(async (lane) => {
            await lane.settled;
            await retire(lane, reason);
          }),
        );
        evidence = `undici-owner-stopped:${ownerId}:${randomUUID()}`;
      }));
    },
    async confirmClosed() {
      const join = closing;
      if (!join) return false;
      return join.then(
        () => evidence !== undefined,
        () => false,
      );
    },
    async stoppedEvidence(candidate: string, signal: AbortSignal) {
      signal.throwIfAborted();
      if (candidate !== ownerId || !closing)
        throw new ModelGatewayError('AUTHORIZATION_DENIED');
      await closing;
      signal.throwIfAborted();
      if (!evidence) throw new ModelGatewayError('AUTHORIZATION_DENIED');
      return evidence;
    },
  };
}
