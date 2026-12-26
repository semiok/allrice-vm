/* global AbortController, AbortSignal */
import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import process from 'node:process';
import {
  clearInterval,
  clearTimeout,
  setInterval,
  setTimeout,
} from 'node:timers';
import { setImmediate } from 'node:timers/promises';
import { URL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import {
  accountDisabledSocketCode,
  parseSidebarBrowserTarget,
  sidebarBrowserEnabled,
  sidebarBrowserFrameBytes,
  sidebarBrowserFrameHeaderBytes,
  sidebarBrowserHeartbeatMs,
  sidebarBrowserViewerReplaced,
  sidebarBrowserPayloadBytes,
  sidebarBrowserSocketPath,
  sidebarBrowserWorkerPath,
} from '@allrice/contracts';
import {
  readAuthenticatedStreamSession,
  readAccountDisabledLogin,
  readAccountDisabledLogins,
  publishDEntrySidebarFrames,
  readDEntrySidebarBrowser,
  requireDEntryNativeIdentity,
  subscribeDEntryScopedChanges,
} from '@allrice/database';
import { accountDisabledReply } from '../lib/api-problem.ts';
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

const egressIntervalMs = 80;
const maximumReplies = 8;

function inputAcknowledgment(frame) {
  try {
    const { kind, seq, failed, viewport } = JSON.parse(frame.toString());
    if (
      kind === 'ack' &&
      viewport === undefined &&
      Number.isInteger(seq) &&
      seq > 0 &&
      seq <= 0xffffffff &&
      (failed === undefined || typeof failed === 'boolean')
    )
      return JSON.stringify({ kind, seq, failed });
  } catch {
    return;
  }
}

// One commit witness per active Web feed and tick, independent of viewer count.
// Stage only the latest frame before taking the witness. Frames that arrive
// while the witness is pending must wait for the next batch.
function createSidebarEgress(work) {
  const signal = new AbortController();
  const staged = new Map();
  const closingLogins = new Map();
  let closingScheduled = false;

  function closeLogin(login, close) {
    const group = closingLogins.get(login.loginSessionId);
    if (group) group.callbacks.push(close);
    else closingLogins.set(login.loginSessionId, { login, callbacks: [close] });
    if (closingScheduled) return;
    closingScheduled = true;
    void work.run(async () => {
      // All callbacks from a publication batch or a commit hint share this
      // read, including multiple viewers attached to the same login.
      await setImmediate();
      const groups = [...closingLogins.values()];
      closingLogins.clear();
      closingScheduled = false;
      const frozen = signal.signal.aborted
        ? undefined
        : await readAccountDisabledLogins(
            groups.map(({ login }) => login),
          ).catch(() => undefined);
      for (const { login, callbacks } of groups) {
        const id = login.loginSessionId;
        for (const finish of callbacks)
          finish(frozen?.has(id) ? id : undefined);
      }
    });
  }

  let timer, flushing;
  function schedule() {
    if (!timer && !flushing && !signal.signal.aborted && staged.size)
      timer = setTimeout(flush, egressIntervalMs).unref();
  }
  function flush() {
    timer = undefined;
    flushing = true;
    const groups = new Map();
    for (const [stage, observe] of staged) {
      const frames = groups.get(observe) ?? [];
      frames.push(stage());
      groups.set(observe, frames);
    }
    staged.clear();
    void work
      .run(async () => {
        await Promise.all(
          [...groups].map(async ([observe, frames]) => {
            try {
              await observe(signal.signal);
              const denied = [];
              const retry = [];
              await publishDEntrySidebarFrames(
                frames.map(({ target }) => target),
                signal.signal,
                (current, { allowed, pending }, check) => {
                  for (const [index, frame] of frames.entries()) {
                    check();
                    if (allowed.has(index)) frame.send(check);
                    else if (pending.has(index)) retry.push(frame);
                    else
                      denied.push({
                        frame,
                        current: current.has(frame.target.loginSessionId),
                      });
                  }
                },
              );
              for (const { frame, current } of denied) {
                if (current) frame.stop();
                else frame.stopLogin();
              }
              for (const frame of retry) frame.defer();
            } catch {
              for (const frame of frames) frame.stop();
            }
          }),
        );
      })
      .finally(() => {
        flushing = false;
        schedule();
      });
  }
  return {
    enqueue(stage, observe) {
      staged.set(stage, observe);
      schedule();
    },
    closeLogin,
    remove: (stage) => staged.delete(stage),
    close() {
      signal.abort();
      staged.clear();
      clearTimeout(timer);
    },
  };
}

export function createSidebarBrowserGateway({ port, browserSession }) {
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: sidebarBrowserPayloadBytes,
  });
  const owners = new Set();
  const work = createPendingWork();
  const egress = createSidebarEgress(work);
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
      let upstream, client, unwatch, expires, heartbeat, stage, loginIdentity;
      let denied = false;
      function closeClient(code, reason) {
        if (client?.readyState !== WebSocket.OPEN) return client?.terminate();
        client.close(code, reason);
        const deadline = setTimeout(() => client.terminate(), 1000).unref();
        client.once('close', () => clearTimeout(deadline));
      }
      const release = (replaced, checkLogin = false) => {
        if (signal.aborted) return;
        controller.abort();
        owners.delete(stop);
        egress.remove(stage);
        clearTimeout(expires);
        clearInterval(heartbeat);
        unwatch?.();
        upstream?.terminate();
        if (replaced) return closeClient(sidebarBrowserViewerReplaced);
        if (checkLogin && loginIdentity && client) {
          egress.closeLogin(loginIdentity, (frozen) => {
            if (frozen) closeClient(accountDisabledSocketCode, frozen);
            else client.terminate();
          });
        } else if (client) client.terminate();
        else if (!denied) socket.destroy();
      };
      const stop = (change) =>
        release(
          false,
          change?.table === 'allrice_sessions' ||
            change?.table === 'allrice_users',
        );
      const reject = (frozenLogin) => {
        if (!client && !socket.destroyed) {
          denied = true;
          const problem = frozenLogin && accountDisabledReply(frozenLogin);
          const body = problem ? JSON.stringify(problem.body) : '';
          const responseHeaders = problem
            ? Object.entries(problem.headers)
                .map(([name, value]) => name + ': ' + value + '\r\n')
                .join('')
            : '';
          socket.end(
            'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n' +
              responseHeaders +
              'Content-Length: ' +
              Buffer.byteLength(body) +
              '\r\n\r\n' +
              body,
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
          const portal = await new Promise((resolve, reject) => {
            const portalRequest = httpRequest(
              {
                hostname: '127.0.0.1',
                port,
                path: sidebarBrowserSocketPath + queried.search,
                method: 'HEAD',
                agent: false,
                signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
                headers: {
                  host: request.headers.host,
                  origin: request.headers.origin,
                  cookie: request.headers.cookie ?? '',
                },
              },
              (response) => {
                response.resume();
                resolve(response);
              },
            );
            portalRequest.once('error', reject);
            portalRequest.end();
          });
          if (portal.statusCode !== 204) throw Error();
          const kind = portal.headers['x-allrice-sidebar-account-kind'];
          if (kind && kind !== 'employee' && kind !== 'platform_admin')
            throw Error();
          const subject = portal.headers['x-allrice-sidebar-portal-subject'];
          const portalDeadline = subject
            ? Number(portal.headers['x-allrice-sidebar-portal-deadline'])
            : Infinity;
          const { id, fence, organizationId, ...selection } = binding;
          const login = await readAuthenticatedStreamSession(
            token,
            {
              organizationId,
              workspaceId: selection.workspaceId,
            },
            kind ?? undefined,
          );
          const context = login?.context;
          if (!context) {
            reject(
              await readAccountDisabledLogin({ token, personId: subject }),
            );
            return;
          }
          if (
            !context ||
            context.organizationId !== organizationId ||
            context.workspaceId !== selection.workspaceId ||
            (subject &&
              (context.actor.type !== 'user' || context.actor.id !== subject))
          )
            throw Error();
          loginIdentity = {
            loginSessionId: context.sessionId,
            personId: context.actor.id,
          };
          const deadline = Math.min(login.expiresAt.getTime(), portalDeadline);
          const remaining = deadline - Date.now();
          if (!Number.isFinite(remaining) || remaining <= 0) throw Error();
          expires = setTimeout(stop, Math.min(remaining, 2 ** 31 - 1)).unref();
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
            authorized.watch,
          );
          unwatch = watched.close;
          if (signal.aborted) unwatch();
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
            maxPayload:
              sidebarBrowserFrameBytes + sidebarBrowserFrameHeaderBytes,
            handshakeTimeout: 5000,
          });
          upstream.once('close', (code) =>
            release(
              code === sidebarBrowserViewerReplaced,
              [accountDisabledSocketCode, 4401, 4403, 1006].includes(code),
            ),
          );
          upstream.on('error', () => {
            if (client) release(false, true);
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
              upstream.bufferedAmount > sidebarBrowserPayloadBytes * 2
            ) {
              stop();
              return;
            }
            if (upstream.readyState !== WebSocket.OPEN)
              return release(false, true);
            upstream.send(message, { binary: false, compress: false });
          });
          const replies = [];
          let latestFrame;
          const canSend = () => {
            if (signal.aborted || client.readyState !== WebSocket.OPEN)
              return false;
            if (Date.now() < deadline) return true;
            stop();
            return false;
          };
          stage = () => {
            const frame = latestFrame;
            latestFrame = undefined;
            const text = replies.splice(0);
            return {
              target: {
                ...loginIdentity,
                organizationId: identity.organizationId,
                workspaceId: identity.workspaceId,
                threadId: identity.threadId,
                employeeInstanceId: identity.employeeInstanceId,
                employeeVersionId: identity.employeeVersionId,
                id,
                fence,
                grantId: authorized.watch.grantId,
                targetId: authorized.watch.targetId,
              },
              stop,
              stopLogin: () => release(false, true),
              defer() {
                if (signal.aborted) return;
                if (replies.length + text.length > maximumReplies)
                  return stop();
                replies.unshift(...text);
                latestFrame ??= frame;
                egress.enqueue(stage, watched.throughCommit);
              },
              send(check) {
                if (client.bufferedAmount > 2 * sidebarBrowserFrameBytes)
                  return stop();
                for (const reply of text) {
                  check();
                  if (!canSend()) return;
                  client.send(reply, { binary: false, compress: false });
                }
                if (frame && client.bufferedAmount === 0 && canSend()) {
                  check();
                  client.send(frame, { binary: true, compress: false });
                }
              },
            };
          };
          upstream.on('message', (frame, binary) => {
            if (signal.aborted || client.readyState !== WebSocket.OPEN) return;
            if (binary) {
              if (
                frame.length < sidebarBrowserFrameHeaderBytes + 2 ||
                frame.readUInt32BE() !== fence ||
                frame.readUInt32BE(4) === 0 ||
                frame[sidebarBrowserFrameHeaderBytes] !== 0xff ||
                frame[sidebarBrowserFrameHeaderBytes + 1] !== 0xd8 ||
                frame.length >
                  sidebarBrowserFrameBytes + sidebarBrowserFrameHeaderBytes
              )
                return;
              latestFrame = frame;
            } else {
              if (frame.length > sidebarBrowserPayloadBytes) return stop();
              // Plain input ACKs carry only the caller's sequence and error
              // bit. Zoom's geometry ACK needs the same witness as frames.
              const ack = inputAcknowledgment(frame);
              if (ack) {
                if (
                  !canSend() ||
                  client.bufferedAmount > 2 * sidebarBrowserFrameBytes
                )
                  return stop();
                client.send(ack, { binary: false, compress: false });
                return;
              }
              if (replies.length >= maximumReplies) return stop();
              replies.push(frame);
            }
            egress.enqueue(stage, watched.throughCommit);
          });
          const peers = [client, upstream];
          const waitingForPong = new Set();
          for (const peer of peers)
            peer.on('pong', () => waitingForPong.delete(peer));
          heartbeat = setInterval(() => {
            if (waitingForPong.size)
              return release(false, waitingForPong.has(upstream));
            for (const peer of peers) {
              if (peer.readyState !== WebSocket.OPEN)
                return release(false, peer === upstream);
              waitingForPong.add(peer);
              peer.ping(undefined, peer === upstream, (error) => {
                if (error) release(false, peer === upstream);
              });
            }
          }, sidebarBrowserHeartbeatMs).unref();
        } catch {
          reject();
        } finally {
          clearTimeout(startup);
        }
      });
    },
    close() {
      if (closing) return closing;
      egress.close();
      for (const stop of owners) stop();
      return (closing = work
        .drain()
        .then(() => new Promise((resolve) => wss.close(resolve))));
    },
  };
}
