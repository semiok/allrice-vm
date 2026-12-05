import { Badge, Button, type ButtonProps } from '@allrice/ui/workbench';
import type { ReactNode } from 'react';
import { EmployeeVocationalCatalogCard } from './employee-vocational-catalog-card';

type CardAction = {
  kind: 'open' | 'install' | 'configure' | 'enable';
  label: string;
  onClick: NonNullable<ButtonProps['onClick']>;
  disabled?: boolean;
};

export function EmployeeVocationalPluginCard({
  title,
  description,
  icon,
  status,
  actions,
  onDetails,
  children,
}: {
  title: string;
  description: string;
  icon: ReactNode;
  status?: string;
  actions: readonly CardAction[];
  onDetails(): void;
  children?: ReactNode;
}) {
  const open = actions.find(({ kind }) => kind === 'open');
  const install = actions.find(({ kind }) => kind === 'install');
  const configure = actions.find(({ kind }) => kind === 'configure');
  const primary = open ?? install ?? configure;
  const action = primary
    ? {
        status: open
          ? ('enabled' as const)
          : install
            ? ('available' as const)
            : ('installed' as const),
        run: primary.onClick,
        busy: primary.disabled,
      }
    : undefined;
  return (
    <EmployeeVocationalCatalogCard
      title={title}
      description={description}
      source={
        <>
          <span>AllRice 官方</span>
          {configure && !open && status && <Badge>{status}</Badge>}
          {actions
            .filter((item) => item !== primary)
            .map(({ kind, label, disabled, onClick }) => (
              <Button
                key={kind}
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
      icon={icon}
      action={action}
      onDetails={onDetails}
    >
      {children}
    </EmployeeVocationalCatalogCard>
  );
}
