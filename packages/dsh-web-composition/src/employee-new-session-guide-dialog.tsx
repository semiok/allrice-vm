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
  onOpenBrandMedia,
  returnFocus,
  children,
}: {
  title?: string;
  opening: boolean;
  onClose(): void;
  onInsert(): void;
  onOpenBrandMedia?(launcher: HTMLElement): void;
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
            {onOpenBrandMedia && (
              <Button
                variant="outline"
                disabled={opening}
                focusableWhenDisabled
                onClick={(event) => onOpenBrandMedia(event.currentTarget)}
              >
                打开品牌自媒体
              </Button>
            )}
            <Button disabled={opening} onClick={onInsert}>
              用这个示例
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
  );
}
