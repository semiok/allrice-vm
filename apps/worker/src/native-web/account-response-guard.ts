/** Private evidence bound to the trusted Worker Response object, never to an
 * HTTP header or a client-supplied resource address. */
export const accountResponseGuard = new WeakMap<
  Response,
  {
    verify(signal: AbortSignal): Promise<void>;
    release(): void;
  }
>();
