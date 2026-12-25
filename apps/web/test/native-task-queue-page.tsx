import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  NativeTaskQueueStatus,
  type NativeTaskQueuePendingSubmission,
} from '../app/chatflow/4.0/native-task-queue-status';
import { FirstPromptDisplay } from '../../../packages/dsh-web-composition/src/employee-session-display';
import { observeNativeSearchCitations } from '../../../packages/dsh-web-composition/src/employee-chat-display';
import { Button } from '@allrice/ui/workbench';
import { useNativeTaskQueue } from '../lib/d-entry/use-native-task-queue';
import '../app/dsh-upstream/design-platform.css';
import '../app/dsh-upstream/base.css';
import '@allrice/ui/tokens.css';
import '../../../packages/dsh-web-composition/src/employee-brand.css';

declare global {
  interface Window {
    __SET_QUEUE_FIXTURE__?: (patch: {
      pendingSubmissions?: readonly NativeTaskQueuePendingSubmission[];
      composerSubmission?: { sessionId: string; requestId: string } | null;
      running?: boolean;
      queueMutable?: boolean;
      refreshNow?: true;
      scheduleEnqueueBurst?: string;
    }) => void;
    __QUEUE_NOTIFICATIONS__?: Array<{ level: 'info' | 'error'; text: string }>;
  }
}

const params = new URLSearchParams(location.search);
document.documentElement.classList.add('allrice-employee-profile');
if (params.get('theme') === 'dark')
  document.body.setAttribute('data-ds-dark-theme', '');
const threadId = params.get('thread')!;
const sessionId = params.get('session') ?? 'fixture-session';
const initialAccountId = params.get('account') ?? undefined;
const initialRunning = params.get('running') === '1';
const withShell = params.get('shell') === '1';
const useNotify = params.get('notify') === '1';
if (params.get('citations') === '1')
  observeNativeSearchCitations(document.body);

function QueueFixture() {
  const [viewer, setViewer] = useState(params.get('viewer')!);
  const [running, setRunning] = useState(initialRunning);
  const [queueMutable, setQueueMutable] = useState(true);
  const [pendingSubmissions, setPendingSubmissions] = useState<
    readonly NativeTaskQueuePendingSubmission[]
  >([]);
  const [composerSubmission, setComposerSubmission] = useState<{
    sessionId: string;
    requestId: string;
  } | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const queue = useNativeTaskQueue(
    {
      organizationId: params.get('organization')!,
      workspaceId: null,
      viewerId: viewer,
      loginSessionId: params.get('login')!,
    },
    threadId,
    undefined,
    {
      accountId: initialAccountId,
      onNotify: useNotify
        ? (level, text) => {
            window.__QUEUE_NOTIFICATIONS__ = [
              ...(window.__QUEUE_NOTIFICATIONS__ ?? []),
              { level, text },
            ];
            setToast(text);
          }
        : undefined,
    },
  );

  const { refreshNow, scheduleEnqueueBurst } = queue;
  useEffect(() => {
    window.__SET_QUEUE_FIXTURE__ = (patch) => {
      if (patch.pendingSubmissions !== undefined)
        setPendingSubmissions(patch.pendingSubmissions);
      if (patch.composerSubmission !== undefined)
        setComposerSubmission(patch.composerSubmission);
      if (patch.running !== undefined) setRunning(patch.running);
      if (patch.queueMutable !== undefined) setQueueMutable(patch.queueMutable);
      if (patch.scheduleEnqueueBurst)
        scheduleEnqueueBurst(patch.scheduleEnqueueBurst);
      if (patch.refreshNow) void refreshNow();
    };
    return () => {
      delete window.__SET_QUEUE_FIXTURE__;
    };
  }, [refreshNow, scheduleEnqueueBurst]);

  return (
    <main
      style={
        {
          minHeight: '100vh',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: withShell ? 'flex-end' : 'flex-start',
          padding: withShell ? '24px 0 20px' : '16px 0',
          background: 'var(--dsw-alias-bg-base)',
          '--dsh-chat-content-width': '780px',
          '--dsh-composer-card-max-width': '812px',
          '--dsh-composer-side-clearance': '16px',
          '--dsh-composer-dock-inset': '8px',
          '--dsh-composer-stack-gap': '6px',
        } as React.CSSProperties
      }
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--dsh-composer-stack-gap)',
          width: '100%',
        }}
      >
        {params.get('firstPrompt') === '1' && (
          <FirstPromptDisplay phase="checking">
            <div role="status">
              正在核对首条消息…{' '}
              <Button variant="outline" size="sm">
                核对状态
              </Button>
            </div>
          </FirstPromptDisplay>
        )}
        <NativeTaskQueueStatus
          queue={queue}
          threadId={threadId}
          sessionId={sessionId}
          composerSubmission={composerSubmission ?? undefined}
          pendingSubmissions={pendingSubmissions}
          running={running}
          queueMutable={queueMutable}
          canSteer={Boolean(initialAccountId)}
          hasExternalNotify={useNotify}
        />
        {withShell && (
          <div
            style={{
              boxSizing: 'border-box',
              width: '100%',
              padding: '0 var(--dsh-composer-side-clearance)',
              display: 'flex',
              justifyContent: 'center',
              position: 'relative',
              zIndex: 1,
            }}
          >
            <div
              data-composer-card=""
              style={{
                boxSizing: 'border-box',
                width: '100%',
                maxWidth: 'var(--dsh-composer-card-max-width)',
                borderRadius: 'var(--dsw-radius-panel, 28px)',
                background:
                  'var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1))',
                boxShadow:
                  '0 0 0 0.5px var(--dsw-alias-border-l2), 0 4px 16px 0 rgba(0,0,0,0.06)',
                padding: '14px 16px 12px 18px',
                minHeight: '88px',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                color: 'var(--dsw-alias-label-tertiary)',
                font: 'var(--dsw-font-xs-13)',
              }}
            >
              <span>发消息，或输入 / 选择技能…</span>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  fontSize: '12px',
                }}
              >
                <span>
                  {running ? '智能体运行中 · Enter 加入队列' : '就绪'}
                </span>
                <span
                  style={{
                    width: '28px',
                    height: '28px',
                    borderRadius: '999px',
                    background: 'var(--dsw-alias-state-business-primary)',
                    color: '#fff',
                    display: 'grid',
                    placeItems: 'center',
                  }}
                >
                  ↑
                </span>
              </div>
            </div>
          </div>
        )}
      </div>
      {toast && (
        <div role="alert" data-fixture-toast="" style={{ padding: '8px 16px' }}>
          {toast}
        </div>
      )}
      {!withShell && (
        <button type="button" onClick={() => setViewer(params.get('other')!)}>
          切换测试账号
        </button>
      )}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<QueueFixture />);
