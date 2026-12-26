import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createDEntryCutoverGateStore,
  createEmployeeInstance,
  createSession,
  authenticateSession,
  ensureBootstrapPortalPrincipal,
  readDEntryEmployeeDirectoryProjection,
} from '@allrice/database';
import {
  MATERIALS_SCIENCE_PACK_ID,
  type RequestContext,
} from '@allrice/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  Browser,
  Route,
} from '../../../worker/node_modules/playwright-core/index.js';
import { build } from '../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture';
import { DshIconSprite } from '../../components/theme/dsh-icon-sprite';
import * as database from '../../../../packages/database/src/core/client.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { dEntryReleasePolicyKey } from '../../../../packages/database/src/d-entry-release-policy.ts';
import {
  GET as catalog,
  POST as hire,
} from '../api/v1/employee-market/route.ts';
import { PATCH as reorder } from '../api/v1/employee-instances/sidebar-order/route.ts';
import {
  GET as employee,
  PATCH as rename,
} from '../api/v1/employee-instances/[id]/route.ts';
import { GET as details } from '../api/v1/employee-instances/[id]/content/route.ts';
import { POST as lifecycle } from '../api/v1/employee-instances/[id]/lifecycle/route.ts';

function testGate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

const auth = vi.hoisted(() => ({ context: null as RequestContext | null }));
vi.mock('../../lib/identity/session', () => ({
  getRequestContext: async () => auth.context,
}));

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1' &&
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

