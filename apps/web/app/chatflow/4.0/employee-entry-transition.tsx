'use client';

import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { EntryStatus } from './employee-entry-status';
import styles from './employee-native-page.module.css';

const subscribeToPortal = () => () => {};
const browserHasPortal = () =>
  typeof document !== 'undefined' && !!document.body;
const serverHasPortal = () => false;

export function EmployeeEntryTransition({ children }: { children: ReactNode }) {
  const canPortal = useSyncExternalStore(
    subscribeToPortal,
    browserHasPortal,
    serverHasPortal,
  );
  // rc.2 Modal portals to document.body. Keep the waiting copy visible through
  // SSR and hydration, then give browser focus and keyboard ownership to Modal.
  const content = <div data-employee-transition>{children}</div>;
  if (!canPortal) return <div className={styles.transition}>{content}</div>;
  return (
    <Modal
      open
      headless
      title="打开员工工作台"
      className={styles.transition}
      onClose={() => {}}
    >
      {content}
    </Modal>
  );
}

export function EmployeeAccountOpening({ href }: { href: string }) {
  const opened = useRef<string | null>(null);
  useEffect(() => {
    if (opened.current === href) return;
    opened.current = href;
    window.location.replace(href);
  }, [href]);
  return (
    <EmployeeEntryTransition>
      <EntryStatus
        status="warming"
        settled={false}
        retry={() => location.reload()}
      />
      <noscript>
        <a href={href}>打开员工工作台</a>
      </noscript>
    </EmployeeEntryTransition>
  );
}
