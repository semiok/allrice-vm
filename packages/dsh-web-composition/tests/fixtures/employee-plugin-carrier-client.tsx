import { useEffect, useRef } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-api-session-controller/client';
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import type {} from '@deepseek-ai/dsh-client-ui-theme/client';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';

type SessionId = Parameters<Context['sessions']['retainInfo']>[0];
const panelKey = 'allrice-plugin-carrier-probe' as MainPanelId;

export const title = '用于验证窄屏中文长标题自然换行的员工插件主区载体验收样例';
const reference = 'carrier-reference.md';

export function createCarrierProbe() {
  return {
    inject: [
      'layout',
      'slots',
      'theme',
      'uiWorkspace',
      'sessions',
      'sidebarRight',
      'inputTriggers',
    ],
    apply(ctx: Context) {
      const close = () => ctx.layout.selectPanel(null);
      const source = 'carrier-browser-reference';
      ctx.effect(() =>
        ctx.inputTriggers.registerSource({
          trigger: '@',
          name: source,
          async candidates() {
            return [{ name: reference, value: reference, icon: 'file' }];
          },
          onPick({ candidate }) {
            if (candidate.value !== reference) return;
            return {
              insert: {
                source,
                ref: reference,
                label: reference,
                appearance: 'file',
                clipboardText: '@' + reference,
              },
            };
          },
          codec: {
            clipboardText: (value) => '@' + value,
            serialize: async (value) => value,
          },
        }),
      );

      function Panel() {
        const back = useRef<HTMLButtonElement>(null);
        useEffect(() => back.current?.focus(), []);
        return (
          <section
            aria-labelledby="carrier-probe-title"
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                event.stopPropagation();
                close();
              }
            }}
            style={{
              minWidth: 0,
              height: '100%',
              overflow: 'auto',
              padding: 24,
              background: 'var(--dsw-alias-bg-base)',
            }}
          >
            <Button ref={back} variant="outline" onClick={close}>
              返回聊天
            </Button>
            <h1
              id="carrier-probe-title"
              style={{ maxInlineSize: '42rem', overflowWrap: 'anywhere' }}
            >
              {title}
            </h1>
            <Button>检查键盘焦点</Button>
          </section>
        );
      }

      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: panelKey }, Panel),
      );
      ctx.effect(() => {
        const probe = {
          selectThread: (id: SessionId) => ctx.uiWorkspace.openSession(id),
          open: () => ctx.layout.selectPanel(panelKey),
          theme: (mode: 'light' | 'dark') => ctx.theme.setTheme(mode),
          inspect: (id: SessionId) => ({
            phase: ctx.sessions.list.getSnapshot().phase,
            ids: ctx.sessions.list.getSnapshot().ids,
            mounted: ctx.sidebarRight.mounted.getSnapshot() ?? null,
            panel: ctx.layout.panelInfo.getSnapshot().activePanelId,
            retain: ctx.sessions.retainInfo(id).getSnapshot(),
          }),
        };
        window.__carrierProbe = probe;
        return () => {
          delete window.__carrierProbe;
        };
      });
    },
  };
}

declare global {
  interface Window {
    __carrierProbe?: {
      selectThread(id: SessionId): void;
      open(): void;
      theme(mode: 'light' | 'dark'): void;
      inspect(id: SessionId): {
        phase: string;
        ids: readonly SessionId[];
        mounted: SessionId | null;
        panel: MainPanelId | null;
        retain: { referenceCount: number };
      };
    };
  }
}
