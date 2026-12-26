import {
  Button,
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
import { useEffect, useRef, type ComponentProps, type ReactNode } from 'react';
import { useEmployeeDialogLayer } from '../../../apps/web/app/chatflow/employee-dialog-keyboard';
import {
  VocationalEmployeePicker,
  type VocationalChoice,
} from './employee-vocational-controls';
import css from './employee-vocational-catalog.module.css';
import type { VocationalIconInput } from './vocational-skill-icons/resolve-icon';
import { VocationalSkillIcon } from './vocational-skill-icons/vocational-skill-icon';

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
  icon,
  pluginDetail,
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
  icon?: VocationalIconInput;
  pluginDetail?: boolean;
  size?: ComponentProps<typeof DialogContent>['size'];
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
      disablePointerDismissal={blocked}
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
            <DialogTitle className={icon ? css.detailTitle : undefined}>
              {icon && <VocationalSkillIcon input={icon} size={40} />}
              <span>{title}</span>
            </DialogTitle>
            {description && (
              <DialogDescription
                className={pluginDetail ? css.pluginDetailSource : undefined}
              >
                {description}
              </DialogDescription>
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
        <DialogBody
          className={css.dialogContent}
          data-without-footer={!footer || undefined}
        >
          {children}
        </DialogBody>
        {footer && (
          <DialogFooter
            className={pluginDetail ? css.pluginDetailFooter : undefined}
          >
            {footer}
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function EmployeeVocationalQuickDialog({
  title,
  icon,
  installing,
  choices,
  pending,
  blocked,
  bulkDisabled,
  canSave,
  onClose,
  onDetails,
  onChange,
  onSave,
  returnFocus,
  children,
}: {
  title: string;
  icon: VocationalIconInput;
  installing: boolean;
  choices: readonly VocationalChoice[];
  pending?: boolean;
  blocked?: boolean;
  bulkDisabled?: boolean;
  canSave: boolean;
  onClose(): void;
  onDetails(): void;
  onChange(ids: readonly string[], enabled: boolean): void;
  onSave(): void;
  returnFocus?: () => HTMLElement | null;
  children?: ReactNode;
}) {
  return (
    <EmployeeVocationalDialog
      size="compact"
      title={installing ? `安装${title}` : title}
      icon={icon}
      blocked={pending}
      onClose={onClose}
      returnFocus={returnFocus}
      footer={
        <>
          <Button variant="outline" disabled={pending} onClick={onDetails}>
            查看详情
          </Button>
          <Button
            loading={pending}
            disabled={!canSave || blocked}
            onClick={onSave}
          >
            {installing ? '确认安装' : '保存'}
          </Button>
        </>
      }
    >
      <VocationalEmployeePicker
        choices={choices}
        disabled={pending || blocked}
        bulkDisabled={bulkDisabled}
        onChange={onChange}
      />
      {children}
    </EmployeeVocationalDialog>
  );
}
