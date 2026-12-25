import { investmentHttp } from '../../lib/organization-administration/investment-http';
import { listInvestmentEntries, saveInvestmentEntry } from '@allrice/database';
import { GET as runtimeInventoryHttp } from '../api/v1/admin/runtime-console/route';
import { GET as runtimeEventsHttp } from '../api/v1/admin/runtime-console/[sessionId]/events/route';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';
import type { Browser } from '../../../worker/node_modules/playwright-core/index.js';
import * as client from '../../../../packages/database/src/core/client.ts';
import {
  runtimeFixtureStorage,
  createRuntimeFixtureDatabase,
} from '../../../../packages/database/src/runtime.fixture.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
  login,
  createManagedOrganization,
  importOrganizationPeople,
  getEmployeeWorkspace,
  inspectCompanyDeliverable,
  createPersonalEmployeeMemory,
  correctPersonalEmployeeMemory,
} from '@allrice/database';
import {
  CompanyAssetDirectorySchema,
  CompanyAssetRevisionSchema,
  CompanyAssetSchema,
  accountEntrySessionHeader,
  withheldWriteReceiptHeader,
} from '@allrice/contracts';
import { tenantValidationFixture } from '../../../../packages/database/src/tenant-validation.fixture.ts';
import { organizationActivityHttp } from '../../lib/organization-administration/activity-http';
import { companyDeliverablesHttp } from '../../lib/organization-administration/deliverables-http';
import { companyAssetsHttp } from '../../lib/organization-administration/company-assets-http';
import { tenantValidationHttp } from '../../lib/tenant-administration/validation-http';
import { sciencePackHandlers } from '../../lib/d-entry/science-pack-http';
import { organizationFeishuAppHttp } from '../../lib/organization-administration/feishu-app-http';
import { feishuMcpDeploymentEnabled } from '@allrice/database/mcp-services';
import { organizationAdministrationHttp } from '../../lib/organization-administration/http';
import { organizationAssignmentsHttp } from '../../lib/organization-administration/assignments-http';
import { organizationAiDirectoryHttp } from '../../lib/organization-administration/ai-directory-http';
import { createOrganizationAiDirectoryFixture } from '../../../../packages/database/src/organization-ai-directory.fixture.ts';
import { changeReference } from '../../../../packages/database/src/reference-library.ts';
import { createEmployeeAdministrationFixture } from '../../../../packages/database/src/employee-administration.fixture.ts';

const ports = vi.hoisted(() => ({ context: vi.fn(), storage: vi.fn() }));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

