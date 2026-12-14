import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';
import type { PlatformEmployeeSummary } from '@allrice/contracts';
import type {
  Browser,
  Page,
} from '../../../worker/node_modules/playwright-core/index.js';
import * as client from '../../../../packages/database/src/core/client.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from '../../../../packages/database/src/runtime.fixture.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
} from '../../../../packages/database/src/identity.ts';
import { tenantAdministrationHttp } from '../../lib/tenant-administration/http';
import { tenantEmployeesHttp } from '../../lib/tenant-administration/tenant-employees-http';
import {
  getEmployeeWorkspace,
  createChatSession,
} from '../../../../packages/database/src/workspace/service.ts';
import { tenantPolicyHttp } from '../../lib/tenant-administration/policy-http';
import { sciencePackHandlers } from '../../lib/d-entry/science-pack-http';
import { tenantResourcesHttp } from '../../lib/tenant-administration/resources-http';
import { tenantValidationHttp } from '../../lib/tenant-administration/validation-http';
import { tenantValidationFixture } from '../../../../packages/database/src/tenant-validation.fixture.ts';
import { employeeAdministrationHttp } from '../../lib/tenant-administration/employee-http';
import { organizationAdministrationHttp } from '../../lib/organization-administration/http';
import { organizationAiDirectoryHttp } from '../../lib/organization-administration/ai-directory-http';
import { platformEmployeeHistoryHttp } from '../../lib/employee-administration/history-http';
import { createOrganizationAiDirectoryFixture } from '../../../../packages/database/src/organization-ai-directory.fixture.ts';
import {
  GET as employeeDirectory,
  POST as createEmployeeDraft,
} from '../api/v1/admin/platform-employees/route';
import {
  GET as employeeTestRuns,
  POST as queueEmployeeTest,
} from '../api/v1/admin/platform-employees/[employeeId]/test-runs/route';
import {
  GET as employeeLifecycle,
  POST as employeeLifecycleAction,
} from '../api/v1/admin/platform-employees/[employeeId]/lifecycle/route';
import { createEmployeeAdministrationFixture } from '../../../../packages/database/src/employee-administration.fixture.ts';
import {
  getPlatformEmployee,
  savePlatformEmployeeDraft,
  claimNextPlatformEmployeeTestRun,
  completePlatformEmployeeTestRun,
} from '../../../../packages/database/src/employees/platform-employees.ts';
import {
  frozenPackageSkills,
  readFrozenSkillResource,
} from '../../../../packages/database/src/skill-bundles.ts';

async function openIndependentTools(page: Page) {
  const section = page.locator('details').filter({
    has: page.locator(':scope > summary', { hasText: '单独添加工具' }),
  });
  if ((await section.getAttribute('open')) === null)
    await section.locator(':scope > summary').click();
}

