import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import type { AccountBootstrap } from '../../../apps/web/lib/d-entry/account-workbench-wire';
import { createBrowserArtifacts } from './browser-artifacts';
import { startInstalledProfile } from './installed-profile';

const delegationId = '55555555-5555-4555-8555-555555555555';
const secondDelegationId = '66666666-6666-4666-8666-666666666666';
const resultText = '同事已交付独立复核结果';
const noWaiters = { sessions: 0, workspaces: 0, directory: 0 };
const waiting = { sessions: 1, workspaces: 1, directory: 1 };
const ready = { sessions: false, workspaces: false };

type NativeRoot = {
  employee: 'a' | 'b' | 'c';
  nativeWorkspaceId: string;
  nativeSessionId: string;
};

type Trace = {
  events: string[];
  setTheme(value: 'light' | 'dark'): void;
  setCold(value: { sessions: boolean; workspaces: boolean }): void;
  inspect(): {
    rootKnown: boolean;
    nativeSession: boolean;
    nativeWorkspace: boolean;
    selected: string | null;
    waiters: typeof noWaiters;
  };
};

declare global {
  interface Window {
    __delegationNavigation: Trace;
  }
}

function accountFixture(native: NativeRoot[]) {
  const organizationId = randomUUID();
  const viewerId = randomUUID();
  const vmId = randomUUID();
  const workspaceId = randomUUID();
  const names = { a: '产品策划', b: '数据分析', c: '实验助理' };
  const employees = native.map(({ employee }) => {
    const instanceId = randomUUID();
    return {
      id: randomUUID(),
      instanceId,
      employeeId: randomUUID(),
      isDefault: employee === 'a',
      versions: [],
      currentVersion: {
        id: randomUUID(),
        manifest: { name: names[employee] },
      },
    };
  });
  const roots = native.map(({ nativeWorkspaceId, nativeSessionId }, i) => ({
    organizationId,
    personId: viewerId,
    vmId,
    workspaceId,
    employeeInstanceId: employees[i]!.instanceId,
    nativeWorkspaceId,
    nativeSessionId,
    threadId: randomUUID(),
  }));
  const selection = (root: (typeof roots)[number]) => ({
    workspaceId,
    employeeInstanceId: root.employeeInstanceId,
    threadId: root.threadId,
  });
  const [first, colleague, secondColleague] = [roots[0]!, roots[1]!, roots[2]!];
  const entry = { id: 'fixture', url: 'plugins/??fixture', rev: '1' };
  const bootstrap: AccountBootstrap = {
    accountId: randomUUID(),
    vmId,
    initial: selection(first),
    directory: {
      revision: 1,
      roots,
      workspace: {
        organizationId,
        viewerId,
        workspaceId,
        employees,
        sessions: roots.map(({ threadId, employeeInstanceId }, i) => ({
          id: threadId,
          ownerId: viewerId,
          title: ['新品产品方案', '同事的独立复核', '实验助理的独立执行'][i]!,
          employeeAssignmentId: employees[i]!.id,
          employeeInstanceId,
          employeeVersionId: employees[i]!.currentVersion.id,
          visibility: 'private',
          archivedAt: null,
          updatedAt: '2026-12-03T00:00:00Z',
          ...(i > 0 && { teamSession: true }),
        })),
      },
    },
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
  };
  return {
    bootstrap,
    first,
    colleague,
    secondColleague,
    colleagues: [
      {
        ...selection(colleague),
        id: delegationId,
        employeeName: names.b,
        accentColor: 'blue',
        state: 'succeeded',
        description: '独立复核报告表中的数字，并提交结果和用于核对的依据。',
      },
      {
        ...selection(secondColleague),
        id: secondDelegationId,
        employeeName: names.c,
        accentColor: 'teal',
        state: 'succeeded',
        description: '独立整理并核对实验记录。',
      },
    ],
    selection,
  };
}

async function accountBrowserBundle() {
  const bundle = await build({
    bundle: true,
    outdir: 'delegation-navigation-fixture',
    write: false,
    stdin: {
      resolveDir: fileURLToPath(new URL('../../../', import.meta.url)),
      contents: `
        import { createAccountWorkbenchBrowser } from './apps/web/lib/d-entry/account-workbench-browser';
        window.installDelegationNavigation = (bootstrap, target, board) => {
          const events = [];
          const directoryListeners = new Set();
          const fetch = window.fetch.bind(window);
          window.fetch = async (path, options) => {
            const select = String(path).endsWith('/account/select');
            if (select) events.push('select:sent');
            const response = await fetch(path, options);
            if (select) events.push('select:' + response.status);
            return response;
          };
          const { workbench } = createAccountWorkbenchBrowser(
            bootstrap, bootstrap.accountId, { root: '', bundles: [] }
          );
          window.__delegationNavigation = { target, workbench, events, directoryListeners, roster: board };
          // The fixture explicitly reads team state on the native selection event.
          window.__ALLRICE_ACCOUNT_WORKBENCH__ = {
            ...workbench,
            subscribeDirectory(listener) {
              const off = workbench.subscribeDirectory(listener);
              directoryListeners.add(listener);
              return () => {
                directoryListeners.delete(listener);
                off();
              };
            },
            antCollab: board ? async () => ({ enabled: true, revision: 1, grantEpoch: bootstrap.accountId }) : undefined,
            loginSessionId: undefined,
            sidebar: { openEmployeeSettings() {} },
          };
        };
      `,
    },
  });
  return bundle.outputFiles.find(({ path }) => path.endsWith('.js'))!.text;
}

