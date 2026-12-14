import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconButton,
} from '@allrice/ui/workbench';
import { IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import type { ReactNode } from 'react';
import {
  useEmployeeDialogKeyboard,
  useEmployeeDialogLayer,
} from '../../../apps/web/app/chatflow/employee-dialog-keyboard';
import css from './employee-new-session-guide-dialog.module.css';

export function NewSessionGuideDialog({
  title,
  opening,
  onClose,
  onInsert,
  action,
  insertLabel = '用这个示例',
  returnFocus,
  children,
}: {
  title?: string;
  opening: boolean;
  onClose(): void;
  onInsert(): void;
  action?: { label: string; run(launcher: HTMLElement): void };
  insertLabel?: string;
  returnFocus(): HTMLElement | undefined;
  children: ReactNode;
}) {
  const open = title !== undefined;
  const popup = useEmployeeDialogLayer(onClose, open);
  const keyboard = useEmployeeDialogKeyboard(open);

  return (
    open && (
      <Dialog
        open
        onOpenChange={(open, event) => {
          if (open) return;
          if (keyboard.ignoreEscape(event.reason, event.event)) {
            event.cancel();
            return;
          }
          onClose();
        }}
      >
        <DialogContent
          ref={popup}
          aria-modal="true"
          finalFocus={() => returnFocus() ?? false}
        >
          <DialogHeader className={css.heading}>
            <DialogTitle>{title}</DialogTitle>
            <DialogClose
              render={
                <IconButton aria-label="关闭示例">
                  <IconCloseOutlineRegular size={16} />
                </IconButton>
              }
            />
          </DialogHeader>
          <DialogBody>{children}</DialogBody>
          <DialogFooter>
            {action && (
              <Button
                variant="outline"
                disabled={opening}
                focusableWhenDisabled
                onClick={(event) => action.run(event.currentTarget)}
              >
                {action.label}
              </Button>
            )}
            <Button disabled={opening} onClick={onInsert}>
              {insertLabel}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
  );
}
