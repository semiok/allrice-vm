import { setTimeout as delay } from 'node:timers/promises';

export function isModelConnectionClosed(error: unknown): boolean {
  // Follow transport wrappers that carry no competing classification.
  for (let depth = 0; depth < 8 && error instanceof Error; depth++) {
    if ('code' in error && typeof error.code === 'string')
      return error.code === 'CONNECTION_CLOSED';
    error = error.cause;
  }
  return false;
}

/** Reacquire the same authorization proof. A claim, activation, or provider
 * operation must never be passed to this function. */
export async function retryModelConnectionRead<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  try {
    return await read();
  } catch (error) {
    signal.throwIfAborted();
    if (!isModelConnectionClosed(error)) throw error;
  }
  await delay(100, undefined, { signal }).catch((error: unknown) => {
    signal.throwIfAborted();
    throw error;
  });
  signal.throwIfAborted();
  return read();
}
