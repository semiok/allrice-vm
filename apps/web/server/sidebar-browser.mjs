/* global AbortController, AbortSignal, fetch */
import { once } from 'node:events';
import process from 'node:process';
import {
  clearInterval,
  clearTimeout,
  setInterval,
  setTimeout,
} from 'node:timers';
import { URL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import {
  parseSidebarBrowserTarget,
  sidebarBrowserEnabled,
  sidebarBrowserFrameBytes,
  sidebarBrowserPayloadBytes,
  sidebarBrowserSocketPath,
  sidebarBrowserWorkerPath,
} from '@allrice/contracts';
import {
  authenticateSession,
  readDEntrySidebarBrowser,
  requireDEntryNativeIdentity,
  subscribeDEntryScopedChanges,
} from '@allrice/database';
import { createPendingWork } from './pending-work.mjs';

export function sidebarBrowserOrigin(request) {
  try {
    const origin = new URL(request.headers.origin);
    return (
      request.method === 'GET' &&
      request.headers.upgrade?.toLowerCase() === 'websocket' &&
      request.headers['sec-fetch-site'] !== 'cross-site' &&
      origin.origin === request.headers.origin &&
      origin.host === request.headers.host &&
      (origin.protocol === 'https:' ||
        (origin.protocol === 'http:' &&
          ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)))
    );
  } catch {
    return false;
  }
}

export function createSidebarBrowserGateway({ port, browserSession }) {
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: sidebarBrowserPayloadBytes,
  });
  const owners = new Set();
  const work = createPendingWork();
  let closing;
  return {
    matches: (req) => req.url?.split('?')[0] === sidebarBrowserSocketPath,
    upgrade(request, socket, head) {
      if (
        closing ||
        !sidebarBrowserEnabled() ||
        !sidebarBrowserOrigin(request) ||
        request.url.length > 1200 ||
        owners.size >= 128
      ) {
        socket.end(
          'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
        );
        return Promise.resolve();
      }
      const controller = new AbortController();
      const signal = controller.signal;
      let upstream, client, unwatch, expires, revalidate;
      let denied = false;
      let suspended = false;
      let generation = 0;
      const stop = () => {
        if (signal.aborted) return;
        controller.abort();
        owners.delete(stop);
        clearTimeout(expires);
        clearInterval(revalidate);
        unwatch?.();
        upstream?.terminate();
        if (client) client.terminate();
        else if (!denied) socket.destroy();
      };
      const reject = () => {
        if (!client && !socket.destroyed) {
          denied = true;
          socket.end(
            'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
          );
        }
        stop();
      };
      owners.add(stop);
      socket.on('error', stop);
      socket.once('close', stop);
      return work.run(async () => {
        const startup = setTimeout(reject, 8000).unref();
        try {
          const queried = new URL(request.url, request.headers.origin);
          const binding = parseSidebarBrowserTarget(queried.searchParams);
          const token = browserSession(request);
          if (!token) throw Error();
          const verifyPortal = async () => {
            const response = await fetch(
              `http://127.0.0.1:${port}${sidebarBrowserSocketPath}${queried.search}`,
              {
                method: 'GET',
                redirect: 'error',
                signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
                headers: {
                  host: request.headers.host,
                  origin: request.headers.origin,
                  cookie: request.headers.cookie,
                  'x-allrice-organization-id': binding.organizationId,
                  'x-allrice-workspace-id': binding.workspaceId,
                },
              },
            );
            await response.body?.cancel();
            if (!response.ok) throw Error();
            const until = Number(
              response.headers.get('x-allrice-sidebar-portal-deadline'),
            );
            if (until > 0) {
              clearTimeout(expires);
              expires = setTimeout(
                stop,
                Math.max(0, Math.min(until - Date.now(), 2 ** 31 - 1)),
              ).unref();
            }
          };
          await verifyPortal();
          const { id, fence, organizationId, ...selection } = binding;
          const context = await authenticateSession(token, {
            organizationId,
            workspaceId: selection.workspaceId,
          });
          if (!context) throw Error();
          const identity = await requireDEntryNativeIdentity(
            context,
            selection,
          );
          const authorized = await readDEntrySidebarBrowser(
            identity,
            context.sessionId,
            { id, fence },
          );
          if (!authorized) throw Error();
          const watched = await subscribeDEntryScopedChanges(
            identity,
            context.sessionId,
            signal,
            stop,
            stop,
            identity.threadId,
            true,
            false,
            signal,
            undefined,
            {
              ...authorized.watch,
              checkVm() {
                const check = ++generation;
                suspended = true;
                void verifyPortal().then(() => {
                  if (generation === check && !signal.aborted)
                    suspended = false;
                }, stop);
              },
            },
          );
          unwatch = watched.close;
          await watched.throughCommit(signal);
          const base = new URL(
            process.env.ALLRICE_WORKER_INTERNAL_URL?.trim() ||
              `http://127.0.0.1:${process.env.ALLRICE_WORKER_PORT ?? '3101'}`,
          );
          if (
            !['http:', 'https:'].includes(base.protocol) ||
            base.username ||
            base.password ||
            base.search ||
            base.hash
          )
            throw Error();
          const worker = new URL(
            sidebarBrowserWorkerPath + queried.search,
            base,
          );
          worker.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
          signal.throwIfAborted();
          upstream = new WebSocket(worker, {
            headers: { authorization: `Bearer ${token}` },
            perMessageDeflate: false,
            followRedirects: false,
            maxPayload: sidebarBrowserFrameBytes + 4,
            handshakeTimeout: 5000,
          });
          upstream.once('close', stop);
          upstream.on('error', () => {
            if (client) stop();
          });
          await once(upstream, 'open', { signal });
          signal.throwIfAborted();
          wss.handleUpgrade(request, socket, head, (peer) => {
            client = peer;
          });
          if (!client) throw Error();
          client.on('error', stop);
          client.once('close', stop);
          client.on('message', (message, binary) => {
            if (
              signal.aborted ||
              binary ||
              upstream.readyState !== WebSocket.OPEN ||
              upstream.bufferedAmount > sidebarBrowserPayloadBytes * 2
            ) {
              stop();
              return;
            }
            upstream.send(message, { binary: false, compress: false });
          });
          upstream.on('message', (frame, binary) => {
            if (signal.aborted || client.readyState !== WebSocket.OPEN) return;
            if (
              binary &&
              (suspended ||
                frame.length < 6 ||
                frame.readUInt32BE() !== fence ||
                frame.length > sidebarBrowserFrameBytes + 4 ||
                client.bufferedAmount !== 0)
            )
              return;
            if (
              !binary &&
              (frame.length > sidebarBrowserPayloadBytes ||
                client.bufferedAmount > 2 * sidebarBrowserFrameBytes)
            ) {
              stop();
              return;
            }
            client.send(frame, { binary, compress: false });
          });
          revalidate = setInterval(
            () => void verifyPortal().catch(stop),
            15_000,
          ).unref();
        } catch {
          reject();
        } finally {
          clearTimeout(startup);
        }
      });
    },
    close() {
      if (closing) return closing;
      for (const stop of owners) stop();
      return (closing = work
        .drain()
        .then(() => new Promise((resolve) => wss.close(resolve))));
    },
  };
}
