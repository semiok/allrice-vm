import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type {
  Browser,
  chromium as Chromium,
} from '../../../worker/node_modules/playwright-core/index.js';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
  readAuthenticatedSession,
  revokeSession,
} from '@allrice/database';
import { GET as statistics } from '../api/v1/admin/thread-diagnostics/route';
import { GET as trajectory } from '../api/v1/admin/thread-diagnostics/[id]/route';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import * as client from '../../../../packages/database/src/core/client.ts';
import { createThreadTrajectoryHttp } from '../../../worker/src/thread-diagnostics/http.ts';
import { handleMcpServicesHttpPublication } from '../../server/mcp-services-publication.mjs';

const store = vi.hoisted(() => ({ token: '' }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'fixture_session' ? { value: store.token } : undefined,
  }),
}));
vi.mock('../../lib/identity/session', () => ({
  getRequestContext: (
    request: Request,
    _target: unknown,
    _signal: unknown,
    _reportAccountDisabled: boolean,
    db: ReturnType<typeof client.getDatabase>,
  ) =>
    readAuthenticatedSession(
      request.headers.get('cookie')?.slice('fixture_session='.length) ?? '',
      undefined,
      undefined,
      db,
    ),
  sessionCookieName: () => 'fixture_session',
}));
const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' &&
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

