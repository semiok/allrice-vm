import { useEffect, useRef, useSyncExternalStore } from 'react';
import { EmployeeBrandMediaLauncher } from '../../src/employee-brand-media';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-api-session-controller/client';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import type {} from '@deepseek-ai/dsh-client-ui-theme/client';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import type {
  bindEmployeePluginCarrier,
  EmployeePluginCarrier,
  EmployeePluginPanel,
} from '../../src/employee-plugin-carrier';
import type {
  EmployeePluginGrant,
  EmployeePluginScope,
} from '../../src/employee-plugin-carrier-authority';

type SessionId = Parameters<Context['sessions']['retainInfo']>[0];
const moduleId = 'allrice.carrier-probe';

export const title = '用于验证窄屏中文长标题自然换行的员工插件主区载体验收样例';
const reference = 'carrier-reference.md';
export function createCarrierProbe(require: (name: string) => unknown) {
  const product = require('@allrice/dsh-web-composition') as {
    bindEmployeePluginCarrier: typeof bindEmployeePluginCarrier;
  };
  return {
    inject: [
      'layout',
      'slots',
      'theme',
      'uiWorkspace',
      'sessions',
      'sidebarRight',
      'inputTriggers',
      'conversation',
    ],
    apply(ctx: Context) {
      const brandMedia = window.__brandMediaBrowser;
      if (brandMedia) {
        // Keep exercising the real launcher and carrier after the old right-pane entry is removed.
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            { name: 'shell.overlay', id: 'brand-media-test-launcher' },
            function BrandMediaTestLauncher() {
              const mounted = useSyncExternalStore(
                ctx.sidebarRight.mounted.subscribe,
                ctx.sidebarRight.mounted.getSnapshot,
              );
              const selection = mounted
                ? window.__ALLRICE_EMPLOYEE_PLUGIN_SELECTION__?.(mounted)
                : null;
              return selection ? (
                <div
                  style={{
                    position: 'fixed',
                    insetBlockStart: 24,
                    insetInlineEnd: 24,
                  }}
                >
                  <EmployeeBrandMediaLauncher
                    selection={selection}
                    active={selection.signal}
                    carrier={() => ctx.get('allriceEmployeePluginCarrier')}
                  />
                </div>
              ) : null;
            },
          ),
        );
      }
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

      const lifetime = new AbortController();
      const resource = brandMedia?.resource ?? new AbortController();
      const accessListeners = new Set<() => void>();
      const grant: EmployeePluginGrant = {
        release: {
          moduleId,
          contractVersion: 1,
          contentVersion: '1.0.0',
          digest: 'sha256:' + 'c'.repeat(64),
        },
        revision: 1,
      };
      let enabled = true;
      let committed = 0;
      let selected: SessionId | undefined;
      let lastPanel: EmployeePluginPanel | undefined;
      const scope = (id: SessionId): EmployeePluginScope | null => {
        if (id !== selected) return null;
        return {
          organizationId: 'test-org',
          personId: 'test-person',
          workspaceId: 'test-workspace',
          employeeInstanceId: 'test-employee',
          threadId: 'fixture-thread-' + id.slice(-3),
        };
      };
      if (!brandMedia)
        product.bindEmployeePluginCarrier(ctx, {
          signal: lifetime.signal,
          resolveScope(id) {
            const current = scope(id);
            return current ? { scope: current, signal: resource.signal } : null;
          },
          async readGrant(target, id, signal) {
            signal.throwIfAborted();
            const current = selected && scope(selected);
            return enabled &&
              id === moduleId &&
              JSON.stringify(current) === JSON.stringify(target)
              ? grant
              : null;
          },
          subscribe: () => () => {},
        });
      const write = (panel: EmployeePluginPanel) =>
        panel.write(async (target) => {
          target.signal.throwIfAborted();
          committed++;
          return target.scope;
        });
      function Panel(panel: EmployeePluginPanel) {
        const back = useRef<HTMLButtonElement>(null);
        useEffect(() => {
          lastPanel = panel;
          back.current?.focus();
        }, [panel]);
        return (
          <section
            aria-labelledby="carrier-probe-title"
            style={{
              minWidth: 0,
              height: '100%',
              overflow: 'auto',
              padding: 24,
              background: 'var(--dsw-alias-bg-base)',
            }}
          >
            <Button ref={back} variant="outline" onClick={panel.returnToChat}>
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

      const attachProbe = (carrier?: EmployeePluginCarrier) => {
        const stop = carrier?.register({
          moduleId,
          Panel,
          subscribeRevoked(listener) {
            accessListeners.add(listener);
            return () => accessListeners.delete(listener);
          },
        });
        const removeLaunch =
          carrier &&
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register(
              { name: 'shell.overlay', id: 'plugin-carrier-launcher' },
              () => (
                <div
                  style={{
                    position: 'fixed',
                    insetBlockStart: 24,
                    insetInlineEnd: 24,
                  }}
                >
                  <Button
                    onClick={(event) => {
                      const launcher = event.currentTarget;
                      void carrier.open(moduleId, () => launcher.focus());
                    }}
                  >
                    打开插件
                  </Button>
                </div>
              ),
            ),
          );
        const probe = {
          selectThread(id: SessionId) {
            selected = id;
            ctx.uiWorkspace.openSession(id);
          },
          open: () => {
            if (!carrier) throw Error('Generic probe carrier unavailable');
            return carrier.open(moduleId);
          },
          revoke(kind: 'scope' | 'module') {
            if (kind === 'scope') resource.abort();
            else {
              enabled = false;
              for (const notify of [...accessListeners]) notify();
            }
          },
          write: () => {
            if (!lastPanel) throw Error('Plugin did not mount');
            return write(lastPanel);
          },
          witness: () => ({
            committed,
            aborted: lastPanel?.signal.aborted ?? false,
          }),
          theme: (mode: 'light' | 'dark') => ctx.theme.setTheme(mode),
          inspectInput: (id: SessionId) =>
            ctx.sessions.using(
              id,
              { source: 'workspaceOperation' },
              async (reference) => {
                const { ctx: session } = await reference.ready;
                const { draft, occurrences } = ctx.conversation.input
                  .for(session)
                  .state.getSnapshot();
                return { draft, occurrences: [...occurrences] };
              },
            ),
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
          if (removeLaunch) removeLaunch();
          stop?.();
          lifetime.abort();
          delete window.__carrierProbe;
        };
      };
      if (brandMedia) ctx.effect(() => attachProbe());
      else
        ctx.inject(['allriceEmployeePluginCarrier'], (native) =>
          native.effect(() => attachProbe(native.allriceEmployeePluginCarrier)),
        );
    },
  };
}

declare global {
  interface Window {
    __brandMediaBrowser?: { resource: AbortController };
    __carrierProbe?: {
      selectThread(id: SessionId): void;
      open(): Promise<void>;
      revoke(kind: 'scope' | 'module'): void;
      write(): Promise<EmployeePluginScope>;
      witness(): { committed: number; aborted: boolean };
      theme(mode: 'light' | 'dark'): void;
      inspectInput(
        id: SessionId,
      ): Promise<{ draft: string; occurrences: readonly unknown[] }>;
      inspect(id: SessionId): {
        phase: string;
        ids: readonly SessionId[];
        mounted: SessionId | null;
        panel: MainPanelId | null;
        retain: {
          referenceCount: number;
          retainedBy: Readonly<Partial<Record<string, number>>>;
        };
      };
    };
  }
}
