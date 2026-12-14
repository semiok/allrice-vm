import type { ReactNode } from 'react';
import css from './employee-panels.module.css';

export function EmployeePanelSurface({
  part,
  hidden,
  children,
}: {
  part: 'header' | 'body';
  hidden?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`${css.surface} ${css[part]}`} hidden={hidden}>
      {children}
    </div>
  );
}