suite(
  'running thread diagnostics browser -> administration API -> isolated PostgreSQL and Worker',
  () => {
    it('waits for statistics, filters, reads an unbound issue, and denies ordinary sessions', async () => {
      const fixture = await createRuntimeFixtureDatabase({
        ownSchemaOnly: true,
      });
      vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
      const diagnostics = client.createDedicatedDatabase(fixture.db, {
        max: 1,
        lockTimeoutMs: 500,
        statementTimeoutMs: 1_500,
      });
      vi.spyOn(client, 'getDiagnosticsDatabase').mockReturnValue(diagnostics);
      const service = new AbortController();
      let entered!: () => void;
      let release!: () => void;
      const reading = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holdWorkerReply = false;
      let workerOffline = false;
      let workerStatus: number | undefined;
      const listPrepared = latch();
      const publishList = latch();
      const sourceStarted = latch();
      const releaseSource = latch();
      let holdSource = false;
      let sourceSignal: AbortSignal | undefined;
      const fetch = globalThis.fetch.bind(globalThis);
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const workerRequest =
          input instanceof URL &&
          input.pathname === '/internal/thread-trajectory';
        if (workerRequest && workerOffline)
          throw new TypeError('fixture worker unavailable');
        const response = await fetch(input, init);
        if (holdWorkerReply && workerRequest) {
          workerStatus = response.status;
          entered();
          await gate;
        }
        return response;
      });
      const serveTrajectory = createThreadTrajectoryHttp(
        async () => ({
          async read(_target, signal) {
            if (holdSource) {
              sourceSignal = signal;
              sourceStarted.resolve();
              await releaseSource.promise;
            }
            return {
              journal: 'available',
              pin: '9'.repeat(64),
              events: [
                {
                  lane: 'input',
                  kind: 'user/message',
                  at: null,
                  durationMs: null,
                  code: null,
                  text: 'retained diagnostic user input\nsecret key: fixture-short',
                },
              ],
            };
          },
        }),
        service.signal,
      );
      const worker = createServer(async (req, res) => {
        if (!(await serveTrajectory(req, res, false))) res.writeHead(404).end();
      });
      const { build } =
        await import('../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture');
      const built = await build({
        entryPoints: ['apps/web/test/thread-diagnostics-page.tsx'],
        bundle: true,
        write: false,
        outdir: '/unused-thread-diagnostics',
        platform: 'browser',
        format: 'iife',
        jsx: 'automatic',
        define: { 'process.env.NODE_ENV': '"development"' },
      });
      const { chromium } = createRequire(resolve('apps/worker/package.json'))(
        'playwright-core',
      ) as { chromium: typeof Chromium };
      let origin: string;
      const requested: string[] = [];
      let org: { id: string; name: string } | undefined;
      const server = createServer(async (req, res) => {
        await handleMcpServicesHttpPublication(req, res, async () => {
          try {
            const url = new URL(req.url!, origin);
            if (url.pathname.startsWith('/api/')) {
              requested.push(url.pathname);
              const request = new Request(url, {
                headers: req.headers as Record<string, string>,
              });
              const detail = url.pathname.split('/')[5];
              const reply =
                url.pathname === '/api/v1/admin/organizations'
                  ? Response.json({
                      organizations: org ? [org] : [],
                      nextCursor: null,
                    })
                  : detail
                    ? await trajectory(request, {
                        params: Promise.resolve({ id: detail }),
                      })
                    : await statistics(request);
              if (req.headers['x-fixture-defer-publication'] === '1') {
                listPrepared.resolve();
                await publishList.promise;
              }
              res.writeHead(reply.status, Object.fromEntries(reply.headers));
              res.end(await reply.text());
            } else if (
              url.pathname === '/app.css' ||
              url.pathname === '/app.js'
            ) {
              const css = url.pathname.endsWith('.css');
              res.setHeader(
                'content-type',
                css ? 'text/css' : 'text/javascript',
              );
              res.end(
                built.outputFiles?.find((f: { path: string }) =>
                  f.path.endsWith(css ? '.css' : '.js'),
                )?.text,
              );
            } else {
              res.setHeader('content-type', 'text/html; charset=utf-8');
              res.end(
                '<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}</style><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script></html>',
              );
            }
          } catch {
            res.writeHead(500).end();
          }
        });
      });
      let browser: Browser | undefined;
      try {
        async function principal(email: string, name: string) {
          return ensureBootstrapPortalPrincipal({
            organizationSlug: 'diagnostic-browser',
            organizationName: '诊断测试组织',
            workspaceSlug: 'default',
            workspaceName: '工作区',
            email,
            displayName: name,
            role: 'member',
          });
        }
        const admin = await principal(
          'diagnostic-browser@example.test',
          'Admin',
        );
        const member = await principal(
          'diagnostic-member@example.test',
          'Member',
        );
        vi.stubEnv(
          'ALLRICE_PLATFORM_ADMIN_EMAILS',
          'diagnostic-browser@example.test',
        );
        const login = await createSession(admin.user.id);
        const context = await authenticateSession(login.token);
        org = { id: context!.organizationId, name: '诊断测试组织' };
        const id = 'b'.repeat(64);
        await fixture.db`
        insert into allrice_thread_diagnostics(id,organization_id,source,occurred_at,category,status,code)
        values (${id},${org.id},'entry','2026-12-25T01:00:00Z','authorization','failed','SESSION_PROOF_EXPIRED')`;
        await new Promise<void>((done) => worker.listen(0, '127.0.0.1', done));
        vi.stubEnv(
          'ALLRICE_WORKER_INTERNAL_URL',
          'http://127.0.0.1:' + (worker.address() as { port: number }).port,
        );
        await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
        origin =
          'http://127.0.0.1:' + (server.address() as { port: number }).port;
        browser = await chromium.launch({
          headless: true,
          executablePath:
            process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
            (process.platform === 'darwin'
              ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
              : chromium.executablePath()),
        });
        for (const width of [1440, 390]) {
          requested.length = 0;
          store.token = login.token;
          const page = await browser.newPage({
            viewport: { width, height: 900 },
          });
          await page
            .context()
            .addCookies([
              { name: 'fixture_session', value: login.token, url: origin },
            ]);
          await page.goto(origin);
          await page.getByText('选择日期区间后点击「统计」。').waitFor();
          await page.getByLabel('开始日期').fill('2026-01-01');
          await page.getByLabel('结束日期').fill('2026-04-01');
          await page.getByRole('button', { name: '统计', exact: true }).click();
          await page.getByText('日期区间最多 90 天。').waitFor();
          await page.getByLabel('开始日期').fill('2026-12-25');
          await page.getByLabel('结束日期').fill('2026-12-25');
          expect(requested).toEqual([]);
          await page.getByRole('button', { name: '统计', exact: true }).click();
          await page.getByRole('table', { name: '问题线程' }).waitFor();
          const oldRange = page.getByText(
            '2026-12-25 至 2026-12-25 · 北京时间',
          );
          await oldRange.waitFor();
          await page.getByLabel('结束日期').fill('2026-12-26');
          await fixture.db.begin(async (tx) => {
            await tx`lock table allrice_thread_diagnostics in access exclusive mode`;
            const failed = page.waitForResponse(
              (response) =>
                response.url().includes('/thread-diagnostics?') &&
                response.url().includes('through=2026-12-26'),
              { timeout: 8_000 },
            );
            await page
              .getByRole('button', { name: '统计', exact: true })
              .click();
            expect((await failed).status()).toBe(503);
          });
          await page
            .getByText('统计暂时无法完成。请点击「统计」重试。')
            .waitFor();
          expect(await oldRange.count()).toBe(0);
          expect(await page.getByLabel('状态').count()).toBe(0);
          await page.getByRole('button', { name: '统计', exact: true }).click();
          await page.getByRole('table', { name: '问题线程' }).waitFor();
          expect(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          ).toBe(true);
          await page.getByLabel('状态').selectOption('recovered');
          await page
            .getByText('这个日期区间和筛选条件下没有问题线程。')
            .waitFor();
          await page.getByLabel('状态').selectOption('failed');
          await page.getByRole('button', { name: '查看轨迹' }).click();
          await page
            .getByText('会话尚未建立。已记录入口失败，当前没有原生轨迹。')
            .waitFor();
          await page.getByRole('button', { name: '返回统计' }).click();
          await expect
            .poll(() =>
              page
                .getByRole('button', { name: '查看轨迹' })
                .evaluate((el) => document.activeElement === el),
            )
            .toBe(true);
          const ordinary = await createSession(member.user.id);
          store.token = ordinary.token;
          const denied = await fetch(
            origin + '/api/v1/admin/thread-diagnostics/' + id,
            {
              headers: { cookie: 'fixture_session=' + ordinary.token },
            },
          );
          expect(denied.status).toBe(403);
          expect(await denied.text()).not.toContain('SESSION_PROOF_EXPIRED');
          await page.close();
        }
        const bound = 'c'.repeat(64);
        const period = (through: string) =>
          fetch(
            origin +
              '/api/v1/admin/thread-diagnostics?from=2026-01-01&through=' +
              through,
            {
              headers: { cookie: 'fixture_session=' + login.token },
            },
          );
        expect((await period('2026-03-31')).status).toBe(200);
        expect((await period('2026-04-01')).status).toBe(400);
        const listLogin = await createSession(admin.user.id);
        const deferredList = fetch(
          origin +
            '/api/v1/admin/thread-diagnostics?from=2026-12-25&through=2026-12-25',
          {
            headers: {
              cookie: 'fixture_session=' + listLogin.token,
              'x-fixture-defer-publication': '1',
            },
            signal: AbortSignal.timeout(8_000),
          },
        );
        await Promise.race([
          listPrepared.promise,
          deferredList.then(() => {
            throw Error('Statistics must wait for HTTP publication');
          }),
        ]);
        await revokeSession(listLogin.token);
        publishList.resolve();
        const revokedList = await deferredList;
        expect(revokedList.status).toBe(403);
        expect(await revokedList.text()).not.toContain('SESSION_PROOF_EXPIRED');
        await fixture.db`
          insert into allrice_thread_diagnostics(
            id, organization_id, workspace_id, person_id, thread_id,
            source, occurred_at, category, status, code
          ) values (
            ${bound}, ${org.id}, ${admin.workspaceId}, ${admin.user.id}, gen_random_uuid(),
            'model','2026-12-25T01:00:00Z','external','failed','PROVIDER_FAILED'
          )`;
        store.token = login.token;
        workerOffline = true;
        const offline = await fetch(
          origin + '/api/v1/admin/thread-diagnostics/' + bound,
          { headers: { cookie: 'fixture_session=' + login.token } },
        );
        expect(offline.status).toBe(503);
        expect(offline.headers.get('cache-control')).toBe('private, no-store');
        workerOffline = false;
        holdWorkerReply = true;
        const response = globalThis.fetch(
          origin + '/api/v1/admin/thread-diagnostics/' + bound,
          {
            headers: { cookie: 'fixture_session=' + login.token },
          },
        );
        await Promise.race([
          reading,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(Error('Worker read did not start')),
              8_000,
            ).unref(),
          ),
        ]);
        expect(workerStatus).toBe(200);
        await revokeSession(login.token);
        release();
        const revoked = await response;
        expect(revoked.status).toBe(403);
        expect(await revoked.text()).not.toContain(
          'retained diagnostic user input',
        );
        const workerLogin = await createSession(admin.user.id);
        const workerReport = () =>
          fetch(
            'http://127.0.0.1:' +
              (worker.address() as { port: number }).port +
              '/internal/thread-trajectory',
            {
              headers: {
                authorization: 'Bearer ' + workerLogin.token,
                'x-allrice-thread-diagnostic': bound,
              },
              signal: AbortSignal.timeout(8_000),
            },
          );
        await fixture.db.begin(async (tx) => {
          await tx`lock table allrice_sessions in access exclusive mode`;
          expect((await workerReport()).status).toBe(503);
        });
        const available = await workerReport();
        expect(available.status).toBe(200);
        const body = await available.text();
        expect(body).toContain('retained diagnostic user input');
        expect(body).not.toContain('fixture-short');

        holdSource = true;
        const draining = workerReport();
        await Promise.race([
          sourceStarted.promise,
          draining.then(() => {
            throw Error('Worker returned before the source was released');
          }),
        ]);
        let joined = false;
        const closed = serveTrajectory.close().then(() => {
          joined = true;
        });
        await Promise.resolve();
        expect(sourceSignal?.aborted).toBe(true);
        expect(joined).toBe(false);
        releaseSource.resolve();
        await closed;
        expect((await draining).status).toBe(503);
      } finally {
        release();
        publishList.resolve();
        releaseSource.resolve();
        service.abort();
        await serveTrajectory.close();
        await browser?.close();
        for (const listener of [server, worker])
          if (listener.listening)
            await new Promise<void>((done) => listener.close(() => done()));
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        await diagnostics.end({ timeout: 0 });
        await fixture.close();
      }
    }, 180_000);
  },
);
