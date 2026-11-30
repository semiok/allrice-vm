import { EmployeeEntryError } from './entry-client';
import {
  DEntryPageClosedSchema,
  DEntryPageDirectoryChangedSchema,
  dEntryDirectoryProtocol,
  DEntryPageOpenedSchema,
  dEntryPageReconnectProtocol,
  DEntryPageRevokedSchema,
  DEntryPageSkillRefreshSchema,
  DEntryPageSwitchResultSchema,
  type DEntryIdentity,
  type DEntryPageReconnect,
  type DEntrySelectionInput,
} from '@allrice/contracts';
import {
  parseRemoteStreamClientMessage,
  parseRemoteStreamServerMessage,
} from '@deepseek-ai/dsh-api-gateway/stream-protocol';

import { pageMuxMayWrite } from './page-mux-client';

type SwitchedPage = Extract<
  ReturnType<typeof DEntryPageSwitchResultSchema.parse>,
  { type: 'switched' }
>;

export {
  pageClosing,
  pageCompletion,
  pageNavigate,
  pageRevoked,
} from './page-messages';

export function pendingPageResult<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((fulfilled, rejected) => {
    resolve = fulfilled;
    reject = rejected;
  });
  return { promise, resolve, reject };
}

export function nativeMuxUrl(
  origin: string,
  organizationId: string,
  selection: DEntrySelectionInput,
  scopeId?: string,
  warm?: boolean,
) {
  const url = new URL('/api/v1/d-entry/native-mux', origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.search = new URLSearchParams({
    carrier: 'page',
    organizationId,
    workspaceId: selection.workspaceId,
    employeeInstanceId: selection.employeeInstanceId,
    ...(selection.threadId && { threadId: selection.threadId }),
    ...(scopeId && { scopeId }),
    ...(warm && { warm: '1' }),
  }).toString();
  return url;
}

export function openNativePageCarrier(
  identity: DEntryIdentity,
  selection: DEntrySelectionInput,
  onRevoked: (reason?: unknown) => void,
  options: {
    warm?: boolean;
    reconnect?: DEntryPageReconnect;
    backgroundSource?: string;
    onDisconnected?: () => boolean;
    onSkillsRefreshed?: (scopeId: string, muxGeneration: number) => void;
    onDirectoryChanged?: (scopeId: string) => void;
  } = {},
) {
  const { warm, onSkillsRefreshed, onDirectoryChanged } = options;
  const ready =
    pendingPageResult<ReturnType<typeof DEntryPageOpenedSchema.parse>>();
  const joined = pendingPageResult<void>();
  // The owner can close before the first native acknowledgement.
  void ready.promise.catch(() => {});
  void joined.promise.catch(() => {});
  const id = crypto.randomUUID();
  const socket = new WebSocket(
    nativeMuxUrl(
      location.origin,
      identity.organizationId,
      selection,
      undefined,
      warm,
    ),
    options.onDisconnected || options.reconnect
      ? [dEntryDirectoryProtocol, dEntryPageReconnectProtocol]
      : onDirectoryChanged
        ? dEntryDirectoryProtocol
        : undefined,
  );
  const unconfirmedStreams = new Set<string>();
  let scopeId: string | undefined;
  let carrierSelection = selection;
  let nativeMux: MessagePort | undefined;
  let muxGeneration = 0;
  let refreshingSkills: string | undefined;
  let deferredSkills: string | undefined;
  let probeTimer: number | undefined;
  let switching:
    | {
        id: string;
        threadId: string;
        proof: AbortController;
        result: ReturnType<typeof pendingPageResult<SwitchedPage | undefined>>;
      }
    | undefined;
  let requested = false,
    complete = false,
    dispatched = false,
    setupCancelled = false,
    revoked = false,
    gotClosed = false,
    gotEnd = false;
  function send(value: object) {
    socket.send(JSON.stringify({ ...value, streamId: id }));
  }
  function end() {
    send({ type: 'item', value: 'close' });
    send({ type: 'end' });
  }
  function stopProbing() {
    document.removeEventListener('visibilitychange', dispatchOpen);
    window.clearTimeout(probeTimer);
    probeTimer = undefined;
    document.removeEventListener('visibilitychange', probe);
    window.removeEventListener('online', probe);
  }
  function probe() {
    if (
      document.hidden ||
      !navigator.onLine ||
      !scopeId ||
      socket.protocol !== dEntryPageReconnectProtocol ||
      complete ||
      requested ||
      probeTimer !== undefined ||
      socket.readyState !== WebSocket.OPEN
    )
      return;
    try {
      send({ type: 'item', value: 'ping' });
      probeTimer = window.setTimeout(() => {
        failure =
          fail(Error('Native page foreground probe timed out'), true) ??
          failure;
      }, 8_000);
    } catch (error) {
      failure = fail(error, true) ?? failure;
    }
  }
  function closeMux(type: 'close' | 'suspend' = 'close') {
    if (!nativeMux) return;
    nativeMux.postMessage({ type });
    nativeMux.close();
    nativeMux = undefined;
  }
  function refreshSkills(scope: string) {
    if (!onSkillsRefreshed || refreshingSkills || requested) return;
    if (switching) {
      deferredSkills = scope;
      return;
    }
    if (scope !== scopeId) return;
    refreshingSkills = scope;
    nativeMux?.close();
    nativeMux = undefined;
    send({ type: 'item', value: { type: 'refresh-skills', scopeId: scope } });
  }
  function refreshDeferredSkills() {
    const pending = deferredSkills;
    deferredSkills = undefined;
    if (pending) refreshSkills(pending);
  }
  function fail(reason: unknown, transportLost = false) {
    if (complete) return;
    complete = true;
    stopProbing();
    const suspended =
      transportLost &&
      !requested &&
      !revoked &&
      !switching &&
      !refreshingSkills &&
      !unconfirmedStreams.size &&
      scopeId &&
      options.onDisconnected?.();
    closeMux(suspended ? 'suspend' : 'close');
    if (!revoked && !suspended) onRevoked(reason);
    ready.reject(reason);
    switching?.proof.abort(reason);
    switching?.result.reject(reason);
    switching = undefined;
    // Local transport closure is still observed independently below.
    socket.close();
    return reason;
  }
  let failure: unknown;
  function dispatchOpen() {
    if (requested || socket.readyState !== WebSocket.OPEN) return;
    if (options.backgroundSource && document.visibilityState !== 'visible') {
      document.addEventListener('visibilitychange', dispatchOpen);
      return;
    }
    document.removeEventListener('visibilitychange', dispatchOpen);
    try {
      if (options.reconnect && socket.protocol !== dEntryPageReconnectProtocol)
        throw new EmployeeEntryError(503);
      send({
        type: 'open',
        endpoint: '$d-entry/page',
        payload: {
          args: {
            reuseEmployee: true,
            ...(options.reconnect && { reconnect: options.reconnect }),
            ...(options.backgroundSource && {
              backgroundSource: options.backgroundSource,
            }),
          },
        },
      });
      dispatched = true;
    } catch (error) {
      failure = fail(error);
    }
  }
  socket.addEventListener('open', dispatchOpen, { once: true });
  socket.addEventListener('message', (event) => {
    if (complete) return;
    try {
      if (typeof event.data !== 'string')
        throw Error('Invalid native page frame');
      const frame = parseRemoteStreamServerMessage(event.data);
      if (frame.streamId !== id) {
        if (frame.type === 'end') unconfirmedStreams.delete(frame.streamId);
        // Already-delivered old-generation frames can follow the reset
        // notice. Reconnect opens new native reads from their normal cursors.
        if (requested || refreshingSkills) return;
        if (!nativeMux) throw Error('Unexpected native page stream');
        nativeMux.postMessage({ type: 'frame', data: event.data });
        return;
      }
      if (setupCancelled) throw Error('Unexpected native page terminal');
      if (
        frame.type === 'error' &&
        options.backgroundSource &&
        !scopeId &&
        frame.error.code === 'gateway/cancelled' &&
        frame.error.message === 'Background page not opened'
      ) {
        requested = setupCancelled = true;
        ready.reject(new EmployeeEntryError(503));
        return;
      }
      if (
        frame.type === 'error' &&
        requested &&
        !scopeId &&
        frame.error.code === 'gateway/cancelled' &&
        frame.error.message === 'Page closed during setup'
      ) {
        // The Worker emits this terminal only after joining the unopened
        // page operation. Also wait for the actual clean socket close.
        setupCancelled = true;
        return;
      }
      if (frame.type === 'error')
        throw Object.assign(Error(frame.error.message), frame.error);
      if (frame.type === 'end' && requested && gotClosed && !gotEnd) {
        gotEnd = true;
        return;
      }
      if (frame.type !== 'item' || gotClosed)
        throw Error('Unexpected native page terminal');
      if (scopeId) {
        if (frame.value === 'pong') {
          window.clearTimeout(probeTimer);
          probeTimer = undefined;
          return;
        }
        const withdrawal = DEntryPageRevokedSchema.safeParse(frame.value);
        if (withdrawal.success) {
          if (revoked || withdrawal.data.scopeId !== scopeId)
            throw Error('Unexpected native page withdrawal');
          revoked = true;
          requested = true;
          stopProbing();
          closeMux();
          const reason = Error('Native page authority withdrawn');
          switching?.proof.abort(reason);
          switching?.result.reject(reason);
          switching = undefined;
          onRevoked(
            withdrawal.data.status
              ? new EmployeeEntryError(withdrawal.data.status)
              : undefined,
          );
          return;
        }
        const directoryNotice = DEntryPageDirectoryChangedSchema.safeParse(
          frame.value,
        );
        if (directoryNotice.success) {
          if (!requested && directoryNotice.data.scopeId === scopeId)
            onDirectoryChanged?.(scopeId);
          return;
        }
        const skillNotice = DEntryPageSkillRefreshSchema.safeParse(frame.value);
        if (skillNotice.success) {
          const notice = skillNotice.data;
          if (requested) return;
          if (notice.type === 'skills-changed') {
            refreshSkills(notice.scopeId);
          } else if (
            notice.type === 'skills-refreshed' &&
            notice.scopeId === scopeId &&
            refreshingSkills === scopeId
          ) {
            refreshingSkills = undefined;
            onSkillsRefreshed?.(scopeId, ++muxGeneration);
          }
          return;
        }
        if (switching) {
          const decoded = DEntryPageSwitchResultSchema.safeParse(frame.value);
          if (decoded.success) {
            const value = decoded.data;
            if (
              value.requestId !== switching.id ||
              (value.type === 'switched' &&
                value.threadId !== switching.threadId)
            )
              throw Error('Unexpected native page switch acknowledgement');
            const { result, proof } = switching;
            switching = undefined;
            proof.abort();
            if (value.type === 'switched') {
              scopeId = value.scopeId;
              refreshingSkills = undefined;
              carrierSelection = { ...selection, threadId: value.threadId };
              for (const streamId of value.retiredStreams ?? [])
                unconfirmedStreams.delete(streamId);
              // Use the same FIFO as native snapshots and stream terminals.
              nativeMux?.postMessage({ type: 'scope', issued: value });
            }
            result.resolve(value.type === 'switched' ? value : undefined);
            refreshDeferredSkills();
            return;
          }
        }
        if (
          !requested ||
          DEntryPageClosedSchema.parse(frame.value).scopeId !== scopeId
        )
          throw Error('Unexpected native page acknowledgement');
        gotClosed = true;
      } else {
        const value = DEntryPageOpenedSchema.parse(frame.value);
        scopeId = value.scopeReference.scopeId;
        if (!requested) {
          document.addEventListener('visibilitychange', probe);
          window.addEventListener('online', probe);
          ready.resolve(value);
        }
      }
    } catch (error) {
      failure = fail(error);
    }
  });
  socket.addEventListener(
    'close',
    (event) => {
      if (!dispatched) {
        fail(failure ?? Error('Native page carrier did not open'));
        joined.resolve();
        return;
      }
      if ((gotEnd || setupCancelled) && event.wasClean && !failure) {
        closeMux();
        complete = true;
        joined.resolve();
        return;
      }
      const denial =
        event.code === 4401
          ? new EmployeeEntryError(401)
          : [1008, 4403].includes(event.code)
            ? new EmployeeEntryError(403)
            : undefined;
      const error =
        failure ?? denial ?? Error('Native page close is unconfirmed');
      // The close event includes refusal codes which an earlier error event
      // would hide. A replacement still must negotiate and join the old scope.
      fail(error, !denial);
      joined.reject(error);
    },
    { once: true },
  );
  function close() {
    if (!requested && !complete) {
      requested = true;
      stopProbing();
      const reason = new DOMException('Page closed', 'AbortError');
      switching?.proof.abort(reason);
      switching?.result.reject(reason);
      closeMux();
      ready.reject(new DOMException('Page closed', 'AbortError'));
      if (socket.readyState === WebSocket.OPEN && dispatched) end();
      else if (socket.readyState <= WebSocket.OPEN) socket.close();
    }
    return joined.promise;
  }
  return {
    ready: ready.promise,
    get dispatched() {
      return dispatched;
    },
    switchThread(threadId: string, requestId: string) {
      if (
        !scopeId ||
        !nativeMux ||
        switching ||
        requested ||
        complete ||
        socket.readyState !== WebSocket.OPEN
      )
        return Promise.resolve(undefined);
      const result = pendingPageResult<SwitchedPage | undefined>();
      const proof = new AbortController();
      switching = { id: requestId, threadId, proof, result };
      const query = new URLSearchParams({
        ...carrierSelection,
        scopeId,
        requestId,
        targetThreadId: threadId,
        dispatch: 'direct',
      });
      // A current same-origin cookie must prove that this is the login owning
      // the published scope, independently of the token captured by the socket.
      void fetch('/api/v1/d-entry/profile/switch?' + query, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'error',
        signal: proof.signal,
      })
        .then((response) => {
          if (response.status !== 204)
            throw new EmployeeEntryError(response.status);
        })
        .catch((error: unknown) => {
          if (switching?.id !== requestId || requested) return;
          // The Worker can commit the switch even when the HTTP reply is
          // lost on its way back. Only an explicit denial settles this path;
          // otherwise the socket receipt or its existing deadline owns it.
          if (
            !(error instanceof EmployeeEntryError) ||
            ![400, 401, 403, 404].includes(error.status)
          )
            return;
          switching = undefined;
          // A check over HTTP does not report the health of the old socket.
          // The caller uses its existing explicit close-and-join protocol.
          result.reject(error);
        });
      return result.promise;
    },
    attachMux(
      endpoint: MessagePort | (() => MessagePort | undefined),
      requestedScope = scopeId,
      requestedGeneration = muxGeneration,
    ) {
      if (
        !scopeId ||
        scopeId !== requestedScope ||
        nativeMux ||
        refreshingSkills ||
        requested ||
        complete ||
        socket.readyState !== WebSocket.OPEN
      ) {
        if (typeof endpoint !== 'function') {
          endpoint.postMessage({ type: 'close' });
          endpoint.close();
        }
        return;
      }
      if (requestedGeneration !== muxGeneration) {
        // A refreshed notice can precede the iframe listener on startup.
        // Its next authenticated offer proves it can now receive the notice.
        if (requestedGeneration < muxGeneration)
          onSkillsRefreshed?.(scopeId, muxGeneration);
        return;
      }
      // Leave the offer in its original document until the carrier can own it.
      const port = typeof endpoint === 'function' ? endpoint() : endpoint;
      if (!port) return;
      nativeMux = port;
      port.onmessage = (event) => {
        if (nativeMux !== port || requested || complete) return;
        try {
          if (event.data?.type === 'close') {
            void close().catch(() => {});
            return;
          }
          if (
            event.data?.type !== 'frame' ||
            typeof event.data.data !== 'string'
          )
            throw Error('Invalid native resource frame');
          const frame = parseRemoteStreamClientMessage(event.data.data);
          if (
            frame.streamId === id ||
            (frame.type === 'open' && frame.endpoint === '$d-entry/page')
          )
            throw Error('A borrowed mux cannot control its page');
          if (pageMuxMayWrite(frame)) unconfirmedStreams.add(frame.streamId);
          if (frame.type === 'open')
            socket.send(
              JSON.stringify({
                ...frame,
                pageScopeId: event.data.resourceScopeId,
              }),
            );
          else socket.send(event.data.data);
        } catch (error) {
          failure = fail(error);
        }
      };
      port.onmessageerror = () => {
        failure = fail(Error('Invalid native resource frame'));
      };
      port.postMessage({ type: 'open' });
    },
    close,
    abandon() {
      const reason = Error('Native page close is unconfirmed');
      failure = fail(reason) ?? failure;
    },
  };
}
