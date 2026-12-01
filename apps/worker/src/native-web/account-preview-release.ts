/** Private evidence bound to the trusted Worker Response object, never to an
 * HTTP header or a client-supplied file path. */
export const previewRelease = new WeakMap<
  Response,
  {
    verify(signal: AbortSignal): Promise<void>;
    release(): void;
  }
>();
