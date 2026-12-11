import type { ReactNode } from 'react';
import { StatusNotice } from '@allrice/ui/workbench';
import css from './workbench-files-panel.module.css';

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

export function WorkbenchToastNotice(props: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={props.className}>
      <StatusNotice tone="neutral">{props.children}</StatusNotice>
    </div>
  );
}
