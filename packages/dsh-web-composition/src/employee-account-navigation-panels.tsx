import { StatusNotice } from '@allrice/ui/workbench';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import { useEffect, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { EntryStatus } from '../../../apps/web/app/chatflow/4.0/employee-entry-status';
import { workspaceStartDelay } from '../../../apps/web/lib/d-entry/account-workbench-timing';
import { nativeAppFrameMainColumn } from './employee-plugin-carrier-selection';
import css from './employee-new-session-guide.module.css';

export function NewSessionGreeting({
  name,
  children,
}: {
  name?: string;
  children: string;
}) {
  return (
    <header className={css.welcome}>
      <h1>{name ? `你好，我是${name}` : '你好'}</h1>
      <p>{children}</p>
    </header>
  );
}

export function WorkspaceStarting({ startedAt }: { startedAt: number }) {
  const [seat, setSeat] = useState<HTMLSpanElement | null>(null);
  const [visible, setVisible] = useState(
    () => workspaceStartDelay(startedAt) === 0,
  );
  useEffect(() => {
    const timer = setTimeout(
      () => setVisible(true),
      workspaceStartDelay(startedAt),
    );
    return () => clearTimeout(timer);
  }, [startedAt]);
  const column = visible
    ? nativeAppFrameMainColumn(seat?.closest('[data-shell-overlay]'))
    : undefined;
  useLayoutEffect(() => {
    const anchor = css.workspaceStartAnchor;
    if (!column || !anchor) return;
    column.classList.add(anchor);
    return () => column.classList.remove(anchor);
  }, [column]);
  return (
    <>
      <span ref={setSeat} hidden />
      {column &&
        createPortal(
          <div className={css.workspaceStarting}>
            <EntryStatus status="account-preparing" settled={false} embedded />
          </div>,
          column,
        )}
    </>
  );
}

export function UnavailableSavedSession({
  archive,
}: {
  archive?: () => Promise<void>;
}) {
  const [state, setState] = useState<'idle' | 'working' | 'done' | 'failed'>(
    'idle',
  );
  return (
    <div className={css.unavailableSession}>
      <StatusNotice>
        {state === 'done'
          ? '会话已归档。'
          : '该会话的原始数据位于旧云盘，当前无法打开。'}
      </StatusNotice>
      {archive && state !== 'done' && (
        <Button
          variant="outline"
          disabled={state === 'working'}
          onClick={() => {
            setState('working');
            void archive().then(
              () => setState('done'),
              () => setState('failed'),
            );
          }}
        >
          {state === 'working' ? '正在归档…' : '归档此会话'}
        </Button>
      )}
      {state === 'failed' && (
        <StatusNotice>暂时无法归档，请重试。</StatusNotice>
      )}
    </div>
  );
}
