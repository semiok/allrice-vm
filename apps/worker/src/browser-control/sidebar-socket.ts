import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  parseSidebarBrowserTarget,
  sidebarBrowserEnabled,
  sidebarBrowserFrameBytes,
  sidebarBrowserFrameHeaderBytes,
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
  current: (viewportRevision: number) => boolean,
) {
  let pending: { data: Buffer; viewportRevision: number } | undefined;
  let timer: NodeJS.Timeout | undefined;
  let next = 0;
  let credit = sidebarBrowserFrameBytes;
  let creditedAt = performance.now();
  let stopped = false;
  const flush = () => {
    timer = undefined;
    if (!pending) return;
    if (
      stopped ||
      !current(pending.viewportRevision) ||
      peer.readyState !== WebSocket.OPEN
    ) {
      pending = undefined;
      return;
    }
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
    const { data, viewportRevision } = pending;
    if (credit < data.length) {
      timer = setTimeout(
        flush,
        Math.ceil((data.length - credit) / bytesPerMillisecond),
      ).unref();
      return;
    }
    const packet = Buffer.allocUnsafe(
      sidebarBrowserFrameHeaderBytes + data.length,
    );
    credit -= data.length;
    next = now + intervalMs;
    packet.writeUInt32BE(fence);
    packet.writeUInt32BE(viewportRevision, 4);
    data.copy(packet, sidebarBrowserFrameHeaderBytes);
    pending = undefined;
    peer.send(packet, { binary: true, compress: false });
  };
  return {
    offer(frame: BrowserScreencastFrame, viewportRevision: number) {
      if (
        stopped ||
        !current(viewportRevision) ||
        frame.data.length > sidebarBrowserFrameBytes ||
        frame.data[0] !== 0xff ||
        frame.data[1] !== 0xd8
      )
        return;
      pending = { data: frame.data, viewportRevision };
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
          (revision) =>
            loginCurrent() &&
            !suspended &&
            owner.canView(target.fence) &&
            owner.viewportRevision === revision,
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
        let resizing = false;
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
        ws.on('message', (data, binary) => {
          if (binary || !loginCurrent()) return close();
          let message: ReturnType<typeof sidebarBrowserMessage.parse>;
          try {
            message = sidebarBrowserMessage.parse(JSON.parse(data.toString()));
          } catch {
            return close();
          }
          if (busy) {
            // Window drags can repeat while the previous viewport is applying.
            // Keep one in flight per peer and reject obsolete input explicitly.
            if (message.kind === 'viewport')
              return send({ kind: 'viewport', seq: message.seq, failed: true });
            if (resizing && message.kind === 'input')
              return send({ kind: 'ack', seq: message.seq, failed: true });
            return close();
          }
          busy = true;
          resizing = message.kind === 'viewport';
          const handling = (async () => {
            signal.throwIfAborted();
            if (message.kind === 'ready' && !ready) {
              ready = true;
              const viewer = await owner.attach(
                target.fence,
                {
                  frame: (frame, revision) => {
                    if (suspended) return;
                    frames.offer(frame, revision);
                    if (!connection) return;
                    const view = owner.view();
                    if (view.address !== address) {
                      address = view.address;
                      send({ kind: 'state', view });
                    }
                  },
                  point: (point, viewportRevision) =>
                    send({ kind: 'point', ...point, viewportRevision }),
                  stop: (replaced) => release(Boolean(replaced)),
                },
                signal,
              );
              detach = viewer.detach;
              const viewport = await owner.viewport();
              if (signal.aborted || !owner.canView(target.fence)) {
                await viewer.detach();
                return;
              }
              connection = viewer;
              const view = owner.view();
              address = view.address;
              send({ kind: 'state', view, viewport });
            } else if (!connection || !ready || !owner.canView(target.fence)) {
              close();
            } else if (message.kind === 'input' && message.seq > seq) {
              seq = message.seq;
              try {
                const viewport = await connection.input(
                  message.input,
                  message.viewportRevision,
                );
                send({ kind: 'ack', seq, ...(viewport && { viewport }) });
              } catch {
                send({ kind: 'ack', seq, failed: true });
              }
            } else if (message.kind === 'viewport') {
              if (message.seq <= seq)
                return send({
                  kind: 'viewport',
                  seq: message.seq,
                  failed: true,
                });
              seq = message.seq;
              try {
                const viewport = await connection.resize(message.size);
                send({ kind: 'viewport', seq, viewport });
              } catch {
                send({ kind: 'viewport', seq, failed: true });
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
            .catch(close)
            .finally(() => {
              resizing = false;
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
