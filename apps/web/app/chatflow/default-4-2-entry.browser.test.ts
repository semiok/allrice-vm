import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type * as NativeWorker from '../../lib/d-entry/native-worker';
import type { Browser } from '../../../worker/node_modules/playwright-core/index.js';
import * as client from '../../../../packages/database/src/core/client.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from '../../../../packages/database/src/runtime.fixture.ts';
import {
  authenticateSession,
  createDEntryCutoverGateStore,
  createDEntryFirstEmployee,
  createManagedOrganization,
  createSession,
  dEntryReleasePolicyKey,
  ensureBootstrapPortalPrincipal,
  importOrganizationPeople,
  publishDEntryAccountOutput,
  withDEntryAccountHttpPublication,
  requireDEntryAccountStartupIdentity,
  openDEntryAccountThread,
  revokeSession,
} from '@allrice/database';
import { controlAccountWorkbench } from '../../lib/d-entry/account-workbench-http';
import { portalGate } from '../../proxy';
import { buildLoginFallbackScript } from '../login/login-fallback-script';
import { LoginForm } from '../login/login-form';
import { getRequestContext } from '../../lib/identity/session';
import { companyAssetsHttp } from '../../lib/organization-administration/company-assets-http';
import { companyDeliverablesHttp } from '../../lib/organization-administration/deliverables-http';
import { organizationAdministrationHttp } from '../../lib/organization-administration/http';
import { organizationAssignmentsHttp } from '../../lib/organization-administration/assignments-http';
import { organizationAiDirectoryHttp } from '../../lib/organization-administration/ai-directory-http';
import { investmentHttp } from '../../lib/organization-administration/investment-http';
import { POST as loginPost } from '../api/v1/auth/login/route';
import { handleLoginLanding } from '../../server.mjs';
import { loginLandingScript } from '../../lib/portal/login-landing';
import HomePage from '../page';
import LegacyWorkbenchPage from './4.0/page';
import { accountStartupSelectionSchema } from '@allrice/contracts';
import ChatFlowPage from './page';
import ChatFlowEmployeesPage from './employees/page';
import ChatFlowGovernancePage from './governance/page';
import EmployeeNativeEntryPage from './4.0/employee-entry-page';
import { EmployeeAccountEntry } from './4.0/employee-entry-transition';
import { EmployeeAccountUnavailable } from './4.0/employee-entry-status';

type RequestStore = {
  headers: Headers;
  cookies: Map<string, string>;
  setCookies: string[];
};

const requestState = vi.hoisted(() => ({
  store: null as AsyncLocalStorage<RequestStore> | null,
}));
const storageMock = vi.hoisted(() => ({ adapter: vi.fn() }));
const requestStore = new AsyncLocalStorage<RequestStore>();
requestState.store = requestStore;

class RedirectSignal extends Error {
  constructor(readonly location: string) {
    super(`NEXT_REDIRECT:${location}`);
  }
}

vi.mock('next/navigation', () => ({
  redirect: (location: string) => {
    throw new RedirectSignal(location);
  },
}));

vi.mock('next/headers', () => ({
  headers: async () => requestState.store?.getStore()?.headers ?? new Headers(),
  cookies: async () => ({
    get: (name: string) => {
      const value = requestState.store?.getStore()?.cookies.get(name);
      return value === undefined ? undefined : { name, value };
    },
    set: (
      name: string,
      value: string,
      options?: { path?: string; httpOnly?: boolean; sameSite?: string },
    ) => {
      const parts = [`${name}=${value}`, `Path=${options?.path ?? '/'}`];
      if (options?.httpOnly !== false) parts.push('HttpOnly');
      if (options?.sameSite) parts.push(`SameSite=${options.sameSite}`);
      requestState.store?.getStore()?.setCookies.push(parts.join('; '));
    },
  }),
}));

vi.mock('../../lib/d-entry/native-worker', async (original) => ({
  ...(await original<typeof NativeWorker>()),
  requestAccountWorkbench: async () => Response.json({ state: 'ready' }),
}));

vi.mock('../../lib/storage/runtime', () => ({
  getStorageAdapter: storageMock.adapter,
}));

function parseCookieHeader(header: string | undefined) {
  const map = new Map<string, string>();
  if (!header) return map;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
  }
  return map;
}

function searchParamsRecord(url: URL) {
  const record: Record<string, string | string[]> = {};
  for (const key of new Set(url.searchParams.keys())) {
    const values = url.searchParams.getAll(key);
    record[key] = values.length === 1 ? values[0]! : values;
  }
  return record;
}

