import { addAbortListener } from 'node:events';

export type LinkedAbortSignal = Disposable & {
  readonly signal: AbortSignal;
  dispose(): void;
};

type LinkOptions = {
  timeoutMs?: number;
  timeoutReason?: Error | DOMException;
  /** Force an operation-owned signal at a handoff to another owner. */
  ownSignal?: true;
};

function link(signal: AbortSignal, dispose: () => void): LinkedAbortSignal {
  return { signal, dispose, [Symbol.dispose]: dispose };
}

function noop() {}

/**
 * Link cancellation only for the lifetime owned by the caller. Disposing a
 * link never cancels the operation or changes the original sources.
 */
export function createLinkedAbortSignal(
  signals: readonly AbortSignal[],
  { timeoutMs, timeoutReason, ownSignal }: LinkOptions = {},
): LinkedAbortSignal {
  if (signals.length === 1 && timeoutMs === undefined && !ownSignal)
    return link(signals[0]!, noop);
  const sources = new Set(signals);
  if (sources.size === 1 && timeoutMs === undefined && !ownSignal)
    return link(sources.values().next().value!, noop);
  const first = signals.find((signal) => signal.aborted);
  if (first) return link(AbortSignal.abort(first.reason), noop);

  const controller = new AbortController();
  const subscriptions: Disposable[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    for (const subscription of subscriptions) subscription[Symbol.dispose]();
    subscriptions.length = 0;
  }
  function abort(reason: unknown) {
    if (disposed) return;
    dispose();
    controller.abort(reason);
  }
  try {
    for (const source of sources) {
      const forward = () => abort(source.reason);
      let subscription: Disposable;
      try {
        subscription = addAbortListener(source, forward);
      } catch (error) {
        // A source can install a listener and then fail registration.
        source.removeEventListener('abort', forward);
        throw error;
      }
      if (disposed) subscription[Symbol.dispose]();
      else subscriptions.push(subscription);
      // A signal-like subclass can abort synchronously during registration.
      if (source.aborted) abort(source.reason);
      if (disposed) break;
    }
    if (!disposed && timeoutMs !== undefined) {
      timer = setTimeout(
        () =>
          abort(
            timeoutReason ??
              new DOMException(
                'The operation was aborted due to timeout',
                'TimeoutError',
              ),
          ),
        timeoutMs,
      ).unref();
    }
    return link(controller.signal, dispose);
  } catch (error) {
    dispose();
    throw error;
  }
}

/** Own cancellation through the callback's settlement. Escaping resources
 * carry a link until their consumer closes or joins them. */
export async function withLinkedAbortSignal<T>(
  signals: readonly AbortSignal[],
  fn: (signal: AbortSignal) => T | PromiseLike<T>,
  options?: LinkOptions,
): Promise<T> {
  const { signal, dispose } = createLinkedAbortSignal(signals, options);
  try {
    return await fn(signal);
  } finally {
    dispose();
  }
}
