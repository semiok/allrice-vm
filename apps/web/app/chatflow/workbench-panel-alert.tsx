import type { ReactNode } from 'react';
import css from './workbench-files-panel.module.css';

export function WorkbenchPanelAlert(props: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={
        props.className ? `${css.error} ${props.className}` : css.error
      }
      role="alert"
    >
      {props.children}
    </div>
  );
}
