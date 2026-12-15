import { StatusNotice } from '@allrice/ui/workbench';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import { useState, type CSSProperties } from 'react';
import { EmployeeProfileSkeletonBlock } from '../../../apps/web/app/chatflow/employee-profile-details';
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

export function readConversationColumn(): CSSProperties | undefined {
  const content = document.querySelector(
    '[data-conversation-content][data-conversation-session]',
  );
  if (!content) return;
  const styles = getComputedStyle(content);
  const maxWidth = styles.getPropertyValue('--dsh-chat-user-width').trim();
  const clearance = styles
    .getPropertyValue('--dsh-composer-side-clearance')
    .trim();
  return {
    ...(maxWidth && {
      '--dsh-chat-user-width': `min(${maxWidth}, max(640px, 100cqi - 176px))`,
    }),
    ...(clearance && { '--dsh-composer-side-clearance': clearance }),
  } as CSSProperties;
}

export function PendingNewSession({ column }: { column?: CSSProperties }) {
  return (
    <section
      className={`${css.shell} ${css.pendingShell}`}
      style={column}
      aria-label="新建对话"
      aria-busy="true"
      data-allrice-new-session-pending=""
    >
      <div className={css.scroll}>
        <div className={`${css.column} ${css.home}`}>
          <div role="status" aria-label="正在创建会话">
            <div
              className={`${css.welcome} ${css.skeletonGreeting}`}
              aria-hidden="true"
            >
              <EmployeeProfileSkeletonBlock />
              <EmployeeProfileSkeletonBlock />
            </div>
            <div className={css.grid} data-guide-pages="3" aria-hidden="true">
              {(['industry', 'apps', 'guide'] as const).map((page) => (
                <div
                  key={page}
                  className={`${css.card} ${css.pendingCard}`}
                  data-guide-page={page}
                >
                  <EmployeeProfileSkeletonBlock className={css.visualField} />
                  <span className={`${css.copy} ${css.skeletonCardText}`}>
                    <EmployeeProfileSkeletonBlock />
                    <EmployeeProfileSkeletonBlock />
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
      <div className={`${css.column} ${css.pendingDock}`} aria-hidden="true">
        <EmployeeProfileSkeletonBlock className={css.preparingDraftFrame} />
      </div>
    </section>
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
