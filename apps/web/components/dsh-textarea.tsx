'use client';

import type { ComponentProps } from 'react';
import styles from './dsh-textarea.module.css';

/** rc.2 exposes Input for single-line fields. Preserve native multiline behavior. */
export function DshTextarea({
  className,
  ...props
}: ComponentProps<'textarea'>) {
  return (
    <textarea
      {...props}
      className={className ? `${styles.field} ${className}` : styles.field}
    />
  );
}
