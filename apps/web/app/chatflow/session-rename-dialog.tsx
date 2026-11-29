'use client';

import { useId, useLayoutEffect, useRef, useState } from 'react';
import {
  Button,
  Input,
  Modal,
  observeComposition,
} from '@deepseek-ai/dsh-client-ui-primitives';
import styles from './session-rename-dialog.module.css';

export function SessionRenameDialog({
  title,
  busy,
  error,
  returnFocus,
  onClose,
  onSubmit,
}: {
  title: string;
  busy: boolean;
  error: string;
  returnFocus?: () => void;
  onClose: () => void;
  onSubmit: (title: string) => Promise<void>;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const composition = useRef<ReturnType<typeof observeComposition>>(null);
  const [value, setValue] = useState(title);

  useLayoutEffect(() => {
    // The row menu's dismissal may restore focus during the same commit.
    const field = input.current;
    field?.focus({ preventScroll: true });
    const guard = field && observeComposition(field.ownerDocument);
    composition.current = guard;
    return () => {
      guard?.dispose();
      composition.current = null;
      if (returnFocus) queueMicrotask(returnFocus);
    };
  }, [returnFocus]);

  return (
    <Modal
      open
      title="重命名会话"
      closeLabel="关闭"
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={id}
            disabled={busy || !value.trim()}
          >
            {busy ? '保存中…' : '保存'}
          </Button>
        </>
      }
    >
      <form
        id={id}
        className={styles.form}
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && value.trim()) void onSubmit(value.trim());
        }}
      >
        <label htmlFor={id + '-title'}>会话名称</label>
        <Input
          ref={input}
          id={id + '-title'}
          data-modal-autofocus
          maxLength={160}
          required
          value={value}
          disabled={busy}
          aria-describedby={error ? id + '-error' : undefined}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              composition.current?.guards(event.nativeEvent)
            )
              event.preventDefault();
          }}
          onChange={(event) => setValue(event.target.value)}
        />
        {error && (
          <p id={id + '-error'} role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
