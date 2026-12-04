import { Button } from '@allrice/ui/workbench';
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
  const configure = actions.find(({ label }) => label === '启用到员工…');
  const primary = open ?? install ?? configure;
  const action = actions.length
    ? {
        status: open
          ? ('enabled' as const)
          : install
            ? ('available' as const)
            : ('installed' as const),
        run: primary?.onClick ?? onDetails,
        busy: primary?.disabled ?? actions[0]?.disabled,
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
      source={
        <>
          <span>AllRice 官方</span>
          {actions
            .filter((item) => item !== primary)
            .map(({ label, disabled, onClick }) => (
              <Button
                key={label}
                variant="outline"
                disabled={disabled}
                onClick={onClick}
              >
                {label}
              </Button>
            ))}
        </>
      }
      statusLabel={status}
      icon={<Icon size={16} />}
      action={action}
      onDetails={onDetails}
    >
      {children}
    </EmployeeVocationalCatalogCard>
  );
}
