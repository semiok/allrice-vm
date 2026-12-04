import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconButton,
} from '@allrice/ui/workbench';
import { IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import type { ReactNode } from 'react';
import css from './employee-vocational-catalog.module.css';

export function EmployeeVocationalDialog({
  title,
  description,
  size = 'default',
  onClose,
  blocked,
  initialFocus,
  returnFocus,
  footer,
  children,
}: {
  title: string;
  description?: string;
  size?: 'confirm' | 'default' | 'wide';
  onClose(): void;
  blocked?: boolean;
  initialFocus?: () => HTMLElement | null;
  returnFocus?: () => HTMLElement | null;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open, event) => {
        if (open) return;
        if (blocked) event.cancel();
        else onClose();
      }}
    >
      <DialogContent
        aria-modal="true"
        size={size}
        initialFocus={initialFocus}
        finalFocus={returnFocus}
      >
        <DialogHeader className={css.dialogHeading}>
          <div>
            <DialogTitle>{title}</DialogTitle>
            {description && (
              <DialogDescription>{description}</DialogDescription>
            )}
          </div>
          <DialogClose
            render={
              <IconButton disabled={blocked} aria-label="关闭">
                <IconCloseOutlineRegular size={16} />
              </IconButton>
            }
          />
        </DialogHeader>
        <DialogBody className={css.dialogContent}>{children}</DialogBody>
        {footer && <DialogFooter>{footer}</DialogFooter>}
      </DialogContent>
    </Dialog>
  );
}
