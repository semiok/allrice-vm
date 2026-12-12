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
  Tabs,
  TabsList,
  TabsTrigger,
  type ButtonProps,
} from '@allrice/ui/workbench';
import {
  IconCloseOutlineRegular,
  observeComposition,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useEmployeeDialogLayer } from '../../../apps/web/app/chatflow/employee-dialog-keyboard';
import css from './employee-brand-media.module.css';

export const BrandMediaButton = forwardRef<
  HTMLElement,
  Omit<ButtonProps, 'variant' | 'startIcon' | 'className' | 'ref'> & {
    variant?: 'primary' | 'outline' | 'installed';
    size?: 'sm';
    icon?: ReactNode;
    className?: string;
  }
>(function BrandMediaButton(
  { variant = 'outline', size, icon, className, style, ...props },
  ref,
) {
  // Sizing and appearance belong to the workbench control.
  void style;
  return (
    <Button
      {...props}
      ref={ref}
      startIcon={icon}
      variant={variant === 'primary' ? 'default' : variant}
      className={[
        size === 'sm' && css['compact-button'],
        variant === 'primary' && css['primary-button'],
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    />
  );
});

export function useBrandMediaComposition() {
  const composition = useRef<ReturnType<typeof observeComposition>>(null);
  useEffect(() => {
    const observer = observeComposition(document);
    composition.current = observer;
    return () => {
      composition.current = null;
      observer.dispose();
    };
  }, []);
  return composition;
}

export function BrandMediaTabs<Value extends string>({
  items,
  value,
  onChange,
  label,
  navigation = false,
  disabled = false,
}: {
  items: readonly {
    value: Value;
    label: string;
    id: string;
    panelId: string;
  }[];
  value: Value;
  onChange(next: Value): void;
  label: string;
  navigation?: boolean;
  disabled?: boolean;
}) {
  return (
    <Tabs
      className={css.contents}
      value={value}
      onValueChange={(next) => {
        const item = items.find((option) => option.value === next);
        if (item) onChange(item.value);
      }}
    >
      <TabsList
        aria-label={label}
        className={navigation ? css.navigation : css['source-tabs']}
        activateOnFocus
      >
        {items.map((item) => (
          <TabsTrigger
            key={item.id}
            id={item.id}
            value={item.value}
            aria-controls={item.panelId}
            disabled={disabled}
          >
            {item.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

export function BrandMediaDialog({
  title,
  closeLabel,
  busy,
  size = 'confirm',
  returnFocus,
  resolveReturnFocus,
  onClose,
  footer,
  children,
}: {
  title: string;
  closeLabel: string;
  busy?: boolean;
  size?: 'confirm' | 'wide';
  returnFocus?: HTMLElement | null;
  resolveReturnFocus?(trigger: HTMLElement | null): HTMLElement | null;
  onClose(): void;
  footer: ReactNode;
  children: ReactNode;
}) {
  const content = useRef<HTMLDivElement>(null);
  const composition = useBrandMediaComposition();
  const dismissLayer = useCallback(() => {
    if (!busy) onClose();
  }, [busy, onClose]);
  const popup = useEmployeeDialogLayer(dismissLayer, true);
  const [trigger] = useState(
    () =>
      returnFocus ??
      (typeof document !== 'undefined' &&
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null),
  );
  const focusTarget = useCallback(
    () =>
      resolveReturnFocus?.(trigger) ?? (trigger?.isConnected ? trigger : null),
    [resolveReturnFocus, trigger],
  );
  useEffect(() => {
    return () => {
      queueMicrotask(() => {
        if (document.activeElement === document.body)
          focusTarget()?.focus({ preventScroll: true });
      });
    };
  }, [focusTarget]);

  return (
    <Dialog
      open
      disablePointerDismissal={busy}
      onOpenChange={(next, detail) => {
        if (next) return;
        if (busy) {
          detail.cancel();
          return;
        }
        if (detail.reason === 'escape-key') {
          const key = detail.event;
          if (
            composition.current?.guards(key) ||
            key.repeat ||
            key.shiftKey ||
            key.ctrlKey ||
            key.altKey ||
            key.metaKey
          ) {
            detail.cancel();
            return;
          }
        }
        onClose();
      }}
    >
      <DialogContent
        ref={popup}
        size={size}
        aria-modal="true"
        data-brand-media-dialog=""
        finalFocus={() => focusTarget() ?? false}
        initialFocus={() =>
          content.current
            ?.closest('[role="dialog"]')
            ?.querySelector<HTMLElement>(
              '[data-modal-autofocus]:not(:disabled)',
            ) ?? null
        }
      >
        <DialogHeader className={css['modal-header']}>
          <DialogTitle>{title}</DialogTitle>
          <DialogClose
            render={
              <IconButton aria-label={closeLabel} disabled={busy}>
                <IconCloseOutlineRegular size={16} />
              </IconButton>
            }
          />
        </DialogHeader>
        <DialogBody className={css['modal-body']}>
          <div className={css.contents} ref={content}>
            {children}
          </div>
        </DialogBody>
        <DialogFooter>{footer}</DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
