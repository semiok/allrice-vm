'use client';

import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  observeComposition,
  useModalLayer,
} from '@deepseek-ai/dsh-client-ui-primitives';

/** A Base UI portal can mount after its parent effect. Register its actual popup. */
export function useEmployeeDialogLayer(close: () => void, open = true) {
  const [popup, setPopup] = useState<HTMLDivElement | null>(null);
  const layer = useMemo(() => ({ current: popup }), [popup]);
  useModalLayer(layer, open && popup !== null, close);
  return setPopup;
}

/** Preserve the native modal's Escape rules atop the workbench dialog. */
export function useEmployeeDialogKeyboard(open = true) {
  const composition = useRef<ReturnType<typeof observeComposition>>(null);
  const lastKey = useRef<{ event: KeyboardEvent; guarded: boolean }>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const observer = observeComposition(document);
    composition.current = observer;
    return () => {
      observer.dispose();
      composition.current = null;
      lastKey.current = null;
    };
  }, [open]);

  const composing = (event: KeyboardEvent) => {
    // The popup and document can receive the same keydown. DSH's late-key
    // guard is consumed when read, so both handlers must share its decision.
    if (lastKey.current?.event === event) return lastKey.current.guarded;
    const guarded = composition.current?.guards(event) ?? false;
    lastKey.current = { event, guarded };
    return guarded;
  };
  return {
    composing,
    ignoreEscape(reason: string, event: Event) {
      return (
        reason === 'escape-key' &&
        (event.defaultPrevented ||
          (event instanceof KeyboardEvent &&
            (event.shiftKey ||
              event.altKey ||
              event.ctrlKey ||
              event.metaKey ||
              event.repeat ||
              composing(event))))
      );
    },
  };
}
