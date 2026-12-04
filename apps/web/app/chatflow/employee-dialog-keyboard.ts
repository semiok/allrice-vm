'use client';

import { useLayoutEffect, useRef } from 'react';
import { observeComposition } from '@deepseek-ai/dsh-client-ui-primitives';

/** Preserve the native modal's Escape rules atop the workbench dialog. */
export function useEmployeeDialogKeyboard(open = true) {
  const composition = useRef<ReturnType<typeof observeComposition>>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const observer = observeComposition(document);
    composition.current = observer;
    return () => {
      observer.dispose();
      composition.current = null;
    };
  }, [open]);

  const composing = (event: KeyboardEvent) =>
    composition.current?.guards(event) ?? false;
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
