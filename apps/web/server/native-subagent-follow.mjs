/* global AbortController */
import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { request } from 'node:http';
import { clearTimeout, setTimeout } from 'node:timers';

import { URL } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  accountDisabledCode,
  accountDisabledSocketCode,
  accountEntrySessionHeader,
  nativeFollowPersonHeader,
  sessionRevocationReasonHeader,
  UuidSchema,
} from '@allrice/contracts';
import { DataAccessError, IdentityError } from '@allrice/database';
import { accountDisabledReply } from '../lib/api-problem.ts';
import { createSseFrameConsumer } from '../app/chatflow/sse-data-consumer.ts';
import { sendCurrentLoginFrame } from './login-socket-publication.mjs';
import { createPendingWork } from './pending-work.mjs';

/** Transport only: the fixed Web GET and Worker still own every read grant. */
export function createNativeSubagentFollowGateway({
  port,
  sendLoginFrame = sendCurrentLoginFrame,
}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error('INVALID_LOOPBACK_PORT');
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    // No application messages are accepted from this read-only browser peer.
    maxPayload: 1,
  });
  const owners = new Set(),
    work = createPendingWork();
  let stopping = false,
    closing;
  const matches = (req) =>
    /^\/api\/v1\/sessions\/[^/?]+\/subagents(?:\?|$)/.test(req.url ?? '');
  return {
    matches,
    upgrade(req, socket, head) {
      const abort = new AbortController();
      const stop = () => abort.abort();
      socket.on('error', stop);
      socket.once('close', stop);
      const reject = (status, frozen) => {
        if (socket.destroyed) return;
        const problem = frozen && accountDisabledReply(frozen);
        const body = problem ? JSON.stringify(problem.body) : '';
        const headers = Object.entries(problem?.headers ?? {})
          .map(([name, value]) => `${name}: ${value}\r\n`)
          .join('');
        socket.end(
          `HTTP/1.1 ${status}\r\nConnection: close\r\n` +
            headers +
            `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
            body,
          () => socket.destroy(),
        );
      };
      if (stopping) {
        reject('503 Service Unavailable');
        return Promise.resolve();
      }
      let url, headers;
      try {
        const origin = new URL(String(req.headers.origin));
        if (
          origin.origin !== req.headers.origin ||
          origin.host !== req.headers.host ||
          (origin.protocol !== 'https:' &&
            !(
              origin.protocol === 'http:' &&
              ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
            )) ||
          req.headers['sec-fetch-site'] === 'cross-site' ||
          req.method !== 'GET' ||
          req.headers.upgrade?.toLowerCase() !== 'websocket' ||
          !matches(req)
        )
          throw Error('NATIVE_FOLLOW_ORIGIN');
        url = new URL(req.url, origin);
        const allowed = [
          'organizationId',
          'workspaceId',
          'childId',
          'follow',
          'liveOnly',
        ];
        if (
          url.hash ||
          url.pathname !== req.url.split('?')[0] ||
          url.searchParams.get('follow') !== 'true' ||
          !url.searchParams.get('organizationId') ||
          !url.searchParams.get('workspaceId') ||
          (url.searchParams.has('liveOnly') &&
            url.searchParams.get('liveOnly') !== 'true') ||
          [...url.searchParams.keys()].some(
            (key) =>
              !allowed.includes(key) ||
              url.searchParams.getAll(key).length !== 1,
          )
        )
          throw Error('NATIVE_FOLLOW_TARGET');
        headers = {
          host: req.headers.host,
          origin: req.headers.origin,
          cookie: req.headers.cookie ?? '',
          'x-allrice-organization-id': url.searchParams.get('organizationId'),
          'x-allrice-workspace-id': url.searchParams.get('workspaceId'),
        };
        url.searchParams.delete('organizationId');
      } catch {
        reject('403 Forbidden');
        return Promise.resolve();
      }
      owners.add(abort);
      return work.run(async () => {
        let upstream, response, ws;
        try {
          response = await new Promise((resolve, reject) => {
            upstream = request(
              {
                hostname: '127.0.0.1',
                port,
                method: 'GET',
                path: url.pathname + url.search,
                headers,
                signal: abort.signal,
              },
              resolve,
            );
            upstream.on('error', reject);
            upstream.end();
          });
          if (
            response.statusCode !== 200 ||
            !response.headers['content-type']?.startsWith('text/event-stream')
          ) {
            const frozen =
              response.statusCode === 403 &&
              response.headers[sessionRevocationReasonHeader] ===
                accountDisabledCode
                ? UuidSchema.safeParse(
                    response.headers[accountEntrySessionHeader],
                  ).data
                : undefined;
            reject(
              [401, 403, 404].includes(response.statusCode)
                ? `${response.statusCode} Unauthorized`
                : '503 Service Unavailable',
              frozen,
            );
            return;
          }
          const login = {
            loginSessionId: UuidSchema.parse(
              response.headers[accountEntrySessionHeader],
            ),
            personId: UuidSchema.parse(
              response.headers[nativeFollowPersonHeader],
            ),
            organizationId: headers['x-allrice-organization-id'],
            workspaceId: headers['x-allrice-workspace-id'],
            sessionId: decodeURIComponent(url.pathname.split('/')[4]),
          };
          abort.signal.throwIfAborted();
          wss.handleUpgrade(req, socket, head, (peer) => {
            ws = peer;
          });
          if (!ws) throw Error('NATIVE_FOLLOW_UPGRADE');
          ws.on('message', stop);
          const consume = createSseFrameConsumer();
          for await (const chunk of response) {
            const frames = consume(chunk);
            if (!frames.length) continue;
            const bytes = Buffer.from(frames.join('\n\n') + '\n\n');
            await sendLoginFrame(
              login,
              abort.signal,
              () =>
                new Promise((resolve, reject) => {
                  ws.send(bytes, { binary: true }, (error) => {
                    if (error) reject(error);
                    else resolve();
                  });
                }),
            );
          }
          ws.close(1000);
        } catch (error) {
          if (!ws) reject('503 Service Unavailable');
          else if (
            error instanceof IdentityError &&
            error.code === 'account_disabled'
          ) {
            const deadline = setTimeout(() => ws.terminate(), 500).unref();
            const closed = once(ws, 'close').catch(() => undefined);
            ws.close(accountDisabledSocketCode, error.loginSessionId);
            await closed;
            clearTimeout(deadline);
          } else if (error instanceof DataAccessError) {
            ws.close(error.code === 'authentication_required' ? 4401 : 4403);
          } else ws.terminate();
        } finally {
          response?.destroy();
          upstream?.destroy();
          owners.delete(abort);
        }
      });
    },
    close() {
      if (closing) return closing;
      stopping = true;
      for (const abort of owners) abort.abort();
      for (const ws of wss.clients) ws.terminate();
      closing = work
        .drain()
        .then(() => new Promise((resolve) => wss.close(resolve)));
      return closing;
    },
  };
}
