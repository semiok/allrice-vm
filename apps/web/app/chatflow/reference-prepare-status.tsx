'use client';

import { useLayoutEffect, useRef } from 'react';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import css from './reference-prepare-status.module.css';

export function ReferencePrepareStatus({
  fileName,
  onCancel,
  inline = false,
  reserved = false,
  className,
}: {
  fileName: string;
  onCancel: () => void;
  inline?: boolean;
  reserved?: boolean;
  className?: string;
}) {
  const status = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const node = status.current;
    const actions = node?.parentElement;
    if (!inline || reserved || !node || !actions) return;
    return () => {
      const document = node.ownerDocument;
      const previousFocus = document.activeElement;
      // Keep focus that has already moved to the composer or another control.
      if (!node.contains(previousFocus)) return;
      queueMicrotask(() => {
        if (
          !actions.isConnected ||
          actions.closest('[inert], [hidden]') ||
          (document.activeElement !== document.body &&
            document.activeElement !== previousFocus)
        )
          return;
        const target =
          actions.querySelector<HTMLButtonElement>(
            '[data-reference-quote] button:not(:disabled):not([aria-disabled="true"])',
          ) ??
          actions.querySelector<HTMLButtonElement>(
            'button[aria-haspopup="menu"]:not(:disabled)',
          );
        target?.focus({ preventScroll: true });
      });
    };
  }, [inline, reserved]);
  const message = `正在准备“${fileName}”…`;
  return (
    <span
      ref={status}
      className={inline ? css.inline : className}
      data-reserved={reserved || undefined}
      aria-hidden={reserved || undefined}
      inert={reserved || undefined}
    >
      <span
        role={reserved ? undefined : 'status'}
        aria-label={inline && !reserved ? message : undefined}
      >
        {inline ? '准备中…' : message}
      </span>{' '}
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={onCancel}
        aria-label={inline ? '取消等待' : undefined}
      >
        {inline ? '取消' : '取消等待'}
      </Button>
    </span>
  );
}
