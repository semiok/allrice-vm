import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { recordThreadDiagnostic } from '@allrice/database/thread-diagnostics';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import {
  parseSidebarBrowserTarget,
  sidebarBrowserEnabled,
  sidebarBrowserFrameBytes,
  sidebarBrowserHeartbeatMs,
  sidebarBrowserViewerReplaced,
  sidebarBrowserMessage,
  sidebarBrowserPayloadBytes,
  sidebarBrowserWorkerPath,
} from '@allrice/contracts';
import {
  readAuthenticatedStreamSession,
  readDEntrySidebarBrowser,
  requireDEntryNativeIdentity,
  subscribeDEntryScopedChanges,
} from '@allrice/database';
import type { BrowserScreencastFrame } from '@allrice/browser-control';
import { dEntryBearer } from '../d-entry/http.js';
import { currentSidebarBrowserOwner } from './d-entry-workspace.js';
import type { SidebarViewerConnection } from './sidebar-owner.js';

const intervalMs = 1000 / 18;
const bytesPerMillisecond = 1125; // 9 Mbit/s sustained JPEG budget.

/** Each peer has one pending JPEG. Slow readers drop frames at the source. */
export function sidebarFrameSender(
  peer: {
    readonly readyState: number;
    readonly bufferedAmount: number;
    send(packet: Buffer, options: { binary: true; compress: false }): void;
  },
  fence: number,
  current: () => boolean,
) {
  let pending: Buffer | undefined;
  let timer: NodeJS.Timeout | undefined;
  let next = 0;
  let credit = sidebarBrowserFrameBytes;
  let creditedAt = performance.now();
  let stopped = false;
  const flush = () => {
    timer = undefined;
    if (stopped || !current() || peer.readyState !== WebSocket.OPEN) {
      pending = undefined;
      return;
    }
    if (!pending) return;
    const now = performance.now();
    credit = Math.min(
      sidebarBrowserFrameBytes,
      credit + (now - creditedAt) * bytesPerMillisecond,
    );
    creditedAt = now;
    if (peer.bufferedAmount !== 0) {
      timer = setTimeout(flush, Math.ceil(intervalMs)).unref();
      return;
    }
    if (credit < pending.length) {
      timer = setTimeout(
        flush,
        Math.ceil((pending.length - credit) / bytesPerMillisecond),
      ).unref();
      return;
    }
    const packet = Buffer.allocUnsafe(4 + pending.length);
    credit -= pending.length;
    next = now + intervalMs;
    packet.writeUInt32BE(fence);
    pending.copy(packet, 4);
    pending = undefined;
    peer.send(packet, { binary: true, compress: false });
  };
  return {
    offer(frame: BrowserScreencastFrame) {
      if (
        stopped ||
        !current() ||
        frame.data.length > sidebarBrowserFrameBytes ||
        frame.data[0] !== 0xff ||
        frame.data[1] !== 0xd8
      )
        return;
      pending = frame.data;
      if (!timer)
        timer = setTimeout(
          flush,
          Math.max(0, Math.ceil(next - performance.now())),
        ).unref();
    },
    close() {
      stopped = true;
      clearTimeout(timer);
      pending = undefined;
    },
  };
}

