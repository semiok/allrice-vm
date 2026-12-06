import { Button } from '@allrice/ui/workbench';
import type { ReactNode } from 'react';
import css from './employee-vocational-catalog.module.css';

export type VocationalCardState = 'available' | 'installed' | 'builtin';

const lifecycleLabels = {
  available: '安装',
  installed: '已安装',
  builtin: '已内置',
} as const;

export function EmployeeVocationalCatalogCard({
  title,
  description,
  meta,
  icon,
  state,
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
  busy?: boolean;
  disabled?: boolean;
  onManage?(launcher: HTMLElement): void;
  onDetails(launcher: HTMLElement): void;
}) {
  return (
    <div className={css.cardShell}>
      <article aria-label={title} className={css.catalogCard}>
        <header className={css.catalogCardHeader}>
          <span className={css.cardIcon} aria-hidden="true">
            {icon}
          </span>
          <h3>{title}</h3>
        </header>
        <p>{description}</p>
        <footer className={css.catalogCardFooter}>
          <span className={css.cardMeta}>{meta}</span>
          {state &&
            (onManage ? (
              <Button
                className={css.catalogCardAction}
                variant={state === 'available' ? 'outline' : 'installed'}
                disabled={disabled}
                loading={busy}
                onClick={(event) => {
                  event.stopPropagation();
                  onManage(event.currentTarget);
                }}
              >
                {lifecycleLabels[state]}
              </Button>
            ) : (
              <span className={css.meta}>{lifecycleLabels[state]}</span>
            ))}
        </footer>
        <Button
          className={css.catalogCardTarget}
          variant="outline"
          aria-label={`查看${title}详情`}
          onClick={(event) => onDetails(event.currentTarget)}
        />
      </article>
    </div>
  );
}
