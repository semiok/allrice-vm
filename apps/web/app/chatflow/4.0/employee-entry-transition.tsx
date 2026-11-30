'use client';

import { useSyncExternalStore, type ReactNode } from 'react';
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives';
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
  if (!canPortal) return children;
  return (
    <Modal
      open
      headless
      title="打开员工工作台"
      className={styles.transition}
      onClose={() => {}}
    >
      {children}
    </Modal>
  );
}
