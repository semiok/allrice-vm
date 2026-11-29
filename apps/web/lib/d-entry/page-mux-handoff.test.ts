import { afterEach, expect, it, vi } from 'vitest';
import { openNativePageCarrier } from './page-carrier';
import { borrowPageMux } from './page-mux-client';
import { offerPageMuxPort, takePageMuxPort } from './page-mux-handoff';

const address = {
  scopeId: 'document-scope',
  resourceScopeId: 'resource-scope',
  bindingRef: 'employee-binding',
  muxGeneration: 0,
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('joins one endpoint only for its exact document, offer, scopes and binding', () => {
  const child = {} as Document;
  vi.stubGlobal('document', child);
  const { port1, port2 } = new MessageChannel();
  const offer = offerPageMuxPort(port2, address);
  let borrowed: MessagePort | undefined;
  try {
    expect(
      takePageMuxPort({} as Document, offer.portId, address),
    ).toBeUndefined();
    expect(takePageMuxPort(child, 'old-offer', address)).toBeUndefined();
    for (const key of Object.keys(address) as (keyof typeof address)[])
      expect(
        takePageMuxPort(child, offer.portId, {
          ...address,
          [key]: key === 'muxGeneration' ? 1 : 'old',
        }),
      ).toBeUndefined();
    borrowed = takePageMuxPort(child, offer.portId, address);
    expect(borrowed).toBeInstanceOf(MessagePort);
    expect(takePageMuxPort(child, offer.portId, address)).toBeUndefined();
  } finally {
    offer.release();
    borrowed?.close();
    port1.close();
  }
});

it('withdraws the endpoint and rejects a late notice from its old generation', () => {
  const child = {} as Document;
  vi.stubGlobal('document', child);
  const first = new MessageChannel();
  const closed = vi.spyOn(first.port2, 'close');
  const second = new MessageChannel();
  const previous = offerPageMuxPort(first.port2, address);
  previous.release();
  const current = offerPageMuxPort(second.port2, address);
  let borrowed: MessagePort | undefined;
  try {
    previous.release();
    expect(closed).toHaveBeenCalledOnce();
    expect(takePageMuxPort(child, previous.portId, address)).toBeUndefined();
    borrowed = takePageMuxPort(child, current.portId, address);
    expect(borrowed).toBeInstanceOf(MessagePort);
  } finally {
    current.release();
    borrowed?.close();
    first.port1.close();
    second.port1.close();
  }
});

it('closes an untransferable endpoint and consumes its offer', () => {
  const child = {} as Document;
  vi.stubGlobal('document', child);
  const { port1, port2 } = new MessageChannel();
  const closed = vi.spyOn(port2, 'close');
  const error = new DOMException('Transfer rejected', 'DataCloneError');
  vi.spyOn(globalThis, 'structuredClone').mockImplementationOnce(() => {
    throw error;
  });
  const offer = offerPageMuxPort(port2, address);
  const take = () => takePageMuxPort(child, offer.portId, address);
  try {
    expect(take).toThrow(error);
    expect(take()).toBeUndefined();
    expect(closed).toHaveBeenCalledOnce();
  } finally {
    offer.release();
    port1.close();
  }
});

it('closes a pending socket on abort even if its open receipt is already queued', async () => {
  const child = {} as Document;
  const publish = vi.fn();
  const start = vi.fn(() => 42);
  const stop = vi.fn();
  vi.stubGlobal('document', child);
  vi.stubGlobal('window', {
    frameElement: { hasAttribute: () => true },
    postMessage: publish,
    setInterval: start,
    clearInterval: stop,
  });
  vi.stubGlobal('parent', {});
  vi.stubGlobal('location', { origin: 'https://workbench.test' });
  vi.stubGlobal('CloseEvent', class extends Event {});
  const lifetime = new AbortController();
  const socket = borrowPageMux(address, lifetime.signal);
  const open = vi.fn();
  const closed = vi.fn();
  socket.addEventListener('open', open);
  socket.addEventListener('close', closed);
  const offer = publish.mock.calls[0]?.[0];
  const port = takePageMuxPort(child, offer.portId, address);
  try {
    expect(port).toBeInstanceOf(MessagePort);
    port!.postMessage({ type: 'open' });
    lifetime.abort();
    await new Promise((settle) => setImmediate(settle));
    expect(socket.readyState).toBe(3);
    expect(open).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledExactlyOnceWith(42);
  } finally {
    socket.close();
    port?.close();
  }
});

it('leaves an old offer unclaimed when a second skills refresh completes on the same carrier', async () => {
  const send = vi.fn<(data: string) => void>();
  const wire = Object.assign(new EventTarget(), {
    readyState: 1,
    send,
    close: vi.fn(),
  });
  vi.stubGlobal(
    'WebSocket',
    Object.assign(
      function () {
        return wire;
      },
      { OPEN: 1 },
    ),
  );
  vi.stubGlobal('location', { origin: 'https://workbench.test' });
  vi.stubGlobal('document', new EventTarget());
  vi.stubGlobal('window', Object.assign(new EventTarget(), { clearTimeout }));
  const identity = {
    organizationId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    personId: crypto.randomUUID(),
    employeeInstanceId: crypto.randomUUID(),
    employeeVersionId: crypto.randomUUID(),
    employeeRevision: 1,
    threadId: crypto.randomUUID(),
  };
  const onRevoked = vi.fn();
  const onSkillsRefreshed = vi.fn();
  const carrier = openNativePageCarrier(identity, identity, onRevoked, {
    onSkillsRefreshed,
  });
  const scopeId = crypto.randomUUID();
  const channel = new MessageChannel();
  try {
    wire.dispatchEvent(new Event('open'));
    const { streamId } = JSON.parse(send.mock.calls[0]![0]);
    const receive = (value: object) =>
      wire.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ type: 'item', streamId, value }),
        }),
      );
    receive({
      type: 'opened',
      scopeReference: { scopeId },
      bindingRef: address.bindingRef,
    });
    await carrier.ready;
    for (let generation = 1; generation <= 2; generation++) {
      receive({ type: 'skills-changed', scopeId });
      receive({ type: 'skills-refreshed', scopeId });
      expect(onSkillsRefreshed).toHaveBeenLastCalledWith(scopeId, generation);
    }
    const stale = vi.fn(() => channel.port2);
    onSkillsRefreshed.mockClear();
    carrier.attachMux(stale, scopeId, 1);
    expect(stale).not.toHaveBeenCalled();
    expect(onSkillsRefreshed).toHaveBeenCalledExactlyOnceWith(scopeId, 2);
    const current = vi.fn(() => channel.port2);
    const opened = new Promise((resolve) => {
      channel.port1.onmessage = ({ data }) => resolve(data);
    });
    carrier.attachMux(current, scopeId, 2);
    expect(current).toHaveBeenCalledOnce();
    await expect(opened).resolves.toEqual({ type: 'open' });
    expect(onRevoked).not.toHaveBeenCalled();
    expect(wire.close).not.toHaveBeenCalled();
  } finally {
    carrier.abandon();
    channel.port1.close();
    channel.port2.close();
  }
});