vi.mock('../../lib/identity/session', () => ({
  getRequestContext: ports.context,
}));
vi.mock('../../lib/storage/runtime', () => ({
  getStorageAdapter: ports.storage,
}));
const integration =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' &&
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
integration('company administration UI -> HTTP -> isolated PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>,
    browser: Browser,
    server: Server,
    origin: string,
    adminToken: string;
  let feishuCredentialChecks = 0;
  const failures: string[] = [];
  const fixtureReplies = new Map<
    string,
    (response: Response) => Promise<Response>
  >();
  beforeAll(async () => {
    vi.stubEnv('ALLRICE_MCP_CREDENTIALS_KEY', 'ab'.repeat(32));
    vi.stubEnv('ALLRICE_NATIVE_RECURRING_ENABLED', '1');
    vi.stubEnv('ALLRICE_NATIVE_CALENDAR_ENABLED', '1');
    fixture = await createRuntimeFixtureDatabase();
    vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
    ports.storage.mockReturnValue(runtimeFixtureStorage(fixture.db));
    const p = await ensureBootstrapPortalPrincipal({
      organizationSlug: 'allrice-platform',
      organizationName: 'Platform',
      workspaceSlug: 'default',
      workspaceName: 'Default',
      email: 'browser-admin@example.test',
      displayName: 'Admin',
      role: 'member',
    });
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', p.user.email);
    adminToken = (await createSession(p.user.id)).token;
    ports.context.mockImplementation(async (request: Request) => {
      const token = request.headers
        .get('cookie')
        ?.match(/fixture_session=([^;]+)/)?.[1];
      return token ? authenticateSession(token) : null;
    });
    const { build } =
      await import('../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture');
    const built = await build({
      absWorkingDir: process.cwd(),
      entryPoints: ['apps/web/test/organization-administration-page.tsx'],
      bundle: true,
      format: 'esm',
      splitting: true,
      platform: 'browser',
      write: false,
      outdir: '/unused-org-admin',
      jsx: 'automatic',
      loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
      define: { 'process.env.NODE_ENV': '"development"', 'process.env': '{}' },
    });
    const assets = new Map<string, Uint8Array>(
      built.outputFiles.map((f: { path: string; contents: Uint8Array }) => [
        f.path.slice(f.path.lastIndexOf('/')),
        f.contents,
      ]),
    );
    server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url!, origin);
        if (url.pathname.startsWith('/api/')) {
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
          const parts = url.pathname.split('/'),
            action =
              parts[6] === 'departments'
                ? 'departments'
                : parts[8] === 'status'
                  ? 'status'
                  : parts[8] === 'password'
                    ? 'password'
                    : parts[6] === 'people' && !parts[7]
                      ? 'people'
                      : undefined;
          if (parts[6] === 'feishu-app') {
            const response = await organizationFeishuAppHttp(
              request,
              parts[5]!,
              async (_url, init) => {
                feishuCredentialChecks++;
                const { app_secret } = JSON.parse(String(init?.body));
                if (app_secret === 'bad-fixture-secret')
                  return Response.json({ code: 10014 }, { status: 400 });
                if (app_secret === 'bad-disabled-fixture-secret')
                  return Response.json({ code: 10015 });
                if (app_secret === 'oversize-fixture-secret')
                  return Response.json({
                    code: 0,
                    tenant_access_token: 'x'.repeat(17_000),
                  });
                return Response.json({
                  code: 0,
                  tenant_access_token: 'fixture-tenant-token',
                });
              },
            );
            res.writeHead(
              response.status,
              Object.fromEntries(response.headers),
            );
            res.end(await response.text());
            return;
          }
          const response =
            parts[6] === 'ai-directory' || parts[8] === 'ai-instances'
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
              : parts[3] === 'investment'
                ? await investmentHttp(request)
                : parts[6] === 'investment'
                  ? await investmentHttp(request, parts[5]!)
                  : parts[4] === 'runtime-console'
                    ? parts[6] === 'events'
                      ? await runtimeEventsHttp(request, {
                          params: Promise.resolve({ sessionId: parts[5]! }),
                        })
                      : await runtimeInventoryHttp(request)
                    : parts[4] === 'activity'
                      ? await organizationActivityHttp(request)
                      : parts[4] === 'tenants' && parts[6] === 'industry-packs'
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
                        : parts[4] === 'tenants' && parts[6] === 'validation'
                          ? await tenantValidationHttp(request, parts[5]!)
                          : parts[6] === 'deliverables'
                            ? await companyDeliverablesHttp(request, parts[5]!)
                            : parts[6] === 'assets'
                              ? await companyAssetsHttp(request, parts[5]!)
                              : parts[6] === 'ai-employees'
                                ? await organizationAssignmentsHttp(
                                    request,
                                    parts[5]!,
                                  )
                                : await organizationAdministrationHttp(
                                    request,
                                    parts[5],
                                    parts[7],
                                    action,
                                  );
          const outgoing = await (fixtureReplies.get(url.pathname)?.(
            response,
          ) ?? response);
          res.writeHead(outgoing.status, Object.fromEntries(outgoing.headers));
          res.end(Buffer.from(await outgoing.arrayBuffer()));
          return;
        }
        const asset = assets.get(url.pathname);
        res.writeHead(200, {
          'content-type': url.pathname.endsWith('.js')
            ? 'application/javascript'
            : url.pathname.endsWith('.css')
              ? 'text/css'
              : 'text/html',
        });
        res.end(
          asset ??
            `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/organization-administration-page.css"></head><body style="margin:0;background:#101216"><div id="root" data-feishu-app-enabled="${feishuMcpDeploymentEnabled()}"></div><script type="module" src="/organization-administration-page.js"></script></body></html>`,
        );
      } catch (e) {
        failures.push(String(e));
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
        process.env.ALLRICE_TEST_CHROMIUM_PATH ??
        (process.platform === 'darwin'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : chromium.executablePath()),
    });
  }, 120000);
  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((done) => {
      if (!server) return done();
      server.close(() => done());
      server.closeAllConnections();
    });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (fixture) await fixture.close();
  }, 30000);

  it.each([
    ['cloud MCP disabled', 'dev', '0', undefined],
    ['Feishu absent from the installation', 'onprem', '1', 'cloudMcp,composio'],
  ] as const)(
    'hides and rejects company Feishu when %s',
    async (_reason, profile, enabled, capabilities) => {
      const admin = (await authenticateSession(adminToken))!;
      const company = await createManagedOrganization(admin, {
        name: '受限飞书公司 ' + profile,
      });
      const endpoint = `${origin}/api/v1/admin/organizations/${company.organizationId}/feishu-app`;
      const context = await browser.newContext();
      await context.addCookies([
        { name: 'fixture_session', value: adminToken, url: origin },
      ]);
      const environment = {
        ALLRICE_DEPLOYMENT_PROFILE: profile,
        ALLRICE_CLOUD_MCP_ENABLED: enabled,
        ALLRICE_INSTALLATION_CAPABILITIES: capabilities,
      };
      const previous = Object.keys(environment).map(
        (key) => [key, process.env[key]] as const,
      );
      const before = feishuCredentialChecks;
      try {
        for (const [key, value] of Object.entries(environment))
          vi.stubEnv(key, value);
        const page = await context.newPage();
        await page.goto(origin);
        await page.getByLabel('管理公司').selectOption(company.organizationId);
        await page.getByRole('tab', { name: '应用与电脑' }).click();
        expect(
          await page.getByRole('region', { name: '企业飞书应用' }).count(),
        ).toBe(0);
        const read = await context.request.get(endpoint);
        const write = await context.request.put(endpoint, {
          headers: {
            origin,
            'x-allrice-expected-session-id': admin.sessionId!,
          },
          data: {
            action: 'credentials',
            expectedRevision: 0,
            appId: 'cli_sealedfixture',
            appSecret: 'synthetic-unavailable-secret',
          },
        });
        for (const reply of [read, write]) {
          expect(reply.status()).toBe(403);
          expect(await reply.json()).toEqual({ code: 'AUTHORIZATION_DENIED' });
        }
        expect(feishuCredentialChecks).toBe(before);
        expect(
          await fixture.db`select revision from allrice_organization_oauth_apps
        where organization_id=${company.organizationId} and provider='feishu'`,
        ).toEqual([]);
      } finally {
        for (const [key, value] of previous) vi.stubEnv(key, value);
        await context.close();
      }
    },
    30_000,
  );

  it.each([1440, 390])(
    'validates, enables, rotates and reloads company Feishu at %i px',
    async (width) => {
      const admin = (await authenticateSession(adminToken))!;
      const company = await createManagedOrganization(admin, {
        name: `飞书公司 ${width}`,
      });
      const another = await createManagedOrganization(admin, {
        name: `另一公司 ${width}`,
      });
      const context = await browser.newContext({
        viewport: { width, height: 900 },
      });
      await context.addCookies([
        { name: 'fixture_session', value: adminToken, url: origin },
      ]);
      const page = await context.newPage();
      const select = async (id: string) => {
        await page.getByLabel('管理公司').selectOption(id);
        await page.getByRole('tab', { name: '应用与电脑' }).click();
      };
      const section = page.getByRole('region', { name: '企业飞书应用' });
      const secret = section.getByLabel('App Secret');
      const toggle = section.getByRole('switch', { name: '启用企业飞书' });
      try {
        await page.goto(origin);
        await select(company.organizationId);
        await section.getByText('未配置', { exact: true }).waitFor();
        await section.getByLabel('App ID').fill('cli_firstfixture');
        expect(await secret.getAttribute('type')).toBe('password');
        await secret.fill('bad-fixture-secret');
        await section.getByRole('button', { name: '校验并保存' }).click();
        await section
          .getByRole('alert')
          .filter({ hasText: /飞书未通过校验/ })
          .waitFor();
        const endpoint = `${origin}/api/v1/admin/organizations/${company.organizationId}/feishu-app`;
        const checksBeforeHead = feishuCredentialChecks;
        const unsupported = await context.request.head(endpoint, {
          headers: { 'x-allrice-expected-session-id': admin.sessionId! },
        });
        expect(unsupported.status()).toBe(405);
        expect(unsupported.headers().allow).toBe('GET, PUT');
        expect(feishuCredentialChecks).toBe(checksBeforeHead);
        for (const [appSecret, status, code] of [
          ['bad-disabled-fixture-secret', 400, 'FEISHU_CREDENTIALS_INVALID'],
          ['oversize-fixture-secret', 503, 'FEISHU_VALIDATION_UNAVAILABLE'],
        ] as const) {
          const invalid = await context.request.put(endpoint, {
            headers: {
              origin,
              'x-allrice-expected-session-id': admin.sessionId!,
            },
            data: {
              action: 'credentials',
              expectedRevision: 0,
              appId: 'cli_firstfixture',
              appSecret,
            },
          });
          expect(invalid.status()).toBe(status);
          expect(await invalid.json()).toEqual({ code });
        }
        expect(await (await context.request.get(endpoint)).json()).toEqual({
          appId: null,
          enabled: false,
          revision: 0,
        });
        await secret.fill('valid-first-fixture-secret');
        await section.getByRole('button', { name: '校验并保存' }).click();
        await section.getByText('已停用', { exact: true }).waitFor();
        expect(await secret.count()).toBe(0);
        expect(await toggle.getAttribute('aria-checked')).toBe('false');
        await toggle.click();
        await section.getByText('已启用', { exact: true }).waitFor();
        expect(await toggle.getAttribute('aria-checked')).toBe('true');

        await section.getByRole('button', { name: '更换凭据' }).click();
        expect(await secret.inputValue()).toBe('');
        await section.getByLabel('App ID').fill('cli_rotatedfixture');
        await secret.fill('valid-rotated-fixture-secret');
        await section.getByRole('button', { name: '保存新凭据' }).click();
        await section
          .getByText('cli_rotatedfixture', { exact: true })
          .waitFor();
        const reply = await context.request.get(
          origin +
            '/api/v1/admin/organizations/' +
            company.organizationId +
            '/feishu-app',
        );
        expect(await reply.json()).toEqual({
          appId: 'cli_rotatedfixture',
          enabled: true,
          revision: 3,
        });
        expect(
          await section.evaluate(
            (node) => node.scrollWidth <= node.clientWidth,
          ),
        ).toBe(true);

        await select(another.organizationId);
        await section.getByText('未配置', { exact: true }).waitFor();
        expect(await secret.inputValue()).toBe('');
        await page.reload();
        await select(company.organizationId);
        await section
          .getByText('cli_rotatedfixture', { exact: true })
          .waitFor();
        expect(await toggle.getAttribute('aria-checked')).toBe('true');
        await toggle.click();
        await section.getByText('已停用', { exact: true }).waitFor();
      } finally {
        await context.close();
      }
    },
    30_000,
  );

  it('clears the old Feishu form without accepting a replacement administrator login', async () => {
    const admin = (await authenticateSession(adminToken))!;
    const replacement = await createSession(admin.actor.id);
    const company = await createManagedOrganization(admin, {
      name: '飞书表单会话隔离',
    });
    const context = await browser.newContext();
    await context.addCookies([
      { name: 'fixture_session', value: adminToken, url: origin },
    ]);
    const page = await context.newPage();
    try {
      await page.goto(origin);
      await page.getByLabel('管理公司').selectOption(company.organizationId);
      await page.getByRole('tab', { name: '应用与电脑' }).click();
      const section = page.getByRole('region', { name: '企业飞书应用' });
      await section.getByLabel('App ID').fill('cli_oldeditor');
      await section
        .getByLabel('App Secret')
        .fill('stale-editor-fixture-secret');
      await context.addCookies([
        { name: 'fixture_session', value: replacement.token, url: origin },
      ]);
      const refused = page.waitForResponse(
        (response) =>
          response.url().endsWith('/feishu-app') &&
          response.request().method() === 'PUT',
      );
      await section.getByRole('button', { name: '校验并保存' }).click();
      expect((await refused).status()).toBe(401);
      await section
        .getByRole('alert')
        .filter({ hasText: '登录已过期' })
        .waitFor();
      expect(await section.getByLabel('App Secret').count()).toBe(0);
      const view = await context.request.get(
        origin +
          '/api/v1/admin/organizations/' +
          company.organizationId +
          '/feishu-app',
      );
      expect(await view.json()).toEqual({
        appId: null,
        enabled: false,
        revision: 0,
      });
    } finally {
      await context.close();
    }
  });

  it('shows the committed Feishu receipt after the editor retires during PUT', async () => {
    const admin = (await authenticateSession(adminToken))!;
    const company = await createManagedOrganization(admin, {
      name: '飞书写回执会话隔离',
    });
    const endpoint = `${origin}/api/v1/admin/organizations/${company.organizationId}/feishu-app`;
    const context = await browser.newContext();
    await context.addCookies([
      { name: 'fixture_session', value: adminToken, url: origin },
    ]);
    const page = await context.newPage();
    const staged = deferred(),
      release = deferred();
    try {
      await page.goto(origin);
      await page.getByLabel('管理公司').selectOption(company.organizationId);
      await page.getByRole('tab', { name: '应用与电脑' }).click();
      const section = page.getByRole('region', { name: '企业飞书应用' });
      await section.getByText('未配置', { exact: true }).waitFor();
      await page.route(endpoint, async (route) => {
        if (route.request().method() !== 'PUT') return route.continue();
        const saved = await route.fetch();
        expect(saved.status()).toBe(200);
        staged.resolve();
        await release.promise;
        await route.fulfill({
          status: 503,
          headers: { [withheldWriteReceiptHeader]: '1' },
          json: { error: { code: 'DEPENDENCY_UNAVAILABLE' } },
        });
      });
      await section.getByLabel('App ID').fill('cli_receiptfixture');
      await section.getByLabel('App Secret').fill('synthetic-rotating-secret');
      await section.getByRole('button', { name: '校验并保存' }).click();
      await staged.promise;
      const replacement = await createSession(admin.actor.id);
      await context.addCookies([
        { name: 'fixture_session', value: replacement.token, url: origin },
        { name: 'allrice_login_receipt', value: replacement.id, url: origin },
      ]);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await section
        .getByRole('alert')
        .filter({ hasText: '管理员登录已变更' })
        .waitFor();
      expect(await section.getByLabel('App Secret').count()).toBe(0);
      release.resolve();
      await section
        .getByRole('status')
        .filter({ hasText: '飞书应用配置已提交' })
        .waitFor();
      const current = await context.request.get(endpoint);
      expect(current.headers()[accountEntrySessionHeader]).toBe(replacement.id);
      expect(await current.json()).toEqual({
        appId: 'cli_receiptfixture',
        enabled: false,
        revision: 1,
      });
    } finally {
      release.resolve();
      await context.close();
    }
  }, 30_000);

  it('keeps a committed reset and retires stale people responses', async () => {
    const admin = (await authenticateSession(adminToken))!;
    const company = await createManagedOrganization(admin, {
      name: '员工回执会话隔离',
    });
    const username = `receipt-${randomUUID().slice(0, 8)}`;
    await importOrganizationPeople(admin, company.organizationId, {
      people: [{ username, displayName: '回执员工' }],
    });
    const employee = await login({ username, password: `${username}@123` });
    const employeePath = `/api/v1/admin/organizations/${company.organizationId}`;
    const context = await browser.newContext();
    await context.addCookies([
      { name: 'fixture_session', value: adminToken, url: origin },
    ]);
    const page = await context.newPage();
    const readStaged = deferred();
    const finishRead = deferred();
    const readFinished = deferred();
    const section = page.getByRole('region', { name: '公司员工' });
    const row = section.getByRole('row').filter({ hasText: username });
    const refresh = section.getByRole('button', { name: '刷新员工' });
    let resets = 0;
    try {
      await page.goto(origin);
      await page.getByLabel('管理公司').selectOption(company.organizationId);
      await row.waitFor();
      await page.route(
        '**' + employeePath + '/departments',
        async (route) => {
          const response = await route.fetch();
          readStaged.resolve();
          await finishRead.promise;
          try {
            await route.fulfill({ response });
          } catch {
            // Retiring the page aborts this held request.
          } finally {
            readFinished.resolve();
          }
        },
        { times: 1 },
      );
      await page.route(
        '**' + employeePath + '/people/*/password',
        async (route) => {
          const written = await route.fetch();
          expect(written.ok()).toBe(true);
          resets++;
          await route.fulfill({
            status: 503,
            headers: { [withheldWriteReceiptHeader]: '1' },
            json: { error: { code: 'DEPENDENCY_UNAVAILABLE' } },
          });
        },
      );
      await refresh.click();
      await readStaged.promise;
      await row.locator('summary').click();
      await row.getByRole('button', { name: '重置密码', exact: true }).click();
      await section
        .getByRole('status')
        .filter({ hasText: '员工密码已重置，旧登录已退出。请刷新页面。' })
        .waitFor();
      expect(resets).toBe(1);
      expect(await authenticateSession(employee.session.token)).toBeNull();
      finishRead.resolve();
      await readFinished.promise;
      expect(await row.count()).toBe(0);
      expect(await refresh.count()).toBe(0);

      await page.reload();
      await page.getByLabel('管理公司').selectOption(company.organizationId);
      await row.waitFor();
      const replacement = await createSession(admin.actor.id);
      await context.addCookies([
        { name: 'fixture_session', value: replacement.token, url: origin },
      ]);
      await refresh.click();
      await section
        .getByRole('alert')
        .filter({ hasText: '登录已过期' })
        .waitFor();
      expect(await row.count()).toBe(0);
      expect(await section.getByRole('checkbox').count()).toBe(0);
    } finally {
      finishRead.resolve();
      await context.close();
    }
  });

  it.each(['read-first', 'write-first'])(
    'shows a redacted committed reset after concurrent authorization loss (%s)',
    async (order) => {
      const admin = (await authenticateSession(adminToken))!;
      const company = await createManagedOrganization(admin, {
        name: `改密回执顺序 ${order}`,
      });
      const username = `order-${randomUUID().slice(0, 8)}`;
      await importOrganizationPeople(admin, company.organizationId, {
        people: [{ username, displayName: '并发改密员工' }],
      });
      const employee = await login({ username, password: `${username}@123` });
      const scope = `/api/v1/admin/organizations/${company.organizationId}`;
      const peoplePath = `${scope}/people`;
      const departmentPath = `${scope}/departments`;
      const passwordPath = `${scope}/people/${employee.user.id}/password`;
      const context = await browser.newContext();
      await context.addCookies([
        { name: 'fixture_session', value: adminToken, url: origin },
      ]);
      const page = await context.newPage();
      const peopleRead = deferred();
      const denyPeople = deferred();
      const resetCommitted = deferred();
      const deliverReceipt = deferred();
      const panel = page.getByRole('region', { name: '公司员工' });
      const row = panel.getByRole('row').filter({ hasText: username });
      const appsTab = page.getByRole('tab', { name: '应用与电脑' });
      const step = { timeout: 4_000 };
      let writes = 0;
      try {
        await page.goto(origin);
        await page.getByLabel('管理公司').selectOption(company.organizationId);
        await row.waitFor(step);
        fixtureReplies.set(peoplePath, async (response) => {
          expect(response.ok).toBe(true);
          peopleRead.resolve();
          await denyPeople.promise;
          return Response.json(
            { error: { code: 'AUTHENTICATION_REQUIRED' } },
            { status: 401 },
          );
        });
        fixtureReplies.set(passwordPath, async (response) => {
          expect(response.ok).toBe(true);
          writes++;
          resetCommitted.resolve();
          if (order === 'write-first') return response;
          await deliverReceipt.promise;
          return Response.json(
            { error: { code: 'AUTHENTICATION_REQUIRED' } },
            {
              status: 401,
              headers: { [withheldWriteReceiptHeader]: '1' },
            },
          );
        });
        if (order === 'read-first') {
          fixtureReplies.set(departmentPath, async () =>
            Response.json({ code: 'DEPENDENCY_UNAVAILABLE' }, { status: 503 }),
          );
          await panel.getByRole('button', { name: '刷新员工' }).click(step);
          await peopleRead.promise;
          await panel
            .getByRole('alert')
            .filter({ hasText: '暂时无法读取员工列表' })
            .waitFor(step);
        }
        await row.locator('summary').click(step);
        await row
          .getByRole('button', { name: '重置密码', exact: true })
          .click(step);
        await resetCommitted.promise;
        expect(await authenticateSession(employee.session.token)).toBeNull();
        if (order === 'write-first') {
          await peopleRead.promise;
          await panel
            .getByRole('status')
            .filter({ hasText: '并发改密员工 的密码已重置' })
            .waitFor(step);
        }
        denyPeople.resolve();
        await panel
          .getByRole('alert')
          .filter({ hasText: '登录已过期' })
          .waitFor(step);
        expect(await row.count()).toBe(0);
        if (order === 'read-first') {
          expect(await appsTab.isDisabled()).toBe(true);
          await appsTab.evaluate((tab) => (tab as HTMLButtonElement).click());
          await panel
            .getByRole('status')
            .filter({ hasText: '正在核对员工变更结果' })
            .waitFor(step);
        }
        deliverReceipt.resolve();
        await panel
          .getByRole('status')
          .filter({ hasText: '员工密码已重置，旧登录已退出。请刷新页面。' })
          .waitFor(step);
        expect(
          await panel.getByText('并发改密员工', { exact: false }).count(),
        ).toBe(0);
        expect(writes).toBe(1);
        await expect.poll(() => appsTab.isDisabled()).toBe(false);
      } finally {
        fixtureReplies.delete(peoplePath);
        fixtureReplies.delete(departmentPath);
        fixtureReplies.delete(passwordPath);
        denyPeople.resolve();
        deliverReceipt.resolve();
        await context.close();
      }
    },
    15_000,
  );

  it.each([1440, 390])(
    'shows organization AI instances and exact shared detail/file boundaries (%i)',
    async (width) => {
      const admin = (await authenticateSession(adminToken))!;
      const s = await createOrganizationAiDirectoryFixture(fixture.db, admin);
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        acceptDownloads: true,
      });
      await context.addCookies([
        { name: 'fixture_session', value: adminToken, url: origin },
      ]);
      const page = await context.newPage(),
        errors: string[] = [],
        writes: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('request', (request) => {
        if (request.url().includes('/api/') && request.method() !== 'GET')
          writes.push(request.method() + ' ' + request.url());
      });
      try {
        await page.goto(
          `${origin}/?organizationId=${s.company.organizationId}`,
        );
        await page
          .getByRole('tab', { name: 'AI 员工与工作沉淀', exact: true })
          .click();
        const statistics = page.getByLabel('当前筛选统计');
        await expect.poll(() => statistics.innerText()).toContain('通用 3');
        expect(await statistics.innerText()).toContain('定制 1');
        const employeeSearch = page.getByRole('searchbox', {
          name: '查找员工',
          exact: true,
        });
        await employeeSearch.fill('研究员甲');
        expect(await statistics.innerText()).toContain('通用 3');
        await employeeSearch.press('Enter');
        await expect.poll(() => statistics.innerText()).toContain('1 名员工');
        await employeeSearch.fill('');
        await page.getByRole('button', { name: '查询', exact: true }).click();
        await expect.poll(() => statistics.innerText()).toContain('通用 3');
        await page.getByLabel('工作沉淀部门').selectOption(s.research.id);
        await expect.poll(() => statistics.innerText()).toContain('1 名员工');
        await page
          .getByRole('button', { name: '查看研究员甲的 AI 员工', exact: true })
          .click();
        const instances = page.getByRole('region', {
          name: '研究员甲的 AI 员工',
          exact: true,
        });
        await instances
          .getByRole('heading', { name: '定制 AI 员工', exact: true })
          .waitFor();
        expect(await instances.innerText()).not.toContain('PRIVATE_');
        await instances
          .locator('article')
          .filter({
            has: page.getByRole('heading', {
              name: '定制 AI 员工',
              exact: true,
            }),
          })
          .getByRole('button', { name: '查看共享详情' })
          .click();
        const dialog = page.getByRole('dialog');
        await dialog.getByText(/已配发基础人设与公司／部门共享内容/).waitFor();
        await dialog
          .getByRole('button', { name: '公司共享场景', exact: true })
          .waitFor();
        expect(await dialog.innerText()).not.toMatch(
          /PRIVATE_|CANDIDATE_|财务共享场景|个人设置 v/,
        );
        expect(
          await dialog
            .locator('[data-maintenance]:not([data-maintenance="readonly"])')
            .count(),
        ).toBe(0);
        for (const name of ['编辑员工', 'AI新增工作场景', /^AI调整/])
          expect(await dialog.getByRole('button', { name }).count()).toBe(0);
        await dialog
          .getByRole('button', { name: '公司共享场景', exact: true })
          .click();
        await dialog
          .getByRole('tab', { name: '参考资料', exact: true })
          .click();
        await dialog
          .getByRole('button', { name: '共享资料-v1.txt', exact: true })
          .click();
        await dialog
          .getByText('固定参考资料 共享资料-v1.txt', { exact: true })
          .waitFor();
        const downloadEvent = page.waitForEvent('download');
        await dialog.getByRole('link', { name: /下载/ }).click();
        const downloaded = await downloadEvent;
        expect(downloaded.suggestedFilename()).toBe('共享资料-v1.txt');
        const { readFile } = await import('node:fs/promises');
        expect(
          createHash('sha256')
            .update(await readFile((await downloaded.path())!))
            .digest('hex'),
        ).toBe(s.sharedFile.object.checksum.replace('sha256:', ''));
        const privateRead = await context.request.get(
          `${origin}/api/v1/admin/organizations/${s.company.organizationId}/people/${s.owner.actor.id}/ai-instances/${s.custom.id}/references/${s.privateFile.revisionId}/download`,
        );
        expect(privateRead.status()).toBe(404);
        await changeReference(s.owner, s.sharedFile.sourceId, {
          workspaceId: s.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 1,
          action: 'archive',
        });
        await dialog
          .getByRole('button', { name: '刷新预览', exact: true })
          .click();
        await dialog.getByRole('alert').waitFor();
        expect(await dialog.innerText()).not.toContain('共享资料-v1.txt');
        expect(await dialog.getByRole('link', { name: /下载/ }).count()).toBe(
          0,
        );
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth + 1,
          ),
        ).toBe(true);
        await dialog.getByRole('button', { name: '关闭', exact: true }).click();
        await page.getByRole('tab', { name: '员工账号', exact: true }).click();
        await page
          .getByRole('button', { name: '研究员甲', exact: true })
          .waitFor();
        expect(writes).toEqual([]);
        expect(errors).toEqual([]);
        expect(failures).toEqual([]);
      } finally {
        await context.close();
      }
    },
    90000,
  );

  it.each([1440, 390])(
    'scopes runtime navigation by company and person, including people without sessions (%i)',
    async (width) => {
      const a = await tenantValidationFixture(fixture.db),
        b = await tenantValidationFixture(fixture.db);
      const company = `Runtime 公司 ${width}`,
        otherCompany = `Runtime 另一公司 ${width}`;
      const org = a.target.organizationId,
        workspace = a.target.workspaceId,
        owner = a.target.subjectId;
      const peer = randomUUID(),
        empty = randomUUID(),
        peerSession = randomUUID(),
        secondWorkspace = randomUUID();
      await fixture.db`update allrice_organizations set name=${company} where id=${org}`;
      await fixture.db`update allrice_organizations set name=${otherCompany} where id=${b.target.organizationId}`;
      await fixture.db`update allrice_users set display_name='甲员工' where id=${owner}`;
      await fixture.db`update allrice_chat_sessions set title='甲员工任务' where id=${a.task.chatSessionId}`;
      await fixture.db`update allrice_chat_sessions set title='另一公司任务' where id=${b.task.chatSessionId}`;
      await fixture.db`insert into allrice_users(id,email,display_name,password_hash) values(${peer},${peer + '@example.test'},'乙员工','not-login'),(${empty},${empty + '@example.test'},'暂无会话员工','not-login')`;
      await fixture.db`insert into allrice_memberships(organization_id,workspace_id,user_id,role,active) values(${org},${workspace},${peer},'member',true),(${org},${workspace},${empty},'member',true)`;
      await fixture.db`insert into allrice_workspaces(id,organization_id,slug,name) values(${secondWorkspace},${org},'second','第二工作区')`;
      await fixture.db`insert into allrice_memberships(organization_id,workspace_id,user_id,role,active) values(${org},${secondWorkspace},${peer},'member',true)`;
      await fixture.db`insert into allrice_chat_sessions(id,organization_id,workspace_id,owner_id,title,employee_version_id) values(${peerSession},${org},${workspace},${peer},'乙员工任务',${a.versionId})`;
      for (const [organizationId, workspaceId, ownerId, sessionId] of [
        [org, workspace, owner, a.task.chatSessionId],
        [org, workspace, peer, peerSession],
        [
          b.target.organizationId,
          b.target.workspaceId,
          b.target.subjectId,
          b.task.chatSessionId,
        ],
      ])
        await fixture.db`insert into allrice_conversation_runtimes(organization_id,workspace_id,owner_id,session_id,config_checksum,state) values(${organizationId!},${workspaceId!},${ownerId!},${sessionId!},${'sha256:' + 'a'.repeat(64)},'idle')`;
      for (const [userId, name] of [
        [owner, '甲的电脑'],
        [peer, '乙的电脑'],
      ])
        await fixture.db`insert into allrice_bridge_devices(organization_id,workspace_id,owner_id,name,platform,protocol_version,capabilities,token_hash,last_seen_at) values(${org},${userId === owner ? workspace : secondWorkspace},${userId!},${name!},'macos-arm64',1,array['local.fs.read'],${randomUUID().replaceAll('-', '').padEnd(64, '0')},now())`;
      const latestRun = randomUUID(),
        question = randomUUID(),
        answer = randomUUID();
      await fixture.db`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec,input) values(${latestRun},${org},${workspace},${owner},'running','{}','{}')`;
      await fixture.db`insert into allrice_messages(id,organization_id,workspace_id,session_id,owner_id,role,content) values(${question},${org},${workspace},${a.task.chatSessionId},${owner},'user','{"text":"最新问题","citations":[]}'),(${answer},${org},${workspace},${a.task.chatSessionId},${owner},'assistant','{"text":"最新回复","citations":[]}')`;
      await fixture.db`insert into allrice_employee_runs(run_id,organization_id,workspace_id,owner_id,employee_assignment_id,employee_version_id,session_id,user_message_id,assistant_message_id,provider_snapshot,prompt_snapshot) select ${latestRun},organization_id,workspace_id,owner_id,employee_assignment_id,employee_version_id,session_id,${question},${answer},provider_snapshot,prompt_snapshot from allrice_employee_runs where run_id=${a.task.runId}`;
      const context = await browser.newContext({
        viewport: { width, height: 1000 },
      });
      await context.addCookies([
        { name: 'fixture_session', value: adminToken, url: origin },
      ]);
      const page = await context.newPage(),
        errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      try {
        const scoped = await context.request.get(
          `${origin}/api/v1/admin/runtime-console?organizationId=${org}&ownerId=${peer}&limit=1`,
        );
        expect(scoped.status()).toBe(200);
        const projection = await scoped.json();
        expect(projection.runtimes).toEqual([
          expect.objectContaining({
            session: expect.objectContaining({
              id: peerSession,
              title: '会话',
            }),
          }),
        ]);
        expect(
          projection.employeeTenants.find((t: { bridge: unknown }) => t.bridge)
            .bridge.name,
        ).toBe('乙的电脑');
        const wrongCompany = await context.request.get(
          `${origin}/api/v1/admin/runtime-console?organizationId=${b.target.organizationId}&ownerId=${peer}`,
        );
        const wrong = await wrongCompany.json();
        expect(wrong.runtimes).toEqual([]);
        expect(
          wrong.employeeTenants.every(
            (t: { bridge: unknown; sessions: { total: number } }) =>
              !t.bridge && t.sessions.total === 0,
          ),
        ).toBe(true);
        await page.clock.install();
        await page.goto(`${origin}/runtime-console?view=runtimes`);
        const companies = page.locator('[aria-label="选择公司"]'),
          people = page.locator('[aria-label="选择员工"]'),
          list = page.locator('[aria-label="员工 Session Runtime"]'),
          status = page.getByLabel('员工运行概况');
        const runtimeRows = list.locator('[data-session-id]');
        const title = page.getByRole('heading', { name: '会话', exact: true });
        const expectSession = async (sessionId: string) => {
          const row = list.locator(`[data-session-id="${sessionId}"]`);
          await row.getByText('会话', { exact: true }).waitFor();
          await title.waitFor();
          await page
            .locator('dd')
            .and(page.getByText(sessionId, { exact: true }))
            .waitFor();
          expect(
            await runtimeRows.evaluateAll((rows) =>
              rows.map((item) => item.getAttribute('data-session-id')),
            ),
          ).toEqual([sessionId]);
          expect(await list.innerText()).not.toMatch(
            /甲员工任务|乙员工任务|另一公司任务/,
          );
        };
        await companies
          .getByRole('button', { name: company, exact: true })
          .click();
        expect(
          await companies
            .getByRole('button', { name: company, exact: true })
            .count(),
        ).toBe(1);
        await people.getByRole('button', { name: /甲员工/ }).click();
        await expectSession(a.task.chatSessionId);
        await status.getByText(/甲的电脑/).waitFor();
        const turns = page.locator('details[data-run-id]');
        await expect.poll(() => turns.count()).toBe(2);
        expect(await turns.first().getAttribute('data-run-id')).toBe(latestRun);
        expect(await turns.first().locator('summary').innerText()).toContain(
          '第 2 轮',
        );
        expect(await turns.first().getAttribute('open')).not.toBeNull();
        expect(await turns.nth(1).getAttribute('open')).toBeNull();
        await turns.nth(1).locator('summary').first().click();
        await turns.first().locator('summary').first().click();
        await fixture.db`update allrice_runs set state='succeeded',completed_at=clock_timestamp() where id=${latestRun}`;
        const refreshed = page.waitForResponse((r) =>
          r.url().endsWith(`/${a.task.chatSessionId}/events`),
        );
        await page.clock.runFor(1600);
        expect((await refreshed).ok()).toBe(true);
        await turns
          .first()
          .locator('summary')
          .getByText('succeeded', { exact: true })
          .waitFor();
        expect(await turns.first().getAttribute('open')).toBeNull();
        expect(await turns.nth(1).getAttribute('open')).not.toBeNull();

        expect(await status.innerText()).not.toContain('乙的电脑');
        const scope = page.getByRole('region', { name: '公司与员工选择' });
        const box = await scope.boundingBox();
        expect(box!.height).toBeLessThan(width === 1440 ? 240 : 350);
        await page.screenshot({
          path: `.local/met161/runtime-hierarchy-${width}.png`,
        });
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
          ),
        ).toBe(true);
        await people.getByRole('button', { name: /乙员工/ }).click();
        await expectSession(peerSession);
        await status.getByText(/乙的电脑/).waitFor();
        expect(await status.innerText()).not.toContain('甲的电脑');
        await page.clock.runFor(15001);
        expect(
          await people
            .getByRole('button', { name: /乙员工/ })
            .getAttribute('aria-pressed'),
        ).toBe('true');
        await expectSession(peerSession);
        await people.getByRole('button', { name: /暂无会话员工/ }).click();
        await list
          .getByText('这位员工还没有绑定 DSH Runtime 的 Session。')
          .waitFor();
        expect(await runtimeRows.count()).toBe(0);
        expect(await title.count()).toBe(0);
        await status
          .getByText('未配置 AllRice 助手 · 可使用云端 Runtime')
          .waitFor();
        await companies
          .getByRole('button', { name: otherCompany, exact: true })
          .click();
        await expectSession(b.task.chatSessionId);
        expect(await people.innerText()).not.toContain('暂无会话员工');
        expect(errors).toEqual([]);
        expect(failures).toEqual([]);
      } finally {
        await context.close();
      }
    },
  );

  it('opens metric-filtered work from the overview and keeps company scope across all dashboard tabs', async () => {
    const a = await tenantValidationFixture(fixture.db);
    await fixture.db`update allrice_organizations set name='Dashboard tabs fixture' where id=${a.target.organizationId}`;
    const context = await browser.newContext({
      viewport: { width: 320, height: 900 },
    });
    await context.addCookies([
      { name: 'fixture_session', value: adminToken, url: origin },
    ]);
    const page = await context.newPage();
    try {
      await page.goto(
        `${origin}/runtime-console?view=activity&organizationId=${a.target.organizationId}`,
      );
      await page
        .getByRole('heading', { name: 'Dashboard tabs fixture', exact: true })
        .waitFor();
      await page
        .getByLabel('员工', { exact: true })
        .selectOption(a.target.subjectId);
      const overview = page.getByRole('tabpanel', {
        name: '概况',
        exact: true,
      });
      await overview.getByRole('button', { name: /^本期发起工作/ }).waitFor();
      const response = page.waitForResponse((r) => {
        const u = new URL(r.url());
        return (
          u.pathname === '/api/v1/admin/activity' &&
          u.searchParams.get('view') === 'companyRuns' &&
          u.searchParams.get('measure') === 'started' &&
          u.searchParams.get('userId') === a.target.subjectId
        );
      });
      await overview.getByRole('button', { name: /^本期发起工作/ }).click();
      expect((await response).status()).toBe(200);
      await page
        .getByRole('tabpanel', { name: '工作记录', exact: true })
        .waitFor();
      expect(
        await page
          .getByRole('tab', { name: '工作记录', exact: true })
          .getAttribute('aria-selected'),
      ).toBe('true');
      for (const name of ['交付成果', '规矩与范本', '概况']) {
        await page.getByRole('tab', { name, exact: true }).click();
        await page.getByRole('tabpanel', { name, exact: true }).waitFor();
        expect(
          await page.getByLabel('员工', { exact: true }).inputValue(),
        ).toBe(a.target.subjectId);
        expect(
          await page.getByLabel('公司', { exact: true }).inputValue(),
        ).toBe(a.target.organizationId);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
      }
      await page.getByRole('tab', { name: '概况', exact: true }).focus();
      await page.keyboard.press('ArrowRight');
      await page
        .getByRole('tabpanel', { name: '工作记录', exact: true })
        .waitFor();
      expect(
        await page
          .getByRole('tab', { name: '工作记录', exact: true })
          .evaluate((element) => element === document.activeElement),
      ).toBe(true);
      await page.keyboard.press('End');
      await page
        .getByRole('tabpanel', { name: '规矩与范本', exact: true })
        .waitFor();
      await page.keyboard.press('Home');
      await overview.waitFor();
    } finally {
      await context.close();
    }
  });

  it.each([1440, 390])(
    'opens work and files in a visible dialog, retains detail on refresh, and rejects foreign downloads (%i)',
    async (width) => {
      const a = await tenantValidationFixture(fixture.db),
        b = await tenantValidationFixture(fixture.db);
      const companyName = `星米工作动态 ${width}`,
        personName = `小雪动态 ${width}`;
      let stage = 'open dashboard';
      await fixture.db`update allrice_organizations set name=${companyName} where id=${a.target.organizationId}`;
      await fixture.db`update allrice_users set display_name=${personName} where id=${a.target.subjectId}`;
      const context = await browser.newContext({
        viewport: { width, height: 900 },
      });
      context.setDefaultTimeout(6000);
      await context.addCookies([
        { name: 'fixture_session', value: adminToken, url: origin },
      ]);
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      try {
        await page.clock.install();
        await page.goto(`${origin}/runtime-console?view=activity`);
        await page
          .getByLabel('公司', { exact: true })
          .selectOption(a.target.organizationId);
        await page
          .getByRole('heading', { name: companyName, exact: true })
          .waitFor();
        await page.getByRole('tab', { name: '工作记录', exact: true }).click();
        stage = 'select employee';
        expect(
          await page.getByLabel('员工', { exact: true }).inputValue(),
        ).toBe('');
        await page
          .getByLabel('员工', { exact: true })
          .selectOption(a.target.subjectId);
        await page
          .getByRole('heading', { name: `${personName} 的工作`, exact: true })
          .waitFor();
        stage = 'open work';
        await page
          .getByRole('button', { name: '查看工作与成果', exact: true })
          .click();
        const dialog = page.getByRole('dialog', {
          name: '工作与成果',
          exact: true,
        });
        await dialog
          .getByRole('region', { name: '真实任务检查结果' })
          .waitFor();
        const box = await dialog.boundingBox();
        expect(box!.y).toBeGreaterThanOrEqual(0);
        expect(box!.y + box!.height).toBeLessThanOrEqual(900);
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        expect(await page.evaluate(() => document.body.style.overflow)).toBe(
          'hidden',
        );
        expect(
          await dialog
            .locator('details')
            .filter({ hasText: '用户目标与交付回复' })
            .getAttribute('open'),
        ).not.toBeNull();
        await page.getByText('技术详情', { exact: true }).click();
        await page
          .getByRole('button', {
            name: 'evidence.txt · v1 · document',
            exact: true,
          })
          .click();
        const preview = page.getByRole('region', { name: '只读交付物预览' });
        await preview.waitFor();
        stage = 'automatic refresh';
        await page.evaluate(() => {
          document
            .querySelector('[aria-label="真实任务检查结果"]')
            ?.setAttribute('data-retained', 'yes');
        });
        const refreshed = Promise.all([
          page.waitForResponse((r) => {
            const u = new URL(r.url());
            return (
              u.pathname === '/api/v1/admin/activity' &&
              u.searchParams.get('view') === 'companyRuns'
            );
          }),
          page.waitForResponse((r) => {
            const u = new URL(r.url());
            return (
              u.pathname === '/api/v1/admin/activity' &&
              u.searchParams.get('view') === 'dashboard'
            );
          }),
        ]);
        await page.clock.runFor(15001);
        expect((await refreshed).every((r) => r.ok())).toBe(true);
        stage = 'inspect preview and download';
        for (const name of ['刷新工作详情']) {
          const button = page.getByRole('button', { name, exact: true });
          await button.click();
          await expect.poll(() => button.isEnabled()).toBe(true);
          expect(await page.locator('[data-retained="yes"]').count()).toBe(1);
          expect(
            await page
              .locator('details')
              .filter({ has: page.getByText('技术详情', { exact: true }) })
              .getAttribute('open'),
          ).not.toBeNull();
          expect(await preview.innerText()).toContain(
            'Isolated fixture, not a real model answer.',
          );
        }
        const link = await page
          .getByRole('link', { name: '下载', exact: true })
          .getAttribute('href');
        const download = await context.request.get(`${origin}${link}`);
        expect(download.status()).toBe(200);
        expect(download.headers()['content-disposition']).toContain(
          'attachment',
        );
        expect(await download.text()).toContain(
          'Isolated fixture, not a real model answer.',
        );
        expect(
          (
            await context.request.get(
              `${origin}${link!.replace(a.artifact.artifactId, b.artifact.artifactId)}`,
            )
          ).status(),
        ).toBe(404);
        const member = await createSession(b.target.subjectId);
        expect(
          (
            await context.request.get(`${origin}${link}`, {
              headers: { cookie: `fixture_session=${member.token}` },
            })
          ).status(),
        ).toBe(403);
        await page.screenshot({
          path: `.local/met161/pr5-activity-${width}.png`,
          fullPage: true,
        });
        await page.keyboard.press('Escape');
        expect(await dialog.count()).toBe(0);
        expect(
          await page
            .getByRole('button', { name: '查看工作与成果', exact: true })
            .evaluate((e) => e === document.activeElement),
        ).toBe(true);
        expect(
          await page.evaluate(() => document.body.style.overflow),
        ).not.toBe('hidden');
        await page
          .getByRole('button', { name: '查看工作与成果', exact: true })
          .click();
        await dialog
          .getByRole('region', { name: '真实任务检查结果' })
          .waitFor();
        await dialog
          .getByRole('button', { name: '关闭工作与成果', exact: true })
          .click();
        expect(await dialog.count()).toBe(0);
        expect(errors).toEqual([]);
        expect(failures).toEqual([]);
      } catch (e) {
        throw new Error(
          `${stage}: ${String(e)}; browser=${JSON.stringify(errors)}; server=${JSON.stringify(failures)}; page=${(await page.locator('body').innerText()).slice(0, 1600)}`,
        );
      } finally {
        await context.close();
      }
    },
  );

  it.each([1440, 390])(
    'opens company files across archived work, fixes the chosen version and checks byte access (%i)',
    async (width) => {
      const a = await tenantValidationFixture(fixture.db),
        b = await tenantValidationFixture(fixture.db);
      const admin = (await authenticateSession(adminToken))!;
      const original = await inspectCompanyDeliverable(
        admin,
        a.target.organizationId,
        a.artifact.artifactId,
        fixture.db,
      );
      const objectId = randomUUID(),
        versionId = randomUUID(),
        bytes = Buffer.from(
          'Second immutable company version.\n' +
            Array.from({ length: 5001 }, (_, i) => `row ${i}`).join('\n') +
            '\nLAST_NATIVE_PAGE',
        ),
        checksum = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      const object = {
        ...original.object,
        id: objectId,
        key: original.object.key.replace(original.object.id, objectId),
        checksum,
        sizeBytes: bytes.length,
      };
      await runtimeFixtureStorage(fixture.db).put(
        object,
        new Blob([bytes]).stream(),
      );
      await fixture.db`insert into allrice_storage_objects(id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,state,immutable) values(${objectId},${object.organizationId},${object.workspaceId},${object.ownerId},${object.key},'artifacts',${object.mediaType},${object.sizeBytes},${checksum},'ready',true)`;
      await fixture.db`insert into allrice_deliverable_versions(id,organization_id,workspace_id,owner_id,object_id,series_id,version,parent_version_id,session_id,file_name,format) values(${versionId},${object.organizationId},${object.workspaceId},${object.ownerId},${objectId},${original.version.seriesId},2,${original.version.id},${a.task.chatSessionId},'company-v2.txt','text')`;
      await fixture.db`insert into allrice_workbench_artifacts(version_id,organization_id,workspace_id,owner_id,run_id,kind,provenance,request_id,request_digest) select ${versionId},organization_id,workspace_id,owner_id,run_id,kind,provenance,${randomUUID()},${checksum} from allrice_workbench_artifacts where version_id=${a.artifact.artifactId}`;
      await fixture.db`update allrice_chat_sessions set archived_at=now() where id=${a.task.chatSessionId}`;
      const context = await browser.newContext({
        viewport: { width, height: 900 },
      });
      context.setDefaultTimeout(6000);
      await context.addCookies([
        { name: 'fixture_session', value: adminToken, url: origin },
      ]);
      const page = await context.newPage(),
        errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      try {
        await page.clock.install();
        await page.goto(`${origin}/runtime-console?view=activity`);
        await page
          .getByLabel('公司', { exact: true })
          .selectOption(a.target.organizationId);
        await page.getByRole('tab', { name: '交付成果', exact: true }).click();
        const library = page.getByRole('region', {
          name: '公司交付成果',
          exact: true,
        });
        await library
          .getByRole('row')
          .filter({ hasText: 'company-v2.txt' })
          .getByRole('button', { name: '查看成果', exact: true })
          .click();
        const dialog = page.getByRole('dialog', {
            name: '公司成果预览',
            exact: true,
          }),
          preview = dialog.getByRole('region', {
            name: '固定版本成果预览',
            exact: true,
          });
        await expect
          .poll(() => preview.innerText())
          .toContain('Second immutable company version.');
        const nextPage = dialog.getByRole('button', {
          name: '下一页',
          exact: true,
        });
        for (let pageIndex = 0; pageIndex < 30; pageIndex += 1) {
          const text = await preview.locator('pre code').innerText();
          expect(text.length).toBeLessThanOrEqual(16_000);
          expect(text.split('\n').length).toBeLessThanOrEqual(201);
          if (text.includes('LAST_NATIVE_PAGE')) break;
          await nextPage.click();
          await expect
            .poll(() => preview.locator('pre code').innerText())
            .not.toBe(text);
        }
        await expect
          .poll(() => preview.innerText())
          .toContain('LAST_NATIVE_PAGE');
        expect(await preview.innerText()).not.toContain(
          'Second immutable company version.',
        );
        await dialog.getByText('文件来源与质量', { exact: true }).click();
        await expect.poll(() => preview.innerText()).toContain(checksum);
        await dialog
          .getByLabel('成果版本', { exact: true })
          .selectOption(a.artifact.artifactId);
        await expect
          .poll(() => preview.innerText())
          .toContain('Isolated fixture, not a real model answer.');
        const link = await dialog
          .getByRole('link', { name: '下载原文件', exact: true })
          .getAttribute('href');
        const response = await context.request.get(`${origin}${link}`);
        expect(response.status()).toBe(200);
        expect(await response.text()).toContain(
          'Isolated fixture, not a real model answer.',
        );
        expect(
          (
            await context.request.get(
              `${origin}${link!.replace(a.artifact.artifactId, b.artifact.artifactId)}`,
            )
          ).status(),
        ).toBe(404);
        await preview.evaluate((e) =>
          e.setAttribute('data-fixed-version', 'yes'),
        );
        await page.clock.runFor(15001);
        expect(await page.locator('[data-fixed-version="yes"]').count()).toBe(
          1,
        );
        expect(
          await dialog.getByLabel('成果版本', { exact: true }).inputValue(),
        ).toBe(a.artifact.artifactId);
        const box = await dialog.boundingBox();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        await page.screenshot({
          path: `.local/met161/company-library-${width}.png`,
          fullPage: true,
        });
        await dialog
          .getByRole('button', { name: '查看来源工作', exact: true })
          .click();
        await page
          .getByRole('dialog', { name: '成果来源工作', exact: true })
          .getByRole('region', { name: '真实任务检查结果', exact: true })
          .waitFor();
        await page.keyboard.press('Escape');
        expect(errors).toEqual([]);
        expect(failures).toEqual([]);
      } finally {
        await context.close();
      }
    },
  );

  it.each([1440, 390])(
    'creates company rules, pins the selected Memory revision, publishes, inspects history and pauses (%i)',
    async (width) => {
      const a = await tenantValidationFixture(fixture.db);
      const owner = {
        ...(await authenticateSession(
          (await createSession(a.context.actor.id)).token,
        ))!,
        workspaceId: a.context.workspaceId,
      };
      const companyName = `星米公司规矩 ${width}`;
      const title = `财务核验规矩 ${width}`;
      const excerpt = '金额必须保留原始出处，缺失数据须明确列出。';
      const authored = `${excerpt} 正式报告还须由财务人员核对。`;
      await fixture.db`update allrice_organizations set name=${companyName} where id=${a.target.organizationId}`;
      const [memoryAssignment] =
        await fixture.db`select id from allrice_employee_assignments where organization_id=${owner.organizationId} and workspace_id=${owner.workspaceId!} and user_id=${owner.actor.id} and active`;
      const memory = await createPersonalEmployeeMemory(owner, {
        instanceId: memoryAssignment!.id,
        idempotencyKey: randomUUID(),
        workspaceId: owner.workspaceId,
        summary: excerpt,
        details: null,
      });
      const pair = {
        summary: '月报可以发送',
        details: '只可发送脱敏汇总；原始客户名单不得外发。'.repeat(4),
      };
      const pairedMemory = await createPersonalEmployeeMemory(owner, {
        workspaceId: owner.workspaceId!,
        instanceId: memoryAssignment!.id,
        idempotencyKey: randomUUID(),
        ...pair,
      });
      const [before] = await fixture.db<
        { runs: number }[]
      >`select count(*)::int as runs from allrice_runs where organization_id=${a.target.organizationId}`;
      const context = await browser.newContext({
        baseURL: origin,
        viewport: { width, height: 900 },
      });
      context.setDefaultTimeout(6000);
      await context.addCookies([
        { name: 'fixture_session', value: adminToken, url: origin },
      ]);
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const base = `/api/v1/admin/organizations/${a.target.organizationId}/assets`;
      try {
        await page.goto(`${origin}/runtime-console?view=activity`);
        await page
          .getByLabel('公司', { exact: true })
          .selectOption(a.target.organizationId);
        await page
          .getByRole('heading', { name: companyName, exact: true })
          .waitFor();
        await page
          .getByRole('tab', { name: '规矩与范本', exact: true })
          .click();
        const panel = page.getByRole('region', {
          name: '公司规矩与范本',
          exact: true,
        });
        await panel
          .getByRole('button', { name: '新增公司规矩', exact: true })
          .click();
        const editor = page.getByRole('dialog', {
          name: '编辑公司规矩',
          exact: true,
        });
        const sourcesResponse = await context.request.get(`${base}?sources=1`);
        expect(sourcesResponse.status()).toBe(200);
        const sources = (await sourcesResponse.json()) as {
          sources: {
            id: string;
            revisionId: string;
            revision: number;
            content: string;
          }[];
          employees: { id: string; name: string }[];
        };
        const chosen = sources.sources.find(
          (source) => source.id === memory.id,
        )!;
        expect(chosen).toMatchObject({ revision: 1, content: excerpt });
        const pairIndex = sources.sources.findIndex(
          (source) => source.id === pairedMemory.id,
        );
        const complete = `${pair.summary}\n${pair.details}`;
        expect(sources.sources[pairIndex]!.content).toBe(complete);
        await editor
          .getByRole('option', {
            name: `摘录 ${pairIndex + 1}：${complete.slice(0, 70)}`,
            exact: true,
          })
          .waitFor({ state: 'attached' });
        await editor
          .getByLabel('可选记忆摘录', { exact: true })
          .selectOption(chosen.revisionId);
        expect(await editor.getByLabel('规矩正文').inputValue()).toBe(excerpt);
        await editor.getByLabel('规矩标题').fill(title);
        await editor.getByLabel('规矩正文').fill(authored);
        await editor.getByLabel('规矩分类').fill('财务');
        await editor.getByLabel('规矩任务关键词').fill('汇总，报销');
        expect(sources.employees).toEqual([]);
        await editor
          .getByText('当前没有可选择的 AI。', { exact: true })
          .waitFor();

        // A later Memory correction must not silently replace the selected
        // revision or the separately authored rule body.
        await correctPersonalEmployeeMemory(
          owner,
          owner.workspaceId!,
          memory.id,
          {
            instanceId: memory.instanceId!,
            expectedRevision: memory.revision,
            pairDigest: memory.pairDigest,
            idempotencyKey: randomUUID(),
            summary: '后续记忆修订：此内容不是所选择的原摘录。',
            details: null,
            reason: 'Browser regression: selected revision remains pinned',
          },
        );
        const saveResponse = page.waitForResponse(
          (response) =>
            response.url() === `${origin}${base}` &&
            response.request().method() === 'POST',
        );
        await editor
          .getByRole('button', { name: '保存规矩草稿', exact: true })
          .click();
        const save = await saveResponse;
        expect(save.status()).toBe(200);
        const draft = CompanyAssetSchema.parse(await save.json());
        expect(draft).toMatchObject({
          organizationId: a.target.organizationId,
          state: 'draft',
          revision: 1,
          publishedRevisionId: null,
          latest: {
            number: 1,
            content: {
              title,
              body: authored,
              category: '财务',
              taskKeywords: ['汇总', '报销'],
              appliesToEmployeeIds: [],
              sourceMemoryId: memory.id,
              sourceMemoryRevisionId: chosen.revisionId,
            },
          },
        });
        await editor
          .getByText(
            '规矩草稿已保存。发布后才会成为公司的有效规矩；原有效版本保持不变。',
          )
          .waitFor();
        await page.keyboard.press('Escape');
        const item = panel.locator('article').filter({ hasText: title });
        await item
          .getByRole('button', { name: '编辑规矩草稿', exact: true })
          .click();
        await editor
          .getByRole('option', { name: '保留已选择的原记忆版本', exact: true })
          .waitFor({ state: 'attached' });
        expect(
          await editor.getByLabel('可选记忆摘录', { exact: true }).inputValue(),
        ).toBe(chosen.revisionId);
        expect(await editor.getByLabel('规矩正文').inputValue()).toBe(authored);
        expect(await editor.getByLabel('规矩任务关键词').inputValue()).toBe(
          '汇总、报销',
        );
        await editor
          .getByRole('button', { name: '发布已保存草稿', exact: true })
          .click();
        await editor
          .getByText(
            '将已保存的这一修订共享给本公司员工。私人会话和其他文件不会共享。',
          )
          .waitFor();
        const beforeConfirmation = await context.request.get(
          `${base}?assetId=${draft.id}`,
        );
        expect(
          CompanyAssetSchema.parse(await beforeConfirmation.json()).state,
        ).toBe('draft');
        const publishResponse = page.waitForResponse(
          (response) =>
            response.url() === `${origin}${base}` &&
            response.request().method() === 'POST',
        );
        await editor
          .getByRole('button', { name: '确认发布已保存草稿', exact: true })
          .click();
        const publish = await publishResponse;
        expect(publish.status()).toBe(200);
        const published = CompanyAssetSchema.parse(await publish.json());
        expect(published).toMatchObject({
          state: 'published',
          revision: 2,
          publishedRevisionId: draft.latest.id,
          latest: draft.latest,
        });
        await editor.getByText('共享状态已更新。', { exact: true }).waitFor();
        await page.keyboard.press('Escape');
        await item
          .getByRole('button', { name: '查看修订与状态', exact: true })
          .click();
        const historyDialog = page.getByRole('dialog', {
          name: '公司资料修订',
          exact: true,
        });
        await historyDialog
          .getByRole('heading', { name: title, exact: true, level: 4 })
          .waitFor();
        expect(
          await historyDialog
            .getByLabel('公司资料修订', { exact: true })
            .inputValue(),
        ).toBe(draft.latest.id);
        expect(
          await historyDialog.getByText(authored, { exact: true }).count(),
        ).toBe(1);
        expect(
          await historyDialog
            .getByText('适用任务：汇总、报销', { exact: true })
            .count(),
        ).toBe(1);
        const historyResponse = await context.request.get(
          `${base}?assetId=${draft.id}&history=1`,
        );
        expect(historyResponse.status()).toBe(200);
        const history = (await historyResponse.json()) as {
          revisions: unknown[];
          publishedRevisionIds: string[];
        };
        expect(
          history.revisions.map((revision) =>
            CompanyAssetRevisionSchema.parse(revision),
          ),
        ).toEqual([draft.latest]);
        expect(history.publishedRevisionIds).toEqual([draft.latest.id]);
        const box = await historyDialog.boundingBox();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        expect(box!.y).toBeGreaterThanOrEqual(0);
        expect(box!.y + box!.height).toBeLessThanOrEqual(900);
        await historyDialog
          .getByRole('button', { name: '暂停共享', exact: true })
          .click();
        const pauseResponse = page.waitForResponse(
          (response) =>
            response.url() === `${origin}${base}` &&
            response.request().method() === 'POST',
        );
        await historyDialog
          .getByRole('button', { name: '确认暂停共享', exact: true })
          .click();
        const pause = await pauseResponse;
        expect(pause.status()).toBe(200);
        expect(CompanyAssetSchema.parse(await pause.json())).toMatchObject({
          state: 'paused',
          revision: 3,
          publishedRevisionId: draft.latest.id,
          latest: draft.latest,
        });
        await historyDialog
          .getByRole('button', { name: '恢复共享版', exact: true })
          .waitFor();
        await mkdir('.local/met165-pr3-browser', { recursive: true });
        await page.screenshot({
          path: `.local/met165-pr3-browser/company-rules-${width}.png`,
          fullPage: true,
        });
        await page.keyboard.press('Escape');
        const directoryResponse = await context.request.get(base);
        const directory = CompanyAssetDirectorySchema.parse(
          await directoryResponse.json(),
        );
        expect(directory.assets).toHaveLength(1);
        expect(directory.assets[0]).toMatchObject({
          id: draft.id,
          state: 'paused',
        });
        expect(directory.ruleBudget.publishedBytes).toBe(0);
        const [provenance] = await fixture.db<
          { source_memory_revision_id: string; content: string }[]
        >`select r.source_memory_revision_id,m.content from allrice_company_asset_revisions r join allrice_memory_revisions m on m.id=r.source_memory_revision_id where r.id=${draft.latest.id}`;
        expect(provenance).toEqual({
          source_memory_revision_id: chosen.revisionId,
          content: excerpt,
        });
        const [after] = await fixture.db<
          { runs: number }[]
        >`select count(*)::int as runs from allrice_runs where organization_id=${a.target.organizationId}`;
        expect(after).toEqual(before);
        expect(errors).toEqual([]);
        expect(failures).toEqual([]);
      } finally {
        await context.close();
      }
    },
    30_000,
  );

  it.each([1360, 390])(
    'manages departments and moves a person through the real UI and database (%i)',
    async (width) => {
      const context = await browser.newContext({
        viewport: { width, height: 1000 },
      });
      await context.addCookies([
        { name: 'fixture_session', value: adminToken, url: origin },
      ]);
      const page = await context.newPage(),
        errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      try {
        await page.goto(origin);
        await page
          .getByRole('button', { name: '新建公司', exact: true })
          .click();
        await page
          .getByLabel('公司名称', { exact: true })
          .fill(`部门公司${width}`);
        await page
          .getByRole('button', { name: '保存公司', exact: true })
          .click();
        await page
          .getByRole('heading', { name: `部门公司${width}`, exact: true })
          .waitFor();
        const organizationId = await page.getByLabel('管理公司').inputValue();
        await page
          .getByRole('button', { name: '部门管理', exact: true })
          .click();
        const dialog = page.getByRole('dialog', {
          name: '部门管理',
          exact: true,
        });
        for (const name of ['财务部', '运营部']) {
          await dialog
            .getByRole('button', { name: '新增部门', exact: true })
            .click();
          await dialog.getByLabel('部门名称', { exact: true }).fill(name);
          await dialog
            .getByRole('button', { name: '保存部门', exact: true })
            .click();
          await dialog.getByRole('row').filter({ hasText: name }).waitFor();
        }
        await dialog
          .getByRole('button', { name: '关闭部门管理', exact: true })
          .click();
        await page
          .getByRole('button', { name: '添加员工', exact: true })
          .click();
        const username = `dept-ui-${width}`;
        await page.getByLabel('英文账号', { exact: true }).fill(username);
        await page.getByLabel('姓名', { exact: true }).fill('部门小雪');
        const departmentRows =
          await fixture.db`select id,name from allrice_departments where organization_id=${organizationId} order by name`;
        const departments: Record<string, string> = Object.fromEntries(
          departmentRows.map((item) => [String(item.name), String(item.id)]),
        );
        const department = page.getByLabel('主部门', { exact: true });
        const selectLook = () =>
          department.evaluate((node) => {
            const frame = node.closest('[data-select-field]')!;
            const outer = getComputedStyle(frame);
            const inner = getComputedStyle(node);
            return {
              width: frame.getBoundingClientRect().width,
              height: frame.getBoundingClientRect().height,
              insetLeft:
                parseFloat(outer.paddingLeft) +
                parseFloat(inner.borderLeftWidth),
              insetRight:
                parseFloat(outer.paddingRight) +
                parseFloat(inner.borderRightWidth),
              background: outer.backgroundColor,
              border: outer.borderColor,
              colorScheme: outer.colorScheme,
              // The real admin wrapper forces dark controls, independently
              // of the light DSH alias inherited from the document root.
              focusColor: outer
                .getPropertyValue('--dsw-static-deepseek-400')
                .trim(),
              innerBorder: inner.borderWidth,
              innerBorderColors: [
                inner.borderLeftColor,
                inner.borderRightColor,
              ],
              innerOutline: inner.outlineStyle,
              innerShadow: inner.boxShadow,
              appearance: inner.appearance,
              keyboard: node.matches(':focus-visible'),
            };
          });
        const idleSelect = await selectLook();
        expect(idleSelect.height).toBe(width > 700 ? 40 : 44);
        expect(Math.abs(idleSelect.insetLeft - 12)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(idleSelect.insetRight - 12)).toBeLessThanOrEqual(0.5);
        expect(idleSelect.appearance).not.toBe('none');
        await department.focus();
        await department.press('Tab');
        await page.keyboard.press('Shift+Tab');
        const focusedSelect = await selectLook();
        expect(focusedSelect.colorScheme).toBe('dark');
        expect(focusedSelect.focusColor).toMatch(/^rgb/);
        expect(focusedSelect.border).not.toBe(idleSelect.border);
        expect(focusedSelect).toMatchObject({
          width: idleSelect.width,
          height: idleSelect.height,
          background: idleSelect.background,
          border: focusedSelect.focusColor,
          innerBorder: '0px 12px',
          innerBorderColors: ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)'],
          innerOutline: 'none',
          innerShadow: 'none',
          keyboard: true,
        });
        await department.selectOption(departments['财务部']!);
        expect(
          await page.getByLabel('内容维护级别', { exact: true }).inputValue(),
        ).toBe('personal');
        await page
          .getByLabel('内容维护级别', { exact: true })
          .selectOption('company');
        await page
          .getByRole('button', { name: '保存员工', exact: true })
          .click();
        const row = page.getByRole('row').filter({ hasText: username });
        await row.getByText('财务部', { exact: true }).waitFor();
        await row.getByText('可维护：公司', { exact: true }).waitFor();
        await page
          .getByRole('button', { name: '部门管理', exact: true })
          .click();
        await dialog
          .getByRole('row')
          .filter({ hasText: '财务部' })
          .getByRole('button', { name: '停用部门', exact: true })
          .click();
        await dialog
          .getByRole('alert')
          .filter({ hasText: '请先调整员工的主部门' })
          .waitFor();
        await dialog
          .getByRole('button', { name: '关闭部门管理', exact: true })
          .click();
        await row
          .getByRole('button', { name: '部门小雪', exact: true })
          .click();
        await page
          .getByLabel('主部门', { exact: true })
          .selectOption(departments['运营部']!);
        expect(
          await page.getByLabel('内容维护级别', { exact: true }).inputValue(),
        ).toBe('company');
        await page
          .getByLabel('内容维护级别', { exact: true })
          .selectOption('department');
        await page
          .getByRole('button', { name: '保存员工', exact: true })
          .click();
        await row.getByText('运营部', { exact: true }).waitFor();
        const [person] =
          await fixture.db`select p.department_id,p.content_maintenance_level,u.username from allrice_organization_people p join allrice_users u on u.id=p.user_id where p.organization_id=${organizationId} and u.username=${username}`;
        expect(person!.department_id).toBe(departments['运营部']);
        expect(person!.content_maintenance_level).toBe('department');
        await row.getByText('可维护：部门', { exact: true }).waitFor();
        await page
          .getByRole('button', { name: '部门管理', exact: true })
          .click();
        const financeRow = dialog
          .getByRole('row')
          .filter({ hasText: '财务部' });
        await financeRow
          .getByRole('button', { name: '停用部门', exact: true })
          .click();
        await financeRow.getByText('已停用', { exact: true }).waitFor();
        await dialog
          .getByRole('button', { name: '关闭部门管理', exact: true })
          .click();
        await page.reload();
        await page.getByLabel('管理公司').selectOption(organizationId);
        await page
          .getByRole('row')
          .filter({ hasText: username })
          .getByText('运营部', { exact: true })
          .waitFor();
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    },
    60000,
  );

  it('creates a company and employees, imports a spreadsheet, edits profiles, resets passwords and disables access', async () => {
    const context = await browser.newContext({
      viewport: { width: 1360, height: 1000 },
    });
    await context.addCookies([
      { name: 'fixture_session', value: adminToken, url: origin },
    ]);
    const page = await context.newPage(),
      errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const username = `snow-${randomUUID().slice(0, 8)}`;
    try {
      await page.goto(origin);
      await page.getByRole('button', { name: '新建公司', exact: true }).click();
      const companyName = page.getByLabel('公司名称', { exact: true });
      const fieldLook = () =>
        companyName.evaluate((node) => {
          const style = getComputedStyle(node);
          const box = node.getBoundingClientRect();
          return {
            width: box.width,
            height: box.height,
            background: style.backgroundColor,
            borderWidth: style.borderWidth,
            border: style.borderColor,
            primary: style
              .getPropertyValue('--dsw-alias-state-business-primary')
              .trim(),
            outline: style.outlineStyle,
            shadow: style.boxShadow,
            keyboard: node.matches(':focus-visible'),
          };
        });
      const idle = await fieldLook();
      await companyName.click();
      const pointer = await fieldLook();
      expect(pointer.primary).toMatch(/^rgb/);
      expect(pointer.border).toBe(pointer.primary);
      expect(pointer.border).not.toBe(idle.border);
      expect(pointer).toMatchObject({
        width: idle.width,
        height: idle.height,
        background: idle.background,
        borderWidth: idle.borderWidth,
        outline: 'none',
        shadow: 'none',
      });
      await companyName.press('Tab');
      await page.keyboard.press('Shift+Tab');
      expect(await fieldLook()).toEqual({ ...pointer, keyboard: true });
      await companyName.fill('星米科技');
      await page.getByLabel('公司业务背景').fill('企业服务与文创产品');
      await page.getByRole('button', { name: '保存公司', exact: true }).click();
      await page
        .getByRole('heading', { name: '星米科技', exact: true })
        .waitFor();
      const organizationId = await page.getByLabel('管理公司').inputValue();
      expect(await page.getByLabel('管理工作区').count()).toBe(0);
      await page.getByRole('button', { name: '添加员工', exact: true }).click();
      await page.getByLabel('英文账号', { exact: true }).fill(username);
      expect(
        await page.getByLabel('初始密码', { exact: false }).inputValue(),
      ).toBe(`${username}@123`);
      await page.getByLabel('姓名', { exact: true }).fill('小雪');
      await page.getByLabel('岗位', { exact: true }).fill('财务');
      await page.getByLabel('职能', { exact: true }).fill('供应商对账');
      await page.getByRole('button', { name: '保存员工', exact: true }).click();
      const row = page.getByRole('row').filter({ hasText: username });
      await row.waitFor();
      const signed = await login({ username, password: `${username}@123` });
      expect(
        (await authenticateSession(signed.session.token))?.organizationId,
      ).toBe(organizationId);
      await page.getByRole('button', { name: '批量导入', exact: true }).click();
      await page
        .getByLabel('员工表格')
        .fill('lin\t小林\t运营\t活动策划\nchen\t小陈\t销售\t客户维护');
      await page
        .getByRole('button', { name: '创建这些员工', exact: true })
        .click();
      await page.getByRole('row').filter({ hasText: '小陈' }).waitFor();
      expect(
        (await login({ username: 'lin', password: 'lin@123' })).user.username,
      ).toBe('lin');
      expect(
        (await login({ username: 'chen', password: 'chen@123' })).user.username,
      ).toBe('chen');
      await row.locator('summary').click();
      await row.getByRole('button', { name: '编辑', exact: true }).click();
      await page.getByLabel('姓名', { exact: true }).fill('林小雪');
      await page.getByLabel('岗位', { exact: true }).fill('财务经理');
      await page.getByRole('button', { name: '保存员工', exact: true }).click();
      await expect.poll(() => row.textContent()).toContain('财务经理');
      await row.locator('summary').click();
      await row.getByRole('button', { name: '重置密码', exact: true }).click();
      await page
        .getByText(
          '林小雪 的密码已重置为初始密码（英文账号 + @123），旧登录已退出。',
          { exact: true },
        )
        .waitFor();
      expect(await page.getByRole('dialog').count()).toBe(0);
      expect(await authenticateSession(signed.session.token)).toBeNull();
      expect(
        (await login({ username, password: `${username}@123` })).user.id,
      ).toBe(signed.user.id);
      await row.locator('summary').click();
      await row.getByRole('button', { name: '停用账号', exact: true }).click();
      await row.getByText('已停用', { exact: true }).waitFor();
      await expect(
        login({ username, password: `${username}@123` }),
      ).rejects.toMatchObject({ code: 'account_disabled' });
      await expect(
        login({ username, password: 'incorrect-fixture-password' }),
      ).rejects.toMatchObject({ code: 'authentication_failed' });
      await row.locator('summary').click();
      await row.getByRole('button', { name: '启用账号', exact: true }).click();
      await row.getByText('可登录', { exact: true }).waitFor();
      await page.getByRole('button', { name: '批量导入', exact: true }).click();
      await page
        .getByLabel('员工表格')
        .fill(
          `new-person\t新员工\t助理\t整理资料\n${username}\t重复账号\t财务\t对账`,
        );
      await page
        .getByRole('button', { name: '创建这些员工', exact: true })
        .click();
      await page
        .getByRole('alert')
        .filter({ hasText: '英文账号已被使用' })
        .waitFor();
      expect(
        await fixture.db`select id from allrice_users where username='new-person'`,
      ).toHaveLength(0);
      await page.getByRole('button', { name: '取消', exact: true }).click();
      if (process.env.ALLRICE_ORG_SCREENSHOT)
        await page.screenshot({
          path: process.env.ALLRICE_ORG_SCREENSHOT,
          fullPage: true,
        });
      const ordinary = await login({
        username,
        password: `${username}@123`,
      });
      const denied = await page.request.get(
        `${origin}/api/v1/admin/organizations`,
        { headers: { cookie: `fixture_session=${ordinary.session.token}` } },
      );
      expect(denied.status()).toBe(403);
      const forged = await page.request.post(
        `${origin}/api/v1/admin/organizations`,
        {
          headers: { origin: 'https://attacker.invalid' },
          data: { name: '越权公司' },
        },
      );
      expect(forged.status()).toBe(403);
      expect(errors).toEqual([]);
      expect(failures).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60000);
  it('edits company defaults and selected employees through the real assignment API without granting other people', async () => {
    const admin = (await authenticateSession(adminToken))!;
    const c = await createManagedOrganization(admin, { name: '批量配发公司' });
    const source = await createEmployeeAdministrationFixture(fixture.db);
    await source.preview();
    expect((await source.publish()).valid).toBe(true);
    await importOrganizationPeople(admin, c.organizationId, {
      people: [
        {
          username: 'assignment-snow',
          displayName: '配发小雪',
          jobTitle: '财务',
        },
        {
          username: 'assignment-drink',
          displayName: '配发小李',
          jobTitle: '运营',
        },
      ],
    });
    const historicalWorkspace = randomUUID();
    await fixture.db`insert into allrice_workspaces(id,organization_id,slug,name) values(${historicalWorkspace},${c.organizationId},'historic','历史研发组')`;
    await fixture.db`insert into allrice_memberships(organization_id,workspace_id,user_id,role,active) select ${c.organizationId},${historicalWorkspace},id,'member',true from allrice_users where username in ('assignment-snow','assignment-drink')`;
    const context = await browser.newContext({
      viewport: { width: 1360, height: 1000 },
    });
    await context.addCookies([
      { name: 'fixture_session', value: adminToken, url: origin },
    ]);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    try {
      await page.goto(`${origin}?organizationId=${c.organizationId}`);
      await page
        .getByRole('heading', { name: '批量配发公司', exact: true })
        .waitFor();
      await page.getByLabel('选择 配发小雪', { exact: true }).check();
      await page
        .getByRole('button', { name: '配发 AI 员工', exact: true })
        .click();
      const editor = page.getByRole('region', {
        name: '员工 AI 配发',
        exact: true,
      });
      const ai = editor
        .getByRole('row')
        .filter({ hasText: source.definition.name });
      await ai.getByRole('button', { name: '添加', exact: true }).click();
      await editor
        .getByRole('status')
        .filter({ hasText: '已更新 1 名员工' })
        .waitFor();
      await expect.poll(() => ai.textContent()).toContain('1 / 1 人当前可用');
      const a = (await authenticateSession(
        (
          await login({
            username: 'assignment-snow',
            password: 'assignment-snow@123',
          })
        ).session.token,
      ))!;
      const b = (await authenticateSession(
        (
          await login({
            username: 'assignment-drink',
            password: 'assignment-drink@123',
          })
        ).session.token,
      ))!;
      expect(
        (await getEmployeeWorkspace(a, c.defaultWorkspaceId)).employees,
      ).toHaveLength(1);
      expect(
        (await getEmployeeWorkspace(b, c.defaultWorkspaceId)).employees,
      ).toHaveLength(0);
      await ai.getByRole('button', { name: '移除', exact: true }).click();
      await expect.poll(() => ai.textContent()).toContain('0 / 1 人当前可用');
      await editor.getByRole('button', { name: '完成', exact: true }).click();
      await page
        .getByRole('tab', { name: '公司 AI 员工', exact: true })
        .click();
      const defaults = page.getByRole('region', {
        name: '全员自动配发 AI 员工',
        exact: true,
      });
      await defaults
        .getByLabel(`全员自动配发 ${source.definition.name}（含新员工）`, {
          exact: true,
        })
        .click();
      await expect
        .poll(() =>
          defaults
            .getByRole('row')
            .filter({ hasText: source.definition.name })
            .textContent(),
        )
        .toContain('1 / 2 人当前可用');
      await page.reload();
      await page
        .getByRole('row')
        .filter({ hasText: 'assignment-snow' })
        .getByRole('button', { name: 'AI 员工', exact: true })
        .click();
      await expect.poll(() => ai.textContent()).toContain('1 人已明确移除');
      await ai
        .getByRole('button', { name: '跟随公司默认', exact: true })
        .click();
      await expect.poll(() => ai.textContent()).toContain('1 / 1 人当前可用');
      expect(
        (await getEmployeeWorkspace(a, c.defaultWorkspaceId)).employees,
      ).toHaveLength(1);
      expect(
        (await getEmployeeWorkspace(b, c.defaultWorkspaceId)).employees,
      ).toHaveLength(1);
      await editor.getByRole('button', { name: '完成', exact: true }).click();
      await page.setViewportSize({ width: 320, height: 1000 });
      const companyNameFits = await page
        .getByLabel('管理公司', { exact: true })
        .evaluate((node) => {
          const select = node as HTMLSelectElement;
          const style = getComputedStyle(select);
          const canvas = document.createElement('canvas').getContext('2d')!;
          canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          return (
            select.clientWidth >=
            canvas.measureText(select.selectedOptions[0]!.text).width
          );
        });
      expect(companyNameFits).toBe(true);
      const search = page.getByLabel('查找员工', { exact: true });
      const searchLook = () =>
        search.evaluate((node) => {
          const frame = node.closest('[data-search-field]')!;
          const outer = getComputedStyle(frame);
          const inner = getComputedStyle(node);
          const box = frame.getBoundingClientRect();
          return {
            width: box.width,
            height: box.height,
            background: outer.backgroundColor,
            borderWidth: outer.borderWidth,
            border: outer.borderColor,
            colorScheme: outer.colorScheme,
            // SearchField follows the same local dark control scheme.
            focusColor: outer
              .getPropertyValue('--dsw-static-deepseek-400')
              .trim(),
            outline: outer.outlineStyle,
            shadow: outer.boxShadow,
            innerBackground: inner.backgroundColor,
            innerBorder: inner.borderWidth,
            innerOutline: inner.outlineStyle,
            innerShadow: inner.boxShadow,
            keyboard: node.matches(':focus-visible'),
          };
        });
      const idle = await searchLook();
      await search.click();
      const pointer = await searchLook();
      expect(pointer.colorScheme).toBe('dark');
      expect(pointer.focusColor).toMatch(/^rgb/);
      expect(pointer.border).toBe(pointer.focusColor);
      expect(pointer.border).not.toBe(idle.border);
      expect(pointer).toMatchObject({
        width: idle.width,
        height: idle.height,
        background: idle.background,
        borderWidth: idle.borderWidth,
        outline: 'none',
        shadow: 'none',
        innerBackground: idle.innerBackground,
        innerBorder: '0px',
        innerOutline: 'none',
        innerShadow: 'none',
      });
      await search.press('Tab');
      await page.keyboard.press('Shift+Tab');
      expect(await searchLook()).toEqual({ ...pointer, keyboard: true });
      await search.fill('运营');
      expect(
        await page.getByLabel('选择 配发小雪', { exact: true }).count(),
      ).toBe(1);
      await page.getByRole('button', { name: '查找', exact: true }).click();
      await page.getByLabel('选择 配发小李', { exact: true }).check();
      await page.getByLabel('查找员工', { exact: true }).fill('财务');
      await page.getByLabel('查找员工', { exact: true }).press('Enter');
      await page.getByLabel('选择 配发小雪', { exact: true }).waitFor();
      expect(
        await page.getByLabel('选择 配发小雪', { exact: true }).isChecked(),
      ).toBe(false);
      expect(await page.getByText('已选 1 人', { exact: true }).count()).toBe(
        0,
      );
      await page.locator('summary[aria-label="批量配发"]').click();
      await page
        .getByRole('button', { name: '配发给筛选结果', exact: true })
        .click();
      await ai.getByRole('button', { name: '移除', exact: true }).click();
      await expect.poll(() => ai.textContent()).toContain('0 / 1 人当前可用');
      expect(
        (await getEmployeeWorkspace(b, c.defaultWorkspaceId)).employees,
      ).toHaveLength(1);
      await editor.getByRole('button', { name: '完成', exact: true }).click();
      await page.getByRole('button', { name: '清空查找', exact: true }).click();
      await page.getByLabel('选择 配发小李', { exact: true }).waitFor();
      await page.locator('summary[aria-label="批量配发"]').click();
      await page
        .getByRole('button', { name: '配发给全公司', exact: true })
        .click();
      await ai
        .getByRole('button', { name: '跟随公司默认', exact: true })
        .click();
      await expect.poll(() => ai.textContent()).toContain('2 / 2 人当前可用');
      await editor.getByRole('button', { name: '完成', exact: true }).click();
      const peopleTab = page.getByRole('tab', {
        name: '员工账号',
        exact: true,
      });
      // Keyboard actions do not wait for enabled controls as click does.
      // Closing the assignment editor releases the navigation guard in an effect.
      await expect.poll(() => peopleTab.isEnabled()).toBe(true);
      await peopleTab.focus();
      await peopleTab.press('ArrowRight');
      await defaults.waitFor();
      expect(await page.getByLabel('历史工作区', { exact: true }).count()).toBe(
        1,
      );
      await page
        .getByLabel('历史工作区', { exact: true })
        .selectOption(historicalWorkspace);
      const historicAi = defaults
        .getByRole('row')
        .filter({ hasText: source.definition.name });
      await expect
        .poll(() => historicAi.textContent())
        .toContain('0 / 2 人当前可用');
      await historicAi
        .getByLabel(`全员自动配发 ${source.definition.name}（含新员工）`, {
          exact: true,
        })
        .click();
      await expect
        .poll(() => historicAi.textContent())
        .toContain('2 / 2 人当前可用');
      const originalCatalog = await context.request.get(
        `${origin}/api/v1/admin/organizations/${c.organizationId}/ai-employees?${new URLSearchParams({ workspaceId: c.defaultWorkspaceId, target: JSON.stringify({ type: 'all' }) })}`,
      );
      expect(originalCatalog.status()).toBe(200);
      expect(
        (await originalCatalog.json()).employees.find(
          (employee: { employeeId: string }) =>
            employee.employeeId === source.employeeId,
        ),
      ).toMatchObject({ inheritedByDefault: true, targetAssignedCount: 2 });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      if (process.env.ALLRICE_ORG_SCREENSHOT)
        await page.screenshot({
          path: process.env.ALLRICE_ORG_SCREENSHOT,
          fullPage: true,
        });
      expect(errors).toEqual([]);
      expect(failures).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60000);
  it.each([1440, 390])(
    'records ordinary employee adoption and replays cost/baseline evidence in the actual UI (%i)',
    async (width) => {
      const a = await tenantValidationFixture(fixture.db),
        org = a.context.organizationId;
      const admin = await authenticateSession(adminToken);
      expect(admin).not.toBeNull();
      const context = await browser.newContext({
        viewport: { width, height: 1000 },
      });
      await context.addCookies([
        { name: 'fixture_session', value: adminToken, url: origin },
      ]);
      const page = await context.newPage(),
        errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.setDefaultTimeout(10000);
      await page.goto(origin + '/?view=activity&organizationId=' + org);
      expect(errors).toEqual([]);
      expect(
        await page
          .getByRole('button', { name: '登记订阅费用', exact: true })
          .isDisabled(),
      ).toBe(true);
      await page
        .getByRole('combobox', { name: '时间范围', exact: true })
        .selectOption('custom');
      await page.getByLabel('开始', { exact: true }).fill('2026-10-01T00:00');
      await page.getByLabel('结束', { exact: true }).fill('2026-11-01T00:00');
      await page
        .getByRole('button', { name: '应用时间范围', exact: true })
        .click();
      const panel = page.getByRole('region', {
        name: '人工确认的投入与收益估算',
        exact: true,
      });
      await panel
        .getByRole('button', { name: '新建人工基准', exact: true })
        .click();
      let dialog = page.getByRole('dialog', { name: '收益估算依据登记' });
      for (const [label, value] of [
        ['名称', '报告基准'],
        ['基准标识', 'monthly-report'],
        ['职能场景', '运营'],
        ['计量单位', '份'],
        ['每单位人工处理时间（分钟）', '120'],
        ['人工费率（每小时；留空未知）', '120'],
        ['依据与来源说明', '人工计时固定验收'],
      ])
        await dialog.getByLabel(label!, { exact: true }).fill(value!);
      await dialog
        .getByRole('button', { name: '保存新修订', exact: true })
        .click();
      await dialog.waitFor({ state: 'detached' });
      const ownerToken = (await createSession(a.context.actor.id)).token;
      const member = await browser.newContext({
        viewport: { width, height: 1000 },
      });
      await member.addCookies([
        { name: 'fixture_session', value: ownerToken, url: origin },
      ]);
      const mp = await member.newPage();
      mp.on('pageerror', (e) => errors.push(e.message));
      await mp.goto(
        origin +
          '/?view=adoption&' +
          new URLSearchParams({
            workspaceId: a.context.workspaceId!,
            versionId: a.artifact.artifactId,
            runId: a.task.runId,
          }),
      );
      await mp
        .getByRole('button', { name: '登记采用与投入', exact: true })
        .click();
      const adoption = mp.getByRole('dialog', { name: '登记成果采用' });
      await adoption
        .getByLabel('业务标识', { exact: true })
        .fill('business-report');
      await adoption
        .getByLabel('实际人工投入（分钟；留空为未知，0 表示确认无人工投入）', {
          exact: true,
        })
        .fill('30');
      const baselineOption = await adoption
        .getByLabel('人工处理基准（固定版本）', { exact: true })
        .locator('option')
        .filter({ hasText: '报告基准' })
        .getAttribute('value');
      expect(baselineOption).toBeTruthy();
      await adoption
        .getByLabel('人工处理基准（固定版本）', { exact: true })
        .selectOption(baselineOption!);
      await adoption
        .getByLabel('业务采用', { exact: true })
        .selectOption('yes');
      await adoption
        .getByLabel('采用时间', { exact: true })
        .fill('2026-10-15T12:00');
      await adoption
        .getByLabel('采用与人工投入依据', { exact: true })
        .fill('实际采用，准备复核返工共计 30 分钟');
      await adoption
        .getByRole('button', { name: '保存登记', exact: true })
        .click();
      await adoption
        .getByRole('button', { name: '查看修订记录 · v1', exact: true })
        .waitFor();
      await panel
        .getByRole('button', { name: '刷新估算与登记', exact: true })
        .click();
      await panel.getByText('90 分钟', { exact: true }).waitFor();
      await panel
        .getByRole('button', { name: '确认本期投入', exact: true })
        .click();
      dialog = page.getByRole('dialog', { name: '收益估算依据登记' });
      await dialog.getByLabel('名称', { exact: true }).fill('本期费用');
      await dialog
        .getByLabel('模型费用（留空未知；0 为有依据的零费用）', { exact: true })
        .fill('30');
      await dialog
        .getByLabel('其他投入（留空未知）', { exact: true })
        .fill('20');
      await dialog
        .getByLabel('订阅投入是否已经核实（没有订阅时也需确认）', {
          exact: true,
        })
        .selectOption('yes');
      await dialog
        .getByLabel('投入覆盖范围', { exact: true })
        .selectOption('complete');
      await dialog
        .getByLabel('本期每人标准工时（小时，可选）', { exact: true })
        .fill('160');
      await dialog
        .getByLabel('依据与来源说明', { exact: true })
        .fill('合成费用已核实，无订阅');
      await dialog
        .getByRole('button', { name: '保存新修订', exact: true })
        .click();
      await dialog.waitFor({ state: 'detached' });
      await panel.getByText(/ROI 260%/).waitFor();
      await panel
        .getByRole('button', { name: '确认本期投入', exact: true })
        .click();
      dialog = page.getByRole('dialog', { name: '收益估算依据登记' });
      expect(
        await dialog
          .getByLabel('模型费用（留空未知；0 为有依据的零费用）', {
            exact: true,
          })
          .inputValue(),
      ).toBe('30');
      expect(
        await dialog
          .getByLabel('其他投入（留空未知）', { exact: true })
          .inputValue(),
      ).toBe('20');
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
      const exported = await context.request.get(
        origin +
          (await panel
            .getByRole('link', { name: '导出估算与完整证据' })
            .getAttribute('href'))!,
      );
      expect(exported.status()).toBe(200);
      const report = await exported.json();
      expect(report).toMatchObject({
        savedMinutes: 90,
        candidateWorks: 1,
        includedWorks: 1,
      });
      expect(report.groups[0]).toMatchObject({
        valueMinor: 18000,
        costMinor: 5000,
        roi: 2.6,
      });
      await panel
        .getByText('管理基准、费用及查看业务登记', { exact: true })
        .click();
      const baselineRow = panel
        .locator('div')
        .filter({
          has: page
            .locator('strong')
            .filter({ hasText: '报告基准 · 人工基准 · v1' }),
        })
        .last();
      await baselineRow
        .getByRole('button', { name: '编辑并保存新修订', exact: true })
        .click();
      dialog = page.getByRole('dialog', { name: '收益估算依据登记' });
      await dialog
        .getByLabel('每单位人工处理时间（分钟）', { exact: true })
        .fill('240');
      await dialog
        .getByRole('button', { name: '保存新修订', exact: true })
        .click();
      await dialog.waitFor({ state: 'detached' });
      await panel.getByText('90 分钟', { exact: true }).waitFor();
      const revised = await context.request.get(
        origin +
          (await panel
            .getByRole('link', { name: '导出估算与完整证据' })
            .getAttribute('href'))!,
      );
      expect((await revised.json()).samples[0].baseline.number).toBe(1);
      expect(
        (
          await listInvestmentEntries(
            admin!,
            org,
            { administration: true, kind: 'baseline', history: true },
            fixture.db,
          )
        ).entries,
      ).toHaveLength(2);

      await panel
        .getByRole('button', { name: '登记订阅费用', exact: true })
        .click();
      dialog = page.getByRole('dialog', { name: '收益估算依据登记' });
      for (const [label, value] of [
        ['名称', '订阅费用验收'],
        ['费用凭据标识（同一张账单只登记一次）', 'receipt-fixed-' + width],
        ['总费用（所选币种）', '600'],
        ['分摊金额', '360'],
        ['依据与来源说明', '同周期订阅账单 600，当前公司分摊 360'],
      ])
        await dialog.getByLabel(label!, { exact: true }).fill(value!);
      await dialog
        .getByRole('button', { name: '保存新修订', exact: true })
        .click();
      await dialog.waitFor({ state: 'detached' });
      const costRow = panel
        .locator('div')
        .filter({
          has: page
            .locator('strong')
            .filter({ hasText: '本期费用 · 本期投入 · v1' }),
        })
        .last();
      await costRow
        .getByRole('button', { name: '编辑并保存新修订', exact: true })
        .click();
      dialog = page.getByRole('dialog', { name: '收益估算依据登记' });
      await dialog.getByLabel(/订阅费用验收 · v1/).check();
      await dialog
        .getByRole('button', { name: '保存新修订', exact: true })
        .click();
      await dialog.waitFor({ state: 'detached' });
      const withSubscription = await context.request.get(
        origin +
          (await panel
            .getByRole('link', { name: '导出估算与完整证据' })
            .getAttribute('href'))!,
      );
      expect((await withSubscription.json()).groups[0]).toMatchObject({
        valueMinor: 18000,
        subscriptionMinor: 36000,
        costMinor: 41000,
        roi: 18000 / 41000 - 1,
      });
      const unauthorized = await member.request.get(
        origin + '/api/v1/admin/organizations/' + org + '/investment?report=1',
      );
      expect(unauthorized.status()).toBe(403);
      if (width === 1440) {
        for (let i = 0; i < 51; i++)
          await saveInvestmentEntry(
            admin!,
            org,
            {
              entryId: randomUUID(),
              expectedRevision: 0,
              content: {
                kind: 'baseline',
                key: 'page-' + i,
                title: '分页基准 ' + i,
                taskType: '运营',
                unit: '份',
                minutesPerUnit: 1,
                hourlyRateMinor: null,
                currency: null,
                source: '分页边界验收',
              },
            },
            true,
            fixture.db,
          );
        await adoption
          .getByRole('button', { name: '关闭', exact: true })
          .click();
        await mp
          .getByRole('button', { name: '登记采用与投入', exact: true })
          .click();
        await adoption
          .getByLabel('业务标识', { exact: true })
          .fill('unsaved-pagination-draft');
        await adoption
          .getByRole('button', { name: '加载更多业务及基准', exact: true })
          .click();
        expect(
          await adoption.getByLabel('业务标识', { exact: true }).inputValue(),
        ).toBe('unsaved-pagination-draft');
      }

      expect(errors).toEqual([]);
      await member.close();
      await context.close();
    },
    60000,
  );
});
