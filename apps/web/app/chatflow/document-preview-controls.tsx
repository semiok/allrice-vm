import { forwardRef, type ComponentProps, type ReactNode } from 'react';
import { BackButton, Button, IconButton } from '@allrice/ui/workbench';
import { IconChevronLeftOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import { LoadingIndicator } from './dsh-upstream/document/LoadingIndicator';
import styles from './document-reader.module.css';

export function DocumentBackButton({
  label,
  onClick,
  action,
}: {
  label: string;
  onClick: () => void;
  action?: ReactNode;
}) {
  return (
    <div className={styles.backBar}>
      <BackButton
        aria-label={`‹ ${label}`}
        startIcon={<IconChevronLeftOutlineRegular size={16} />}
        onClick={onClick}
      >
        {label}
      </BackButton>
      {action}
    </div>
  );
}

export function DeliveryFileAction({
  label,
  ariaLabel,
  tone,
  className,
  onOpen,
}: {
  label: string;
  ariaLabel?: string;
  tone?: 'neutral' | 'success';
  className?: string;
  onOpen: () => void;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="compact"
      tone={tone}
      className={className}
      aria-label={ariaLabel}
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
    >
      {label}
    </Button>
  );
}

export const DocumentToolbarButton = forwardRef<
  HTMLElement,
  Omit<ComponentProps<typeof IconButton>, 'size' | 'variant' | 'ref'>
>(function DocumentToolbarButton({ className, style, ...props }, ref) {
  void style;
  return (
    <IconButton
      {...props}
      ref={ref}
      type="button"
      variant="ghost"
      size="xs"
      className={
        className ? `${styles.iconButton} ${className}` : styles.iconButton
      }
    />
  );
});

export function DocumentPreviewLoading({
  label = '正在加载文件预览…',
}: {
  label?: string;
}) {
  return (
    <div className={styles.previewLoading} data-document-preview-loading>
      <LoadingIndicator label={label} />
    </div>
  );
}
