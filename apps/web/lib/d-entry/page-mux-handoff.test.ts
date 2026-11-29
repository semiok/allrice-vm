import { afterEach, expect, it, vi } from 'vitest';
import { offerPageMuxPort, takePageMuxPort } from './page-mux-handoff';

const address = {
  scopeId: 'document-scope',
  resourceScopeId: 'resource-scope',
  bindingRef: 'employee-binding',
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
        takePageMuxPort(child, offer.portId, { ...address, [key]: 'old' }),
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
