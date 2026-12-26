import { useCallback, type ReactNode } from 'react';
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

/** DockKit owns the tab element. The marker scopes its desktop layout to the
 * browser title contributed through the native title seat. */
export function EmployeeBrowserTabTitle({ children }: { children: ReactNode }) {
  const markTab = useCallback((title: HTMLSpanElement | null) => {
    const tab = title?.closest('[data-dockkit-tab]');
    const className = css.browserTabChrome;
    if (!tab || !className) return;
    tab.classList.add(className);
    return () => tab.classList.remove(className);
  }, []);
  return (
    <span ref={markTab} data-allrice-browser-tab-title>
      {children}
    </span>
  );
}
