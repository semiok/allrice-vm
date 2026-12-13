import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  MATERIALS_SCIENCE_PACK_ID,
  decodeScienceMention,
} from '@allrice/contracts';
import type {
  Browser,
  Page,
} from '../../../worker/node_modules/playwright-core/index.js';
import * as client from '../../../../packages/database/src/core/client.ts';
import { dEntryReleasePolicyKey } from '../../../../packages/database/src/d-entry-release-policy.ts';
import { createEmployeeInstance } from '../../../../packages/database/src/employees/employee-instances.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
} from '../../../../packages/database/src/identity.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from '../../../../packages/database/src/runtime.fixture.ts';
import { setMeIndustryPackEmployees } from '../../../../packages/database/src/science-pack.ts';
import { sciencePackHandlers } from '../../lib/d-entry/science-pack-http';
import { organizationAdministrationHttp } from '../../lib/organization-administration/http';
import { tenantAdministrationHttp } from '../../lib/tenant-administration/http';
import { tenantEmployeesHttp } from '../../lib/tenant-administration/tenant-employees-http';
import { tenantPolicyHttp } from '../../lib/tenant-administration/policy-http';
import { tenantResourcesHttp } from '../../lib/tenant-administration/resources-http';
import { tenantValidationHttp } from '../../lib/tenant-administration/validation-http';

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

