import {
  IconAgentPresetOutlineRegular,
  IconEditOutlineRegular,
  IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { ReactNode } from 'react';
import { EmployeeVocationalCatalogCard } from './employee-vocational-catalog-card';

type CardAction = {
  label: string;
  onClick(): void;
  disabled?: boolean;
};

export function EmployeeVocationalPluginCard({
  title,
  description,
  status,
  actions,
  onDetails,
  children,
}: {
  title: string;
  description: string;
  status?: string;
  actions: readonly CardAction[];
  onDetails(): void;
  children?: ReactNode;
}) {
  const open = actions.find(({ label }) => label === '打开');
  const install = actions.find(({ label }) => label === '安装');
  const action = open
    ? { status: 'enabled' as const, run: open.onClick, busy: open.disabled }
    : install
      ? {
          status: 'available' as const,
          run: install.onClick,
          busy: install.disabled,
        }
      : actions.length
        ? // The details dialog owns the named enable action for both plugin hosts.
          {
            status: 'installed' as const,
            run: onDetails,
            busy: actions[0]?.disabled,
          }
        : undefined;
  const Icon =
    title === '品牌自媒体'
      ? IconEditOutlineRegular
      : title === '团队任务'
        ? IconUsersOutlineRegular
        : IconAgentPresetOutlineRegular;
  return (
    <EmployeeVocationalCatalogCard
      title={title}
      description={description}
      source="AllRice 官方"
      statusLabel={status}
      icon={<Icon size={16} />}
      action={action}
      onDetails={onDetails}
    >
      {children}
    </EmployeeVocationalCatalogCard>
  );
}
