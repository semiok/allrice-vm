import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from '../../../../worker/node_modules/playwright-core/index.js';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;

suite('A4 queue display with the real hook and native button', () => {
  let server: Server;
  let browser: Browser;
  let origin: string;

  beforeAll(async () => {
    const require = createRequire(import.meta.url);
    const { build } = createRequire(require.resolve('tsx'))('esbuild');
    const result = await build({
      entryPoints: ['apps/web/test/native-task-queue-page.tsx'],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      outdir: '/fixture',
      jsx: 'automatic',
      loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
      define: { 'process.env.NODE_ENV': '"development"' },
    });
    const assets = new Map<string, Uint8Array>(
      result.outputFiles.map((file: { path: string; contents: Uint8Array }) => [
        file.path.slice(file.path.lastIndexOf('/')),
        file.contents,
      ]),
    );
    server = createServer((request, response) => {
      const path = new URL(request.url!, origin).pathname;
      const asset = assets.get(path);
      if (asset) {
        response.setHeader(
          'Content-Type',
          path.endsWith('.css') ? 'text/css' : 'text/javascript',
        );
        response.end(asset);
        return;
      }
      response.setHeader('Content-Type', 'text/html');
      response.end(
        '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/native-task-queue-page.css"><div id="root"></div><script type="module" src="/native-task-queue-page.js"></script>',
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const { chromium } = createRequire(
      new URL('../../../../worker/package.json', import.meta.url),
    )('playwright-core');
    browser = await chromium.launch({
      headless: true,
      executablePath:
        process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
        (process.platform === 'darwin'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : chromium.executablePath()),
    });
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    if (server)
      await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  for (const width of [1440, 390])
    for (const theme of ['light', 'dark']) {
      it(`cancels the queued task at ${width}px in ${theme}`, async () => {
        const page = await browser.newPage({
          viewport: { width, height: 800 },
        });
        const ids = {
          thread: randomUUID(),
          login: randomUUID(),
          viewer: randomUUID(),
          other: randomUUID(),
          organization: randomUUID(),
        };
        const id = randomUUID();
        let queued = true;
        let cancellations = 0;
        let respond!: () => void;
        const joined = new Promise<void>((resolve) => {
          respond = resolve;
        });
        try {
          await page.route('**/api/v1/me/native-task-queue*', async (route) => {
            const request = route.request();
            const url = new URL(request.url());
            if (
              request.headers()['x-allrice-expected-viewer-id'] !== ids.viewer
            ) {
              await route.fulfill({
                status: 409,
                json: { error: { code: 'identity_changed' } },
              });
              return;
            }
            expect(request.headers()['x-allrice-expected-session-id']).toBe(
              ids.login,
            );
            if (request.method() === 'DELETE') {
              expect(url.searchParams.get('id')).toBe(id);
              cancellations++;
              await joined;
              queued = false;
              await route.fulfill({ json: { outcome: 'cancelled' } });
              return;
            }
            expect(url.searchParams.get('threadId')).toBe(ids.thread);
            await route.fulfill({
              json: {
                activeLimit: 4,
                nextCursor: null,
                tasks: queued
                  ? [
                      {
                        id,
                        workspaceId: randomUUID(),
                        employeeInstanceId: randomUUID(),
                        threadId: ids.thread,
                        source: 'prompt',
                        state: 'queued',
                        enqueuedAt: '2026-11-30T00:00:00.000Z',
                      },
                    ]
                  : [],
              },
            });
          });
          await page.goto(
            origin + '/?' + new URLSearchParams({ ...ids, theme }),
          );
          const queue = page.locator('[aria-label="任务队列"]');
          await queue.getByText('排队中', { exact: true }).waitFor();
          const cancel = queue.getByRole('button', {
            name: '取消',
            exact: true,
          });
          await cancel.focus();
          await page.keyboard.press('Enter');
          const cancelling = queue.getByRole('button', {
            name: '正在取消…',
            exact: true,
          });
          await cancelling.waitFor();
          expect(await cancelling.isDisabled()).toBe(true);
          respond();
          await queue.waitFor({ state: 'detached' });
          expect(cancellations).toBe(1);

          // Change scope while the component is mounted. A response for the
          // new cookie/scope must never expose the previous viewer's tasks.
          await page.getByRole('button', { name: '切换测试账号' }).click();
          await queue
            .getByRole('alert')
            .getByText('登录或权限已变化，请刷新工作台。')
            .waitFor();
          expect(await queue.getByText('排队中', { exact: true }).count()).toBe(
            0,
          );
        } finally {
          respond();
          await page.close();
        }
      });
    }
  it('keeps an uncertain cancellation visible through a failed and recovered read', async () => {
    const page = await browser.newPage();
    await page.clock.install();
    const ids = {
      thread: randomUUID(),
      login: randomUUID(),
      viewer: randomUUID(),
      organization: randomUUID(),
    };
    const task = {
      id: randomUUID(),
      workspaceId: randomUUID(),
      employeeInstanceId: randomUUID(),
      threadId: ids.thread,
      source: 'prompt',
      state: 'queued',
      enqueuedAt: '2026-11-30T00:00:00.000Z',
    };
    let readState = 'queued';
    try {
      await page.route('**/api/v1/me/native-task-queue*', (route) => {
        if (route.request().method() === 'DELETE') {
          readState = 'failed';
          return route.fulfill({ status: 503, json: {} });
        }
        if (readState === 'failed')
          return route.fulfill({ status: 503, json: {} });
        return route.fulfill({
          json: {
            activeLimit: 4,
            tasks: readState === 'queued' ? [task] : [],
            nextCursor: null,
          },
        });
      });
      await page.goto(origin + '/?' + new URLSearchParams(ids));
      const queue = page.getByRole('group', { name: '任务队列' });
      const failedRead = page.waitForResponse(
        (response) =>
          response.url().includes('/native-task-queue') &&
          response.request().method() === 'GET' &&
          response.status() === 503,
      );
      await queue.getByRole('button', { name: '取消', exact: true }).click();
      await failedRead;
      const uncertain = queue
        .getByRole('alert')
        .getByText('暂时无法确认任务是否取消。');
      await uncertain.waitFor();
      await queue.getByRole('button', { name: '重试' }).waitFor();
      readState = 'empty';
      await queue.getByRole('button', { name: '重试' }).click();
      await queue.getByRole('list').waitFor({ state: 'detached' });
      expect(await uncertain.isVisible()).toBe(true);
    } finally {
      await page.close();
    }
  });

  it.each([403, 404])(
    'discards older paginated results after DELETE discovers revocation (%i)',
    async (status) => {
      const page = await browser.newPage();
      const ids = {
        thread: randomUUID(),
        login: randomUUID(),
        viewer: randomUUID(),
        other: randomUUID(),
        organization: randomUUID(),
      };
      const task = {
        id: randomUUID(),
        workspaceId: randomUUID(),
        employeeInstanceId: randomUUID(),
        threadId: ids.thread,
        source: 'prompt',
        state: 'queued',
        enqueuedAt: '2026-11-30T00:00:00.000Z',
      };
      const second = { ...task, id: randomUUID(), source: 'schedule' };
      let hold = false;
      let denied = false;
      let release!: () => void;
      let seen!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const received = new Promise<void>((resolve) => {
        seen = resolve;
      });
      try {
        await page.route('**/api/v1/me/native-task-queue*', async (route) => {
          const request = route.request();
          const after = new URL(request.url()).searchParams.get('after');
          expect(request.headers()['x-allrice-expected-organization-id']).toBe(
            ids.organization,
          );
          expect(request.headers()['x-allrice-expected-workspace-id']).toBe('');
          if (request.method() === 'DELETE') {
            expect(new URL(request.url()).searchParams.get('id')).toBe(
              second.id,
            );
            denied = true;
            await route.fulfill({
              status,
              json: {
                error: { code: status === 403 ? 'forbidden' : 'not_found' },
              },
            });
            return;
          }
          if (hold) {
            hold = false;
            seen();
            await held;
          } else if (denied) {
            await route.fulfill({ status: 503, json: {} });
            return;
          }
          await route.fulfill({
            json: {
              activeLimit: 4,
              tasks: after ? [second] : [task],
              nextCursor: after ? null : '100',
            },
          });
        });
        await page.goto(origin + '/?' + new URLSearchParams(ids));
        const queue = page.locator('[aria-label="任务队列"]');
        await queue.getByRole('button', { name: '加载更多任务' }).click();
        await queue.getByText('自动化任务排队中', { exact: true }).waitFor();
        hold = true;
        await page.evaluate(() =>
          document.dispatchEvent(new Event('visibilitychange')),
        );
        await received;
        await queue
          .getByRole('listitem')
          .filter({ hasText: '自动化任务排队中' })
          .getByRole('button', { name: '取消', exact: true })
          .click();
        const removed = queue.getByText('自动化任务排队中', { exact: true });
        await removed.waitFor({ state: 'detached' });
        if (status === 403)
          await queue
            .getByRole('alert')
            .getByText('登录或权限已变化，请刷新工作台。')
            .waitFor();
        const stale = page.waitForResponse(
          (response) =>
            response.request().method() === 'GET' &&
            response.url().includes('/native-task-queue'),
        );
        release();
        await (await stale).finished();
        if (status === 404)
          await queue
            .getByRole('status')
            .getByText('任务队列读取失败')
            .waitFor();
        else
          expect(
            await queue.getByRole('button', { name: '重试' }).count(),
          ).toBe(0);
        expect(await removed.count()).toBe(0);
        expect(await queue.getByRole('listitem').count()).toBe(
          status === 403 ? 0 : 1,
        );
      } finally {
        release();
        await page.close();
      }
    },
    30_000,
  );
});
