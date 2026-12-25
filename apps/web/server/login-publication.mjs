/* global AbortController */
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { URL } from 'node:url';
import {
  accountDisabledCode,
  withheldWriteReceiptHeader,
} from '@allrice/contracts';
import {
  DataAccessError,
  IdentityError,
  publishCurrentDEntryLogins,
  readAccountDisabledLogin,
  withDEntryLoginHttpPublication,
} from '@allrice/database';
import { accountDisabledReply } from '../lib/api-problem.ts';

const protectedPath =
  /^\/api\/v1\/(?:runs\/[^/]+\/events|sessions\/[^/]+\/subagents|d-entry\/sidebar-browser|employee-instances|admin\/organizations\/[^/]+\/people\/[^/]+\/status)\/?$/u;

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
  if (!protectedPath.test(path)) return handle();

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
      !writing &&
      current() &&
      response.statusCode >= 200 &&
      response.statusCode < 300 &&
      response.statusCode !== 204;

    function native(send) {
      writing = true;
      try {
        return send();
      } finally {
        writing = false;
      }
    }

    async function deny(login, error) {
      stopped = true;
      let status = 401;
      let frozen;
      if (error instanceof IdentityError && error.code === 'account_disabled') {
        frozen = error.loginSessionId;
      } else if (error instanceof DataAccessError) {
        status =
          error.code === 'authentication_required'
            ? 401
            : error.code === 'not_found'
              ? 404
              : 403;
      } else if (error) status = 503;
      else frozen = await readDisabled(login).catch(() => undefined);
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
        head(failure?.status ?? status, {
          'cache-control': 'private, no-store',
          'content-type': 'application/json',
          ...failure?.headers,
          ...(login.committedWrite && { [withheldWriteReceiptHeader]: '1' }),
        });
        end(
          JSON.stringify(
            failure?.body ?? {
              error: {
                code:
                  {
                    401: 'AUTHENTICATION_REQUIRED',
                    403: 'AUTHORIZATION_DENIED',
                    404: 'RESOURCE_NOT_FOUND',
                  }[status] ?? 'DEPENDENCY_UNAVAILABLE',
                message: 'The selected response is unavailable',
                requestId: randomUUID(),
                retryable: status === 503,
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
          const write = () => {
            stop.signal.throwIfAborted();
            if (response.destroyed) return;
            handedOff = true;
            ready = native(send);
          };
          if (login.publish) await login.publish(stop.signal, write);
          else
            await publish([login], stop.signal, (live) => {
              if (live.has(login.loginSessionId)) write();
            });
          if (!handedOff) await deny(login);
          else if (notifyDrain && ready && !response.destroyed)
            response.emit('drain');
        })
        .catch((error) => deny(login, error));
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
