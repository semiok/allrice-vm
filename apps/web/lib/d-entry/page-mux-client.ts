import { parseRemoteStreamClientMessage } from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import { pageMuxAttach } from './page-messages';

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
): NativePageSocket {
  const { port1, port2 } = new MessageChannel();
  const events = new EventTarget();
  let readyState: number = WebSocket.CONNECTING;
  let suspended = false;
  function finish() {
    if (readyState === WebSocket.CLOSED) return;
    readyState = WebSocket.CLOSED;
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
      for (const streamId of ids)
        events.dispatchEvent(
          new MessageEvent('message', {
            data: JSON.stringify({ type: 'end', streamId }),
          }),
        );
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
      port1.postMessage({
        type: 'frame',
        data,
        resourceScopeId: currentScope(),
      });
    },
    close() {
      if (readyState === WebSocket.CLOSED) return;
      if (!suspended) port1.postMessage({ type: 'close' });
      finish();
    },
  };
}
