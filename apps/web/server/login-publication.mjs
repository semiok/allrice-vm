/* global AbortController */
import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { URL } from 'node:url';
import { accountDisabledCode } from '@allrice/contracts';
import {
  publishCurrentDEntryLogins,
  readAccountDisabledLogin,
  withDEntryLoginHttpPublication,
} from '@allrice/database';
import { accountDisabledReply } from '../lib/api-problem.ts';

const eventsPath =
  /^\/api\/v1\/(?:runs\/[^/]+\/events|sessions\/[^/]+\/subagents)\/?$/u;

export function handleDEntryLoginHttp(
  request,
  response,
  handle,
  publish = publishCurrentDEntryLogins,
  readDisabled = readAccountDisabledLogin,
) {
  let path;
  try {
    path = decodeURIComponent(
      new URL(request.url ?? '/', 'http://localhost').pathname,
    ).replace(/\/{2,}/gu, '/');
  } catch {
    return handle();
  }
  if (request.method !== 'GET' || !eventsPath.test(path)) return handle();

  return withDEntryLoginHttpPublication((current) => {
    const stop = new AbortController();
    response.once('close', () => stop.abort());
    const write = response.write.bind(response);
    const end = response.end.bind(response);
    const head = response.writeHead.bind(response);
    const flush = response.flushHeaders.bind(response);
    let writing = false;
    let ending = false;
    let stopped = false;
    let pending = Promise.resolve();

    const protectedReply = () =>
      !writing && current() && response.statusCode === 200;

    function native(send) {
      writing = true;
      try {
        return send();
      } finally {
        writing = false;
      }
    }

    async function deny(login, unavailable = false) {
      stopped = true;
      const frozen = unavailable
        ? undefined
        : await readDisabled(login).catch(() => undefined);
      if (stop.signal.aborted || response.destroyed || response.writableEnded)
        return;
      native(() => {
        if (response.headersSent) {
          if (
            frozen &&
            String(response.getHeader('content-type')).startsWith(
              'text/event-stream',
            ) &&
            !response.hasHeader('content-encoding') &&
            !response.hasHeader('content-length')
          ) {
            end(
              'event: account-disabled\ndata: ' +
                JSON.stringify({
                  code: accountDisabledCode,
                  loginSessionId: frozen,
                }) +
                '\n\n',
            );
          } else response.destroy();
          return;
        }
        for (const name of response.getHeaderNames())
          response.removeHeader(name);
        const failure = frozen && accountDisabledReply(frozen);
        response.statusMessage = undefined;
        head(
          failure?.status ?? (unavailable ? 503 : 401),
          failure?.headers ?? {
            'cache-control': 'private, no-store',
            'content-type': 'application/json',
          },
        );
        end(
          JSON.stringify(
            failure?.body ?? {
              error: {
                code: unavailable
                  ? 'TEMPORARILY_UNAVAILABLE'
                  : 'AUTHENTICATION_REQUIRED',
              },
            },
          ),
        );
      });
    }

    function queue(send, notifyDrain) {
      const login = current();
      pending = pending
        .then(async () => {
          if (stopped || stop.signal.aborted) return;
          if (response.writableNeedDrain)
            await once(response, 'drain', { signal: stop.signal });
          let handedOff = false;
          let ready = false;
          await publish([login], stop.signal, (live) => {
            stop.signal.throwIfAborted();
            if (!live.has(login.loginSessionId) || response.destroyed) return;
            handedOff = true;
            ready = native(send);
          });
          if (!handedOff) await deny(login);
          else if (notifyDrain && ready && !response.destroyed)
            response.emit('drain');
        })
        .catch(() => deny(login, true));
    }

    response.writeHead = (status, reason, headers) => {
      response.statusCode = status;
      if (!protectedReply()) return head(status, reason, headers);
      if (typeof reason === 'string') response.statusMessage = reason;
      const fields = typeof reason === 'string' ? headers : reason;
      if (Array.isArray(fields)) {
        for (let index = 0; index < fields.length; index += 2)
          response.appendHeader(fields[index], fields[index + 1]);
      } else {
        for (const [name, value] of Object.entries(fields ?? {}))
          response.setHeader(name, value);
      }
      return response;
    };
    response.flushHeaders = () => {
      if (!protectedReply()) flush();
    };
    response.write = (chunk, ...args) => {
      if (!protectedReply()) return write(chunk, ...args);
      const bytes = typeof chunk === 'string' ? chunk : Buffer.from(chunk);
      if (!ending) queue(() => write(bytes, ...args), true);
      return false;
    };
    response.end = (chunk, ...args) => {
      if (!protectedReply()) return end(chunk, ...args);
      if (!ending) {
        ending = true;
        const bytes = ArrayBuffer.isView(chunk) ? Buffer.from(chunk) : chunk;
        queue(() => end(bytes, ...args), false);
      }
      return response;
    };
    return handle();
  });
}
