import {
  Badge,
  CapabilityCard,
  type ButtonProps,
  type CapabilityCardProps,
} from '@allrice/ui/workbench';
import type { ReactNode } from 'react';
import css from './employee-vocational-catalog.module.css';

type CardAction = {
  status: 'available' | 'installed' | 'enabled';
  run: NonNullable<ButtonProps['onClick']>;
  busy?: boolean;
};

export function EmployeeVocationalCatalogCard({
  title,
  description,
  source,
  icon,
  statusLabel,
  action,
  onDetails,
  children,
}: {
  title: string;
  description: string;
  source: ReactNode;
  icon: ReactNode;
  statusLabel?: string;
  action?: CardAction;
  onDetails(): void;
  children?: ReactNode;
}) {
  const layout = {
    title,
    description,
    onDetails,
    media: <span className={css.cardIcon}>{icon}</span>,
    meta: (
      <span className={css.cardMeta}>
        {source}
        {!action && statusLabel && <Badge>{statusLabel}</Badge>}
      </span>
    ),
    busy: action?.busy,
  };
  let card: CapabilityCardProps;
  if (!action) card = { ...layout, status: 'unavailable' };
  else if (action.status === 'available')
    card = { ...layout, status: 'available', actions: { install: action.run } };
  else if (action.status === 'installed')
    card = { ...layout, status: 'installed', actions: { manage: action.run } };
  else card = { ...layout, status: 'enabled', actions: { open: action.run } };
  return (
    <div className={css.cardShell} data-catalog-readonly={!action || undefined}>
      <CapabilityCard {...card} />
      {children && <div className={css.cardFeedback}>{children}</div>}
    </div>
  );
}
