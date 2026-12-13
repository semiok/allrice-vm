'use client';

import { useLayoutEffect, useRef } from 'react';
import {
  StatusNotice,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconButton,
} from '@allrice/ui/workbench';
import {
  IconChevronLeftOutlineRegular,
  IconWarningOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  useEmployeeDialogKeyboard,
  useEmployeeDialogLayer,
} from './employee-dialog-keyboard';
import css from './employee-profile-reset-dialog.module.css';

interface EmployeeProfileResetDialogProps {
  /** A caller may select success only after matching the real write receipt and
   * reading the authorized effective profile. Unknown writes are deliberately
   * absent: their user-facing copy and production wiring remain unapproved. */
  phase: 'confirm' | 'pending' | 'rejected' | 'success';
  onConfirm: () => void;
  onCancel: () => void;
  onReturn: () => void;
}

/** Controlled presentation only; it neither writes nor invents platform defaults.
 * Mount one modal owner at a time, replacing the editor's dialog while active. */
export function EmployeeProfileResetDialog({
  phase,
  onConfirm,
  onCancel,
  onReturn,
}: EmployeeProfileResetDialogProps) {
  const primary = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const { ignoreEscape } = useEmployeeDialogKeyboard();
  const pending = phase === 'pending';
  const success = phase === 'success';
  const popup = useEmployeeDialogLayer(() => {
    if (!pending) (success ? onReturn : onCancel)();
  });
  useLayoutEffect(() => {
    if (phase === 'success') primary.current?.focus({ preventScroll: true });
    if (phase === 'rejected') cancel.current?.focus({ preventScroll: true });
  }, [phase]);

  return (
    <Dialog
      open
      disablePointerDismissal={pending}
      onOpenChange={(open, event) => {
        if (open) return;
        if (pending || ignoreEscape(event.reason, event.event)) event.cancel();
        else (success ? onReturn : onCancel)();
      }}
    >
      <DialogContent
        ref={popup}
        aria-modal="true"
        size={success ? 'default' : 'confirm'}
        initialFocus={() =>
          (success ? primary.current : cancel.current) ?? true
        }
      >
        <DialogHeader className={css.header}>
          {success && (
            <IconButton aria-label="返回编辑" onClick={onReturn}>
              <IconChevronLeftOutlineRegular size={16} />
            </IconButton>
          )}
          <DialogTitle className={css.title}>
            {success ? '恢复完成' : '重置人设'}
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          {success ? (
            <div className={css.successContent}>
              <span className={css.successMark} aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none">
                  <path
                    d="m5 12 4 4L19 6"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
              <h3>已恢复默认人设。</h3>
            </div>
          ) : (
            <>
              <DialogDescription className={css.description}>
                人设重置后，记忆、技能和工作场景依然保留。
              </DialogDescription>
              {pending ? (
                <div className={css.loading} role="status" aria-busy="true">
                  <span className={css.spinner} aria-hidden="true" />
                  <StatusNotice>正在恢复…</StatusNotice>
                </div>
              ) : phase === 'rejected' ? (
                <div className={css.error} role="alert">
                  <IconWarningOutlineRegular size={16} aria-hidden="true" />
                  <StatusNotice tone="danger">恢复失败，请重试。</StatusNotice>
                </div>
              ) : null}
            </>
          )}
        </DialogBody>
        <DialogFooter>
          {success ? (
            <Button
              type="button"
              ref={primary}
              data-reset-return
              onClick={onReturn}
            >
              返回编辑
            </Button>
          ) : pending ? (
            <Button loading>恢复中</Button>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                ref={cancel}
                data-reset-cancel
                onClick={onCancel}
              >
                取消
              </Button>
              <Button type="button" onClick={onConfirm}>
                恢复默认
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
