import type { Context } from '@deepseek-ai/cordis';
import type {
  ComponentType,
  FunctionComponent,
  createElement,
  useSyncExternalStore,
} from 'react';
import type { flushSync } from 'react-dom';

/** Collect the native registration and its React view in reverse disposal
 * order. The view owns its portals even when their DOM lives outside the slot. */
export function registerEmployeeSlotView<Props extends object>(
  ctx: Context,
  register: (view: FunctionComponent<Props>) => () => void,
  View: ComponentType<Props>,
  react: {
    createElement: typeof createElement;
    useSyncExternalStore: typeof useSyncExternalStore;
  },
  flush: typeof flushSync,
  documentSignal?: AbortSignal,
) {
  return ctx.effect(function* () {
    const lifetime = new AbortController();
    const signal = lifetime.signal;
    const mounted = () => !signal.aborted && !documentSignal?.aborted;
    const subscribe = (changed: () => void) => {
      signal.addEventListener('abort', changed, { once: true });
      return () => signal.removeEventListener('abort', changed);
    };
    function LiveSlot(props: Props) {
      return react.useSyncExternalStore(subscribe, mounted)
        ? react.createElement(View, props)
        : null;
    }
    yield register(LiveSlot);
    const unmount = () => {
      if (!signal.aborted) flush(() => lifetime.abort());
    };
    documentSignal?.addEventListener('abort', unmount, { once: true });
    yield () => {
      documentSignal?.removeEventListener('abort', unmount);
      unmount();
    };
  }, 'employee slot view lifetime');
}
