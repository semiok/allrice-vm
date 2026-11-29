const pendingMuxPort = Symbol.for('allrice:d-entry:pending-mux-port');

export type PageMuxAddress = {
  scopeId: string;
  resourceScopeId: string;
  bindingRef: string;
  muxGeneration: number;
};

type Offer = PageMuxAddress & { portId: string; port: MessagePort };

type MuxDocument = Document & { [pendingMuxPort]?: Offer };

export function offerPageMuxPort(port: MessagePort, address: PageMuxAddress) {
  const owner: MuxDocument = document;
  if (owner[pendingMuxPort]) throw Error('Native page mux already offered');
  const portId = crypto.randomUUID();
  const offer = { ...address, portId, port };
  owner[pendingMuxPort] = offer;
  return {
    portId,
    release() {
      if (owner[pendingMuxPort] !== offer) return;
      delete owner[pendingMuxPort];
      port.close();
    },
  };
}

// Call only after authenticating the browser message and its exact frame.
export function takePageMuxPort(
  current: Document | null,
  portId: unknown,
  address: PageMuxAddress,
): MessagePort | undefined {
  const owner = current as MuxDocument | null;
  const offer = owner?.[pendingMuxPort];
  if (
    !owner ||
    !offer ||
    offer.portId !== portId ||
    offer.scopeId !== address.scopeId ||
    offer.resourceScopeId !== address.resourceScopeId ||
    offer.bindingRef !== address.bindingRef ||
    offer.muxGeneration !== address.muxGeneration
  )
    return;
  // Give the parent an endpoint in its own realm, without relying on the
  // window wrapper to preserve a transfer list. The offer belongs to one
  // exact Document and can only be taken once.
  delete owner[pendingMuxPort];
  try {
    return structuredClone(offer.port, { transfer: [offer.port] });
  } catch (error) {
    offer.port.close();
    throw error;
  }
}
