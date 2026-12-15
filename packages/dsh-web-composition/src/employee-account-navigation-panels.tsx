import { StatusNotice } from '@allrice/ui/workbench';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import { useState, type ReactNode } from 'react';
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

export function PendingNewSession({ guide }: { guide?: ReactNode }) {
  return (
    <section
      className={css.shell}
      aria-label="新建对话"
      aria-busy="true"
      data-allrice-new-session-pending={guide ? 'cached' : 'cold'}
    >
      <div className={css.scroll}>
        <div className={`${css.column} ${css.home}`}>
          {guide ?? (
            <div role="status" aria-label="正在创建会话">
              <div
                className={`${css.welcome} ${css.skeletonGreeting}`}
                aria-hidden="true"
              >
                <span className={css.skeletonPulse} />
                <span className={css.skeletonPulse} />
              </div>
              <div className={css.grid} data-guide-pages="3" aria-hidden="true">
                {(['industry', 'apps', 'guide'] as const).map((page) => (
                  <div
                    key={page}
                    className={`${css.card} ${css.pendingCard}`}
                    data-guide-page={page}
                  >
                    <span
                      className={`${css.visualField} ${css.skeletonPulse}`}
                    />
                    <span className={`${css.copy} ${css.skeletonCardText}`}>
                      <span className={css.skeletonPulse} />
                      <span className={css.skeletonPulse} />
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
      <div className={`${css.column} ${css.pendingDock}`} aria-hidden="true">
        <div
          className={`${css.preparingDraftFrame} ${guide ? css.cachedDraftFrame : css.skeletonPulse}`}
        />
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
