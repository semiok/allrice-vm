import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';

const readRetry = new AsyncLocalStorage<() => boolean>();

/** The encompassing authority read and its nested PG/observation readers
 * share one reconnect, even when they each have their own retry wrapper. */
export function withConnectionReadRetryBudget<T>(
  read: (spend: () => boolean) => T,
): T {
  const enclosing = readRetry.getStore();
  if (enclosing) return read(enclosing);
  let available = true;
  const spend = () => {
    const unused = available;
    available = false;
    return unused;
  };
  return readRetry.run(spend, read, spend);
}

export function isModelConnectionClosed(error: unknown): boolean {
  // Follow transport wrappers that carry no competing classification.
  for (let depth = 0; depth < 8 && error instanceof Error; depth++) {
    if ('code' in error && typeof error.code === 'string')
      return ['CONNECTION_CLOSED', 'ECONNRESET', 'UND_ERR_SOCKET'].includes(
        error.code,
      );
    error = error.cause;
  }
  return false;
}

/** Reacquire the same authorization proof. A claim, activation, or provider
 * operation must never be passed to this function. */
export function retryModelConnectionRead<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
): Promise<T> {
  return withConnectionReadRetryBudget(async (spend) => {
    signal.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      signal.throwIfAborted();
      if (!isModelConnectionClosed(error) || !spend()) throw error;
    }
    await delay(100, undefined, { signal }).catch((error: unknown) => {
      signal.throwIfAborted();
      throw error;
    });
    signal.throwIfAborted();
    return read();
  });
}
