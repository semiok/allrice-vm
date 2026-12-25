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

const SAMPLE_TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC';

suite(
  'A4 1:1 native QueueDock with real hook, 0ms pending echo, and steer',
  () => {
    let server: Server;
    let browser: Browser;
    let origin: string;

    beforeAll(async () => {
      const { build } =
        await import('../../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture');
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
        result.outputFiles.map(
          (file: { path: string; contents: Uint8Array }) => [
            file.path.slice(file.path.lastIndexOf('/')),
            file.contents,
          ],
        ),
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
          '<!doctype html><html lang="zh-CN" data-platform="darwin"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/native-task-queue-page.css"><style>body{margin:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);}</style><div id="root"></div><script type="module" src="/native-task-queue-page.js"></script></html>',
        );
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      origin =
        'http://127.0.0.1:' + (server.address() as { port: number }).port;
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

    for (const [width, theme] of [
      [1440, 'light'],
      [390, 'dark'],
    ] as const) {
      it(
        'hides the active composer row until native acceptance at ' +
          width +
          'px',
        async () => {
          const page = await browser.newPage({
            viewport: { width, height: 844 },
          });
          const sessionId = 'fixture-session';
          const ids = {
            thread: randomUUID(),
            login: randomUUID(),
            viewer: randomUUID(),
            organization: randomUUID(),
            account: randomUUID(),
            session: sessionId,
            theme,
            running: '1',
          };
          const requestId = 'waiting-for-host';
          const text = '请附上季度数据与来源';
          const task = {
            id: randomUUID(),
            workspaceId: randomUUID(),
            employeeInstanceId: randomUUID(),
            threadId: ids.thread,
            source: 'prompt',
            state: 'queued',
            enqueuedAt: '2026-12-10T00:00:00.000Z',
            requestId,
            previewText: text,
            editableText: text,
            attachments: [{ kind: 'file', name: 'quarterly.csv', bytes: 172 }],
          };
          const olderText = '已经受理的第一条追问';
          const older = {
            ...task,
            id: randomUUID(),
            requestId: 'already-accepted',
            previewText: olderText,
            editableText: olderText,
            enqueuedAt: '2026-12-09T23:59:00.000Z',
            attachments: [],
          };
          let tasks = [task];
          try {
            await page.route(
              '**/api/v1/me/native-task-queue*',
              async (route) => {
                await route.fulfill({
                  json: { activeLimit: 4, nextCursor: null, tasks },
                });
              },
            );
            await page.goto(origin + '/?' + new URLSearchParams(ids));
            await page.waitForFunction(() =>
              Boolean(window.__SET_QUEUE_FIXTURE__),
            );
            const queue = page.getByRole('group', { name: '任务队列' });
            const copy = queue.getByText(text, { exact: true });
            const setComposerSubmission = (
              composerSubmission: {
                sessionId: string;
                requestId: string;
              } | null,
            ) =>
              page.evaluate((composerSubmission) => {
                window.__SET_QUEUE_FIXTURE__?.({ composerSubmission });
              }, composerSubmission);
            const refreshQueue = (rows: typeof tasks) => {
              tasks = rows;
              return page.evaluate(() =>
                window.__SET_QUEUE_FIXTURE__?.({ refreshNow: true }),
              );
            };
            await copy.waitFor();
            const active = { sessionId, requestId };
            await setComposerSubmission(active);
            await queue.waitFor({ state: 'detached' });

            await refreshQueue([older, task]);
            const olderCopy = queue.getByText(olderText, { exact: true });
            await olderCopy.waitFor();
            expect(await queue.locator('li').count()).toBe(1);
            expect(await copy.count()).toBe(0);
            expect(await queue.getByText('quarterly.csv').count()).toBe(0);

            await refreshQueue([task]);
            await queue.waitFor({ state: 'detached' });

            // An unrelated session or request must never hide this row, even
            // when the composer is sending the same wording.
            for (const composerSubmission of [
              { sessionId: 'old-session', requestId },
              { sessionId, requestId: 'other-request' },
            ]) {
              await setComposerSubmission(composerSubmission);
              await copy.waitFor();
              expect(await copy.count()).toBe(1);
              await setComposerSubmission(active);
              await queue.waitFor({ state: 'detached' });
            }

            // The native acceptance callback can clear the composer before the
            // accepted echo is published in the Session snapshot.
            await setComposerSubmission(null);
            await copy.waitFor();

            await setComposerSubmission(active);
            await queue.waitFor({ state: 'detached' });
            await page.evaluate(
              ({ requestId, text }) =>
                window.__SET_QUEUE_FIXTURE__?.({
                  pendingSubmissions: [
                    { requestId, placement: 'queued', text, attachments: [] },
                  ],
                }),
              { requestId, text },
            );
            await copy.waitFor();
            expect(await copy.count()).toBe(1);
            expect(await queue.locator('[data-submission-echo]').count()).toBe(
              0,
            );
            expect(await queue.getByText('quarterly.csv').isVisible()).toBe(
              true,
            );
            for (const name of ['编辑排队消息', '删除排队消息', '插话发送']) {
              expect(
                await queue
                  .getByRole('button', { name, exact: true })
                  .isEnabled(),
              ).toBe(true);
            }
          } finally {
            await page.close();
          }
        },
      );
    }

    it('projects split citations through the rc.4 process layout and leaves raw tool output and response typography intact', async () => {
      const page = await browser.newPage();
      try {
        await page.goto(
          origin +
            '/?citations=1&' +
            new URLSearchParams({
              thread: randomUUID(),
              login: randomUUID(),
              viewer: randomUUID(),
              organization: randomUUID(),
            }),
        );
        await page.waitForFunction(() => Boolean(window.__SET_QUEUE_FIXTURE__));
        const result = await page.evaluate(async () => {
          const marker = '\uE200cite\uE202turn12search34\uE201';
          // ChatNodeSeat puts the fold button, process group and formal
          // response in separate flow seats. ToolDetails prose and ToolRow's
          // raw ioCard have distinct descendants inside the group.
          const flow = document.createElement('div');
          flow.setAttribute('data-chat-flow', '');
          flow.innerHTML = `
            <div data-chat-flow-kind="turn-process">
              <button data-turn-process="1">工作了 3 秒</button>
            </div>
            <div data-step-process>
              <div data-step-process-body>
                <div data-step-process-content data-chat-flow>
                  <div data-chat-flow-kind="tool-call">
                    <div data-tool="web_search"><div data-web="search"></div></div>
                  </div>
                  <div data-chat-flow-kind="tool-call">
                    <div data-tool="plan">
                      <ul><li><div class="DXqwVW_prose"></div></li></ul>
                    </div>
                  </div>
                  <div data-chat-flow-kind="tool-call">
                    <div data-tool="custom_raw">
                      <div class="o3BgMG_ioCard"><span class="o3BgMG_ioText"></span></div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <div data-chat-flow-kind="assistant-step" data-chat-group-part="response">
              <h1>正式回复</h1>
            </div>`;
          const search = flow.querySelector('[data-web="search"]')!;
          const prose = flow.querySelector('[class$="_prose"]')!;
          const rawToolOutput = flow.querySelector('[class$="_ioText"]')!;
          const response = flow.querySelector(
            '[data-chat-group-part="response"]',
          )!;
          const finalTitle = response.querySelector('h1')!;
          rawToolOutput.textContent = marker;
          const source = document.createElement('a');
          source.href = 'https://example.org/source';
          source.textContent = '原始来源';
          search.append(source);
          const headings = [search, prose].flatMap((section) =>
            Array.from({ length: 6 }, (_, index) => {
              const heading = document.createElement('h' + (index + 1));
              heading.textContent = '查询内容';
              section.append(heading);
              return heading;
            }),
          );
          const rows = [search, prose, response].map((section) => {
            const text = document.createElement('p');
            text.append(document.createTextNode('来源\uE200ci'));
            section.append(text);
            for (const kind of [
              'code',
              'pre',
              'math',
              'katex',
              'md-math',
              'contenteditable',
            ]) {
              const element = document.createElement(
                ['code', 'pre', 'math'].includes(kind) ? kind : 'span',
              );
              if (kind === 'contenteditable')
                element.setAttribute(kind, 'true');
              else if (kind === 'katex' || kind === 'md-math')
                element.className = kind;
              element.textContent = marker;
              section.append(element);
            }
            return { section, text };
          });
          const control = document.createElement('h1');
          control.textContent = '原生标题';
          document.body.append(control, flow);

          await new Promise(requestAnimationFrame);
          const partial = rows.map(({ text }) => text.textContent);
          for (const { text } of rows) {
            text.append(
              document.createTextNode('te\uE202turn12search34\uE201 已核对'),
            );
          }
          await new Promise(requestAnimationFrame);
          return {
            partial,
            text: rows.map(({ text }) => text.textContent),
            literalCount: rows
              .flatMap(({ section }) => [
                ...section.querySelectorAll(
                  'code, pre, math, .katex, .md-math, [contenteditable]',
                ),
              ])
              .filter((node) => node.textContent === marker).length,
            rawToolOutput: rawToolOutput.textContent,
            source: source.href,
            compact: headings.map(
              (heading) => getComputedStyle(heading).fontSize,
            ),
            responseFont: getComputedStyle(finalTitle).fontSize,
            baseline: getComputedStyle(control).fontSize,
          };
        });
        expect(result.partial).toEqual(['来源', '来源', '来源']);
        expect(result.text).toEqual([
          '来源 已核对',
          '来源 已核对',
          '来源 已核对',
        ]);
        expect(result.literalCount).toBe(18);
        expect(result.rawToolOutput).toBe(
          '\uE200cite\uE202turn12search34\uE201',
        );
        expect(result.source).toBe('https://example.org/source');
        expect(result.compact).toEqual(Array(12).fill('13px'));
        expect(result.responseFont).toBe(result.baseline);
        expect(parseFloat(result.responseFont)).toBeGreaterThan(14);
      } finally {
        await page.close();
      }
    });

    it('applies neutral paint to Stop only while a separate Send is busy', async () => {
      const page = await browser.newPage();
      try {
        await page.goto(
          origin +
            '/?' +
            new URLSearchParams({
              thread: randomUUID(),
              login: randomUUID(),
              viewer: randomUUID(),
              organization: randomUUID(),
            }),
        );
        const states = await page.evaluate(() => {
          const style = document.createElement('style');
          style.textContent =
            '.fixture-primary { background-color: var(--dsw-alias-button-info-fill); color: var(--dsw-alias-label-on-color); }';
          document.head.append(style);
          const card = document.createElement('div');
          card.setAttribute('data-composer-card', '');
          document.body.append(card);
          const primary = document.createElement('button');
          primary.type = 'button';
          primary.className = 'fixture-primary';
          primary.setAttribute('aria-busy', 'false');
          const stop = primary.cloneNode() as HTMLButtonElement;
          stop.removeAttribute('aria-busy');
          stop.ariaLabel = '停止生成';
          const paint = (node: HTMLElement) => {
            const css = getComputedStyle(node);
            return [css.backgroundColor, css.color];
          };
          const reference = document.createElement('span');
          reference.style.backgroundColor =
            'var(--dsw-alias-button-ghost-active-fill)';
          reference.style.color = 'var(--dsw-alias-label-primary)';
          document.body.append(reference);
          return [false, true].map((dark) => {
            document.body.toggleAttribute('data-ds-dark-theme', dark);
            card.replaceChildren(primary);
            const normal = paint(primary);
            primary.ariaLabel = '停止生成';
            const runningEmpty = paint(primary);
            primary.ariaLabel = '排队发送';
            const runningDraft = paint(primary);
            primary.ariaBusy = 'true';
            primary.setAttribute('data-sending', '');
            primary.ariaLabel = '正在发送消息';
            primary.disabled = true;
            card.prepend(stop);
            stop.focus();
            const sending = paint(primary);
            const secondary = paint(stop);
            const focus = document.activeElement === stop;
            const accessible =
              !stop.disabled &&
              stop.ariaLabel === '停止生成' &&
              primary.disabled &&
              primary.ariaBusy === 'true';
            primary.ariaBusy = 'false';
            primary.ariaLabel = '发送消息';
            primary.removeAttribute('data-sending');
            primary.disabled = false;
            stop.remove();
            const recovered = paint(primary);
            return {
              normal,
              runningEmpty,
              runningDraft,
              sending,
              secondary,
              neutral: paint(reference),
              recovered,
              focus,
              accessible,
            };
          });
        });
        for (const state of states) {
          expect(state.normal).toEqual(state.runningEmpty);
          expect(state.normal).toEqual(state.runningDraft);
          expect(state.normal).toEqual(state.sending);
          expect(state.normal).toEqual(state.recovered);
          expect(state.secondary[0]).not.toEqual(state.sending[0]);
          expect(state.secondary).toEqual(state.neutral);
          expect(state.focus && state.accessible).toBe(true);
        }
      } finally {
        await page.close();
      }
    });

    it('recovers the queue on an initially hidden page and waits for visibility to poll again', async () => {
      const page = await browser.newPage();
      const ids = {
        thread: randomUUID(),
        login: randomUUID(),
        viewer: randomUUID(),
        organization: randomUUID(),
      };
      let reads = 0;
      try {
        await page.clock.install();
        await page.addInitScript(() => {
          Object.defineProperty(document, 'visibilityState', {
            value: 'hidden',
            configurable: true,
          });
        });
        await page.route('**/api/v1/me/native-task-queue*', async (route) => {
          expect(
            new URL(route.request().url()).searchParams.get('threadId'),
          ).toBe(ids.thread);
          reads++;
          await route.fulfill({
            json: {
              activeLimit: 4,
              nextCursor: null,
              tasks: [
                {
                  id: randomUUID(),
                  workspaceId: randomUUID(),
                  employeeInstanceId: randomUUID(),
                  threadId: ids.thread,
                  source: 'prompt',
                  state: 'queued',
                  enqueuedAt: '2026-12-10T00:00:00.000Z',
                  previewText: `任务队列读取 ${reads}`,
                },
              ],
            },
          });
        });
        await page.goto(origin + '/?' + new URLSearchParams(ids));
        await page.getByText('任务队列读取 1', { exact: true }).waitFor();
        await page.clock.runFor(8_100);
        expect(reads).toBe(1);
        await page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', {
            value: 'visible',
            configurable: true,
          });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await page.getByText('任务队列读取 2', { exact: true }).waitFor();
        await page.clock.runFor(4_100);
        await page.getByText('任务队列读取 3', { exact: true }).waitFor();
      } finally {
        await page.close();
      }
    });

    for (const width of [1440, 390])
      for (const theme of ['light', 'dark']) {
        it(`cancels a single direct queued task and enforces scope withdrawal at ${width}px in ${theme}`, async () => {
          const page = await browser.newPage({
            viewport: { width, height: 800 },
          });
          const ids = {
            thread: randomUUID(),
            login: randomUUID(),
            viewer: randomUUID(),
            other: randomUUID(),
            organization: randomUUID(),
            account: randomUUID(),
          };
          const id = randomUUID();
          let queued = true;
          let cancellations = 0;
          let respond!: () => void;
          const joined = new Promise<void>((resolve) => {
            respond = resolve;
          });
          try {
            await page.route(
              '**/api/v1/me/native-task-queue*',
              async (route) => {
                const request = route.request();
                const url = new URL(request.url());
                if (
                  request.headers()['x-allrice-expected-viewer-id'] !==
                  ids.viewer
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
                            enqueuedAt: '2026-12-10T00:00:00.000Z',
                            requestId: 'req-single-cancel',
                            previewText: '先整理本月续费数据',
                            editableText: '先整理本月续费数据',
                          },
                        ]
                      : [],
                  },
                });
              },
            );
            await page.goto(
              origin + '/?' + new URLSearchParams({ ...ids, theme }),
            );
            const queue = page.locator('[aria-label="任务队列"]');
            await queue
              .getByText('先整理本月续费数据', { exact: true })
              .waitFor();
            // Single item renders directly without a collapsible header.
            expect(await queue.getByText('条排队消息').count()).toBe(0);
            const remove = queue.getByRole('button', {
              name: '删除排队消息',
              exact: true,
            });
            await remove.focus();
            await page.keyboard.press('Enter');
            expect(await remove.getAttribute('aria-busy')).toBe('true');
            expect(await remove.isDisabled()).toBe(true);
            respond();
            await queue.waitFor({ state: 'detached' });
            expect(cancellations).toBe(1);

            // Scope change must immediately withdraw stale tasks on 409 identity_changed.
            await page.getByRole('button', { name: '切换测试账号' }).click();
            await queue
              .getByRole('alert')
              .getByText('登录或权限已变化，请刷新工作台。')
              .waitFor();
            expect(await queue.getByRole('listitem').count()).toBe(0);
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
      'keeps uncertain head always visible above collapsed multi-item queue and skips cleanly at %ipx in %s',
      async (width, theme) => {
        const page = await browser.newPage({
          viewport: { width, height: 800 },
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
          enqueuedAt: '2026-12-10T00:00:00.000Z',
        };
        const uncertainTask = {
          ...base,
          id: randomUUID(),
          source: 'prompt',
          state: 'uncertain',
        };
        const q1 = {
          ...base,
          id: randomUUID(),
          source: 'prompt',
          state: 'queued',
          previewText: '后续排队 1',
          editableText: '后续排队 1',
        };
        const q2 = {
          ...base,
          id: randomUUID(),
          source: 'prompt',
          state: 'queued',
          previewText: '后续排队 2',
          editableText: '后续排队 2',
        };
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
              expect(params.get('id')).toBe(uncertainTask.id);
              requests++;
              await held;
              skipped = true;
              await route.fulfill({
                status: 202,
                json: { outcome: 'requested' },
              });
              return;
            }
            const confirmation = params.get('skipTaskId');
            await route.fulfill({
              json: {
                activeLimit: 4,
                tasks: skipped ? [] : [uncertainTask, q1, q2],
                nextCursor: null,
                ...(confirmation && {
                  skipOutcome: skipped ? 'settled' : 'pending',
                }),
              },
            });
          });
          await page.goto(
            origin + '/?' + new URLSearchParams({ ...ids, theme }),
          );
          const queue = page.getByRole('group', { name: '任务队列' });
          const status = queue.getByText('执行结果未确认', { exact: true });
          await status.waitFor();
          for (const width of [1440, 390]) {
            await page.setViewportSize({ width, height: 800 });
            await page.goto(
              origin +
                '/?' +
                new URLSearchParams({
                  ...ids,
                  theme,
                  shell: '1',
                  firstPrompt: '1',
                }),
            );
            await status.waitFor();
            const checking = page.locator(
              '[data-allrice-first-prompt="checking"]',
            );
            await checking.getByRole('button', { name: '核对状态' }).waitFor();
            const [banner, reference, composer] = await Promise.all([
              checking.boundingBox(),
              queue.boundingBox(),
              page.locator('[data-composer-card]').boundingBox(),
            ]);
            expect(banner && reference && composer).toBeTruthy();
            for (const target of [reference!, composer!]) {
              expect(Math.abs(banner!.x - target.x)).toBeLessThanOrEqual(0.5);
              expect(
                Math.abs(banner!.x + banner!.width - (target.x + target.width)),
              ).toBeLessThanOrEqual(0.5);
            }
          }
          // Even while the 2 queued items are collapsed by default, uncertain row stays visible!
          const header = queue.getByRole('button', { name: /2 条排队消息/ });
          expect(await header.getAttribute('aria-expanded')).toBe('false');
          expect(await queue.getByText('后续排队 1').isVisible()).toBe(false);

          const skip = queue.getByRole('button', {
            name: '跳过并继续',
            exact: true,
          });
          await skip.focus();
          await page.keyboard.press('Enter');
          const writing = queue.getByRole('button', {
            name: '正在恢复队列…',
            exact: true,
          });
          await writing.waitFor();
          expect(await writing.isDisabled()).toBe(true);
          // Header locks & auto-expands during active mutation.
          expect(await header.isDisabled()).toBe(true);
          reply();
          await queue.getByText('队列已恢复，后续消息会继续处理。').waitFor();
          expect(await queue.getByRole('listitem').count()).toBe(0);
          expect(requests).toBe(1);
        } finally {
          reply();
          await page.close();
        }
      },
    );

    it.each([403, 404])(
      'clears pending skip and queue on withdrawn/denied skip (%i)',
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
          enqueuedAt: '2026-12-10T00:00:00.000Z',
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
          expect(await queue.getByRole('listitem').count()).toBe(0);
        } finally {
          await page.close();
        }
      },
    );

    it('promotes 0ms pendingSubmission echo to durable PG row with zero duplicates and stays deduplicated when task starts running', async () => {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 800 },
      });
      const ids = {
        thread: randomUUID(),
        login: randomUUID(),
        viewer: randomUUID(),
        organization: randomUUID(),
        account: randomUUID(),
        running: '1',
      };
      const reqId = `req-echo-${randomUUID()}`;
      const taskId = randomUUID();
      let serverPhase: 'empty' | 'queued' | 'running' = 'empty';
      try {
        await page.route('**/api/v1/me/native-task-queue*', async (route) => {
          const tasks =
            serverPhase === 'empty'
              ? []
              : [
                  {
                    id: taskId,
                    workspaceId: randomUUID(),
                    employeeInstanceId: randomUUID(),
                    threadId: ids.thread,
                    source: 'prompt',
                    state: serverPhase,
                    enqueuedAt: '2026-12-10T00:00:00.000Z',
                    requestId: reqId,
                    previewText: '帮我分析这张图和附件数据',
                    attachments: [
                      { kind: 'image', name: 'chart.png' },
                      { kind: 'file', name: 'Q4报告.pdf', bytes: 4096 },
                    ],
                  },
                ];
          await route.fulfill({
            json: { activeLimit: 4, nextCursor: null, tasks },
          });
        });

        await page.goto(origin + '/?' + new URLSearchParams(ids));
        const queue = page.getByRole('group', { name: '任务队列' });
        expect(await queue.count()).toBe(0);

        // Frame 0: inject optimistic queued pendingSubmission before PG has anything.
        await page.evaluate(
          ({ requestId, img }) => {
            window.__SET_QUEUE_FIXTURE__?.({
              pendingSubmissions: [
                {
                  requestId,
                  placement: 'queued',
                  text: '帮我分析这张图和附件数据',
                  attachments: [
                    {
                      type: 'image',
                      value: { previewUrl: img, name: 'chart.png' },
                    },
                    {
                      type: 'file',
                      value: {
                        attachmentId: 'att-1',
                        name: 'Q4报告.pdf',
                        bytes: 4096,
                      },
                    },
                  ],
                },
              ],
            });
          },
          { requestId: reqId, img: SAMPLE_TINY_PNG },
        );

        const echoRow = queue.locator('[data-submission-echo]');
        await echoRow.waitFor();
        expect(await queue.getByRole('listitem').count()).toBe(1);
        await echoRow.getByText('发送中…', { exact: true }).waitFor();
        await echoRow.getByText('Q4报告.pdf', { exact: true }).waitFor();
        expect(await echoRow.locator('img').count()).toBe(1);
        expect(
          await echoRow
            .getByRole('button', { name: '插话发送', exact: true })
            .isDisabled(),
        ).toBe(true);

        // Phase 1 -> PG admits task with matching requestId -> burst refresh promotes seamlessly!
        serverPhase = 'queued';
        await page.evaluate(
          ({ requestId }) => {
            window.__SET_QUEUE_FIXTURE__?.({ scheduleEnqueueBurst: requestId });
          },
          { requestId: reqId },
        );
        await echoRow.waitFor({ state: 'detached' });
        // Exactly 1 durable row, zero duplicates, real thumbnail preserved, steer enabled, edit disabled (has attachment).
        expect(await queue.getByRole('listitem').count()).toBe(1);
        expect(await queue.locator('img').count()).toBe(1);
        expect(
          await queue
            .getByRole('button', { name: '编辑排队消息', exact: true })
            .isDisabled(),
        ).toBe(true);
        expect(
          await queue
            .getByRole('button', { name: '编辑排队消息', exact: true })
            .getAttribute('title'),
        ).toBe('包含附件的消息暂不支持编辑');
        expect(
          await queue
            .getByRole('button', { name: '删除排队消息', exact: true })
            .isDisabled(),
        ).toBe(false);
        expect(
          await queue
            .getByRole('button', { name: '插话发送', exact: true })
            .isDisabled(),
        ).toBe(false);

        // Phase 2 -> PG moves task to running while pendingSubmission is still alive in memory:
        // must stay deduplicated (zero ghost echo flash-back!).
        serverPhase = 'running';
        await page.evaluate(() => {
          window.__SET_QUEUE_FIXTURE__?.({ refreshNow: true });
        });
        await queue.waitFor({ state: 'detached' });
      } finally {
        await page.close();
      }
    });

    it('handles full steer button matrix, Toast notify mode, steering-in-flight state, and 409 identity withdrawal', async () => {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 800 },
      });
      const ids = {
        thread: randomUUID(),
        login: randomUUID(),
        viewer: randomUUID(),
        organization: randomUUID(),
        account: randomUUID(),
        running: '0',
        notify: '1',
      };
      const taskId = randomUUID();
      let steerMode:
        | 'steer_unavailable'
        | 'attachment_invalid'
        | 'queue_busy'
        | 'steer_unconfirmed'
        | 'already_started'
        | 'steered'
        | 'not_found'
        | 'identity_changed' = 'steer_unavailable';
      let serverSteeringFlag = false;
      let present = true;
      const steerBodies: unknown[] = [];

      try {
        await page.route('**/api/v1/me/native-task-queue*', async (route) => {
          await route.fulfill({
            json: {
              activeLimit: 4,
              nextCursor: null,
              tasks: present
                ? [
                    {
                      id: taskId,
                      workspaceId: randomUUID(),
                      employeeInstanceId: randomUUID(),
                      threadId: ids.thread,
                      source: 'prompt',
                      state: 'queued',
                      enqueuedAt: '2026-12-10T00:00:00.000Z',
                      requestId: 'req-steer-matrix',
                      previewText: '插话测试消息',
                      editableText: '插话测试消息',
                      ...(serverSteeringFlag && { steering: true }),
                    },
                  ]
                : [],
            },
          });
        });

        await page.route(
          '**/api/v1/d-entry/account/steer-queued',
          async (route) => {
            const request = route.request();
            expect(request.headers()['x-allrice-expected-viewer-id']).toBe(
              ids.viewer,
            );
            expect(request.headers()['x-allrice-expected-session-id']).toBe(
              ids.login,
            );
            steerBodies.push(request.postDataJSON());
            if (steerMode === 'steer_unavailable') {
              await route.fulfill({ json: { outcome: 'steer_unavailable' } });
            } else if (steerMode === 'attachment_invalid') {
              await route.fulfill({ json: { outcome: 'attachment_invalid' } });
            } else if (steerMode === 'queue_busy') {
              await route.fulfill({
                status: 503,
                json: { error: { code: 'queue_busy', retryable: true } },
              });
            } else if (steerMode === 'steer_unconfirmed') {
              serverSteeringFlag = true;
              await route.fulfill({
                status: 503,
                json: { error: { code: 'steer_unconfirmed', retryable: true } },
              });
            } else if (steerMode === 'already_started') {
              present = false;
              await route.fulfill({ json: { outcome: 'already_started' } });
            } else if (steerMode === 'not_found') {
              present = false;
              await route.fulfill({
                status: 404,
                json: { error: { code: 'not_found' } },
              });
            } else if (steerMode === 'identity_changed') {
              await route.fulfill({
                status: 409,
                json: { error: { code: 'identity_changed' } },
              });
            } else {
              present = false;
              await route.fulfill({ json: { outcome: 'steered' } });
            }
          },
        );

        await page.goto(origin + '/?' + new URLSearchParams(ids));
        const queue = page.getByRole('group', { name: '任务队列' });
        const steerBtn = queue.getByRole('button', {
          name: '插话发送',
          exact: true,
        });
        await steerBtn.waitFor();

        // Idle: steer button disabled with clear native title.
        expect(await steerBtn.isDisabled()).toBe(true);
        expect(await steerBtn.getAttribute('title')).toBe('仅运行中可插话发送');

        // Switch to running=true -> steer button enabled.
        await page.evaluate(() => {
          window.__SET_QUEUE_FIXTURE__?.({ running: true });
        });
        expect(await steerBtn.isDisabled()).toBe(false);

        // 1. steer_unavailable -> keeps row & emits Toast (suppressing inline danger banner in notify mode).
        await steerBtn.click();
        await page
          .locator('[data-fixture-toast]')
          .getByText('当前回合已结束或暂不支持插话，消息仍保留在排队中。')
          .waitFor();
        expect(await queue.getByRole('alert').count()).toBe(0);
        expect(await queue.getByRole('listitem').count()).toBe(1);
        expect(steerBodies[0]).toEqual({
          accountId: ids.account,
          taskId,
          threadId: ids.thread,
        });

        // 2. attachment_invalid -> keeps row & emits Toast.
        steerMode = 'attachment_invalid';
        await steerBtn.click();
        await page
          .locator('[data-fixture-toast]')
          .getByText('附件状态已变化，暂时无法插话发送。')
          .waitFor();
        expect(await queue.getByRole('listitem').count()).toBe(1);

        // 3. 503 queue_busy -> keeps row & emits Toast.
        steerMode = 'queue_busy';
        await steerBtn.click();
        await page
          .locator('[data-fixture-toast]')
          .getByText('插话发送失败，请重试。')
          .waitFor();

        // 4. 503 steer_unconfirmed -> emits Toast, and PG steering:true locks row with "插话中…".
        steerMode = 'steer_unconfirmed';
        await steerBtn.click();
        await page
          .locator('[data-fixture-toast]')
          .getByText('暂时无法确认插话是否已送达，请稍候查看队列状态。')
          .waitFor();
        await queue.getByText('插话中…', { exact: true }).waitFor();
        expect(await steerBtn.isDisabled()).toBe(true);

        // Clear steering flag and verify steered happy path removes row cleanly.
        serverSteeringFlag = false;
        await page.evaluate(() => {
          window.__SET_QUEUE_FIXTURE__?.({ refreshNow: true });
        });
        await queue.getByText('插话中…').waitFor({ state: 'detached' });
        steerMode = 'steered';
        const toastCountBefore = await page.evaluate(
          () => window.__QUEUE_NOTIFICATIONS__?.length ?? 0,
        );
        await steerBtn.click();
        await queue.waitFor({ state: 'detached' });
        expect(
          await page.evaluate(
            () => window.__QUEUE_NOTIFICATIONS__?.length ?? 0,
          ),
        ).toBe(toastCountBefore);

        // Re-add item and test already_started + 404 + 409 identity_changed.
        present = true;
        steerMode = 'already_started';
        await page.evaluate(() => {
          window.__SET_QUEUE_FIXTURE__?.({ refreshNow: true });
        });
        await steerBtn.waitFor();
        await steerBtn.click();
        await page
          .locator('[data-fixture-toast]')
          .getByText('这条消息已开始执行，无法插话发送。')
          .waitFor();
        await queue.waitFor({ state: 'detached' });

        present = true;
        steerMode = 'not_found';
        await page.evaluate(() => {
          window.__SET_QUEUE_FIXTURE__?.({ refreshNow: true });
        });
        await steerBtn.waitFor();
        await steerBtn.click();
        await page
          .locator('[data-fixture-toast]')
          .getByText('这条排队消息已不存在。')
          .waitFor();
        await queue.waitFor({ state: 'detached' });

        present = true;
        steerMode = 'identity_changed';
        await page.evaluate(() => {
          window.__SET_QUEUE_FIXTURE__?.({ refreshNow: true });
        });
        await steerBtn.waitFor();
        await steerBtn.click();
        // Permanent permission error STILL shows inline even in notify=1 mode.
        await queue
          .getByRole('alert')
          .getByText('登录或权限已变化，请刷新工作台。')
          .waitFor();
        expect(await queue.getByRole('listitem').count()).toBe(0);
      } finally {
        await page.close();
      }
    });

    for (const width of [1440, 390])
      for (const theme of ['light', 'dark']) {
        it(`collapses >=2 items, edits inline with keyboard/focus restore, enforces 1:1 geometry & 180px scroll at ${width}px in ${theme}`, async () => {
          const page = await browser.newPage({
            viewport: { width, height: 800 },
          });
          const ids = {
            thread: randomUUID(),
            login: randomUUID(),
            viewer: randomUUID(),
            other: randomUUID(),
            organization: randomUUID(),
            account: randomUUID(),
            running: '1',
          };
          const editableId = randomUUID();
          const attachmentId = randomUUID();
          const scheduleId = randomUUID();
          let currentText =
            '请先汇总本月华东区客户续费数据与异常波动明细，并输出带结论的 Markdown 表格，确保单行省略号截断不会撑爆容器宽度';
          let patches = 0;
          let finishPatch!: () => void;
          const heldPatch = new Promise<void>((resolve) => {
            finishPatch = resolve;
          });

          try {
            await page.route(
              '**/api/v1/me/native-task-queue*',
              async (route) => {
                const request = route.request();
                if (request.method() === 'PATCH') {
                  const payload = request.postDataJSON() as { text: string };
                  patches++;
                  await heldPatch;
                  currentText = payload.text;
                  await route.fulfill({ json: { outcome: 'edited' } });
                  return;
                }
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
                        enqueuedAt: '2026-12-10T00:00:00.000Z',
                        requestId: 'req-edit-1',
                        previewText: currentText,
                        editableText: currentText,
                      },
                      {
                        id: attachmentId,
                        workspaceId: randomUUID(),
                        employeeInstanceId: randomUUID(),
                        threadId: ids.thread,
                        source: 'prompt',
                        state: 'queued',
                        enqueuedAt: '2026-12-10T00:01:00.000Z',
                        requestId: 'req-att-2',
                        previewText: '核对附件图表',
                        attachments: [
                          { kind: 'image', name: 'trend.png' },
                          { kind: 'file', name: 'summary.csv', bytes: 2048 },
                        ],
                      },
                      {
                        id: scheduleId,
                        workspaceId: randomUUID(),
                        employeeInstanceId: randomUUID(),
                        threadId: ids.thread,
                        source: 'schedule',
                        state: 'queued',
                        enqueuedAt: '2026-12-10T00:02:00.000Z',
                      },
                    ],
                  },
                });
              },
            );

            await page.goto(
              origin + '/?' + new URLSearchParams({ ...ids, theme }),
            );
            const queue = page.getByRole('group', { name: '任务队列' });

            // 3 items default collapsed with "{n} 条排队消息".
            const header = queue.getByRole('button', { name: /3 条排队消息/ });
            await header.waitFor();
            expect(await header.getAttribute('aria-expanded')).toBe('false');
            expect(await queue.getByText(currentText).count()).toBe(0);

            // Expand list.
            await header.click();
            expect(await header.getAttribute('aria-expanded')).toBe('true');
            await queue.getByText(currentText, { exact: true }).waitFor();
            await queue.getByText('summary.csv', { exact: true }).waitFor();
            await queue
              .getByText('自动化任务排队中', { exact: true })
              .waitFor();

            // Schedule row shows only Delete button; attachment prompt shows Edit disabled; pure-text shows 3 enabled buttons.
            const rows = queue.getByRole('listitem');
            expect(await rows.count()).toBe(3);
            expect(await rows.nth(2).getByRole('button').count()).toBe(1);
            expect(
              await rows
                .nth(1)
                .getByRole('button', { name: '编辑排队消息', exact: true })
                .isDisabled(),
            ).toBe(true);

            // Verify 1:1 DSH QueueDock geometry: top-rounded bottomless panel, 28x28 circular buttons,
            // single-line ellipsis on long text, zero horizontal overflow.
            const geometry = await page.evaluate(() => {
              const dock = document.querySelector('[data-queue-dock]')!;
              const panel = dock.querySelector('ul')
                ?.parentElement as HTMLElement;
              const panelStyle = getComputedStyle(panel);
              const firstAction = dock.querySelector(
                'button[aria-label="编辑排队消息"]',
              ) as HTMLElement;
              const actionRect = firstAction.getBoundingClientRect();
              const firstPreview = dock.querySelector(
                'li span[title]',
              ) as HTMLElement;
              return {
                overflowX:
                  document.documentElement.scrollWidth >
                  document.documentElement.clientWidth,
                topLeftRadius: panelStyle.borderTopLeftRadius,
                bottomLeftRadius: panelStyle.borderBottomLeftRadius,
                actionW: Math.round(actionRect.width),
                actionH: Math.round(actionRect.height),
                ellipsized: firstPreview.scrollWidth > firstPreview.clientWidth,
              };
            });
            expect(geometry.overflowX).toBe(false);
            expect(geometry.topLeftRadius).toBe('16px');
            expect(geometry.bottomLeftRadius).toBe('0px');
            expect(geometry.actionW).toBe(28);
            expect(geometry.actionH).toBe(28);
            if (width === 390) expect(geometry.ellipsized).toBe(true);

            // Enter edit mode: header locks disabled, Escape cancels & restores focus with 0 PATCHes.
            const editBtn = rows
              .nth(0)
              .getByRole('button', { name: '编辑排队消息', exact: true });
            await editBtn.click();
            expect(await header.isDisabled()).toBe(true);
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
              await editBtn.evaluate((node) => document.activeElement === node),
            ).toBe(true);

            // Edit with Shift+Enter newline, blank disables save, Enter/Save submits & restores focus.
            await editBtn.click();
            await editor.waitFor();
            const saveBtn = queue.getByRole('button', {
              name: '保存排队消息',
              exact: true,
            });
            await editor.fill('   ');
            expect(await saveBtn.isDisabled()).toBe(true);
            await editor.fill('改为汇总华南区续费数据');
            await editor.press('Shift+Enter');
            await editor.type('并附前三客户名单');
            expect(await editor.inputValue()).toBe(
              '改为汇总华南区续费数据\n并附前三客户名单',
            );
            expect(await saveBtn.isDisabled()).toBe(false);
            await saveBtn.click();
            expect(await saveBtn.getAttribute('aria-busy')).toBe('true');
            expect(await saveBtn.isDisabled()).toBe(true);
            finishPatch();
            await editor.waitFor({ state: 'detached' });
            await queue
              .getByText('改为汇总华南区续费数据\n并附前三客户名单', {
                exact: true,
              })
              .waitFor();
            expect(patches).toBe(1);
            expect(
              await editBtn.evaluate((node) => document.activeElement === node),
            ).toBe(true);
          } finally {
            finishPatch();
            await page.close();
          }
        });
      }

    it('bounds expanded >=8-item list to 180px scroll container and handles 400 validation + 503 draft preservation', async () => {
      const page = await browser.newPage({
        viewport: { width: 390, height: 800 },
      });
      const ids = {
        thread: randomUUID(),
        login: randomUUID(),
        viewer: randomUUID(),
        organization: randomUUID(),
      };
      const tasks = Array.from({ length: 8 }, (_, index) => ({
        id: randomUUID(),
        workspaceId: randomUUID(),
        employeeInstanceId: randomUUID(),
        threadId: ids.thread,
        source: 'prompt',
        state: 'queued',
        enqueuedAt: `2026-12-10T00:0${index}:00.000Z`,
        requestId: `req-scroll-${index}`,
        previewText: `第 ${index + 1} 条排队消息用于测试最大高度滚动`,
        editableText: `第 ${index + 1} 条排队消息用于测试最大高度滚动`,
      }));
      let patchBehavior: '400' | '503' = '400';
      try {
        await page.route('**/api/v1/me/native-task-queue*', async (route) => {
          if (route.request().method() === 'PATCH') {
            if (patchBehavior === '400') {
              await route.fulfill({
                status: 400,
                json: { error: { code: 'invalid_text' } },
              });
            } else {
              await route.fulfill({ status: 503, json: {} });
            }
            return;
          }
          await route.fulfill({
            json: { activeLimit: 4, nextCursor: null, tasks },
          });
        });

        await page.goto(origin + '/?' + new URLSearchParams(ids));
        const queue = page.getByRole('group', { name: '任务队列' });
        const header = queue.getByRole('button', { name: /8 条排队消息/ });
        await header.click();

        const scrollMetrics = await page.evaluate(() => {
          const list = document.querySelector(
            '[data-queue-dock] ul',
          ) as HTMLElement;
          return {
            clientHeight: list.clientHeight,
            scrollHeight: list.scrollHeight,
          };
        });
        expect(scrollMetrics.clientHeight).toBeLessThanOrEqual(180);
        expect(scrollMetrics.scrollHeight).toBeGreaterThan(
          scrollMetrics.clientHeight,
        );

        // 400 invalid_text keeps draft intact; Cancel Edit clears validation alert.
        await queue
          .getByRole('listitem')
          .first()
          .getByRole('button', { name: '编辑排队消息', exact: true })
          .click();
        const editor = queue.getByRole('textbox', {
          name: '编辑排队消息',
          exact: true,
        });
        await editor.fill('非法长度测试草稿');
        await editor.press('Enter');
        await queue
          .getByRole('alert')
          .getByText('请输入非空且符合长度限制的排队消息内容。')
          .waitFor();
        expect(await editor.inputValue()).toBe('非法长度测试草稿');

        // 503 keeps draft intact.
        patchBehavior = '503';
        await editor.press('Enter');
        await queue
          .getByRole('alert')
          .getByText('暂时无法确认修改是否保存，请重试。')
          .waitFor();
        expect(await editor.inputValue()).toBe('非法长度测试草稿');

        await queue
          .getByRole('button', { name: '取消编辑', exact: true })
          .click();
        await editor.waitFor({ state: 'detached' });
      } finally {
        await page.close();
      }
    });

    it('clears cached queue dock and transitions to withdrawn state when steer returns HTTP 410 (P1-2, S1, D3)', async () => {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 600 },
      });
      const ids = {
        thread: randomUUID(),
        login: randomUUID(),
        viewer: randomUUID(),
        organization: randomUUID(),
        account: randomUUID(),
        running: '1',
      };
      const taskId = randomUUID();
      try {
        await page.route('**/api/v1/me/native-task-queue*', async (route) => {
          await route.fulfill({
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
                  enqueuedAt: '2026-12-10T00:00:00.000Z',
                  requestId: 'req-revoke-410',
                  previewText: '撤权前可见的排队消息',
                  editableText: '撤权前可见的排队消息',
                },
              ],
            },
          });
        });
        await page.route(
          '**/api/v1/d-entry/account/steer-queued',
          async (route) => {
            await route.fulfill({
              status: 410,
              json: { error: { code: 'authorization_denied' } },
            });
          },
        );

        await page.goto(origin + '/?' + new URLSearchParams(ids));
        const queue = page.getByRole('group', { name: '任务队列' });
        await queue
          .getByText('撤权前可见的排队消息', { exact: true })
          .waitFor();

        await queue
          .getByRole('button', { name: '插话发送', exact: true })
          .click();

        // Cached queued row is immediately wiped and permission-loss banner appears.
        await queue
          .getByText('撤权前可见的排队消息', { exact: true })
          .waitFor({ state: 'detached' });
        await queue
          .getByRole('alert')
          .getByText('登录或权限已变化，请刷新工作台。')
          .waitFor();
      } finally {
        await page.close();
      }
    });

    for (const width of [1440, 390])
      for (const theme of ['light', 'dark']) {
        it(`aligns read-failed notice flush with composer card while keeping QueueDock panel 16px inset at ${width}px in ${theme}`, async () => {
          const page = await browser.newPage({
            viewport: { width, height: 640 },
          });
          const ids = {
            thread: randomUUID(),
            login: randomUUID(),
            viewer: randomUUID(),
            organization: randomUUID(),
            account: randomUUID(),
            running: '1',
            shell: '1',
            theme,
          };
          let mode: 'fail' | 'queued' = 'fail';
          try {
            await page.route(
              '**/api/v1/me/native-task-queue*',
              async (route) => {
                if (mode === 'fail') {
                  await route.fulfill({ status: 503 });
                  return;
                }
                await route.fulfill({
                  json: {
                    activeLimit: 4,
                    nextCursor: null,
                    tasks: [
                      {
                        id: randomUUID(),
                        workspaceId: randomUUID(),
                        employeeInstanceId: randomUUID(),
                        threadId: ids.thread,
                        source: 'prompt',
                        state: 'queued',
                        enqueuedAt: '2026-12-10T00:00:00.000Z',
                        requestId: 'req-align-check',
                        previewText: '对齐几何校验消息',
                        editableText: '对齐几何校验消息',
                      },
                    ],
                  },
                });
              },
            );

            await page.goto(origin + '/?' + new URLSearchParams(ids));
            const card = page.locator('[data-composer-card]');
            const queue = page.getByRole('group', { name: '任务队列' });
            const notice = queue.getByRole('status');
            await notice
              .getByText('任务队列读取失败', { exact: true })
              .waitFor();

            const composerBox = (await card.boundingBox())!;
            const noticeBox = (await notice.boundingBox())!;
            expect(Math.abs(noticeBox.x - composerBox.x)).toBeLessThanOrEqual(
              1,
            );
            expect(
              Math.abs(noticeBox.width - composerBox.width),
            ).toBeLessThanOrEqual(1);
            const gap = composerBox.y - noticeBox.y - noticeBox.height;
            expect(gap).toBeGreaterThan(0);
            expect(gap).toBeLessThanOrEqual(16);

            mode = 'queued';
            await queue
              .getByRole('button', { name: '重试', exact: true })
              .click();
            await queue
              .getByText('对齐几何校验消息', { exact: true })
              .waitFor();
            const panelBox = await page.evaluate(() => {
              const panel = document.querySelector('[data-queue-dock] ul')
                ?.parentElement as HTMLElement;
              const rect = panel.getBoundingClientRect();
              return { x: rect.x, width: rect.width };
            });
            const composerAfter = (await card.boundingBox())!;
            expect(
              Math.abs(panelBox.x - (composerAfter.x + 16)),
            ).toBeLessThanOrEqual(1);
            expect(
              Math.abs(panelBox.width - (composerAfter.width - 32)),
            ).toBeLessThanOrEqual(1);
          } finally {
            await page.close();
          }
        });
      }

    if (process.env.ALLRICE_QUEUE_SCREENSHOT_DIR) {
      for (const width of [1440, 390])
        for (const theme of ['light', 'dark']) {
          it(`captures visual audit screenshots at ${width}px in ${theme}`, async () => {
            const dir = process.env.ALLRICE_QUEUE_SCREENSHOT_DIR!;
            await mkdir(dir, { recursive: true });
            const page = await browser.newPage({
              viewport: { width, height: width === 390 ? 640 : 520 },
            });
            const ids = {
              thread: randomUUID(),
              login: randomUUID(),
              viewer: randomUUID(),
              organization: randomUUID(),
              account: randomUUID(),
              running: '1',
              shell: '1',
              theme,
            };
            let mode: 'empty' | 'single' | 'multi' = 'empty';
            const base = {
              workspaceId: randomUUID(),
              employeeInstanceId: randomUUID(),
              threadId: ids.thread,
              enqueuedAt: '2026-12-10T00:00:00.000Z',
            };
            const q1Id = randomUUID();
            try {
              await page.route(
                '**/api/v1/me/native-task-queue*',
                async (route) => {
                  const tasks =
                    mode === 'empty'
                      ? []
                      : mode === 'single'
                        ? [
                            {
                              ...base,
                              id: q1Id,
                              source: 'prompt',
                              state: 'queued',
                              requestId: 'req-shot-1',
                              previewText:
                                '请先汇总本月华东区客户续费数据与异常波动明细，输出结论表格',
                              editableText:
                                '请先汇总本月华东区客户续费数据与异常波动明细，输出结论表格',
                            },
                          ]
                        : [
                            {
                              ...base,
                              id: randomUUID(),
                              source: 'prompt',
                              state: 'uncertain',
                            },
                            {
                              ...base,
                              id: q1Id,
                              source: 'prompt',
                              state: 'queued',
                              requestId: 'req-shot-1',
                              previewText:
                                '请先汇总本月华东区客户续费数据与异常波动明细，并输出带结论的 Markdown 表格',
                              editableText:
                                '请先汇总本月华东区客户续费数据与异常波动明细，并输出带结论的 Markdown 表格',
                            },
                            {
                              ...base,
                              id: randomUUID(),
                              source: 'prompt',
                              state: 'queued',
                              requestId: 'req-shot-2',
                              previewText: '对照这份图表和报表检查异常波动项',
                              attachments: [
                                { kind: 'image', name: 'revenue.png' },
                                {
                                  kind: 'file',
                                  name: 'Q4复盘.pdf',
                                  bytes: 8192,
                                },
                              ],
                            },
                            {
                              ...base,
                              id: randomUUID(),
                              source: 'schedule',
                              state: 'queued',
                            },
                          ];
                  await route.fulfill({
                    json: { activeLimit: 4, nextCursor: null, tasks },
                  });
                },
              );

              await page.goto(origin + '/?' + new URLSearchParams(ids));
              await page.evaluate(() => document.fonts.ready);

              // 1. 0ms pending echo with real image thumb + file chip
              await page.evaluate(
                ({ img }) => {
                  window.__SET_QUEUE_FIXTURE__?.({
                    pendingSubmissions: [
                      {
                        requestId: 'req-shot-pending',
                        placement: 'queued',
                        text: '刚发出的排队消息正在写入中，稍后自动转正',
                        attachments: [
                          {
                            type: 'image',
                            value: { previewUrl: img, name: 'draft.png' },
                          },
                          {
                            type: 'file',
                            value: {
                              attachmentId: 'att-shot',
                              name: '预算表.xlsx',
                              bytes: 12400,
                            },
                          },
                        ],
                      },
                    ],
                  });
                },
                { img: SAMPLE_TINY_PNG },
              );
              await page.locator('[data-submission-echo]').waitFor();
              await page.screenshot({
                path: join(dir, `01-pending-echo-${width}-${theme}.png`),
                animations: 'disabled',
              });

              // 2. Single admitted row with 3 enabled 28x28 buttons nested onto InputBar
              mode = 'single';
              await page.evaluate(() => {
                window.__SET_QUEUE_FIXTURE__?.({
                  pendingSubmissions: [],
                  refreshNow: true,
                });
              });
              await page
                .getByRole('button', { name: '插话发送', exact: true })
                .waitFor();
              await page.screenshot({
                path: join(dir, `02-single-admitted-${width}-${theme}.png`),
                animations: 'disabled',
              });

              // 3. Collapsed >=2 items + uncertain always visible above
              mode = 'multi';
              await page.evaluate(() => {
                window.__SET_QUEUE_FIXTURE__?.({ refreshNow: true });
              });
              const header = page.getByRole('button', { name: /3 条排队消息/ });
              await header.waitFor();
              await page.screenshot({
                path: join(dir, `03-collapsed-multi-${width}-${theme}.png`),
                animations: 'disabled',
              });

              // 4. Expanded multi-item list (pure-text, attachment, schedule + uncertain)
              await header.click();
              await page.getByText('Q4复盘.pdf', { exact: true }).waitFor();
              await page.screenshot({
                path: join(
                  dir,
                  `04-expanded-attachments-${width}-${theme}.png`,
                ),
                animations: 'disabled',
              });

              // 5. Inline editing with DSH InlineEditor + ✓/✕ buttons
              await page
                .getByRole('button', { name: '编辑排队消息', exact: true })
                .first()
                .click();
              await page
                .getByRole('textbox', { name: '编辑排队消息', exact: true })
                .waitFor();
              await page.screenshot({
                path: join(dir, `05-inline-editing-${width}-${theme}.png`),
                animations: 'disabled',
              });
            } finally {
              await page.close();
            }
          });
        }
    }
  },
);
