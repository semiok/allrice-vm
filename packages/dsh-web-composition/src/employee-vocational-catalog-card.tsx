import { CapabilityCard } from '@allrice/ui/workbench';
import type { ReactNode } from 'react';

export type VocationalCardState = 'available' | 'installed' | 'builtin';

export function EmployeeVocationalCatalogCard({
  title,
  description,
  meta,
  icon,
  state,
  actionLabel,
  busy,
  disabled,
  onManage,
  onDetails,
}: {
  title: string;
  description: string;
  meta?: ReactNode;
  icon: ReactNode;
  state?: VocationalCardState;
  actionLabel?: string;
  busy?: boolean;
  disabled?: boolean;
  onManage?(launcher: HTMLElement): void;
  onDetails(launcher: HTMLElement): void;
}) {
  return (
    <CapabilityCard
      layout="directory"
      title={title}
      description={description}
      meta={meta}
      media={icon}
      status={state}
      actionLabel={actionLabel}
      busy={busy}
      disabled={disabled}
      onManage={onManage && ((event) => onManage(event.currentTarget))}
      onDetails={(event) => onDetails(event.currentTarget)}
    />
  );
}
