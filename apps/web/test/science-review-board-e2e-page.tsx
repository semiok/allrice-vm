// Isolated browser+DB E2E harness for 4.2.5 PR-2B Science Review Board.
// Renders the real ScienceReviewBoardView inside a DSH-styled chat + right-sidebar
// shell with a simulated native composer (Option A draft insertion, zero auto-send)
// and QueueDock coexistence bar, backed by real HTTP routes & PostgreSQL.
import {
  type ComponentType,
  StrictMode,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives';
import { Badge, createWorkbenchQueryDocument } from '@allrice/ui/workbench';
import {
  EmployeeNativeDelivery,
  EmployeePanelsGuide,
  NativeDeliveryVersionAction,
} from '../../../packages/dsh-web-composition/src/employee-panels';
import { createEmployeePanelsHttpClient } from '../lib/chatflow/employee-panel-data-http';
import type { EmployeePanelsBinding } from '../../../packages/dsh-web-composition/src/employee-panels-port';
import {
  bindEmployeeScienceReviewBoard,
  buildScienceRasterUrl,
  insertScienceRevisionDraftText,
  ScienceReviewBoardView,
} from '../../../packages/dsh-web-composition/src/employee-science-review-board';
import {
  createScienceReviewBoardCache,
  type RevisionDraftClientResponse,
} from '../../../packages/dsh-web-composition/src/employee-science-review-board-client';
import { scienceFeature } from '../../../packages/dsh-web-composition/src/workbench-features/contributions';
import { createWorkbenchFeatureHost } from '../../../packages/dsh-web-composition/src/workbench-features/scope';

type HarnessBootstrap = {
  organizationId: string;
  workspaceId: string;
  viewerId: string;
  loginSessionId: string;
  threadId: string;
  employees: Array<{ id: string; name: string; enabled: boolean }>;
  candidatePath: string;
  formalPath: string;
  ordinaryPath: string;
};

function readBootstrap(): HarnessBootstrap {
  const el = document.getElementById('science-board-e2e-bootstrap');
  if (!el?.textContent) {
    throw new Error('Missing #science-board-e2e-bootstrap JSON payload');
  }
  return JSON.parse(el.textContent) as HarnessBootstrap;
}

function ScienceReviewBoardE2EApp() {
  const bootstrap = useMemo(() => readBootstrap(), []);
  const cache = useMemo(() => createScienceReviewBoardCache(), []);
  const [selectedEmployeeId, setSelectedEmployeeId] = useState(
    bootstrap.employees[0]?.id ?? '',
  );
  const [composerDraft, setComposerDraft] = useState('');
  const [boardVisible, setBoardVisible] = useState(true);
  const multipleTabs = location.search === '?board-tabs';
  const [tabIndex, setTabIndex] = useState(0);
  const [tabLifetimes] = useState(() => [
    new AbortController(),
    new AbortController(),
  ]);
  const [submitCount, setSubmitCount] = useState(0);
  const [accessLossEvents, setAccessLossEvents] = useState<string[]>([]);
  const composerRef = useRef<HTMLInputElement | null>(null);
  const draftRef = useRef(composerDraft);
  draftRef.current = composerDraft;

  const scope = useMemo(
    () => ({
      organizationId: bootstrap.organizationId,
      workspaceId: bootstrap.workspaceId,
      viewerId: bootstrap.viewerId,
      loginSessionId: bootstrap.loginSessionId,
      employeeInstanceId: selectedEmployeeId,
    }),
    [bootstrap, selectedEmployeeId],
  );

  const handleInsertDraft = (draft: RevisionDraftClientResponse) => {
    const res = insertScienceRevisionDraftText(
      {
        inputActions: {
          captureInsertion: () => ({
            start: draftRef.current.length,
            end: draftRef.current.length,
            draftRev: 1,
          }),
          insertText: (text: string) => {
            setComposerDraft((prev) => `${prev}${text}`);
            return true;
          },
        },
        focusInput: () => composerRef.current?.focus(),
      },
      draft.draftText,
    );
    return { inserted: res.inserted };
  };

  return (
    <div className="e2e-shell" data-testid="science-board-shell">
      <section className="e2e-chat-pane" aria-label="模拟员工对话工作台">
        <header className="e2e-chat-head">
          <div className="e2e-chat-title-row">
            <strong>材料科研工作台</strong>
            <Badge tone="neutral">4.2.5 PR-2B 实测</Badge>
          </div>
          <div className="e2e-emp-switch" aria-label="切换测试员工">
            {bootstrap.employees.map((emp) => (
              <Button
                key={emp.id}
                type="button"
                variant={emp.id === selectedEmployeeId ? 'primary' : 'outline'}
                size="sm"
                data-testid={`switch-emp-${emp.id}`}
                onClick={() => setSelectedEmployeeId(emp.id)}
              >
                {emp.name}
              </Button>
            ))}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setBoardVisible(!boardVisible)}
            >
              切换侧栏
            </Button>
            {multipleTabs && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setTabIndex((index) => 1 - index)}
              >
                切换评审标签页
              </Button>
            )}
          </div>
        </header>

        <div className="e2e-chat-feed">
          <div className="e2e-msg-card">
            <div className="e2e-msg-meta">材料计算助手 · 已交付科研产物包</div>
            <p className="e2e-msg-body">
              已完成 LiFePO4 充放电图谱（v1 → v2）、Si 晶胞 DFT 收敛分析与
              Si-XRD 表征拟合，可在右侧「科研评审板」审阅、圈选批注或对比版本。
            </p>
          </div>
          <div className="e2e-queue-dock" data-testid="queue-dock">
            <span>QueueDock 共存区 · 待执行队列 0 项</span>
            <span data-testid="access-loss-count">
              权限失效清空次数：{accessLossEvents.length}
            </span>
          </div>
        </div>

        <footer className="e2e-composer">
          <Input
            ref={composerRef}
            data-testid="native-composer-input"
            aria-label="员工对话输入框"
            placeholder="点击右侧「填入对话草稿（零误发）」将修订指令带入此处，由人工确认后再发送"
            value={composerDraft}
            onChange={(event) => setComposerDraft(event.target.value)}
          />
          <div className="e2e-composer-meta">
            <span data-testid="composer-submit-count">
              自动发送次数：{submitCount}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="manual-send-btn"
              disabled={!composerDraft.trim()}
              onClick={() => {
                setSubmitCount((n) => n + 1);
                setComposerDraft('');
              }}
            >
              手动发送
            </Button>
          </div>
        </footer>
      </section>

      <aside className="e2e-board-pane" aria-label="右侧科研评审板容器">
        {boardVisible && (
          <ScienceReviewBoardView
            scope={scope}
            cache={cache}
            threadId={bootstrap.threadId}
            deliveryTabId={multipleTabs ? String(tabIndex) : undefined}
            tabLifetime={
              multipleTabs ? tabLifetimes[tabIndex]?.signal : undefined
            }
            rasterUrlResolver={(version) =>
              buildScienceRasterUrl(scope, version.preview.rasterObjectId)
            }
            onInsertDraft={handleInsertDraft}
            onAccessLost={(reason) => {
              setAccessLossEvents((prev) => [...prev, reason ?? 'lost']);
            }}
          />
        )}
      </aside>
    </div>
  );
}

