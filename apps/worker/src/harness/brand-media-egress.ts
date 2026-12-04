import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import {
  Agent as HttpAgent,
  createServer,
  request as requestHttp,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { Agent as HttpsAgent, request as requestHttps } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { TLSSocket } from 'node:tls';
import { dshEgressEnvironment } from './dsh-egress-environment.js';

export type BrandMediaDispatch = (
  send: (assertCurrent?: () => void) => Promise<void>,
) => Promise<void>;
export type BrandMediaRelay = { socketPath: string; token: string };

export const brandMediaCodexEndpoint =
  'https://chatgpt.com/backend-api/codex/responses';

export function brandMediaModelEndpoints(
  route: string,
  baseUrl?: string | null,
) {
  if (route === 'openai-codex') return [brandMediaCodexEndpoint];
  const base = (baseUrl ?? 'https://api.deepseek.com/anthropic').replace(
    /\/+$/u,
    '',
  );
  if (route === 'openai-compatible')
    return [new URL(`${base}/chat/completions`).href];
  const root = new URL(base).pathname.endsWith('/v1') ? base : `${base}/v1`;
  return [new URL(`${root}/messages`).href, new URL(`${root}/files`).href];
}

const privateHeaders = new Set([
  'x-allrice-send-denied',
  'x-allrice-provider-target',
  'x-allrice-provider-token',
  'host',
  'connection',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'proxy-authorization',
]);

function publicHeaders(headers: IncomingHttpHeaders) {
  return Object.fromEntries(
    Object.entries(headers).filter(([key]) => !privateHeaders.has(key)),
  );
}

function assertProviderBearerCurrent(authorization: string | undefined) {
  if (!authorization) return;
  const payload = authorization.startsWith('Bearer ')
    ? authorization.slice(7).split('.')[1]
    : undefined;
  if (!payload) throw Error('BRAND_MEDIA_PROVIDER_AUTHORITY_INVALID');
  const grant = JSON.parse(
    Buffer.from(payload, 'base64url').toString('utf8'),
  ) as {
    exp?: number;
  };
  if (
    grant.exp !== undefined &&
    (!Number.isSafeInteger(grant.exp) || grant.exp * 1000 <= Date.now())
  )
    throw Error('BRAND_MEDIA_PROVIDER_AUTHORITY_EXPIRED');
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

/** Only this Worker can send via the exact Run/operation's private socket.
 * A failed send keeps its authorization transaction until the socket closes. */
export async function openBrandMediaRelay(
  endpoints: readonly string[],
  dispatch: BrandMediaDispatch,
  ownerSignal?: AbortSignal,
  options?: { once: true },
) {
  ownerSignal?.throwIfAborted();
  const allowed = new Map(
    endpoints.map((endpoint) => {
      const target = new URL(endpoint);
      if (
        !['http:', 'https:'].includes(target.protocol) ||
        target.username ||
        target.password ||
        target.hash
      )
        throw Error('BRAND_MEDIA_TARGET_INVALID');
      return [endpoint, target];
    }),
  );
  // The pinned Node 22.23.2 backports proxyEnv. The Worker still compiles
  // against the older Node 22 AgentOptions shape.
  const agentOptions = { keepAlive: false, proxyEnv: dshEgressEnvironment() };
  const root = await mkdtemp(join(tmpdir(), 'ar-bm-'));
  const socketPath = join(root, 'provider.sock');
  const key = randomBytes(32);
  const stop = new AbortController();
  const active = ownerSignal
    ? AbortSignal.any([ownerSignal, stop.signal])
    : stop.signal;
  const agents = {
    http: new HttpAgent(agentOptions),
    https: new HttpsAgent(agentOptions),
  };
  const requests = new Set<Promise<void>>();
  let fenced = false;
  const server = createServer((incoming, outgoing) => {
    const handling = handle(incoming, outgoing).finally(() =>
      requests.delete(handling),
    );
    requests.add(handling);
    void handling.catch(() => outgoing.destroy());
  });

  async function handle(incoming: IncomingMessage, outgoing: ServerResponse) {
    const target = allowed.get(
      String(incoming.headers['x-allrice-provider-target']),
    );
    const token = Buffer.from(
      String(incoming.headers['x-allrice-provider-token']),
      'hex',
    );
    if (
      fenced ||
      active.aborted ||
      incoming.method !== 'POST' ||
      incoming.url !== '/' ||
      !target ||
      token.length !== key.length ||
      !timingSafeEqual(token, key)
    ) {
      outgoing.writeHead(403).end();
      return;
    }
    if (options?.once) fenced = true;

    const stopped = new AbortController();
    const signal = AbortSignal.any([active, stopped.signal]);
    const cancel = () => {
      if (!outgoing.writableFinished)
        stopped.abort(Error('BRAND_MEDIA_RELAY_CLOSED'));
    };
    outgoing.once('close', cancel);
    incoming.once('error', cancel);
    incoming.once('aborted', cancel);
    const response = deferred<IncomingMessage>();
    void response.promise.catch(() => {});
    let sent = false;
    let attempted = false;
    let closeUpstream: (() => void) | undefined;
    try {
      await dispatch(async (assertCurrent) => {
        signal.throwIfAborted();
        let body: Buffer | undefined;
        if (assertCurrent) {
          // The image request is a bounded JSON payload. Complete intake
          // before connecting so the expiry check runs at the first write.
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of incoming as AsyncIterable<Buffer>) {
            signal.throwIfAborted();
            size += chunk.length;
            if (size > 32 * 1024 * 1024)
              throw Error('BRAND_MEDIA_REQUEST_TOO_LARGE');
            chunks.push(chunk);
          }
          body = Buffer.concat(chunks, size);
        }
        const completedWrite = deferred<void>();
        const connected = deferred<void>();
        void completedWrite.promise.catch(() => {});
        const usesTls = target.protocol === 'https:';
        const upstream = (usesTls ? requestHttps : requestHttp)(
          target,
          {
            method: 'POST',
            agent: usesTls ? agents.https : agents.http,
            headers: {
              ...publicHeaders(incoming.headers),
              'accept-encoding': 'identity',
            },
            signal,
          },
          response.resolve,
        );
        closeUpstream = () => upstream.destroy();
        // 'finish' is the OS handoff for this exact request. On any earlier
        // cancellation/error, join the request's actual destruction instead.
        let socketClosed: Promise<void> | undefined;
        upstream.on('socket', (socket) => {
          if (!assertCurrent) attempted = true;
          socketClosed = socket.closed
            ? Promise.resolve()
            : new Promise<void>((resolve) =>
                socket.once('close', () => resolve()),
              );
          if (!assertCurrent) return;
          if (socket instanceof TLSSocket) {
            if (socket.authorized) connected.resolve();
            else socket.once('secureConnect', connected.resolve);
          } else if (socket.connecting)
            socket.once('connect', connected.resolve);
          else connected.resolve();
        });
        upstream.once('finish', () => {
          sent = true;
          completedWrite.resolve();
        });
        upstream.on('error', response.reject);
        upstream.once('close', () => {
          if (!sent) {
            void (socketClosed ?? Promise.resolve()).then(() =>
              completedWrite.reject(Error('BRAND_MEDIA_SEND_CLOSED')),
            );
          }
          response.reject(Error('BRAND_MEDIA_UPSTREAM_CLOSED'));
        });
        const deadline = setTimeout(
          () => upstream.destroy(Error('BRAND_MEDIA_SEND_TIMEOUT')),
          10_000,
        ).unref();
        try {
          if (assertCurrent) {
            await Promise.race([connected.promise, completedWrite.promise]);
            signal.throwIfAborted();
            assertProviderBearerCurrent(incoming.headers.authorization);
            assertCurrent();
            attempted = true;
            upstream.end(body);
          } else incoming.pipe(upstream);
          await completedWrite.promise;
        } catch (error) {
          upstream.destroy();
          await completedWrite.promise.catch(() => {});
          throw error;
        } finally {
          clearTimeout(deadline);
          if (!sent) incoming.unpipe(upstream);
        }
      });
      const upstream = await response.promise;
      if (
        upstream.headers['content-encoding'] &&
        upstream.headers['content-encoding'] !== 'identity'
      )
        throw Error('BRAND_MEDIA_RESPONSE_ENCODING');
      outgoing.writeHead(
        upstream.statusCode ?? 502,
        upstream.statusMessage,
        publicHeaders(upstream.headers),
      );
      await pipeline(upstream, outgoing, { signal });
    } catch {
      if (attempted && !outgoing.headersSent) fenced = true;
      closeUpstream?.();
      if (outgoing.headersSent) outgoing.destroy();
      else if (!outgoing.destroyed) {
        outgoing
          .writeHead(403, {
            'x-allrice-send-denied': attempted ? 'unknown' : 'before-send',
          })
          .end();
      }
    } finally {
      outgoing.off('close', cancel);
      incoming.off('error', cancel);
      incoming.off('aborted', cancel);
    }
  }

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    agents.http.destroy();
    agents.https.destroy();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
  let closing: Promise<void> | undefined;
  return {
    descriptor: {
      socketPath,
      token: key.toString('hex'),
    } satisfies BrandMediaRelay,
    close() {
      return (closing ??= (async () => {
        stop.abort();
        agents.http.destroy();
        agents.https.destroy();
        const closed = new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        });
        await Promise.all([closed, ...requests]);
        await rm(root, { recursive: true, force: true });
      })());
    },
  };
}
