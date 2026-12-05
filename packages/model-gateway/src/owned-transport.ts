import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { connect, type Socket } from 'node:net';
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

function destroyConnection(lane: Lane) {
  const connection = lane.connection;
  connection?.secure?.destroy();
  connection?.socket.destroy();
  return connection?.closed ?? Promise.resolve();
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
            callback(new ModelGatewayError('ADMISSION_CLOSED'), null);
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
          function settle(...result: Parameters<typeof callback>) {
            clearTimeout(timer);
            const complete = pending;
            pending = undefined;
            if (complete) complete(...result);
            else result[1]?.destroy();
          }
          function fail(error: Error) {
            if (!pending) return;
            failure ??= error;
            socket.destroy();
          }
          socket.on('error', fail);
          const connection: Connection = {
            socket,
            closed: new Promise<void>((resolve) => {
              socket.once('close', () => {
                lane.connection = undefined;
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
            if (signal.aborted) {
              socket.destroy();
              return;
            }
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
                  else if (failure || signal.aborted) secureSocket.destroy();
                  else {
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
    const signal = AbortSignal.any([
      init.signal ?? request.signal,
      stop.signal,
    ]);
    return fetchInLane(fetch, request, init, signal, authority);
  };

  async function fetchInLane(
    fetch: typeof globalThis.fetch,
    request: Request,
    init: RequestInit,
    signal: AbortSignal,
    authority: ModelDispatchAuthority | undefined,
  ) {
    const lane = await acquire(signal);
    lane.signal = signal;
    let resolveSettled!: () => void;
    let rejectSettled!: (error: unknown) => void;
    const settled = new Promise<void>((resolve, reject) => {
      resolveSettled = resolve;
      rejectSettled = reject;
    });
    void settled.catch(() => {});
    const needsUploadJoin = observeOwnedModelDispatch(settled);
    lane.settled = settled;
    let submitted = false;
    let finished = false;
    const abort = addAbortListener(signal, () => {
      if (!finished) void destroyConnection(lane);
    });
    function finish(failed: boolean) {
      if (finished) return;
      finished = true;
      const connection = lane.connection;
      if (failed) connection?.socket.destroy();
      void Promise.resolve()
        .then(async () => {
          // Response EOF can arrive while Node still has request bytes buffered.
          // Retire this socket if a guarded full upload lacks write proof.
          if (
            failed ||
            signal.aborted ||
            connection?.secure?.destroyed ||
            connection?.socket.destroyed ||
            (submitted && needsUploadJoin?.())
          )
            await destroyConnection(lane);
          // A failed Client may retain parser/queue state (e.g. TLS alt-name
          // rejection). A later request starts with a clean Client in this lane.
          if (failed) {
            await lane.client?.destroy();
            lane.client = undefined;
          }
          lane.signal = undefined;
          lane.settled = undefined;
          release(lane);
        })
        .finally(() => abort[Symbol.dispose]())
        .then(resolveSettled, rejectSettled);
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
        authority?.assertCurrent();
        origin = target;
        lane.client ??= createClient(target, lane);
        submitted = true;
        try {
          return lane.client.dispatch(
            { ...options, idempotent: false },
            {
              onConnect(cancel) {
                try {
                  authority?.assertCurrent();
                } catch (error) {
                  cancel(
                    error instanceof Error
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
                try {
                  handler.onComplete?.(trailers);
                } finally {
                  finish(false);
                }
              },
              onError(error) {
                try {
                  handler.onError?.(error);
                } finally {
                  finish(true);
                }
              },
            },
          );
        } catch (error) {
          finish(true);
          throw error;
        }
      },
    };
    try {
      signal.throwIfAborted();
      const owned = { ...init, signal, dispatcher };
      const response = await fetch(request, owned);
      if (!submitted) finish(false);
      return response;
    } catch (error) {
      if (!submitted) finish(false);
      else if (!finished) void destroyConnection(lane);
      // Fetch can reject before a TLS handshake has produced a native HTTP
      // socket. A refused or aborted fetch returns only after its lane joins.
      await settled;
      throw error;
    }
  }

  return {
    fetchOwned,
    close() {
      return (closing ??= Promise.resolve().then(async () => {
        stop.abort(new ModelGatewayError('ADMISSION_CLOSED'));
        await Promise.all(
          lanes.map(async (lane) => {
            await destroyConnection(lane);
            await lane.client?.destroy();
            await lane.settled;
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
