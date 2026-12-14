import type { ComponentProps, ReactNode } from 'react';
import { StatusNotice } from '@allrice/ui/workbench';
import css from './workbench-files-panel.module.css';

export { StatusNotice };

export function WorkbenchPanelAlert(props: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <StatusNotice
      tone="danger"
      className={
        props.className ? `${css.error} ${props.className}` : css.error
      }
    >
      {props.children}
    </StatusNotice>
  );
}

export function WorkbenchToastNotice({
  className,
  ...notice
}: ComponentProps<typeof StatusNotice>) {
  return (
    <div className={className}>
      <StatusNotice {...notice} />
    </div>
  );
}
