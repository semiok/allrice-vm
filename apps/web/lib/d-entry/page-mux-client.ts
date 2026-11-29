import {
  parseRemoteStreamClientMessage,
  parseRemoteStreamServerMessage,
} from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import { pageMuxAttach } from './page-messages';
import type { BeginPageWrite } from './page-write-safety';

// Opens on these lanes subscribe to native state. An uplink item still
// counts as a possible write until its Worker stream ends successfully.
const readOnlyStreams = new Set([
  '$events',
  'job/follow',
  'job/list',
  'remoteAccess/follow',
  'session/control',
  'session/follow',
  'workspace/follow',
]);
export function pageMuxMayWrite(
  frame: ReturnType<typeof parseRemoteStreamClientMessage>,
) {
  return (
    frame.type === 'item' ||
    (frame.type === 'open' && !readOnlyStreams.has(frame.endpoint))
  );
}

export type NativePageSocket = Pick<
  WebSocket,
  'readyState' | 'send' | 'close'
> &
  Pick<EventTarget, 'addEventListener' | 'removeEventListener'> & {
    endStreams?(ids: readonly string[]): void;
  };

/** Expose the rc.2 text-stream socket interface to the owned iframe without
 * opening another connection or handing it the parent page protocol. */
export function borrowPageMux(
  scopeId: string,
  resourceScopeId = scopeId,
  canSendInput: () => boolean = () => true,
  currentScope: () => string = () => resourceScopeId,
  applyScope?: (issued: unknown) => void,
  beginWrite?: BeginPageWrite,
): NativePageSocket {
  const { port1, port2 } = new MessageChannel();
  const events = new EventTarget();
  let readyState: number = WebSocket.CONNECTING;
  let suspended = false;
  const writes = new Map<string, NonNullable<ReturnType<BeginPageWrite>>>();
  function settle(streamId: string, confirmed: boolean) {
    writes.get(streamId)?.(confirmed);
    writes.delete(streamId);
  }
  function finish() {
    if (readyState === WebSocket.CLOSED) return;
    readyState = WebSocket.CLOSED;
    for (const id of writes.keys()) settle(id, false);
    port1.close();
    events.dispatchEvent(
      new CloseEvent('close', { wasClean: true, code: 1000 }),
    );
  }
  port1.onmessage = ({ data }) => {
    if (data?.type === 'suspend') {
      // The parent has fenced this document. Disconnect the port now, but
      // leave native presentation intact until the document is retired.
      suspended = true;
      port1.close();
    } else if (data?.type === 'close') {
      finish();
    } else if (data?.type === 'scope' && readyState === WebSocket.OPEN) {
      applyScope?.(data.issued);
    } else if (data?.type === 'open' && readyState === WebSocket.CONNECTING) {
      readyState = WebSocket.OPEN;
      events.dispatchEvent(new Event('open'));
    } else if (
      data?.type === 'frame' &&
      typeof data.data === 'string' &&
      readyState === WebSocket.OPEN
    ) {
      const frame = parseRemoteStreamServerMessage(data.data);
      if (frame.type === 'end' || frame.type === 'error')
        settle(frame.streamId, frame.type === 'end');
      events.dispatchEvent(new MessageEvent('message', { data: data.data }));
    }
  };
  port1.onmessageerror = () => finish();
  parent.postMessage(
    { type: pageMuxAttach, scopeId, resourceScopeId },
    location.origin,
    [port2],
  );
  return {
    get readyState() {
      return readyState;
    },
    endStreams(ids) {
      for (const streamId of ids) {
        settle(streamId, true);
        events.dispatchEvent(
          new MessageEvent('message', {
            data: JSON.stringify({ type: 'end', streamId }),
          }),
        );
      }
    },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    send(data) {
      if (
        typeof data !== 'string' ||
        readyState !== WebSocket.OPEN ||
        suspended ||
        (!canSendInput() &&
          parseRemoteStreamClientMessage(data).type === 'item')
      )
        throw new DOMException(
          'Native resource mux is unavailable',
          'InvalidStateError',
        );
      const frame = parseRemoteStreamClientMessage(data);
      const write =
        !writes.has(frame.streamId) && pageMuxMayWrite(frame)
          ? beginWrite?.()
          : undefined;
      // Fence the write before queuing the MessagePort task in the parent.
      if (write) writes.set(frame.streamId, write);
      try {
        port1.postMessage({
          type: 'frame',
          data,
          resourceScopeId: currentScope(),
        });
      } catch (error) {
        if (write) settle(frame.streamId, true);
        throw error;
      }
    },
    close() {
      if (readyState === WebSocket.CLOSED) return;
      if (!suspended) port1.postMessage({ type: 'close' });
      finish();
    },
  };
}
