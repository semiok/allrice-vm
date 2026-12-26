import { CapabilityCard } from '@allrice/ui/workbench';
import type { ReactNode } from 'react';
import type { VocationalIconInput } from './vocational-skill-icons/resolve-icon';
import { VocationalSkillIcon } from './vocational-skill-icons/vocational-skill-icon';

export type VocationalCardState = 'available' | 'installed' | 'builtin';

export function EmployeeVocationalCatalogCard({
  meta,
  icon,
  state,
  actionLabel,
  busy,
  disabled,
  onManage,
  onDetails,
}: {
  meta?: ReactNode;
  icon: VocationalIconInput & { description: string };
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
      title={icon.title}
      description={icon.description}
      meta={meta}
      mediaVariant="plain"
      media={<VocationalSkillIcon input={icon} />}
      status={state}
      actionLabel={actionLabel}
      busy={busy}
      disabled={disabled}
      onManage={onManage && ((event) => onManage(event.currentTarget))}
      onDetails={(event) => onDetails(event.currentTarget)}
    />
  );
}
