import type { ComponentProps } from 'react';
import {
  Button,
  IconChevronLeftOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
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
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={styles.back}
      aria-label={`‹ ${label}`}
      icon={<IconChevronLeftOutlineRegular size={16} />}
      onClick={onClick}
    >
      {label}
    </Button>
  );
}

export function DocumentToolbarButton({
  className,
  ...props
}: Omit<ComponentProps<typeof Button>, 'size' | 'variant'>) {
  return (
    <Button
      type="button"
      {...props}
      variant="ghost"
      size="sm"
      className={
        className ? `${styles.iconButton} ${className}` : styles.iconButton
      }
    />
  );
}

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
