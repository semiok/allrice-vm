import { parseRemoteStreamClientMessage } from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import { pageMuxAttach, sendPageMessage } from './page-messages';
import { offerPageMuxPort, type PageMuxAddress } from './page-mux-handoff';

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
const open = 1;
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
): NativePageSocket {
  const { port1, port2 } = new MessageChannel();
  const events = new EventTarget();
  let readyState: number = connecting;
  let offer: ReturnType<typeof offerPageMuxPort> | undefined;
  let retry: number | undefined;
  function stopOffering() {
    window.clearInterval(retry);
    signal.removeEventListener('abort', abortOpening);
    offer?.release();
  }
  function finish(suspended = false) {
    if (readyState === closed) return;
    readyState = closed;
    stopOffering();
    port1.close();
    events.dispatchEvent(
      new CloseEvent('close', {
        wasClean: !suspended,
        code: suspended ? 1012 : 1000,
      }),
    );
  }
  function abortOpening() {
    if (readyState === connecting) finish();
  }
  port1.onmessage = ({ data }) => {
    if (data?.type === 'close' || data?.type === 'suspend') {
      finish(data.type === 'suspend');
    } else if (data?.type === 'scope' && readyState === open) {
      applyScope?.(data.issued);
    } else if (data?.type === 'open' && readyState === connecting) {
      readyState = open;
      stopOffering();
      events.dispatchEvent(new Event('open'));
    } else if (
      data?.type === 'frame' &&
      typeof data.data === 'string' &&
      readyState === open
    ) {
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
        readyState !== open ||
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
      if (readyState === closed) return;
      port1.postMessage({ type: 'close' });
      finish();
    },
  };
}
