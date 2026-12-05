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

export type CapabilityCardProps = CapabilityAction & {
  title: string;
  description: string;
  meta?: ReactNode;
  media?: ReactNode;
  onDetails?: Action;
  /** Busy follows the owning business request or accepted write receipt. */
  busy?: boolean;
  'aria-label'?: string;
};

const statusLabel = {
  available: '未安装',
  installed: '已安装',
  enabled: '已启用',
  unavailable: '暂不可用',
} as const;

function primaryAction(card: CapabilityCardProps) {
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

export function CapabilityCard(props: CapabilityCardProps) {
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
