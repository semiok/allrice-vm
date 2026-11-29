'use client';

import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import css from './reference-prepare-status.module.css';

export function ReferencePrepareStatus({
  fileName,
  onCancel,
  inline = false,
  className,
}: {
  fileName: string;
  onCancel: () => void;
  inline?: boolean;
  className?: string;
}) {
  const message = `正在准备“${fileName}”…`;
  return (
    <span className={inline ? css.inline : className}>
      <span role="status" aria-label={inline ? message : undefined}>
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