suite('employee market with Chromium and the real recruitment API', () => {
  let browser: Browser;
  let server: Server;
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  let owner: Awaited<ReturnType<typeof ensureBootstrapPortalPrincipal>>;
  let origin: string;
  let dropCommittedHireReply = false;
  const evidence = resolve(
    process.env.ALLRICE_EMPLOYEE_MARKET_EVIDENCE ??
      '.local/employee-market-browser',
  );

  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase();
    vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
    owner = await ensureBootstrapPortalPrincipal(
      {
        organizationSlug: 'market-' + randomUUID(),
        organizationName: '员工市场验收',
        workspaceSlug: 'default',
        workspaceName: '独立工作区',
        email: randomUUID() + '@example.test',
        displayName: '测试成员',
        role: 'member',
      },
      fixture.db,
    );
    const plan = {
      cutoverId: randomUUID(),
      generation: '41',
      fence: randomUUID(),
      plan: 'a'.repeat(64),
    };
    const cutover = createDEntryCutoverGateStore(fixture.db);
    await cutover.freeze(plan);
    await cutover.openOnce(plan, 'b'.repeat(64), async () => 'b'.repeat(64));
    await fixture.db`insert into allrice_settings(scope_type,key,value)
      values('system',${dEntryReleasePolicyKey},${fixture.db.json({
        defaultGeneration: '3.x',
        revision: 'employee-market-browser',
        selections: [
          { organizationId: owner.organizationId, personId: owner.user.id },
        ],
      })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
    auth.context = (await authenticateSession(
      (await createSession(owner.user.id)).token,
      {
        organizationId: owner.organizationId,
        workspaceId: owner.workspaceId,
      },
    ))!;
    const starter = await createEmployeeInstance(auth.context, {
      workspaceId: owner.workspaceId,
      expectedOwnerId: owner.user.id,
      requestId: randomUUID(),
      profile: { name: '工作台助手', appearance: { accentColor: 'slate' } },
    });

    const output = await build({
      entryPoints: ['apps/web/test/employee-market-page.tsx'],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      outdir: '/employee-market-fixture',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"', 'process.env': '{}' },
      loader: { '.svg': 'dataurl' },
    });
    const files = new Map<string, Uint8Array>(
      output.outputFiles.map((file: { path: string; contents: Uint8Array }) => [
        file.path.slice(file.path.lastIndexOf('/')),
        file.contents,
      ]),
    );
    const iconSprite = renderToStaticMarkup(createElement(DshIconSprite));
    server = createServer(async (incoming, outgoing) => {
      const { pathname } = new URL(incoming.url!, origin);
      const asset = files.get(pathname);
      if (asset) {
        outgoing.setHeader(
          'Content-Type',
          pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
        );
        outgoing.end(asset);
        return;
      }
      if (pathname === '/') {
        outgoing.setHeader('Content-Type', 'text/html; charset=utf-8');
        outgoing.end(
          `<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/employee-market-page.css">
          <style>
            /* The workbench locks document scrolling under the mobile directory. */
            html:has(#chat-sidebar[data-mobile-page]) {
              overflow: hidden;
              scrollbar-gutter: auto;
            }
            body { margin: 0; font: 14px system-ui; --dsw-font-xl-24: 600 24px/32px var(--dsw-font-family); }
            .fixture { display: grid; grid-template-columns: var(--fixture-sidebar-width, 280px) minmax(0, 1fr); height: 100dvh; }
            .fixture[data-collapsed=true] { grid-template-columns: 56px minmax(0, 1fr); }
            .fixture[data-sidebar=false] { grid-template-columns: minmax(0, 1fr); }
            aside { display: flex; flex-direction: column; background: var(--ar-surface-subtle); color: var(--ar-text); }
            aside p { padding-inline: 12px; }
          </style><body>` +
            iconSprite +
            '<div id="root"></div><script type="module" src="/employee-market-page.js"></script></body>',
        );
        return;
      }
      const parts: Buffer[] = [];
      for await (const chunk of incoming) parts.push(Buffer.from(chunk));
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers))
        if (value !== undefined)
          headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      const request = new Request(origin + incoming.url, {
        method: incoming.method,
        headers,
        ...(parts.length ? { body: Buffer.concat(parts) } : {}),
      });
      let result: Response;
      if (pathname === '/fixture-directory') {
        const { workspace } = await readDEntryEmployeeDirectoryProjection(
          auth.context!,
          {
            workspaceId: owner.workspaceId,
            employeeInstanceId: starter.id,
          },
          AbortSignal.timeout(5000),
          { accountWorkspaceOnly: true, accountVmId: randomUUID() },
        );
        result = Response.json({
          ...workspace,
          loginSessionId: auth.context!.sessionId,
          writable: true,
          canAdminister: false,
          employeeProfiles: [],
          sessionModels: [],
        });
      } else if (pathname === '/api/v1/employee-market') {
        result = await (request.method === 'POST' ? hire : catalog)(request);
        if (request.method === 'POST' && dropCommittedHireReply && result.ok) {
          const receipt = await result.clone().json();
          if (receipt.status === 'hired') {
            dropCommittedHireReply = false;
            result = new Response(null, { status: 503 });
          }
        }
      } else if (pathname.endsWith('/sidebar-order'))
        result = await reorder(request);
      else if (pathname.startsWith('/api/v1/employee-instances/')) {
        const [id, sub] = pathname
          .slice('/api/v1/employee-instances/'.length)
          .split('/');
        const options = { params: Promise.resolve({ id: id! }) };
        if (sub === 'content') result = await details(request, options);
        else if (sub === 'lifecycle')
          result = await lifecycle(request, options);
        else
          result = await (request.method === 'PATCH' ? rename : employee)(
            request,
            options,
          );
      } else result = new Response(null, { status: 404 });
      outgoing.writeHead(result.status, Object.fromEntries(result.headers));
      outgoing.end(Buffer.from(await result.arrayBuffer()));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const { chromium } = createRequire(
      new URL('../../../worker/package.json', import.meta.url),
    )('playwright-core');
    browser = await chromium.launch({
      headless: true,
      executablePath:
        process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
        (process.platform === 'darwin'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : chromium.executablePath()),
    });
    await mkdir(evidence, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
    vi.restoreAllMocks();
    await fixture?.close();
  }, 30_000);

  it('keeps a hire from starting if the browser cannot preserve its request', async () => {
    const page = await browser.newPage();
    try {
      await page.addInitScript(() => {
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (this === sessionStorage)
            throw new DOMException('Storage unavailable', 'QuotaExceededError');
          return setItem.call(this, key, value);
        };
      });
      const writes: string[] = [];
      page.on('request', (request) => {
        if (request.method() === 'POST') writes.push(request.url());
      });
      await page.goto(origin);
      await page.getByRole('button', { name: '市场团队', exact: true }).click();
      const dialog = page.getByRole('dialog');
      await dialog
        .getByRole('button', { name: '招聘团队', exact: true })
        .click();
      await dialog
        .getByRole('button', { name: '确认招聘', exact: true })
        .click();
      await dialog
        .getByText('当前浏览器无法保存招聘请求，请允许保存网站数据后重试。', {
          exact: true,
        })
        .waitFor();
      expect(writes).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('clears the hire key after a quota refusal or an uncommitted skills confirmation', async () => {
    const page = await browser.newPage();
    const ids: string[] = [];
    try {
      await page.route('**/api/v1/employee-market', async (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        ids.push(route.request().postDataJSON().requestId);
        if (ids.length === 1) {
          await route.fulfill({
            status: 409,
            json: {
              error: { code: 'QUOTA_EXCEEDED', message: '员工名额不足' },
            },
          });
        } else {
          await route.fulfill({
            json: {
              status: 'confirm_skills',
              skills: [
                {
                  id: randomUUID(),
                  title: '重新安装技能',
                  needsReinstall: true,
                },
              ],
            },
          });
        }
      });
      await page.goto(origin);
      await page.getByRole('button', { name: '市场团队', exact: true }).click();
      const dialog = page.getByRole('dialog');
      const recruit = dialog.getByRole('button', {
        name: '招聘团队',
        exact: true,
      });
      const confirm = dialog.getByRole('button', {
        name: '确认招聘',
        exact: true,
      });
      const back = dialog.getByRole('button', {
        name: '返回详情',
        exact: true,
      });
      const pending = () =>
        page.evaluate(() =>
          Object.keys(sessionStorage).filter((key) =>
            key.startsWith('allrice.employee-market.request/'),
          ),
        );
      await recruit.click();
      await confirm.click();
      await dialog.getByRole('alert').waitFor();
      expect(await pending()).toEqual([]);
      await back.click();
      await recruit.click();
      await confirm.click();
      await dialog.getByText(/之前卸载过「重新安装技能」/).waitFor();
      expect(await pending()).toEqual([]);
      await back.click();
      await recruit.waitFor();
      expect(ids).toHaveLength(2);
      expect(ids[1]).not.toBe(ids[0]);
    } finally {
      await page.close();
    }
  });

  it('confirms one team, shows it on the sidebar, drags and renames through the refresh', async () => {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    page.setDefaultTimeout(8_000);
    try {
      await page.goto(origin);
      const market = page.getByRole('region', {
        name: '员工市场',
        exact: true,
      });
      await market
        .getByRole('tab', { name: '团队招聘 4', exact: true })
        .waitFor();
      expect(
        await market
          .getByRole('button', { name: '科研团队', exact: true })
          .count(),
      ).toBe(0);
      expect(
        await market
          .getByRole('button', { name: '招聘团队', exact: true })
          .count(),
      ).toBe(0);
      await market
        .getByRole('button', { name: '市场团队', exact: true })
        .click();
      const detail = page.getByRole('dialog');
      await detail
        .getByRole('heading', { name: '协作方式', exact: true })
        .waitFor();
      await detail
        .getByRole('button', { name: '自媒体内容官', exact: true })
        .click();
      await detail
        .getByRole('heading', { name: '岗位使命', exact: true })
        .waitFor();
      await detail
        .getByRole('button', { name: '‹ 返回团队详情', exact: true })
        .click();
      await detail
        .getByRole('button', { name: '招聘团队', exact: true })
        .click();
      const requestIds: string[] = [];
      page.on('request', (request) => {
        if (
          request.method() === 'POST' &&
          new URL(request.url()).pathname === '/api/v1/employee-market'
        )
          requestIds.push(request.postDataJSON().requestId);
      });
      dropCommittedHireReply = true;
      await detail
        .getByRole('button', { name: '确认招聘', exact: true })
        .click();
      await detail.getByRole('alert').waitFor();
      await page.reload();
      await market
        .getByRole('button', { name: '市场团队', exact: true })
        .click();
      const resume = detail.getByRole('button', {
        name: '继续上次招聘',
        exact: true,
      });
      const confirm = detail.getByRole('button', {
        name: '确认招聘',
        exact: true,
      });
      let refusal = 404;
      const refuseReplay = (route: Route) =>
        route.request().method() === 'POST'
          ? route.fulfill({
              status: refusal,
              ...(refusal === 403 && {
                headers: {
                  'x-allrice-employee-market-result': 'not-committed',
                },
              }),
              json: {
                error: {
                  code:
                    refusal === 403
                      ? 'AUTHORIZATION_DENIED'
                      : 'RESOURCE_NOT_FOUND',
                },
              },
            })
          : route.fallback();
      await page.route('**/api/v1/employee-market', refuseReplay);
      for (const status of [404, 403]) {
        refusal = status;
        await resume.click();
        await confirm.click();
        await detail.getByRole('alert').waitFor();
        await detail
          .getByRole('button', { name: '返回详情', exact: true })
          .click();
      }
      await page.unroute('**/api/v1/employee-market', refuseReplay);
      await resume.click();
      await confirm.click();
      await detail.waitFor({ state: 'hidden' });
      expect(requestIds).toHaveLength(4);
      expect(new Set(requestIds).size).toBe(1);
      const hires = await fixture.db`
        select request_id,employee_instance_id from allrice_employee_market_hires
        where owner_id=${owner.user.id}
      `;
      expect(hires).toHaveLength(2);
      expect(hires.every((row) => row.request_id === requestIds[0])).toBe(true);
      const sidebar = page.getByRole('complementary', { name: '工作台侧栏' });
      const rows = sidebar.locator('[data-employee-heading]');
      const name = '自媒体内容官';
      const first = sidebar.getByRole('treeitem', { name, exact: true });
      await first.waitFor();
      expect(
        await rows.first().getByRole('treeitem').getAttribute('aria-label'),
      ).toBe(name);
      expect((await first.boundingBox())?.height).toBe(48);
      const move = sidebar.getByRole('treeitem', {
        name: '工作台助手',
        exact: true,
      });
      const firstName = () =>
        rows.first().getByRole('treeitem').getAttribute('aria-label');
      const orderPath = '/api/v1/employee-instances/sidebar-order';
      const orderPattern = '**' + orderPath;
      const readIds = () =>
        rows.evaluateAll((items) =>
          items.map((row) => (row as HTMLElement).dataset.employeeHeading!),
        );
      for (const result of [
        'network-error',
        'switch-session',
        'conflict',
        'saved',
      ] as const) {
        const entered = testGate<Route>();
        const release = testGate();
        const handler = async (route: Route) => {
          expect(route.request().method()).toBe('PATCH');
          entered.resolve(route);
          await release.promise;
          if (result === 'network-error') await route.abort('failed');
          else if (result === 'switch-session')
            await route.abort('aborted').catch(() => {});
          else await route.continue();
        };
        await page.route(orderPattern, handler);
        const frame = await page.evaluateHandle(() => ({
          orderAfterDrop: new Promise<string | null>((resolve) => {
            window.addEventListener(
              'drop',
              () => {
                requestAnimationFrame(() => {
                  resolve(
                    document
                      .querySelector(
                        '[data-employee-heading] [role="treeitem"]',
                      )
                      ?.getAttribute('aria-label') ?? null,
                  );
                });
              },
              { capture: true, once: true },
            );
          }),
        }));
        try {
          const priorIds = await readIds();
          const firstBox = (await first.boundingBox())!;
          const moveBox = (await move.boundingBox())!;
          await page.mouse.move(moveBox.x + 10, moveBox.y + 10);
          await page.mouse.down();
          await page.mouse.move(firstBox.x + 13, firstBox.y + 5, { steps: 14 });
          await page.mouse.move(firstBox.x + 16, firstBox.y + 5);
          await page.mouse.up();
          const paused = await entered.promise;
          expect(
            await frame.evaluate(({ orderAfterDrop }) => orderAfterDrop),
          ).toBe('工作台助手');
          expect(await firstName()).toBe('工作台助手');
          const notice = sidebar.getByRole('status');
          if (result === 'network-error') {
            release.resolve();
            await notice.filter({ hasText: 'Failed to fetch' }).waitFor();
            expect(await readIds()).toEqual(priorIds);
          } else if (result === 'switch-session') {
            const aborted = page.waitForEvent(
              'requestfailed',
              (request) => request === paused.request(),
            );
            const oldLogin = auth.context!.sessionId!;
            expect(
              paused.request().headers()['x-allrice-expected-session-id'],
            ).toBe(oldLogin);
            auth.context = (await authenticateSession(
              (await createSession(owner.user.id)).token,
              {
                organizationId: owner.organizationId,
                workspaceId: owner.workspaceId,
              },
            ))!;
            expect(auth.context.sessionId).not.toBe(oldLogin);
            const stale = await page.request.patch(origin + orderPath, {
              headers: { origin, 'x-allrice-expected-session-id': oldLogin },
              data: paused.request().postDataJSON(),
            });
            expect(stale.status()).toBe(401);
            await page.evaluate(() =>
              window.dispatchEvent(new Event('fixture-directory-changed')),
            );
            expect((await aborted).failure()?.errorText).toBe(
              'net::ERR_ABORTED',
            );
            expect(await readIds()).toEqual(priorIds);
            expect(await notice.count()).toBe(0);
          } else {
            const receipt = page.waitForResponse(
              (response) => response.request() === paused.request(),
            );
            if (result === 'conflict') {
              const { workspaceId, expectedRevision } = paused
                .request()
                .postDataJSON();
              const concurrentIds = [
                priorIds[0],
                ...priorIds.slice(1).reverse(),
              ];
              const competing = await page.request.patch(origin + orderPath, {
                headers: { origin },
                data: {
                  workspaceId,
                  expectedRevision,
                  employeeInstanceIds: concurrentIds,
                },
              });
              expect(competing.status()).toBe(200);
              release.resolve();
              const conflict = await receipt;
              expect(conflict.status()).toBe(409);
              expect((await conflict.json()).employeeInstanceIds).toEqual(
                concurrentIds,
              );
              await notice.filter({ hasText: '员工顺序已更新' }).waitFor();
              expect(await readIds()).toEqual(concurrentIds);
            } else {
              release.resolve();
              expect((await receipt).status()).toBe(200);
              expect(await firstName()).toBe('工作台助手');
            }
          }
        } finally {
          release.resolve();
          await frame.dispose();
          await page.unroute(orderPattern, handler);
        }
      }
      await page.reload();
      await expect
        .poll(() =>
          rows.first().getByRole('treeitem').getAttribute('aria-label'),
        )
        .toBe('工作台助手');
      await first.hover();
      await sidebar.getByRole('button', { name: name + '的员工操作' }).click();
      await page.getByRole('menuitem', { name: '员工详情' }).waitFor();
      expect(
        (await page.getByRole('menuitem').allTextContents()).map((item) =>
          item.trim(),
        ),
      ).toEqual(['员工详情', '重命名', '归档员工']);
      await page.getByRole('menuitem', { name: '重命名' }).click();
      const before = (
        await fixture.db`select profile,revision from allrice_employee_instances
        where owner_id=${owner.user.id} and profile->>'name'=${name}`
      )[0]!;
      await page.getByLabel('员工名字', { exact: true }).fill('内容策划');
      const renameRequest = page.waitForRequest(
        (request) =>
          request.method() === 'PATCH' &&
          new URL(request.url()).pathname.startsWith(
            '/api/v1/employee-instances/',
          ),
      );
      await page.getByRole('button', { name: '保存', exact: true }).click();
      expect((await renameRequest).postDataJSON().expectedSource).toMatchObject(
        {
          employeeVersionId: expect.any(String),
        },
      );
      await sidebar
        .getByRole('treeitem', { name: '内容策划', exact: true })
        .waitFor();
      const after = (
        await fixture.db`select profile,revision from allrice_employee_instances
        where owner_id=${owner.user.id} and profile->>'name'='内容策划'`
      )[0]!;
      expect(after.profile).toEqual({ ...before.profile, name: '内容策划' });
      expect(after.revision).toBe(before.revision + 1);
    } finally {
      dropCommittedHireReply = false;
      await page.close();
    }
  }, 30_000);

  it('discards employee shortcuts and hiring actions when the directory withdraws authority', async () => {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    const releaseRead = testGate();
    const readRequested = testGate();
    const name = '工作台助手';
    let target: string | undefined;
    let writable = true;
    let showEmployee = true;
    const mutations: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (
        request.method() !== 'GET' &&
        (path.startsWith('/api/v1/employee-instances/') ||
          path === '/api/v1/employee-market')
      )
        mutations.push(path);
    });
    const refresh = () =>
      page.evaluate(() =>
        window.dispatchEvent(new Event('fixture-directory-changed')),
      );
    const row = page.getByRole('treeitem', { name, exact: true });
    const action = async (item: string) => {
      await row.hover();
      await page
        .getByRole('button', { name: name + '的员工操作', exact: true })
        .click();
      await page.getByRole('menuitem', { name: item, exact: true }).click();
    };
    try {
      await page.route('**/fixture-directory', async (route) => {
        const reply = await route.fetch();
        const directory = (await reply.json()) as {
          employees: { instanceId: string }[];
        };
        await route.fulfill({
          response: reply,
          json: {
            ...directory,
            writable,
            employees: showEmployee
              ? directory.employees
              : directory.employees.filter(
                  ({ instanceId }) => instanceId !== target,
                ),
          },
        });
      });
      await page.goto(origin);
      await row.waitFor();
      target = (await row.getAttribute('data-row-key'))!.slice(
        'workspace:'.length,
      );
      await page.route(
        (url) => url.pathname === '/api/v1/employee-instances/' + target,
        async (route) => {
          const reply = await route.fetch();
          readRequested.resolve();
          await releaseRead.promise;
          await route.fulfill({ response: reply }).catch(() => {});
        },
      );
      await action('重命名');
      const renameDialog = page.getByRole('dialog', {
        name: '重命名',
        exact: true,
      });
      await renameDialog.waitFor();
      await readRequested.promise;
      showEmployee = false;
      await refresh();
      await row.waitFor({ state: 'hidden' });
      await renameDialog.waitFor({ state: 'hidden' });
      releaseRead.resolve();

      showEmployee = true;
      await refresh();
      await action('归档员工');
      const archiveDialog = page.getByRole('dialog', {
        name: '归档“工作台助手”？',
        exact: true,
      });
      await archiveDialog.waitFor();
      writable = false;
      await refresh();
      await archiveDialog.waitFor({ state: 'hidden' });
      expect(await row.getAttribute('aria-keyshortcuts')).toBeNull();
      expect(
        await row.evaluate((node) =>
          node.closest('[data-employee-heading]')?.getAttribute('draggable'),
        ),
      ).toBe('false');

      await page.getByRole('button', { name: '市场团队', exact: true }).click();
      const marketDetails = page.getByRole('dialog', {
        name: '市场团队',
        exact: true,
      });
      await marketDetails.waitFor();
      expect(
        await marketDetails
          .getByRole('button', { name: /^招聘团队$|^再次招聘$/ })
          .count(),
      ).toBe(0);
      expect(mutations).toEqual([]);
    } finally {
      releaseRead.resolve();
      await page.close();
    }
  }, 30_000);

  it('renders the five and ten card views and detail geometry in both widths and themes', async () => {
    await fixture.db`insert into allrice_organization_industry_packs
      (organization_id,pack_id,pack_version,release_digest,updated_by,reason)
      values(${owner.organizationId},${MATERIALS_SCIENCE_PACK_ID},'1.0.0',${'sha256:' + 'a'.repeat(64)},${owner.user.id},'isolated browser fixture')`;
    for (const width of [1440, 390])
      for (const theme of ['light', 'dark']) {
        const page = await browser.newPage({
          viewport: { width, height: 900 },
          colorScheme: theme as 'light' | 'dark',
          reducedMotion: 'reduce',
        });
        try {
          await page.goto(origin + '/?theme=' + theme);
          await page
            .getByRole('tab', { name: '团队招聘 5', exact: true })
            .waitFor();
          const market = page.getByRole('region', {
            name: '员工市场',
            exact: true,
          });
          const expectNoHorizontalOverflow = async () => {
            const viewport = await market.evaluate((element) => ({
              width: window.innerWidth,
              rootClient: document.documentElement.clientWidth,
              rootScroll: document.documentElement.scrollWidth,
              marketClient: element.clientWidth,
              marketScroll: element.scrollWidth,
            }));
            expect(viewport.width).toBe(width);
            // A reserved scrollbar gutter can make the document narrower than the viewport.
            expect(viewport.rootScroll).toBeLessThanOrEqual(
              viewport.rootClient,
            );
            expect(viewport.marketScroll).toBe(viewport.marketClient);
          };
          await expectNoHorizontalOverflow();
          expect(
            await market.evaluate((element) =>
              element.ownerDocument.body.hasAttribute('data-ds-dark-theme'),
            ),
          ).toBe(theme === 'dark');
          const back = market.getByRole('button', {
            name: '返回聊天',
            exact: true,
          });
          expect(await back.getAttribute('data-variant')).toBe('outline');
          expect((await back.locator('svg').boundingBox())?.width).toBe(16);
          expect(
            await back.evaluate((button) => {
              const topbar = getComputedStyle(button.parentElement!);
              return [
                topbar.minBlockSize,
                topbar.paddingBlockStart,
                topbar.paddingInlineStart,
                topbar.borderBlockEndWidth,
              ];
            }),
          ).toEqual(['56px', '8px', width === 1440 ? '24px' : '16px', '1px']);
          const header = market.getByRole('heading', {
            name: '员工市场',
            exact: true,
          });
          const layout = await header.evaluate((title) => {
            const header = title.closest('header')!;
            const subtitle = header.querySelector('p')!;
            const inner = getComputedStyle(header.parentElement!);
            return {
              titleSize: getComputedStyle(title).fontSize,
              subtitleSize: getComputedStyle(subtitle).fontSize,
              subtitleColor: getComputedStyle(subtitle).color,
              headerSpace: getComputedStyle(header).marginBlockEnd,
              maxWidth: inner.maxInlineSize,
              sidePadding: parseFloat(inner.paddingInlineStart),
            };
          });
          expect(layout).toMatchObject({
            titleSize: '24px',
            subtitleSize: '14px',
            headerSpace: width === 1440 ? '24px' : '16px',
            maxWidth: '1248px',
            sidePadding: width === 1440 ? 40 : 16,
          });
          const tabs = market.getByRole('tablist', { name: '招聘类型' });
          expect(await tabs.getAttribute('data-variant')).toBeNull();
          const activeTab = tabs.getByRole('tab', {
            name: '团队招聘 5',
            exact: true,
          });
          const segmented = await activeTab.evaluate((tab) => {
            const track = getComputedStyle(tab.parentElement!);
            const selected = getComputedStyle(tab, '::before');
            const count = getComputedStyle(tab.lastElementChild!);
            return {
              trackRadius: parseFloat(track.borderTopLeftRadius),
              selectedRadius: parseFloat(selected.borderTopLeftRadius),
              selectedFill: selected.backgroundColor,
              trackFill: track.backgroundColor,
              tabSize: getComputedStyle(tab).fontSize,
              countSize: count.fontSize,
              countColor: count.color,
              countDigits: count.fontVariantNumeric,
            };
          });
          expect(segmented.trackRadius).toBeGreaterThan(0);
          expect(segmented.selectedRadius).toBeGreaterThan(0);
          expect(segmented.selectedFill).not.toBe(segmented.trackFill);
          expect(segmented).toMatchObject({
            selectedFill: expect.not.stringMatching(/^rgba\(0, 0, 0, 0\)$/),
            trackFill: expect.not.stringMatching(/^rgba\(0, 0, 0, 0\)$/),
            tabSize: '14px',
            countSize: '14px',
            countColor: layout.subtitleColor,
            countDigits: 'tabular-nums',
          });
          const rail = market.getByRole('navigation', { name: '职能' });
          const all = rail.getByRole('button', { name: '全部 5', exact: true });
          expect(await all.getAttribute('aria-pressed')).toBe('true');
          const facet = await all.evaluate((button) => {
            const style = getComputedStyle(button);
            const highlight = getComputedStyle(button, '::before');
            const probe = document.createElement('span');
            probe.style.backgroundColor =
              'var(--dsw-alias-interactive-bg-active)';
            button.appendChild(probe);
            const active = getComputedStyle(probe).backgroundColor;
            probe.remove();
            return {
              fontSize: style.fontSize,
              divider: getComputedStyle(button.parentElement!)
                .borderInlineEndWidth,
              border: highlight.borderTopColor,
              fill: highlight.backgroundColor,
              active,
            };
          });
          expect(facet.fontSize).toBe('14px');
          expect(facet.divider).toBe(width === 1440 ? '1px' : '0px');
          expect(facet.border).toBe('rgba(0, 0, 0, 0)');
          expect(facet.fill).toBe(facet.active);
          expect(
            await market
              .getByText('从市场调研与内容生产，到品牌策略与传播提案。', {
                exact: true,
              })
              .evaluate(
                (description) => getComputedStyle(description).fontSize,
              ),
          ).toBe('14px');
          const hiredMarker = (label: string) =>
            page
              .getByRole('button', { name: new RegExp('^' + label) })
              .locator('span')
              .first()
              .evaluate(
                (element) => getComputedStyle(element, '::before').content,
              );
          expect(await hiredMarker('已招团队')).toBe('none');
          expect(
            await page
              .getByRole('button', { name: '科研团队', exact: true })
              .count(),
          ).toBe(1);
          const cardEdge = await page
            .getByRole('button', { name: '科研团队', exact: true })
            .evaluate((element) => getComputedStyle(element).borderTopWidth);
          expect(cardEdge).toBe('1px');

          const suffix = width + '-' + theme;
          await page.screenshot({
            path: resolve(evidence, 'teams-' + suffix + '.png'),
            animations: 'disabled',
          });
          await page
            .getByRole('button', { name: '科研团队', exact: true })
            .click();
          const dialog = page.getByRole('dialog');
          await dialog
            .getByRole('heading', { name: '岗位配置', exact: true })
            .waitFor();
          expect((await dialog.boundingBox())?.width).toBe(
            Math.min(656, width - 32),
          );
          expect(
            await dialog.getByText('①', { exact: true }).count(),
          ).toBeGreaterThan(0);
          const closeIcon = dialog
            .getByRole('button', { name: '关闭弹框', exact: true })
            .locator('svg use');
          expect(
            await closeIcon.evaluate(
              (icon: SVGUseElement) => icon.getBBox().width,
            ),
          ).toBeGreaterThan(0);
          await page.screenshot({
            path: resolve(evidence, 'team-detail-' + suffix + '.png'),
            animations: 'disabled',
          });
          await page.keyboard.press('Escape');
          await page
            .getByRole('tab', { name: '岗位招聘 10', exact: true })
            .click();
          expect(await hiredMarker('已招岗位')).toBe('none');
          const role = page.getByRole('button', {
            name: '材料科研计算专家',
            exact: true,
          });
          await role.waitFor();
          const selectedRoleTab = tabs.getByRole('tab', {
            name: '岗位招聘 10',
            exact: true,
          });
          expect(await selectedRoleTab.getAttribute('aria-selected')).toBe(
            'true',
          );
          await expectNoHorizontalOverflow();
          expect(
            (await role.locator('svg[data-employee-avatar]').boundingBox())
              ?.width,
          ).toBe(32);
          await page.screenshot({
            path: resolve(evidence, 'roles-' + suffix + '.png'),
            animations: 'disabled',
          });
        } finally {
          await page.close();
        }
      }
  }, 60_000);

  it('withdraws an open research detail when the account directory reports a closed pack', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(origin);
      const research = page.getByRole('button', {
        name: '科研团队',
        exact: true,
      });
      await research.click();
      const details = page.getByRole('dialog');
      await details.waitFor();
      // Deliver a directory change with the same employee roster.
      await fixture.db`update allrice_organization_industry_packs set enabled=false
        where organization_id=${owner.organizationId} and pack_id=${MATERIALS_SCIENCE_PACK_ID}`;
      await page.evaluate(() =>
        window.dispatchEvent(new Event('fixture-directory-changed')),
      );
      await details.waitFor({ state: 'hidden' });
      await research.waitFor({ state: 'hidden' });
      await page.getByRole('tab', { name: '岗位招聘 8', exact: true }).click();
      expect(
        await page
          .getByRole('button', { name: '材料科研计算专家', exact: true })
          .count(),
      ).toBe(0);
    } finally {
      await fixture.db`update allrice_organization_industry_packs set enabled=true
        where organization_id=${owner.organizationId} and pack_id=${MATERIALS_SCIENCE_PACK_ID}`;
      await page.close();
    }
  });

  it('checks a committed research hire after the pack closes and the page reloads', async () => {
    await fixture.db`insert into allrice_organization_industry_packs
      (organization_id,pack_id,pack_version,release_digest,updated_by,reason)
      values(${owner.organizationId},${MATERIALS_SCIENCE_PACK_ID},'1.0.0',${'sha256:' + 'a'.repeat(64)},${owner.user.id},'isolated receipt fixture')
      on conflict (organization_id,pack_id) do update set enabled=true`;
    const page = await browser.newPage();
    const hiringRequests: string[] = [];
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        new URL(request.url()).pathname === '/api/v1/employee-market'
      )
        hiringRequests.push(request.postDataJSON().requestId);
    });
    try {
      await page.goto(origin);
      const science = page.getByRole('button', {
        name: '科研团队',
        exact: true,
      });
      await science.click();
      const detail = page.getByRole('dialog');
      await detail
        .getByRole('button', { name: '招聘团队', exact: true })
        .click();
      dropCommittedHireReply = true;
      await detail
        .getByRole('button', { name: '确认招聘', exact: true })
        .click();
      await detail.getByRole('alert').waitFor();
      expect(hiringRequests).toHaveLength(1);
      const requestId = hiringRequests[0]!;
      const committed = () => fixture.db`
        select employee_instance_id from allrice_employee_market_hires
        where owner_id=${owner.user.id} and request_id=${requestId}
        order by position
      `;
      const before = await committed();
      expect(before).toHaveLength(2);

      await fixture.db`update allrice_organization_industry_packs set enabled=false
        where organization_id=${owner.organizationId} and pack_id=${MATERIALS_SCIENCE_PACK_ID}`;
      await page.evaluate(() =>
        window.dispatchEvent(new Event('fixture-directory-changed')),
      );
      await detail.waitFor({ state: 'hidden' });
      await page.reload();
      const check = page.getByRole('button', {
        name: '核对招聘结果',
        exact: true,
      });
      await check.waitFor();
      expect(await science.count()).toBe(0);
      const lookup = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          response.request().method() === 'GET' &&
          url.pathname === '/api/v1/employee-market' &&
          url.searchParams.get('receiptId') === requestId
        );
      });
      void lookup.catch(() => {});
      await check.click();
      expect((await lookup).status()).toBe(200);
      await page
        .getByText('已核对招聘结果，共 2 位员工。', { exact: true })
        .waitFor();
      await check.waitFor({ state: 'hidden' });
      expect(hiringRequests).toEqual([requestId]);
      expect(await committed()).toEqual(before);
      expect(await science.count()).toBe(0);
    } finally {
      dropCommittedHireReply = false;
      await fixture.db`update allrice_organization_industry_packs set enabled=true
        where organization_id=${owner.organizationId} and pack_id=${MATERIALS_SCIENCE_PACK_ID}`;
      await page.close();
    }
  });

  it('fits the new employee shortcut across sidebar widths and opens the existing creator', async () => {
    for (const width of [1440, 390]) {
      for (const theme of ['light', 'dark'] as const) {
        const mobile = width === 390;
        const page = await browser.newPage({
          viewport: { width, height: mobile ? 844 : 900 },
          colorScheme: theme,
        });
        try {
          await page.goto(`${origin}/?theme=${theme}&market=closed`);
          if (mobile)
            await page.getByRole('button', { name: '切换侧栏' }).click();
          const sidebar = page.locator('#chat-sidebar');
          const brand = sidebar.getByRole('img', { name: 'Allrice Workspace' });
          const shortcut = sidebar.getByRole('button', {
            name: '新员工',
            exact: true,
          });
          const collapse = sidebar.getByRole('button', {
            name: '收起侧边栏',
            exact: true,
          });
          await shortcut.waitFor();
          if (!mobile) expect((await sidebar.boundingBox())!.width).toBe(280);
          if (!mobile)
            await page.locator('main.fixture').evaluate((main) => {
              main.style.setProperty('--fixture-sidebar-width', '264px');
            });
          const visibleSidebar = mobile
            ? sidebar.locator(':scope > div').last()
            : sidebar;
          expect((await visibleSidebar.boundingBox())!.width).toBe(
            mobile ? 390 : 264,
          );
          if (mobile)
            expect(
              await visibleSidebar.evaluate((directory) => ({
                viewport: document.documentElement.clientWidth,
                document: document.documentElement.scrollWidth,
                directory: directory.scrollWidth,
              })),
            ).toEqual({ viewport: 390, document: 390, directory: 390 });
          const logo = await brand.evaluate((element) => {
            const [mark, wordmark, label] = element.children;
            const word = wordmark!.getBoundingClientRect();
            const subtitle = label!.getBoundingClientRect();
            return {
              starWidth: mark!.getBoundingClientRect().width,
              starHeight: mark!.getBoundingClientRect().height,
              wordBottom: word.bottom,
              labelTop: subtitle.top,
              labelIndent: subtitle.left - word.left,
              subtitle: label!.textContent,
              font: getComputedStyle(label!.querySelector('text')!).fontSize,
              border: getComputedStyle(label!).borderLeftWidth,
            };
          });
          expect(logo).toMatchObject({
            starWidth: 28,
            starHeight: 28,
            labelIndent: 0,
            subtitle: 'WORKSPACE',
            font: '8.5px',
            border: '0px',
          });
          expect(logo.labelTop).toBeGreaterThan(logo.wordBottom);
          const [logoBox, actionBox, collapseBox] = await Promise.all([
            brand.boundingBox(),
            shortcut.boundingBox(),
            collapse.boundingBox(),
          ]);
          expect(actionBox).toMatchObject({
            width: mobile ? 86 : 76,
            height: mobile ? 32 : 28,
          });
          expect(actionBox!.x).toBeGreaterThan(logoBox!.x + logoBox!.width);
          expect(
            collapseBox!.x - actionBox!.x - actionBox!.width,
          ).toBeGreaterThanOrEqual(9.5);
          expect(
            Math.abs(
              actionBox!.y +
                actionBox!.height / 2 -
                logoBox!.y -
                logoBox!.height / 2,
            ),
          ).toBeLessThanOrEqual(0.5);
          const style = await shortcut.evaluate((button) => {
            const paint = getComputedStyle(button, '::before');
            return {
              font: getComputedStyle(button).fontSize,
              gap: getComputedStyle(button).columnGap,
              radius: paint.borderRadius,
              border: paint.borderColor,
              fill: paint.backgroundColor,
            };
          });
          expect(style).toMatchObject({
            font: mobile ? '13px' : '12px',
            gap: '3px',
            radius: '999px',
            border: 'rgba(0, 0, 0, 0)',
          });
          expect(style.fill).not.toBe('rgba(0, 0, 0, 0)');
          await visibleSidebar.screenshot({
            path: resolve(
              evidence,
              `new-employee-${mobile ? 390 : 264}-${theme}.png`,
            ),
            animations: 'disabled',
          });
          await shortcut.hover();
          await expect
            .poll(() =>
              shortcut.evaluate(
                (button) =>
                  getComputedStyle(button, '::before').backgroundColor,
              ),
            )
            .not.toBe(style.fill);

          await shortcut.click();
          const dialog = page.getByRole('dialog', { name: '创建 AI 员工' });
          await dialog.waitFor();
          await dialog.getByRole('button', { name: '关闭' }).click();
          await dialog.waitFor({ state: 'hidden' });
          await expect
            .poll(() =>
              shortcut.evaluate((button) => button === document.activeElement),
            )
            .toBe(true);
          await collapse.click();
          await shortcut.waitFor({ state: 'hidden' });
          await brand.waitFor({ state: 'hidden' });
          if (mobile) {
            await sidebar.waitFor({ state: 'hidden' });
          } else {
            await page.mouse.move(300, 300);
            const expand = sidebar.getByRole('button', {
              name: '展开侧边栏',
              exact: true,
            });
            const rail = (await sidebar.boundingBox())!;
            const mark = (await expand.locator('svg').boundingBox())!;
            expect(rail.width).toBe(56);
            expect(mark.width).toBe(24);
            expect(
              Math.abs(mark.x + mark.width / 2 - rail.x - rail.width / 2),
            ).toBeLessThanOrEqual(0.5);
            await expand.click();
            await shortcut.waitFor();
          }
        } finally {
          await page.close();
        }
      }
    }
  });

  it('withholds both creation entries in a read-only workbench', async () => {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
    });
    try {
      await page.route('**/fixture-directory', async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), writable: false },
        });
      });
      await page.goto(`${origin}/?market=closed`);
      await page.getByRole('button', { name: '切换侧栏' }).click();
      const sidebar = page.locator('#chat-sidebar');
      await sidebar.getByRole('img', { name: 'Allrice Workspace' }).waitFor();
      expect(
        await sidebar
          .getByRole('button', { name: '新员工', exact: true })
          .count(),
      ).toBe(0);
      await sidebar
        .getByRole('button', { name: '员工市场', exact: true })
        .click();
      const market = page.getByRole('region', {
        name: '员工市场',
        exact: true,
      });
      await market
        .getByRole('heading', { name: '员工市场', exact: true })
        .waitFor();
      expect(
        await market
          .getByRole('button', { name: '创建员工', exact: true })
          .count(),
      ).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('keeps the sidebar footer compact and reuses one market load across navigation', async () => {
    for (const width of [1440, 390]) {
      for (const colorScheme of ['light', 'dark'] as const) {
        const page = await browser.newPage({
          viewport: { width, height: width === 390 ? 844 : 900 },
          colorScheme,
        });
        const load = testGate();
        let reads = 0;
        await page.route('**/api/v1/employee-market?*', async (route) => {
          reads++;
          await load.promise;
          await route.continue().catch(() => {});
        });
        try {
          await page.goto(`${origin}/?theme=${colorScheme}&market=closed`);
          const sidebar = page.locator('#chat-sidebar');
          const openSidebar = page.getByRole('button', { name: '切换侧栏' });
          if (width === 390) await openSidebar.click();
          const marketLink = sidebar.getByRole('button', {
            name: '员工市场',
            exact: true,
          });
          await marketLink.waitFor();
          expect(await sidebar.getByText(/^我的员工/).count()).toBe(0);
          expect(
            await sidebar
              .getByRole('button', { name: '创建员工', exact: true })
              .count(),
          ).toBe(0);
          const footer = sidebar.locator('[data-sidebar-footer]');
          const settings = (await footer
            .getByRole('button', { name: '设置' })
            .boundingBox())!;
          const archive = footer.getByRole('button', { name: '查看归档' });
          const archived = (await archive.boundingBox())!;
          expect(
            Math.abs(
              settings.y +
                settings.height / 2 -
                archived.y -
                archived.height / 2,
            ),
          ).toBeLessThanOrEqual(0.5);
          expect(archived.x).toBeGreaterThan(settings.x);
          expect(await archive.getAttribute('aria-pressed')).toBe('false');
          await page.screenshot({
            path: resolve(
              evidence,
              `market-sidebar-${width}-${colorScheme}.png`,
            ),
            animations: 'disabled',
          });
          const employee = sidebar.getByRole('treeitem', {
            name: '工作台助手',
            exact: true,
          });
          await employee.hover();
          await sidebar
            .getByRole('button', { name: '工作台助手的员工操作' })
            .click();
          const item = page.getByRole('menuitem', {
            name: '员工详情',
            exact: true,
          });
          await item.waitFor();
          for (const name of ['员工详情', '重命名', '归档员工']) {
            const geometry = await page
              .getByRole('menuitem', { name, exact: true })
              .evaluate((row) => {
                const [icon, label] = row.children;
                const left = document.createRange();
                left.selectNodeContents(label!);
                return {
                  gap:
                    left.getBoundingClientRect().left -
                    icon!.getBoundingClientRect().right,
                  align: getComputedStyle(row).justifyContent,
                };
              });
            expect(geometry.align).toBe('flex-start');
            expect(geometry.gap).toBeGreaterThanOrEqual(7.5);
            expect(geometry.gap).toBeLessThanOrEqual(10.5);
          }
          await item.press('Escape');
          await marketLink.hover();
          await expect.poll(() => reads).toBe(1);
          await marketLink.click();
          const market = page.getByRole('region', {
            name: '员工市场',
            exact: true,
          });
          const loading = market.getByRole('status', {
            name: '正在加载员工市场',
          });
          await loading.waitFor();
          expect(await loading.getAttribute('aria-busy')).toBe('true');
          expect(
            (await market.getByRole('tab').allTextContents()).map((label) =>
              label.trim(),
            ),
          ).toEqual(['团队招聘', '岗位招聘']);
          const placeholders = await loading.evaluate((status) => {
            const [filters, cards] = status.firstElementChild!.children;
            const left = filters!.getBoundingClientRect();
            const right = cards!.getBoundingClientRect();
            return {
              separated: left.right < right.left,
              stacked: left.bottom <= right.top,
              border: getComputedStyle(filters!).borderInlineEndWidth,
              animation: getComputedStyle(filters!.querySelector('span')!)
                .animationDuration,
            };
          });
          expect(placeholders.animation).not.toBe('0s');
          expect(
            width === 390 ? placeholders.stacked : placeholders.separated,
          ).toBe(true);
          if (width === 1440) expect(placeholders.border).toBe('1px');
          const create = market.getByRole('button', {
            name: '创建员工',
            exact: true,
          });
          const title = (await market
            .getByRole('heading', { name: '员工市场', exact: true })
            .boundingBox())!;
          const action = (await create.boundingBox())!;
          expect(action.height).toBe(36);
          expect(Math.abs(title.y - action.y)).toBeLessThanOrEqual(0.5);
          expect(action.x).toBeGreaterThan(title.x);
          expect(action.x + action.width).toBeLessThanOrEqual(width);
          await page.screenshot({
            path: resolve(
              evidence,
              `market-skeleton-${width}-${colorScheme}.png`,
            ),
            animations: 'disabled',
          });
          await create.click();
          const dialog = page.getByRole('dialog', { name: '创建 AI 员工' });
          await dialog.waitFor();
          await dialog.getByRole('button', { name: '关闭' }).click();
          load.resolve();
          await loading.waitFor({ state: 'hidden' });
          await market.getByRole('button', { name: '返回聊天' }).click();
          if (width === 390) await openSidebar.click();
          await marketLink.click();
          await market.getByRole('tab', { name: /^团队招聘 \d/ }).waitFor();
          expect(await loading.count()).toBe(0);
          expect(reads).toBe(1);
        } finally {
          load.resolve();
          await page.close();
        }
      }
    }
  }, 60_000);
});
