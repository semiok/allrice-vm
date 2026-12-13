import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import type { Socket } from 'node:net';
import { isNativeError } from 'node:util/types';

type RequestClose = {
  complete: boolean;
  socket?: Socket;
  settled: Promise<void>;
  closed: Promise<void>;
  onSettled(): void;
  onSocketClose(): void;
  onHeaders(socket: Socket): void;
  onBody(bytes: number): void;
  onBodySent(contentLength: number | null | undefined): void;
  onReuse?(): void;
};
type Observation = {
  requests: Map<object, RequestClose>;
  owned?: { settled?: Promise<void>; cancellation?: OwnedCancellation };
  needsUploadJoin?(): boolean;
  onHeaders(socket: Socket): void;
  onBody(bytes: number): void;
  onBodySent(contentLength: number | null | undefined): void;
  restoreSocket(): void;
};
type OwnedCancellation = {
  cancel(error: unknown): void;
  readonly canceling: boolean;
  readonly didSubmit?: boolean;
};
const dispatches = new AsyncLocalStorage<Observation>();
const requests = new WeakMap<object, RequestClose>();
const socketRequests = new WeakMap<Socket, object>();
const create = channel('undici:request:create');
const headers = channel('undici:client:sendHeaders');
const bodyChunk = channel('undici:request:bodyChunkSent');
const bodySent = channel('undici:request:bodySent');
const trailers = channel('undici:request:trailers');

/** Opt this attempt into exact wire accounting before local admission. The
 * owned dispatcher joins a refused or aborted fetch before it can reject. */
export function observeOwnedModelDispatch(
  settled?: Promise<void>,
  cancellation?: OwnedCancellation,
) {
  const observation = dispatches.getStore();
  if (!observation) return;
  const owned = (observation.owned ??= {});
  if (settled) owned.settled = settled;
  if (cancellation) owned.cancellation = cancellation;
  return observation.needsUploadJoin;
}

/** Public Undici diagnostics, pinned by Node 22.23.2. Read only request object
 * identity and socket lifecycle; never inspect/log headers, credentials or body.
 * A request:error notification is NOT itself a connection-close confirmation. */
export function installNativeCloseObserver(): () => void {
  const onCreate = (message: unknown) => {
    const observation = dispatches.getStore();
    if (!observation) return;
    const { request } = message as { request: object };
    let onSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      onSettled = resolve;
    });
    let onClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      onClosed = resolve;
    });
    // Wire admission attaches only to the first native request in this
    // exact fetch. Native close still follows every observed request.
    const entry = {
      complete: false,
      settled,
      closed,
      onSettled,
      onSocketClose() {
        onClosed();
        onSettled();
      },
      onHeaders: observation.requests.size ? () => {} : observation.onHeaders,
      onBody: observation.requests.size ? () => {} : observation.onBody,
      onBodySent: observation.requests.size ? () => {} : observation.onBodySent,
      onReuse: observation.requests.size
        ? undefined
        : observation.restoreSocket,
    };
    observation.requests.set(request, entry);
    requests.set(request, entry);
  };
  const onHeaders = (message: unknown) => {
    const { request, socket } = message as { request: object; socket: Socket };
    const previous = socketRequests.get(socket);
    const entry = requests.get(request);
    if (entry || previous) socketRequests.set(socket, request);
    if (previous && previous !== request) {
      const completed = requests.get(previous);
      if (completed?.complete) completed.onReuse?.();
    }
    if (!entry) return;
    entry.socket = socket;
    entry.onHeaders(socket);
    if (socket.closed) entry.onSocketClose();
    else socket.once('close', entry.onSocketClose);
  };
  const onBody = (message: unknown) => {
    const { request, chunk } = message as {
      request: object;
      chunk: Uint8Array | string;
    };
    requests
      .get(request)
      ?.onBody(
        typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength,
      );
  };
  const onBodySent = (message: unknown) => {
    const { request } = message as {
      request: { contentLength?: number | null };
    };
    requests.get(request)?.onBodySent(request.contentLength);
  };
  const onTrailers = (message: unknown) => {
    const entry = requests.get((message as { request: object }).request);
    if (entry) {
      entry.complete = true;
      entry.onSettled();
    }
  };
  create.subscribe(onCreate);
  headers.subscribe(onHeaders);
  bodyChunk.subscribe(onBody);
  bodySent.subscribe(onBodySent);
  trailers.subscribe(onTrailers);
  return () => {
    create.unsubscribe(onCreate);
    headers.unsubscribe(onHeaders);
    bodyChunk.unsubscribe(onBody);
    bodySent.unsubscribe(onBodySent);
    trailers.unsubscribe(onTrailers);
  };
}

