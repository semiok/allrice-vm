import { constants as bufferLimits } from 'node:buffer';
import {
  request,
  Agent,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from 'node:http';
import { Readable, type Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  accountAttachmentBinary,
  accountAttachmentMaxBytes,
  accountPreviewMaxBytes,
  accountPromptImageBytes,
  ImageMediaTypeSchema,
  type AccountAttachmentQuery,
} from '@allrice/contracts';
import WebSocket from 'ws';
import type {
  ConnectionWebSocket,
  RpcFetch,
} from '@deepseek-ai/dsh-client-connection/client';
import { createLinkedAbortSignal, PersonVmError } from '@allrice/person-vm';
import {
  AccountAttachmentFailure,
  attachmentErrorType,
  logAccountAttachment,
  type AccountAttachmentBody,
} from './attachment-diagnostics.js';
import { z } from 'zod';
import {
  scopedPromptSendAuthorization,
  type AuthorizeNativeSend,
} from './account-prompt-scope.js';

export const nativeIndexByteLimit = 1024 * 1024;
// Interactive reads keep the public catalog budget, including session previews.
export const nativeFullSessionCatalogByteLimit = bufferLimits.MAX_LENGTH;
// rc.2 includes retained projection previews in both session reads.
const nativeActivityHistoryByteLimit = 8 * 1024 * 1024;
// Match the rc.2 HTTP bridge body budget for interactive schedule replies.
export const nativePageRpcByteLimit = 300 * 1024 * 1024;
const accountFileAttachmentReceipt = z.strictObject({
  ok: z.literal(true),
  value: z.strictObject({
    receiptId: z.uuid(),
    file: z.strictObject({
      attachmentId: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      name: z.string().min(1).max(255),
      bytes: z.int().nonnegative().max(accountAttachmentMaxBytes),
    }),
  }),
});
const accountImageAttachmentReceipt = z.strictObject({
  ok: z.literal(true),
  value: z.strictObject({
    receiptId: z.uuid(),
    image: z.strictObject({
      attachmentId: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      mediaType: ImageMediaTypeSchema,
      name: z.string().min(1).max(255).optional(),
      bytes: z.int().positive().max(accountPromptImageBytes),
      width: z.int().positive(),
      height: z.int().positive(),
      originalDimensions: z
        .strictObject({
          width: z.int().positive(),
          height: z.int().positive(),
        })
        .optional(),
    }),
  }),
});
const nativeUnaryByteLimits: Partial<Record<NativeOwnedUnary, number>> = {
  'session/create': 16 * 1024,
  'session/list': nativeActivityHistoryByteLimit,
  'session/projections': nativeActivityHistoryByteLimit,
  'schedule/history': nativeActivityHistoryByteLimit,
};

export type NativeOwnedUnary =
  | 'session/create'
  | 'models/catalog'
  | 'session/list'
  | 'session/projections'
  | 'workspace/create'
  | 'goals/get'
  | 'terminal/list'
  | 'schedule/catalog'
  | 'schedule/history'
  | 'schedule/edit'
  | 'schedule/view';

export type NativeWebSocketTiming = {
  connectedMs: number;
  receivedPings: number;
  lastPingAgeMs?: number;
};

/** Dedicated outbound resources; never the global fetch pool or a listener. */
export function nativeWebTransport(
  origin: string,
  signal: AbortSignal,
  lost: (diagnostic: {
    error: unknown;
    closeCode: number;
    httpStatus: number | undefined;
    timing?: NativeWebSocketTiming;
  }) => void,
  observeStartup?: (
    error: unknown,
    status: number | undefined,
    failed: boolean,
    source: 'http' | 'websocket',
  ) => void | Promise<void>,
) {
  const sockets = new Set<Duplex>(),
    websockets = new Set<WebSocket>();
  const calls = new Set<ClientRequest>();
  const joins = new Set<Promise<void>>();
  let cookie: string | undefined,
    indexCookie: string | undefined,
    closing = false;
  function observe(
    error: unknown,
    status?: number,
    failed = true,
    source: 'http' | 'websocket' = 'http',
  ) {
    try {
      return observeStartup?.(error, status, failed, source);
    } catch {
      // Observability cannot change the native transport outcome.
    }
  }
  function joined(promise: Promise<void>) {
    joins.add(promise);
    void promise.then(() => joins.delete(promise));
  }
  function socketJoin(socket: Duplex) {
    if (sockets.has(socket)) return;
    sockets.add(socket);
    joined(
      new Promise((done) =>
        socket.once('close', () => {
          sockets.delete(socket);
          done();
        }),
      ),
    );
  }
  function newAgent(ownSocket?: (socket: Duplex) => void) {
    return new (class extends Agent {
      override createConnection(
        ...args: Parameters<Agent['createConnection']>
      ) {
        const socket = super.createConnection(...args);
        if (socket) {
          socketJoin(socket);
          ownSocket?.(socket);
        }
        return socket;
      }
    })({ keepAlive: false });
  }
  const agent = newAgent();
  function requestJoin(call: ClientRequest) {
    calls.add(call);
    joined(
      new Promise((done) =>
        call.once('close', () => {
          calls.delete(call);
          done();
        }),
      ),
    );
    call.on('socket', socketJoin);
  }
  function target(input: string | URL) {
    signal.throwIfAborted();
    const url = new URL(input, origin);
    if (
      closing ||
      url.origin !== new URL(origin).origin ||
      url.username ||
      url.password
    )
      throw new PersonVmError('PROVIDER_FAILED');
    return url;
  }
  function prepareRequest(
    input: string | URL,
    init: Parameters<RpcFetch>[1],
    receive: (response: IncomingMessage) => void,
    connectionPool = agent,
    credential: 'api' | 'index' | 'none' = 'api',
    streamBody?: AsyncIterable<Uint8Array>,
  ) {
    const url = target(input);
    const headers = new Headers(init.headers);
    headers.set('host', url.host);
    headers.set('origin', new URL(origin).origin);
    headers.delete('cookie');
    const selected =
      credential === 'api'
        ? cookie
        : credential === 'index'
          ? indexCookie
          : undefined;
    if (selected) headers.set('cookie', selected);
    const callSignal = init.signal ?? signal;
    // Native Connection unary calls provide their already encoded JSON string.
    const body = init.body;
    if (body !== undefined && body !== null && typeof body !== 'string')
      throw new PersonVmError('PROVIDER_FAILED');
    const call = request(
      url,
      {
        method: init.method,
        headers: Object.fromEntries(headers),
        agent: connectionPool,
        signal: callSignal,
      },
      receive,
    );
    requestJoin(call);
    return {
      call,
      send: () =>
        streamBody
          ? pipeline(Readable.from(streamBody), call, { signal: callSignal })
          : void call.end(body),
    };
  }
  const requestResponse = (
    input: Parameters<RpcFetch>[0],
    init: Parameters<RpcFetch>[1],
    credential: 'api' | 'index' | 'none',
    rpc = false,
  ): Promise<Response> =>
    new Promise((resolve, reject) => {
      let status: number | undefined;
      let responded = false;
      const rejectResponse = (error?: unknown) => {
        if (!responded) observe(error, status);
        reject(new PersonVmError('PROVIDER_FAILED'));
      };
      const link = createLinkedAbortSignal(
        init.signal ? [signal, init.signal] : [signal],
      );
      try {
        const { call, send } = prepareRequest(
          input,
          { ...init, signal: link.signal },
          (response) => {
            status = response.statusCode;
            observe(undefined, status, false);
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('error', rejectResponse);
            response.on('end', () => {
              try {
                const output = new Headers();
                for (const [key, value] of Object.entries(response.headers))
                  for (const item of Array.isArray(value)
                    ? value
                    : value === undefined
                      ? []
                      : [value])
                    output.append(key, item);
                const body = Buffer.concat(chunks);
                const result = new Response(
                  body.length ? Uint8Array.from(body).buffer : null,
                  { status: response.statusCode!, headers: output },
                );
                responded = true;
                if (rpc) observe(undefined, result.status, !result.ok);
                resolve(result);
              } catch (error) {
                rejectResponse(error);
              }
            });
          },
          agent,
          credential,
        );
        // A closed, unanswered request is not a reply.
        call.once('close', () => {
          link.dispose();
          rejectResponse();
        });
        call.on('error', rejectResponse);
        const authorize = rpc
          ? scopedPromptSendAuthorization(call.path)
          : undefined;
        if (authorize) {
          void authorize(() => {
            link.signal.throwIfAborted();
            if (call.destroyed) throw new PersonVmError('PROVIDER_FAILED');
            send();
          }).catch((error: unknown) => {
            reject(error);
            call.destroy();
          });
        } else send();
      } catch (error) {
        link.dispose();
        rejectResponse(error);
      }
    });
  const fetch: RpcFetch = (input, init) =>
    requestResponse(input, init, 'api', true);
  /** Each finite proof reads only its own bounded response and keeps
   * ownership through physical shutdown. */
  async function readOwned(
    input: URL,
    caller: AbortSignal,
    bounds: {
      maxBytes: number;
      exact?: number;
      credential: 'none' | 'index' | 'api';
      accepts(response: IncomingMessage): boolean;
      body?: string;
      streamBody?: AsyncIterable<Uint8Array>;
      beforeSend?: () => void;
      authorizeSend?: AuthorizeNativeSend;
      headers?: Readonly<Record<string, string>>;
      onChunk?(chunk: Buffer): void;
      transferFailure?(error: unknown, status?: number): Error;
    },
  ): Promise<{ data: Buffer; headers: IncomingHttpHeaders }> {
    using activeLink = createLinkedAbortSignal([signal, caller]);
    const active = activeLink.signal;
    active.throwIfAborted();
    const fixed =
      bounds.exact === undefined ? undefined : Buffer.allocUnsafe(bounds.exact);
    const chunks: Buffer[] = [];
    return await new Promise((resolve, reject) => {
      let received = 0;
      let responseStatus: number | undefined;
      let complete: IncomingHttpHeaders | undefined;
      let failure: { reason: unknown; audit?: Promise<void> } | undefined;
      let physicalClose: Promise<void> | undefined;
      // This agent owns exactly this request, even when the request dies
      // before Node assigns the already created socket to ClientRequest.
      const connection = newAgent((socket) => {
        physicalClose = new Promise<void>((done) => {
          if (socket.closed) done();
          else socket.once('close', done);
        });
      });
      const fail = (error?: unknown) => {
        if (failure) return failure.audit;
        const transferFailure = bounds.transferFailure?.(
          active.aborted ? active.reason : error,
          responseStatus,
        );
        const reason = active.aborted
          ? active.reason
          : (transferFailure ?? new PersonVmError('PROVIDER_FAILED'));
        const audit = observe(active.aborted ? reason : error, responseStatus);
        failure = { reason, audit: audit || undefined };
        return audit;
      };
      function discard(response: IncomingMessage, audit: void | Promise<void>) {
        if (audit) {
          const destroy = () => {
            response.destroy();
          };
          void audit.then(destroy, destroy);
        } else response.destroy();
      }
      const { call, send } = prepareRequest(
        input,
        {
          method:
            bounds.body === undefined && !bounds.streamBody ? 'GET' : 'POST',
          headers: {
            connection: 'close',
            ...bounds.headers,
            ...(bounds.body !== undefined && {
              'content-type': 'application/json',
            }),
          },
          body: bounds.body,
          signal: active,
        },
        (response) => {
          responseStatus = response.statusCode;
          observe(undefined, responseStatus, false);
          response.once('error', fail);
          const declared = response.headers['content-length'];
          if (
            !bounds.accepts(response) ||
            (declared !== undefined &&
              /^\d+$/.test(declared) &&
              (bounds.exact === undefined
                ? BigInt(declared) > BigInt(bounds.maxBytes)
                : BigInt(declared) !== BigInt(bounds.exact)))
          ) {
            discard(response, fail());
            return;
          }
          response.on('data', (chunk: Buffer) => {
            if (failure) return;
            if (chunk.length > bounds.maxBytes - received) {
              discard(response, fail());
              return;
            }
            if (fixed) chunk.copy(fixed, received);
            else chunks.push(chunk);
            received += chunk.length;
            try {
              bounds.onChunk?.(chunk);
            } catch (reason) {
              const audit = observe(reason, responseStatus);
              failure = { reason, audit: audit || undefined };
              discard(response, audit);
            }
          });
          response.once('end', () => {
            if (bounds.exact !== undefined && received !== bounds.exact) fail();
            else complete = response.headers;
          });
        },
        connection,
        bounds.credential,
        bounds.streamBody,
      );
      call.on('error', fail);
      let authorizedSend: Promise<void> | undefined;
      call.once('close', () => {
        void (async () => {
          await authorizedSend;
          await upload;
          await physicalClose;
          if (active.aborted || !complete) fail();
          // Preserve the actual socket join. An explicit local teardown can
          // follow the bounded startup audit when a diagnostic was needed.
          if (failure?.audit) await failure.audit.catch(() => {});
          connection.destroy();
          if (failure) reject(failure.reason);
          else if (complete)
            resolve({
              data: fixed ?? Buffer.concat(chunks, received),
              headers: complete,
            });
        })();
      });
      let upload: Promise<void> | undefined;
      const write = () => {
        active.throwIfAborted();
        if (call.destroyed) throw new PersonVmError('PROVIDER_FAILED');
        bounds.beforeSend?.();
        upload = send()?.catch((error: unknown) => {
          fail(error);
        });
      };
      const rejectedWrite = (reason: unknown) => {
        failure ??= { reason };
        call.destroy();
      };
      if (bounds.authorizeSend)
        authorizedSend = bounds.authorizeSend(write).catch(rejectedWrite);
      else {
        try {
          write();
        } catch (error) {
          rejectedWrite(error);
        }
      }
    });
  }
  async function readExact(
    input: URL,
    bytes: number,
    caller: AbortSignal,
  ): Promise<Uint8Array> {
    signal.throwIfAborted();
    caller.throwIfAborted();
    if (!Number.isSafeInteger(bytes) || bytes < 1)
      throw new PersonVmError('PROVIDER_FAILED');
    return (
      await readOwned(input, caller, {
        maxBytes: bytes,
        exact: bytes,
        credential: 'none',
        accepts: ({ statusCode }) => statusCode === 200,
      })
    ).data;
  }
  return {
    fetch,
    readExact,
    async uploadAccountAttachment(
      secret: string,
      input: AccountAttachmentQuery & { operationId: string },
      body: AccountAttachmentBody,
      caller: AbortSignal,
    ) {
      if (!cookie) {
        logAccountAttachment(
          input.operationId,
          'worker-guest',
          undefined,
          'missing-native-cookie',
        );
        throw new AccountAttachmentFailure('transport');
      }
      const url = new URL('api/allrice-account/attachment', origin);
      url.search = new URLSearchParams({
        sessionId: input.sessionId,
        operationId: input.operationId,
        ...(input.name !== undefined && { name: input.name }),
        ...(input.mediaType !== undefined && { mediaType: input.mediaType }),
      }).toString();
      const intake = new AbortController();
      const { data } = await readOwned(url, caller, {
        maxBytes: 16 * 1024,
        credential: 'api',
        streamBody: body(intake.signal),
        headers: {
          'content-type': accountAttachmentBinary,
          'x-allrice-account-control': secret,
        },
        accepts: ({ statusCode }) => statusCode === 200,
        transferFailure(error, status) {
          intake.abort();
          const rejected = status !== undefined && status !== 200;
          logAccountAttachment(
            input.operationId,
            'worker-guest',
            status,
            rejected ? 'guest-http' : attachmentErrorType(error),
          );
          return error instanceof AccountAttachmentFailure
            ? error
            : new AccountAttachmentFailure(
                rejected ? 'guest-http' : 'transport',
                status,
              );
        },
      });
      try {
        const receipt =
          input.mediaType === undefined
            ? accountFileAttachmentReceipt
            : accountImageAttachmentReceipt;
        const value = receipt.parse(JSON.parse(data.toString('utf8')));
        logAccountAttachment(input.operationId, 'worker-guest', 200);
        return value;
      } catch {
        logAccountAttachment(
          input.operationId,
          'worker-guest',
          200,
          'invalid-receipt',
        );
        throw new AccountAttachmentFailure('invalid-receipt');
      }
    },
    async readAccountPreview(
      secret: string,
      body: string,
      caller: AbortSignal,
    ) {
      if (!cookie) throw new PersonVmError('PROVIDER_FAILED');
      const { data, headers } = await readOwned(
        new URL('api/allrice-account/preview', origin),
        caller,
        {
          maxBytes: accountPreviewMaxBytes + 512,
          credential: 'api',
          body,
          headers: { 'x-allrice-account-control': secret },
          accepts: ({ statusCode, headers }) =>
            statusCode === 404 ||
            (statusCode === 200 &&
              headers['content-type'] === 'application/octet-stream'),
        },
      );
      return headers['content-type'] === 'application/octet-stream'
        ? data
        : null;
    },
    async readAccountControl(
      secret: string,
      body: string,
      caller: AbortSignal,
      beforeSend?: () => void,
      authorizeSend?: AuthorizeNativeSend,
    ) {
      if (!cookie) throw new PersonVmError('PROVIDER_FAILED');
      const acceptsStatus = (status: number | undefined) =>
        status === 200 || status === 409 || status === 404;
      const { data } = await readOwned(
        new URL('api/allrice-account/control', origin),
        caller,
        {
          maxBytes: 1024 * 1024,
          credential: 'api',
          body,
          headers: { 'x-allrice-account-control': secret },
          accepts: ({ statusCode }) => acceptsStatus(statusCode),
          beforeSend,
          authorizeSend,
          transferFailure(error, status) {
            const cause =
              status === undefined || acceptsStatus(status)
                ? error
                : Object.assign(
                    new Error('Native account control HTTP failure'),
                    {
                      name: 'NativeAccountControlHttpError',
                      status,
                    },
                  );
            return new PersonVmError('PROVIDER_FAILED', { cause });
          },
        },
      );
      return data.length
        ? (JSON.parse(data.toString('utf8')) as unknown)
        : null;
    },
    async readManagedModelProof(
      body: string,
      caller: AbortSignal,
      image = false,
      onChunk?: (chunk: Buffer) => void,
      streamBytes?: number,
    ) {
      if (!cookie) throw new PersonVmError('PROVIDER_FAILED');
      const { data } = await readOwned(
        new URL('api/allrice-managed-model/current', origin),
        caller,
        {
          maxBytes: image
            ? Math.ceil((20 * 1024 * 1024 * 4) / 3) + 16_384
            : (streamBytes ?? 24 * 1024),
          credential: 'api',
          body,
          onChunk,
          accepts: ({ statusCode, headers }) =>
            onChunk
              ? statusCode === 200 &&
                headers['content-type'] === 'text/plain; charset=utf-8'
              : statusCode === 200 || statusCode === 404,
        },
      );
      return data.length ? data.toString('utf8') : null;
    },
    async readUnaryReply(
      method: NativeOwnedUnary,
      body: string,
      caller: AbortSignal,
      maxBytes = nativeUnaryByteLimits[method] ?? nativeIndexByteLimit,
    ) {
      if (!cookie) throw new PersonVmError('PROVIDER_FAILED');
      const { data } = await readOwned(
        new URL('api/' + method, origin),
        caller,
        {
          maxBytes,
          credential: 'api',
          body,
          accepts: ({ statusCode, headers }) =>
            statusCode === 200 &&
            headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() ===
              'application/json',
        },
      );
      return data.toString('utf8');
    },
    async authenticate(authenticatedUrl: string) {
      const url = target(authenticatedUrl);
      url.pathname = '/connect';
      url.searchParams.set('interactions', 'none');
      const response = await requestResponse(
        url,
        { method: 'GET', redirect: 'manual' },
        'api',
      );
      const values = response.headers.getSetCookie();
      if (
        response.status !== 302 ||
        response.headers.get('location') !== './api/remote.mux' ||
        values.length !== 1
      ) {
        observe(undefined, response.status);
        throw new PersonVmError('PROVIDER_FAILED');
      }
      cookie = values[0]!.split(';', 1)[0]!;
    },
    async authenticateIndex(authenticatedUrl: string) {
      const url = target(authenticatedUrl);
      if (url.pathname !== '/') throw new PersonVmError('PROVIDER_FAILED');
      const response = await readOwned(url, signal, {
        maxBytes: 4096,
        credential: 'none',
        accepts: ({ statusCode, headers }) =>
          statusCode === 303 &&
          headers.location === './' &&
          headers['set-cookie']?.length === 1,
      });
      indexCookie = response.headers['set-cookie']![0]!.split(';', 1)[0]!;
    },
    async readIndex(signal: AbortSignal) {
      if (!indexCookie) throw new PersonVmError('PROVIDER_FAILED');
      const { data } = await readOwned(new URL('/', origin), signal, {
        maxBytes: nativeIndexByteLimit,
        credential: 'index',
        accepts: ({ statusCode, headers }) =>
          statusCode === 200 &&
          headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() ===
            'text/html',
      });
      return data.toString('utf8');
    },
    createWebSocket(input: string): ConnectionWebSocket {
      const url = new URL(input);
      const http = new URL(url);
      http.protocol = 'http:';
      target(http);
      if (
        url.protocol !== 'ws:' ||
        url.pathname !== '/api/remote.mux' ||
        url.search ||
        !cookie
      )
        throw new PersonVmError('PROVIDER_FAILED');
      let socket: WebSocket;
      let responseStatus: number | undefined;
      let socketError: unknown;
      let openedAt: number | undefined;
      let lastPingAt: number | undefined;
      let receivedPings = 0;
      try {
        socket = new WebSocket(url, {
          agent,
          finishRequest(call) {
            requestJoin(call);
            // A normal listener on ws's unexpected-response event would
            // take ownership of rejection. Observe the HTTP response only.
            const captureStatus = (response: IncomingMessage) => {
              responseStatus = response.statusCode;
              observe(undefined, responseStatus, false, 'websocket');
            };
            call.prependListener('response', captureStatus);
            call.prependListener('upgrade', captureStatus);
            call.end();
          },
          headers: {
            Cookie: cookie,
            Host: url.host,
            Origin: new URL(origin).origin,
          },
        });
      } catch (error) {
        observe(error, responseStatus, true, 'websocket');
        throw new PersonVmError('PROVIDER_FAILED');
      }
      websockets.add(socket);
      socket.once('open', () => {
        openedAt = performance.now();
      });
      socket.on('ping', () => {
        lastPingAt = performance.now();
        receivedPings++;
      });
      socket.on('error', (error) => {
        socketError ??= error;
        observe(error, responseStatus, true, 'websocket');
      });
      joined(
        new Promise((done) =>
          socket.once('close', (closeCode) => {
            websockets.delete(socket);
            if (!closing) {
              observe(
                new PersonVmError('PROVIDER_FAILED'),
                responseStatus,
                true,
                'websocket',
              );
              const now = performance.now();
              lost({
                error: socketError,
                closeCode,
                httpStatus: responseStatus,
                ...(openedAt === undefined
                  ? {}
                  : {
                      timing: {
                        connectedMs: Math.round(now - openedAt),
                        receivedPings,
                        lastPingAgeMs:
                          lastPingAt === undefined
                            ? undefined
                            : Math.round(now - lastPingAt),
                      },
                    }),
              });
            }
            done();
          }),
        ),
      );
      return socket as unknown as ConnectionWebSocket;
    },
    async close() {
      closing = true;
      cookie = undefined;
      indexCookie = undefined;
      agent.destroy();
      for (const call of calls) call.destroy();
      for (const socket of sockets) socket.destroy();
      for (const socket of websockets) socket.terminate();
      while (joins.size) await Promise.all([...joins]);
    },
  };
}
