'use client';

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
  const message = `正在准备“${fileName}”…`;
  return (
    <span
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