export function createSidebarBrowserWorkerSocket() {
  const sockets = new Set<() => void>();
  const pending = new Set<Promise<void>>();
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: sidebarBrowserPayloadBytes,
  });
  let closing: Promise<void> | undefined;
  function track(operation: Promise<void>) {
    pending.add(operation);
    const remove = () => pending.delete(operation);
    void operation.then(remove, remove);
    return operation;
  }
  return {
    matches: (req: IncomingMessage) =>
      req.url?.split('?')[0] === sidebarBrowserWorkerPath,
    async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
      if (closing) {
        socket.destroy();
        return;
      }
      const controller = new AbortController();
      const signal = controller.signal;
      let peer: WebSocket | undefined;
      let heartbeat: NodeJS.Timeout | undefined;
      let expires: NodeJS.Timeout | undefined;
      let stopFrames: (() => void) | undefined;
      let detach: SidebarViewerConnection['detach'] | undefined;
      let unwatch: (() => void) | undefined;
      let suspended = false;
      let generation = 0;
      const release = (replaced: boolean) => {
        if (signal.aborted) return;
        controller.abort();
        clearInterval(heartbeat);
        clearTimeout(expires);
        stopFrames?.();
        if (detach) void track(detach());
        unwatch?.();
        sockets.delete(close);
        if (replaced && peer?.readyState === WebSocket.OPEN) {
          const retired = peer;
          retired.close(sidebarBrowserViewerReplaced);
          const deadline = setTimeout(() => retired.terminate(), 1000).unref();
          retired.once('close', () => clearTimeout(deadline));
        } else if (peer) peer.terminate();
        else socket.destroy();
      };
      const close = () => release(false);
      socket.once('error', close);
      socket.once('close', close);
      sockets.add(close);
      const deadline = setTimeout(close, 8000).unref();
      let accepted!: () => void;
      void track(
        new Promise<void>((resolve) => {
          accepted = resolve;
        }),
      );
      try {
        if (
          !sidebarBrowserEnabled() ||
          req.method !== 'GET' ||
          req.headers.upgrade?.toLowerCase() !== 'websocket' ||
          (req.url?.length ?? 0) > 1200
        )
          throw Error();
        const target = parseSidebarBrowserTarget(
          new URL(req.url!, 'http://127.0.0.1').searchParams,
        );
        const login = await readAuthenticatedStreamSession(dEntryBearer(req), {
          organizationId: target.organizationId,
          workspaceId: target.workspaceId,
        });
        signal.throwIfAborted();
        if (!login) throw Error();
        const { context } = login;
        const expiresAt = login.expiresAt.getTime();
        const remaining = expiresAt - Date.now();
        if (!Number.isFinite(remaining) || remaining <= 0) throw Error();
        expires = setTimeout(close, Math.min(remaining, 2 ** 31 - 1)).unref();
        const loginCurrent = () => Date.now() < expiresAt && !signal.aborted;
        const identity = await requireDEntryNativeIdentity(context, {
          workspaceId: target.workspaceId,
          threadId: target.threadId,
          employeeInstanceId: target.employeeInstanceId,
        });
        signal.throwIfAborted();
        const authorized = await readDEntrySidebarBrowser(
          identity,
          context.sessionId,
          target,
        );
        signal.throwIfAborted();
        if (!authorized) throw Error();
        const owner = currentSidebarBrowserOwner(
          identity,
          context.sessionId,
          authorized,
        );
        const watched = await subscribeDEntryScopedChanges(
          identity,
          context.sessionId,
          signal,
          close,
          close,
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
              void track(
                owner.check().then(() => {
                  if (generation === check && !signal.aborted)
                    suspended = false;
                }, close),
              );
            },
          },
        );
        unwatch = watched.close;
        if (signal.aborted) unwatch();
        await watched.throughCommit(signal);
        if (!owner.canView(target.fence)) throw Error();
        signal.throwIfAborted();
        wss.handleUpgrade(req, socket, head, (ws) => {
          peer = ws;
        });
        if (!peer) throw Error();
        const ws: WebSocket = peer;
        const frames = sidebarFrameSender(
          ws,
          target.fence,
          () => loginCurrent() && !suspended && owner.canView(target.fence),
        );
        stopFrames = frames.close;
        const send = (value: unknown) => {
          if (
            loginCurrent() &&
            ws.readyState === WebSocket.OPEN &&
            ws.bufferedAmount < 2 * sidebarBrowserFrameBytes
          )
            ws.send(JSON.stringify(value), { compress: false });
        };
        let ready = false;
        let connection: SidebarViewerConnection | undefined;
        let busy = false;
        let seq = 0;
        let address: string | null = null;
        ws.on('error', close);
        ws.on('close', close);
        let waitingForPong = false;
        ws.on('pong', () => {
          waitingForPong = false;
        });
        heartbeat = setInterval(() => {
          if (waitingForPong || ws.readyState !== WebSocket.OPEN)
            return close();
          waitingForPong = true;
          ws.ping(undefined, false, (error) => {
            if (error) close();
          });
        }, sidebarBrowserHeartbeatMs).unref();
        const streamKey = randomUUID();
        ws.on('message', (data, binary) => {
          if (binary || busy || !loginCurrent()) {
            close();
            return;
          }
          busy = true;
          const handling = (async () => {
            const message = sidebarBrowserMessage.parse(
              JSON.parse(data.toString()),
            );
            signal.throwIfAborted();
            if (message.kind === 'ready' && !ready) {
              ready = true;
              const viewer = await owner.attach(
                target.fence,
                {
                  frame: (frame) => {
                    if (suspended) return;
                    frames.offer(frame);
                    if (!connection) return;
                    const view = owner.view();
                    if (view.address !== address) {
                      address = view.address;
                      send({ kind: 'state', view });
                    }
                  },
                  point: (point) => send({ kind: 'point', ...point }),
                  stop: (replaced) => release(Boolean(replaced)),
                },
                signal,
              );
              if (signal.aborted) {
                await viewer.detach();
                return;
              }
              connection = viewer;
              detach = viewer.detach;
              const view = owner.view();
              address = view.address;
              send({ kind: 'state', view });
            } else if (!connection || !ready || !owner.canView(target.fence)) {
              close();
            } else if (message.kind === 'input' && message.seq > seq) {
              seq = message.seq;
              try {
                await connection.input(message.input);
                send({ kind: 'ack', seq });
              } catch {
                send({ kind: 'ack', seq, failed: true });
              }
            } else if (
              message.kind === 'control' &&
              message.control.fence === target.fence
            ) {
              try {
                await connection.control(message.control);
              } catch (error) {
                const reason = error instanceof Error ? error.message : '';
                const code =
                  reason === 'BROWSER_LOGIN_REQUIRED'
                    ? 'LOGIN_REQUIRED'
                    : reason === 'BROWSER_PRIVATE_INPUT_LIMIT'
                      ? 'PRIVATE_INPUT_LIMIT'
                      : 'CONTROL_CHANGED';
                send({ kind: 'notice', code });
              }
            } else close();
          })()
            .catch(() => {
              if (!signal.aborted && ready)
                recordThreadDiagnostic({
                  key: streamKey,
                  scope: identity,
                  source: 'browser',
                  status: 'failed',
                  code: 'BROWSER_STREAM_FAILED',
                });
              close();
            })
            .finally(() => {
              busy = false;
            });
          void track(handling);
        });
      } catch {
        close();
      } finally {
        clearTimeout(deadline);
        accepted();
      }
    },
    close() {
      if (closing) return closing;
      for (const stop of sockets) stop();
      return (closing = (async () => {
        while (pending.size) await Promise.allSettled([...pending]);
        await new Promise<void>((resolve, reject) =>
          wss.close((error) => (error ? reject(error) : resolve())),
        );
      })());
    },
  };
}
