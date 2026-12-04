import { randomUUID } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import { Pool, buildConnector, errors, type Dispatcher } from 'undici';
import {
  MODEL_STREAMS_PER_PERSON,
  ModelGatewayError,
  type GatewayProvider,
} from './contract.ts';

const idleTimeoutMs = 35_000;

/** Dedicated pool for the exact host. Track the underlying TCP socket
 * from creation, including before Undici has established a TLS context. */
export function createOwnedModelTransport(
  ownerId: string,
  connections: number = MODEL_STREAMS_PER_PERSON,
) {
  const sockets = new Map<Socket, Promise<void>>();
  const establishTls = buildConnector({ allowH2: false, timeout: 0 });
  let closing: Promise<void> | undefined;
  const options: Pool.Options = {
    allowH2: false,
    connections,
    // One in-flight request per socket. First-write and cancel proofs are
    // socket-scoped, so pipelining another turn would mix their lifetimes.
    pipelining: 1,
    keepAliveTimeout: idleTimeoutMs,
    keepAliveMaxTimeout: idleTimeoutMs,
    connect(options, callback) {
      if (closing) {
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
      let connectFailure: Error | undefined;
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
        connectFailure ??= error;
        // Before sendHeaders, the attempt has no native close observer.
        // Report a connector failure only after joining this owned TCP socket.
        socket.destroy();
      }
      socket.on('error', fail);
      sockets.set(
        socket,
        new Promise<void>((resolve) => {
          socket.once('close', () => {
            sockets.delete(socket);
            resolve();
            settle(
              connectFailure ?? new ModelGatewayError('ADMISSION_CLOSED'),
              null,
            );
          });
        }),
      );
      socket.once('connect', () => {
        if (closing) {
          socket.destroy();
          return;
        }
        if (!secure) {
          socket.setNoDelay(true).setKeepAlive(true, 60_000);
          settle(null, socket);
          return;
        }
        // Node may replace the TCP handle during address fallback. Wrap only
        // the winning connection, with Undici's original TLS validation/cache.
        try {
          establishTls(
            { ...options, httpSocket: socket },
            (error, secureSocket) => {
              if (error) fail(error);
              else if (connectFailure || closing) secureSocket.destroy();
              else settle(null, secureSocket);
            },
          );
        } catch (error) {
          fail(error instanceof Error ? error : new Error('TLS setup failed'));
        }
      });
    },
  };
  let origin: string | undefined;
  let pool: Pool | undefined;
  const dispatcher: Pick<Dispatcher, 'dispatch'> = {
    dispatch(request, handler) {
      if (closing) throw new ModelGatewayError('ADMISSION_CLOSED');
      if (!request.origin)
        throw new errors.InvalidArgumentError('Missing upstream origin');
      const target = new URL(request.origin).origin;
      if (pool && origin !== target) throw new errors.MaxOriginsReachedError();
      // Keep the pool through zero-connection periods. Agent removes the
      // origin on its last disconnect, including while replacement work queues.
      origin = target;
      pool ??= new Pool(target, options);
      return pool.dispatch(request, handler);
    },
  };
  let evidence: string | undefined;
  const fetchOwned: NonNullable<GatewayProvider['fetchOwned']> = (
    fetch,
    request,
    init,
  ) => {
    if (closing) throw new ModelGatewayError('ADMISSION_CLOSED');
    const owned = { ...init, dispatcher };
    return fetch(request, owned);
  };
  return {
    fetchOwned,
    close() {
      return (closing ??= Promise.resolve().then(async () => {
        const joined = [...sockets].map(([socket, closed]) => {
          socket.destroy();
          return closed;
        });
        // Destroying the dispatcher first can reject queued Fetch calls
        // before their preheaders TCP sockets actually close.
        await Promise.all(joined);
        await pool?.destroy();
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