const ports = vi.hoisted(() => ({ context: vi.fn(), storage: vi.fn() }));
vi.mock('../../lib/storage/runtime', () => ({
  getStorageAdapter: ports.storage,
}));
vi.mock('../../lib/identity/session', () => ({
  getRequestContext: ports.context,
}));
const integration =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' &&
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
integration('MET-151 management UI -> HTTP -> real isolated PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>,
    browser: Browser,
    server: Server,
    origin: string;
  let platform: Awaited<ReturnType<typeof principal>>,
    snow: Awaited<ReturnType<typeof principal>>,
    other: Awaited<ReturnType<typeof principal>>;
  const requests: string[] = [],
    failures: string[] = [];
  async function principal(displayName: string, role: 'admin' | 'member') {
    const slug = `t-${randomUUID()}`;
    const input = {
      organizationSlug: slug,
      organizationName: displayName,
      workspaceSlug: 'default',
      workspaceName: 'Default',
      email: `${slug}@example.test`,
      displayName,
      role,
    };
    const p = await ensureBootstrapPortalPrincipal(input, fixture.db),
      session = await createSession(p.user.id);
    return { ...p, input, session };
  }
  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase();
    ports.storage.mockReturnValue(runtimeFixtureStorage(fixture.db));
    vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
    platform = await principal('Platform fixture', 'admin');
    await fixture.db`update allrice_organizations set slug='allrice-platform' where id=${platform.organizationId}`;
    snow = await principal('Snow fixture', 'member');
    other = await principal('Other fixture', 'member');
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', platform.user.email);
    ports.context.mockImplementation(async (request: Request) => {
      const token = request.headers
        .get('cookie')
        ?.match(/fixture_session=([^;]+)/)?.[1];
      return token ? authenticateSession(token) : null;
    });
    const require = createRequire(import.meta.url),
      { build } = createRequire(require.resolve('tsx'))('esbuild');
    const built = await build({
      absWorkingDir: process.cwd(),
      entryPoints: ['apps/web/test/tenant-administration-page.tsx'],
      bundle: true,
      // Preserve shared eager/lazy dependency initialization as production ESM does.
      format: 'esm',
      splitting: true,
      platform: 'browser',
      write: false,
      outdir: '/unused-tenant-admin',
      jsx: 'automatic',
      loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
      define: { 'process.env.NODE_ENV': '"development"', 'process.env': '{}' },
    });
    const js = built.outputFiles.find((f: { path: string }) =>
        f.path.endsWith('/tenant-administration-page.js'),
      ).contents,
      css = built.outputFiles.find((f: { path: string }) =>
        f.path.endsWith('/tenant-administration-page.css'),
      ).contents;
    const assets = new Map<string, Uint8Array>(
      built.outputFiles.map((file: { path: string; contents: Uint8Array }) => [
        file.path.slice(file.path.lastIndexOf('/')),
        file.contents,
      ]),
    );
    server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url!, origin),
          path = url.pathname;
        if (path.startsWith('/api/')) {
          requests.push(`${req.method} ${path}`);
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const headers = new Headers();
          for (const [key, value] of Object.entries(req.headers))
            if (typeof value === 'string') headers.set(key, value);
          const request = new Request(url, {
            method: req.method,
            headers,
            ...(chunks.length
              ? { body: Buffer.concat(chunks).toString('utf8') }
              : {}),
          });
          const parts = path.split('/');
          const result =
            parts[4] === 'organizations'
              ? parts[6] === 'ai-directory' || parts[8] === 'ai-instances'
                ? await organizationAiDirectoryHttp(
                    request,
                    parts[5]!,
                    parts[7],
                    parts[9],
                    parts[10] === 'references'
                      ? {
                          revisionId: parts[11]!,
                          action:
                            parts[12] === 'download' ? 'download' : 'preview',
                        }
                      : undefined,
                  )
                : await organizationAdministrationHttp(
                    request,
                    parts[5],
                    parts[7],
                    parts[6] === 'departments' ? 'departments' : undefined,
                  )
              : parts[4] === 'platform-employees' &&
                  parts[5] === 'history-directory'
                ? await platformEmployeeHistoryHttp(request)
                : parts[4] === 'platform-employees' && parts[6] === 'revisions'
                  ? await platformEmployeeHistoryHttp(
                      request,
                      parts[5],
                      parts[7],
                    )
                  : parts[4] === 'platform-employees'
                    ? !parts[5]
                      ? await (
                          request.method === 'POST'
                            ? createEmployeeDraft
                            : employeeDirectory
                        )(request)
                      : parts[6] === 'test-runs'
                        ? await (
                            request.method === 'POST'
                              ? queueEmployeeTest
                              : employeeTestRuns
                          )(request, {
                            params: Promise.resolve({ employeeId: parts[5]! }),
                          })
                        : parts[6] === 'lifecycle'
                          ? await (
                              request.method === 'POST'
                                ? employeeLifecycleAction
                                : employeeLifecycle
                            )(request, {
                              params: Promise.resolve({
                                employeeId: parts[5]!,
                              }),
                            })
                          : await employeeAdministrationHttp(
                              request,
                              parts[5]!,
                              parts[6] === 'review'
                                ? 'review'
                                : parts[6] === 'publish'
                                  ? 'publish'
                                  : 'save',
                            )
                    : parts[4] === 'platform-skills'
                      ? await employeeAdministrationHttp(
                          request,
                          parts[5]!,
                          'skill',
                        )
                      : ['quotas', 'environments', 'mcp', 'local-mcp'].includes(
                            parts[6] ?? '',
                          )
                        ? await tenantResourcesHttp(
                            request,
                            parts[5]!,
                            parts[6] as
                              'quotas' | 'environments' | 'mcp' | 'local-mcp',
                          )
                        : parts[6] === 'industry-packs'
                          ? request.method === 'PUT'
                            ? await sciencePackHandlers.adminPutIndustryPacks(
                                request,
                                {
                                  params: Promise.resolve({
                                    organizationId: parts[5]!,
                                  }),
                                },
                              )
                            : await sciencePackHandlers.adminGetIndustryPacks(
                                request,
                                {
                                  params: Promise.resolve({
                                    organizationId: parts[5]!,
                                  }),
                                },
                              )
                          : parts[6] === 'employees'
                            ? await tenantEmployeesHttp(request, parts[5]!)
                            : parts[6] === 'validation'
                              ? await tenantValidationHttp(request, parts[5]!)
                              : parts[6] === 'policy'
                                ? await tenantPolicyHttp(request, parts[5]!)
                                : parts[4] === 'tenants' &&
                                    (!parts[6] ||
                                      (parts[6] === 'members' &&
                                        parts[7] &&
                                        parts.length === 8))
                                  ? await tenantAdministrationHttp(
                                      request,
                                      parts[5],
                                      parts[7],
                                    )
                                  : new Response(
                                      '<!DOCTYPE html><title>Not Found</title>',
                                      {
                                        status: 404,
                                        headers: {
                                          'Content-Type': 'text/html',
                                        },
                                      },
                                    );
          res.writeHead(result.status, Object.fromEntries(result.headers));
          res.end(await result.text());
          return;
        }
        res.writeHead(200, {
          'Content-Type': path.endsWith('.js')
            ? 'application/javascript'
            : path === '/app.css'
              ? 'text/css'
              : 'text/html',
        });
        res.end(
          path === '/app.js'
            ? js
            : path === '/app.css'
              ? css
              : (assets.get(path) ??
                '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body style="margin:0;background:#101216"><div id="root"></div><script type="module" src="/app.js"></script></body></html>'),
        );
      } catch (e) {
        failures.push(
          e instanceof Error ? (e.stack ?? e.message) : 'fixture_error',
        );
        res.writeHead(500);
        res.end('{}');
      }
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('fixture_address');
    origin = `http://127.0.0.1:${address.port}`;
    const { chromium } = createRequire(
      resolve(process.cwd(), 'apps/worker/package.json'),
    )('playwright-core');
    browser = await chromium.launch({
      headless: true,
      executablePath:
        process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
        (process.platform === 'darwin'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : chromium.executablePath()),
    });
  }, 120000);
  afterAll(async () => {
    await browser?.close();
    server?.closeAllConnections();
    if (server) await new Promise<void>((done) => server.close(() => done()));
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (fixture) await fixture.close();
    expect(failures).toEqual([]);
  }, 30000);
  async function pageFor(p = platform, width = 1440) {
    const context = await browser.newContext({
      viewport: { width, height: 1000 },
    });
    await context.addCookies([
      { name: 'fixture_session', value: p.session.token, url: origin },
    ]);
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', (e) => failures.push(e.stack ?? e.message));
    await page.goto(origin);
    await page.getByLabel('管理租户').selectOption(snow.organizationId);
    await page.getByRole('button', { name: '租户账号', exact: true }).click();
    await page
      .getByRole('button', { name: '编辑 Snow fixture', exact: true })
      .waitFor();
    return { page, context };
  }
  it.each([1440, 390])(
    'browses real employee instances, shared content and exact template history (%i)',
    async (width) => {
      const admin = (await authenticateSession(platform.session.token))!;
      const s = await createOrganizationAiDirectoryFixture(fixture.db, admin);
      await s.publication.catalog(s.publication.b);
      const context = await browser.newContext({
        viewport: { width, height: 1000 },
      });
      await context.addCookies([
        { name: 'fixture_session', value: platform.session.token, url: origin },
      ]);
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      const errors: string[] = [],
        writes: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('request', (r) => {
        if (r.url().includes('/api/') && r.method() !== 'GET')
          writes.push(r.method() + ' ' + r.url());
      });
      try {
        await page.goto(origin + '/?view=employees');
        await page.getByRole('tab', { name: '员工实例', exact: true }).click();
        await page
          .getByLabel('AI 实例公司')
          .locator(`option[value="${s.company.organizationId}"]`)
          .waitFor({ state: 'attached' });
        await page
          .getByLabel('AI 实例公司')
          .selectOption(s.company.organizationId);
        await page
          .getByLabel('AI 实例来源')
          .locator(`option[value="${s.publication.employeeId}"]`)
          .waitFor({ state: 'attached' });
        await page
          .getByLabel('AI 实例来源')
          .selectOption(s.publication.employeeId);
        await page.getByLabel('AI 实例类型').selectOption('custom');
        await expect
          .poll(() => page.getByLabel('当前筛选统计').innerText())
          .toContain('1 名员工');
        expect(await page.getByLabel('当前筛选统计').innerText()).toContain(
          '通用 0',
        );
        await page
          .getByRole('button', { name: '查看研究员甲的 AI 员工', exact: true })
          .click();
        await page
          .getByRole('button', { name: '查看共享详情', exact: true })
          .click();
        const dialog = page.getByRole('dialog');
        await dialog.getByText(/已配发基础人设与公司／部门共享内容/).waitFor();
        expect(await dialog.innerText()).not.toMatch(/PRIVATE_|CANDIDATE_/);
        await dialog
          .getByRole('tab', { name: '执行流程', exact: true })
          .click();
        expect(
          await dialog
            .getByRole('tab', { name: '经验积累', exact: true })
            .count(),
        ).toBe(0);
        expect(
          await dialog
            .getByRole('region', { name: '经验整理概况', exact: true })
            .count(),
        ).toBe(0);
        await dialog.getByRole('button', { name: '关闭', exact: true }).click();
        await page.getByRole('tab', { name: '模板历史', exact: true }).click();
        await page
          .getByLabel('历史来源模板')
          .locator(`option[value="${s.publication.employeeId}"]`)
          .waitFor({ state: 'attached' });
        await page
          .getByLabel('历史来源模板')
          .selectOption(s.publication.employeeId);
        const saved = page.getByRole('article', {
          name: '模板版本只读详情',
          exact: true,
        });
        await saved
          .getByRole('heading', {
            name: s.publication.definition.name + ' · r1',
            exact: true,
          })
          .waitFor();
        expect(await saved.innerText()).toContain('v1.0.0');
        expect(await saved.innerText()).not.toContain('v1.1.0');
        await saved.getByText('查看保存的执行要求', { exact: true }).click();
        await saved
          .getByText(s.publication.definition.systemPrompt, { exact: true })
          .waitFor();
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth + 1,
          ),
        ).toBe(true);
        expect(writes).toEqual([]);
        expect(errors).toEqual([]);
        const denied = await page.request.get(
          `${origin}/api/v1/admin/platform-employees/${s.publication.employeeId}/revisions/${s.publication.revisionId}`,
          { headers: { cookie: `fixture_session=${snow.session.token}` } },
        );
        expect(denied.status()).toBe(403);
        await page
          .getByRole('tab', { name: '模板与发布', exact: true })
          .click();
        await page
          .getByRole('button')
          .filter({
            has: page.getByText(s.publication.definition.name, { exact: true }),
          })
          .click();
        expect(
          await page
            .getByRole('button', { name: '经验沉淀', exact: true })
            .count(),
        ).toBe(0);
      } finally {
        await context.close();
      }
    },
  );
  it('protects unsaved template edits when switching to the instance/history directory', async () => {
    const f = await createEmployeeAdministrationFixture(fixture.db, {
      name: '目录切换保护',
    });
    const { page, context } = await pageFor();
    try {
      await page.goto(origin + '/?view=employees');
      await page
        .getByRole('button')
        .filter({ has: page.getByText(f.definition.name, { exact: true }) })
        .click();
      await page.getByLabel('名称', { exact: true }).fill('尚未保存的修改');
      page.once('dialog', (d) => d.dismiss());
      await page.getByRole('tab', { name: '模板历史', exact: true }).click();
      expect(await page.getByLabel('名称', { exact: true }).inputValue()).toBe(
        '尚未保存的修改',
      );
      page.once('dialog', (d) => d.accept());
      await page.getByRole('tab', { name: '员工实例', exact: true }).click();
      await page
        .getByRole('heading', { name: '员工实例', exact: true })
        .waitFor();
      expect(
        (await getPlatformEmployee(f.employeeId))?.currentDraft?.definition
          .name,
      ).toBe(f.definition.name);
    } finally {
      await context.close();
    }
  });
  it('hides the platform tenant and ignores its old management link without affecting business tenants', async () => {
    const { page, context } = await pageFor();
    try {
      await page.goto(
        `${origin}/runtime-console?view=tenants&organizationId=${platform.organizationId}&workspaceId=${platform.workspaceId}&tenantView=members`,
      );
      await page
        .getByLabel('管理租户')
        .locator(`option[value="${snow.organizationId}"]`)
        .waitFor({ state: 'attached' });
      expect(
        await page
          .getByLabel('管理租户')
          .locator(`option[value="${platform.organizationId}"]`)
          .count(),
      ).toBe(0);
      expect(await page.getByLabel('管理租户').inputValue()).toBe('');
      expect(await page.getByRole('button', { name: /^编辑 / }).count()).toBe(
        0,
      );
      for (const suffix of ['', '/employees', '/policy']) {
        const response = await context.request.get(
          `${origin}/api/v1/admin/tenants/${platform.organizationId}${suffix}?workspaceId=${platform.workspaceId}`,
        );
        expect(response.status()).toBe(404);
      }
      await page.getByLabel('管理租户').selectOption(snow.organizationId);
      await page.getByRole('button', { name: '租户账号', exact: true }).click();
      await page
        .getByRole('button', { name: '编辑 Snow fixture', exact: true })
        .waitFor();
    } finally {
      await context.close();
    }
  });
  it('shows tenant sections including industry packs and a read-only connection overview without exposing engineering forms', async () => {
    const { page, context } = await pageFor(platform, 390);
    try {
      expect(
        await page
          .getByRole('navigation', { name: '租户管理栏目', exact: true })
          .getByRole('button')
          .allTextContents(),
      ).toEqual(['AI 员工团队', '租户账号', '行业解决方案', '连接与用量']);
      expect(
        await page
          .getByRole('button', { name: '执行策略', exact: true })
          .count(),
      ).toBe(0);
      await page.getByLabel('管理工作区').selectOption(snow.workspaceId);
      const start = requests.length;
      await page
        .getByRole('button', { name: '连接与用量', exact: true })
        .click();
      await page.getByRole('region', { name: '已连接应用概览' }).waitFor();
      await page
        .getByRole('heading', { name: '已连接电脑', exact: true })
        .waitFor();
      expect(await page.getByLabel('环境修改原因').count()).toBe(0);
      expect(await page.getByLabel('授权执行目标').count()).toBe(0);
      expect(
        await page
          .getByRole('button', { name: '保存连接', exact: true })
          .count(),
      ).toBe(0);
      await page.getByRole('button', { name: '用量', exact: true }).click();
      await page.getByRole('article', { name: '成员用量概览' }).waitFor();
      expect(
        await page
          .getByRole('spinbutton', { name: '月 Token 上限', exact: true })
          .count(),
      ).toBe(0);
      expect(
        requests.slice(start).every((request) => request.startsWith('GET ')),
      ).toBe(true);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
    } finally {
      await context.close();
    }
  });
  it('deploys, selects a default and withdraws a published employee through the real UI without a mandatory note', async () => {
    const source = await createEmployeeAdministrationFixture(fixture.db);
    await fixture.db`update allrice_workspaces set name='Deployment fixture workspace' where id=${source.workspaceId}`;
    await source.preview();
    expect((await source.publish()).valid).toBe(true);
    const { page, context } = await pageFor(platform, 390);
    try {
      await page
        .getByRole('button', { name: 'AI 员工团队', exact: true })
        .click();
      const panel = page.getByRole('region', {
        name: '在岗 AI 员工',
        exact: true,
      });
      await panel.getByLabel('选择已发布员工').selectOption(source.employeeId);
      expect(await panel.getByLabel('派驻备注（可选）').inputValue()).toBe('');
      await panel
        .getByRole('button', { name: '派驻员工', exact: true })
        .click();
      await panel
        .getByText('员工已派驻，当前租户用户可以开始使用。', { exact: true })
        .waitFor();
      const card = panel.getByRole('article', {
        name: '在岗员工 Synthetic publication',
        exact: true,
      });
      await card.waitFor();
      expect(await card.innerText()).toContain('已派驻 v1');
      const member = await authenticateSession(snow.session.token, {
        organizationId: snow.organizationId,
        workspaceId: snow.workspaceId,
      });
      const available = await getEmployeeWorkspace(member!, snow.workspaceId);
      const [deployment] =
        await fixture.db`select tenant_employee_id from allrice_platform_employee_tenant_assignments where employee_id=${source.employeeId} and workspace_id=${snow.workspaceId}`;
      const employee = available.employees.find(
        (e) => e.employeeId === deployment!.tenant_employee_id,
      )!;
      expect(employee).toBeTruthy();
      const session = await createChatSession(member!, {
        workspaceId: snow.workspaceId,
        employeeAssignmentId: employee.id,
        title: 'Synthetic browser deployment',
      });
      if (await card.getByRole('button', { name: '设为默认员工' }).count())
        await card.getByRole('button', { name: '设为默认员工' }).click();
      await expect.poll(() => card.innerText()).toContain('默认员工');
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await card.getByRole('button', { name: '撤回员工', exact: true }).click();
      await panel
        .getByText('员工已撤回，历史会话与成果保留。', { exact: true })
        .waitFor();
      expect(
        (await getEmployeeWorkspace(member!, snow.workspaceId)).employees.some(
          (e) => e.id === employee.id,
        ),
      ).toBe(false);
      expect(
        await fixture.db`select id from allrice_chat_sessions where id=${session.id}`,
      ).toHaveLength(1);
      await page.getByRole('button', { name: '刷新员工', exact: true }).click();
      await expect.poll(() => card.count()).toBe(0);
      const response = await context.request.post(
        `${origin}/api/v1/admin/tenants/${snow.organizationId}/employees`,
        { headers: { origin: 'https://foreign.invalid' }, data: {} },
      );
      expect(response.status()).toBe(403);
    } finally {
      await context.close();
    }
  });

  it('opens scoped validation from a deep link, inspects the real stored Run and never exposes execution controls', async () => {
    const a = await tenantValidationFixture(fixture.db),
      { page, context } = await pageFor();
    try {
      const start = requests.length;
      await page.goto(
        `${origin}/runtime-console?view=tenants&organizationId=${a.target.organizationId}&workspaceId=${a.target.workspaceId}&tenantView=validation&subjectId=${a.target.subjectId}`,
      );
      await page
        .getByRole('heading', { name: '运行检查', exact: true })
        .waitFor();
      expect(
        await page.getByLabel('实际使用者', { exact: true }).inputValue(),
      ).toBe(a.target.subjectId);
      await page.getByLabel('选择验收 Run').selectOption(a.task.runId);
      await page.getByRole('region', { name: '真实任务检查结果' }).waitFor();
      await page.getByText('技术详情', { exact: true }).click();
      await page.getByText('执行记录与审批详情', { exact: true }).click();
      const text = await page
        .getByRole('region', { name: '真实任务检查结果' })
        .innerText();
      expect(text).toContain(a.versionId);
      expect(text).toContain('运行中，用量待结算');
      expect(text).toContain('process.execute');
      expect(text).toContain('evidence.txt');
      expect(text).not.toContain('尚无正式开发交付记录');
      expect(text).not.toContain('NEVER_EXPOSE_RAW_SNAPSHOT');
      expect(text).not.toContain('PRIVATE_TEST_SECRET');
      expect(
        await page
          .getByRole('button', { name: /批准|执行此任务|应用修改|恢复运行/ })
          .count(),
      ).toBe(0);
      await page
        .getByRole('button', {
          name: 'evidence.txt · v1 · document',
          exact: true,
        })
        .click();
      await page.getByRole('region', { name: '只读交付物预览' }).waitFor();
      expect(
        await page.getByRole('region', { name: '只读交付物预览' }).innerText(),
      ).toContain('Isolated fixture, not a real model answer.');
      expect(requests.slice(start).every((r) => r.startsWith('GET '))).toBe(
        true,
      );
      expect(requests.slice(start).some((r) => r.endsWith('/members'))).toBe(
        false,
      );
      expect(
        (
          await context.request.get(
            `${origin}/api/v1/admin/tenants/${a.target.organizationId}/members?workspaceId=${a.target.workspaceId}`,
          )
        ).status(),
      ).toBe(404);
      await page.getByRole('link', { name: '查看用量' }).click();
      await page.getByText('额度详情与调整', { exact: true }).click();
      await page.getByLabel('月 Token 上限', { exact: true }).waitFor();
      expect(
        await page.getByLabel('实际使用者', { exact: true }).inputValue(),
      ).toBe(a.target.subjectId);
    } finally {
      await context.close();
    }
  });
  it('rejects a foreign Run from the validation form and clears the previous result', async () => {
    const a = await tenantValidationFixture(fixture.db),
      b = await tenantValidationFixture(fixture.db),
      { page, context } = await pageFor();
    try {
      await page.goto(
        `${origin}/runtime-console?view=tenants&organizationId=${a.target.organizationId}&workspaceId=${a.target.workspaceId}&tenantView=validation&subjectId=${a.target.subjectId}`,
      );
      await page.getByLabel('选择验收 Run').selectOption(a.task.runId);
      await page.getByRole('region', { name: '真实任务检查结果' }).waitFor();
      await page.getByLabel('完整验收 Run ID').fill(b.task.runId);
      await page
        .getByRole('button', { name: '检查此 Run', exact: true })
        .click();
      await page.getByRole('alert').waitFor();
      expect(
        await page.getByRole('region', { name: '真实任务检查结果' }).count(),
      ).toBe(0);
    } finally {
      await context.close();
    }
  });
  it('configures real member quotas through UI, restores inheritance with CAS and prevents cross-origin updates', async () => {
    const { page, context } = await pageFor();
    try {
      await page.getByLabel('管理工作区').selectOption(snow.workspaceId);
      await page
        .getByRole('button', { name: '连接与用量', exact: true })
        .click();
      // Initial member discovery starts both connection reads; wait for those
      // before switching tabs so canSwitch does not reject an in-flight load.
      await page.getByText('暂无应用连接。', { exact: false }).waitFor();
      await page.getByText('还没有连接电脑。', { exact: false }).waitFor();
      await page.getByRole('button', { name: '用量', exact: true }).click();
      await page
        .getByLabel('实际使用者', { exact: true })
        .selectOption(snow.user.id);
      await page.getByText('额度详情与调整', { exact: true }).click();
      expect(
        await page.getByLabel('月 Token 上限', { exact: true }).isEditable(),
      ).toBe(false);
      const sandboxLimit = page.getByLabel('单次沙箱执行上限', { exact: true });
      expect(await sandboxLimit.inputValue()).toBe('600000');
      expect(await sandboxLimit.locator('option').allTextContents()).toEqual([
        '10 分钟（默认）',
        '30 分钟',
        '1 小时',
      ]);
      expect(
        await page.getByLabel('任务活跃时限', { exact: true }).inputValue(),
      ).toBe('3600000');
      await sandboxLimit.selectOption('1800000');
      await page
        .getByLabel('月路由请求次数上限（API）', { exact: true })
        .fill('5000');
      await page
        .getByLabel('额度修改原因')
        .fill('Synthetic browser quota approval');
      await page.getByRole('button', { name: '保存额度', exact: true }).click();
      await page
        .getByText(
          '额度已保存；真实用量、未知预留和 Codex 官方额度未被改写。',
          { exact: true },
        )
        .waitFor();
      const [row] =
        await fixture.db`select monthly_run_limit,max_runtime_ms,max_sandbox_execution_ms from allrice_model_resource_limits where organization_id=${snow.organizationId} and scope_type='user' and scope_id=${snow.user.id}`;
      expect(row?.monthly_run_limit).toBe(5000);
      expect(row?.max_sandbox_execution_ms).toBe(1800000);
      expect(row?.max_runtime_ms).toBe(3600000);
      expect(await page.getByLabel('单次沙箱生效上限').textContent()).toContain(
        '30 分钟',
      );
      expect(
        await page
          .locator('table td')
          .first()
          .evaluate((el) => getComputedStyle(el).color),
      ).toBe('rgb(233, 237, 242)');
      if (process.env.ALLRICE_TEST_SCREENSHOT_DIR)
        await page.screenshot({
          path: resolve(
            process.env.ALLRICE_TEST_SCREENSHOT_DIR,
            'tenant-quotas.png',
          ),
          fullPage: true,
        });
      await page.setViewportSize({ width: 390, height: 844 });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth + 2,
        ),
      ).toBe(true);
      await page.setViewportSize({ width: 1440, height: 1000 });
      expect(
        (
          await fixture.db`select role from allrice_memberships where organization_id=${snow.organizationId} and user_id=${snow.user.id}`
        )[0]?.role,
      ).toBe('member');
      const path = `/api/v1/admin/tenants/${snow.organizationId}/quotas`,
        body = {
          workspaceId: snow.workspaceId,
          subjectId: snow.user.id,
          scope: 'user',
          expectedVersion: null,
          limits: {
            monthlyTokenLimit: 6000000,
            monthlyRunLimit: 2000,
            concurrentRunLimit: 3,
            maxRuntimeMs: 1800000,
          },
          reason: 'Concurrent stale quota form',
        };
      const stale = await context.request.put(origin + path, {
        headers: { origin },
        data: body,
      });
      expect(stale.status()).toBe(409);
      const cross = await context.request.put(origin + path, {
        headers: { origin: 'https://elsewhere.example' },
        data: body,
      });
      expect(cross.status()).toBe(403);
      await page.getByLabel(/移除此租户对象覆盖/).check();
      await page
        .getByLabel('额度修改原因')
        .fill('Synthetic restore inherited quota');
      await page.getByRole('button', { name: '保存额度', exact: true }).click();
      await expect
        .poll(async () =>
          Number(
            await page
              .getByLabel('月路由请求次数上限（API）', { exact: true })
              .inputValue(),
          ),
        )
        .toBe(2000);
      expect(await sandboxLimit.inputValue()).toBe('600000');
    } finally {
      await context.close();
    }
  });
  it('shows all missing prerequisites, grants cloud via UI without a device and exposes scoped MCP configuration', async () => {
    vi.stubEnv('ALLRICE_RUNTIME_POLICY_ENABLED', '1');
    vi.stubEnv('ALLRICE_CLOUD_RUNNER_ENABLED', '1');
    vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', '1');
    vi.stubEnv('ALLRICE_MCP_CREDENTIAL_KEY', 'ab'.repeat(32));
    const target = randomUUID(),
      approvalRun = randomUUID();
    await fixture.db`insert into allrice_execution_targets(id,organization_id,workspace_id,target_key,kind,label,state,capabilities) values(${target},${snow.organizationId},${snow.workspaceId},${`cloud.${target}`},'cloud_sandbox','Synthetic cloud target','online','["process.execute","browser.navigate"]')`;
    await fixture.db`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec,input) values(${approvalRun},${snow.organizationId},${snow.workspaceId},${snow.user.id},'waiting_approval','{}','{}')`;
    await fixture.db`insert into allrice_approval_requests(organization_id,workspace_id,run_id,actor_id,resource_type,resource_id,action,input_digest,requested_at,runtime_request,runtime_binding_digest,runtime_control_version,runtime_expires_at)
      values(${snow.organizationId},${snow.workspaceId},${approvalRun},${snow.user.id},'runtime_operation',${randomUUID()},'process.execute',${`sha256:${'a'.repeat(64)}`},now()-interval '2 hours','{}',${`sha256:${'b'.repeat(64)}`},1,now()-interval '1 hour')`;
    const { page, context } = await pageFor();
    try {
      await page.getByLabel('管理工作区').selectOption(snow.workspaceId);
      await page.getByText('开发者工具', { exact: true }).click();
      await page.getByRole('button', { name: '连接配置', exact: true }).click();
      await page
        .getByLabel('实际使用者', { exact: true })
        .selectOption(snow.user.id);
      await page
        .getByRole('heading', { name: '已有平台授权', exact: true })
        .waitFor();
      expect(
        await page.getByText(/连接电脑后就能处理电脑上的任务/).count(),
      ).toBeGreaterThan(0);
      await page
        .getByText('单次任务审批状态（与环境授权分开）', { exact: true })
        .click();
      await page
        .getByText(new RegExp(`Run ${approvalRun.slice(0, 8)}.*单次审批已过期`))
        .waitFor();
      await page.getByRole('button', { name: '设备下载与确认指引' }).click();
      await page
        .getByRole('link', {
          name: '下载 AllRice 助手（Apple 芯片）',
          exact: true,
        })
        .waitFor();
      await page.getByLabel('授权执行目标').selectOption(target);
      await page
        .getByLabel('环境修改原因')
        .fill('Synthetic cloud platform approval');
      await page
        .getByRole('button', { name: '保存平台授权', exact: true })
        .click();
      await page
        .getByText(
          '平台授权已保存；设备端确认、员工版本、运行审批仍需分别满足。',
          { exact: true },
        )
        .waitFor();
      expect(
        await fixture.db`select id from allrice_cloud_execution_grants where organization_id=${snow.organizationId} and owner_id=${snow.user.id} and target_id=${target} and enabled`,
      ).toHaveLength(1);
      expect(
        await fixture.db`select id from allrice_bridge_devices where organization_id=${snow.organizationId}`,
      ).toHaveLength(0);
      await page.evaluate(() => window.scrollTo(0, 0));
      if (process.env.ALLRICE_TEST_SCREENSHOT_DIR)
        await page.screenshot({
          path: resolve(
            process.env.ALLRICE_TEST_SCREENSHOT_DIR,
            'tenant-environments.png',
          ),
        });
      await page
        .getByRole('button', { name: '云端 MCP 配置', exact: true })
        .click();
      await page
        .getByRole('heading', { name: '云端 MCP', exact: true })
        .waitFor();
      await expect
        .poll(
          () =>
            requests.filter((r) =>
              r.includes(`/tenants/${snow.organizationId}/mcp`),
            ).length,
        )
        .toBeGreaterThan(0);
      const read = await context.request.get(
        `${origin}/api/v1/admin/tenants/${snow.organizationId}/mcp?workspaceId=${snow.workspaceId}&subjectId=${snow.user.id}`,
      );
      expect(read.status()).toBe(200);
      expect(await read.json()).toMatchObject({
        organizationId: snow.organizationId,
        subjectId: snow.user.id,
      });
      await page
        .getByLabel('环境修改原因')
        .fill('Synthetic MCP connection configuration');
      await page
        .getByLabel('连接名称', { exact: true })
        .fill('Browser configured MCP');
      await page
        .getByLabel('HTTPS MCP 地址', { exact: true })
        .fill('https://example.com/mcp');
      await page
        .getByLabel('租户 Bearer Token', { exact: true })
        .fill('synthetic-browser-credential');
      await page.getByRole('button', { name: '保存连接', exact: true }).click();
      await page.getByText('Browser configured MCP', { exact: true }).waitFor();
      expect(
        await page
          .getByLabel('租户 Bearer Token', { exact: true })
          .inputValue(),
      ).toBe('');
      const [binding] =
        await fixture.db`select b.created_by,b.organization_id,c.credential_envelope from allrice_connector_bindings b join allrice_mcp_binding_config c on c.binding_id=b.id where b.organization_id=${snow.organizationId} and c.endpoint='https://example.com/mcp'`;
      expect(binding).toMatchObject({
        created_by: platform.user.id,
        organization_id: snow.organizationId,
      });
      expect(JSON.stringify(binding)).not.toContain(
        'synthetic-browser-credential',
      );
    } finally {
      await context.close();
    }
  });
  it('configures a workspace policy through the actual UI and rejects stale and cross-origin writes', async () => {
    const { page, context } = await pageFor();
    try {
      await page.getByLabel('管理工作区').selectOption(snow.workspaceId);
      await page.getByText('开发者工具', { exact: true }).click();
      await page.getByRole('button', { name: '执行策略', exact: true }).click();
      await page.getByLabel('启用工作区策略').check();
      await page
        .getByLabel('local.process.execute 规则', { exact: true })
        .selectOption('allow');
      await page
        .getByLabel('assistant.delegate 规则', { exact: true })
        .selectOption('allow');
      expect(
        await page
          .getByLabel('assistant.delegate 规则', { exact: true })
          .locator('option[value="ask"]')
          .count(),
      ).toBe(0);
      await page
        .getByLabel('策略修改原因')
        .fill('Synthetic explicit policy approval');
      await page
        .getByRole('button', { name: '确认保存策略', exact: true })
        .click();
      await page
        .getByText(
          '工作区规则已保存。成员的应用和电脑连接可在「连接与用量」查看。',
          {
            exact: true,
          },
        )
        .waitFor();
      await page
        .getByText('当前版本：1 · 保存将创建版本 2', { exact: true })
        .waitFor();
      expect(
        await page
          .getByRole('row')
          .filter({
            has: page.getByText('local.process.execute', { exact: true }),
          })
          .locator('td')
          .nth(2)
          .textContent(),
      ).toContain('按成员工作方式执行');
      // A saved allow policy does not make the retired delegation capability available.
      expect(
        await page
          .getByRole('row')
          .filter({
            has: page.getByText('assistant.delegate', { exact: true }),
          })
          .locator('td')
          .nth(2)
          .textContent(),
      ).toContain('策略允许 · 子智能体暂不可用');
      const [stored] =
        await fixture.db`select controls from allrice_runtime_policy_controls where workspace_id=${snow.workspaceId}`;
      expect(stored!.controls).toMatchObject({
        version: 1,
        enabled: true,
        rules: [
          { action: 'local.process.execute', effect: 'allow' },
          { action: 'assistant.delegate', effect: 'allow' },
        ],
      });
      const body = {
        workspaceId: snow.workspaceId,
        expectedVersion: null,
        controls: stored!.controls,
        reason: 'Synthetic stale request',
      };
      const url = `${origin}/api/v1/admin/tenants/${snow.organizationId}/policy`;
      expect(
        (
          await context.request.put(url, {
            headers: { Origin: origin },
            data: body,
          })
        ).status(),
      ).toBe(409);
      expect(
        (
          await context.request.put(url, {
            headers: { Origin: 'https://foreign.example.test' },
            data: body,
          })
        ).status(),
      ).toBe(403);
      expect(
        (
          await context.request.put(url, {
            headers: { Origin: origin, 'Content-Type': 'application/json' },
            data: '{broken',
          })
        ).status(),
      ).toBe(400);
      await page.reload();
      await page.getByLabel('管理租户').selectOption(snow.organizationId);
      await page.getByRole('button', { name: '租户账号', exact: true }).click();
      await page.getByLabel('管理工作区').selectOption(snow.workspaceId);
      await page.getByText('开发者工具', { exact: true }).click();
      await page.getByRole('button', { name: '执行策略', exact: true }).click();
      await page
        .getByText('当前版本：1 · 保存将创建版本 2', { exact: true })
        .waitFor();
      expect(
        await page
          .getByLabel('assistant.delegate 规则', { exact: true })
          .inputValue(),
      ).toBe('allow');
      await page.screenshot({
        path: '/tmp/met151-policy-desktop.png',
        fullPage: true,
      });
    } finally {
      await context.close();
    }
  });
  it.each(['load', 'choose'] as const)(
    'preserves every non-task field in metadata saves after %s and reload',
    async (entry) => {
      const f = await createEmployeeAdministrationFixture(fixture.db);
      const name = `Metadata preservation ${entry}`;
      await savePlatformEmployeeDraft(f.employeeId, {
        definition: {
          ...f.definition,
          name,
          securityPolicy: {
            ...f.definition.securityPolicy,
            bridgeAccess: 'read_write',
            connectorIdentityModes: ['user'],
            deniedCapabilities: ['secret:use'],
          },
        },
      });
      await f.preview();
      await f.publish();
      const original = (await getPlatformEmployee(f.employeeId))!;
      const originalDraft = original.currentDraft!;
      const { page, context } = await pageFor();
      let releaseFirst: (() => void) | undefined;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let directoryReads = 0;
      let firstFinished: (() => void) | undefined;
      const firstResponse = new Promise<void>((resolve) => {
        firstFinished = resolve;
      });
      try {
        // Only reorder real directory records to exercise initial load and
        // explicit selection separately; definitions and writes stay unmocked.
        await page.route(
          '**/api/v1/admin/platform-employees',
          async (route) => {
            const order = ++directoryReads;
            const response = await route.fetch();
            const directory = await response.json();
            const target = directory.employees.filter(
              (employee: PlatformEmployeeSummary) =>
                employee.id === f.employeeId,
            );
            const others = directory.employees.filter(
              (employee: PlatformEmployeeSummary) =>
                employee.id !== f.employeeId,
            );
            // StrictMode mounts load twice. Make the first response arrive
            // after selection so stale directory loads cannot reset the form.
            if (entry === 'choose' && order === 1) await firstGate;
            await route.fulfill({
              response,
              json: {
                ...directory,
                employees:
                  entry === 'load'
                    ? [...target, ...others]
                    : [...others, ...target],
              },
            });
            if (order === 1) firstFinished?.();
          },
        );
        await page.goto(`${origin}/runtime-console?view=employees`);
        if (entry === 'choose')
          await page.getByRole('button').filter({ hasText: name }).click();
        await page.getByRole('heading', { name, exact: true }).waitFor();
        if (entry === 'choose') {
          expect(directoryReads).toBeGreaterThanOrEqual(2);
          releaseFirst?.();
          await firstResponse;
          await page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              ),
          );
          expect(
            await page.getByRole('heading', { name, exact: true }).isVisible(),
          ).toBe(true);
        }
        const save = async (expectedRevisionId: string) => {
          const button = page.getByRole('button', {
            name: '保存草稿',
            exact: true,
          });
          await button.scrollIntoViewIfNeeded();
          const [response] = await Promise.all([
            page.waitForResponse(
              (result) =>
                result.url() ===
                  `${origin}/api/v1/admin/platform-employees/${f.employeeId}` &&
                result.request().method() === 'PUT',
            ),
            button.click(),
          ]);
          expect(response.status()).toBe(200);
          expect((await response.json()).validation.valid).toBe(true);
          const payload = response.request().postDataJSON();
          expect(payload.expectedRevisionId).toBe(expectedRevisionId);
          expect({ ...payload.definition, taskSuggestions: undefined }).toEqual(
            {
              ...originalDraft.definition,
              taskSuggestions: undefined,
            },
          );
          const saved = (await getPlatformEmployee(f.employeeId))!;
          expect(saved.currentDraft!.definition).toEqual(payload.definition);
          expect(saved.currentPublished).toEqual(original.currentPublished);
          expect((await f.revision(originalDraft.id)).definition).toEqual(
            originalDraft.definition,
          );
          await expect.poll(() => button.isEnabled()).toBe(true);
          return saved.currentDraft!;
        };
        const tasks = page.getByRole('region', {
          name: '推荐任务配置',
          exact: true,
        });
        await tasks
          .getByRole('button', { name: '新增推荐任务', exact: true })
          .click();
        await tasks
          .getByRole('textbox', { name: '标题', exact: true })
          .fill('Metadata-only task');
        await tasks
          .getByRole('textbox', { name: '草稿模板', exact: true })
          .fill('整理提供的材料。');
        const saved = await save(originalDraft.id);
        expect(saved.definition.taskSuggestions).toEqual([
          {
            id: expect.stringMatching(/^task-/),
            title: 'Metadata-only task',
            template: '整理提供的材料。',
          },
        ]);
        // The save reloads the editor. Resetting task metadata must also retain
        // the policy and all other fields rather than preparing new defaults.
        await tasks
          .getByRole('button', {
            name: '恢复按能力匹配的默认任务',
            exact: true,
          })
          .click();
        expect((await save(saved.id)).definition).toEqual(
          originalDraft.definition,
        );
      } finally {
        releaseFirst?.();
        await page.unrouteAll({ behavior: 'wait' });
        await context.close();
      }
    },
  );
  it('uses tool-derived employee defaults without a security tab or changing the published version', async () => {
    const f = await createEmployeeAdministrationFixture(fixture.db);
    await fixture.db`update allrice_workspaces set name='MCP safety fixture workspace' where id=${f.workspaceId}`;
    await savePlatformEmployeeDraft(f.employeeId, {
      definition: {
        ...f.definition,
        name: 'MET151 MCP safety fixture',
        securityPolicy: {
          ...f.definition.securityPolicy,
          deniedCapabilities: ['secret:use'],
          connectorIdentityModes: ['user'],
        },
      },
    });
    const { page, context } = await pageFor();
    try {
      await page.goto(
        `${origin}/runtime-console?view=employees&workspaceId=${f.workspaceId}`,
      );
      await page
        .getByRole('button')
        .filter({ hasText: 'MET151 MCP safety fixture' })
        .click();
      const directory = async () =>
        (
          await (
            await context.request.get(
              `${origin}/api/v1/admin/platform-employees`,
            )
          ).json()
        ).employees.find(
          (employee: { id: string }) => employee.id === f.employeeId,
        );
      const original = await directory();
      await page.getByRole('button', { name: '技能', exact: true }).click();
      await openIndependentTools(page);
      expect(
        await page
          .getByRole('checkbox', { name: /受控开发提案、测试与独立审查/ })
          .count(),
      ).toBe(0);
      const mcp = page.getByRole('checkbox', {
        name: '本地 MCP 调用',
        exact: true,
      });
      await mcp.check();
      const mcpCard = page.locator('div').filter({
        has: page.locator(':scope > label input[aria-label="本地 MCP 调用"]'),
      });
      await mcpCard.locator(':scope > details > summary').click();
      await mcpCard
        .locator('summary')
        .filter({ hasText: '本地 MCP 工具发现' })
        .click();
      await mcpCard.getByText('已在上级包含', { exact: true }).waitFor();
      await mcp.uncheck();
      expect(await mcp.isChecked()).toBe(false);
      expect((await directory()).currentDraft).toEqual(original.currentDraft);
      // Discard the unsaved local selection before the independent cloud MCP scenario.
      await page.reload();
      await page
        .getByRole('button')
        .filter({ hasText: 'MET151 MCP safety fixture' })
        .click();
      await page.getByRole('button', { name: '技能', exact: true }).click();
      await openIndependentTools(page);
      await page.getByRole('checkbox', { name: /云端 MCP 调用/ }).check();
      expect(
        await page.getByRole('button', { name: '安全', exact: true }).count(),
      ).toBe(0);
      await page
        .getByText('是否自动执行，由使用者在前台', { exact: false })
        .waitFor();
      const save = async () => {
        const button = page.getByRole('button', {
          name: '保存草稿',
          exact: true,
        });
        // The tool tree is much taller than the former Security panel. Finish
        // scrolling to the header before checking it and starting the HTTP
        // response deadline.
        await button.scrollIntoViewIfNeeded();
        await page
          .getByRole('heading', {
            name: 'MET151 MCP safety fixture',
            exact: true,
          })
          .waitFor();
        const [result] = await Promise.all([
          page.waitForResponse(
            (r) =>
              r.url() ===
                `${origin}/api/v1/admin/platform-employees/${f.employeeId}` &&
              r.request().method() === 'PUT',
            { timeout: 30000 },
          ),
          button.click(),
        ]);
        expect(result.status()).toBe(200);
        await expect
          .poll(() =>
            page
              .getByRole('button', { name: '保存草稿', exact: true })
              .isEnabled(),
          )
          .toBe(true);
        return result.json();
      };
      const permitted = await save();
      expect(permitted.validation.valid).toBe(true);
      const current = await directory();
      expect(
        current.currentDraft.definition.securityPolicy.deniedCapabilities,
      ).toEqual([]);
      expect(current.currentPublished).toEqual(original.currentPublished);
      expect(current.assignedWorkspaceIds).toEqual(
        original.assignedWorkspaceIds,
      );
      expect(
        current.currentDraft.definition.securityPolicy.connectorIdentityModes,
      ).toEqual(['user', 'service']);
      await page.reload();
      await page
        .getByRole('button')
        .filter({ hasText: 'MET151 MCP safety fixture' })
        .click();
      expect(
        await page.getByRole('button', { name: '安全', exact: true }).count(),
      ).toBe(0);
      await page.getByRole('button', { name: '技能', exact: true }).click();
      await page
        .getByText('是否自动执行，由使用者在前台', { exact: false })
        .waitFor();
      expect(
        await page.getByLabel('员工确认偏好', { exact: true }).count(),
      ).toBe(0);
      expect(
        (await directory()).currentDraft.definition.securityPolicy
          .deniedCapabilities,
      ).toEqual([]);
    } finally {
      await context.close();
    }
  });
  it('filters the dark employee directory and protects unsaved drafts on refresh and selection', async () => {
    const first = await createEmployeeAdministrationFixture(fixture.db);
    const second = await createEmployeeAdministrationFixture(fixture.db);
    await savePlatformEmployeeDraft(first.employeeId, {
      definition: { ...first.definition, name: 'Directory guard first' },
    });
    await savePlatformEmployeeDraft(second.employeeId, {
      definition: { ...second.definition, name: 'Directory guard second' },
    });
    const { page, context } = await pageFor();
    try {
      await page.goto(`${origin}/runtime-console?view=employees`);
      const directory = page.getByRole('complementary', {
        name: 'AI 员工目录',
      });
      await directory
        .getByRole('button')
        .filter({ hasText: 'Directory guard first' })
        .click();
      const revision = await first.revision();
      const requestStart = requests.length;
      await page.getByLabel('查找 AI 员工').fill('Directory guard');
      expect(await directory.getByRole('button').count()).toBe(2);
      await page.getByLabel('员工发布状态').selectOption('disabled');
      await page.getByText('没有匹配的员工。', { exact: true }).waitFor();
      await page.getByLabel('员工发布状态').selectOption('');
      await page
        .getByLabel('名称', { exact: true })
        .fill('Unsaved protected name');
      page.once('dialog', (d) => d.dismiss());
      await page
        .getByRole('button', { name: '刷新员工配置', exact: true })
        .click();
      expect(await page.getByLabel('名称', { exact: true }).inputValue()).toBe(
        'Unsaved protected name',
      );
      page.once('dialog', (d) => d.dismiss());
      await directory
        .getByRole('button')
        .filter({ hasText: 'Directory guard second' })
        .click();
      expect(
        await page
          .getByRole('heading', { name: 'Directory guard first', exact: true })
          .count(),
      ).toBe(1);
      await page.setViewportSize({ width: 320, height: 1000 });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      page.once('dialog', (d) => d.accept());
      await directory
        .getByRole('button')
        .filter({ hasText: 'Directory guard second' })
        .click();
      await page
        .getByRole('heading', { name: 'Directory guard second', exact: true })
        .waitFor();
      expect(await first.revision()).toEqual(revision);
      expect(
        requests
          .slice(requestStart)
          .filter((r) => /^(POST|PUT|PATCH) /.test(r)),
      ).toEqual([]);
    } finally {
      await context.close();
    }
  });
  it('creates an unassigned copied draft in the shared modal and retains the source revision', async () => {
    const f = await createEmployeeAdministrationFixture(fixture.db);
    await savePlatformEmployeeDraft(f.employeeId, {
      definition: { ...f.definition, name: 'Modal copy source' },
    });
    const { page, context } = await pageFor();
    try {
      await page.goto(`${origin}/runtime-console?view=employees`);
      await page
        .getByRole('complementary', { name: 'AI 员工目录' })
        .getByRole('button')
        .filter({ hasText: 'Modal copy source' })
        .click();
      const source = await getPlatformEmployee(f.employeeId);
      await page
        .getByRole('button', { name: '新建员工草稿', exact: true })
        .click();
      const dialog = page.getByRole('dialog', {
        name: '新建员工草稿',
        exact: true,
      });
      expect(
        await dialog
          .getByLabel('员工名称')
          .evaluate((n) => n === document.activeElement),
      ).toBe(true);
      await dialog.getByLabel('员工名称').fill('Design copied draft');
      await dialog.getByLabel('员工 Key').fill(`design-copy-${randomUUID()}`);
      const [response] = await Promise.all([
        page.waitForResponse(
          (r) =>
            r.url() === `${origin}/api/v1/admin/platform-employees` &&
            r.request().method() === 'POST',
        ),
        dialog.getByRole('button', { name: '创建草稿', exact: true }).click(),
      ]);
      expect(response.status()).toBe(201);
      const { employee } = await response.json();
      expect(response.request().postDataJSON().sourceEmployeeId).toBe(
        f.employeeId,
      );
      expect(employee.assignedWorkspaceIds).toEqual([]);
      expect(employee.currentPublished).toBeNull();
      expect(employee.currentDraft.definition.capabilities).toEqual(
        source!.currentDraft!.definition.capabilities,
      );
      await page
        .getByRole('heading', { name: 'Design copied draft', exact: true })
        .waitFor();
      expect(await dialog.count()).toBe(0);
      expect(await getPlatformEmployee(f.employeeId)).toEqual(source);
    } finally {
      await context.close();
    }
  });
  it('queues draft tests in the platform environment by default and requires a chosen employee for company testing', async () => {
    const f = await createEmployeeAdministrationFixture(fixture.db);
    await savePlatformEmployeeDraft(f.employeeId, {
      definition: { ...f.definition, name: 'Isolated preview fixture' },
    });
    const { page, context } = await pageFor();
    try {
      await page.goto(`${origin}/runtime-console?view=employees`);
      await page
        .getByRole('button')
        .filter({ hasText: 'Isolated preview fixture' })
        .click();
      await page.getByRole('button', { name: '测试', exact: true }).click();
      expect(
        await page.getByLabel('测试环境', { exact: true }).inputValue(),
      ).toBe('platform');
      const submit = page.getByRole('button', {
        name: '测试草稿',
        exact: true,
      });
      await expect.poll(() => submit.isEnabled()).toBe(true);
      const [response] = await Promise.all([
        page.waitForResponse(
          (r) =>
            r.request().method() === 'POST' &&
            r.url().endsWith(`/${f.employeeId}/test-runs`),
        ),
        submit.click(),
      ]);
      expect(response.status()).toBe(202);
      const queued = await response.json();
      expect(queued.queued).toBe(true);
      expect(queued.testRun.input).toMatchObject({
        environment: 'platform',
        ownerId: platform.user.id,
      });
      const claim = await claimNextPlatformEmployeeTestRun(randomUUID());
      expect(claim?.id).toBe(queued.testRun.id);
      expect(claim?.previewContext.organizationId).toBe(
        platform.organizationId,
      );
      expect(
        await fixture.db`select id from allrice_runs where organization_id=${f.organizationId}`,
      ).toHaveLength(0);
      await completePlatformEmployeeTestRun(queued.testRun.id, {
        answer: 'Platform-only synthetic preview',
        provider: 'openai-codex',
        model: 'gpt-5.6-luna',
        threadId: null,
        usage: null,
        events: [],
        error: null,
      });
      await page
        .getByText('Platform-only synthetic preview', { exact: true })
        .waitFor();
      await page
        .getByText('平台测试 · 独立测试记录', { exact: true })
        .waitFor();
      await page
        .getByLabel('测试环境', { exact: true })
        .selectOption('company');
      await page
        .getByLabel('公司工作区', { exact: true })
        .selectOption(f.workspaceId);
      const people = page.getByLabel('测试使用的员工', { exact: true });
      await expect.poll(() => people.locator('option').count()).toBe(2);
      expect(await people.inputValue()).toBe('');
      expect(await submit.isEnabled()).toBe(false);
      await people.selectOption(f.ownerId);
      expect(await submit.isEnabled()).toBe(true);
      await page
        .getByLabel('测试环境', { exact: true })
        .selectOption('platform');
      expect(await page.getByLabel('公司工作区', { exact: true }).count()).toBe(
        0,
      );
      expect(await submit.isEnabled()).toBe(true);
    } finally {
      await context.close();
    }
  });
  it('opens the publish page from draft testing without saving, publishing, or losing unsaved edits', async () => {
    const oldEnvironment = process.env.ALLRICE_ENV;
    process.env.ALLRICE_ENV = 'development';
    const f = await createEmployeeAdministrationFixture(fixture.db);
    await fixture.db`update allrice_workspaces set name='Draft test target' where id=${f.workspaceId}`;
    await savePlatformEmployeeDraft(f.employeeId, {
      definition: { ...f.definition, name: 'Draft test navigation fixture' },
    });
    const { page, context } = await pageFor();
    try {
      await page.goto(`${origin}/runtime-console?view=employees`);
      await page
        .getByRole('button')
        .filter({ hasText: 'Draft test navigation fixture' })
        .click();
      await page
        .getByLabel('名称', { exact: true })
        .fill('Unsaved draft title');
      await page.getByRole('button', { name: '测试', exact: true }).click();
      expect(
        await page.getByLabel('测试环境', { exact: true }).inputValue(),
      ).toBe('platform');
      expect(await page.getByLabel('公司工作区', { exact: true }).count()).toBe(
        0,
      );
      await page.getByText('还没有草稿测试记录。', { exact: true }).waitFor();
      expect(
        await page
          .getByRole('button', { name: '测试草稿', exact: true })
          .getAttribute('data-primary'),
      ).toBe('true');
      const navigation = page.getByRole('button', {
        name: '前往发布',
        exact: true,
      });
      expect(await navigation.getAttribute('data-primary')).toBeNull();
      const before = await f.revision();
      const requestStart = requests.length;
      await navigation.click();
      await page
        .getByRole('heading', { name: '当前发布状态', exact: true })
        .waitFor();
      expect(
        await page.getByRole('checkbox', { name: /Draft test target/ }).count(),
      ).toBe(0);
      expect(
        requests
          .slice(requestStart)
          .filter((request) => /^(POST|PUT|PATCH) /.test(request)),
      ).toEqual([]);
      expect(await f.revision()).toEqual(before);
      expect(await f.assigned()).toBe(0);
      await page.getByRole('button', { name: '基础', exact: true }).click();
      expect(await page.getByLabel('名称', { exact: true }).inputValue()).toBe(
        'Unsaved draft title',
      );
    } finally {
      if (oldEnvironment === undefined) delete process.env.ALLRICE_ENV;
      else process.env.ALLRICE_ENV = oldEnvironment;
      await context.close();
    }
  });
  it('persists shared and explicit dependencies through UI selection, removal, publication and rollback', async () => {
    const oldEnvironment = process.env.ALLRICE_ENV;
    process.env.ALLRICE_ENV = 'development';
    const f = await createEmployeeAdministrationFixture(fixture.db);
    const otherSkill = await createEmployeeAdministrationFixture(fixture.db);
    await fixture.db`update allrice_workspaces set name='MET155 second Skill workspace' where id=${otherSkill.workspaceId}`;
    await fixture.db`update allrice_workspaces set name='MET155 dependency workspace' where id=${f.workspaceId}`;
    await fixture.db`update allrice_memberships set role='member' where user_id=${f.ownerId}`;
    await fixture.db`update allrice_platform_dsh_skills
      set required_tool_refs='["workspace.skill.read", "web.search", "workspace.file.read"]' where id=${f.skillId}`;
    await fixture.db`update allrice_platform_dsh_skills
      set required_tool_refs='["workspace.skill.read", "web.fetch"]' where id=${otherSkill.skillId}`;
    await savePlatformEmployeeDraft(f.employeeId, {
      definition: {
        ...f.definition,
        name: 'MET155 dependency fixture',
        capabilities: {
          ...f.definition.capabilities,
          nativeSkillIds: [],
          toolNames: ['workspace.file.list'],
        },
      },
    });
    expect((await f.publish()).valid).toBe(true);
    const { page, context } = await pageFor();
    try {
      const open = async () => {
        await page.goto(
          `${origin}/runtime-console?view=employees&workspaceId=${f.workspaceId}`,
        );
        await page
          .getByRole('button')
          .filter({ hasText: 'MET155 dependency fixture' })
          .click();
      };
      const tab = (name: string) =>
        page.getByRole('button', { name, exact: true }).click();
      const skill = (id: string) =>
        page.getByRole('checkbox', { name: new RegExp(`p18-${id}`) });
      const tool = (name: string) =>
        page.getByRole('checkbox', { name: new RegExp(name) });
      const directory = async () =>
        (
          await (
            await context.request.get(
              `${origin}/api/v1/admin/platform-employees`,
            )
          ).json()
        ).employees.find(
          (employee: { id: string }) => employee.id === f.employeeId,
        );
      const save = async () => {
        const response = page.waitForResponse(
          (r) =>
            r.url() ===
              `${origin}/api/v1/admin/platform-employees/${f.employeeId}` &&
            r.request().method() === 'PUT',
        );
        await tab('保存草稿');
        const result = await response;
        expect(result.status()).toBe(200);
        expect((await result.json()).validation.valid).toBe(true);
        await expect
          .poll(() =>
            page
              .getByRole('button', { name: '保存草稿', exact: true })
              .isEnabled(),
          )
          .toBe(true);
      };
      const publish = async () => {
        await tab('发布更新');
        const response = page.waitForResponse(
          (r) =>
            r.url().endsWith(`/${f.employeeId}/publish`) &&
            r.request().method() === 'POST',
        );
        await tab('更新到租户');
        const result = await response;
        expect(result.status()).toBe(200);
        expect((await result.json()).valid).toBe(true);
        await expect
          .poll(() =>
            page
              .getByRole('button', { name: '更新到租户', exact: true })
              .isEnabled(),
          )
          .toBe(true);
      };
      const tenantVersion = async () => {
        const [row] =
          await fixture.db`select a.id, v.manifest from allrice_employee_assignments a
          join allrice_employee_versions v on v.id=a.employee_version_id
          where a.workspace_id=${f.workspaceId} and a.active`;
        return row!;
      };
      await open();
      await tab('技能');
      await skill(f.skillId).check();
      await skill(otherSkill.skillId).check();
      await tab('技能');
      expect(
        await page.getByRole('button', { name: '工具', exact: true }).count(),
      ).toBe(0);
      await page
        .getByRole('region', { name: '基础能力', exact: true })
        .waitFor();
      const branches = [f.skillId, otherSkill.skillId].map((id) =>
        page
          .getByRole('region', { name: `技能：p18-${id}`, exact: true })
          .locator('details')
          .first(),
      );
      for (const branch of branches) {
        expect(await branch.getAttribute('open')).toBeNull();
        await branch.locator(':scope > summary').focus();
        await page.keyboard.press('Enter');
        await branch.getByText('读取已冻结 Skill', { exact: true }).waitFor();
        expect(await branch.getByRole('checkbox').count()).toBe(0);
        expect(await branch.getByText(/用于：/).count()).toBeGreaterThan(0);
      }
      await openIndependentTools(page);
      expect(await tool('读取已冻结 Skill').isChecked()).toBe(false);
      expect(await tool('读取已冻结 Skill').isDisabled()).toBe(false);
      await tool('联网搜索').check();
      await save();
      await open();
      await tab('技能');
      await openIndependentTools(page);
      expect(await tool('联网搜索').isChecked()).toBe(true);
      expect(
        (await directory()).currentDraft.definition.capabilities
          .explicitToolNames,
      ).toEqual(['workspace.file.list', 'web.search']);
      await page.screenshot({
        path: '/tmp/met155-dependency-tools.png',
        fullPage: true,
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page
        .getByRole('region', { name: `技能：p18-${f.skillId}`, exact: true })
        .scrollIntoViewIfNeeded();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      await page.screenshot({
        path: '/tmp/met155-unified-skills-mobile.png',
        fullPage: true,
      });
      await page.setViewportSize({ width: 1440, height: 1050 });
      await publish();
      const first = await directory();
      const firstPublished = await f.revision(first.currentPublished.id);
      const tenantFirst = await tenantVersion();
      const member = await authenticateSession(
        (await createSession(f.ownerId)).token,
        { organizationId: f.organizationId, workspaceId: f.workspaceId },
      );
      const workspace = await getEmployeeWorkspace(member!, f.workspaceId);
      expect(
        workspace.employees.some((employee) => employee.id === tenantFirst.id),
      ).toBe(true);
      await createChatSession(member!, {
        workspaceId: f.workspaceId,
        employeeAssignmentId: tenantFirst.id,
        title: 'MET155 frozen capability verification',
      });
      const frozen = frozenPackageSkills(tenantFirst.manifest.runtimePackage);
      expect(frozen).toHaveLength(2);
      const resource = readFrozenSkillResource(
        frozen,
        `p18-${f.skillId}`,
        'references/rules.txt',
      );
      expect(Buffer.from(resource.contentBase64, 'base64').toString()).toBe(
        'Reviewed A\n',
      );
      expect(resource.bundleChecksum).toBe(f.a.checksum);

      await tab('技能');
      await skill(f.skillId).uncheck();
      await tab('技能');
      await openIndependentTools(page);
      expect(await tool('读取工作区文件').isChecked()).toBe(false);
      expect(await tool('读取已冻结 Skill').isChecked()).toBe(false);
      expect(
        (await directory()).currentDraft.definition.capabilities.toolNames,
      ).toContain('workspace.skill.read');
      expect(await tool('联网搜索').isChecked()).toBe(true);
      await save();
      await open();
      await tab('技能');
      await skill(otherSkill.skillId).uncheck();
      await tab('技能');
      await openIndependentTools(page);
      expect(await tool('读取已冻结 Skill').isChecked()).toBe(false);
      expect(await tool('读取网页').isChecked()).toBe(false);
      expect(await tool('工作区文件列表').isChecked()).toBe(true);
      expect(await tool('联网搜索').isChecked()).toBe(true);
      await publish();
      expect((await tenantVersion()).manifest.runtimePackage.skills).toEqual(
        [],
      );
      expect(
        (await directory()).currentPublished.definition.capabilities.toolNames,
      ).toEqual(['workspace.file.list', 'web.search']);
      expect(
        (await f.revision(first.currentPublished.id)).runtime_profile,
      ).toEqual(firstPublished.runtime_profile);

      await page
        .getByLabel('回滚原因', { exact: true })
        .fill('Verify frozen capability rollback');
      page.once('dialog', (dialog) => void dialog.accept());
      await tab('回滚到上一发布');
      await page
        .getByText(/已回滚到发布 revision/)
        .first()
        .waitFor();
      expect((await tenantVersion()).manifest.runtimePackage).toEqual(
        tenantFirst.manifest.runtimePackage,
      );
      expect((await directory()).currentPublished.id).toBe(
        first.currentPublished.id,
      );
    } finally {
      await context.close();
      if (oldEnvironment === undefined) delete process.env.ALLRICE_ENV;
      else process.env.ALLRICE_ENV = oldEnvironment;
    }
  }, 60000);
  it('reads real Skills and canonical tools, reviews an exact scope, rejects changed policy then publishes after fresh confirmation', async () => {
    const f = await createEmployeeAdministrationFixture(fixture.db);
    await f.preview();
    expect((await f.publish()).valid).toBe(true);
    await savePlatformEmployeeDraft(f.employeeId, {
      definition: {
        ...f.definition,
        name: 'MET151 UI fixture',
        capabilities: {
          ...f.definition.capabilities,
          toolNames: ['workspace.skill.read', 'browser.workspace'],
        },
      },
    });
    const { page, context } = await pageFor();
    try {
      await page.goto(
        `${origin}/runtime-console?view=employees&workspaceId=${f.workspaceId}`,
      );
      await page
        .getByRole('button')
        .filter({ hasText: 'MET151 UI fixture' })
        .click();
      await page.getByRole('button', { name: '人设', exact: true }).click();
      const palette = page.getByRole('group', {
        name: '员工配色',
        exact: true,
      });
      expect(await palette.getByRole('radio').count()).toBe(12);
      const slate = palette.getByRole('radio', { name: '暖石板', exact: true });
      await palette.getByRole('radio', { name: '梅紫', exact: true }).waitFor();
      const violet = palette.getByRole('radio', {
        name: '鸢尾紫',
        exact: true,
      });
      await violet.check();
      await slate.check();
      expect(await slate.isChecked()).toBe(true);
      expect(await violet.isChecked()).toBe(false);
      if (process.env.ALLRICE_EMPLOYEE_COLORS_SCREENSHOT)
        await palette.screenshot({
          path: process.env.ALLRICE_EMPLOYEE_COLORS_SCREENSHOT,
        });
      await page.getByRole('button', { name: '技能', exact: true }).click();
      await openIndependentTools(page);
      await page.getByText('专用浏览器（本地优先）', { exact: true }).waitFor();
      await page.getByText('本地项目预览', { exact: true }).waitFor();
      await page.getByRole('checkbox', { name: /云端隔离脚本/ }).check();
      const saving = page.waitForResponse(
        (response) =>
          response.url() ===
            `${origin}/api/v1/admin/platform-employees/${f.employeeId}` &&
          response.request().method() === 'PUT',
      );
      await page.getByRole('button', { name: '保存草稿', exact: true }).click();
      const saved = await saving;
      expect(saved.status()).toBe(200);
      expect((await saved.json()).validation.valid).toBe(true);
      await expect
        .poll(async () =>
          page
            .getByRole('button', { name: '保存草稿', exact: true })
            .isEnabled(),
        )
        .toBe(true);
      await f.preview(); // Synthetic completion only; draft save/compile above uses real UI/HTTP.
      await page.reload();
      await page
        .getByRole('button')
        .filter({ hasText: 'MET151 UI fixture' })
        .click();
      await page.getByRole('button', { name: '人设', exact: true }).click();
      expect(await slate.isChecked()).toBe(true);
      const unreviewed = await context.request.post(
        `${origin}/api/v1/admin/platform-employees/${f.employeeId}/publish`,
        {
          headers: { Origin: origin },
          data: { workspaceIds: [f.workspaceId] },
        },
      );
      expect(unreviewed.status()).toBe(409);
      expect(
        await page.getByRole('button', { name: '安全', exact: true }).count(),
      ).toBe(0);
      expect(await page.locator('option[value="autonomous"]').count()).toBe(0);
      await page.getByRole('button', { name: '技能', exact: true }).click();
      await page
        .getByRole('button', {
          name: `查看 p18-${f.skillId} 内容`,
          exact: true,
        })
        .click();
      await page
        .getByRole('region', { name: 'Skill 只读内容' })
        .getByText(/Synthetic reviewed Skill/)
        .waitFor();
      await page.getByRole('button', { name: '发布更新', exact: true }).click();
      expect(
        await page
          .getByRole('checkbox', { name: /^Synthetic publication/ })
          .count(),
      ).toBe(0);
      expect(
        await page
          .getByRole('button', { name: '确认更新到租户', exact: true })
          .isDisabled(),
      ).toBe(true);
      await page
        .getByRole('button', { name: '查看发布检查与版本差异', exact: true })
        .click();
      await page.getByRole('region', { name: '发布预检' }).waitFor();
      await page.getByText(/browser.observe 当前策略禁止/).waitFor();
      await page.getByText(/查看与已发布版本的差异/).click();
      await page
        .getByLabel('我已确认版本差异、发布范围及尚未满足的运行条件', {
          exact: true,
        })
        .check();
      // Another administrator edits policy after review using the real HTTP service.
      const url = `${origin}/api/v1/admin/tenants/${f.organizationId}/policy`;
      expect(
        (
          await context.request.put(url, {
            headers: { Origin: origin },
            data: {
              workspaceId: f.workspaceId,
              expectedVersion: null,
              controls: {
                version: 1,
                enabled: false,
                mode: 'execute',
                rules: [],
              },
              reason: 'Synthetic concurrent policy change',
            },
          })
        ).status(),
      ).toBe(200);
      await page
        .getByRole('button', { name: '确认更新到租户', exact: true })
        .click();
      await page
        .getByText(/请重新预检并确认发布范围/)
        .first()
        .waitFor();
      expect(await f.assigned()).toBe(1);
      await page
        .getByRole('button', { name: '查看发布检查与版本差异', exact: true })
        .click();
      await page
        .getByLabel('我已确认版本差异、发布范围及尚未满足的运行条件', {
          exact: true,
        })
        .check();
      await page.screenshot({
        path: '/tmp/met151-publication-review.png',
        fullPage: true,
      });
      await page
        .getByRole('button', { name: '确认更新到租户', exact: true })
        .click();
      await page
        .getByText(/已更新 1 家公司、1 名员工/)
        .first()
        .waitFor();
      expect(await f.assigned()).toBe(1);
      const [published] = await fixture.db`
        select v.manifest from allrice_employee_assignments a
        join allrice_employee_versions v on v.id=a.employee_version_id
        where a.workspace_id=${f.workspaceId} and a.active`;
      expect(published?.manifest.appearance.accentColor).toBe('slate');
      expect(
        await fixture.db`select id from allrice_memberships where user_id=${platform.user.id} and organization_id=${f.organizationId}`,
      ).toHaveLength(0);
    } finally {
      await context.close();
    }
  }, 60000);
  it('saves account access without a role selector, persists it, and does not grant platform membership', async () => {
    const { page, context } = await pageFor();
    try {
      await page
        .getByRole('button', { name: '编辑 Snow fixture', exact: true })
        .click();
      expect(await page.getByLabel('成员角色').count()).toBe(0);
      await page.getByLabel('授权有效', { exact: true }).uncheck();
      await page
        .getByRole('button', { name: '确认保存授权', exact: true })
        .click();
      await page
        .getByRole('status')
        .filter({ hasText: '修改已保存' })
        .waitFor();
      const [row] =
        await fixture.db`select role,id,active from allrice_memberships where user_id=${snow.user.id} and organization_id=${snow.organizationId}`;
      expect(row!.role).toBe('member');
      expect(row!.active).toBe(false);
      const [audit] =
        await fixture.db`select actor_id,metadata from allrice_audit_events where resource_id=${row!.id} and action='tenant.member.updated' order by occurred_at desc limit 1`;
      expect(audit!.actor_id).toBe(platform.user.id);
      expect(audit!.metadata.deviceAuthorizationChanged).toBe(false);
      await expect(
        ensureBootstrapPortalPrincipal(snow.input, fixture.db),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await page.reload();
      await page.getByLabel('管理租户').selectOption(snow.organizationId);
      await page.getByRole('button', { name: '租户账号', exact: true }).click();
      await page
        .getByRole('row')
        .filter({ hasText: 'Snow fixture' })
        .getByText('授权已停用', { exact: true })
        .waitFor();
      await page.screenshot({ path: '/tmp/met151-tenant-admin-desktop.png' });
      expect(
        await page
          .getByRole('table')
          .evaluate((table) => getComputedStyle(table).color),
      ).toBe('rgb(233, 237, 242)');
      expect(
        await fixture.db`select id from allrice_memberships where user_id=${platform.user.id} and organization_id=${snow.organizationId}`,
      ).toHaveLength(0);
    } finally {
      await context.close();
    }
  });
  it('discards unsaved state only after confirmation, keeps scope isolated, and renders narrow screens', async () => {
    const { page, context } = await pageFor(platform, 390);
    try {
      await page
        .getByRole('button', { name: '编辑 Snow fixture', exact: true })
        .click();
      await page.getByLabel('成员备注（可选）').fill('Do not leak this draft');
      page.once('dialog', (dialog) => dialog.dismiss());
      await page.getByLabel('管理租户').selectOption(other.organizationId);
      expect(await page.getByLabel('管理租户').inputValue()).toBe(
        snow.organizationId,
      );
      page.once('dialog', (dialog) => dialog.accept());
      await page.getByLabel('管理租户').selectOption(other.organizationId);
      await page
        .getByRole('button', { name: '编辑 Other fixture', exact: true })
        .waitFor();
      expect(await page.getByLabel('成员备注（可选）').count()).toBe(0);
      expect(await page.getByText('Do not leak this draft').count()).toBe(0);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await page.screenshot({ path: '/tmp/met151-tenant-admin-mobile.png' });
    } finally {
      await context.close();
    }
  });
  it('denies tenant-admin direct API requests and cross-origin writes, and treats unconfirmed saves as non-retryable', async () => {
    const { page, context } = await pageFor();
    try {
      await page
        .getByRole('button', { name: '编辑 Snow fixture', exact: true })
        .click();
      await page.getByLabel('授权有效', { exact: true }).check();
      await page
        .getByLabel('成员备注（可选）')
        .fill('Synthetic unavailable save');
      const before = requests.filter((r) => r.startsWith('PATCH')).length;
      await page.route('**/members/*', (route) =>
        route.fulfill({
          status: 503,
          json: { code: 'TENANT_ADMIN_UNAVAILABLE' },
        }),
      );
      await page
        .getByRole('button', { name: '确认保存授权', exact: true })
        .click();
      await page.getByRole('alert').waitFor();
      expect(
        await page
          .getByRole('button', { name: '确认保存授权', exact: true })
          .count(),
      ).toBe(0);
      expect(requests.filter((r) => r.startsWith('PATCH')).length).toBe(before);
      await page.unroute('**/members/*');
      await page.getByRole('button', { name: '刷新账号', exact: true }).click();
      await page
        .getByRole('button', { name: '编辑 Snow fixture', exact: true })
        .waitFor();
      const [row] =
        await fixture.db`select id,md5(to_jsonb(m)::text) as version from allrice_memberships m where user_id=${snow.user.id} and organization_id=${snow.organizationId}`;
      const payload = {
        workspaceId: null,
        expectedVersion: row!.version,
        role: 'admin',
        active: true,
        reason: 'Synthetic rejected write',
      };
      const write = await context.request.patch(
        `${origin}/api/v1/admin/tenants/${snow.organizationId}/members/${row!.id}`,
        { headers: { Origin: 'https://attacker.example' }, data: payload },
      );
      expect(write.status()).toBe(403);
      await fixture.db`update allrice_memberships set role='admin' where user_id=${snow.user.id}`;
      await context.addCookies([
        { name: 'fixture_session', value: snow.session.token, url: origin },
      ]);
      expect(
        (await context.request.get(`${origin}/api/v1/admin/tenants`)).status(),
      ).toBe(403);
      expect(
        (
          await context.request.patch(
            `${origin}/api/v1/admin/tenants/${snow.organizationId}/members/${row!.id}`,
            { headers: { Origin: origin }, data: payload },
          )
        ).status(),
      ).toBe(403);
    } finally {
      await context.close();
    }
  });
});
