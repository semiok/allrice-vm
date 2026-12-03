import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives';
import type { ReactNode } from 'react';
import css from './employee-vocational-skills.module.css';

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
  return (
    <article className={`${css.card} ${css.pluginCard} ${css.pluginTheme}`}>
      <div className={css.cardHeader}>
        <Button
          type="button"
          size="sm"
          className={css.cardTitle}
          onClick={onDetails}
        >
          {title}
        </Button>
        {status && <Tag tone="outline">{status}</Tag>}
      </div>
      <p className={css.pluginDescription}>{description}</p>
      <div className={css.meta}>AllRice 官方</div>
      <div>
        <div className={css.catalogActions}>
          {actions.map(({ label, onClick, disabled }) => (
            <Button
              key={label}
              type="button"
              size="sm"
              variant="outline"
              className={css.pluginAction}
              disabled={disabled}
              onClick={onClick}
            >
              {label}
            </Button>
          ))}
        </div>
        {children}
      </div>
    </article>
  );
}
