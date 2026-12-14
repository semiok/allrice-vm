'use client';

import { useId, useLayoutEffect, useRef, useState } from 'react';
import {
  StatusNotice,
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
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  useEmployeeDialogKeyboard,
  useEmployeeDialogLayer,
} from './employee-dialog-keyboard';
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
  const { composing, ignoreEscape } = useEmployeeDialogKeyboard();
  const [value, setValue] = useState(title);
  const popup = useEmployeeDialogLayer(() => {
    if (!busy) onClose();
  });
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
          if (busy || ignoreEscape(event.reason, event.event)) {
            event.cancel();
            return;
          }
          onClose();
        }}
      >
        <DialogContent
          ref={popup}
          aria-modal="true"
          size="confirm"
          initialFocus={input}
          finalFocus={returnFocus ? false : undefined}
        >
          <DialogHeader className={styles.header}>
            <DialogTitle>重命名会话</DialogTitle>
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
                ref={input}
                id={id + '-title'}
                data-modal-autofocus
                maxLength={160}
                required
                value={value}
                disabled={busy}
                aria-describedby={error ? id + '-error' : undefined}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && composing(event.nativeEvent))
                    event.preventDefault();
                }}
                onChange={(event) => setValue(event.target.value)}
              />
              {error && (
                <StatusNotice tone="danger" id={id + '-error'}>
                  {error}
                </StatusNotice>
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
