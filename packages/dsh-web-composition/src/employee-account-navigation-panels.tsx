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

// rc.2 persists the preference, before the conversation column clamps it.
export function conversationWidthPreference(): CSSProperties | undefined {
  try {
    const width = Number(localStorage.getItem('dsh.conversation.contentWidth'));
    if (Number.isFinite(width) && width > 0)
      return {
        '--ar-draft-content-width': `clamp(640px, ${width}px, max(640px, round(nearest, 100cqi, 1px) - 176px))`,
      } as CSSProperties;
  } catch {
    // The draft can use the default width when browser storage is unavailable.
  }
}

export function PendingNewSession() {
  return (
    <section
      className={`${css.shell} ${css.pendingShell}`}
      style={conversationWidthPreference()}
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