const integration =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' &&
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

integration(
  'default 4.2 entry E2E: runtime-console org user creation -> zero allowlist -> direct 4.2 + Xiao A',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let browser: Browser;
    let server: Server;
    let origin: string;
    let adminToken: string;
    let adminEmail: string;
    const entryDeliveries: string[] = [];
    let pauseEntryPublication: (() => Promise<void>) | undefined;
    let fallbackLogin = false;
    const readyHosts = new Map<
      string,
      {
        host: {
          organizationId: string;
          personId: string;
          vmId: string;
          instanceId: string;
          leaseEpoch: number;
          generation: string;
        };
        jobId: string;
        proofId: string;
      }
    >();

    beforeAll(async () => {
      vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', '0');
      fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
      vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
      storageMock.adapter.mockReturnValue(runtimeFixtureStorage(fixture.db));

      // Open account cutover (mirrors 4.2 Dev). Deliberately create ZERO d_entry_rollout_policy rows.
      const cutover = createDEntryCutoverGateStore(fixture.db);
      const plan = {
        cutoverId: randomUUID(),
        generation: '42',
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      const activation = 'b'.repeat(64);
      await cutover.freeze(plan);
      await cutover.openOnce(plan, activation, async () => activation);

      const adminPrincipal = await ensureBootstrapPortalPrincipal(
        {
          organizationSlug: 'allrice-platform',
          organizationName: 'Platform',
          workspaceSlug: 'default',
          workspaceName: 'Default',
          email: `e2e-admin-${randomUUID().slice(0, 8)}@example.test`,
          displayName: 'Platform Admin',
          role: 'member',
        },
        fixture.db,
      );
      adminEmail = adminPrincipal.user.email;
      vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', adminEmail);
      adminToken = (await createSession(adminPrincipal.user.id)).token;

      const { build } =
        await import('../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture');
      const [adminBundle, entryBundle] = await Promise.all([
        build({
          absWorkingDir: process.cwd(),
          entryPoints: ['apps/web/test/organization-administration-page.tsx'],
          bundle: true,
          format: 'esm',
          splitting: true,
          platform: 'browser',
          write: false,
          outdir: '/e2e-admin',
          jsx: 'automatic',
          loader: {
            '.woff2': 'dataurl',
            '.woff': 'dataurl',
            '.ttf': 'dataurl',
          },
          define: {
            'process.env.NODE_ENV': '"development"',
            'process.env': '{}',
          },
        }),
        build({
          absWorkingDir: process.cwd(),
          stdin: {
            contents: `
              import '../dsh-upstream/design-platform.css';
              import '../dsh-upstream/base.css';
              import '@allrice/ui/tokens.css';
              import '../styles/base.css';
              import { createRoot } from 'react-dom/client';
              import { LoginForm } from '../login/login-form';
              import { EmployeeAccountEntry } from './4.0/employee-entry-transition';
              import { EmployeeAccountUnavailable } from './4.0/employee-entry-status';
              const root = document.getElementById('root');
              const state = window.__ALLRICE_E2E_STATE__;
              if (state.view === 'login') {
                createRoot(root).render(<LoginForm />);
              } else if (state.view === 'entry') {
                createRoot(root).render(<EmployeeAccountEntry {...state.props} />);
              } else if (state.view === 'unavailable') {
                createRoot(root).render(<EmployeeAccountUnavailable {...state.props} />);
              }
            `,
            resolveDir: resolve(process.cwd(), 'apps/web/app/chatflow'),
            loader: 'tsx',
          },
          bundle: true,
          format: 'esm',
          platform: 'browser',
          write: false,
          outdir: '/e2e-entry',
          jsx: 'automatic',
          loader: {
            '.woff2': 'dataurl',
            '.woff': 'dataurl',
            '.ttf': 'dataurl',
          },
          define: {
            'process.env.NODE_ENV': '"production"',
            'process.env': '{}',
          },
        }),
      ]);

      const assets = new Map<string, Uint8Array>();
      for (const file of adminBundle.outputFiles as {
        path: string;
        contents: Uint8Array;
      }[]) {
        assets.set(
          '/admin-assets/' + file.path.slice(file.path.lastIndexOf('/') + 1),
          file.contents,
        );
      }
      for (const file of entryBundle.outputFiles as {
        path: string;
        contents: Uint8Array;
      }[]) {
        const name = file.path.slice(file.path.lastIndexOf('/') + 1);
        assets.set('/entry-assets/' + name, file.contents);
      }

      const renderEntryHtml = (
        state: unknown,
        theme: 'light' | 'dark' = 'light',
      ) =>
        `<!doctype html><html data-theme="${theme}" style="color-scheme:${theme}"><head><script>${loginLandingScript}</script><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/entry-assets/stdin.css"></head><body${theme === 'dark' ? ' data-ds-dark-theme=""' : ''} style="margin:0"><div id="root"></div><script>window.__ALLRICE_E2E_STATE__=${JSON.stringify(state)};</script><script type="module" src="/entry-assets/stdin.js"></script></body></html>`;

      server = createServer(async (req, res) => {
        await handleLoginLanding(req, res, async () => {
          const url = new URL(req.url ?? '/', origin);
          const headers = new Headers();
          for (const [key, value] of Object.entries(req.headers)) {
            if (typeof value === 'string') headers.set(key, value);
          }
          const store: RequestStore = {
            headers,
            cookies: parseCookieHeader(req.headers.cookie),
            setCookies: [],
          };

          await requestStore.run(store, async () => {
            try {
              const asset = assets.get(url.pathname);
              if (asset) {
                res.writeHead(200, {
                  'content-type': url.pathname.endsWith('.css')
                    ? 'text/css; charset=utf-8'
                    : 'application/javascript; charset=utf-8',
                });
                res.end(asset);
                return;
              }

              const readBody = async () => {
                const chunks: Buffer[] = [];
                for await (const chunk of req) chunks.push(Buffer.from(chunk));
                return chunks.length
                  ? Buffer.concat(chunks).toString('utf8')
                  : undefined;
              };

              if (
                url.pathname === '/api/v1/auth/login' &&
                req.method === 'POST'
              ) {
                const body = await readBody();
                const response = await loginPost(
                  new Request(url, { method: 'POST', headers, body }),
                );
                const outHeaders: Record<string, string | string[]> =
                  Object.fromEntries(response.headers);
                if (store.setCookies.length) {
                  outHeaders['set-cookie'] = store.setCookies;
                }
                res.writeHead(response.status, outHeaders);
                res.end(Buffer.from(await response.arrayBuffer()));
                return;
              }

              if (url.pathname.startsWith('/api/v1/admin/')) {
                const body = await readBody();
                const request = new Request(url, {
                  method: req.method,
                  headers,
                  ...(body ? { body } : {}),
                });
                const parts = url.pathname.split('/');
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
                const response =
                  parts[6] === 'ai-directory' || parts[8] === 'ai-instances'
                    ? await organizationAiDirectoryHttp(
                        request,
                        parts[5]!,
                        parts[7],
                        parts[9],
                      )
                    : parts[3] === 'investment'
                      ? await investmentHttp(request)
                      : parts[6] === 'investment'
                        ? await investmentHttp(request, parts[5]!)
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
                res.writeHead(
                  response.status,
                  Object.fromEntries(response.headers),
                );
                res.end(Buffer.from(await response.arrayBuffer()));
                return;
              }

              if (
                req.method === 'POST' &&
                [
                  '/api/v1/d-entry/account/entry',
                  '/api/v1/d-entry/account/prepare',
                ].includes(url.pathname)
              ) {
                const operation = url.pathname.split('/').at(-1)!;
                const body = await readBody();
                const signal = new AbortController().signal;
                await withDEntryAccountHttpPublication(async (publication) => {
                  const response = await controlAccountWorkbench(
                    new Request(url, {
                      method: 'POST',
                      headers,
                      ...(body && { body }),
                    }),
                    operation,
                  );
                  const payload = await response.text();
                  const send = () => {
                    if (operation === 'entry' && response.ok)
                      entryDeliveries.push(payload);
                    res.writeHead(
                      response.status,
                      Object.fromEntries(response.headers),
                    );
                    res.end(payload);
                  };
                  if (!response.ok) return send();
                  const scope = publication();
                  if (!scope) throw Error('entry publication missing');
                  if (operation === 'entry') await pauseEntryPublication?.();
                  const token = store.cookies.get('allrice_session')!;
                  try {
                    await publishDEntryAccountOutput(
                      scope,
                      token,
                      signal,
                      send,
                    );
                  } catch (error) {
                    if (
                      !(error instanceof Error) ||
                      error.message !== 'authentication_required'
                    )
                      throw error;
                    res
                      .writeHead(401, { 'cache-control': 'private, no-store' })
                      .end();
                  }
                });
                return;
              }

              if (
                url.pathname === '/api/v1/d-entry/account/first-entry' &&
                req.method === 'POST'
              ) {
                const body = JSON.parse((await readBody()) ?? '{}') as {
                  workspaceId: string;
                  phase: 'prepare' | 'create';
                  proofId?: string;
                };
                const context = await getRequestContext(
                  new Request(url, { headers }),
                );
                if (!context || context.actor.type !== 'user') {
                  res.writeHead(401, { 'content-type': 'application/json' });
                  res.end(JSON.stringify({ error: 'unauthorized' }));
                  return;
                }
                const hostKey = `${context.organizationId}:${context.actor.id}`;
                if (body.phase === 'prepare') {
                  let ready = readyHosts.get(hostKey);
                  if (!ready) {
                    const host = {
                      organizationId: context.organizationId,
                      personId: context.actor.id,
                      vmId: randomUUID(),
                      instanceId: randomUUID(),
                      leaseEpoch: 1,
                      generation: randomUUID(),
                    };
                    const jobId = `e2e-ready-${randomUUID()}`;
                    const proofId = randomUUID();
                    await fixture.db`insert into person_virtual_machines
                    (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,verified_web_slot_capacity,egress_receipt)
                    values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,20,${fixture.db.json({ binding: host, bindingId: randomUUID(), gatewayPorts: [18205] })})`;
                    await fixture.db`insert into allrice_d_entry_account_hosts
                    (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
                    values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},1,${host.generation},'running',${jobId},now())`;
                    ready = { host, jobId, proofId };
                    readyHosts.set(hostKey, ready);
                  }
                  res.writeHead(200, { 'content-type': 'application/json' });
                  res.end(
                    JSON.stringify({ state: 'ready', proofId: ready.proofId }),
                  );
                  return;
                }
                const ready = readyHosts.get(hostKey);
                if (!ready || ready.proofId !== body.proofId) {
                  res.writeHead(200, { 'content-type': 'application/json' });
                  res.end(JSON.stringify({ state: 'failed' }));
                  return;
                }
                const created = await createDEntryFirstEmployee(
                  context,
                  body.workspaceId,
                  ready.host,
                  ready.jobId,
                  new AbortController().signal,
                );
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(
                  JSON.stringify(
                    created
                      ? { state: 'created', selection: created }
                      : { state: 'existing' },
                  ),
                );
                return;
              }

              if (url.pathname === '/runtime-console') {
                const theme =
                  url.searchParams.get('theme') === 'light' ? 'light' : 'dark';
                const bg = theme === 'dark' ? '#101216' : '#ffffff';
                res.writeHead(200, {
                  'content-type': 'text/html; charset=utf-8',
                });
                res.end(
                  `<!doctype html><html data-theme="${theme}" style="color-scheme:${theme}"><head><script>${loginLandingScript}</script><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/admin-assets/organization-administration-page.css"></head><body${theme === 'dark' ? ' data-ds-dark-theme=""' : ''} style="margin:0;background:${bg}"><div id="root"></div><script type="module" src="/admin-assets/organization-administration-page.js"></script></body></html>`,
                );
                return;
              }

              if (url.pathname === '/login') {
                res.writeHead(200, {
                  'content-type': 'text/html; charset=utf-8',
                });
                res.end(
                  fallbackLogin
                    ? `<!doctype html>${renderToStaticMarkup(createElement(LoginForm))}<script>${buildLoginFallbackScript({ timeoutMs: 0 })}</script>`
                    : renderEntryHtml({ view: 'login' }, 'light'),
                );
                return;
              }

              const searchParams = Promise.resolve(searchParamsRecord(url));
              const nativeDocument =
                url.pathname === '/' &&
                url.searchParams.size ===
                  new Set(url.searchParams.keys()).size &&
                accountStartupSelectionSchema.safeParse(
                  Object.fromEntries(url.searchParams),
                ).success;
              if (url.pathname === '/') await HomePage({ searchParams });
              if (url.pathname === '/chatflow/4.0')
                await LegacyWorkbenchPage({ searchParams });
              if (url.pathname === '/chatflow') {
                await ChatFlowPage({
                  searchParams: Promise.resolve(searchParamsRecord(url)),
                });
              }
              if (url.pathname === '/chatflow/employees') {
                ChatFlowEmployeesPage();
              }
              if (url.pathname === '/chatflow/governance') {
                ChatFlowGovernancePage();
              }
              if (url.pathname === '/' && !nativeDocument) {
                const element = await EmployeeNativeEntryPage({
                  searchParams: Promise.resolve(searchParamsRecord(url)),
                });
                res.writeHead(200, {
                  'content-type': 'text/html; charset=utf-8',
                });
                if (element.type === EmployeeAccountEntry) {
                  res.end(
                    renderEntryHtml({ view: 'entry', props: element.props }),
                  );
                  return;
                }
                if (element.type === EmployeeAccountUnavailable) {
                  res.end(
                    renderEntryHtml({
                      view: 'unavailable',
                      props: element.props,
                    }),
                  );
                  return;
                }
                throw Error('Unexpected entry shell');
              }
              if (nativeDocument) {
                const context = await getRequestContext(
                  new Request(url, { headers }),
                );
                if (!context) {
                  res.writeHead(307, { location: '/login' });
                  res.end();
                  return;
                }
                const employee = {
                  workspaceId: url.searchParams.get('workspaceId') ?? '',
                  employeeInstanceId:
                    url.searchParams.get('employeeInstanceId') ?? '',
                };
                const threadId = url.searchParams.get('threadId');
                const selection = threadId
                  ? { ...employee, threadId }
                  : { mode: 'draft' as const, ...employee };
                const identity = await requireDEntryAccountStartupIdentity(
                  context,
                  selection,
                ).catch(() => null);
                if (!identity) {
                  url.searchParams.set('openError', 'denied');
                  res.writeHead(307, { location: '/' + url.search });
                  return res.end();
                }
                const [document] = await fixture.db<
                  { employee: string; thread: string; workspace: string }[]
                >`select i.profile->>'name' as employee, s.title as thread, w.name as workspace
                from allrice_employee_instances i
                join allrice_workspaces w on w.id=i.workspace_id
                left join allrice_chat_sessions s on s.id=${identity.threadId} and s.employee_instance_id=i.id
                where i.id=${identity.employeeInstanceId}`;
                res.writeHead(200, {
                  'content-type': 'text/html; charset=utf-8',
                });
                res.end(
                  `<!doctype html><html data-theme="light"><head><script>${loginLandingScript}</script><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;font-family:system-ui,sans-serif;padding:24px"><main data-e2e-surface="4.2-account"><h1>${document?.employee ?? ''}</h1><p>${document?.thread ?? ''}</p><p>${document?.workspace ?? ''}</p><p data-employee-id="${identity.employeeInstanceId}">AllRice 4.2 原生工作台已就绪</p></main></body></html>`,
                );
                return;
              }

              res.writeHead(404);
              res.end('Not Found');
            } catch (error) {
              if (error instanceof RedirectSignal) {
                res.writeHead(307, { location: error.location });
                res.end();
                return;
              }
              res.writeHead(500, {
                'content-type': 'text/plain; charset=utf-8',
              });
              res.end(String(error));
            }
          });
        });
      });

      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('no_server');
      origin = `http://127.0.0.1:${address.port}`;

      const { chromium } = createRequire(
        resolve(process.cwd(), 'apps/worker/package.json'),
      )('playwright-core');
      browser = await chromium.launch({
        headless: true,
        executablePath:
          process.env.ALLRICE_BROWSER_EXECUTABLE ??
          process.env.ALLRICE_TEST_CHROMIUM_PATH ??
          process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
          (process.platform === 'darwin'
            ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
            : chromium.executablePath()),
      });
    }, 120_000);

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
    }, 30_000);

    it('creates a brand-new colleague in /runtime-console with zero allowlist, enters 4.2 directly, initializes Xiao A, redirects legacy routes, and checks light/dark 1440 & 390 layout', async () => {
      const screenshotDir = process.env.ALLRICE_E2E_SCREENSHOT_DIR;
      if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

      const username = `e2e-new-user-${randomUUID().slice(0, 6)}`;
      const adminContext = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'dark',
      });
      await adminContext.addCookies([
        { name: 'allrice_session', value: adminToken, url: origin },
      ]);
      const adminPage = await adminContext.newPage();
      const adminErrors: string[] = [];
      adminPage.on('pageerror', (err) => adminErrors.push(err.message));

      try {
        // 1) Admin creates a brand-new organization & member via real /runtime-console UI (no allowlist step).
        await adminPage.goto(`${origin}/runtime-console?theme=dark`);
        await adminPage
          .getByRole('button', { name: '新建公司', exact: true })
          .click();
        await adminPage
          .getByLabel('公司名称', { exact: true })
          .fill('默认四二直达公司');
        await adminPage
          .getByLabel('公司业务背景')
          .fill('验证默认直进 4.2 与小 A 自动初始化');
        await adminPage
          .getByRole('button', { name: '保存公司', exact: true })
          .click();
        await adminPage
          .getByRole('heading', { name: '默认四二直达公司', exact: true })
          .waitFor();

        await adminPage
          .getByRole('button', { name: '添加员工', exact: true })
          .click();
        await adminPage.getByLabel('英文账号', { exact: true }).fill(username);
        await adminPage.getByLabel('姓名', { exact: true }).fill('新同事测试');
        await adminPage.getByLabel('岗位', { exact: true }).fill('产品经理');
        await adminPage.getByLabel('职能', { exact: true }).fill('需求分析');
        await adminPage
          .getByRole('button', { name: '保存员工', exact: true })
          .click();
        await adminPage
          .getByRole('row')
          .filter({ hasText: username })
          .waitFor();

        const consoleText = await adminPage.locator('body').innerText();
        expect(consoleText).not.toContain('4.0 白名单');
        expect(consoleText).not.toContain('3.x');
        expect(adminErrors).toEqual([]);

        // Verify zero allowlist rows in PostgreSQL.
        expect(
          await fixture.db`select id from allrice_settings where scope_type='system' and key=${dEntryReleasePolicyKey}`,
        ).toEqual([]);

        // 2) Verify /runtime-console layout across light/dark themes and 1440/390 viewports with zero horizontal overflow.
        for (const theme of ['dark', 'light'] as const) {
          for (const viewport of [
            { width: 1440, height: 900 },
            { width: 390, height: 844 },
          ]) {
            const viewContext = await browser.newContext({
              viewport,
              colorScheme: theme,
            });
            await viewContext.addCookies([
              { name: 'allrice_session', value: adminToken, url: origin },
            ]);
            const viewPage = await viewContext.newPage();
            const viewErrors: string[] = [];
            viewPage.on('pageerror', (err) => viewErrors.push(err.message));
            try {
              await viewPage.goto(`${origin}/runtime-console?theme=${theme}`);
              await viewPage
                .getByRole('heading', { name: '默认四二直达公司', exact: true })
                .waitFor();
              await viewPage
                .getByRole('row')
                .filter({ hasText: username })
                .waitFor();
              const overflow = await viewPage.evaluate(
                () =>
                  document.documentElement.scrollWidth >
                  document.documentElement.clientWidth,
              );
              expect(overflow, `${theme} ${viewport.width}`).toBe(false);
              expect(viewErrors).toEqual([]);
              if (screenshotDir) {
                await viewPage.screenshot({
                  path: join(
                    screenshotDir,
                    `runtime-console-${theme}-${viewport.width}.png`,
                  ),
                  fullPage: true,
                });
              }
            } finally {
              await viewContext.close();
            }
          }
        }
      } finally {
        await adminContext.close();
      }

      // 3) Unauthenticated visitor hitting /chatflow converges to /login?next=/.
      const anonContext = await browser.newContext();
      try {
        const anonPage = await anonContext.newPage();
        await anonPage.goto(`${origin}/chatflow`);
        expect(new URL(anonPage.url()).pathname).toBe('/login');
        expect(new URL(anonPage.url()).searchParams.get('next')).toBe('/');
      } finally {
        await anonContext.close();
      }

      // 4) Brand-new colleague logs in with ZERO allowlist -> lands directly on 4.2 -> initializes default employee「小 A」.
      const memberContext = await browser.newContext({
        viewport: { width: 1440, height: 900 },
      });
      const memberPage = await memberContext.newPage();
      const memberErrors: string[] = [];
      memberPage.on('pageerror', (err) => memberErrors.push(err.message));
      async function signInAs(account: string) {
        const form = memberPage.locator('form');
        await expect
          .poll(() => form.locator('[type="submit"]').isEnabled())
          .toBe(true);
        await form.locator('[name="username"]').fill(account);
        await form.locator('[name="password"]').fill(`${account}@123`);
        await form.locator('[type="submit"]').click();
      }
      try {
        await memberPage.goto(`${origin}/login`);
        await signInAs(username);

        // The root entry creates the first employee and opens its admitted draft.
        await memberPage.waitForURL(
          (u) => u.pathname === '/' && u.searchParams.get('mode') === 'draft',
          { timeout: 20_000 },
        );
        const bodyText = await memberPage.locator('body').innerText();
        expect(bodyText).toContain('小 A');
        expect(bodyText).toContain('AllRice 4.2 原生工作台已就绪');
        expect(bodyText).not.toContain('当前没有可用员工');
        expect(bodyText).not.toContain('电脑未连接');
        expect(memberErrors).toEqual([]);

        if (screenshotDir) {
          await memberPage.screenshot({
            path: join(screenshotDir, 'new-user-4-2-xiao-a-1440.png'),
            fullPage: true,
          });
        }

        // This fixture stops at the document entry, before the native client
        // claims its hidden root. The account workbench suite drives that claim.
        const [employeeRow] = await fixture.db<
          {
            id: string;
            profile: { name?: string };
          }[]
        >`
          select i.id, i.profile
          from allrice_employee_instances i
          join allrice_users u on u.id=i.owner_id
          where u.username=${username}`;
        expect(employeeRow?.profile?.name).toBe('小 A');
        const account = new URL(memberPage.url());
        expect(account.searchParams.get('mode')).toBe('draft');
        expect(account.searchParams.has('threadId')).toBe(false);
        const memberWorkspace = account.searchParams.get('workspaceId')!;
        expect(
          await fixture.db`select c.id from allrice_chat_sessions c
          join allrice_users u on u.id=c.owner_id where u.username=${username}`,
        ).toEqual([]);

        async function addHistory(target: {
          workspaceId: string;
          employeeInstanceId: string;
        }) {
          const login = (await memberContext.cookies(origin)).find(
            ({ name }) => name === 'allrice_session',
          )!;
          const member = (await authenticateSession(login.value))!;
          return openDEntryAccountThread(
            member,
            target,
            randomUUID(),
            new AbortController().signal,
          );
        }
        const ownEmployee = {
          workspaceId: memberWorkspace,
          employeeInstanceId: employeeRow!.id,
        };
        const ownSelection = await addHistory(ownEmployee);

        // 5) Verify /, /chatflow, /chatflow/employees, /chatflow/governance ALL converge directly to 4.2 (never 3.x).
        for (const legacyPath of [
          '/',
          '/chatflow',
          '/chatflow/employees',
          '/chatflow/governance',
        ]) {
          await memberPage.goto(`${origin}${legacyPath}`);
          await memberPage.waitForURL(
            (url) =>
              url.pathname === '/' &&
              url.searchParams.get('threadId') === ownSelection.threadId,
          );
          expect(
            new URL(memberPage.url()).searchParams.get('employeeInstanceId'),
          ).toBe(employeeRow!.id);
          expect(new URL(memberPage.url()).searchParams.has('mode')).toBe(
            false,
          );
          const text = await memberPage.locator('body').innerText();
          expect(text).not.toContain('当前没有可用员工');
          expect(text).not.toContain('电脑未连接');
        }

        // 6) Expire the foreign login, then submit the current account through
        // the actual login form with the expired workbench as its next link.
        const entry = '/';
        const ownQuery = new URLSearchParams(ownSelection);
        const ownHref = entry + '?' + ownQuery;
        await memberPage.goto(origin + entry + '?' + ownQuery);
        await memberPage.waitForURL(origin + ownHref);

        const platformContext = (await authenticateSession(adminToken))!;
        const foreignOrg = await createManagedOrganization(platformContext, {
          name: '外部隔离公司',
        });
        const foreignUsername = `foreign-${randomUUID().slice(0, 6)}`;
        await importOrganizationPeople(
          platformContext,
          foreignOrg.organizationId,
          {
            people: [{ username: foreignUsername, displayName: '外部成员' }],
          },
        );
        await memberPage.goto(origin + '/login');
        await signInAs(foreignUsername);
        await memberPage.waitForURL(
          (url) =>
            url.pathname === entry && url.searchParams.get('mode') === 'draft',
        );
        const foreignDraft = new URL(memberPage.url()).searchParams;
        const foreignWorkspace = foreignDraft.get('workspaceId')!;
        const foreignEmployee = foreignDraft.get('employeeInstanceId')!;
        const foreignSelection = await addHistory({
          workspaceId: foreignWorkspace,
          employeeInstanceId: foreignEmployee,
        });
        const foreign = new URLSearchParams(foreignSelection);
        const foreignThread = foreignSelection.threadId;
        expect(foreignWorkspace).toBe(foreignOrg.defaultWorkspaceId);
        const privateNames = {
          workspace: '外域工作区私有名称',
          employee: '外域员工私有名称',
          thread: '外域会话私有标题',
        };
        await fixture.db`update allrice_workspaces set name=${privateNames.workspace}
          where id=${foreignWorkspace}`;
        await fixture.db`update allrice_employee_instances
          set profile=profile || ${fixture.db.json({ name: privateNames.employee })}
          where id=${foreignEmployee}`;
        await fixture.db`update allrice_chat_sessions set title=${privateNames.thread}
          where id=${foreignThread}`;
        await memberPage.goto(origin + entry + '?' + foreign);
        await memberPage.waitForURL(origin + entry + '?' + foreign);
        for (const marker of Object.values(privateNames))
          expect(await memberPage.locator('body').innerText()).toContain(
            marker,
          );

        const foreignLogin = (await memberContext.cookies(origin)).find(
          ({ name }) => name === 'allrice_session',
        )!;
        let enter!: () => void;
        const entered = new Promise<void>((resolve) => {
          enter = resolve;
        });
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        pauseEntryPublication = async () => {
          enter();
          await held;
        };
        const pending = memberContext.request.post(
          origin + '/api/v1/d-entry/account/entry',
          { headers: { origin } },
        );
        try {
          await entered;
          await revokeSession(foreignLogin.value);
          release();
          const retired = await pending;
          expect(retired.status()).toBe(401);
          expect(await retired.text()).toBe('');
        } finally {
          pauseEntryPublication = undefined;
          release();
        }

        const foreignHref = entry + '?' + foreign;
        await memberPage.goto(origin + foreignHref + '&openError=failed');
        const login = new URL(memberPage.url());
        expect(login.pathname).toBe('/login');
        expect(login.searchParams.get('next')).toBe(foreignHref);
        entryDeliveries.length = 0;
        const documents: string[] = [];
        memberPage.on('response', (response) => {
          if (response.request().isNavigationRequest())
            documents.push(new URL(response.url()).pathname);
        });
        await signInAs(username);
        await memberPage.waitForURL(origin + ownHref);
        expect(documents).toEqual([entry, entry, entry, entry]);
        expect(
          await memberPage
            .locator('[data-employee-id]')
            .getAttribute('data-employee-id'),
        ).toBe(ownSelection.employeeInstanceId);
        const payloads = [...entryDeliveries, await memberPage.content()].join(
          '\n',
        );
        expect(entryDeliveries).toHaveLength(1);
        for (const marker of [
          ...Object.values(privateNames),
          '外部隔离公司',
          '外部成员',
          foreignWorkspace,
          foreignEmployee,
          foreignThread,
        ])
          expect(payloads).not.toContain(marker);

        // Identical empty recovery responses for existing foreign and absent IDs.
        for (const selectors of [
          foreign,
          new URLSearchParams({
            workspaceId: randomUUID(),
            employeeInstanceId: randomUUID(),
            threadId: randomUUID(),
          }),
        ]) {
          const response = await memberContext.request.post(
            origin +
              '/api/v1/d-entry/account/entry?' +
              selectors +
              '&openError=denied',
            { headers: { origin } },
          );
          expect(response.status()).toBe(409);
          expect(response.headers()['x-allrice-entry-recover']).toBe('1');
          expect(await response.text()).toBe('');
        }
        await memberPage.goto(
          `${origin}/chatflow?workspaceId=${foreignWorkspace}`,
        );
        await memberPage.waitForURL(origin + ownHref);

        await memberPage.goto(
          origin + foreignHref + '&openError=denied&openError=failed',
        );
        const unavailable = memberPage.getByRole('alert');
        await unavailable
          .getByRole('heading', {
            name: '暂时打不开这条对话',
            exact: true,
          })
          .waitFor();
        const openWorkbench = memberPage.getByRole('link', {
          name: '打开工作台',
          exact: true,
        });
        expect(await openWorkbench.getAttribute('href')).toBe(entry);
        const unavailableHtml = await memberPage.content();
        for (const name of Object.values(privateNames))
          expect(unavailableHtml).not.toContain(name);
        await openWorkbench.click();
        await memberPage.waitForURL(origin + ownHref);
        expect(
          await memberPage
            .locator('[data-employee-id]')
            .getAttribute('data-employee-id'),
        ).toBe(ownSelection.employeeInstanceId);

        // The real portal gate preserves stale markers when there is no cookie.
        // Both login clients must still open the authorized workbench selector.
        for (const useFallback of [false, true]) {
          await memberContext.clearCookies();
          fallbackLogin = useFallback;
          const stale = entry + '?' + ownQuery + '&openError=denied';
          const proxyResponse = portalGate(
            new NextRequest('https://allrice.bplabs.xyz' + stale, {
              headers: { host: 'allrice.bplabs.xyz' },
            }),
          );
          const proxyLogin = new URL(proxyResponse!.headers.get('location')!);
          expect(proxyLogin.searchParams.get('next')).toBe(stale);
          await memberPage.goto(
            origin + proxyLogin.pathname + proxyLogin.search,
          );
          await signInAs(username);
          await memberPage.waitForURL(origin + ownHref);
        }
        expect(memberErrors).toEqual([]);
      } finally {
        await memberContext.close();
      }
    }, 90_000);
  },
);
