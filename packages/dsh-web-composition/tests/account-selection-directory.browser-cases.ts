import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  accountNativeDraftCatalogSchema,
  brandMediaRelease,
  employeeColorPalette,
  type AccountNativeDraftCatalog,
} from '@allrice/contracts';
import { accountWorkbenchLoading } from '../../../apps/web/lib/d-entry/account-workbench-loading';
import { expectWaitIllustration } from './account-presentation.browser-cases';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Frame,
  type Page,
  type Request,
  type Route,
} from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  accountFramePrefix,
  type AccountBootstrap,
  type AccountDirectory,
} from '../../../apps/web/lib/d-entry/account-workbench-wire';
import { createBrowserArtifacts } from './browser-artifacts';
import {
  nativeConversation,
  clickSidebarNewSession,
  timeIdleNewSessionClick,
} from './new-session-guide.browser-cases';
import {
  observeBrandInventory,
  waitForAccountFixture,
} from './fixtures/account-fixture-wait';
import { startInstalledProfile } from './installed-profile';
import { buildF0BrowserFixture } from './fixtures/account-selection-directory-browser';
import { employeeDetailsFixture } from '../../../apps/web/test/employee-details-fixture';

type NativeRoot = {
  employee: 'a' | 'b' | 'c';
  nativeWorkspaceId: string;
  nativeSessionId: string;
  referenceNativeSessionId: string;
};
type Selection = AccountBootstrap['initial'];
const controls = '/api/v1/d-entry/account/';
const title = { a: '内部工作计划', b: '季度数据分析', c: '采购交接清单' };
const name = { a: '产品策划', b: '数据分析', c: '采购协调' };
const pendingPlugin = '[data-allrice-plugin-pending]';

async function openSidebarEmployeeDetails(page: Page, employee: string) {
  const sidebar = page.locator('#chat-sidebar');
  await sidebar.getByRole('treeitem', { name: employee, exact: true }).hover();
  await sidebar
    .getByRole('button', { name: `${employee}的员工操作`, exact: true })
    .click();
  await page.getByRole('menuitem', { name: '员工详情', exact: true }).click();
}

declare global {
  interface Window {
    __f0Document: {
      publish(directory: AccountDirectory): void;
      withdraw(reason: 'revoked' | 'sign-in' | 'retired'): void;
      reconnect(code?: number): void;
      admitReplacement(directory: AccountDirectory): void;
      startFocusCheck(): void;
      currentTitle(threadId: string): string | undefined;
      hasAuthority(): boolean;
      restoring(): boolean;
      hasConfirmedSelection(root: AccountDirectory['roots'][number]): boolean;
      prompt(body: string): Promise<number>;
    };
    __f0: {
      openReadScope(): Promise<void>;
      selection(): { native?: string; thread?: string };
      retainCount(id: string): number;
      retainedBy(id: string): Record<string, number>;
      catalogHas(id: string): boolean;
      createNativeBlank(workspaceId: string): Promise<string>;
      createNativeDraftReceipt(
        workspaceId: string,
      ): Promise<AccountNativeDraftCatalog>;
      refreshSchedules(): Promise<void>;
      failHistoryOnce(id: string): void;
      promptNative(id: string, text: string): Promise<{ ok: boolean }>;
      renameNative(id: string, title: string): Promise<{ ok: boolean }>;
      nativeTitle(id: string): string | undefined;
      queryStatus(): { pending: number; aborted: number; settled: string[] };
      releaseLate(): void;
      withdrawModule(): void;
      theme(theme: 'light' | 'dark'): void;
    };
    __f0ClickAt: number;
    __f0FeedbackAt?: number;
    __recordF0Retirement(retired: boolean): Promise<void>;
  }
}

const draftEmployeeName = { a: '小蓝哥', b: '小明哥', c: '小红妹' };
const draftEmployeeAccent = { a: 'indigo', b: undefined, c: 'coral' } as const;

function fixture(
  roots: readonly NativeRoot[],
  withFallback: boolean,
  draftAppearance = false,
) {
  const organizationId = randomUUID();
  const viewerId = randomUUID();
  const workspaceId = randomUUID();
  const vmId = randomUUID();
  const records = roots.map((native) => {
    const employee = {
      id: randomUUID(),
      instanceId: randomUUID(),
      employeeId: randomUUID(),
      isDefault: native.employee === 'a',
      currentVersion: {
        id: randomUUID(),
        manifest: {
          name: (draftAppearance ? draftEmployeeName : name)[native.employee],
          ...(draftAppearance && {
            appearance: { accentColor: draftEmployeeAccent[native.employee] },
          }),
        },
      },
      versions: [],
    };
    const selection = {
      workspaceId,
      employeeInstanceId: employee.instanceId,
      threadId: randomUUID(),
    };
    return {
      employee,
      selection,
      root: {
        ...selection,
        organizationId,
        personId: viewerId,
        vmId,
        nativeWorkspaceId: native.nativeWorkspaceId,
        nativeSessionId: native.nativeSessionId,
      },
      session: {
        id: selection.threadId,
        title: title[native.employee],
        ownerId: viewerId,
        employeeAssignmentId: employee.id,
        employeeInstanceId: employee.instanceId,
        employeeVersionId: employee.currentVersion.id,
        visibility: 'private' as const,
        archivedAt: null,
        updatedAt: '2026-12-04T00:00:00Z',
      },
    };
  });
  const [first, next, third] = records;
  if (!first || !next || !third) throw Error('Missing native fixture roots');
  const entry = { id: 'fixture', url: 'plugins/??fixture', rev: '1' };
  const bootstrap: AccountBootstrap = {
    accountId: randomUUID(),
    vmId,
    initial: first.selection,
    profile: {
      manifestSha256: 'a'.repeat(64),
      graph: {
        rev: entry.rev,
        release: { version: '0.2.1-rc.2' },
        entries: [entry],
        batches: [
          {
            url: entry.url,
            rev: entry.rev,
            phase: 'bootstrap',
            entries: [entry.id],
          },
        ],
      },
      injections: [{ kind: 'global', name: '__DSH_BOOT__', value: true }],
    },
    directory: {
      revision: 1,
      workspace: {
        organizationId,
        viewerId,
        workspaceId,
        writable: true,
        employees: records.map(({ employee }) => employee),
        sessions: records.map(({ session }) => session),
      },
      roots: withFallback ? [first.root, third.root] : [first.root],
    },
  };
  return { bootstrap, first, next, third };
}

function recordClick(row: ReturnType<Page['locator']>, selector: string) {
  return row.evaluate(
    (element, selector) =>
      element.addEventListener(
        'click',
        () => {
          const start = performance.now();
          window.__f0ClickAt = start;
          window.__f0FeedbackAt = undefined;
          function frame(now: number) {
            if (window.__f0ClickAt !== start) return;
            const painted = document.querySelector(selector);
            if (painted) window.__f0FeedbackAt = performance.now();
            else if (now - start < 2_000) requestAnimationFrame(frame);
          }
          requestAnimationFrame(frame);
        },
        { once: true, capture: true },
      ),
    selector,
  );
}

function nextPaint(page: Page, selector: string) {
  return page.evaluate(
    (selector) =>
      new Promise<{
        visible: boolean;
        feedbackMs: number | null;
        sampledMs: number;
      }>((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            const element = document.querySelector(selector);
            resolve({
              visible: !!element?.getClientRects().length,
              feedbackMs:
                window.__f0FeedbackAt === undefined
                  ? null
                  : window.__f0FeedbackAt - window.__f0ClickAt,
              sampledMs: performance.now() - window.__f0ClickAt,
            });
          }),
        ),
      ),
    selector,
  );
}

