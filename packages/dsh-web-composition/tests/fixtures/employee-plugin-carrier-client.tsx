import { useEffect, useRef } from 'react';
import { brandMediaRelease } from '@allrice/contracts';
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
  EmployeePluginPanel,
} from '../../src/employee-plugin-carrier';
import type {
  EmployeePluginGrant,
  EmployeePluginScope,
} from '../../src/employee-plugin-carrier-authority';
import type {
  bindEmployeeBrandMedia,
  EmployeeBrandMediaLauncher,
} from '../../src/employee-brand-media';
import type { bindEmployeePanels } from '../../src/employee-panels';
import type { EmployeePanelsSnapshot } from '../../src/employee-panels-port';

type SessionId = Parameters<Context['sessions']['retainInfo']>[0];
const moduleId = 'allrice.carrier-probe';

export const title = '用于验证窄屏中文长标题自然换行的员工插件主区载体验收样例';
const reference = 'carrier-reference.md';
export const brandMediaFixtureScope = {
  organizationId: '00000000-0000-4000-8000-000000000011',
  personId: '00000000-0000-4000-8000-000000000012',
  workspaceId: '00000000-0000-4000-8000-000000000013',
  employeeInstanceId: '00000000-0000-4000-8000-000000000014',
  threadId: '00000000-0000-4000-8000-000000000015',
};

export function createCarrierProbe(require: (name: string) => unknown) {
  const product = require('@allrice/dsh-web-composition') as {
    bindEmployeePluginCarrier: typeof bindEmployeePluginCarrier;
    bindEmployeeBrandMedia: typeof bindEmployeeBrandMedia;
    EmployeeBrandMediaLauncher: typeof EmployeeBrandMediaLauncher;
    bindEmployeePanels: typeof bindEmployeePanels;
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
      const brandMedia = window.__brandMediaBrowser === true;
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
      const resource = new AbortController();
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
        if (brandMedia) return brandMediaFixtureScope;
        return {
          organizationId: 'test-org',
          personId: 'test-person',
          workspaceId: 'test-workspace',
          employeeInstanceId: 'test-employee',
          threadId: 'fixture-thread-' + id.slice(-3),
        };
      };
      product.bindEmployeePluginCarrier(ctx, {
        signal: lifetime.signal,
        resolveScope(id) {
          const current = scope(id);
          return current ? { scope: current, signal: resource.signal } : null;
        },
        async readGrant(target, id, signal) {
          signal.throwIfAborted();
          if (brandMedia && id === brandMediaRelease.moduleId) {
            const query = new URLSearchParams({
              workspaceId: target.workspaceId,
              threadId: target.threadId,
            });
            const response = await fetch(
              `/api/v1/d-entry/panels/${target.employeeInstanceId}/modules?${query}`,
              {
                signal,
                headers: { 'x-allrice-expected-viewer-id': target.personId },
              },
            );
            if (!response.ok) return null;
            return (await response.json()).modules[0] ?? null;
          }
          const current = selected && scope(selected);
          return enabled &&
            id === moduleId &&
            JSON.stringify(current) === JSON.stringify(target)
            ? grant
            : null;
        },
        subscribe: () => () => {},
      });
      if (brandMedia) {
        product.bindEmployeeBrandMedia(ctx);
        const target = brandMediaFixtureScope;
        const coordinates = {
          ownerKey: target.employeeInstanceId,
          viewerId: target.personId,
          workspaceId: target.workspaceId,
          sessionId: target.threadId,
          headers: {},
          readOnly: true,
        };
        const snapshot: EmployeePanelsSnapshot = {
          scopeKey: target.threadId,
          filesUnread: null,
          materials: coordinates,
          files: {
            ...coordinates,
            refreshKey: target.threadId,
            onOpen() {},
          },
          workflow: ({ signal }) => ({
            scopeKey: target.threadId,
            employeeName: 'Rice',
            onRead() {},
            showSkills: false,
            children: null,
            pluginAction: (
              <product.EmployeeBrandMediaLauncher
                selection={{ scope: target, signal: resource.signal }}
                active={signal}
                carrier={() => ctx.get('allriceEmployeePluginCarrier')}
              />
            ),
          }),
        };
        product.bindEmployeePanels(ctx, {
          getSnapshot: (id) => (scope(id) ? snapshot : null),
          subscribe: () => () => {},
        });
      }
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

      ctx.inject(['allriceEmployeePluginCarrier'], (native) =>
        native.effect(() => {
          const carrier = native.allriceEmployeePluginCarrier;
          const stop = carrier.register({
            moduleId,
            Panel,
            subscribeRevoked(listener) {
              accessListeners.add(listener);
              return () => accessListeners.delete(listener);
            },
          });
          const removeLaunch =
            !brandMedia &&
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
            open: () => carrier.open(moduleId),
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
            stop();
            lifetime.abort();
            delete window.__carrierProbe;
          };
        }),
      );
    },
  };
}

declare global {
  interface Window {
    __brandMediaBrowser?: boolean;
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
