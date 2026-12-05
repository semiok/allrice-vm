import { addAbortListener } from 'node:events';

/** Let a cancelled read stop waiting before it acquires locks. After `join`,
 * track the read until its transaction finishes. */
export function observeAccountRead<T>(
  signal: AbortSignal,
  read: (join: () => void) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancelled = addAbortListener(signal, () => reject(signal.reason));
    const join = () => cancelled[Symbol.dispose]();
    void Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return read(join);
      })
      .then(resolve, reject)
      .finally(join);
  });
}
