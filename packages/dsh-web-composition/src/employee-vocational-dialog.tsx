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
import {
  IconCloseOutlineRegular,
  observeComposition,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { useEffect, useRef, type ReactNode } from 'react';
import { useEmployeeDialogLayer } from '../../../apps/web/app/chatflow/employee-dialog-keyboard';
import css from './employee-vocational-catalog.module.css';

export function useVocationalEscapeGuard() {
  const composition = useRef<ReturnType<typeof observeComposition> | null>(
    null,
  );
  useEffect(() => {
    const observer = observeComposition(document);
    composition.current = observer;
    return () => {
      observer.dispose();
      composition.current = null;
    };
  }, []);

  return (event: KeyboardEvent) => {
    const composing = composition.current?.guards(event) ?? event.isComposing;
    return (
      composing ||
      event.repeat ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    );
  };
}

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
  const ignoreEscape = useVocationalEscapeGuard();
  const popup = useEmployeeDialogLayer(() => {
    if (!blocked) onClose();
  });
  return (
    <Dialog
      open
      onOpenChange={(open, event) => {
        if (open) return;
        if (
          blocked ||
          (event.reason === 'escape-key' && ignoreEscape(event.event))
        )
          event.cancel();
        else onClose();
      }}
    >
      <DialogContent
        ref={popup}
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
