'use client';

import type { ComponentPropsWithRef, ReactNode } from 'react';
import { classes } from './class-name';
import { Badge, Button, Switch, type ButtonProps } from './primitives';
import styles from './workbench.module.css';

type Mode = 'catalog' | 'employee';
type Action = NonNullable<ButtonProps['onClick']>;
type CapabilityAction =
  | { mode?: 'catalog'; status: 'available'; actions: { install: Action } }
  | { mode?: 'catalog'; status: 'installed'; actions: { manage: Action } }
  | { mode?: 'catalog'; status: 'enabled'; actions: { open: Action } }
  | {
      mode: 'employee';
      status: 'installed' | 'enabled';
      actions: { setEnabled(checked: boolean): void };
    }
  | { mode?: Mode; status: 'unavailable'; actions?: never };

type CapabilityCardContent = {
  title: string;
  description: string;
  meta?: ReactNode;
  media?: ReactNode;
  /** Busy follows the owning business request or accepted write receipt. */
  busy?: boolean;
  'aria-label'?: string;
};

type StandardCapabilityCardProps = CapabilityCardContent &
  CapabilityAction & {
    layout?: never;
    onDetails?: Action;
  };

type DirectoryCapabilityCardProps = CapabilityCardContent & {
  layout: 'directory';
  mediaVariant?: 'plain';
  status?: 'available' | 'installed' | 'builtin';
  actionLabel?: string;
  disabled?: boolean;
  onDetails: Action;
  onManage?: Action;
};

export type CapabilityCardProps =
  StandardCapabilityCardProps | DirectoryCapabilityCardProps;

const statusLabel = {
  available: '未安装',
  installed: '已安装',
  enabled: '已启用',
  unavailable: '暂不可用',
} as const;

const directoryActionLabel = {
  available: '安装',
  installed: '已安装',
  builtin: '已内置',
} as const;

function primaryAction(card: StandardCapabilityCardProps) {
  if (card.status === 'unavailable')
    return (
      <Button variant="outline" disabled>
        暂不可用
      </Button>
    );
  if (card.mode === 'employee')
    return (
      <Switch
        label={card.title}
        checked={card.status === 'enabled'}
        disabled={card.busy}
        onCheckedChange={card.actions.setEnabled}
      />
    );
  if (card.status === 'available')
    return (
      <Button
        variant="outline"
        loading={card.busy}
        onClick={card.actions.install}
      >
        安装
      </Button>
    );
  if (card.status === 'installed')
    return (
      <Button
        variant="installed"
        loading={card.busy}
        onClick={card.actions.manage}
      >
        已安装
      </Button>
    );
  return (
    <Button loading={card.busy} onClick={card.actions.open}>
      打开
    </Button>
  );
}

function DirectoryCapabilityCard({
  title,
  description,
  meta,
  media,
  mediaVariant,
  status,
  actionLabel,
  disabled,
  busy,
  onDetails,
  onManage,
  'aria-label': label,
}: DirectoryCapabilityCardProps) {
  return (
    <div className={styles.directoryCardShell}>
      <article
        aria-label={label ?? title}
        className={classes(styles.card, styles.directoryCard)}
        data-slot="workbench-capability-card"
        data-mode="catalog"
      >
        <header className={styles.directoryCardHeader}>
          {media != null && (
            <span
              className={
                mediaVariant === 'plain'
                  ? styles.directoryCardPlainMedia
                  : styles.directoryCardMedia
              }
              aria-hidden="true"
            >
              {media}
            </span>
          )}
          <h3>{title}</h3>
        </header>
        <p>{description}</p>
        <footer className={styles.directoryCardFooter}>
          <span className={styles.directoryCardMeta}>{meta}</span>
          {status &&
            (onManage && status !== 'builtin' ? (
              <Button
                className={styles.directoryCardAction}
                variant={status === 'available' ? 'outline' : 'installed'}
                disabled={disabled}
                loading={busy}
                onClick={(event) => {
                  event.stopPropagation();
                  onManage(event);
                }}
              >
                {actionLabel ?? directoryActionLabel[status]}
              </Button>
            ) : (
              <span className={styles.directoryCardMeta}>
                {directoryActionLabel[status]}
              </span>
            ))}
        </footer>
        <Button
          className={styles.directoryCardTarget}
          variant="outline"
          aria-label={`查看${title}详情`}
          onClick={onDetails}
        />
      </article>
    </div>
  );
}

export function CapabilityCard(props: CapabilityCardProps) {
  if (props.layout === 'directory')
    return <DirectoryCapabilityCard {...props} />;

  const { title, description, meta, media, onDetails, status } = props;
  return (
    <article
      aria-label={props['aria-label'] ?? title}
      className={styles.card}
      data-mode={props.mode ?? 'catalog'}
      data-slot="workbench-capability-card"
    >
      <header className={styles.cardHeader}>
        {media != null && <div className={styles.cardMedia}>{media}</div>}
        <div className={styles.cardIdentity}>
          <h3 className={styles.cardTitle}>{title}</h3>
          {meta != null && <div className={styles.cardMeta}>{meta}</div>}
        </div>
        <Badge>{statusLabel[status]}</Badge>
      </header>
      <p className={styles.cardDescription}>{description}</p>
      <footer className={styles.cardActions}>
        {onDetails && (
          <Button
            variant="outline"
            onClick={onDetails}
            aria-label={`查看${title}详情`}
          >
            详情
          </Button>
        )}
        {primaryAction(props)}
      </footer>
    </article>
  );
}

export function CapabilityGrid({
  mode = 'catalog',
  className,
  children,
  ...props
}: ComponentPropsWithRef<'div'> & { mode?: Mode }) {
  return (
    <div {...props} className={classes(styles.cardContainer, className)}>
      <div
        className={styles.cardGrid}
        data-mode={mode}
        data-slot="workbench-capability-grid"
      >
        {children}
      </div>
    </div>
  );
}
