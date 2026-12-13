import { forwardRef, type ComponentProps } from 'react';
import { Button, IconButton } from '@allrice/ui/workbench';
import { IconChevronLeftOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import { LoadingIndicator } from './dsh-upstream/document/LoadingIndicator';
import styles from './document-reader.module.css';

export function DocumentBackButton({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <div className={styles.backBar}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className={styles.back}
        aria-label={`‹ ${label}`}
        startIcon={<IconChevronLeftOutlineRegular size={16} />}
        onClick={onClick}
      >
        {label}
      </Button>
    </div>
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
