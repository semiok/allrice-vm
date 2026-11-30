import {
  parseRemoteStreamClientMessage,
  parseRemoteStreamServerMessage,
} from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import { pageMuxAttach, sendPageMessage } from './page-messages';
import { offerPageMuxPort, type PageMuxAddress } from './page-mux-handoff';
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

// rc.2 expects WebSocket readyState values. The borrowed socket has no
// dependency on the iframe's potentially wrapped WebSocket constructor.
const connecting = 0;
export const nativePageSocketOpen = 1;
const closed = 3;
const attachRetryMs = 250;

/** Expose the rc.2 text-stream socket interface to the owned iframe without
 * opening another connection or handing it the parent page protocol. */
export function borrowPageMux(
  address: PageMuxAddress,
  signal: AbortSignal,
  canSendInput: () => boolean = () => true,
  currentScope: () => string = () => address.resourceScopeId,
  applyScope?: (issued: unknown) => void,
  beginWrite?: BeginPageWrite,
): NativePageSocket {
  const { port1, port2 } = new MessageChannel();
  const events = new EventTarget();
  let readyState: number = connecting;
  let suspended = false;
  let offer: ReturnType<typeof offerPageMuxPort> | undefined;
  let retry: number | undefined;
  function stopOffering() {
    window.clearInterval(retry);
    signal.removeEventListener('abort', abortOpening);
    offer?.release();
  }
  const writes = new Map<string, NonNullable<ReturnType<BeginPageWrite>>>();
  function settle(streamId: string, confirmed: boolean) {
    writes.get(streamId)?.(confirmed);
    writes.delete(streamId);
  }
  function finish() {
    if (readyState === closed) return;
    readyState = closed;
    for (const id of writes.keys()) settle(id, false);
    stopOffering();
    port1.close();
    events.dispatchEvent(
      new CloseEvent('close', { wasClean: true, code: 1000 }),
    );
  }
  function abortOpening() {
    if (readyState === connecting) finish();
  }
  port1.onmessage = ({ data }) => {
    if (data?.type === 'suspend') {
      // The parent has fenced this document. Disconnect the port now, but
      // leave native presentation intact until the document is retired.
      suspended = true;
      port1.close();
    } else if (data?.type === 'close') {
      finish();
    } else if (data?.type === 'scope' && readyState === nativePageSocketOpen) {
      applyScope?.(data.issued);
    } else if (data?.type === 'open' && readyState === connecting) {
      readyState = nativePageSocketOpen;
      stopOffering();
      events.dispatchEvent(new Event('open'));
    } else if (
      data?.type === 'frame' &&
      typeof data.data === 'string' &&
      readyState === nativePageSocketOpen
    ) {
      const frame = parseRemoteStreamServerMessage(data.data);
      if (frame.type === 'end' || frame.type === 'error')
        settle(frame.streamId, frame.type === 'end');
      events.dispatchEvent(new MessageEvent('message', { data: data.data }));
    }
  };
  port1.onmessageerror = () => finish();
  try {
    signal.throwIfAborted();
    signal.addEventListener('abort', abortOpening, { once: true });
    if (window.frameElement?.hasAttribute('data-page-mux-offer')) {
      offer = offerPageMuxPort(port2, address);
      const notice = { type: pageMuxAttach, ...address, portId: offer.portId };
      const announce = () => {
        try {
          sendPageMessage(parent, notice);
        } catch {
          // The same document offer remains available for the next notice.
        }
      };
      retry = window.setInterval(announce, attachRetryMs);
      announce();
    } else {
      // An already loaded outer page still expects a transfer list.
      sendPageMessage(parent, { type: pageMuxAttach, ...address }, [port2]);
    }
  } catch (error) {
    port2.close();
    finish();
    throw error;
  }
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
        readyState !== nativePageSocketOpen ||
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
      if (readyState === closed) return;
      if (!suspended) port1.postMessage({ type: 'close' });
      finish();
    },
  };
}