// Mount the registered pane as well as the inner board tested by the main harness.
// Only the DSH slot host and tab visibility are simulated here.
function bindPackPane(
  actions: false | 'pending' | 'formal' | 'ordinary' = false,
  authorityScenario?: {
    loginSessionId: string;
    visible: boolean;
    replace(): void;
    own(dispose: () => void): void;
  },
  useWorkbenchFeature = false,
) {
  const bootstrap = readBootstrap();
  const sessionId = 'science-pane';
  const directoryListeners = new Set<() => void>();
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const loginSessionId =
    authorityScenario?.loginSessionId ?? bootstrap.loginSessionId;
  const disposers: Array<() => void> = [];
  const view = {
    signal,
    root: {
      signal,
      target: {
        organizationId: bootstrap.organizationId,
        workspaceId: bootstrap.workspaceId,
        personId: bootstrap.viewerId,
        employeeInstanceId:
          bootstrap.employees[actions || useWorkbenchFeature ? 0 : 1]!.id,
        threadId: bootstrap.threadId,
        nativeSessionId: sessionId,
      },
    },
  };
  let Pane!: ComponentType<Record<string, unknown>>;
  let openResource: (id: string) => void = () => {};
  let readMention:
    | ((
        session: { sessionId: string },
        request: { query: string; signal: AbortSignal },
      ) => Promise<{ name: string }[]>)
    | undefined;
  const documentQueries = createWorkbenchQueryDocument(
    {
      documentGeneration: loginSessionId,
      organizationId: bootstrap.organizationId,
      personId: bootstrap.viewerId,
    },
    signal,
  );
  const queryHub = {
    document: documentQueries,
    openWorkspaceScope: (workspaceId: string, moduleId: string) =>
      documentQueries.openWorkspaceScope({ workspaceId, moduleId }, signal),
  };
  const services = new Map<string, unknown>([
    ['allriceWorkbenchQueries', queryHub],
  ]);
  const native = {
    get: (key: string) => services.get(key),
    provide: (key: string, value: unknown) => services.set(key, value),
    locale: {
      subscribe: () => () => {},
      resolveText: ({ zh }: { zh: string }) => zh,
    },
    sidebarRight: {
      mounted: { getSnapshot: () => sessionId },
      openResource: (id: string) => openResource(id),
    },
    sessions: { binding: () => undefined },
    inputTriggers: {
      registerSource(source: { candidates: NonNullable<typeof readMention> }) {
        readMention = source.candidates;
        return () => {};
      },
    },
    layout: {
      panelInfo: {
        getSnapshot: () => ({ activePanelId: null }),
        subscribe: () => () => {},
      },
    },
    remote: {
      session: {
        page: async () => ({
          ok: true,
          value: {
            records: [
              {
                event: {
                  seq: 3,
                  type: 'tool/call',
                  data: { name: 'present', turn: 1, callId: 'present-2' },
                },
              },
              {
                event: {
                  seq: 4,
                  type: 'deliverables/presented',
                  data: {
                    turn: 1,
                    callId: 'present-2',
                    files: [
                      {
                        path:
                          actions === 'formal'
                            ? bootstrap.formalPath
                            : actions === 'ordinary'
                              ? bootstrap.ordinaryPath
                              : bootstrap.candidatePath,
                      },
                    ],
                  },
                },
              },
            ],
          },
        }),
      },
    },
    inject: (_: string[], fn: (ctx: unknown) => void) => fn(native),
    effect: (fn: () => void | (() => void)) => {
      const dispose = fn();
      if (authorityScenario && typeof dispose === 'function')
        disposers.push(dispose);
    },
    sidebarRightTabs: { register: () => () => {} },
    slots: {
      inject: (_: string, fn: () => void) => fn(),
      register: ({ name }: { name: string }, component: typeof Pane) => {
        if (name === 'sidebar.right.pane.tab') Pane = component;
        return () => {};
      },
    },
  };
  const port = {
    signal,
    loginSessionId,
    accountId: loginSessionId,
    principal: {
      organizationId: bootstrap.organizationId,
      personId: bootstrap.viewerId,
    },
    subscribeDirectory(listener: () => void) {
      directoryListeners.add(listener);
      return () => directoryListeners.delete(listener);
    },
  };
  const selection = { getSnapshot: () => view, subscribe: () => () => {} };
  let featureHost: ReturnType<typeof createWorkbenchFeatureHost> | undefined;
  if (useWorkbenchFeature) {
    const workspace = {
      organizationId: bootstrap.organizationId,
      workspaceId: bootstrap.workspaceId,
      viewerId: bootstrap.viewerId,
      writable: true,
      employees: bootstrap.employees.map(({ id, name }) => ({
        id,
        currentVersion: { id, manifest: { name } },
      })),
    };
    featureHost = createWorkbenchFeatureHost({
      native: native as never,
      port: { ...port, getDirectory: () => ({ workspace }) } as never,
      signal,
      selection: selection as never,
      queryDocument: documentQueries,
      draft: () => undefined,
    });
    featureHost.mount(scienceFeature, {
      queryHub: queryHub as never,
      loginSessionId,
    });
  } else {
    bindEmployeeScienceReviewBoard(native as never, port, selection as never);
  }
  authorityScenario?.own(() => {
    lifetime.abort();
    for (const dispose of disposers.reverse()) dispose();
    documentQueries.dispose();
  });
  if (actions) {
    const state = {
      scopeKey: 'browser-test',
      loginSessionId: bootstrap.loginSessionId,
      publicationManagement: view.root.target,
      files: {
        workspaceId: bootstrap.workspaceId,
        viewerId: bootstrap.viewerId,
        dataClient: createEmployeePanelsHttpClient(
          {
            workspaceId: bootstrap.workspaceId,
            employeeInstanceId: view.root.target.employeeInstanceId,
            threadId: bootstrap.threadId,
          },
          {
            expectedViewerId: bootstrap.viewerId,
            expectedLoginSessionId: bootstrap.loginSessionId,
          },
        ),
      },
    };
    const binding = {
      signal,
      port: { getSnapshot: () => state, subscribe: () => () => {} },
    } as unknown as EmployeePanelsBinding;
    return function PackActions() {
      const [address, setAddress] = useState('');
      const [showFile, setShowFile] = useState(false);
      const [tabInstance, setTabInstance] = useState(0);
      openResource = setAddress;
      const tabProps = {
        sessionId,
        useTabInfo: () => ({
          tab: {
            visible: Boolean(address),
            id: `science-pane-tab-${tabInstance}`,
            contentId: address,
            signal,
            navigation: { revision: 1 },
            actions: { openResource, close: () => setAddress('') },
          },
        }),
      };
      return (
        <>
          <Button
            onClick={() => {
              setShowFile(!showFile);
              setAddress('');
              setTabInstance((id) => id + 1);
            }}
          >
            切换交付卡片
          </Button>
          <Button
            onClick={() => {
              for (const listener of directoryListeners) listener();
            }}
          >
            后台刷新科研能力
          </Button>
          {actions === 'formal' && (
            <Button
              onClick={() =>
                documentQueries.denyScope('employee', view.root.target)
              }
            >
              模拟交付侧栏确认撤权
            </Button>
          )}
          {showFile && (
            <NativeDeliveryVersionAction
              {...({
                ctx: native,
                binding,
                sessionId,
                available: false,
                actionUrl: `/api/present.open?sessionId=${sessionId}&seq=4&index=0`,
              } as unknown as React.ComponentProps<
                typeof NativeDeliveryVersionAction
              >)}
            />
          )}
          {address.startsWith('dsh-resource://allrice-science-bundle/') ? (
            <Pane {...tabProps} />
          ) : address ? (
            <EmployeeNativeDelivery
              {...({
                ...tabProps,
                ctx: native,
                binding,
              } as unknown as React.ComponentProps<
                typeof EmployeeNativeDelivery
              >)}
            />
          ) : actions === 'formal' && !showFile ? (
            <EmployeePanelsGuide
              {...({
                ...tabProps,
                useTabInfo: () => ({
                  tab: { ...tabProps.useTabInfo().tab, visible: true },
                }),
                ctx: native,
                binding,
              } as unknown as React.ComponentProps<typeof EmployeePanelsGuide>)}
            />
          ) : null}
        </>
      );
    };
  }
  return function PackPane() {
    const host = featureHost;
    const [visible, setVisible] = useState(authorityScenario?.visible ?? true);
    const [inspected, setInspected] = useState<(() => void) | null>(null);
    const [candidateNames, setCandidateNames] = useState<string[]>();
    return (
      <>
        <Button onClick={() => setVisible(!visible)}>切换侧栏</Button>
        {host && (
          <>
            <Button
              onClick={() => {
                const close = host.inspectEmployee(view.root.target);
                setInspected(() => close);
              }}
            >
              打开测试员工详情
            </Button>
            {inspected && (
              <dialog open>
                <Button
                  onClick={() => {
                    inspected();
                    setInspected(null);
                  }}
                >
                  关闭测试员工详情
                </Button>
              </dialog>
            )}
            <Button
              onClick={async () => {
                const candidates = await readMention?.(
                  { sessionId },
                  { query: '', signal },
                );
                setCandidateNames(candidates?.map(({ name }) => name) ?? []);
              }}
            >
              读取科研提及
            </Button>
            {candidateNames && (
              <output>科研提及：{candidateNames.join('、') || '无'}</output>
            )}
          </>
        )}
        {authorityScenario && (
          <>
            <Button onClick={authorityScenario.replace}>切换测试登录</Button>
            <Button
              onClick={() =>
                documentQueries.denyScope('workspace', view.root.target)
              }
            >
              撤销测试工作区
            </Button>
            <Button
              onClick={() =>
                window.dispatchEvent(new Event('allrice:industry-pack-changed'))
              }
            >
              变更科研能力
            </Button>
          </>
        )}
        <Pane
          sessionId={sessionId}
          useTabInfo={() => ({
            tab: {
              visible,
              contentId: `dsh-resource://allrice-science-bundle/${sessionId}`,
            },
          })}
        />
      </>
    );
  };
}

const mount = document.getElementById('root');
if (mount && location.search === '?pack-authority') {
  const screen = createRoot(mount);
  const originalLogin = readBootstrap().loginSessionId;
  let dispose: (() => void) | undefined;
  function render(loginSessionId: string, visible: boolean) {
    dispose?.();
    const Pane = bindPackPane(false, {
      loginSessionId,
      visible,
      replace: () => render(crypto.randomUUID(), true),
      own(close) {
        dispose = close;
      },
    });
    screen.render(<Pane />);
  }
  render(originalLogin, false);
} else if (mount) {
  const App =
    location.search === '?pack-slot'
      ? bindPackPane()
      : location.search === '?pack-feature'
        ? bindPackPane(false, undefined, true)
        : location.search === '?pack-actions'
          ? bindPackPane('pending')
          : location.search === '?formal-actions'
            ? bindPackPane('formal')
            : location.search === '?ordinary-actions'
              ? bindPackPane('ordinary')
              : ScienceReviewBoardE2EApp;
  createRoot(mount).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
