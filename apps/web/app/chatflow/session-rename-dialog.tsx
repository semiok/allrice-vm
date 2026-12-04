'use client';

import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconButton,
} from '@allrice/ui/workbench';
import {
  Input,
  IconCloseOutlineRegular,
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

  const attachField = useCallback((field: HTMLInputElement | null) => {
    composition.current?.dispose();
    input.current = field;
    composition.current = field && observeComposition(field.ownerDocument);
  }, []);
  useLayoutEffect(
    () => () => {
      if (returnFocus) queueMicrotask(returnFocus);
    },
    [returnFocus],
  );

  return (
    <>
      <Dialog
        open
        disablePointerDismissal={busy}
        onOpenChange={(open, event) => {
          if (open) return;
          const key = event.event;
          if (
            busy ||
            (event.reason === 'escape-key' &&
              key instanceof KeyboardEvent &&
              (key.repeat ||
                key.altKey ||
                key.ctrlKey ||
                key.metaKey ||
                key.shiftKey ||
                composition.current?.guards(key)))
          ) {
            event.cancel();
            return;
          }
          onClose();
        }}
      >
        <DialogContent
          aria-modal="true"
          size="confirm"
          initialFocus={input}
          finalFocus={returnFocus ? false : undefined}
        >
          <DialogHeader className={styles.header}>
            <DialogTitle className={styles.title}>重命名会话</DialogTitle>
            <IconButton aria-label="关闭" disabled={busy} onClick={onClose}>
              <IconCloseOutlineRegular size={16} />
            </IconButton>
          </DialogHeader>
          <DialogBody>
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
                ref={attachField}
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
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button
              type="submit"
              form={id}
              loading={busy}
              disabled={!value.trim()}
            >
              {busy ? '保存中…' : '保存'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
