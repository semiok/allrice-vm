import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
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
        '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/native-task-queue-page.css"><style>body{margin:0;padding:16px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);}</style><div id="root"></div><script type="module" src="/native-task-queue-page.js"></script>',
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
  it.each([
    [1440, 'light'],
    [1440, 'dark'],
    [390, 'light'],
    [390, 'dark'],
  ] as const)(
    'lets the user skip the uncertain head at %ipx in %s',
    async (width, theme) => {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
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
        state: 'uncertain',
        enqueuedAt: '2026-12-07T00:00:00.000Z',
      };
      const next = { ...task, id: randomUUID(), state: 'queued' };
      let requests = 0;
      let skipped = false;
      let reply!: () => void;
      const held = new Promise<void>((resolve) => {
        reply = resolve;
      });
      try {
        await page.route('**/api/v1/me/native-task-queue*', async (route) => {
          const request = route.request();
          const params = new URL(request.url()).searchParams;
          expect(params.get('threadId')).toBe(ids.thread);
          if (request.method() === 'POST') {
            expect(params.get('id')).toBe(task.id);
            expect(request.headers()['x-allrice-expected-session-id']).toBe(
              ids.login,
            );
            requests++;
            await held;
            skipped = true;
            await route.fulfill({
              status: 202,
              json: { outcome: 'requested' },
            });
            return;
          }
          expect(request.method()).toBe('GET');
          const confirmation = params.get('skipTaskId');
          if (confirmation) expect(confirmation).toBe(task.id);
          await route.fulfill({
            json: {
              activeLimit: 4,
              tasks: skipped ? [] : [task, next],
              nextCursor: null,
              ...(confirmation && {
                skipOutcome: skipped ? 'settled' : 'pending',
              }),
            },
          });
        });
        await page.goto(origin + '/?' + new URLSearchParams({ ...ids, theme }));
        const queue = page.getByRole('group', { name: '任务队列' });
        const status = queue.getByText('执行结果未确认', { exact: true });
        const skip = queue.getByRole('button', {
          name: '跳过并继续',
          exact: true,
        });
        await status.waitFor();
        const font = await skip.evaluate(
          (element) => getComputedStyle(element).font,
        );
        expect(font).toContain('12px / 18px');
        expect(
          await status.evaluate((element) => getComputedStyle(element).font),
        ).toBe(font);
        await skip.focus();
        await page.keyboard.press('Enter');
        const writing = queue.getByRole('button', {
          name: '正在恢复队列…',
          exact: true,
        });
        await writing.waitFor();
        expect(await writing.isDisabled()).toBe(true);
        expect(
          await queue
            .getByRole('button', { name: '取消', exact: true })
            .isDisabled(),
        ).toBe(true);
        await page.keyboard.press('Enter');
        reply();
        await queue.getByText('队列已恢复，后续消息会继续处理。').waitFor();
        await queue.getByRole('list').waitFor({ state: 'detached' });
        expect(requests).toBe(1);
      } finally {
        reply();
        await page.close();
      }
    },
  );

  it('clears the pending skip on a withdrawn Session without reporting recovery', async () => {
    const page = await browser.newPage();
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
      state: 'uncertain',
      enqueuedAt: '2026-12-07T00:00:00.000Z',
    };
    try {
      await page.route('**/api/v1/me/native-task-queue*', async (route) => {
        if (route.request().method() === 'POST') {
          await route.fulfill({ status: 202, json: { outcome: 'requested' } });
          return;
        }
        const target = new URL(route.request().url()).searchParams.get(
          'skipTaskId',
        );
        const schedule = { ...task, id: randomUUID(), source: 'schedule' };
        await route.fulfill({
          json: {
            activeLimit: 4,
            tasks: target ? [] : [task, schedule],
            nextCursor: null,
            ...(target && { skipOutcome: 'withdrawn' }),
          },
        });
      });
      await page.goto(origin + '/?' + new URLSearchParams(ids));
      const queue = page.getByRole('group', { name: '任务队列' });
      await queue
        .getByRole('button', { name: '跳过并继续', exact: true })
        .click();
      await queue
        .getByRole('alert')
        .getByText('登录或权限已变化，请刷新工作台。')
        .waitFor();
      expect(
        await queue.getByText('队列已恢复', { exact: false }).count(),
      ).toBe(0);
      expect(await queue.getByRole('list').count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it.each([403, 404])(
    'clears the queue after a denied skip (%i)',
    async (status) => {
      const page = await browser.newPage();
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
        state: 'uncertain',
        enqueuedAt: '2026-12-07T00:00:00.000Z',
      };
      try {
        await page.route('**/api/v1/me/native-task-queue*', (route) =>
          route.request().method() === 'POST'
            ? route.fulfill({ status, json: {} })
            : route.fulfill({
                json: { activeLimit: 4, tasks: [task], nextCursor: null },
              }),
        );
        await page.goto(origin + '/?' + new URLSearchParams(ids));
        const queue = page.getByRole('group', { name: '任务队列' });
        await queue.getByRole('button', { name: '跳过并继续' }).click();
        await queue
          .getByRole('alert')
          .getByText('登录或权限已变化，请刷新工作台。')
          .waitFor();
        expect(await queue.getByRole('list').count()).toBe(0);
      } finally {
        await page.close();
      }
    },
  );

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

  for (const width of [1440, 390])
    for (const theme of ['light', 'dark']) {
      it(`edits a pure-text queued prompt inline, restores focus, and fits ${width}px in ${theme}`, async () => {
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
        const editableId = randomUUID();
        const attachmentId = randomUUID();
        const scheduleId = randomUUID();
        let currentText =
          '请先汇总本月华东区客户续费数据与异常波动明细，并输出带结论的 Markdown 表格';
        let patches = 0;
        let finishPatch!: () => void;
        const heldPatch = new Promise<void>((resolve) => {
          finishPatch = resolve;
        });
        const screenshotDir = process.env.ALLRICE_QUEUE_SCREENSHOT_DIR;
        try {
          await page.route('**/api/v1/me/native-task-queue*', async (route) => {
            const request = route.request();
            const url = new URL(request.url());
            if (request.method() === 'PATCH') {
              expect(url.searchParams.get('id')).toBe(editableId);
              expect(request.headers()['x-allrice-expected-session-id']).toBe(
                ids.login,
              );
              const payload = request.postDataJSON() as { text: string };
              patches++;
              await heldPatch;
              currentText = payload.text;
              await route.fulfill({ json: { outcome: 'edited' } });
              return;
            }
            expect(request.method()).toBe('GET');
            await route.fulfill({
              json: {
                activeLimit: 4,
                nextCursor: null,
                tasks: [
                  {
                    id: editableId,
                    workspaceId: randomUUID(),
                    employeeInstanceId: randomUUID(),
                    threadId: ids.thread,
                    source: 'prompt',
                    state: 'queued',
                    enqueuedAt: '2026-12-08T00:00:00.000Z',
                    editableText: currentText,
                  },
                  {
                    id: attachmentId,
                    workspaceId: randomUUID(),
                    employeeInstanceId: randomUUID(),
                    threadId: ids.thread,
                    source: 'prompt',
                    state: 'queued',
                    enqueuedAt: '2026-12-08T00:01:00.000Z',
                  },
                  {
                    id: scheduleId,
                    workspaceId: randomUUID(),
                    employeeInstanceId: randomUUID(),
                    threadId: ids.thread,
                    source: 'schedule',
                    state: 'queued',
                    enqueuedAt: '2026-12-08T00:02:00.000Z',
                  },
                ],
              },
            });
          });
          await page.goto(
            origin + '/?' + new URLSearchParams({ ...ids, theme }),
          );
          const queue = page.getByRole('group', { name: '任务队列' });
          await queue.getByText(currentText, { exact: true }).waitFor();

          // Only the pure-text prompt exposes an Edit button; attachment & schedule rows do not.
          expect(
            await queue
              .getByRole('button', { name: '编辑', exact: true })
              .count(),
          ).toBe(1);
          expect(
            await queue
              .getByRole('button', { name: '取消', exact: true })
              .count(),
          ).toBe(3);

          // Verify no horizontal overflow at both 1440px and 390px.
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(width);
          if (screenshotDir) {
            await mkdir(screenshotDir, { recursive: true });
            await page.evaluate(() => document.fonts.ready);
            await page.screenshot({
              path: join(screenshotDir, `queue-preview-${width}-${theme}.png`),
              animations: 'disabled',
            });
          }

          // Enter edit mode, cancel via Escape, verify focus returns and 0 PATCHes sent.
          const editButton = queue.getByRole('button', {
            name: '编辑',
            exact: true,
          });
          await editButton.click();
          const editor = queue.getByRole('textbox', {
            name: '编辑排队消息',
            exact: true,
          });
          await editor.waitFor();
          expect(await editor.inputValue()).toBe(currentText);
          await page.keyboard.press('Escape');
          await editor.waitFor({ state: 'detached' });
          expect(patches).toBe(0);
          expect(
            await editButton.evaluate(
              (node) => document.activeElement === node,
            ),
          ).toBe(true);

          // Open edit mode again, verify blank text disables Save, then edit & save.
          await editButton.click();
          await editor.waitFor();
          if (screenshotDir) {
            await page.screenshot({
              path: join(screenshotDir, `queue-editing-${width}-${theme}.png`),
              animations: 'disabled',
            });
          }
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(width);

          const saveButton = queue.getByRole('button', {
            name: '保存',
            exact: true,
          });
          await editor.fill('   ');
          expect(await saveButton.isDisabled()).toBe(true);

          const updated = '改为汇总华南区续费数据\n并附前三客户名单';
          await editor.fill(updated);
          expect(await saveButton.isDisabled()).toBe(false);
          await saveButton.click();
          const saving = queue.getByRole('button', {
            name: '正在保存…',
            exact: true,
          });
          await saving.waitFor();
          expect(await saving.isDisabled()).toBe(true);
          finishPatch();
          await editor.waitFor({ state: 'detached' });
          await queue.getByText(updated, { exact: true }).waitFor();
          expect(patches).toBe(1);
          expect(
            await queue
              .getByRole('button', { name: '编辑', exact: true })
              .evaluate((node) => document.activeElement === node),
          ).toBe(true);
          if (screenshotDir) {
            await page.screenshot({
              path: join(screenshotDir, `queue-saved-${width}-${theme}.png`),
              animations: 'disabled',
            });
          }
        } finally {
          finishPatch();
          await page.close();
        }
      });
    }

  it('handles already_started, 503 failure draft preservation, and 403 revocation during inline edit', async () => {
    const page = await browser.newPage({
      viewport: { width: 390, height: 800 },
    });
    const ids = {
      thread: randomUUID(),
      login: randomUUID(),
      viewer: randomUUID(),
      organization: randomUUID(),
    };
    const taskId = randomUUID();
    let mode: 'fail503' | 'started' | 'forbidden' = 'fail503';
    try {
      await page.route('**/api/v1/me/native-task-queue*', async (route) => {
        const request = route.request();
        if (request.method() === 'PATCH') {
          if (mode === 'fail503')
            return route.fulfill({ status: 503, json: {} });
          if (mode === 'started')
            return route.fulfill({ json: { outcome: 'already_started' } });
          return route.fulfill({
            status: 403,
            json: { error: { code: 'forbidden' } },
          });
        }
        return route.fulfill({
          json: {
            activeLimit: 4,
            nextCursor: null,
            tasks: [
              {
                id: taskId,
                workspaceId: randomUUID(),
                employeeInstanceId: randomUUID(),
                threadId: ids.thread,
                source: 'prompt',
                state: 'queued',
                enqueuedAt: '2026-12-08T00:00:00.000Z',
                editableText: '原排队消息',
              },
            ],
          },
        });
      });
      await page.goto(
        origin + '/?' + new URLSearchParams({ ...ids, theme: 'light' }),
      );
      const queue = page.getByRole('group', { name: '任务队列' });
      await queue.getByRole('button', { name: '编辑', exact: true }).click();
      const editor = queue.getByRole('textbox', {
        name: '编辑排队消息',
        exact: true,
      });
      await editor.fill('未保存草稿');
      await queue.getByRole('button', { name: '保存', exact: true }).click();
      await queue
        .getByRole('alert')
        .getByText('暂时无法确认修改是否保存，请重试。')
        .waitFor();
      // Draft stays open and intact on transient error.
      expect(await editor.isVisible()).toBe(true);
      expect(await editor.inputValue()).toBe('未保存草稿');

      mode = 'started';
      await queue.getByRole('button', { name: '保存', exact: true }).click();
      await queue
        .getByRole('alert')
        .getByText('任务已开始，无法编辑。')
        .waitFor();
      await editor.waitFor({ state: 'detached' });

      mode = 'forbidden';
      await queue.getByRole('button', { name: '编辑', exact: true }).click();
      await editor.fill('撤权测试');
      await queue.getByRole('button', { name: '保存', exact: true }).click();
      await queue
        .getByRole('alert')
        .getByText('登录或权限已变化，请刷新工作台。')
        .waitFor();
      expect(await queue.getByRole('list').count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('keeps editor locked until post-PATCH GET refresh completes and clears stale rows when post-PATCH GET fails', async () => {
    const page = await browser.newPage({
      viewport: { width: 390, height: 800 },
    });
    const ids = {
      thread: randomUUID(),
      login: randomUUID(),
      viewer: randomUUID(),
      organization: randomUUID(),
    };
    const firstId = randomUUID();
    const secondId = randomUUID();
    let patchCount = 0;
    let holdNextGet = false;
    let failGet503 = false;
    let releaseGet!: () => void;
    let getReached!: () => void;
    const getHeld = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    const getSeen = new Promise<void>((resolve) => {
      getReached = resolve;
    });
    let patchOutcome: 'edited' | 'already_started' | 'not_editable' = 'edited';
    let firstText = '初始第一条';
    const secondText = '初始第二条';
    try {
      await page.route('**/api/v1/me/native-task-queue*', async (route) => {
        const request = route.request();
        if (request.method() === 'PATCH') {
          patchCount += 1;
          if (patchOutcome === 'edited') {
            firstText = (request.postDataJSON() as { text: string }).text;
            holdNextGet = true;
          } else {
            failGet503 = true;
          }
          await route.fulfill({ json: { outcome: patchOutcome } });
          return;
        }
        if (holdNextGet) {
          holdNextGet = false;
          getReached();
          await getHeld;
        }
        if (failGet503) {
          await route.fulfill({ status: 503, json: {} });
          return;
        }
        await route.fulfill({
          json: {
            activeLimit: 4,
            nextCursor: null,
            tasks: [
              {
                id: firstId,
                workspaceId: randomUUID(),
                employeeInstanceId: randomUUID(),
                threadId: ids.thread,
                source: 'prompt',
                state: 'queued',
                enqueuedAt: '2026-12-08T00:00:00.000Z',
                editableText: firstText,
              },
              {
                id: secondId,
                workspaceId: randomUUID(),
                employeeInstanceId: randomUUID(),
                threadId: ids.thread,
                source: 'prompt',
                state: 'queued',
                enqueuedAt: '2026-12-08T00:00:01.000Z',
                editableText: secondText,
              },
            ],
          },
        });
      });
      await page.goto(
        origin + '/?' + new URLSearchParams({ ...ids, theme: 'light' }),
      );
      const queue = page.getByRole('group', { name: '任务队列' });
      const firstRow = queue
        .getByRole('listitem')
        .filter({ hasText: '初始第一条' });
      await firstRow.getByRole('button', { name: '编辑', exact: true }).click();
      const editor = queue.getByRole('textbox', {
        name: '编辑排队消息',
        exact: true,
      });
      await editor.fill('保存中防重发');
      await queue.getByRole('button', { name: '保存', exact: true }).click();

      // Wait until PATCH settled and post-PATCH GET refresh is held in flight.
      await getSeen;
      const saving = queue.getByRole('button', {
        name: '正在保存…',
        exact: true,
      });
      expect(await saving.isDisabled()).toBe(true);
      expect(
        await queue
          .getByRole('button', { name: '取消编辑', exact: true })
          .isDisabled(),
      ).toBe(true);
      await editor.focus();
      await editor.pressSequentially('额外输入');
      await editor.press('Enter');
      await editor.press('Escape');
      expect(await editor.isVisible()).toBe(true);
      expect(await editor.inputValue()).toBe('保存中防重发');
      expect(patchCount).toBe(1);

      // Releasing post-PATCH GET closes editor and restores focus without double PATCH.
      releaseGet();
      await editor.waitFor({ state: 'detached' });
      expect(patchCount).toBe(1);
      await queue.getByText('保存中防重发', { exact: true }).waitFor();

      // already_started + 503 refresh optimistically removes the stale queued row.
      patchOutcome = 'already_started';
      await queue
        .getByRole('listitem')
        .filter({ hasText: '保存中防重发' })
        .getByRole('button', { name: '编辑', exact: true })
        .click();
      await editor.fill('已开始编辑');
      await queue.getByRole('button', { name: '保存', exact: true }).click();
      await queue
        .getByRole('alert')
        .getByText('任务已开始，无法编辑。')
        .waitFor();
      await editor.waitFor({ state: 'detached' });
      expect(
        await queue
          .getByRole('listitem')
          .filter({ hasText: '保存中防重发' })
          .count(),
      ).toBe(0);

      // not_editable + 503 refresh clears editableText immediately so stale edit button disappears.
      patchOutcome = 'not_editable';
      const secondRow = queue
        .getByRole('listitem')
        .filter({ hasText: '初始第二条' });
      await secondRow
        .getByRole('button', { name: '编辑', exact: true })
        .click();
      await editor.fill('不可编辑更新');
      await queue.getByRole('button', { name: '保存', exact: true }).click();
      await queue
        .getByRole('alert')
        .getByText('这条排队消息不支持编辑。')
        .waitFor();
      await editor.waitFor({ state: 'detached' });
      expect(
        await queue.getByRole('button', { name: '编辑', exact: true }).count(),
      ).toBe(0);
      expect(
        await queue.getByRole('button', { name: '取消', exact: true }).count(),
      ).toBe(1);
    } finally {
      releaseGet();
      await page.close();
    }
  });

  it('supports Shift+Enter newline + Enter save, preserves draft on 400 invalid_text, and alerts on thread-scoped 404', async () => {
    const page = await browser.newPage({
      viewport: { width: 390, height: 800 },
    });
    const ids = {
      thread: randomUUID(),
      login: randomUUID(),
      viewer: randomUUID(),
      organization: randomUUID(),
    };
    const taskId = randomUUID();
    let patchMode: 'invalid' | 'invalid_then_running' | 'ok' | 'not_found' =
      'invalid';
    let currentText = '键盘测试初始文案';
    let taskState: 'queued' | 'running' = 'queued';
    const receivedPatchTexts: string[] = [];
    try {
      await page.route('**/api/v1/me/native-task-queue*', async (route) => {
        const request = route.request();
        if (request.method() === 'PATCH') {
          const body = request.postDataJSON() as { text: string };
          receivedPatchTexts.push(body.text);
          if (patchMode === 'invalid' || patchMode === 'invalid_then_running') {
            if (patchMode === 'invalid_then_running') taskState = 'running';
            await route.fulfill({
              status: 400,
              json: {
                error: {
                  code: 'invalid_text',
                  field: 'text',
                  maxBytes: 512 * 1024,
                },
              },
            });
            return;
          }
          if (patchMode === 'not_found') {
            await route.fulfill({
              status: 404,
              json: { error: { code: 'not_found' } },
            });
            return;
          }
          currentText = body.text;
          await route.fulfill({ json: { outcome: 'edited' } });
          return;
        }
        await route.fulfill({
          json: {
            activeLimit: 4,
            nextCursor: null,
            tasks:
              patchMode === 'not_found'
                ? []
                : [
                    {
                      id: taskId,
                      workspaceId: randomUUID(),
                      employeeInstanceId: randomUUID(),
                      threadId: ids.thread,
                      source: 'prompt',
                      state: taskState,
                      enqueuedAt: '2026-12-08T00:00:00.000Z',
                      ...(taskState === 'queued'
                        ? { editableText: currentText }
                        : {}),
                    },
                  ],
          },
        });
      });
      await page.goto(
        origin + '/?' + new URLSearchParams({ ...ids, theme: 'light' }),
      );
      const queue = page.getByRole('group', { name: '任务队列' });
      await queue.getByRole('button', { name: '编辑', exact: true }).click();
      const editor = queue.getByRole('textbox', {
        name: '编辑排队消息',
        exact: true,
      });
      // Shift+Enter inserts newline without submitting; plain Enter submits.
      await editor.fill('第一行');
      await editor.press('Shift+Enter');
      await editor.type('第二行');
      expect(receivedPatchTexts).toEqual([]);
      expect(await editor.inputValue()).toBe('第一行\n第二行');

      // 400 invalid_text shows alert and preserves draft intact.
      await editor.press('Enter');
      await queue
        .getByRole('alert')
        .getByText('请输入非空且符合长度限制的排队消息内容。')
        .waitFor();
      expect(await editor.isVisible()).toBe(true);
      expect(await editor.inputValue()).toBe('第一行\n第二行');
      expect(receivedPatchTexts).toEqual(['第一行\n第二行']);

      // Cancelling edit clears the local 400 validation alert so it does not linger.
      await queue
        .getByRole('button', { name: '取消编辑', exact: true })
        .click();
      await editor.waitFor({ state: 'detached' });
      expect(await queue.getByRole('alert').count()).toBe(0);

      // Re-opening edit and pressing plain Enter succeeds once server accepts.
      await queue.getByRole('button', { name: '编辑', exact: true }).click();
      await editor.fill('第一行');
      await editor.press('Shift+Enter');
      await editor.type('第二行');
      patchMode = 'ok';
      await editor.press('Enter');
      await editor.waitFor({ state: 'detached' });
      await queue.getByText('第一行\n第二行', { exact: true }).waitFor();

      // If target transitions to running (non-empty tasks) after 400 invalid_text,
      // both editor and validation alert must clear automatically.
      await queue.getByRole('button', { name: '编辑', exact: true }).click();
      await editor.fill('领取前非法草稿');
      patchMode = 'invalid_then_running';
      await editor.press('Enter');
      await editor.waitFor({ state: 'detached' });
      await queue.waitFor({ state: 'detached' });
      taskState = 'queued';
      await page.evaluate(() =>
        document.dispatchEvent(new Event('visibilitychange')),
      );
      await queue.getByRole('button', { name: '编辑', exact: true }).waitFor();

      // Thread-scoped 404 clears stale list and alerts instead of silently vanishing.
      patchMode = 'not_found';
      await queue.getByRole('button', { name: '编辑', exact: true }).click();
      await editor.fill('已归档线程修改');
      await editor.press('Enter');
      await queue
        .getByRole('alert')
        .getByText('登录或权限已变化，请刷新工作台。')
        .waitFor();
      await editor.waitFor({ state: 'detached' });
      expect(await queue.getByRole('list').count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it.each([
    [1440, 'light'],
    [1440, 'dark'],
    [390, 'light'],
    [390, 'dark'],
  ] as const)(
    'renders queued items as rounded cards with right-aligned actions and clean edit layout at %ipx in %s',
    async (width, theme) => {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      const ids = {
        thread: randomUUID(),
        login: randomUUID(),
        viewer: randomUUID(),
        organization: randomUUID(),
      };
      const shortTask = {
        id: randomUUID(),
        workspaceId: randomUUID(),
        employeeInstanceId: randomUUID(),
        threadId: ids.thread,
        source: 'prompt',
        state: 'queued',
        enqueuedAt: '2026-12-09T00:00:00.000Z',
        editableText: '短消息',
      };
      const longTask = {
        ...shortTask,
        id: randomUUID(),
        editableText:
          '这是一条很长的排队消息内容用于验证单行省略号截断并且右侧编辑与取消按钮始终右对齐不会挤压换行或撑爆宽屏与移动端窄屏宽度。'.repeat(
            3,
          ),
      };
      try {
        await page.route('**/api/v1/me/native-task-queue*', async (route) => {
          await route.fulfill({
            json: {
              activeLimit: 4,
              nextCursor: null,
              tasks: [shortTask, longTask],
            },
          });
        });
        await page.goto(origin + '/?' + new URLSearchParams({ ...ids, theme }));
        const queue = page.getByRole('group', { name: '任务队列' });
        const items = queue.getByRole('listitem');
        await items.first().waitFor();
        expect(await items.count()).toBe(2);

        const metrics = await items.evaluateAll((nodes) => {
          const bodyBg = getComputedStyle(document.body).backgroundColor;
          return {
            bodyBg,
            pageOverflow:
              document.documentElement.scrollWidth >
              document.documentElement.clientWidth,
            rows: nodes.map((item) => {
              const style = getComputedStyle(item);
              const rect = item.getBoundingClientRect();
              const status = item.querySelector('[role="status"]');
              const preview = status?.nextElementSibling as HTMLElement | null;
              const actions = item.querySelector('button')?.parentElement;
              const statusRect = status?.getBoundingClientRect();
              const previewRect = preview?.getBoundingClientRect();
              const actionsRect = actions?.getBoundingClientRect();
              return {
                backgroundColor: style.backgroundColor,
                borderRadius: style.borderRadius,
                borderTopWidth: style.borderTopWidth,
                paddingTop: Number.parseFloat(style.paddingTop),
                paddingLeft: Number.parseFloat(style.paddingLeft),
                paddingRight: Number.parseFloat(style.paddingRight),
                itemRight: rect.right,
                actionsRight: actionsRect?.right ?? 0,
                actionsLeft: actionsRect?.left ?? 0,
                statusTop: statusRect?.top ?? 0,
                actionsTop: actionsRect?.top ?? 0,
                previewEllipsized: preview
                  ? preview.scrollWidth > preview.clientWidth
                  : false,
                previewRight: previewRect?.right ?? 0,
                overflowX: item.scrollWidth > item.clientWidth + 1,
              };
            }),
          };
        });

        expect(metrics.pageOverflow).toBe(false);
        for (const row of metrics.rows) {
          expect(row.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
          expect(row.backgroundColor).not.toBe(metrics.bodyBg);
          expect(row.borderRadius).toBe('12px');
          expect(row.borderTopWidth).toBe('1px');
          expect(row.paddingTop).toBeGreaterThanOrEqual(8);
          expect(row.paddingLeft).toBeGreaterThanOrEqual(12);
          expect(row.overflowX).toBe(false);
          // Actions align to the right inner edge of the card on the same row.
          expect(
            Math.abs(row.itemRight - row.paddingRight - row.actionsRight),
          ).toBeLessThanOrEqual(2);
          expect(Math.abs(row.statusTop - row.actionsTop)).toBeLessThanOrEqual(
            8,
          );
        }
        // Long message ellipsizes cleanly without pushing buttons out of view.
        expect(metrics.rows[1]!.previewEllipsized).toBe(true);

        // Edit mode must also stay inside the card with zero horizontal overflow.
        await items
          .first()
          .getByRole('button', { name: '编辑', exact: true })
          .click();
        await queue
          .getByRole('textbox', { name: '编辑排队消息', exact: true })
          .waitFor();
        const editOverflow = await page.evaluate(
          () =>
            document.documentElement.scrollWidth >
            document.documentElement.clientWidth,
        );
        expect(editOverflow).toBe(false);
      } finally {
        await page.close();
      }
    },
  );

  it.each(['light', 'dark'] as const)(
    'keeps uncertain, schedule/non-text, load-more, and read-error rows aligned without overflow at 390px in %s',
    async (theme) => {
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 },
      });
      const ids = {
        thread: randomUUID(),
        login: randomUUID(),
        viewer: randomUUID(),
        organization: randomUUID(),
      };
      const base = {
        workspaceId: randomUUID(),
        employeeInstanceId: randomUUID(),
        threadId: ids.thread,
        enqueuedAt: '2026-12-09T00:00:00.000Z',
      };
      let failRead = false;
      try {
        await page.route('**/api/v1/me/native-task-queue*', async (route) => {
          if (failRead) {
            await route.fulfill({
              status: 503,
              json: { error: 'unavailable' },
            });
            return;
          }
          await route.fulfill({
            json: {
              activeLimit: 4,
              nextCursor: '100',
              tasks: [
                {
                  ...base,
                  id: randomUUID(),
                  source: 'prompt',
                  state: 'uncertain',
                },
                {
                  ...base,
                  id: randomUUID(),
                  source: 'schedule',
                  state: 'queued',
                },
                {
                  ...base,
                  id: randomUUID(),
                  source: 'prompt',
                  state: 'queued',
                },
              ],
            },
          });
        });
        await page.goto(origin + '/?' + new URLSearchParams({ ...ids, theme }));
        const queue = page.getByRole('group', { name: '任务队列' });
        const items = queue.getByRole('listitem');
        await items.first().waitFor();
        expect(await items.count()).toBe(3);
        const loadMore = queue.getByRole('button', {
          name: '加载更多任务',
          exact: true,
        });
        await loadMore.waitFor();

        const layout = await items.evaluateAll((nodes) => ({
          pageOverflow:
            document.documentElement.scrollWidth >
            document.documentElement.clientWidth,
          rows: nodes.map((item) => {
            const style = getComputedStyle(item);
            const rect = item.getBoundingClientRect();
            const button = item.querySelector('button');
            const buttonRect = button?.getBoundingClientRect();
            return {
              borderRadius: style.borderRadius,
              paddingRight: Number.parseFloat(style.paddingRight),
              itemRight: rect.right,
              buttonRight: buttonRect?.right ?? 0,
              overflowX: item.scrollWidth > item.clientWidth + 1,
            };
          }),
        }));
        expect(layout.pageOverflow).toBe(false);
        for (const row of layout.rows) {
          expect(row.borderRadius).toBe('12px');
          expect(row.overflowX).toBe(false);
          expect(
            Math.abs(row.itemRight - row.paddingRight - row.buttonRight),
          ).toBeLessThanOrEqual(2);
        }

        // Trigger a read failure on load-more to verify StatusNotice fits 390px.
        failRead = true;
        await loadMore.click();
        await queue.getByText('任务队列读取失败', { exact: true }).waitFor();
        expect(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth >
              document.documentElement.clientWidth,
          ),
        ).toBe(false);
      } finally {
        await page.close();
      }
    },
  );
});