function composer(page: Page, sessionId: string) {
  return page.locator(
    `[data-conversation-session="${sessionId}"] [data-composer-input][contenteditable="true"]`,
  );
}

async function delegationLink(page: Page) {
  const result = page.getByText(resultText, { exact: true });
  await result.waitFor({ state: 'attached' });
  const turnId = await result.evaluate((node) =>
    node.closest('[data-chat-turn]')?.getAttribute('data-chat-turn'),
  );
  expect(turnId).toBeTruthy();
  const turn = page.locator(`button[data-turn-process="${turnId}"]`);
  if ((await turn.getAttribute('aria-expanded')) === 'false')
    await turn.click();
  const step = page.locator('[data-step-process]').filter({ has: result });
  if ((await step.count()) && !(await result.isVisible())) {
    const group = step.getByRole('button').first();
    if ((await group.getAttribute('aria-expanded')) === 'false')
      await group.click();
  }
  return page.getByRole('button', { name: '打开同事的会话', exact: true });
}

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;

suite(
  'Cross-employee delegation navigation with the stock rc.2 AppFrame',
  () => {
    it(
      'authorizes a colleague session when either catalog is cold and fences team state until selection commits',
      { timeout: 150_000 },
      async () => {
        const host = await startInstalledProfile(
          new URL(
            './fixtures/delegation-navigation-client.js',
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
        try {
          await writeFile(join(host.root, 'fixture-plugin/release-a'), '');
          const { roots } = await vi.waitFor(
            async () => {
              const fixture = JSON.parse(
                await readFile(
                  join(host.root, 'fixture-plugin/account-workbench.json'),
                  'utf8',
                ),
              ) as { roots?: NativeRoot[]; error?: string };
              if (fixture.error || fixture.roots?.length !== 3)
                throw Error(
                  fixture.error ?? 'Three native employee roots are required',
                );
              return { roots: fixture.roots };
            },
            { timeout: 15_000 },
          );
          const fixture = accountFixture(roots);
          const browser = await chromium.launch({
            headless: true,
            executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
          });
          try {
            const login = await browser.newPage();
            await login.goto(host.authUrl);
            const proceed = login.getByRole('button', {
              name: /^(Continue|继续)$/,
            });
            if (await proceed.isVisible()) await proceed.click();
            const storageState = await login.context().storageState();
            await login.close();
            const bundle = await accountBrowserBundle();

            for (const mode of [
              'coldRootKnown',
              'coldRootUnknown',
              'warmRootKnown',
              'cancelColdRootKnown',
              'coldTeamRoster',
              'coldSecondRoster',
            ] as const) {
              const roster =
                mode === 'coldTeamRoster' || mode === 'coldSecondRoster';
              const page = await browser.newPage({
                storageState,
                ...(roster && { viewport: { width: 1440, height: 900 } }),
              });
              const release = Promise.withResolvers<void>();
              const selects: unknown[] = [];
              const teamStatuses: number[] = [];
              try {
                page.setDefaultTimeout(7000);
                const { bootstrap, first, colleagues } = fixture;
                const second = mode === 'coldSecondRoster';
                const target = second
                  ? fixture.secondColleague
                  : fixture.colleague;
                const selection = fixture.selection(target);
                let serverThread = first.threadId;
                const initial =
                  mode === 'coldRootUnknown'
                    ? {
                        ...bootstrap,
                        directory: { ...bootstrap.directory, roots: [first] },
                      }
                    : bootstrap;
                await page.addInitScript({
                  content: `${bundle}\nwindow.installDelegationNavigation(${JSON.stringify(initial)}, ${JSON.stringify(target)}, ${roster});`,
                });
                if (roster)
                  await page.route('**/team-task-plugin?*', (route) =>
                    route.fulfill({
                      json: {
                        installed: true,
                        revision: 1,
                        enabledEmployeeIds: [first.employeeInstanceId],
                      },
                    }),
                  );
                await page.route(
                  '**/api/v1/d-entry/account/select',
                  async (route) => {
                    const request = route.request().postDataJSON();
                    selects.push(request);
                    await release.promise;
                    serverThread = request.selection.threadId;
                    await route.fulfill({
                      json: {
                        threadId: serverThread,
                        directory: {
                          ...bootstrap.directory,
                          revision: selects.length + 1,
                        },
                      },
                    });
                  },
                );
                await page.route(
                  '**/api/v1/d-entry/account/delegation',
                  async (route) => {
                    const request = route.request().postDataJSON();
                    if (roster && request.threadId) {
                      expect(request.threadId).toBe(first.threadId);
                      await route.fulfill({
                        json: {
                          lead: {
                            ...bootstrap.initial,
                            employeeName: '产品策划',
                            accentColor: 'amber',
                          },
                          leadRunning: false,
                          tasks: colleagues,
                        },
                      });
                      return;
                    }
                    expect(request).toEqual({
                      accountId: bootstrap.accountId,
                      workspaceId: target.workspaceId,
                      id: delegationId,
                    });
                    await route.fulfill({
                      json: {
                        ...selection,
                        id: delegationId,
                        state: 'succeeded',
                        result: resultText,
                      },
                    });
                  },
                );
                await page.route(
                  '**/api/v1/d-entry/account/rpc',
                  async (route) => {
                    const { endpoint, envelope } = route
                      .request()
                      .postDataJSON();
                    const { rpcId, payload } = JSON.parse(envelope);
                    const status =
                      serverThread === target.threadId &&
                      endpoint === 'allrice-ant-collab/read' &&
                      payload.args.sessionId === target.nativeSessionId
                        ? 200
                        : 404;
                    teamStatuses.push(status);
                    await route.fulfill({
                      status,
                      json: {
                        rpcId,
                        result: {
                          ok: true,
                          value: {
                            enabled: false,
                            revision: 0,
                            grantEpoch: randomUUID(),
                          },
                        },
                      },
                    });
                  },
                );
                await page.goto(host.origin);
                const firstComposer = composer(page, first.nativeSessionId);
                await firstComposer.waitFor();
                if (mode === 'coldRootKnown') {
                  const send = page.getByRole('button', {
                    name: '发送消息',
                    exact: true,
                  });
                  // The native first turn includes session setup in its prompt.
                  await firstComposer.fill('开始复核');
                  await send.click();
                  await page
                    .getByText('A6-a-start A6-a-complete', { exact: true })
                    .waitFor();
                  await firstComposer.fill('把这一项委派给同事');
                  await send.click();
                }
                const link = roster
                  ? page.getByRole('button', {
                      name: `查看${second ? '实验助理' : '数据分析'}的执行过程`,
                      exact: true,
                    })
                  : await delegationLink(page).catch(async (cause: unknown) => {
                      throw new Error(
                        `${mode} could not load the delegation card\n${await page.locator('body').ariaSnapshot()}`,
                        { cause },
                      );
                    });
                const inspect = () =>
                  page.evaluate(() => window.__delegationNavigation.inspect());
                const events = () =>
                  page.evaluate(() => window.__delegationNavigation.events);
                const setCold = (value: typeof ready) =>
                  page.evaluate(
                    (next) => window.__delegationNavigation.setCold(next),
                    value,
                  );
                await expect.poll(inspect).toMatchObject({
                  nativeSession: true,
                  nativeWorkspace: true,
                  selected: first.threadId,
                  waiters: noWaiters,
                });
                const cold = mode !== 'warmRootKnown';
                await setCold({ sessions: cold, workspaces: cold });
                expect(await inspect()).toEqual({
                  rootKnown: mode !== 'coldRootUnknown',
                  nativeSession: !cold,
                  nativeWorkspace: !cold,
                  selected: first.threadId,
                  waiters: noWaiters,
                });
                if (roster) {
                  expect(
                    await page
                      .getByRole('treeitem', {
                        name: /同事的独立复核|实验助理的独立执行/,
                      })
                      .count(),
                  ).toBe(0);
                  const header = page.getByRole('button', {
                    name: '智能体团队',
                    exact: true,
                  });
                  const subagents = page.getByRole('button', {
                    name: '1 个子智能体',
                  });
                  const employeeTools = page.getByRole('button', {
                    name: '员工工具',
                  });
                  await employeeTools.waitFor();
                  expect((await header.boundingBox())!.x).toBeLessThan(
                    (await subagents.boundingBox())!.x,
                  );
                  expect((await subagents.boundingBox())!.x).toBeLessThan(
                    (await employeeTools.boundingBox())!.x,
                  );
                  await header.click();
                  const panel = page.getByRole('dialog', {
                    name: '智能体团队',
                    exact: true,
                  });
                  await panel
                    .getByText('已完成', { exact: true })
                    .first()
                    .waitFor();
                  await panel
                    .getByRole('heading', { name: '共享任务 2' })
                    .waitFor();
                  if (
                    !second &&
                    process.env.ALLRICE_RUN_TEAM_TASK_SCREENSHOTS === '1'
                  ) {
                    const output = await createBrowserArtifacts();
                    for (const width of [1440, 390]) {
                      await page.setViewportSize({ width, height: 900 });
                      for (const theme of ['light', 'dark'] as const) {
                        await page.emulateMedia({ colorScheme: theme });
                        await page.evaluate(
                          (mode) =>
                            window.__delegationNavigation.setTheme(mode),
                          theme,
                        );
                        await page.waitForFunction(
                          (dark) =>
                            document.body.hasAttribute('data-ds-dark-theme') ===
                            dark,
                          theme === 'dark',
                        );
                        expect(
                          await panel.evaluate((dialog) => {
                            const bounds = dialog.getBoundingClientRect();
                            return (
                              bounds.left >= 0 &&
                              bounds.right <= window.innerWidth &&
                              dialog.scrollWidth <= dialog.clientWidth
                            );
                          }),
                        ).toBe(true);
                        await page.screenshot({
                          path: join(
                            output,
                            `team-roster-${width}-${theme}.png`,
                          ),
                          animations: 'disabled',
                        });
                      }
                    }
                    await page.setViewportSize({ width: 1440, height: 900 });
                    console.info('Team roster screenshots:', output);
                  }
                }
                await link.click();
                try {
                  await expect
                    .poll(() => selects.length, { timeout: 5000 })
                    .toBe(1);
                } catch (error) {
                  throw new Error(
                    `${mode} issued no immediate account select; ${JSON.stringify(await inspect())}`,
                    { cause: error },
                  );
                }
                expect(selects).toEqual([
                  { accountId: bootstrap.accountId, selection },
                ]);
                expect(teamStatuses).toEqual([]);
                if (cold)
                  expect(await inspect()).toMatchObject({
                    selected: first.threadId,
                    waiters: noWaiters,
                  });
                release.resolve();
                if (cold) {
                  await expect.poll(inspect).toMatchObject({
                    selected: first.threadId,
                    waiters: waiting,
                  });
                  expect(teamStatuses).toEqual([]);
                  if (mode === 'cancelColdRootKnown') {
                    await page
                      .getByRole('treeitem', { name: /新品产品方案/ })
                      .click();
                    await expect
                      .poll(events)
                      .toEqual([
                        'select:sent',
                        'select:200',
                        'select:sent',
                        'select:200',
                      ]);
                    expect(selects).toEqual([
                      { accountId: bootstrap.accountId, selection },
                      {
                        accountId: bootstrap.accountId,
                        selection: bootstrap.initial,
                      },
                    ]);
                    expect(serverThread).toBe(first.threadId);
                    await setCold(ready);
                    await firstComposer.waitFor();
                    expect(await inspect()).toMatchObject({
                      selected: first.threadId,
                      waiters: noWaiters,
                    });
                    expect(teamStatuses).toEqual([]);
                    console.info(
                      mode +
                        ' restored A on the Host and cleared all three subscriptions',
                    );
                    continue;
                  }
                  if (!roster) {
                    const workspaceFirst = mode === 'coldRootKnown';
                    await setCold({
                      sessions: workspaceFirst,
                      workspaces: !workspaceFirst,
                    });
                    expect(await inspect()).toMatchObject({
                      nativeSession: !workspaceFirst,
                      nativeWorkspace: workspaceFirst,
                      selected: first.threadId,
                      waiters: waiting,
                    });
                    expect(teamStatuses).toEqual([]);
                  }
                  await setCold(ready);
                }
                await composer(page, target.nativeSessionId).waitFor();
                await expect.poll(events).toContain('team:ok');
                expect(await inspect()).toMatchObject({
                  selected: target.threadId,
                  waiters: noWaiters,
                });
                const trace = await events();
                expect(trace.indexOf('team:ok')).toBeGreaterThan(
                  trace.indexOf('select:200'),
                );
                expect(trace.indexOf('team:ok')).toBeGreaterThan(
                  trace.indexOf('committed'),
                );
                if (cold)
                  expect(trace).toEqual([
                    'select:sent',
                    'select:200',
                    'committed',
                    'team:ok',
                  ]);
                expect(teamStatuses).toEqual([200]);
                expect(selects).toHaveLength(1);
                expect(new URL(page.url()).searchParams.get('threadId')).toBe(
                  target.threadId,
                );
                console.info(
                  mode +
                    ' ' +
                    JSON.stringify({ trace, teamStatuses, waiters: noWaiters }),
                );
              } finally {
                release.resolve();
                await page.context().close();
              }
            }
          } finally {
            await browser.close();
          }
        } finally {
          await host.close();
        }
      },
    );
  },
);