describe.skipIf(process.env.ALLRICE_RUN_BROWSER_INTEGRATION !== '1')(
  'F0 selection and document reads in the installed rc.2 workbench',
  () => {
    let host: Awaited<ReturnType<typeof startInstalledProfile>>;
    let browser: Browser;
    let records: NativeRoot[];
    let storage: Awaited<ReturnType<BrowserContext['storageState']>>;
    let bundle: string;
    let retainedBrandBundle: Promise<string> | undefined;
    let startupHistorySeeded = false;

    beforeAll(async () => {
      host = await startInstalledProfile(
        new URL(
          './fixtures/account-selection-directory-client.js',
          import.meta.url,
        ),
        {
          stockLayout: true,
          hostFixture: {
            source: new URL(
              './fixtures/account-workbench-host.js',
              import.meta.url,
            ),
            patch: [
              {
                id: 'composition-test-fixture',
                config: { thirdEmployee: true },
              },
              {
                id: 'agent-default-model',
                config: {
                  provider: 'account-workbench-fixture',
                  model: 'workbench-model',
                },
              },
            ],
          },
        },
      );
      const directory = join(
        host.root,
        'fixture-plugin',
        'account-workbench.json',
      );
      records = await vi.waitFor(
        async () => {
          const { roots } = JSON.parse(await readFile(directory, 'utf8')) as {
            roots: NativeRoot[];
          };
          expect(roots).toHaveLength(3);
          return roots;
        },
        { timeout: 15_000 },
      );
      bundle = await buildF0BrowserFixture();
      browser = await chromium.launch({
        executablePath:
          process.env.ALLRICE_BROWSER_EXECUTABLE ||
          process.env.ALLRICE_MANAGED_BROWSER_EXECUTABLE,
      });
      const login = await browser.newPage();
      try {
        await login.goto(host.authUrl);
        const proceed = login.getByRole('button', {
          name: /^(Continue|继续)$/,
        });
        if (await proceed.isVisible()) await proceed.click();
        storage = await login.context().storageState();
      } finally {
        await login.close();
      }
    }, 90_000);

    afterAll(async () => {
      try {
        await browser?.close();
      } finally {
        await host?.close();
      }
    });

    async function open(
      readQueue = (route: Route) =>
        route.fulfill({
          json: { tasks: [], activeLimit: 4, nextCursor: null },
        }),
      withFallback = false,
      attested = false,
      options: {
        coldDraft?: boolean;
        preferredWidth?: number;
        draftAppearance?: boolean;
        startupFailure?: string;
        retainedBrandFixture?: true;
        warmDraftReceipt?: true;
      } = {},
    ) {
      const page = await browser.newPage({
        storageState: storage,
        viewport: { width: 1440, height: 900 },
        reducedMotion: 'reduce',
      });
      const scenario = fixture(
        options.startupFailure
          ? records.map((record) =>
              record.employee === 'a'
                ? {
                    ...record,
                    nativeSessionId: record.referenceNativeSessionId,
                  }
                : record,
            )
          : records,
        withFallback,
        options.draftAppearance,
      );
      if (options.coldDraft)
        scenario.bootstrap.initial = {
          mode: 'draft',
          workspaceId: scenario.first.selection.workspaceId,
          employeeInstanceId: scenario.first.selection.employeeInstanceId,
        };
      const loginSessionId = randomUUID();
      const deniedThreads = new Set<string>();
      const historyOpens: string[] = [];
      const historyCancels = new Set<string>();
      const historyRequested = Promise.withResolvers<void>();
      const guideReads: string[] = [];
      let recovering = false;
      let historyOpened = false;
      let historyFailureReleased = false;
      let deliverLateHistory: (() => void) | undefined;
      const catalogRequested = Promise.withResolvers<void>();
      const catalogRelease = Promise.withResolvers<void>();
      let missingDelivered = false;
      const recheckRequested = Promise.withResolvers<URL>();
      try {
        const failure = options.startupFailure;
        if (failure) {
          if (failure === 'catalog-late')
            await page.route('**/api/session/list', async (route) => {
              if (!recovering) return route.fallback();
              catalogRequested.resolve();
              await catalogRelease.promise;
              await route.fallback().catch(() => {});
            });
          await page.routeWebSocket(/\/api\/remote\.mux/, (socket) => {
            // Only the reloaded document participates in the restore test.
            const restoringConnection = recovering;
            const upstream = socket.connectToServer();
            const blocked = new Set<string>();
            socket.onMessage((data) => {
              const frame = typeof data === 'string' ? JSON.parse(data) : {};
              const { streamId } = frame;
              if (
                restoringConnection &&
                frame.type === 'cancel' &&
                blocked.has(streamId)
              )
                historyCancels.add(streamId);
              if (
                restoringConnection &&
                frame.type === 'open' &&
                frame.endpoint === 'session/follow' &&
                frame.payload.args.request.address.sessionId ===
                  scenario.first.root.nativeSessionId
              ) {
                historyOpens.push(streamId);
                historyRequested.resolve();
                if (
                  !historyFailureReleased &&
                  (failure.startsWith('gateway/') ||
                    failure === 'session/not-found')
                ) {
                  missingDelivered = failure === 'session/not-found';
                  socket.send(
                    JSON.stringify({
                      type: 'error',
                      streamId,
                      error: {
                        code: failure,
                        message: 'Fixture history failure',
                        details: {},
                      },
                    }),
                  );
                  return;
                }
                if (
                  (failure === 'timeout' && historyOpens.length <= 2) ||
                  (failure === 'timeout-once' && historyOpens.length === 1)
                )
                  blocked.add(streamId);
              }
              upstream.send(data);
            });
            upstream.onMessage((data) => {
              const frame = typeof data === 'string' ? JSON.parse(data) : {};
              if (blocked.has(frame.streamId)) {
                if (frame.type === 'item')
                  deliverLateHistory ??= () => socket.send(data);
                return;
              }
              if (
                historyOpens.includes(frame.streamId) &&
                frame.type === 'item'
              )
                historyOpened = true;
              socket.send(data);
            });
          });
          page.on('request', (request) => {
            if (!recovering || historyOpened) return;
            const url = new URL(request.url());
            if (
              /\/(industry-packs|team-task-plugin|subagent-plugin)$/.test(
                url.pathname,
              ) ||
              (url.pathname.endsWith('/modules') &&
                url.searchParams.get('view') === 'vocational')
            )
              guideReads.push(url.pathname);
          });
        }
        await page.addInitScript(
          ({ styles, overlay, preferredWidth }) => {
            if (preferredWidth !== undefined)
              localStorage.setItem(
                'dsh.conversation.contentWidth',
                String(preferredWidth),
              );
            document.addEventListener(
              'DOMContentLoaded',
              () => {
                document.head.insertAdjacentHTML('beforeend', styles);
                document.body.insertAdjacentHTML('beforeend', overlay);
              },
              { once: true },
            );
          },
          {
            styles: accountWorkbenchLoading.styles,
            overlay: accountWorkbenchLoading.overlayFor(!!options.coldDraft),
            preferredWidth: options.preferredWidth,
          },
        );
        const client = options.retainedBrandFixture
          ? await (retainedBrandBundle ??= buildF0BrowserFixture(true))
          : bundle;
        await page.addInitScript({
          content: `${client}\nwindow.installF0(${JSON.stringify(scenario.bootstrap)}, ${JSON.stringify(accountFramePrefix)}, ${JSON.stringify(loginSessionId)}, ${attested}, ${Boolean(failure)});`,
        });
        const calls: Selection[] = [];
        const brandCalls: Selection[] = [];
        let revision = scenario.bootstrap.directory.revision;
        const blankRoots = new Map<string, typeof scenario.first.root>();
        const defaultSelect = async (route: Route) => {
          const { selection, operationId, draft } = route
            .request()
            .postDataJSON();
          let root = blankRoots.get(operationId ?? selection.threadId);
          let nativeDraft: AccountNativeDraftCatalog | undefined;
          if (operationId && !root) {
            const employee = [
              scenario.first,
              scenario.next,
              scenario.third,
            ].find(
              ({ selection: member }) =>
                member.employeeInstanceId === selection.employeeInstanceId,
            )!;
            const workspaceId = employee.root.nativeWorkspaceId;
            let nativeSessionId: string;
            if (options.warmDraftReceipt) {
              expect(draft).toBe(true);
              nativeDraft = accountNativeDraftCatalogSchema.parse(
                await page.evaluate(
                  (id) => window.__f0.createNativeDraftReceipt(id),
                  workspaceId,
                ),
              );
              nativeSessionId = nativeDraft.session.sessionId;
            } else {
              await page.waitForFunction(() => !!window.__f0);
              nativeSessionId = await page.evaluate(
                (id) => window.__f0.createNativeBlank(id),
                workspaceId,
              );
            }
            root = { ...employee.root, nativeSessionId, threadId: operationId };
            blankRoots.set(operationId, root);
          }
          const directory = scenario.bootstrap.directory;
          const threadId = operationId ?? selection.threadId;
          await route.fulfill({
            json: {
              threadId,
              ...(nativeDraft && { nativeDraft }),
              directory:
                root || blankRoots.size
                  ? {
                      ...directory,
                      revision: ++revision,
                      roots: [...directory.roots, ...(root ? [root] : [])],
                      workspace: {
                        ...directory.workspace,
                        sessions: [
                          ...directory.workspace.sessions,
                          ...(root
                            ? [
                                {
                                  ...directory.workspace.sessions.find(
                                    ({ employeeInstanceId }) =>
                                      employeeInstanceId ===
                                      root!.employeeInstanceId,
                                  )!,
                                  id: threadId,
                                  awaitingFirstPrompt: true,
                                  title: '新会话',
                                },
                              ]
                            : []),
                        ],
                      },
                    }
                  : directory,
            },
          });
        };
        let select = defaultSelect;
        await page.route('**' + controls + 'select', (route) => {
          calls.push(route.request().postDataJSON().selection);
          return select(route);
        });
        await page.route('**' + controls + 'retire', (route) =>
          route.fulfill({ status: 204 }),
        );
        await page.route('**' + controls + 'status', (route) =>
          route.fulfill({ json: scenario.bootstrap.directory }),
        );
        let pausedAutomation: (typeof scenario.first)['root'] | undefined;
        const taskId = randomUUID();
        await page.route('**' + controls + 'rpc', (route) => {
          const request = route.request().postDataJSON();
          if (request?.endpoint !== 'schedule/catalog') return route.fallback();
          const { rpcId } = JSON.parse(request.envelope);
          return route.fulfill({
            json: {
              type: 'server-response',
              rpcId,
              result: {
                ok: true,
                value: pausedAutomation
                  ? [
                      {
                        id: taskId,
                        target: {
                          kind: 'session',
                          sessionId: pausedAutomation.nativeSessionId,
                        },
                        involvedSessionIds: [pausedAutomation.nativeSessionId],
                        title: '暂停的验收任务',
                        prompt: '测试任务检查',
                        kind: 'rrule',
                        rrule: 'DTSTART:20280101T000000Z\nRRULE:FREQ=MINUTELY',
                        scheduledAt: '2028-01-01T00:00:00.000Z',
                        status: 'paused',
                      },
                    ]
                  : [],
              },
              scheduleDirectory: {
                employees: scenario.bootstrap.directory.workspace.employees.map(
                  ({ instanceId, currentVersion }) => ({
                    id: instanceId,
                    workspaceId: scenario.bootstrap.initial.workspaceId,
                    name: currentVersion.manifest.name,
                    available: true,
                  }),
                ),
                tasks: pausedAutomation
                  ? [
                      {
                        id: taskId,
                        sessionId: pausedAutomation.nativeSessionId,
                        employeeId: pausedAutomation.employeeInstanceId,
                        threadId: pausedAutomation.threadId,
                      },
                    ]
                  : [],
              },
            },
          });
        });
        await page.route(
          '**/panels/*/brand-media/workspace?*',
          async (route) => {
            const url = new URL(route.request().url());
            if (
              route.request().method() !== 'POST' ||
              url.searchParams.get('operation') !== 'bootstrap'
            )
              return route.fallback();
            const instanceId = url.pathname.split('/').at(-3);
            const member = [scenario.first, scenario.next].find(
              ({ selection }) =>
                selection.employeeInstanceId === instanceId &&
                selection.threadId === url.searchParams.get('threadId'),
            );
            if (!member) return route.fulfill({ status: 403 });
            brandCalls.push(member.selection);
            const directory = {
              ...scenario.bootstrap.directory,
              revision: 2,
              workspace: {
                ...scenario.bootstrap.directory.workspace,
                sessions:
                  scenario.bootstrap.directory.workspace.sessions.filter(
                    ({ id }) => !deniedThreads.has(id),
                  ),
              },
              roots: [
                ...scenario.bootstrap.directory.roots,
                scenario.next.root,
              ].filter(({ threadId }) => !deniedThreads.has(threadId)),
            };
            await page.evaluate(
              (value) => window.__f0Document.publish(value),
              directory,
            );
            const { organizationId, personId } = member.root;
            await route
              .fulfill({
                json: {
                  identity: {
                    ...member.selection,
                    organizationId,
                    personId,
                    employeeRevision: 1,
                    employeeVersionId: member.employee.currentVersion.id,
                  },
                  bindingRevision: 1,
                  context: {
                    brands: [],
                    publicationPlatforms: [],
                    truncated: false,
                  },
                  calendar: { view: 'calendar', items: [], complete: true },
                  root: member.root,
                },
              })
              .catch(() => {});
          },
        );
        const modules = (route: Route) => {
          const instanceId = new URL(route.request().url()).pathname
            .split('/')
            .at(-2);
          const member = [scenario.first, scenario.next].find(
            ({ employee }) => employee.instanceId === instanceId,
          );
          if (!member) return route.fulfill({ status: 403 });
          return route.fulfill({
            json: {
              instanceId,
              modules: [
                {
                  release: brandMediaRelease,
                  revision: 1,
                  employee: {
                    revision: 1,
                    versionId: member.employee.currentVersion.id,
                  },
                },
                {
                  release: {
                    moduleId: 'f0-fixture',
                    contractVersion: 1,
                    contentVersion: '1.0.0',
                    digest: 'sha256:' + 'a'.repeat(64),
                  },
                  revision: 1,
                },
              ],
            },
          });
        };
        await page.route('**/panels/*/modules?*', modules);
        for (const { employee } of [scenario.first, scenario.next]) {
          await page.route(
            '**/employee-instances/' + employee.instanceId + '/content?*',
            (route) => {
              const details = employeeDetailsFixture();
              details.profile.instanceId = employee.instanceId;
              details.profile.name = employee.currentVersion.manifest.name;
              details.content.instanceId = employee.instanceId;
              details.content.employeeId = employee.employeeId;
              return route.fulfill({ json: details });
            },
          );
        }
        const { organizationId, workspaceId, viewerId } =
          scenario.bootstrap.directory.workspace;
        const brandEntry = (instanceId: string) => ({
          descriptor: {
            id: brandMediaRelease.moduleId,
            displayName: '品牌自媒体',
          },
          enabled: true,
          available: true,
          binding: {
            instanceId,
            workspaceId,
            organizationId,
            ownerId: viewerId,
            release: brandMediaRelease,
            revision: 1,
            enabledAt: '2026-12-04T00:00:00.000Z',
            revokedAt: null,
          },
        });
        await page.route('**/employee-instances/*/modules?*', (route) => {
          const url = new URL(route.request().url());
          if (url.searchParams.get('view') === 'vocational')
            return route.fulfill({
              json: {
                bindings: url.searchParams.getAll('employeeId').map((id) => ({
                  instanceId: id,
                  entry: brandEntry(id),
                })),
              },
            });
          const instanceId = url.pathname.split('/').at(-2)!;
          return route.fulfill({ json: { modules: [brandEntry(instanceId)] } });
        });
        await page.route(/\/subagent-plugin\?/, (route) =>
          route.fulfill({
            json: { installed: false, revision: 1, enabledEmployeeIds: [] },
          }),
        );
        await page.route('**/api/v1/me/industry-packs?*', (route) =>
          route.fulfill({
            json: { organizationId, workspaceId, viewerId, packs: [] },
          }),
        );
        await page.route('**/api/v1/me/native-task-queue?*', readQueue);
        if (options.startupFailure === 'session/not-found')
          await page.route(
            (url) =>
              url.pathname === '/' &&
              url.searchParams.get('threadId') ===
                scenario.first.selection.threadId,
            (route) => {
              if (!missingDelivered) return route.fallback();
              recheckRequested.resolve(new URL(route.request().url()));
              // A no-content navigation leaves the retired document observable.
              return route.fulfill({ status: 204 });
            },
          );
        await page.goto(host.origin);
        if (options.coldDraft)
          await (async () => {
            await expect
              .poll(() => blankRoots.size, { timeout: 7_000 })
              .toBe(1);
            const [draft] = blankRoots.values();
            await page.waitForFunction(
              (thread) => window.__f0?.selection().thread === thread,
              draft!.threadId,
            );
            await nativeConversation(page)
              .and(
                page.locator(
                  `[data-conversation-session="${draft!.nativeSessionId}"]`,
                ),
              )
              .waitFor();
          })().catch(async (cause) => {
            throw Error(
              JSON.stringify({
                calls,
                native: await page.evaluate(() => window.__f0?.selection()),
                ui: (await page.locator('body').ariaSnapshot()).slice(0, 4700),
              }),
              { cause },
            );
          });
        else {
          await page.waitForFunction(
            (threadId) =>
              window.__f0 && window.__f0.selection().thread === threadId,
            scenario.first.selection.threadId,
          );
          if (failure) {
            const { root } = scenario.first;
            if (!startupHistorySeeded) {
              const text = '上次已打开的会话';
              expect(
                await page.evaluate(
                  ({ id, text }) => window.__f0.promptNative(id, text),
                  { id: root.nativeSessionId, text },
                ),
              ).toMatchObject({ ok: true });
              await page.getByText(text, { exact: true }).waitFor();
              startupHistorySeeded = true;
            }
            await page.evaluate(
              (entry) =>
                history.replaceState({ allriceOpenedThread: entry }, ''),
              JSON.stringify([
                loginSessionId,
                root.workspaceId,
                root.employeeInstanceId,
                root.threadId,
              ]),
            );
            const onReload = (frame: Frame) => {
              if (frame === page.mainFrame()) recovering = true;
            };
            page.on('framenavigated', onReload);
            try {
              await page.reload({ waitUntil: 'commit' });
            } finally {
              page.off('framenavigated', onReload);
            }
            await page.waitForFunction(() => window.__f0Document?.restoring());
          }
        }
        return {
          page,
          ...scenario,
          calls,
          denyThread: (id: string) => deniedThreads.add(id),
          loginSessionId,
          brandCalls,
          guideReads,
          historyOpens,
          historyCancels,
          lateHistory: () => deliverLateHistory,
          historyRequested: historyRequested.promise,
          releaseHistoryFailure: () => {
            historyFailureReleased = true;
          },
          catalogRequested: catalogRequested.promise,
          releaseCatalog: () => catalogRelease.resolve(),
          recheckRequested: recheckRequested.promise,
          defaultSelect,
          blankRoots,
          async pauseAutomation(
            root: NonNullable<typeof pausedAutomation>,
            refresh = true,
          ) {
            pausedAutomation = root;
            if (!refresh) return;
            await page.evaluate(() => window.__f0.refreshSchedules());
            await page.waitForFunction(
              (id) =>
                Reflect.get(
                  document,
                  Symbol.for('allrice.d-entry.schedule-directory'),
                )?.catalog?.records.some(
                  (record: { id: string; status: string }) =>
                    record.id === id && record.status === 'paused',
                ),
              taskId,
            );
          },
          interceptSelect(handler: typeof select) {
            select = handler;
          },
        };
      } catch (error) {
        await page.close();
        throw error;
      }
    }

    it.each([
      { failure: 'timeout-once', attempts: 2, result: 'open' },
      { failure: 'timeout', attempts: 2, result: 'retry' },
      { failure: 'gateway/internal', attempts: 1, result: 'retry' },
      { failure: 'gateway/unauthorized', attempts: 1, result: 'denied' },
      { failure: 'gateway/forbidden', attempts: 1, result: 'denied' },
      { failure: 'session/not-found', attempts: 1, result: 'recheck' },
    ])(
      'handles $failure when restoring an admitted startup thread',
      { timeout: 40_000 },
      async ({ failure, attempts, result }) => {
        const {
          page,
          calls,
          first,
          recheckRequested,
          interceptSelect,
          guideReads,
          historyOpens,
          historyCancels,
          lateHistory,
          historyRequested,
          releaseHistoryFailure,
        } = await open(undefined, result === 'denied', false, {
          startupFailure: failure,
        });
        const editor = page.locator(
          `[data-conversation-content][data-conversation-session="${first.root.nativeSessionId}"] [data-composer-input][contenteditable="true"]`,
        );
        try {
          if (failure.startsWith('timeout')) {
            await waitForAccountFixture(
              'opening session/follow',
              historyRequested,
              12_000,
            );
            await page.waitForFunction(
              (id) => window.__f0?.retainedBy(id).mainView === 1,
              first.root.nativeSessionId,
              { timeout: 6_000 },
            );
            expect(
              await page.evaluate(() => window.__f0.selection().thread),
            ).toBeUndefined();
            expect(
              await page.getByText('上次已打开的会话', { exact: true }).count(),
            ).toBe(0);
          }
          if (result === 'open') {
            await editor.waitFor({ timeout: 10_000 });
            expect(
              await page.getByText('暂时无法打开会话', { exact: true }).count(),
            ).toBe(0);
            expect(guideReads).toEqual([]);
            expect(lateHistory()).toBeDefined();
            lateHistory()!();
            await expect
              .poll(() =>
                page.evaluate(
                  (id) => window.__f0.retainedBy(id).allriceAccountOpening ?? 0,
                  first.root.nativeSessionId,
                ),
              )
              .toBe(0);
            expect(await editor.isEditable()).toBe(true);
          } else if (result === 'denied') {
            await page
              .getByText('当前会话不可用', { exact: true })
              .waitFor({ timeout: 7_000 });
            expect(await editor.count()).toBe(0);
            await expect
              .poll(() =>
                page.evaluate(
                  (id) => window.__f0.retainCount(id),
                  first.root.nativeSessionId,
                ),
              )
              .toBe(0);
            expect(
              await page.evaluate(
                ({ root, threadId }) => ({
                  row: window.__f0Document.currentTitle(threadId),
                  authority: window.__f0Document.hasConfirmedSelection(root),
                }),
                { root: first.root, threadId: first.root.threadId },
              ),
            ).toEqual({ row: undefined, authority: false });
            interceptSelect((route) => route.fulfill({ status: 403 }));
            await page.evaluate(
              (detail) =>
                window.dispatchEvent(
                  new CustomEvent('allrice-account-navigate', { detail }),
                ),
              first.selection,
            );
            await expect.poll(() => calls).toEqual([first.selection]);
          } else if (result === 'retry') {
            await page
              .getByRole('button', { name: '重试', exact: true })
              .waitFor({ timeout: 16_000 });
            expect(await editor.count()).toBe(0);
          } else {
            const recheck = await waitForAccountFixture(
              'exact server recheck after session/not-found',
              recheckRequested,
              12_000,
            );
            expect(Object.fromEntries(recheck.searchParams)).toEqual(
              first.selection,
            );
            expect(
              await page.evaluate(() => window.__f0Document.hasAuthority()),
            ).toBe(false);
            expect(
              await page.getByText('上次已打开的会话', { exact: true }).count(),
            ).toBe(0);
            expect(
              await page.evaluate(() => window.__f0.selection().thread),
            ).toBeUndefined();
          }
          expect(historyOpens).toHaveLength(attempts);
          expect(new Set(historyOpens).size).toBe(attempts);
          if (failure.startsWith('timeout'))
            expect([...historyCancels]).toEqual(
              historyOpens.slice(0, failure === 'timeout' ? 2 : 1),
            );
          if (result !== 'denied') expect(calls).toEqual([]);
          if (failure === 'timeout' || failure === 'gateway/internal') {
            releaseHistoryFailure();
            await page
              .getByRole('button', { name: '重试', exact: true })
              .click();
            await editor.waitFor();
            await page.getByText('上次已打开的会话', { exact: true }).waitFor();
            expect(historyOpens).toHaveLength(attempts + 1);
            expect(new Set(historyOpens).size).toBe(attempts + 1);
          }
        } finally {
          await page.close();
        }
      },
    );

    it('keeps a newer plugin preflight when the startup catalog arrives late', async () => {
      const {
        page,
        first,
        next,
        brandCalls,
        catalogRequested,
        releaseCatalog,
        historyOpens,
      } = await open(undefined, false, false, {
        startupFailure: 'catalog-late',
        retainedBrandFixture: true,
      });
      try {
        await waitForAccountFixture(
          'initial session catalog call',
          catalogRequested,
          12_000,
        );
        await page.waitForFunction(
          () => typeof window.__f0?.catalogHas === 'function',
          undefined,
          { timeout: 7_000 },
        );
        const startupAddress = page.url();
        expect(
          await page.evaluate(
            (id) => window.__f0.catalogHas(id),
            first.root.nativeSessionId,
          ),
        ).toBe(false);
        await openSidebarEmployeeDetails(page, name.b);
        const brand = page
          .getByRole('dialog', {
            name: name.b + '员工详情',
            exact: true,
          })
          .getByRole('button', { name: '品牌自媒体', exact: true });
        await brand.waitFor({ timeout: 7_000 });
        const inventory = await observeBrandInventory(
          brand,
          '/api/v1/employee-instances/' + next.employee.instanceId + '/modules',
        );
        const grant = await inventory.hold('opening');
        try {
          await brand.click();
          await waitForAccountFixture(
            'newer plugin preflight',
            grant.requested,
          );
          releaseCatalog();
          await page.waitForFunction(
            (id) => window.__f0.catalogHas(id),
            first.root.nativeSessionId,
            { timeout: 7_000 },
          );
          expect(
            await page.evaluate(() => window.__f0.selection().thread),
          ).toBeUndefined();
          expect(page.url()).toBe(startupAddress);
          await grant.release();
          await expect
            .poll(() => brandCalls, { timeout: 7_000 })
            .toEqual([next.selection]);
          await page.waitForFunction(
            (thread) => window.__f0.selection().thread === thread,
            next.root.threadId,
            { timeout: 7_000 },
          );
          expect(historyOpens.length).toBeLessThanOrEqual(1);
        } finally {
          await grant.release();
          await inventory.close();
        }
      } finally {
        releaseCatalog();
        await page.close();
      }
    }, 30_000);

    it.each([undefined, 1400])(
      'aligns a cold draft with the native composer through resize and sidebar drag (preferred width %s)',
      { timeout: 40_000 },
      async (preferredWidth) => {
        const { page, first, calls } = await open(undefined, false, false, {
          coldDraft: true,
          preferredWidth,
        });
        const local = nativeConversation(page);
        const draftCard = local.locator('[data-composer-card]');
        const nativeCard = page.locator(
          `[data-conversation-content][data-conversation-session="${first.root.nativeSessionId}"] [data-composer-card]`,
        );
        const placeholder = '发消息或创建任务, / 调用指令, @ 文件或员工';
        const horizontal = (card: ReturnType<Page['locator']>) =>
          card.evaluate(async (node) => {
            await new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            );
            const { left, width, right } = node.getBoundingClientRect();
            return { left, width, right };
          });
        const expectAligned = async (
          actual: ReturnType<Page['locator']>,
          expected: Awaited<ReturnType<typeof horizontal>>,
        ) =>
          expect
            .poll(async () => {
              const { left, width, right } = await horizontal(actual);
              return Math.max(
                Math.abs(left - expected.left),
                Math.abs(width - expected.width),
                Math.abs(right - expected.right),
              );
            })
            .toBeLessThanOrEqual(1);
        const setWidth = async (width: number) => {
          await page.setViewportSize({ width, height: 860 });
          if (width === 390)
            await page
              .getByRole('button', { name: '展开侧边栏', exact: true })
              .waitFor();
          else await page.locator('[data-side="sidebar"]').waitFor();
        };
        const resizeSidebar = async (delta: number) => {
          const handle = page.locator('[data-side="sidebar"]');
          const box = await handle.boundingBox();
          if (!box) throw Error('Sidebar resize handle is unavailable');
          const x = box.x + box.width / 2;
          const y = box.y + box.height / 2;
          const before = await page
            .locator('#chat-sidebar')
            .evaluate((node) => node.getBoundingClientRect().width);
          await page.mouse.move(x, y);
          await page.mouse.down();
          await page.mouse.move(x + delta, y, { steps: 5 });
          await page.mouse.up();
          await expect
            .poll(() =>
              page
                .locator('#chat-sidebar')
                .evaluate((node) => node.getBoundingClientRect().width),
            )
            .toBeCloseTo(before + delta, 0);
        };
        try {
          expect(await nativeCard.count()).toBe(0);
          expect(
            await local.getByRole('textbox').getAttribute('data-placeholder'),
          ).toBe(placeholder);
          expect(calls).toEqual([
            {
              workspaceId: first.root.workspaceId,
              employeeInstanceId: first.root.employeeInstanceId,
            },
          ]);

          await setWidth(1700);
          const wide = await horizontal(draftCard);
          await resizeSidebar(80);
          const dragged = await horizontal(draftCard);
          await setWidth(1100);
          const compact = await horizontal(draftCard);
          await setWidth(390);
          const mobile = await horizontal(draftCard);

          await setWidth(1700);
          const sidebar = page.locator('#chat-sidebar');
          const row = sidebar.locator(
            `[data-row-key="session:${first.root.threadId}"]`,
          );
          if (!(await row.isVisible()))
            await sidebar.getByText(name.a, { exact: true }).click();
          await row.click();
          await nativeCard.waitFor();
          await expect
            .poll(() =>
              nativeCard
                .locator('[data-composer-input]')
                .getAttribute('data-placeholder'),
            )
            .toBe(placeholder);
          await expectAligned(nativeCard, dragged);
          await resizeSidebar(-80);
          await expectAligned(nativeCard, wide);
          await resizeSidebar(80);
          await setWidth(1100);
          await expectAligned(nativeCard, compact);
          await setWidth(390);
          await expectAligned(nativeCard, mobile);

          // Warm drafts also grow back from the persisted preference, even
          // when the source conversation was clamped by a narrow column.
          await setWidth(1100);
          await sidebar
            .getByRole('button', {
              name: '和 ' + name.a + ' 开新会话',
              exact: true,
            })
            .press('Enter');
          await draftCard.waitFor();
          await setWidth(1700);
          await expectAligned(draftCard, dragged);
        } finally {
          await page.close();
        }
      },
    );

    it('changes the native Send accent with the selected employee while keeping empty history hidden', async () => {
      const { page, blankRoots } = await open(undefined, true, false, {
        coldDraft: true,
        draftAppearance: true,
      });
      try {
        const draft = nativeConversation(page);
        const sidebar = page.locator('#chat-sidebar');
        const editor = draft.getByRole('textbox');
        const send = draft.getByRole('button', { name: '发送消息' });
        const toggle = draft.getByRole('switch', {
          name: '当前会话的团队任务',
        });
        const choices = [
          ['小蓝哥', 'blue'],
          ['小红妹', 'coral'],
          ['小明哥', 'blue'],
          ['小红妹', 'coral'],
          ['小蓝哥', 'blue'],
        ] as const;
        for (const [index, [employeeName, color]] of choices.entries()) {
          await sidebar
            .getByRole('button', {
              name: '和 ' + employeeName + ' 开新会话',
              exact: true,
            })
            .press('Enter');
          await editor.fill('草稿主题色');
          expect(await toggle.count()).toBe(0);
          const expected = await send.evaluate((node, accent) => {
            const canvas = document.createElement('canvas');
            const painter = canvas.getContext('2d')!;
            painter.fillStyle = `color-mix(in srgb, ${accent} 54%, black)`;
            painter.fillRect(0, 0, 1, 1);
            return Array.from(painter.getImageData(0, 0, 1, 1).data);
          }, employeeColorPalette[color].value);
          const applied = (control: ReturnType<Page['locator']>) =>
            control.evaluate((node) => {
              const canvas = document.createElement('canvas');
              const painter = canvas.getContext('2d')!;
              painter.fillStyle = getComputedStyle(node).backgroundColor;
              painter.fillRect(0, 0, 1, 1);
              return Array.from(painter.getImageData(0, 0, 1, 1).data);
            });
          await expect.poll(() => applied(send)).toEqual(expected);
          await expect.poll(() => blankRoots.size).toBe(Math.min(index + 1, 3));
          expect(
            await page.locator('[data-allrice-session-draft]').count(),
          ).toBe(0);
        }
      } finally {
        await page.close();
      }
    }, 30_000);

    it('retries a scoped task queue read in place without moving or clearing the rc.2 draft', async () => {
      const receipt = Promise.withResolvers<void>();
      const recoveredReads: Route[] = [];
      let recover = false;
      const { page, first, loginSessionId } = await open(async (route) => {
        if (!recover) return route.fulfill({ status: 503 });
        recoveredReads.push(route);
        await receipt.promise;
        await route.fulfill({
          json: { tasks: [], activeLimit: 4, nextCursor: null },
        });
      });
      try {
        // The installed rc.2 fixture does not load the account entry's composer layout.
        await page.addStyleTag({
          content: await readFile(
            new URL('../src/employee-new-session-layout.css', import.meta.url),
            'utf8',
          ),
        });
        const card = page.locator(
          `[data-conversation-session="${first.root.nativeSessionId}"] [data-composer-card]`,
        );
        const editor = card.locator(
          '[data-composer-input][contenteditable="true"]',
        );
        const draft = '继续保留这条草稿';
        await editor.fill(draft);
        const queue = page.getByRole('group', {
          name: '任务队列',
          exact: true,
        });
        const failure = queue.getByRole('status');
        await failure.getByText('任务队列读取失败', { exact: true }).waitFor();
        const artifacts = await createBrowserArtifacts();
        console.info('Task queue notice Chromium evidence:', artifacts);
        for (const width of [1440, 390]) {
          await page.setViewportSize({
            width,
            height: width === 1440 ? 900 : 844,
          });
          for (const theme of ['light', 'dark'] as const) {
            await page.evaluate((mode) => window.__f0.theme(mode), theme);
            await page.waitForFunction(
              (dark) =>
                document.body.hasAttribute('data-ds-dark-theme') === dark,
              theme === 'dark',
            );
            const notice = (await failure.boundingBox())!;
            const composer = (await card.boundingBox())!;
            expect(Math.abs(notice.x - composer.x)).toBeLessThanOrEqual(1);
            const gap = composer.y - notice.y - notice.height;
            expect(gap).toBeGreaterThan(0);
            expect(gap).toBeLessThanOrEqual(16);
            expect(
              await failure.evaluate((node) => getComputedStyle(node).fontSize),
            ).toBe('13px');
            await page.screenshot({
              path: join(artifacts, `queue-notice-${width}-${theme}.png`),
              animations: 'disabled',
            });
          }
        }
        const before = (await card.boundingBox())!;
        const retry = queue.getByRole('button', { name: '重试', exact: true });
        recover = true;
        await retry.press('Enter');
        await failure.getByText('正在读取任务队列…', { exact: true }).waitFor();
        expect(await retry.isDisabled()).toBe(true);
        await page.keyboard.press('Enter');
        await expect.poll(() => recoveredReads.length).toBe(1);
        const request = recoveredReads[0]!.request();
        expect(request.method()).toBe('GET');
        expect(new URL(request.url()).searchParams.get('threadId')).toBe(
          first.root.threadId,
        );
        expect(request.headers()['x-allrice-expected-viewer-id']).toBe(
          first.root.personId,
        );
        expect(request.headers()['x-allrice-expected-session-id']).toBe(
          loginSessionId,
        );
        receipt.resolve();
        await queue.waitFor({ state: 'detached' });
        expect((await card.boundingBox())!.y).toBe(before.y);
        expect(await editor.innerText()).toBe(draft);
        expect(await editor.isEditable()).toBe(true);
      } finally {
        receipt.resolve();
        await page.close();
      }
    }, 25_000);

    it.each([401, 403])(
      'resolves a task queue authority failure in the originating login (%s)',
      async (status) => {
        let reject = false;
        const { page, loginSessionId } = await open((route) =>
          route.fulfill({ status: reject ? status : 503 }),
        );
        try {
          const current = crypto.randomUUID();
          const keys = [loginSessionId, current].map(
            (id) => 'allrice:d-entry:conversation:v1:' + id + '/queue-test',
          );
          await page.evaluate((draftKeys) => {
            for (const key of draftKeys) sessionStorage.setItem(key, 'draft');
          }, keys);
          const queue = page.getByRole('group', {
            name: '任务队列',
            exact: true,
          });
          await queue.getByText('任务队列读取失败', { exact: true }).waitFor();
          reject = true;
          await queue
            .getByRole('button', { name: '重试', exact: true })
            .click();
          if (status === 401) {
            await expect
              .poll(() =>
                page.evaluate(
                  () => window.__ALLRICE_ACCOUNT_WORKBENCH__?.signal.reason,
                ),
              )
              .toBe('sign-in');
          } else {
            await queue
              .getByText('登录或权限已变化，请刷新工作台。', { exact: true })
              .waitFor();
            expect(
              await page.evaluate(() => window.__f0Document.hasAuthority()),
            ).toBe(true);
          }
          await expect
            .poll(() =>
              page.evaluate(
                (draftKeys) =>
                  draftKeys.map((key) => sessionStorage.getItem(key)),
                keys,
              ),
            )
            .toEqual([status === 401 ? null : 'draft', 'draft']);
        } finally {
          await page.close();
        }
      },
      20_000,
    );

    it(
      'keeps the confirmed session and paints the plugin shell before held receipts',
      { timeout: 50_000 },
      async () => {
        const { page, bootstrap, first, next, calls, interceptSelect } =
          await open(undefined, false, false, { retainedBrandFixture: true });
        const held = Promise.withResolvers<void>();
        const requested = Promise.withResolvers<void>();
        const directory: AccountDirectory = {
          ...bootstrap.directory,
          revision: 3,
          roots: [first.root, next.root],
          workspace: {
            ...bootstrap.directory.workspace,
            sessions: bootstrap.directory.workspace.sessions.map((entry) =>
              entry.id === first.session.id
                ? { ...entry, title: '已更新的工作计划' }
                : entry,
            ),
          },
        };
        try {
          interceptSelect(async (route) => {
            const threadId = calls.at(-1)!.threadId;
            if (threadId === next.root.threadId) {
              requested.resolve();
              await held.promise;
              await route
                .fulfill({
                  json: {
                    threadId,
                    directory: {
                      ...bootstrap.directory,
                      revision: 2,
                      roots: directory.roots,
                    },
                  },
                })
                .catch(() => {});
            } else {
              await route.fulfill({ json: { threadId, directory } });
            }
          });
          const sidebar = page.locator('#chat-sidebar');
          const group = sidebar.getByRole('region', {
            name: name.b,
            exact: true,
          });
          await group.getByText(name.b, { exact: true }).click();
          const nextRow = group
            .getByRole('treeitem')
            .filter({ hasText: title.b });
          const firstRow = sidebar.locator(
            `[data-row-key="session:${first.root.threadId}"]`,
          );
          const blockedComposer = `[data-conversation-session="${first.root.nativeSessionId}"] [data-composer-input][aria-disabled="true"]`;
          await recordClick(nextRow, blockedComposer);
          await nextRow.click();
          await requested.promise;
          const selection = await nextPaint(page, blockedComposer);
          expect(await firstRow.getAttribute('aria-selected')).toBe('true');
          expect(await nextRow.getAttribute('aria-selected')).toBe('false');
          expect(await page.getByText(title.b, { exact: true }).count()).toBe(
            1,
          );
          expect(
            await page
              .locator('[data-chat-flow]')
              .getByText('载入历史…', { exact: true })
              .count(),
          ).toBe(0);
          expect(
            await page.evaluate(() => window.__f0.selection().thread),
          ).toBe(first.root.threadId);
          await firstRow.click();
          await vi.waitFor(() =>
            expect(calls.at(-1)?.threadId).toBe(first.root.threadId),
          );
          await page.evaluate(
            (snapshot) => window.__f0Document.publish(snapshot),
            directory,
          );
          held.resolve();
          await page.evaluate(
            (snapshot) => window.__f0Document.publish(snapshot),
            {
              ...bootstrap.directory,
              revision: 2,
            },
          );
          expect(new URL(page.url()).searchParams.get('threadId')).toBe(
            first.root.threadId,
          );
          expect(
            await page.evaluate(
              (threadId) => window.__f0Document.currentTitle(threadId),
              first.root.threadId,
            ),
          ).toBe('已更新的工作计划');

          const detail = page.getByRole('dialog', {
            name: name.a + '员工详情',
            exact: true,
          });
          await openSidebarEmployeeDetails(page, name.a);
          const brand = detail.getByRole('button', {
            name: '品牌自媒体',
            exact: true,
          });
          await brand
            .waitFor({ timeout: 7_000 })
            .catch(async (cause: unknown) => {
              throw Error(await page.locator('body').ariaSnapshot(), { cause });
            });
          const selectCount = calls.length;
          const grantRequested = Promise.withResolvers<void>();
          const grant = Promise.withResolvers<void>();
          await page.route(
            (url) =>
              url.pathname.endsWith('/modules') &&
              url.searchParams.get('threadId') === first.root.threadId,
            async (route) => {
              grantRequested.resolve();
              await grant.promise;
              await route.fulfill({ status: 403 }).catch(() => {});
            },
          );
          try {
            await recordClick(brand, pendingPlugin);
            await brand.click();
            await grantRequested.promise;
            const shell = await nextPaint(page, pendingPlugin);
            const sample = {
              selection: {
                composerBlocked: selection.visible,
                feedbackMs: selection.feedbackMs,
                sampledMs: selection.sampledMs,
              },
              shell,
              focusedEmployeeSelects: calls.length - selectCount,
              browser: browser.version(),
            };
            const artifacts = await createBrowserArtifacts();
            await writeFile(
              join(artifacts, 'f0-timing.json'),
              JSON.stringify(sample, null, 2),
            );
            console.info(
              'F0 Chromium timing',
              JSON.stringify(sample),
              artifacts,
            );
            expect(sample.selection.composerBlocked).toBe(true);
            expect(sample.focusedEmployeeSelects).toBe(0);
            expect(shell.visible).toBe(true);
            await detail.waitFor({ state: 'hidden' });
            expect(
              await page
                .locator(pendingPlugin)
                .evaluate((element) => !!element.closest('[role="dialog"]')),
            ).toBe(false);
            expect(
              await page.locator('[data-employee-brand-media]').count(),
            ).toBe(0);
          } finally {
            grant.resolve();
          }
          await page.locator(pendingPlugin).waitFor({ state: 'detached' });
          await page
            .getByText('暂时无法打开品牌自媒体，请重试。', { exact: true })
            .waitFor();
          expect(
            await page.evaluate(() => window.__f0.selection().thread),
          ).toBe(first.root.threadId);
        } finally {
          held.resolve();
          await page.close();
        }
      },
    );

    it('restores the prior draft and focus after consecutive unconfirmed selections', async () => {
      const { page, bootstrap, first, next, third, calls, interceptSelect } =
        await open();
      const requestedB = Promise.withResolvers<void>();
      const requestedC = Promise.withResolvers<void>();
      const releaseB = Promise.withResolvers<void>();
      const settledB = Promise.withResolvers<void>();
      const releaseC = Promise.withResolvers<void>();
      const requests: number[] = [];
      let denyC = true;
      let forwarded = 0;
      try {
        await page.route('**/api/v1/d-entry/account/rpc', (route) => {
          if (route.request().postDataJSON().endpoint !== 'session/prompt')
            return route.fallback();
          forwarded++;
          return route.fulfill({ status: 500 });
        });
        await page.route('**/api/session/prompt', async (route) => {
          const status = await page.evaluate(
            (body) => window.__f0Document.prompt(body),
            route.request().postData()!,
          );
          requests.push(status);
          await route.fulfill({ status });
        });
        interceptSelect(async (route) => {
          const threadId = calls.at(-1)!.threadId;
          if (threadId === next.root.threadId) {
            requestedB.resolve();
            await releaseB.promise;
          }
          if (threadId === third.root.threadId && denyC) {
            requestedC.resolve();
            await releaseC.promise;
            return route.fulfill({ status: 403 });
          }
          await route
            .fulfill({
              json: {
                threadId,
                directory: {
                  ...bootstrap.directory,
                  revision: threadId === third.root.threadId ? 3 : 2,
                  roots:
                    threadId === first.root.threadId
                      ? [first.root]
                      : [first.root, next.root, third.root],
                },
              },
            })
            .catch(() => {});
          if (threadId === next.root.threadId) settledB.resolve();
        });
        const sidebar = page.locator('#chat-sidebar');
        const row = (id: string) =>
          sidebar.locator(`[data-row-key="session:${id}"]`);
        const selected = (id: string) =>
          row(id).and(page.locator('[aria-selected="true"]'));
        const loading = page
          .locator('[data-chat-flow]')
          .getByText('载入历史…', { exact: true });
        const current = row(first.root.threadId);
        const originalConversation = page.locator(
          `[data-conversation-session="${first.root.nativeSessionId}"]`,
        );
        const editor = originalConversation.locator('[data-composer-input]');
        const draft = '切换时保留这条未发送的草稿';
        await editor.fill(draft);
        await originalConversation.locator('input[type="file"]').setInputFiles({
          name: 'cold.png',
          mimeType: 'image/png',
          buffer: Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1v8AAAAASUVORK5CYII=',
            'base64',
          ),
        });
        await originalConversation
          .getByRole('button', { name: '移除图片 cold.png' })
          .waitFor();
        await page.evaluate(() => {
          const read = FileReader.prototype.readAsDataURL;
          FileReader.prototype.readAsDataURL = function (file) {
            if (file instanceof File && file.name === 'cold.png') {
              document.documentElement.dataset.coldImageEncoding = 'started';
              window.addEventListener(
                'release-test-image-encoding',
                () => {
                  read.call(this, file);
                },
                { once: true },
              );
            } else read.call(this, file);
          };
        });
        for (const employee of [name.b, name.c]) {
          const group = sidebar.getByRole('region', {
            name: employee,
            exact: true,
          });
          await group.getByText(employee, { exact: true }).click();
        }
        await row(next.root.threadId).click();
        await requestedB.promise;
        expect(await current.getAttribute('aria-selected')).toBe('true');
        expect(await selected(next.root.threadId).count()).toBe(0);
        expect(await page.getByText(title.b, { exact: true }).count()).toBe(1);
        expect(await loading.count()).toBe(0);
        await row(third.root.threadId).click();
        await requestedC.promise;
        expect(await selected(third.root.threadId).count()).toBe(0);
        expect(await page.getByText(title.c, { exact: true }).count()).toBe(1);
        expect(await loading.count()).toBe(0);
        expect(await selected(next.root.threadId).count()).toBe(0);
        expect(await current.getAttribute('aria-selected')).toBe('true');
        await page.mouse.move(700, 60);
        const artifacts = await createBrowserArtifacts();
        console.info('Unconfirmed selection Chromium evidence:', artifacts);
        for (const theme of ['light', 'dark'] as const) {
          await page.evaluate((mode) => window.__f0.theme(mode), theme);
          await page.waitForFunction(
            (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
            theme === 'dark',
          );
          await page.screenshot({
            path: join(
              artifacts,
              'unconfirmed-selection-1440-' + theme + '.png',
            ),
            animations: 'disabled',
          });
        }
        expect(await editor.getAttribute('aria-disabled')).toBe('true');
        expect(await editor.getAttribute('contenteditable')).toBe('false');
        await editor.dispatchEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        });
        expect(requests).toEqual([]);
        expect(forwarded).toBe(0);
        await row(third.root.threadId).focus();
        releaseC.resolve();
        await sidebar.getByText('当前会话不可用', { exact: true }).waitFor();
        await expect
          .poll(() =>
            editor.evaluate((element) => element === document.activeElement),
          )
          .toBe(true);
        await page.evaluate(() =>
          window.dispatchEvent(new Event('release-test-image-encoding')),
        );
        expect(
          await page.locator('html').getAttribute('data-cold-image-encoding'),
        ).toBeNull();
        expect(requests).toEqual([]);
        expect(forwarded).toBe(0);
        expect(await editor.innerText()).toBe(draft);
        await originalConversation
          .getByRole('button', { name: '移除图片 cold.png' })
          .waitFor();
        expect(await current.getAttribute('aria-selected')).toBe('true');
        expect(await selected(third.root.threadId).count()).toBe(0);
        await loading.waitFor({ state: 'hidden' });
        denyC = false;
        await row(third.root.threadId).press('Enter');
        await expect
          .poll(() => page.evaluate(() => window.__f0.selection().thread))
          .toBe(third.root.threadId);
        await loading.waitFor({ state: 'hidden' });
        releaseB.resolve();
        await settledB.promise;
        expect(await selected(third.root.threadId).count()).toBe(1);
        expect(await page.evaluate(() => window.__f0.selection().thread)).toBe(
          third.root.threadId,
        );
      } finally {
        releaseB.resolve();
        releaseC.resolve();
        await page.close();
      }
    }, 40_000);

    it('saves the local composer after a directory withdrawal followed by a carrier denial', async () => {
      const { page, bootstrap, first } = await open();
      const { employeeInstanceId, threadId, nativeSessionId } = first.root;
      const composer = page.locator(
        `[data-conversation-session="${nativeSessionId}"]`,
      );
      const editor = composer.locator('[data-composer-input]');
      const draft = '目录撤回前还未发送的草稿';
      const image = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1v8AAAAASUVORK5CYII=',
        'base64',
      );
      try {
        await editor.fill(draft);
        await composer.locator('input[type="file"]').setInputFiles({
          name: 'draft.png',
          mimeType: 'image/png',
          buffer: image,
        });
        await composer
          .getByRole('button', { name: '移除图片 draft.png' })
          .waitFor();
        const { directory } = bootstrap;
        const checkpoint = JSON.stringify({ text: draft });
        const nativeKey = await page.evaluate(
          ({ scope, version, checkpoint }) => {
            const login = window.__ALLRICE_ACCOUNT_WORKBENCH__?.loginSessionId;
            if (!login || !version) throw Error('Missing draft identity');
            const key =
              'allrice:d-entry:conversation:v1:' +
              [
                login,
                scope.organizationId,
                scope.personId,
                scope.workspaceId,
                scope.employeeInstanceId,
                scope.threadId,
                version,
                'editor-checkpoint',
              ].join('/');
            sessionStorage.setItem(key, checkpoint);
            return key;
          },
          {
            scope: first.root,
            version: directory.workspace.employees.find(
              (employee) => employee.instanceId === employeeInstanceId,
            )?.currentVersion.id,
            checkpoint,
          },
        );
        await page.evaluate((next) => window.__f0Document.publish(next), {
          ...directory,
          revision: directory.revision + 1,
          roots: directory.roots.filter((root) => root.threadId !== threadId),
          workspace: {
            ...directory.workspace,
            employees: directory.workspace.employees.filter(
              (employee) => employee.instanceId !== employeeInstanceId,
            ),
            sessions: directory.workspace.sessions.filter(
              (row) => row.id !== threadId,
            ),
          },
        });
        await editor.waitFor({ state: 'hidden' });
        expect(
          await page.evaluate(() => window.__f0Document.hasAuthority()),
        ).toBe(true);
        expect(
          await page.evaluate((key) => sessionStorage.getItem(key), nativeKey),
        ).toBe(checkpoint);
        await page.evaluate(() => window.__f0Document.withdraw('revoked'));
        await expect
          .poll(
            () =>
              page.evaluate(() => {
                if (!sessionStorage.getItem('allrice:account-draft-handoff:v2'))
                  return;
                return new Promise<unknown>((resolve, reject) => {
                  const open = indexedDB.open('allrice-account-new', 1);
                  open.onerror = () => reject(open.error);
                  open.onsuccess = () => {
                    const db = open.result;
                    const read = db
                      .transaction('intents')
                      .objectStore('intents')
                      .getAll();
                    read.onerror = () => reject(read.error);
                    read.onsuccess = () => {
                      db.close();
                      const handoff = read.result.find((value) =>
                        value?.files?.some(
                          (file: File) => file.name === 'draft.png',
                        ),
                      );
                      resolve(
                        handoff && {
                          draft: handoff.editor.text,
                          files: handoff.files.map((file: File) => ({
                            name: file.name,
                            size: file.size,
                          })),
                        },
                      );
                    };
                  };
                });
              }),
            { timeout: 5_000 },
          )
          .toEqual({
            draft,
            files: [{ name: 'draft.png', size: image.length }],
          });
      } finally {
        await page.close();
      }
    }, 20_000);

    it('cancels a superseded history selection when opening a hidden native root', async () => {
      const {
        page,
        first,
        next,
        calls,
        interceptSelect,
        defaultSelect,
        blankRoots,
      } = await open();
      page.setDefaultTimeout(5_000);
      const release = Promise.withResolvers<void>();
      const before = calls.length;
      try {
        interceptSelect(async (route) => {
          if (route.request().postDataJSON().operationId)
            return defaultSelect(route);
          await release.promise;
          await route.fulfill({ status: 403 }).catch(() => {});
        });
        const sidebar = page.locator('#chat-sidebar');
        const group = sidebar.getByRole('region', {
          name: name.b,
          exact: true,
        });
        await group.getByText(name.b, { exact: true }).click();
        const row = group.getByRole('treeitem').filter({ hasText: title.b });
        await row.click();
        await expect
          .poll(() => calls.slice(before))
          .toContainEqual(next.selection);
        const loading = page
          .locator('[data-chat-flow]')
          .getByText('载入历史…', { exact: true });
        expect(await row.getAttribute('aria-selected')).toBe('false');
        expect(await loading.count()).toBe(0);
        await sidebar
          .getByRole('treeitem', { name: name.a, exact: true })
          .hover();
        await sidebar
          .getByRole('button', {
            name: '和 ' + name.a + ' 开新会话',
          })
          .click();
        await expect.poll(() => blankRoots.size).toBe(1);
        const [hidden] = blankRoots.keys();
        await page.waitForFunction(
          (id) => window.__f0.selection().thread === id,
          hidden,
        );
        await nativeConversation(page).getByRole('textbox').waitFor();
        expect(calls.slice(before)).toEqual([
          next.selection,
          {
            workspaceId: first.root.workspaceId,
            employeeInstanceId: first.root.employeeInstanceId,
          },
        ]);
        expect(
          await sidebar.locator(`[data-row-key="session:${hidden}"]`).count(),
        ).toBe(0);
        await loading.waitFor({ state: 'hidden' });
        expect(await row.getAttribute('aria-selected')).toBe('false');
        expect(
          await page.evaluate(() => window.__f0.selection().thread),
        ).not.toBe(next.root.threadId);
      } finally {
        release.resolve();
        await page.close();
      }
    }, 30_000);

    it.each(['503', 'disconnect'])(
      'keeps the old draft on %s during focus recovery and fences its submit',
      async (failure) => {
        const { page, first, next, calls, interceptSelect } = await open();
        const before = calls.length;
        const results: number[] = [];
        try {
          interceptSelect((route) =>
            failure === 'disconnect' &&
            route.request().postDataJSON().selection.threadId ===
              first.root.threadId
              ? route.abort('failed')
              : route.fulfill({ status: 503 }),
          );
          await page.route('**/api/session/prompt', async (route) => {
            const status = await page.evaluate(
              (body) => window.__f0Document.prompt(body),
              route.request().postData()!,
            );
            results.push(status);
            await route.fulfill({ status });
          });
          const sidebar = page.locator('#chat-sidebar');
          const editor = page.locator(
            `[data-conversation-session="${first.root.nativeSessionId}"] [data-composer-input][contenteditable="true"]`,
          );
          await editor.fill('暂时失去确认也保留的草稿');
          const colleague = sidebar.getByRole('region', {
            name: name.b,
            exact: true,
          });
          await colleague.getByText(name.b, { exact: true }).click();
          await colleague
            .getByRole('treeitem')
            .filter({ hasText: title.b })
            .click();
          await sidebar
            .getByText('暂时无法打开会话', { exact: true })
            .waitFor();
          await expect
            .poll(() => calls.slice(before).map(({ threadId }) => threadId))
            .toEqual([next.root.threadId, first.root.threadId]);
          expect(
            await sidebar
              .locator(`[data-row-key="session:${first.root.threadId}"]`)
              .getAttribute('aria-selected'),
          ).toBe('true');
          await editor.press('Enter');
          await expect.poll(() => results).toEqual([409]);
          await expect
            .poll(() => editor.innerText())
            .toBe('暂时失去确认也保留的草稿');
        } finally {
          await page.close();
        }
      },
    );

    it.each(['collapsed', 'reopened'])(
      'keeps the mobile sidebar %s after a newer session selection wins over automation',
      async (sidebarState) => {
        const { page, bootstrap, first, next, calls, interceptSelect } =
          await open();
        page.setDefaultTimeout(7_000);
        const allowSelection = Promise.withResolvers<void>();
        const allowDirectory = Promise.withResolvers<void>();
        const directoryRead = Promise.withResolvers<Request>();
        try {
          await page.setViewportSize({ width: 390, height: 844 });
          await page.route('**' + controls + 'rpc', async (route) => {
            if (route.request().postDataJSON()?.endpoint !== 'schedule/catalog')
              return route.fallback();
            directoryRead.resolve(route.request());
            await allowDirectory.promise;
            await route.fallback();
          });
          interceptSelect(async (route) => {
            await allowSelection.promise;
            await route.fulfill({
              json: {
                threadId: next.root.threadId,
                directory: {
                  ...bootstrap.directory,
                  revision: 2,
                  roots: [first.root, next.root],
                },
              },
            });
          });
          const sidebar = page.locator('#chat-sidebar');
          const drawer = sidebar.and(page.locator('[aria-modal="true"]'));
          const hiddenDrawer = sidebar.and(
            page.locator('[data-mobile-hidden]:not([aria-modal])'),
          );
          const expand = page.getByRole('button', {
            name: '展开侧边栏',
            exact: true,
          });
          await drawer.or(hiddenDrawer).waitFor({ state: 'attached' });
          if (await hiddenDrawer.count()) await expand.click();
          await drawer.waitFor();
          const colleague = sidebar.getByRole('region', {
            name: name.b,
            exact: true,
          });
          await colleague.getByText(name.b, { exact: true }).click();
          await sidebar
            .getByRole('button', { name: '自动化任务', exact: true })
            .click();
          await hiddenDrawer.waitFor({ state: 'attached' });
          const catalogRequest = await waitForAccountFixture(
            'held automation directory read',
            directoryRead.promise,
            7_000,
          );
          const tasks = page.getByTestId('task-manager-page');
          const create = tasks
            .getByRole('button', { name: /^新建(?:任务)?$/ })
            .first();
          // The open drawer can obscure the manager. Verify the pending label
          // in the DOM so its cancellation is independent of accessibility.
          const reading = tasks.locator('button', {
            hasText: /^正在读取员工…$/,
          });
          await create.click();
          await reading.filter({ visible: true }).first().waitFor();
          await expand.click();
          await drawer.waitFor();
          await colleague
            .getByRole('treeitem')
            .filter({ hasText: title.b })
            .click();
          await expect
            .poll(() => calls.at(-1)?.threadId)
            .toBe(next.root.threadId);
          await drawer.getByRole('button', { name: '收起侧边栏' }).click();
          await hiddenDrawer.waitFor({ state: 'attached' });
          if (sidebarState === 'reopened') {
            await expand.click();
            await drawer.waitFor();
          }
          allowDirectory.resolve();
          await waitForAccountFixture(
            'superseded automation directory read to settle',
            catalogRequest.response().then((response) => response?.finished()),
            7_000,
          );
          await expect.poll(() => reading.count()).toBe(0);
          const picker = page.getByRole('dialog', {
            name: '选择员工',
            includeHidden: true,
          });
          expect(await picker.count()).toBe(0);
          allowSelection.resolve();
          await expect
            .poll(() => page.evaluate(() => window.__f0.selection().thread))
            .toBe(next.root.threadId);
          if (sidebarState === 'reopened') {
            await drawer.getByRole('button', { name: '收起侧边栏' }).waitFor();
          } else {
            await hiddenDrawer.waitFor({ state: 'attached' });
            await sidebar
              .getByRole('button', { name: '收起侧边栏' })
              .waitFor({ state: 'hidden' });
            await expand.waitFor();
          }
          expect(await picker.count()).toBe(0);
          expect(calls.filter(({ threadId }) => !threadId)).toEqual([]);
        } finally {
          allowDirectory.resolve();
          allowSelection.resolve();
          await page.close();
        }
      },
      30_000,
    );

    it('commits a new session with only its creation request when the receipt arrives first', async () => {
      const { page, bootstrap, first, next, calls, interceptSelect } =
        await open();
      try {
        expect(
          await page.evaluate(() => window.__f0Document.hasAuthority()),
        ).toBe(true);
        interceptSelect(async (route) => {
          const { operationId, selection } = route.request().postDataJSON();
          expect(operationId).toEqual(expect.any(String));
          expect(selection).toEqual({
            workspaceId: next.root.workspaceId,
            employeeInstanceId: next.root.employeeInstanceId,
          });
          await route.fulfill({
            json: {
              threadId: operationId,
              directory: {
                ...bootstrap.directory,
                revision: 2,
                workspace: {
                  ...bootstrap.directory.workspace,
                  sessions: [
                    first.session,
                    { ...next.session, id: operationId },
                  ],
                },
                roots: [first.root, { ...next.root, threadId: operationId }],
              },
            },
          });
        });
        await page.getByRole('treeitem', { name: name.b, exact: true }).hover();
        await page
          .getByRole('button', {
            name: '和 ' + name.b + ' 开新会话',
            exact: true,
          })
          .click();
        const local = nativeConversation(page);
        await local.locator('[data-guide-page="guide"]').waitFor();
        expect(
          await page.getByText('品牌自媒体', { exact: true }).count(),
        ).toBe(0);
        expect(
          await page
            .getByRole('status', { name: '正在加载工作台引导' })
            .count(),
        ).toBe(0);
        await local.getByRole('textbox').fill('核对数据分析的第一条消息');
        expect(calls).toHaveLength(1);
        await local.getByRole('button', { name: '发送消息' }).click();
        await page.waitForFunction(
          (nativeId) => window.__f0.selection().native === nativeId,
          next.root.nativeSessionId,
        );
        const selected = await page.evaluate(() => window.__f0.selection());
        expect(selected.thread).toEqual(expect.any(String));
        expect(selected.thread).not.toBe(first.root.threadId);
        expect(new URL(page.url()).searchParams.get('threadId')).toBe(
          selected.thread,
        );
        expect(calls).toEqual([
          {
            workspaceId: next.root.workspaceId,
            employeeInstanceId: next.root.employeeInstanceId,
          },
        ]);
      } finally {
        await page.close();
      }
    }, 30_000);

    it.each(['free', 'scheduled', 'withdrawn', 'unproved', 'retryable'])(
      'reacquires the exact acknowledged new session before retrying its history when it is %s',
      async (availability) => {
        const {
          page,
          bootstrap,
          first,
          next,
          calls,
          interceptSelect,
          pauseAutomation,
        } = await open();
        const heldRestore = Promise.withResolvers<void>();
        const previousSelectionConfirmed = (root: typeof first.root) =>
          window.__f0Document.hasConfirmedSelection(root);
        let directory = bootstrap.directory;
        let operationId: string | undefined;
        let callsAtCreation = 0;
        let creates = 0;
        try {
          // Previous cases can send into the shared Host's seeded sessions.
          const nativeSessionId = await page.evaluate(
            (workspaceId) => window.__f0.createNativeBlank(workspaceId),
            next.root.nativeWorkspaceId,
          );
          const retryRoot = { ...next.root, nativeSessionId };
          let replacement: typeof retryRoot | undefined;
          interceptSelect(async (route) => {
            const { operationId: creating, selection } = route
              .request()
              .postDataJSON();
            if (creating) {
              creates++;
              if (operationId) {
                replacement = {
                  ...retryRoot,
                  threadId: creating,
                  nativeSessionId: await page.evaluate(
                    (workspaceId) => window.__f0.createNativeBlank(workspaceId),
                    next.root.nativeWorkspaceId,
                  ),
                };
              } else {
                operationId = creating;
                callsAtCreation = calls.length;
              }
            } else if (
              operationId &&
              selection.threadId === first.selection.threadId
            ) {
              await heldRestore.promise;
            } else if (
              ['withdrawn', 'unproved', 'retryable'].includes(availability) &&
              operationId &&
              selection.threadId === operationId
            ) {
              return route.fulfill({
                status:
                  availability === 'withdrawn'
                    ? 403
                    : availability === 'unproved'
                      ? 404
                      : 503,
              });
            }
            const threadId = creating ?? selection.threadId;
            const privateRoot =
              replacement && threadId === replacement.threadId
                ? replacement
                : operationId && threadId === operationId
                  ? { ...retryRoot, threadId: operationId }
                  : undefined;
            directory = {
              ...directory,
              revision: directory.revision + 1,
              workspace: {
                ...directory.workspace,
                sessions: [
                  first.session,
                  ...(privateRoot
                    ? [
                        {
                          ...next.session,
                          id: privateRoot.threadId,
                          awaitingFirstPrompt: true as const,
                        },
                      ]
                    : []),
                ],
              },
              roots: [first.root, ...(privateRoot ? [privateRoot] : [])],
            };
            await route.fulfill({
              json: { threadId, directory },
            });
          });
          await page.evaluate(
            (id) => window.__f0.failHistoryOnce(id),
            nativeSessionId,
          );
          const plus = page.getByRole('button', {
            name: '和 ' + name.b + ' 开新会话',
            exact: true,
          });
          await clickSidebarNewSession(plus);
          const retry = page.getByRole('button', { name: '重试', exact: true });
          await retry.waitFor({ timeout: 7_000 });
          await expect
            .poll(() => calls.slice(callsAtCreation))
            .toContainEqual(first.selection);
          // The rollback request can arrive before the Host confirms the old session.
          expect(
            await page.evaluate(previousSelectionConfirmed, first.root),
          ).toBe(false);
          heldRestore.resolve();
          await page.waitForFunction(previousSelectionConfirmed, first.root, {
            timeout: 7_000,
          });
          expect(
            await page.evaluate(
              (threadId) =>
                window.__ALLRICE_ACCOUNT_WORKBENCH__
                  ?.getDirectory()
                  ?.roots.some(({ target }) => target.threadId === threadId),
              operationId,
            ),
          ).toBe(false);
          expect(await retry.isVisible()).toBe(true);
          if (availability === 'scheduled') {
            await pauseAutomation(
              { ...retryRoot, threadId: operationId! },
              false,
            );
          }
          const reopening = page.waitForRequest(
            (request) =>
              request.url().endsWith(controls + 'select') &&
              request.postDataJSON()?.selection?.threadId === operationId,
          );
          void reopening.catch(() => {});
          await retry.click();
          expect((await reopening).postDataJSON()).not.toHaveProperty(
            'operationId',
          );
          if (['withdrawn', 'unproved', 'retryable'].includes(availability)) {
            await retry.waitFor();
            const sameReceipt = page.waitForRequest(
              (request) =>
                request.url().endsWith(controls + 'select') &&
                request.postDataJSON()?.selection?.threadId === operationId,
            );
            await retry.click();
            expect((await sameReceipt).postDataJSON()).not.toHaveProperty(
              'operationId',
            );
            expect(creates).toBe(1);
            return;
          }
          if (availability !== 'free') {
            await page.getByText('当前会话不可用', { exact: true }).waitFor();
            expect(creates).toBe(1);
            expect(
              await page
                .locator(`[data-conversation-session="${nativeSessionId}"]`)
                .count(),
            ).toBe(0);
            await page.waitForFunction(previousSelectionConfirmed, first.root, {
              timeout: 7_000,
            });
            await clickSidebarNewSession(plus);
            await expect.poll(() => replacement).toBeDefined();
            const newRoot = replacement!;
            await page
              .locator(
                `[data-conversation-session="${newRoot.nativeSessionId}"]`,
              )
              .getByRole('textbox')
              .waitFor({ timeout: 7_000 });
            expect(creates).toBe(2);
            expect(newRoot.threadId).not.toBe(operationId);
            expect(newRoot.nativeSessionId).not.toBe(nativeSessionId);
            return;
          }
          // This fixture exercises history opening. The real Worker/browser
          // case proves when the pending draft can reveal the native Composer.
          await page.waitForFunction(
            (thread) => window.__f0.selection().thread === thread,
            operationId,
            { timeout: 7_000 },
          );
          await page
            .locator(`[data-conversation-session="${nativeSessionId}"]`)
            .waitFor({ state: 'attached', timeout: 7_000 });
          expect(creates).toBe(1);
          expect(calls.at(-1)).toEqual({
            ...next.selection,
            threadId: operationId,
          });
          expect(
            await page.evaluate(() => window.__f0.selection().thread),
          ).toBe(operationId);
        } finally {
          heldRestore.resolve();
          await page.close();
        }
      },
      30_000,
    );

    it('keeps the warm workbench in place during a slow new-session request', async () => {
      const { page, first, interceptSelect, defaultSelect, blankRoots } =
        await open();
      const began = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const settled = Promise.withResolvers<void>();
      const plus = page.getByRole('button', {
        name: '和 ' + name.b + ' 开新会话',
      });
      const wait = page.locator(
        '[data-employee-entry-status="account-preparing"]',
      );
      let request: Request | undefined;
      let readback: Record<string, unknown> | undefined;
      try {
        interceptSelect(async (route) => {
          const body = route.request().postDataJSON();
          if (!body.operationId) {
            if (body.draft) readback = body;
            return defaultSelect(route);
          }
          request = route.request();
          began.resolve();
          try {
            await release.promise;
            await defaultSelect(route);
          } finally {
            settled.resolve();
          }
        });
        await page.clock.install();
        await page.clock.pauseAt(new Date(Date.now() + 1000));
        await plus.evaluate((button: HTMLButtonElement) => button.click());
        await waitForAccountFixture(
          'warm new-session request',
          began.promise,
          5_000,
        );
        await page.clock.runFor(199);
        expect(await wait.count()).toBe(0);
        expect(
          await page
            .locator('#chat-sidebar [role="treeitem"][aria-busy="true"]')
            .count(),
        ).toBe(0);
        await page.clock.runFor(301);
        expect(await wait.count()).toBe(0);
        expect(
          await page
            .locator('[data-entry-scene="workspace-start"]:visible')
            .count(),
        ).toBe(0);
        expect(request!.failure()).toBeNull();
        expect(blankRoots.size).toBe(0);
        expect(
          await nativeConversation(page)
            .and(
              page.locator(
                `[data-conversation-session="${first.root.nativeSessionId}"]`,
              ),
            )
            .isVisible(),
        ).toBe(true);
        release.resolve();
        await page.clock.resume();
        await wait.waitFor({ state: 'detached' });
        const box = nativeConversation(page).locator(
          '[data-composer-input][contenteditable="true"]',
        );
        await box.waitFor();
        await expect
          .poll(() => box.evaluate((input) => input === document.activeElement))
          .toBe(true);
        expect(blankRoots.size).toBe(1);
        const hidden = await page.evaluate(
          () => window.__f0.selection().thread,
        );
        expect(hidden).not.toBe(first.root.threadId);
        await timeIdleNewSessionClick(page, plus);
        expect(await wait.count()).toBe(0);
        await page.waitForURL(
          (url) => url.searchParams.get('mode') === 'draft',
        );
        await page.evaluate(() => history.back());
        await page.waitForFunction(
          (id) => window.__f0.selection().thread === id,
          first.root.threadId,
          { timeout: 7_000 },
        );
        await page.evaluate(() => history.forward());
        await page.waitForFunction(
          (id) => window.__f0.selection().thread === id,
          hidden,
          { timeout: 7_000 },
        );
        expect(readback).toMatchObject({
          selection: { threadId: hidden },
          draft: true,
        });
        expect(readback).not.toHaveProperty('operationId');
        expect(blankRoots.size).toBe(1);
      } finally {
        release.resolve();
        if (request) {
          await page.clock.resume();
          await waitForAccountFixture(
            'warm selection route cleanup',
            settled.promise,
            5_000,
          );
        }
        await page.close();
      }
    }, 30_000);

    it('keeps the mobile return button in the same top corner on a new conversation and history', async () => {
      const { page, first, blankRoots } = await open();
      try {
        page.setDefaultTimeout(5_000);
        await page.setViewportSize({ width: 390, height: 844 });
        await page
          .locator('[data-sidebar-drawer][data-sidebar-collapsed]')
          .waitFor();
        const opener = page.getByRole('button', {
          name: '展开侧边栏',
          exact: true,
        });
        const directory = page.getByRole('dialog', {
          name: '任务与历史',
          exact: true,
        });
        await opener.waitFor();
        const historyBox = (await opener.boundingBox())!;
        await opener.click();
        await clickSidebarNewSession(
          directory.getByRole('button', {
            name: '和 ' + name.b + ' 开新会话',
            exact: true,
          }),
        );
        await expect.poll(() => blankRoots.size).toBe(1);
        const hero = nativeConversation(page).and(
          page.locator('[data-content-phase="hero"]'),
        );
        const title = hero.getByRole('heading', {
          name: '你好，我是' + name.b,
          exact: true,
        });
        await title.waitFor();
        await directory.waitFor({ state: 'hidden' });
        await opener.waitFor();
        const heroBox = (await opener.boundingBox())!;
        const titleBox = (await title.boundingBox())!;
        expect(heroBox.x).toBeLessThan(48);
        expect(heroBox.y).toBeLessThan(64);
        expect(heroBox.y + heroBox.height).toBeLessThanOrEqual(titleBox.y);
        expect(Math.abs(heroBox.x - historyBox.x)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(heroBox.y - historyBox.y)).toBeLessThanOrEqual(0.5);
        expect(heroBox.width).toBe(historyBox.width);
        expect(heroBox.height).toBe(historyBox.height);
        const blankThread = await page.evaluate(
          () => window.__f0.selection().thread,
        );
        await opener.click();
        await directory.waitFor();
        expect(await opener.count()).toBe(0);
        await clickSidebarNewSession(
          directory.getByRole('button', {
            name: '和 ' + name.b + ' 开新会话',
            exact: true,
          }),
        );
        await directory.waitFor({ state: 'hidden' });
        const composer = hero.locator(
          '[data-composer-input][contenteditable="true"]',
        );
        await expect
          .poll(() =>
            composer.evaluate((node) => node === document.activeElement),
          )
          .toBe(true);
        expect(await page.evaluate(() => window.__f0.selection().thread)).toBe(
          blankThread,
        );
        expect(blankRoots.size).toBe(1);
        await opener.click();
        await directory.waitFor();
        await page.route('**/api/v1/employee-market?*', (route) =>
          route.fulfill({
            json: { materialsScienceEnabled: false, canHire: false, teams: [] },
          }),
        );
        await directory
          .getByRole('button', { name: '员工市场', exact: true })
          .click();
        const market = page.getByRole('region', {
          name: '员工市场',
          exact: true,
        });
        const marketBack = market.getByRole('button', {
          name: '返回聊天',
          exact: true,
        });
        await marketBack.waitFor();
        expect(await opener.count()).toBe(0);
        await marketBack.click();
        await opener.waitFor();
        expect((await opener.boundingBox())?.y).toBe(heroBox.y);
        await opener.click();
        const historyGroup = directory.getByRole('region', {
          name: name.a,
          exact: true,
        });
        const historyEmployee = historyGroup.getByRole('treeitem', {
          name: name.a,
          exact: true,
        });
        if ((await historyEmployee.getAttribute('aria-expanded')) === 'false')
          await historyEmployee.click();
        await historyGroup
          .locator(`[data-row-key="session:${first.root.threadId}"]`)
          .click();
        await expect
          .poll(() => page.evaluate(() => window.__f0.selection().thread))
          .toBe(first.root.threadId);
        await opener.waitFor();
        expect((await opener.boundingBox())?.y).toBe(historyBox.y);
      } finally {
        await page.close();
      }
    }, 30_000);

    it('creates a different blank when the current one has a paused automation', async () => {
      const { page, blankRoots, pauseAutomation } = await open();
      const plus = page.getByRole('button', {
        name: '和 ' + name.b + ' 开新会话',
      });
      try {
        await clickSidebarNewSession(plus);
        await expect.poll(() => blankRoots.size).toBe(1);
        const first = [...blankRoots.values()][0]!;
        await page
          .locator(`[data-conversation-session="${first.nativeSessionId}"]`)
          .getByRole('textbox')
          .waitFor();
        await pauseAutomation(first);
        await clickSidebarNewSession(plus);
        await expect.poll(() => blankRoots.size).toBe(2);
        const next = [...blankRoots.values()][1]!;
        await page
          .locator(`[data-conversation-session="${next.nativeSessionId}"]`)
          .getByRole('textbox')
          .waitFor();
        expect(next.nativeSessionId).not.toBe(first.nativeSessionId);
      } finally {
        await page.close();
      }
    }, 30_000);

    it('ignores a late creation acknowledgement after a history navigation wins', async () => {
      const {
        page,
        bootstrap,
        third,
        interceptSelect,
        defaultSelect,
        blankRoots,
      } = await open(undefined, true);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const sidebar = page.locator('#chat-sidebar');
      const plus = sidebar.getByRole('button', {
        name: '和 ' + name.b + ' 开新会话',
        exact: true,
      });
      let operationId: string | undefined;
      try {
        interceptSelect(async (route) => {
          const body = route.request().postDataJSON();
          if (body.operationId) {
            if (operationId) {
              expect(body.operationId).toBe(operationId);
              return defaultSelect(route);
            }
            operationId = body.operationId;
            entered.resolve();
            await release.promise;
            return route.fulfill({ status: 503 }).catch(() => {});
          }
          await route.fulfill({
            json: {
              threadId: body.selection.threadId,
              directory: bootstrap.directory,
            },
          });
        });
        await clickSidebarNewSession(plus);
        await entered.promise;
        const group = sidebar.getByRole('region', {
          name: name.c,
          exact: true,
        });
        await group.getByText(name.c, { exact: true }).click();
        await sidebar
          .locator(`[data-row-key="session:${third.root.threadId}"]`)
          .click();
        await page.waitForFunction(
          (thread) => window.__f0.selection().thread === thread,
          third.root.threadId,
        );
        release.resolve();
        await page
          .locator('[data-entry-scene="workspace-start"]:visible')
          .waitFor({ state: 'hidden' });
        expect(await page.evaluate(() => window.__f0.selection().thread)).toBe(
          third.root.threadId,
        );
        await clickSidebarNewSession(plus);
        await page.waitForFunction(
          (thread) => window.__f0.selection().thread === thread,
          operationId,
        );
        expect([...blankRoots.keys()]).toEqual([operationId]);
        expect(
          await nativeConversation(page).getByRole('textbox').innerText(),
        ).toBe('');
      } finally {
        release.resolve();
        await page.close();
      }
    }, 30_000);

    it('keeps the draft outside history and preserves the mobile composer geometry', async () => {
      const { page, third, blankRoots } = await open(undefined, true, false, {
        warmDraftReceipt: true,
      });
      const sidebar = page.locator('#chat-sidebar');
      const plus = sidebar.getByRole('button', {
        name: '和 ' + name.b + ' 开新会话',
        exact: true,
      });
      try {
        const employee = sidebar.getByRole('region', {
          name: name.b,
          exact: true,
        });
        const heading = employee
          .getByRole('treeitem')
          .filter({ hasText: /个工作/ });
        if ((await heading.getAttribute('aria-expanded')) === 'false')
          await heading.click();
        const local = nativeConversation(page);
        const firstDraftMs = await timeIdleNewSessionClick(page, plus);
        const editor = local.getByRole('textbox');
        expect(
          await editor.evaluate((node) => node.getBoundingClientRect().height),
        ).toBeCloseTo(36, 0); // The account Hero overrides the rc.2 editor to 36px.
        const send = local.getByRole('button', {
          name: '发送消息',
          exact: true,
        });
        expect(
          await send.evaluate((node) => {
            const { width, height } = node.getBoundingClientRect();
            return [width, height, getComputedStyle(node).borderRadius];
          }),
        ).toEqual([32, 32, '999px']);
        expect(
          await page.locator('header[data-window-drag]:visible').count(),
        ).toBe(0);
        expect(blankRoots.size).toBe(1);
        const [hidden] = blankRoots.keys();
        expect(
          await sidebar.locator(`[data-row-key="session:${hidden}"]`).count(),
        ).toBe(0);
        await editor.fill('这段文字只存在于切走前的草稿。');
        await clickSidebarNewSession(plus);
        expect(await editor.innerText()).toBe('这段文字只存在于切走前的草稿。');
        expect(blankRoots.size).toBe(1);
        const group = sidebar.getByRole('region', {
          name: name.c,
          exact: true,
        });
        await group.getByText(name.c, { exact: true }).click();
        await sidebar
          .locator(`[data-row-key="session:${third.root.threadId}"]`)
          .click();
        await page.waitForFunction(
          (thread) => window.__f0.selection().thread === thread,
          third.root.threadId,
        );
        const restoredDraftMs = await timeIdleNewSessionClick(page, plus);
        console.info('F0 warm draft timing', { firstDraftMs, restoredDraftMs });
        expect(await editor.innerText()).toBe('这段文字只存在于切走前的草稿。');
        expect(blankRoots.size).toBe(1);
        const viewport = { width: 390, height: 844 };
        await page.setViewportSize(viewport);
        const mobile = page.getByRole('button', {
          name: '展开侧边栏',
          exact: true,
        });
        await mobile.waitFor();
        expect(await mobile.count()).toBe(1);
        expect(
          await mobile.evaluate(
            (element) => element.closest('header') !== null,
          ),
        ).toBe(true);
        const composer = local.locator('[data-composer-card]');
        const bottom = () =>
          composer.evaluate((node) => node.getBoundingClientRect().bottom);
        expect(viewport.height - (await bottom())).toBeCloseTo(30, 0);
        const menuBox = (await mobile.boundingBox())!;
        expect(menuBox.y).toBeLessThan(64);
        expect(menuBox.x).toBeLessThan(48);
        expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(
          (await composer.boundingBox())!.y,
        );
        await local.evaluate((node) =>
          node.style.setProperty('--dsh-content-font-delta-secondary', '-4px'),
        );
        expect(viewport.height - (await bottom())).toBeCloseTo(30, 0);
        await mobile.click();
        await sidebar.getByRole('button', { name: '收起侧边栏' }).waitFor();
        expect(await mobile.count()).toBe(0);
      } finally {
        await page.close();
      }
    }, 30_000);

    it('ignores a cancelled B receipt during a rapid A to B to A switch', async () => {
      const { page, bootstrap, first, next, interceptSelect } = await open();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<void>();
      const sidebar = page.locator('#chat-sidebar');
      try {
        const errors = await page.evaluateHandle(() => {
          const found: string[] = [];
          const observer = new MutationObserver(() => {
            if (
              document
                .getElementById('chat-sidebar')
                ?.innerText.includes('暂时无法打开会话')
            )
              found.push('暂时无法打开会话');
          });
          observer.observe(document.body, {
            childList: true,
            subtree: true,
            characterData: true,
          });
          return { found, stop: () => observer.disconnect() };
        });
        interceptSelect(async (route) => {
          const { threadId } = route.request().postDataJSON().selection;
          if (threadId === next.root.threadId) {
            entered.resolve();
            await release.promise;
            await route.fulfill({ status: 503 }).catch(() => {});
            finished.resolve();
            return;
          }
          await route.fulfill({
            json: {
              threadId,
              directory: { ...bootstrap.directory, revision: 3 },
            },
          });
        });
        const colleague = sidebar.getByRole('region', {
          name: name.b,
          exact: true,
        });
        await colleague.getByText(name.b, { exact: true }).click();
        await colleague
          .getByRole('treeitem')
          .filter({ hasText: title.b })
          .click();
        await entered.promise;
        await sidebar
          .locator(`[data-row-key="session:${first.root.threadId}"]`)
          .click();
        release.resolve();
        await finished.promise;
        const editor = page.locator(
          `[data-conversation-session="${first.root.nativeSessionId}"] [data-composer-input][contenteditable="true"]`,
        );
        await editor.waitFor();
        expect(
          await errors.evaluate((state) => {
            state.stop();
            return state.found;
          }),
        ).toEqual([]);
        expect(await page.evaluate(() => window.__f0.selection().thread)).toBe(
          first.root.threadId,
        );
      } finally {
        release.resolve();
        await page.close();
      }
    }, 30_000);

    async function engageFirstHistory(page: Page, nativeSessionId: string) {
      const conversation = page.locator(
        `[data-conversation-content][data-conversation-session="${nativeSessionId}"]`,
      );
      if (
        (await conversation.getAttribute('data-content-phase')) !== 'active'
      ) {
        await writeFile(join(host.root, 'fixture-plugin', 'release-a'), '');
        const accepted = await page.evaluate(
          (id) => window.__f0.promptNative(id, '建立会话标题与归档验收历史'),
          nativeSessionId,
        );
        expect(accepted).toMatchObject({ ok: true });
        await conversation
          .getByText('A6-a-start A6-a-complete', { exact: false })
          .waitFor();
      }
      await conversation
        .and(page.locator('[data-content-phase="active"]'))
        .waitFor();
    }

    it('reflects a title-only native update before the business directory changes', async () => {
      const { page, first } = await open();
      const row = page.locator(
        `#chat-sidebar [data-row-key="session:${first.root.threadId}"]`,
      );
      try {
        await engageFirstHistory(page, first.root.nativeSessionId);
        // First establish agreement for the existing concrete directory title.
        expect(
          await page.evaluate(
            ({ id, title }) => window.__f0.renameNative(id, title),
            {
              id: first.root.nativeSessionId,
              title: first.session.title,
            },
          ),
        ).toMatchObject({ ok: true });
        await expect
          .poll(() =>
            page.evaluate(
              (id) => window.__f0.nativeTitle(id),
              first.root.nativeSessionId,
            ),
          )
          .toBe(first.session.title);
        const latest = '在目录刷新前显示的原生标题';
        expect(
          await page.evaluate(
            ({ id, title }) => window.__f0.renameNative(id, title),
            {
              id: first.root.nativeSessionId,
              title: latest,
            },
          ),
        ).toMatchObject({ ok: true });
        await row.getByText(latest, { exact: true }).waitFor();
        expect(
          await page.evaluate(
            (id) => window.__f0Document.currentTitle(id),
            first.session.id,
          ),
        ).toBe(first.session.title);
      } finally {
        await page.close();
      }
    }, 30_000);

    it('shows archive in progress and removes the row on the verified receipt while the directory read is held', async () => {
      const { page, first, bootstrap } = await open(undefined, true);
      const patch = Promise.withResolvers<void>();
      const status = Promise.withResolvers<void>();
      const row = page.locator(
        `#chat-sidebar [data-row-key="session:${first.root.threadId}"]`,
      );
      let writes = 0;
      let refreshes = 0;
      try {
        await engageFirstHistory(page, first.root.nativeSessionId);
        await page.route(
          '**/api/v1/sessions/' + first.session.id + '?*',
          async (route) => {
            expect(route.request().method()).toBe('PATCH');
            expect(route.request().postDataJSON()).toEqual({ archived: true });
            writes++;
            await patch.promise;
            await route.fulfill({
              json: {
                session: {
                  ...first.session,
                  archivedAt: '2026-12-04T01:00:00Z',
                },
              },
            });
          },
        );
        await page.route('**' + controls + 'status', async (route) => {
          refreshes++;
          await status.promise;
          await route.fulfill({
            json: { ...bootstrap.directory, revision: 2 },
          });
        });
        await row.hover();
        await row.getByRole('button', { name: /^会话.*的操作$/ }).click();
        await page.getByText('归档会话', { exact: true }).click();
        await page.getByText('正在归档…', { exact: true }).waitFor();
        expect(await row.isVisible()).toBe(true);
        expect(writes).toBe(1);
        patch.resolve();
        await row.waitFor({ state: 'detached' });
        await page.getByRole('button', { name: '撤销', exact: true }).waitFor();
        await expect.poll(() => refreshes).toBeGreaterThan(0);
        expect(writes).toBe(1);
      } finally {
        patch.resolve();
        status.resolve();
        await page.close();
      }
    }, 30_000);

    it('waits through 82 seconds of preparing and opens the original admitted target', async () => {
      const { page, first, loginSessionId } = await open(
        undefined,
        false,
        true,
      );
      let polls = 0;
      let navigation: URL | undefined;
      let started = 0;
      const gates = Array.from({ length: 10 }, () =>
        Promise.withResolvers<void>(),
      );
      try {
        await page.clock.install();
        await page.route('**' + controls + 'renew', (route) =>
          route.fulfill({ status: 202, json: { state: 'preparing' } }),
        );
        await page.route('**' + controls + 'prepare', async (route) => {
          const index = polls++;
          expect(route.request().postDataJSON().selection).toEqual(
            first.selection,
          );
          expect(
            route.request().headers()['x-allrice-expected-session-id'],
          ).toBe(loginSessionId);
          if (index >= gates.length) return route.fulfill({ status: 500 });
          await gates[index]!.promise;
          await route.fulfill({
            json: { state: index === gates.length - 1 ? 'ready' : 'preparing' },
          });
        });
        await page.route(
          (url) =>
            url.origin === host.origin &&
            url.pathname === '/' &&
            (url.searchParams.has('mode') || url.searchParams.has('threadId')),
          async (route) => {
            navigation = new URL(route.request().url());
            await route.fulfill({
              status: 302,
              headers: { location: host.origin },
            });
          },
        );
        started = await page.evaluate(() => performance.now());
        await page.evaluate(() => window.__f0Document.reconnect(1012));
        const wait = page.getByRole('heading', {
          name: '正在启动工作空间',
          exact: true,
        });
        await wait.waitFor();
        await expectWaitIllustration(
          page,
          page
            .getByRole('status')
            .filter({
              hasText: '准备好后会自动继续',
            })
            .locator('[data-entry-scene]'),
          'workspace-start',
        );
        for (const [index, gate] of gates.entries()) {
          await expect.poll(() => polls).toBe(index + 1);
          await page.clock.fastForward(8_200);
          expect(await wait.isVisible()).toBe(true);
          expect(navigation).toBeUndefined();
          if (index === gates.length - 1)
            expect(
              (await page.evaluate(() => performance.now())) - started,
            ).toBeGreaterThanOrEqual(82_000);
          const reply = page.waitForResponse((response) =>
            response.url().endsWith(controls + 'prepare'),
          );
          gate.resolve();
          await reply;
          await page.clock.runFor(500);
        }
        await expect
          .poll(() => navigation?.searchParams.get('threadId'))
          .toBe(first.selection.threadId);
        await page
          .locator(
            `[data-conversation-session="${first.root.nativeSessionId}"] [data-composer-input][contenteditable="true"]`,
          )
          .waitFor();
        expect(await page.getByText('暂时无法打开会话').count()).toBe(0);
      } finally {
        gates.forEach((gate) => gate.resolve());
        await page.close();
      }
    }, 35_000);

    it('keeps an acknowledged root exact while waiting for the native lists', async () => {
      const { page, bootstrap, first, next, interceptSelect } = await open();
      const acknowledged = {
        ...next.root,
        nativeSessionId: 'pending-native-session',
      };
      const accepted = {
        ...bootstrap.directory,
        revision: 2,
        roots: [first.root, acknowledged],
      };
      try {
        interceptSelect((route) => {
          const threadId = route.request().postDataJSON().selection.threadId;
          return route.fulfill({
            json: {
              threadId,
              directory:
                threadId === first.root.threadId
                  ? { ...accepted, revision: 3, roots: [first.root, next.root] }
                  : accepted,
            },
          });
        });
        const group = page.locator('#chat-sidebar').getByRole('region', {
          name: name.b,
          exact: true,
        });
        await group.getByText(name.b, { exact: true }).click();
        await group.getByRole('treeitem').filter({ hasText: title.b }).click();
        await page.waitForFunction(
          (root) =>
            window.__ALLRICE_ACCOUNT_WORKBENCH__?.isHostSelectionCurrent?.(
              root,
            ),
          acknowledged,
        );
        await page.evaluate(
          (snapshot) => window.__f0Document.publish(snapshot),
          { ...accepted, revision: 3, roots: [first.root, next.root] },
        );
        await page.getByText('暂时无法打开会话', { exact: true }).waitFor();
        expect(await page.evaluate(() => window.__f0.selection().thread)).toBe(
          first.root.threadId,
        );
        expect(new URL(page.url()).searchParams.get('threadId')).toBe(
          first.root.threadId,
        );
      } finally {
        await page.close();
      }
    }, 30_000);

    it.each(['continue', 'close'] as const)(
      'handles a %s intent in B while the recovered A focus is denied',
      { timeout: 30_000 },
      async (intent) => {
        const {
          page,
          bootstrap,
          first,
          next,
          calls,
          brandCalls,
          denyThread,
          interceptSelect,
        } = await open(undefined, true, false, { retainedBrandFixture: true });
        const original = Promise.withResolvers<void>();
        const focus = Promise.withResolvers<void>();
        const beforeReconnect = Promise.withResolvers<void>();
        const denyFocus = Promise.withResolvers<void>();
        let disposeInventory: (() => Promise<void>) | undefined;
        const brandEvents = Promise.withResolvers<URL>();
        let checks = 0;
        const nextEmployee = next.root.employeeInstanceId;
        try {
          const composer = page.locator(
            `[data-conversation-session="${first.root.nativeSessionId}"] [data-composer-input][contenteditable="true"]`,
          );
          const draft = '连接中保留的草稿';
          await composer.fill(draft);
          interceptSelect(async (route) => {
            const { threadId } = route.request().postDataJSON()
              .selection as Selection;
            if (threadId === first.root.threadId) {
              if (++checks === 1) {
                original.resolve();
                await beforeReconnect.promise;
              } else {
                focus.resolve();
                await denyFocus.promise;
              }
              await route.fulfill({ status: 403 }).catch(() => {});
              return;
            }
            expect(threadId).toBe(next.root.threadId);
            await route.fulfill({
              json: {
                threadId,
                directory: {
                  ...bootstrap.directory,
                  revision: 2,
                  roots: [first.root, next.root],
                },
              },
            });
          });
          await page.evaluate(() => window.__f0Document.startFocusCheck());
          await original.promise;
          const status = page.waitForResponse((response) =>
            response.url().endsWith(controls + 'status'),
          );
          await page.evaluate(() => window.__f0Document.reconnect());
          await status;
          const reconnectOverlay = page.locator(
            '[data-allrice-account-reconnect-status]',
          );
          expect(await reconnectOverlay.count()).toBe(0);
          expect(await composer.isVisible()).toBe(true);
          expect(await composer.textContent()).toBe(draft);
          expect(
            await composer.evaluate(
              (element) =>
                document.activeElement === element &&
                !element.closest('[inert]'),
            ),
          ).toBe(true);
          if (
            process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR ||
            process.env.ALLRICE_RUN_MOBILE_SCREENSHOTS
          ) {
            const dir = await createBrowserArtifacts();
            console.info('Unobstructed composer Chromium evidence:', dir);
            await page.screenshot({
              path: join(dir, 'reconnect-unobstructed-composer.png'),
            });
          }
          await page.evaluate(
            (directory) => window.__f0Document.admitReplacement(directory),
            bootstrap.directory,
          );
          expect(await reconnectOverlay.count()).toBe(0);
          expect(await composer.textContent()).toBe(draft);
          beforeReconnect.resolve();
          await page.evaluate(() => window.__f0Document.startFocusCheck());
          await focus.promise;

          await openSidebarEmployeeDetails(page, name.b);
          const details = page.getByRole('dialog', {
            name: name.b + '员工详情',
            exact: true,
          });
          const brand = details.getByRole('button', {
            name: '品牌自媒体',
            exact: true,
          });
          await brand.waitFor();
          const inventory = await observeBrandInventory(
            brand,
            '/api/v1/employee-instances/' + nextEmployee + '/modules',
          );
          disposeInventory = () => inventory.close();
          const held = await inventory.hold('opening');
          disposeInventory = async () => {
            await held.release();
            await inventory.close();
          };
          await page.route(
            '**/panels/' + nextEmployee + '/brand-media/workspace/events?*',
            async (route) => {
              brandEvents.resolve(new URL(route.request().url()));
              await route.fulfill({ status: 403 });
            },
          );
          await brand.click();
          await held.requested;
          await details.waitFor({ state: 'hidden' });
          denyThread(first.root.threadId);
          denyFocus.resolve();
          await page.getByText('当前会话不可用', { exact: true }).waitFor();
          await expect
            .poll(() =>
              page.evaluate(
                (id) => ({
                  thread: window.__f0.selection().thread,
                  retained: window.__f0.retainCount(id),
                }),
                first.root.nativeSessionId,
              ),
            )
            .toEqual({
              thread: undefined,
              retained: 0,
            });
          expect(
            await page.evaluate(() => window.__f0Document.hasAuthority()),
          ).toBe(true);
          if (intent === 'close') {
            const aborted = page.waitForEvent('requestfailed', {
              predicate: (request) =>
                request.headers()['x-allrice-fixture-inventory-source'] ===
                'opening',
              timeout: 5_000,
            });
            void aborted.catch(() => {});
            await page
              .locator('[data-employee-brand-media-opening]')
              .getByRole('button', { name: '返回聊天', exact: true })
              .click({ timeout: 5_000 });
            await held.release();
            await aborted;
            await details.waitFor({ state: 'hidden' });
            expect(
              calls.filter((call) => call.employeeInstanceId === nextEmployee),
            ).toEqual([]);
            expect(brandCalls).toEqual([]);
            return;
          }
          await held.release();
          const observation = await brandEvents.promise;
          expect(observation.searchParams.get('threadId')).toBe(
            next.root.threadId,
          );
          expect(
            calls.filter((call) => call.employeeInstanceId === nextEmployee),
          ).toEqual([]);
          expect(brandCalls).toEqual([next.selection]);
          await page
            .getByText('暂时无法打开品牌自媒体，请重试。', {
              exact: true,
            })
            .waitFor();
          await page.waitForURL(
            (url) => url.searchParams.get('threadId') === next.root.threadId,
          );
          expect(await page.evaluate(() => window.__f0.selection())).toEqual({
            native: next.root.nativeSessionId,
            thread: next.root.threadId,
          });
        } finally {
          beforeReconnect.resolve();
          denyFocus.resolve();
          try {
            await disposeInventory?.();
          } finally {
            await page.close();
          }
        }
      },
    );

    it('replaces the native document when its sole admitted root is denied', async () => {
      const { page, interceptSelect } = await open();
      try {
        interceptSelect((route) => route.fulfill({ status: 403 }));
        const retirement = Promise.withResolvers<boolean>();
        await page.exposeFunction('__recordF0Retirement', retirement.resolve);
        const origin = await page.evaluate(() => performance.timeOrigin);
        await page.evaluate(() => {
          const documentAuthority =
            window.__ALLRICE_ACCOUNT_WORKBENCH__!.signal;
          documentAuthority.addEventListener(
            'abort',
            () => void window.__recordF0Retirement(documentAuthority.aborted),
            { once: true },
          );
          window.__f0Document.startFocusCheck();
        });
        await page.waitForFunction(
          (earlier) => performance.timeOrigin !== earlier,
          origin,
        );
        expect(await retirement.promise).toBe(true);
      } finally {
        await page.close();
      }
    }, 30_000);

    it.each(['open', 'closed'] as const)(
      'retires protected reads on the logout receipt with settings %s',
      { timeout: 30_000 },
      async (settings) => {
        const { page, loginSessionId } = await open();
        const requested = Promise.withResolvers<void>();
        const receipt = Promise.withResolvers<void>();
        let sessionChecks = 0;
        try {
          await page.route('**/api/v1/auth/session', (route) => {
            sessionChecks++;
            return route.fulfill({ status: 401 });
          });
          await page.route('**/api/v1/auth/logout', async (route) => {
            expect(route.request().method()).toBe('POST');
            expect(
              route.request().headers()['x-allrice-expected-session-id'],
            ).toBe(loginSessionId);
            requested.resolve();
            await receipt.promise;
            await route.fulfill({ status: 204 });
          });
          await page.evaluate(() => window.__f0.openReadScope());
          const content = page.locator('[data-f0-query-content]');
          await content.filter({ hasText: '当前受权业务资料' }).waitFor();
          await page.waitForFunction(
            () => window.__f0.queryStatus().pending === 1,
          );
          await page
            .locator('#chat-sidebar')
            .getByRole('button', { name: '设置', exact: true })
            .click();
          const dialog = page.getByRole('dialog', {
            name: '设置',
            exact: true,
          });
          await dialog
            .getByRole('button', { name: '账号管理', exact: true })
            .click();
          await dialog
            .getByRole('button', { name: '退出登录', exact: true })
            .click();
          await requested.promise;
          if (settings === 'closed') {
            await page.keyboard.press('Escape');
            await dialog.waitFor({ state: 'hidden' });
          }
          expect(
            await page.evaluate(() => window.__f0Document.hasAuthority()),
          ).toBe(true);
          const retired = page.waitForFunction(
            () => !window.__f0Document.hasAuthority(),
          );
          receipt.resolve();
          await retired;
          const { aborted } = await page.evaluate(() => {
            window.__f0.releaseLate();
            return window.__f0.queryStatus();
          });
          expect(aborted).toBe(1);
          expect(sessionChecks).toBe(0);
          await content.waitFor({ state: 'detached' });
          await expect
            .poll(() => page.evaluate(() => window.__f0.queryStatus().settled))
            .toEqual(['aborted']);
          expect(
            await page.getByText('迟到业务资料', { exact: true }).count(),
          ).toBe(0);
        } finally {
          receipt.resolve();
          await page.close();
        }
      },
    );

    it.each(['revoked', 'sign-in', 'retired', 'module'] as const)(
      'hides admitted query data and retires a late read on %s',
      { timeout: 30_000 },
      async (reason) => {
        const { page } = await open();
        try {
          await page.evaluate(() => window.__f0.openReadScope());
          const content = page.locator('[data-f0-query-content]');
          await content.filter({ hasText: '当前受权业务资料' }).waitFor();
          await page.waitForFunction(
            () => window.__f0.queryStatus().pending === 1,
          );
          const immediate = await page.evaluate((cause) => {
            let privateMount = document.querySelector<HTMLElement>(
              '[data-f0-query-content]',
            );
            while (
              privateMount?.parentElement &&
              privateMount.parentElement !== document.body
            )
              privateMount = privateMount.parentElement;
            if (cause === 'module') window.__f0.withdrawModule();
            else window.__f0Document.withdraw(cause);
            const authority = window.__f0Document.hasAuthority();
            const { aborted } = window.__f0.queryStatus();
            const shield = document.querySelector(
              '[data-allrice-account-reconnect-status="shield"]',
            );
            const concealed = Boolean(
              shield &&
              privateMount?.inert &&
              privateMount.style.getPropertyPriority('display') ===
                'important' &&
              getComputedStyle(privateMount).display === 'none',
            );
            const illustrated = Boolean(
              shield?.querySelector(
                '[role="status"] [data-entry-scene="reconnect"] svg[data-moving]',
              ),
            );
            window.__f0.releaseLate();
            return { authority, aborted, concealed, illustrated };
          }, reason);
          expect(immediate).toEqual({
            authority: reason === 'module',
            aborted: 1,
            concealed: reason === 'revoked' || reason === 'sign-in',
            illustrated: reason === 'revoked' || reason === 'sign-in',
          });
          await content.waitFor({ state: 'detached' });
          await expect
            .poll(() => page.evaluate(() => window.__f0.queryStatus()))
            .toEqual({
              pending: 1,
              aborted: 1,
              settled: ['aborted'],
            });
          expect(await page.getByText('迟到业务资料').count()).toBe(0);
        } finally {
          await page.close();
        }
      },
    );
  },
);