integration(
  '4.2.5 materials science pack full-stack E2E (Admin + Vocational + @材料科研 + real PostgreSQL)',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let browser: Browser;
    let server: Server;
    let origin: string;
    let dshCss = '';
    const failures: string[] = [];

    let platformAdmin: Awaited<ReturnType<typeof createPrincipal>>;
    let memberUser: Awaited<ReturnType<typeof createPrincipal>>;
    let employeeA: { id: string; name: string };
    let employeeB: { id: string; name: string };
    let employeeC: { id: string; name: string };

    const screenshotDir = process.env.ALLRICE_SCIENCE_SCREENSHOT_DIR?.trim();

    async function createPrincipal(
      displayName: string,
      role: 'admin' | 'member',
      options?: { platformOrg?: boolean },
    ) {
      const slug = `sci-e2e-${randomUUID().slice(0, 8)}`;
      const p = await ensureBootstrapPortalPrincipal(
        {
          organizationSlug: slug,
          organizationName: displayName,
          workspaceSlug: 'default',
          workspaceName: 'Default Workspace',
          email: `${slug}@example.test`,
          displayName,
          role,
        },
        fixture.db,
      );
      if (options?.platformOrg) {
        await fixture.db`
          update allrice_organizations
          set slug = 'allrice-platform'
          where id = ${p.organizationId}`;
      }
      const session = await createSession(p.user.id);
      const context = await authenticateSession(session.token, {
        organizationId: p.organizationId,
        workspaceId: p.workspaceId,
      });
      if (!context) throw new Error('Failed to authenticate E2E session');
      return { ...p, session, context };
    }

    async function setTheme(page: Page, theme: 'light' | 'dark') {
      await page.evaluate((mode) => {
        document.documentElement.dataset.theme = mode;
        if (mode === 'dark') {
          document.body.setAttribute('data-ds-dark-theme', '');
          document.body.style.colorScheme = 'dark';
        } else {
          document.body.removeAttribute('data-ds-dark-theme');
          document.body.style.colorScheme = 'light';
        }
      }, theme);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        );
      });
    }

    async function assertNoOverflowAndCapture(
      page: Page,
      options: {
        width: number;
        height: number;
        theme: 'light' | 'dark';
        fileName: string;
      },
    ) {
      await page.setViewportSize({
        width: options.width,
        height: options.height,
      });
      await setTheme(page, options.theme);
      const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
      if (screenshotDir) {
        await mkdir(screenshotDir, { recursive: true });
        await page.screenshot({
          path: join(screenshotDir, options.fileName),
          fullPage: false,
        });
      }
    }

    beforeAll(async () => {
      fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
      ports.storage.mockReturnValue(runtimeFixtureStorage(fixture.db));
      vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);

      platformAdmin = await createPrincipal('Platform Control Plane', 'admin', {
        platformOrg: true,
      });
      memberUser = await createPrincipal('Alpha Materials Lab', 'member');
      vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', platformAdmin.user.email);
      await fixture.db`
        delete from allrice_settings
        where scope_type = 'system' and key = ${dEntryReleasePolicyKey}`;
      await fixture.db`
        insert into allrice_settings (scope_type, key, value)
        values (
          'system',
          ${dEntryReleasePolicyKey},
          ${fixture.db.json({
            revision: randomUUID(),
            defaultGeneration: '3.x',
            selections: [
              {
                organizationId: memberUser.organizationId,
                personId: memberUser.user.id,
              },
            ],
          })}
        )`;

      const empA = await createEmployeeInstance(memberUser.context, {
        expectedOwnerId: memberUser.user.id,
        workspaceId: memberUser.workspaceId,
        requestId: randomUUID(),
        profile: { name: '材料计算助手 A' },
      });
      const empB = await createEmployeeInstance(memberUser.context, {
        expectedOwnerId: memberUser.user.id,
        workspaceId: memberUser.workspaceId,
        requestId: randomUUID(),
        profile: { name: '实验表征助手 B' },
      });
      employeeA = { id: empA.id, name: '材料计算助手 A' };
      employeeB = { id: empB.id, name: '实验表征助手 B' };
      employeeC = { id: '', name: '新入职文献助手 C' };

      ports.context.mockImplementation(async (request: Request) => {
        const token = request.headers
          .get('cookie')
          ?.match(/fixture_session=([^;]+)/)?.[1];
        return token ? authenticateSession(token) : null;
      });

      const cssParts: string[] = [];
      for (const name of [
        'design-platform',
        'base',
        'ui-radius-tokens',
        'ui-focus-tokens',
        'ui-surface-tokens',
        'ui-content-tokens',
      ]) {
        cssParts.push(
          await readFile(
            resolve(process.cwd(), `apps/web/app/dsh-upstream/${name}.css`),
            'utf8',
          ),
        );
      }
      cssParts.push(
        await readFile(
          resolve(process.cwd(), 'packages/ui/src/tokens.css'),
          'utf8',
        ),
      );
      dshCss = cssParts.join('\n');

      const require = createRequire(import.meta.url);
      const { build } = createRequire(require.resolve('tsx'))('esbuild');
      const built = await build({
        absWorkingDir: process.cwd(),
        entryPoints: ['apps/web/test/science-pack-e2e-page.tsx'],
        bundle: true,
        format: 'esm',
        splitting: true,
        platform: 'browser',
        write: false,
        outdir: '/unused-science-e2e',
        jsx: 'automatic',
        loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
        define: {
          'process.env.NODE_ENV': '"development"',
          'process.env': '{}',
        },
      });
      const js = built.outputFiles.find((f: { path: string }) =>
        f.path.endsWith('/science-pack-e2e-page.js'),
      ).contents;
      const bundleCss =
        built.outputFiles.find((f: { path: string }) =>
          f.path.endsWith('/science-pack-e2e-page.css'),
        )?.contents ?? Buffer.from('');
      const assets = new Map<string, Uint8Array>(
        built.outputFiles.map(
          (file: { path: string; contents: Uint8Array }) => [
            file.path.slice(file.path.lastIndexOf('/')),
            file.contents,
          ],
        ),
      );

      server = createServer(async (req, res) => {
        try {
          const url = new URL(req.url!, origin);
          const path = url.pathname;
          if (path.startsWith('/api/')) {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            const headers = new Headers();
            for (const [key, value] of Object.entries(req.headers)) {
              if (typeof value === 'string') headers.set(key, value);
            }
            const request = new Request(url, {
              method: req.method,
              headers,
              ...(chunks.length
                ? { body: Buffer.concat(chunks).toString('utf8') }
                : {}),
            });
            const parts = path.split('/');
            let result: Response;
            if (
              parts[3] === 'me' &&
              parts[4] === 'industry-packs' &&
              !parts[5]
            ) {
              result = await sciencePackHandlers.meGetIndustryPacks(request);
            } else if (
              parts[3] === 'me' &&
              parts[4] === 'industry-packs' &&
              parts[5] &&
              parts[6] === 'employees'
            ) {
              result = await sciencePackHandlers.mePutIndustryPackEmployees(
                request,
                {
                  params: Promise.resolve({
                    packId: decodeURIComponent(parts[5]),
                  }),
                },
              );
            } else if (
              parts[3] === 'admin' &&
              parts[4] === 'tenants' &&
              parts[5] &&
              parts[6] === 'industry-packs'
            ) {
              result =
                request.method === 'PUT'
                  ? await sciencePackHandlers.adminPutIndustryPacks(request, {
                      params: Promise.resolve({ organizationId: parts[5] }),
                    })
                  : await sciencePackHandlers.adminGetIndustryPacks(request, {
                      params: Promise.resolve({ organizationId: parts[5] }),
                    });
            } else if (
              parts[3] === 'admin' &&
              parts[4] === 'tenants' &&
              parts[5] &&
              ['quotas', 'environments', 'mcp', 'local-mcp'].includes(
                parts[6] ?? '',
              )
            ) {
              result = await tenantResourcesHttp(
                request,
                parts[5],
                parts[6] as 'quotas' | 'environments' | 'mcp' | 'local-mcp',
              );
            } else if (
              parts[3] === 'admin' &&
              parts[4] === 'tenants' &&
              parts[5] &&
              parts[6] === 'employees'
            ) {
              result = await tenantEmployeesHttp(request, parts[5]);
            } else if (
              parts[3] === 'admin' &&
              parts[4] === 'tenants' &&
              parts[5] &&
              parts[6] === 'validation'
            ) {
              result = await tenantValidationHttp(request, parts[5]);
            } else if (
              parts[3] === 'admin' &&
              parts[4] === 'tenants' &&
              parts[5] &&
              parts[6] === 'policy'
            ) {
              result = await tenantPolicyHttp(request, parts[5]);
            } else if (parts[3] === 'admin' && parts[4] === 'organizations') {
              const action =
                parts[6] === 'departments'
                  ? 'departments'
                  : parts[8] === 'status'
                    ? 'status'
                    : parts[8] === 'password'
                      ? 'password'
                      : parts[6] === 'people' && !parts[7]
                        ? 'people'
                        : undefined;
              result = await organizationAdministrationHttp(
                request,
                parts[5],
                parts[7],
                action,
              );
            } else if (parts[3] === 'admin' && parts[4] === 'tenants') {
              result = await tenantAdministrationHttp(
                request,
                parts[5],
                parts[7],
              );
            } else {
              result = new Response(JSON.stringify({ error: 'not_found' }), {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            res.writeHead(result.status, Object.fromEntries(result.headers));
            res.end(await result.text());
            return;
          }

          if (path === '/app.js') {
            res.writeHead(200, { 'Content-Type': 'application/javascript' });
            res.end(js);
            return;
          }
          if (path === '/dsh.css') {
            res.writeHead(200, { 'Content-Type': 'text/css' });
            res.end(dshCss);
            return;
          }
          if (path === '/app.css') {
            res.writeHead(200, { 'Content-Type': 'text/css' });
            res.end(bundleCss);
            return;
          }
          if (assets.has(path)) {
            res.writeHead(200, {
              'Content-Type': path.endsWith('.js')
                ? 'application/javascript'
                : 'application/octet-stream',
            });
            res.end(assets.get(path));
            return;
          }

          const employeesList = [employeeA, employeeB].concat(
            employeeC.id ? [employeeC] : [],
          );
          const bootstrapJson = JSON.stringify({
            organizationId: memberUser.organizationId,
            workspaceId: memberUser.workspaceId,
            viewerId: memberUser.user.id,
            loginSessionId: memberUser.context.sessionId,
            employees: employeesList,
          });
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/dsh.css"><link rel="stylesheet" href="/app.css"></head><body style="margin:0;background:var(--dsw-alias-bg-base,#f8fafc);color:var(--dsw-alias-label-primary,#0f172a)"><div id="root"></div><script id="science-e2e-bootstrap" type="application/json">${bootstrapJson}</script><script type="module" src="/app.js"></script></body></html>`,
          );
        } catch (error) {
          failures.push(
            error instanceof Error
              ? (error.stack ?? error.message)
              : String(error),
          );
          res.writeHead(500);
          res.end('{}');
        }
      });

      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Failed to bind E2E server address');
      }
      origin = `http://127.0.0.1:${address.port}`;

      const { chromium } = createRequire(
        resolve(process.cwd(), 'apps/worker/package.json'),
      )('playwright-core');
      browser = await chromium.launch({
        headless: true,
        executablePath:
          process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
          process.env.ALLRICE_BROWSER_EXECUTABLE ??
          (process.platform === 'darwin'
            ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
            : chromium.executablePath()),
      });
    }, 120_000);

    afterAll(async () => {
      await browser?.close();
      server?.closeAllConnections();
      if (server) await new Promise<void>((done) => server.close(() => done()));
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      if (fixture) await fixture.close();
      expect(failures).toEqual([]);
    }, 30_000);

    it(
      'completes admin enablement -> automatic inheritance -> vocational opt-out/restore -> @材料科研 catalog -> zero auto-submit across 1440 & 390 light/dark',
      { timeout: 90_000 },
      async () => {
        // 1) Admin Console: enable Materials Science Pack for Alpha Materials Lab.
        const adminContext = await browser.newContext({
          viewport: { width: 1440, height: 900 },
          reducedMotion: 'reduce',
        });
        await adminContext.addCookies([
          {
            name: 'fixture_session',
            value: platformAdmin.session.token,
            url: origin,
          },
        ]);
        const adminPage = await adminContext.newPage();
        adminPage.setDefaultTimeout(15_000);
        adminPage.on('pageerror', (err) =>
          failures.push(err.stack ?? err.message),
        );

        try {
          await adminPage.goto(`${origin}/?view=admin`);
          await adminPage
            .getByLabel('管理公司', { exact: true })
            .selectOption(memberUser.organizationId);
          await adminPage
            .getByRole('tab', { name: '行业解决方案', exact: true })
            .click();

          await adminPage
            .getByText('材料科研行业解决方案', { exact: false })
            .first()
            .waitFor();
          await adminPage.getByText('状态：未开通').waitFor();

          // Enable pack, choose 4096 MiB tier, and provide an audit reason.
          await adminPage
            .getByLabel('开通材料科研行业解决方案', { exact: true })
            .check();
          await adminPage
            .getByLabel('材料科研行业解决方案启动内存档位', { exact: true })
            .selectOption('4096');
          await adminPage
            .getByLabel('材料科研行业解决方案变更原因', { exact: true })
            .fill('批准 Alpha Materials Lab 开通材料科研行业包一期');
          await adminPage
            .getByRole('button', { name: '确认保存行业包配置', exact: true })
            .click();

          await adminPage
            .getByText('状态：公司已开通 · 账号全员默认启用')
            .waitFor();
          await adminPage
            .getByText('启用 2 / 2 位（单员工停用 0 位）')
            .waitFor();

          await assertNoOverflowAndCapture(adminPage, {
            width: 1440,
            height: 900,
            theme: 'light',
            fileName: 'admin-1440-light.png',
          });
          await assertNoOverflowAndCapture(adminPage, {
            width: 1440,
            height: 900,
            theme: 'dark',
            fileName: 'admin-1440-dark.png',
          });
          await assertNoOverflowAndCapture(adminPage, {
            width: 390,
            height: 844,
            theme: 'light',
            fileName: 'admin-390-light.png',
          });
          await assertNoOverflowAndCapture(adminPage, {
            width: 390,
            height: 844,
            theme: 'dark',
            fileName: 'admin-390-dark.png',
          });
        } finally {
          await adminContext.close();
        }

        // 2) Create a brand-new Employee C AFTER company enablement -> inherits enabled automatically.
        const createdC = await createEmployeeInstance(memberUser.context, {
          expectedOwnerId: memberUser.user.id,
          workspaceId: memberUser.workspaceId,
          requestId: randomUUID(),
          profile: { name: '新入职文献助手 C' },
        });
        employeeC = { id: createdC.id, name: '新入职文献助手 C' };

        // 3) Foreground Vocational Center + @材料科研 Mention Catalog as Member User.
        const memberContext = await browser.newContext({
          viewport: { width: 1440, height: 900 },
          reducedMotion: 'reduce',
        });
        await memberContext.addCookies([
          {
            name: 'fixture_session',
            value: memberUser.session.token,
            url: origin,
          },
        ]);
        const memberPage = await memberContext.newPage();
        memberPage.setDefaultTimeout(15_000);
        memberPage.on('pageerror', (err) =>
          failures.push(err.stack ?? err.message),
        );

        try {
          await memberPage.goto(`${origin}/?view=vocational`);
          const summary = memberPage.getByRole('region', {
            name: '材料科研行业解决方案',
          });
          await summary.waitFor();

          // All 3 employees (including newly created C) are enabled by default.
          const picker = summary.getByRole('region', { name: '按员工启用' });
          const expand = picker.getByRole('button', {
            name: '按员工启用 3 / 3',
          });
          expect(await expand.getAttribute('aria-expanded')).toBe('false');
          expect(await picker.getByRole('switch').count()).toBe(0);
          await expand.click();
          for (const emp of [employeeA, employeeB, employeeC]) {
            const toggle = picker.getByRole('switch', { name: emp.name });
            expect(await toggle.getAttribute('aria-checked')).toBe('true');
          }

          // All 6 read-only groups rendered with ZERO per-item switches outside picker.
          for (const groupTitle of [
            '软件与计算环境',
            '参考数据集与赝势库',
            '机器学习势模型',
            '专用技能',
            '交付质检规则',
            '示例任务',
          ]) {
            await memberPage
              .getByRole('region', { name: groupTitle })
              .waitFor();
          }
          const totalSwitches = await memberPage.getByRole('switch').count();
          expect(totalSwitches).toBe(3);

          // Open detail dialog -> press Esc -> dialog closes and focus returns to launcher button.
          const softwareRegion = memberPage.getByRole('region', {
            name: '软件与计算环境',
          });
          const detailBtn = softwareRegion
            .getByRole('button', { name: /查看.*详情/ })
            .first();
          const expectedAriaLabel = await detailBtn.getAttribute('aria-label');
          await detailBtn.click();
          const dialog = memberPage.getByRole('dialog');
          await dialog.waitFor();
          await memberPage.keyboard.press('Escape');
          await dialog.waitFor({ state: 'hidden' });
          const focusedLabel = await memberPage.evaluate(
            () => document.activeElement?.getAttribute('aria-label') ?? '',
          );
          expect(focusedLabel).toBe(expectedAriaLabel);

          // Capture vocational screenshots at 1440 & 390 in light & dark with 0 horizontal overflow.
          await assertNoOverflowAndCapture(memberPage, {
            width: 1440,
            height: 900,
            theme: 'light',
            fileName: 'vocational-1440-light.png',
          });
          await assertNoOverflowAndCapture(memberPage, {
            width: 1440,
            height: 900,
            theme: 'dark',
            fileName: 'vocational-1440-dark.png',
          });
          await assertNoOverflowAndCapture(memberPage, {
            width: 390,
            height: 844,
            theme: 'light',
            fileName: 'vocational-390-light.png',
          });
          await assertNoOverflowAndCapture(memberPage, {
            width: 390,
            height: 844,
            theme: 'dark',
            fileName: 'vocational-390-dark.png',
          });
          await memberPage.setViewportSize({ width: 1440, height: 900 });
          await setTheme(memberPage, 'light');

          // Opt out Employee B only (whole-pack switch).
          const empBToggle = picker.getByRole('switch', {
            name: employeeB.name,
          });
          await empBToggle.click();
          await expect
            .poll(() => empBToggle.getAttribute('aria-checked'))
            .toBe('false');
          expect(
            await picker
              .getByRole('switch', { name: employeeA.name })
              .getAttribute('aria-checked'),
          ).toBe('true');

          // Opted-out Employee B cannot populate example draft from vocational detail (FE-P1-3).
          await memberPage
            .getByLabel('当前测试员工')
            .getByRole('button', { name: employeeB.name, exact: true })
            .click();
          const examplesRegion = memberPage.getByRole('region', {
            name: '示例任务',
          });
          await examplesRegion
            .getByRole('button', { name: /查看.*详情/ })
            .first()
            .click();
          const optedOutDialog = memberPage.getByRole('dialog');
          await optedOutDialog.waitFor();
          await optedOutDialog
            .getByText('为当前员工启用后，可带入对话。')
            .waitFor();
          expect(
            await optedOutDialog
              .getByRole('button', { name: '用这个例子', exact: true })
              .isDisabled(),
          ).toBe(true);
          await memberPage.keyboard.press('Escape');
          await optedOutDialog.waitFor({ state: 'hidden' });

          // Switch back to enabled Employee A and test "用这个例子" -> populates draft with 0 submit & 0 Run.
          await memberPage
            .getByLabel('当前测试员工')
            .getByRole('button', { name: employeeA.name, exact: true })
            .click();
          await examplesRegion
            .getByRole('button', { name: /查看.*详情/ })
            .first()
            .click();
          await memberPage.getByRole('dialog').waitFor();
          await memberPage
            .getByRole('button', { name: '用这个例子', exact: true })
            .click();

          const draftBox = memberPage.getByLabel('对话草稿');
          await draftBox.waitFor();
          const draftAfterExample = await draftBox.inputValue();
          expect(draftAfterExample.length).toBeGreaterThan(20);
          expect(
            await memberPage.getByLabel('草稿发送统计').textContent(),
          ).toBe(JSON.stringify({ submitCount: 0, runCount: 0 }));

          // Verify @材料科研 peer to 企业资料 on Employee A.
          const listbox = memberPage.getByRole('listbox', {
            name: '@ 提及候选项',
          });
          await listbox
            .locator('[data-peer-root="company-materials"]')
            .waitFor();
          const rootOption = listbox.locator(
            '[data-candidate-label="材料科研"]',
          );
          await rootOption.waitFor();

          // Drill down into @材料科研/ -> shows 4 category folders.
          await rootOption.click();
          const queryInput = memberPage.getByLabel('@ 提及检索');
          expect(await queryInput.inputValue()).toBe('材料科研/');
          for (const folder of [
            '软件与环境',
            '参考数据集',
            '机器学习势模型',
            '专用技能与示例任务',
          ]) {
            await listbox
              .locator(`[data-candidate-label="${folder}"]`)
              .waitFor();
          }

          // Capture @材料科研 drilldown screenshots at 1440 & 390 in BOTH light and dark.
          await assertNoOverflowAndCapture(memberPage, {
            width: 1440,
            height: 900,
            theme: 'light',
            fileName: 'mention-1440-light.png',
          });
          await assertNoOverflowAndCapture(memberPage, {
            width: 1440,
            height: 900,
            theme: 'dark',
            fileName: 'mention-1440-dark.png',
          });
          await assertNoOverflowAndCapture(memberPage, {
            width: 390,
            height: 844,
            theme: 'light',
            fileName: 'mention-390-light.png',
          });
          await assertNoOverflowAndCapture(memberPage, {
            width: 390,
            height: 844,
            theme: 'dark',
            fileName: 'mention-390-dark.png',
          });
          await memberPage.setViewportSize({ width: 1440, height: 900 });
          await setTheme(memberPage, 'light');

          // 0ms local fuzzy search for LAMMPS, pymatgen, and MACE.
          for (const term of ['LAMMPS', 'pymatgen', 'MACE']) {
            await queryInput.fill(term);
            await expect
              .poll(async () => listbox.locator('[role="option"]').count())
              .toBeGreaterThan(0);
          }

          // Pick LAMMPS -> inserts chip & serializes valid [allrice-science:v1:...] codec.
          await queryInput.fill('LAMMPS');
          const lammpsOption = listbox
            .locator('[role="option"]')
            .filter({ hasText: 'LAMMPS' })
            .first();
          await lammpsOption.click();
          await memberPage
            .getByLabel('已插入科研引用芯片')
            .getByText(/LAMMPS/)
            .waitFor();
          const draftWithCodec = await draftBox.inputValue();
          const codecMatch = draftWithCodec.match(
            /\[allrice-science:v1:[^\]]+\]/,
          );
          expect(codecMatch).not.toBeNull();
          const decoded = decodeScienceMention(codecMatch![0]);
          expect(decoded).toMatchObject({
            packId: MATERIALS_SCIENCE_PACK_ID,
            itemKind: 'software',
          });
          expect(draftWithCodec).not.toContain('/Volumes/');
          expect(
            await memberPage.getByLabel('草稿发送统计').textContent(),
          ).toBe(JSON.stringify({ submitCount: 0, runCount: 0 }));

          await queryInput.fill('pymatgen');
          await listbox
            .locator('[role="option"]')
            .filter({ hasText: 'pymatgen' })
            .first()
            .click();
          await memberPage
            .getByLabel('已插入科研引用芯片')
            .getByText(/pymatgen/)
            .waitFor();
          const send = memberPage.getByRole('button', { name: '手动发送' });
          const statistics = memberPage.getByLabel('草稿发送统计');
          await send.click();
          await expect
            .poll(() => statistics.textContent())
            .toBe(JSON.stringify({ submitCount: 1, runCount: 1 }));
          const toggleScience = (enabled: boolean) =>
            setMeIndustryPackEmployees(
              memberUser.context,
              MATERIALS_SCIENCE_PACK_ID,
              {
                workspaceId: memberUser.workspaceId,
                employeeIds: [employeeA.id],
                enabled,
              },
              fixture.db,
            );
          await toggleScience(false);
          try {
            await send.click();
            await memberPage
              .getByRole('alert')
              .filter({ hasText: '当前员工已停用材料科研行业包' })
              .waitFor();
            expect(await statistics.textContent()).toBe(
              JSON.stringify({ submitCount: 1, runCount: 1 }),
            );
          } finally {
            await toggleScience(true);
          }

          // Switch to opted-out Employee B -> @材料科研 disappears immediately!
          await queryInput.fill('');
          await memberPage
            .getByLabel('当前测试员工')
            .getByRole('button', { name: employeeB.name, exact: true })
            .click();
          await listbox.locator('[data-mention-empty="true"]').waitFor();
          expect(
            await listbox.locator('[data-candidate-label="材料科研"]').count(),
          ).toBe(0);
          // 企业资料 stays visible as peer root.
          expect(
            await listbox
              .locator('[data-peer-root="company-materials"]')
              .count(),
          ).toBe(1);

          // Restore Employee B in vocational panel -> @材料科研 immediately reappears!
          await memberPage
            .getByRole('button', { name: '职业技能 · 行业方案', exact: true })
            .click();
          await picker
            .getByRole('button', { name: '按员工启用 2 / 3' })
            .click();
          const restoredSwitch = memberPage
            .getByRole('region', { name: '按员工启用' })
            .getByRole('switch', { name: employeeB.name });
          await restoredSwitch.click();
          await expect
            .poll(() => restoredSwitch.getAttribute('aria-checked'))
            .toBe('true');

          await memberPage
            .getByRole('button', { name: '对话 @ 提及目录', exact: true })
            .click();
          await listbox.locator('[data-candidate-label="材料科研"]').waitFor();
        } finally {
          await memberContext.close();
        }
      },
    );
  },
);