export function observeNativeClose(
  assertFirstWrite?: () => void,
  requireCompleteBody = false,
) {
  let markReady!: () => void;
  let markWritten!: () => void;
  const headersReady = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const bodyWritten = new Promise<void>((resolve) => {
    markWritten = resolve;
  });
  let wroteBody = false;
  let attachedSocket = false;
  let writeRejected = false;
  let firstWriteMayHaveFlushed = false;
  let bodyConfirmed = false;
  let bodyBytes = 0;
  let releaseWriteGuard: (() => void) | undefined;
  let completeBody!: () => void;
  let failBody!: (error: unknown) => void;
  const bodyCompleted = new Promise<void>((resolve, reject) => {
    completeBody = resolve;
    failBody = reject;
  });
  void bodyCompleted.catch(() => {});
  let lastWrite: Promise<void> | undefined;
  const restoreSocket = () => {
    releaseWriteGuard?.();
    releaseWriteGuard = undefined;
  };
  const observation: Observation = {
    requests: new Map(),
    restoreSocket,
    ...(requireCompleteBody && { needsUploadJoin: () => !bodyConfirmed }),
    onHeaders(socket) {
      attachedSocket = true;
      if (assertFirstWrite || observation.owned) {
        const { write, uncork } = socket;
        const check = () => {
          try {
            assertFirstWrite?.();
          } catch (error) {
            writeRejected = true;
            const cancellation = observation.owned?.cancellation;
            if (cancellation) cancellation.cancel(error);
            else
              socket.destroy(
                error instanceof Error || isNativeError(error)
                  ? error
                  : new Error('Model first write refused', { cause: error }),
              );
            throw error;
          }
        };
        // The pinned HTTP/1 request corks its headers and first payload.
        // Check both the actual socket write and the handoff on uncork.
        const mayFlush = () => {
          firstWriteMayHaveFlushed = true;
          if (!assertFirstWrite) restoreSocket();
        };
        const guardedWrite: Socket['write'] = (...args: unknown[]) => {
          check();
          if (socket.writableCorked === 0) mayFlush();
          if (!requireCompleteBody) return Reflect.apply(write, socket, args);
          const previous =
            typeof args.at(-1) === 'function' ? args.pop() : undefined;
          let complete!: () => void;
          let fail!: (error: unknown) => void;
          lastWrite = new Promise<void>((resolve, reject) => {
            complete = resolve;
            fail = reject;
          });
          void lastWrite.catch(failBody);
          const done = (error?: Error | null) => {
            if (error) fail(error);
            else complete();
            if (typeof previous === 'function') previous(error);
          };
          try {
            return Reflect.apply(write, socket, [...args, done]);
          } catch (error) {
            fail(error);
            throw error;
          }
        };
        const guardedUncork = () => {
          check();
          if (socket.writableCorked <= 1) mayFlush();
          uncork.call(socket);
        };
        socket.write = guardedWrite;
        socket.uncork = guardedUncork;
        releaseWriteGuard = () => {
          if (socket.write === guardedWrite) socket.write = write;
          if (socket.uncork === guardedUncork) socket.uncork = uncork;
        };
      }
      markReady();
    },
    onBody(bytes) {
      wroteBody = true;
      bodyBytes += bytes;
      if (!requireCompleteBody) restoreSocket();
      markWritten();
    },
    onBodySent(contentLength) {
      if (!requireCompleteBody) return;
      const beforeTerminator = lastWrite;
      // Undici emits bodySent before its final chunked write. Check for that
      // write after the same stack, or verify the declared fixed-length body.
      queueMicrotask(() => {
        const incomplete =
          contentLength === null
            ? lastWrite === beforeTerminator
            : bodyBytes !== contentLength;
        if (!lastWrite || incomplete || writeRejected) {
          failBody(Error('MODEL_REQUEST_BODY_UNCONFIRMED'));
          return;
        }
        void lastWrite.then(() => {
          restoreSocket();
          bodyConfirmed = true;
          completeBody();
        }, failBody);
      });
    },
  };
  return {
    headersReady,
    bodyWritten,
    bodyCompleted,
    async abortRequestWrites() {
      const reason = new Error('Model request write canceled');
      try {
        const owned = observation.owned;
        if (owned?.settled) {
          owned.cancellation?.cancel(reason);
          await owned.settled;
        } else {
          for (const [request, entry] of observation.requests) {
            const { socket } = entry;
            if (!socket) continue;
            if (entry.complete && !socket.destroyed) {
              // A supplied dispatcher can reuse the connection after EOF.
              // Join the old write proof without closing its new request.
              if (socketRequests.get(socket) !== request) {
                if (requireCompleteBody)
                  await Promise.race([
                    entry.closed,
                    bodyCompleted.catch(() => entry.closed),
                  ]);
                continue;
              }
              socket.destroy(reason);
            }
            await entry.closed;
          }
        }
      } finally {
        restoreSocket();
      }
    },
    get wroteBody() {
      return wroteBody;
    },
    get attachedSocket() {
      return attachedSocket;
    },
    get owned() {
      return observation.owned !== undefined;
    },
    get mayHaveDispatched() {
      return wroteBody || firstWriteMayHaveFlushed;
    },
    get rejectedBeforeFlush() {
      return (
        writeRejected &&
        !firstWriteMayHaveFlushed &&
        !wroteBody &&
        observation.requests.size === 1
      );
    },
    /** The owned dispatcher joins its single POST even when a disconnect
     * happens before sendHeaders. An unowned fetch has no such proof. */
    async joinedBeforeFirstWrite() {
      const owned = observation.owned;
      return (
        !!owned?.settled &&
        (await owned.settled.then(
          () => true,
          () => false,
        )) &&
        (observation.requests.size === 1 ||
          (observation.requests.size === 0 &&
            owned.cancellation?.didSubmit === false)) &&
        !wroteBody &&
        !firstWriteMayHaveFlushed
      );
    },
    run<T>(operation: () => T): T {
      return dispatches.run(observation, operation);
    },
    async confirmed(): Promise<boolean> {
      if (!observation.requests.size) return false;
      for (const entry of observation.requests.values()) {
        if (entry.complete) continue; // Entire response received, not just headers.
        // Native Fetch abort destroys its HTTP/1 socket before closing it. Await
        // the real close event; an abort signal or rejected cancel is not proof.
        if (
          !entry.socket ||
          (!entry.socket.destroyed &&
            !observation.owned?.cancellation?.canceling)
        )
          return false;
        await entry.settled;
      }
      return (
        observation.owned?.settled?.then(
          () => true,
          () => false,
        ) ?? true
      );
    },
    /** A null Web body may be available at headers before the actual HTTP
     * response ends. Join its raw completion or confirmed cancellation. */
    async waitForSettlement(
      signal: AbortSignal,
      requireClose = false,
    ): Promise<boolean> {
      if (!observation.requests.size) return false;
      for (const entry of observation.requests.values()) {
        if (entry.complete && !requireClose) continue;
        if (!entry.socket || signal.aborted) return false;
        const known = await new Promise<boolean>((resolve) => {
          const abort = () => resolve(entry.complete && !requireClose);
          signal.addEventListener('abort', abort, { once: true });
          void (requireClose ? entry.closed : entry.settled).then(() => {
            signal.removeEventListener('abort', abort);
            resolve(true);
          });
        });
        if (!known) return false;
      }
      // A late abort cannot undo wire settlement. Join the lane's remaining
      // cleanup before accepting that proof.
      return (
        observation.owned?.settled?.then(
          () => true,
          () => false,
        ) ?? true
      );
    },
    dispose() {
      releaseWriteGuard?.();
      for (const [request, entry] of observation.requests) {
        requests.delete(request);
        entry.socket?.off('close', entry.onSocketClose);
      }
      observation.requests.clear();
    },
  };
}
