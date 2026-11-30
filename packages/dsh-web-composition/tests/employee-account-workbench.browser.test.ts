import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Page, type APIResponse } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { bootInjections } from '@deepseek-ai/dsh-client-modules';
import {
  accountBootstrapSchema,
  type AccountDirectory,
} from '../../../apps/web/lib/d-entry/account-workbench-wire';
import { createDEntryNativeGateway } from '../../../apps/web/server/d-entry-native.mjs';
import { employeeWebKernelOptions } from '../build-web-entry.mjs';
import type { startEmployeeAccountWebEntry } from '../src/employee-account-entry';
import type { EmployeeAccountWorkbenchPort } from '../src/employee-account-workbench';
import { startInstalledProfile } from './installed-profile';

declare global {
  interface Window {
    __a6Sockets: WebSocket[];
    __a6Admission: EmployeeAccountWorkbenchPort;
    __a6Revoke(): void;
    __a6RevokeEmployee(employee: 'a' | 'b'): void;
    __a6RevokeReference(employee: 'a' | 'b'): void;
    __a6Runtime: ReturnType<typeof startEmployeeAccountWebEntry>;
    __a6Applied: boolean;
    __a6DelayClose?: Promise<void>;
    __a6PeakSockets: number;
    __a6Observed?: {
      selections: { threadId: string; at: number }[];
      setTheme(mode: 'light' | 'dark'): void;
      openMain(): void;
      inspect(): unknown;
      generation(): number | null;
    };
  }
}

const receipt = z.object({
  roots: z
    .array(
      z.object({
        employee: z.enum(['a', 'b']),
        nativeWorkspaceId: z.string().min(1),
        nativeSessionId: z.string().min(1),
        referenceNativeSessionId: z.string().min(1),
        referenceTitle: z.string().min(1),
      }),
    )
    .length(2),
});

const rates = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
};

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;

suite('A6 account workbench with the stock rc.2 AppFrame', () => {
  it(
    'uses one native document and mux, switches real sessions and survives reconnect',
    { timeout: 120_000 },
    async () => {
      const host = await startInstalledProfile(
        new URL('./fixtures/account-workbench-client.js', import.meta.url),
        {
          expectedDshVersion: '0.2.1-rc.2',
          stockLayout: true,
          hostFixture: {
            source: new URL(
              './fixtures/account-workbench-host.js',
              import.meta.url,
            ),
            patch: [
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
        const fixture = join(host.root, 'fixture-plugin');
        const native = await vi.waitFor(
          async () => {
            const value: unknown = JSON.parse(
              await readFile(join(fixture, 'account-workbench.json'), 'utf8'),
            );
            return receipt.parse(value);
          },
          { timeout: 15000 },
        );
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

          const page = await browser.newPage({
            storageState,
            viewport: { width: 1440, height: 900 },
            reducedMotion: 'reduce',
            deviceScaleFactor: 1,
          });
          page.setDefaultTimeout(7000);
          const errors: string[] = [];
          page.on('pageerror', (error) =>
            errors.push(error.stack ?? error.message),
          );
          const rejectedAssets: string[] = [];
          page.on('response', (response) => {
            if (response.status() >= 400)
              rejectedAssets.push(
                new URL(response.url()).pathname + ' ' + response.status(),
              );
          });
          const docRequests: string[] = [];
          const sockets: string[] = [];
          page.on('websocket', (socket) =>
            sockets.push(new URL(socket.url()).pathname),
          );
          page.on('request', (request) => {
            if (
              request.isNavigationRequest() &&
              request.frame() === page.mainFrame()
            )
              docRequests.push(request.url());
          });
          await page.addInitScript(({ roots }) => {
            window.__a6Sockets = [];
            window.__a6PeakSockets = 0;
            const Socket = window.WebSocket;
            window.WebSocket = class extends Socket {
              constructor(url: string | URL, protocols?: string | string[]) {
                super(url, protocols);
                if (new URL(this.url).pathname !== '/api/remote.mux') return;
                window.__a6Sockets.push(this);
                const owned = window.__a6Sockets.filter(
                  (socket) => socket.readyState !== Socket.CLOSED,
                ).length;
                window.__a6PeakSockets = Math.max(
                  window.__a6PeakSockets,
                  owned,
                );
              }
            };
            const org = '11111111-1111-4111-8111-111111111111';
            const person = '22222222-2222-4222-8222-222222222222';
            const vm = '33333333-3333-4333-8333-333333333333';
            const workspaceId = '44444444-4444-4444-8444-444444444444';
            const controller = new AbortController();
            const authority = {
              a: new AbortController(),
              b: new AbortController(),
            };
            const references = {
              a: new AbortController(),
              b: new AbortController(),
            };
            window.__a6RevokeEmployee = (employee) =>
              authority[employee].abort();
            window.__a6RevokeReference = (employee) =>
              references[employee].abort();
            const serial = roots.flatMap((root) => [
              {
                employee: root.employee,
                threadId: 'thread-' + root.employee,
                title:
                  root.employee === 'a' ? '新品产品方案' : '渠道调研与数据分析',
                nativeSessionId: root.nativeSessionId,
                nativeWorkspaceId: root.nativeWorkspaceId,
              },
              {
                employee: root.employee,
                threadId: 'reference-' + root.employee,
                title: root.referenceTitle,
                nativeSessionId: root.referenceNativeSessionId,
                nativeWorkspaceId: root.nativeWorkspaceId,
              },
            ]);
            const directory = {
              workspace: {
                organizationId: org,
                workspaceId,
                viewerId: person,
                employees: roots.map(({ employee }) => ({
                  id: employee,
                  employeeId: 'profile-' + employee,
                  isDefault: employee === 'a',
                  versions: [],
                  currentVersion: {
                    id: 'version-' + employee,
                    manifest: {
                      name: employee === 'a' ? '产品策划' : '数据分析',
                      appearance: {
                        accentColor: employee === 'a' ? 'amber' : 'teal',
                      },
                    },
                  },
                })),
                sessions: serial.map(({ employee, threadId, title }) => ({
                  id: threadId,
                  title,
                  ownerId: person,
                  employeeAssignmentId: employee,
                  employeeVersionId: 'version-' + employee,
                  visibility: 'private' as const,
                  archivedAt: null,
                  updatedAt: threadId.startsWith('thread-')
                    ? '2026-11-30T10:00:00Z'
                    : '2026-11-29T10:00:00Z',
                })),
                employeeProfiles: [],
                sessionModels: [],
                canAdminister: false,
              },
              roots: serial.map(
                ({
                  employee,
                  nativeSessionId,
                  nativeWorkspaceId,
                  threadId,
                }) => ({
                  target: {
                    nativeSessionId,
                    nativeWorkspaceId,
                    threadId,
                    organizationId: org,
                    personId: person,
                    workspaceId,
                    vmId: vm,
                    employeeInstanceId: employee,
                  },
                  signal: threadId.startsWith('thread-')
                    ? authority[employee].signal
                    : references[employee].signal,
                }),
              ),
            };
            window.__a6Revoke = () => controller.abort();
            window.__a6Admission = {
              principal: { organizationId: org, personId: person, vmId: vm },
              signal: controller.signal,
              initial: {
                workspaceId,
                employeeInstanceId: 'a',
                threadId: 'thread-a',
              },
              sidebar: { createEmployee() {}, openEmployeeSettings() {} },
              getDirectory: () => directory,
              subscribeDirectory: () => () => {},
              async openThread() {
                throw Error(
                  'The fixture only admits its two initialized A1 roots',
                );
              },
            } satisfies EmployeeAccountWorkbenchPort;
          }, native);
          await routeManagedAccountEntry(page, host.origin);
          await page.goto(host.origin);
          await page
            .waitForFunction(() => !!window.__a6Runtime)
            .catch(async (cause: unknown) => {
              const scripts = await page.evaluate(() =>
                [...document.querySelectorAll('script[src]')].map((node) =>
                  node.getAttribute('src'),
                ),
              );
              throw Error(JSON.stringify({ errors, rejectedAssets, scripts }), {
                cause,
              });
            });
          const started = await page.evaluate(
            async () => (await window.__a6Runtime.started).state,
          );
          expect(started).toBe('ready');
          expect(await page.evaluate(() => window.__a6Applied)).toBe(true);
          await page.waitForFunction(() => !!window.__a6Observed);
          const a = native.roots.find(({ employee }) => employee === 'a')!;
          const b = native.roots.find(({ employee }) => employee === 'b')!;
          const editor = (id: string) =>
            page.locator(
              `[data-conversation-session="${id}"] [data-composer-input][contenteditable="true"]`,
            );
          const button = (employee: 'a' | 'b') =>
            page.getByRole('treeitem', {
              name: employee === 'a' ? /产品策划.*个工作/ : /数据分析.*个工作/,
            });
          const send = async (id: string, text: string) => {
            await editor(id)
              .waitFor()
              .catch(async (cause: unknown) => {
                const state = await page.evaluate(() =>
                  window.__a6Observed?.inspect(),
                );
                const selection = await page.evaluate(
                  () => window.__a6Observed?.selections,
                );
                throw Error(
                  JSON.stringify({
                    state,
                    errors,
                    selection,
                    id,
                    ui: await page.locator('body').ariaSnapshot(),
                  }),
                  { cause },
                );
              });
            await editor(id).fill(text);
            await page
              .getByRole('button', { name: '发送消息', exact: true })
              .click();
          };
          const bubble = (id: string) =>
            editor(id).evaluate((input) =>
              getComputedStyle(input)
                .getPropertyValue('--dsw-specific-bubble')
                .trim(),
            );
          await editor(a.nativeSessionId)
            .waitFor()
            .catch(async (cause: unknown) => {
              const state = await page.evaluate(() =>
                window.__a6Observed?.inspect(),
              );
              throw Error(
                JSON.stringify({
                  state,
                  errors,
                  ui: await page.locator('body').ariaSnapshot(),
                }),
                { cause },
              );
            });
          const firstBubble = await bubble(a.nativeSessionId);
          await button('b').click();
          await editor(b.nativeSessionId).waitFor();
          expect(await bubble(b.nativeSessionId)).not.toBe(firstBubble);
          await button('a').click();
          await send(a.nativeSessionId, '发送给员工 A');
          const modelRequests = async () => {
            try {
              return JSON.parse(
                await readFile(join(fixture, 'model-requests.json'), 'utf8'),
              );
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
                throw error;
              return [];
            }
          };
          await expect.poll(modelRequests).toEqual(['a']);
          await button('b').click();
          await send(b.nativeSessionId, '发送给员工 B');
          await expect.poll(modelRequests).toEqual(['a', 'b']);
          const draftWithReference = async (
            root: (typeof native.roots)[number],
            text: string,
          ) => {
            const input = editor(root.nativeSessionId);
            await input.fill(text);
            await input.press('End');
            await page.keyboard.insertText(' @A6');
            await page
              .getByRole('option', { name: root.referenceTitle })
              .click()
              .catch(async (cause: unknown) => {
                throw Error(
                  JSON.stringify({
                    errors,
                    rejectedAssets,
                    ui: await page.locator('body').ariaSnapshot(),
                  }),
                  { cause },
                );
              });
            const chips = input.locator('[contenteditable="false"]');
            expect(await chips.count()).toBeGreaterThan(0);
            expect(await chips.first().innerText()).toContain(
              root.referenceTitle,
            );
          };
          await draftWithReference(b, '员工 B 的独立草稿');
          await button('a').click();
          await draftWithReference(a, '员工 A 的独立草稿');

          const switches: { selected: number; usable: number }[] = [];
          for (let index = 0; index < 20; index++) {
            const next = index % 2 === 0 ? b : a;
            switches.push(
              await button(next.employee).evaluate(async (node, target) => {
                const start = performance.now();
                (node as HTMLElement).click();
                const deadline = start + 5000;
                for (;;) {
                  const selection = window.__a6Observed?.selections.at(-1);
                  const composer = document.querySelector(
                    `[data-conversation-session="${CSS.escape(target.nativeSessionId)}"] [data-composer-input][contenteditable="true"]`,
                  );
                  if (
                    selection?.threadId === 'thread-' + target.employee &&
                    composer?.getClientRects().length
                  )
                    return {
                      selected: selection.at - start,
                      usable: performance.now() - start,
                    };
                  if (performance.now() > deadline)
                    throw Error('Native editor did not switch');
                  await new Promise<void>((next) =>
                    requestAnimationFrame(() => next()),
                  );
                }
              }, next),
            );
            expect(await editor(next.nativeSessionId).innerText()).toContain(
              next.employee === 'a' ? '员工 A 的独立草稿' : '员工 B 的独立草稿',
            );
            expect(
              await editor(next.nativeSessionId)
                .locator('[contenteditable="false"]')
                .first()
                .innerText(),
            ).toContain(next.referenceTitle);
          }

          await page.evaluate(() => window.__a6Observed!.openMain());
          await page.getByRole('button', { name: '返回原生对话' }).click();
          expect(await editor(a.nativeSessionId).innerText()).toContain(
            '员工 A 的独立草稿',
          );
          expect(
            await editor(a.nativeSessionId)
              .locator('[contenteditable="false"]')
              .first()
              .innerText(),
          ).toContain(a.referenceTitle);
          await writeFile(join(fixture, 'release-b'), '');
          await writeFile(join(fixture, 'release-a'), '');
          await visibleText(page, 'A6-a-start A6-a-complete');
          await button('b').click();
          await visibleText(page, 'A6-b-start A6-b-complete');
          expect(await modelRequests()).toEqual(['a', 'b']);
          expect(docRequests).toEqual([host.origin + '/']);
          expect(sockets).toEqual(['/api/remote.mux']);
          expect(await page.locator('iframe').count()).toBe(0);
          expect(page.frames()).toHaveLength(1);

          const generation = await page.evaluate(() =>
            window.__a6Observed!.generation(),
          );
          expect(generation).not.toBeNull();
          await page.evaluate(() =>
            window.__a6Sockets[0]!.close(4000, 'fixture transport drop'),
          );
          await page.waitForFunction((prior) => {
            const current = window.__a6Observed?.generation();
            return (
              current != null &&
              current !== prior &&
              window.__a6Sockets.length === 2 &&
              window.__a6Sockets[0]?.readyState === WebSocket.CLOSED &&
              window.__a6Sockets[1]?.readyState === WebSocket.OPEN
            );
          }, generation);
          await visibleText(page, 'A6-b-start A6-b-complete');
          await send(b.nativeSessionId, '断线恢复后发送');
          await expect.poll(modelRequests).toEqual(['a', 'b', 'b']);
          await page
            .getByText('断线恢复后发送', { exact: true })
            .first()
            .waitFor();
          await button('a').click();
          expect(await editor(a.nativeSessionId).innerText()).toContain(
            '员工 A 的独立草稿',
          );
          expect(docRequests).toHaveLength(1);

          const artifacts = resolve(
            process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR ??
              join(tmpdir(), 'allrice-a6-evidence'),
          );
          await mkdir(artifacts, { recursive: true });
          for (const width of [1440, 390]) {
            await page.setViewportSize({
              width,
              height: width === 1440 ? 900 : 844,
            });
            if (width === 390) {
              const expand = page.getByRole('button', {
                name: '展开侧边栏',
                exact: true,
              });
              await expand.focus();
              await expand.press('Enter');
              const sidebar = page.getByRole('dialog', { name: '任务与历史' });
              await sidebar.waitFor();
              expect(
                await sidebar.evaluate(
                  (node) => node === document.activeElement,
                ),
              ).toBe(true);
              await page.keyboard.press('Escape');
              await expand.waitFor();
              await expect
                .poll(() =>
                  expand.evaluate((node) => node === document.activeElement),
                )
                .toBe(true);
            }
            for (const theme of ['light', 'dark'] as const) {
              await page.evaluate(
                (mode) => window.__a6Observed!.setTheme(mode),
                theme,
              );
              await page.waitForFunction(
                (mode) =>
                  document.body.hasAttribute('data-ds-dark-theme') ===
                  (mode === 'dark'),
                theme,
              );
              await page.evaluate(() => document.fonts.ready);
              expect(
                await page.evaluate(() => document.documentElement.scrollWidth),
              ).toBe(width);
              await page.screenshot({
                path: join(artifacts, `a6-${width}-${theme}.png`),
                animations: 'disabled',
              });
            }
          }
          const peakSockets = await page.evaluate(() => window.__a6PeakSockets);
          expect(peakSockets).toBe(1);
          const metrics = {
            browser: browser.version(),
            selected: rates(switches.map(({ selected }) => selected)),
            usable: rates(switches.map(({ usable }) => usable)),
            topology: {
              documents: docRequests.length,
              peakSockets,
              iframes: 0,
            },
            reconnectSockets: sockets.length,
            samples: switches,
          };
          await page.evaluate(() => window.__a6RevokeReference('a'));
          await page
            .getByRole('button', { name: '发送消息', exact: true })
            .click();
          await page
            .getByText(/这条引用已失效/)
            .first()
            .waitFor();
          expect(await modelRequests()).toEqual(['a', 'b', 'b']);
          await page.evaluate(() => window.__a6RevokeEmployee('a'));
          await page
            .getByRole('status')
            .filter({ hasText: '当前会话不可用。' })
            .waitFor();
          await editor(a.nativeSessionId).waitFor({ state: 'hidden' });
          await page.evaluate(() => window.__a6Observed!.openMain());
          await page.getByRole('button', { name: '返回原生对话' }).click();
          await page
            .getByRole('status')
            .filter({ hasText: '当前会话不可用。' })
            .waitFor();
          await editor(a.nativeSessionId).waitFor({ state: 'hidden' });
          expect(await page.locator('iframe').count()).toBe(0);
          const closed = await page.evaluate(async () => {
            const portal = document.createElement('div');
            portal.textContent = 'A6 fixture body portal';
            document.body.append(portal);
            if (!portal.getClientRects().length)
              throw Error('Expected a visible portal outside AppFrame');
            const delay = Promise.withResolvers<void>();
            window.__a6DelayClose = delay.promise;
            window.__a6Revoke();
            if (
              portal.getClientRects().length ||
              !document.documentElement.inert
            )
              throw Error(
                'Account revocation left a portal visible during cleanup',
              );
            delay.resolve();
            return (await window.__a6Runtime.close()).state;
          });
          expect(closed).toBe('closed');
          expect(
            await page.evaluate(() =>
              window.__a6Sockets.every(
                (socket) => socket.readyState === WebSocket.CLOSED,
              ),
            ),
          ).toBe(true);
          expect(
            await page.evaluate(() => window.__ALLRICE_ACCOUNT_WORKBENCH__),
          ).toBeUndefined();
          expect(errors).toEqual([]);
          await writeFile(
            join(artifacts, 'metrics.json'),
            JSON.stringify(metrics, null, 2) + '\n',
          );
          console.log('A6 artifacts:', artifacts);
          console.log('A6 workbench:', JSON.stringify(metrics));
        } finally {
          await browser.close();
        }
      } finally {
        await host.close();
      }
    },
  );
});

function visibleText(page: Page, text: string) {
  return page
    .getByText(text, { exact: true })
    .filter({ visible: true })
    .first()
    .waitFor();
}

async function buildManagedAccountAssets() {
  const kernel = await build({
    ...employeeWebKernelOptions,
    absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
    entryPoints: ['src/employee-account-entry.ts'],
    outdir: 'managed-fixture-entry',
    format: 'esm',
    write: false,
  });
  return new Map(
    kernel.outputFiles.map((file) => [basename(file.path), file.contents]),
  );
}

async function routeManagedAccountEntry(page: Page, origin: string) {
  const files = await buildManagedAccountAssets();
  const directory = '/a6-managed-test/';
  await page.route(origin + directory + '*', (route) => {
    const name = basename(new URL(route.request().url()).pathname);
    const body = files.get(name);
    if (!body) return route.abort();
    return route.fulfill({
      contentType: name.endsWith('.js')
        ? 'text/javascript'
        : name.endsWith('.css')
          ? 'text/css'
          : 'application/octet-stream',
      body: Buffer.from(body),
    });
  });
  // Keep the real Host's authenticated HTML, injections, module table,
  // stylesheet and assets. Substitute only its JavaScript entrypoint so the
  // browser exercises this checkout's packaged account AppWebEntry producer.
  await page.route(
    (url) =>
      url.origin === origin && /^\/assets\/index-[^/]+\.js$/.test(url.pathname),
    (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body: `
      import { startEmployeeAccountWebEntry } from '${directory}employee-account-entry.js';
      // Standalone DSH HTML has loaded its boot table. Its original AppFrame
      // entrypoint is fully replaced by this test; hand over the startup latch.
      await window.__DSH_BOOT_READY__?.promise;
      delete window.__DSH_BOOT_READY__;
      const style = document.createElement('link');
      style.rel = 'stylesheet';
      style.href = '${directory}employee-account-entry.css';
      document.head.append(style);
      const transport = {
        fetch: (input, init) => fetch(new URL(input, document.baseURI), init),
        createWebSocket: (url) => new WebSocket(url),
        loadBundle: (input) => new Promise((resolve, reject) => {
          const script = document.createElement('script');
          script.src = new URL(input, document.baseURI).href;
          script.onload = () => { script.remove(); resolve(); };
          script.onerror = () => { script.remove(); reject(Error('Native bundle failed')); };
          document.head.append(script);
        }),
      };
      window.__a6Runtime = startEmployeeAccountWebEntry(
        document.getElementById('root'),
        window.__a6Admission,
        {
          transport,
          bootstrap: async (signal) => {
            signal.throwIfAborted();
            return [{ kind: 'global', name: '__a6Applied', value: true }];
          },
          cancel: () => window.__a6Sockets.forEach((socket) => socket.close()),
          close: async () => {
            await window.__a6DelayClose;
            await Promise.all(window.__a6Sockets.map((socket) =>
              socket.readyState === WebSocket.CLOSED ? undefined : new Promise((resolve) => socket.addEventListener('close', resolve, { once: true }))
            ));
          },
        },
      );
    `,
      }),
  );
}

suite('A8 managed account transport with genuine rc.2', () => {
  it(
    'loads the browser adapter, preserves one socket, and withdraws from an authority frame',
    { timeout: 120_000 },
    async () => {
      const host = await startInstalledProfile(
        new URL('./fixtures/account-workbench-client.js', import.meta.url),
        {
          stockLayout: true,
          hostFixture: {
            source: new URL(
              './fixtures/account-workbench-host.js',
              import.meta.url,
            ),
            patch: [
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
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      const listener = createServer();
      const serverSockets = new Set<Socket>();
      listener.on('connection', (socket) => {
        serverSockets.add(socket);
        socket.once('close', () => serverSockets.delete(socket));
      });
      let gateway: ReturnType<typeof createDEntryNativeGateway> | undefined;
      try {
        const { roots } = await vi.waitFor(
          async () =>
            receipt.parse(
              JSON.parse(
                await readFile(
                  join(host.root, 'fixture-plugin', 'account-workbench.json'),
                  'utf8',
                ),
              ),
            ),
          { timeout: 15000 },
        );
        browser = await chromium.launch({
          headless: true,
          executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
        });
        const page = await browser.newPage({
          viewport: { width: 1440, height: 900 },
          reducedMotion: 'reduce',
        });
        page.setDefaultTimeout(7000);
        await page.goto(host.authUrl);
        const proceed = page.getByRole('button', { name: /^(Continue|继续)$/ });
        if (await proceed.isVisible()) await proceed.click();
        const index = await (await page.request.get(host.origin)).text();
        const graph = JSON.parse(
          index.match(
            /<script>globalThis\["__DSH_BOOT__"\] = ([^<]+)<\/script>/,
          )![1]!,
        );
        const remote = index.match(
          /<script>globalThis\["__DSH_REMOTE_ACCESS__"\] = ([^<]+)<\/script>/,
        );
        const injections = [...bootInjections(graph)];
        if (remote)
          injections.push({
            kind: 'global',
            name: '__DSH_REMOTE_ACCESS__',
            value: JSON.parse(remote[1]!),
          });
        const cookies = (await page.context().cookies(host.origin))
          .map(({ name, value }) => name + '=' + value)
          .join('; ');
        const nativeConnect = createRequire(
          new URL('../../../apps/web/package.json', import.meta.url),
        )('ws');
        let wire: InstanceType<typeof nativeConnect> | undefined;
        let authorityStatus = 200;
        const exchanges: string[] = [];
        await new Promise<void>((resolve) =>
          listener.listen(0, '127.0.0.1', resolve),
        );
        const port = (listener.address() as AddressInfo).port;
        const origin = 'http://localhost:' + port;
        gateway = createDEntryNativeGateway({
          port,
          probe: async () => {
            exchanges.push('web admission');
            return new Response(null, { status: 204 });
          },
          connect: () => {
            const nativeSocket = new nativeConnect(
              host.origin.replace('http:', 'ws:') + '/api/remote.mux',
              {
                headers: { cookie: cookies, origin: host.origin },
              },
            );
            nativeSocket.on('open', () => exchanges.push('native open'));
            nativeSocket.on('error', (error: Error) =>
              exchanges.push(error.message),
            );
            nativeSocket.on(
              'unexpected-response',
              (_request: unknown, response: { statusCode: number }) =>
                exchanges.push('native HTTP ' + response.statusCode),
            );
            wire = nativeSocket;
            return nativeSocket;
          },
        });
        const relay = gateway;
        listener.on('upgrade', (request, socket, head) => {
          exchanges.push(
            'web upgrade · cookie ' + Boolean(request.headers.cookie),
          );
          void relay.upgrade(request, socket, head);
        });
        await page.context().addCookies([
          {
            name: 'allrice_session',
            value: 'account_browser_fixture_session',
            url: origin,
          },
        ]);
        const organizationId = randomUUID(),
          viewerId = randomUUID(),
          workspaceId = randomUUID(),
          vmId = randomUUID();
        const directory = {
          revision: 1,
          workspace: {
            organizationId,
            viewerId,
            workspaceId,
            employees: [],
            sessions: [],
          },
          roots: [],
        } as AccountDirectory;
        for (const native of roots) {
          const employeeInstanceId = randomUUID(),
            version = {
              id: randomUUID(),
              manifest: {
                name: native.employee === 'a' ? '产品策划' : '数据分析',
              },
            };
          directory.workspace.employees.push({
            id: employeeInstanceId,
            instanceId: employeeInstanceId,
            employeeId: employeeInstanceId,
            isDefault: native.employee === 'a',
            currentVersion: version,
            versions: [version],
          });
          const threadId = randomUUID();
          directory.workspace.sessions.push({
            id: threadId,
            ownerId: viewerId,
            title: version.manifest.name,
            employeeAssignmentId: employeeInstanceId,
            employeeInstanceId,
            employeeVersionId: version.id,
            visibility: 'private',
            archivedAt: null,
            updatedAt: '2026-11-30T06:00:00Z',
          });
          directory.roots.push({
            nativeSessionId: native.nativeSessionId,
            nativeWorkspaceId: native.nativeWorkspaceId,
            organizationId,
            personId: viewerId,
            vmId,
            workspaceId,
            employeeInstanceId,
            threadId,
          });
        }
        const { threadId, employeeInstanceId } = directory.roots[0]!;
        const queued = {
          id: randomUUID(),
          workspaceId,
          employeeInstanceId: directory.roots[1]!.employeeInstanceId,
          threadId: directory.roots[1]!.threadId,
          source: 'prompt',
          state: 'queued',
          enqueuedAt: '2026-11-30T06:00:00Z',
        };
        let cancelled = false;
        const stamp = 'a'.repeat(64);
        const state = {
          loginSessionId: randomUUID(),
          assets: {
            root: '/_next/static/dsh-profile/' + stamp + '/',
            bundles: [],
          },
          bootstrap: accountBootstrapSchema.parse({
            accountId: randomUUID(),
            vmId,
            initial: { threadId, employeeInstanceId, workspaceId },
            directory,
            profile: { manifestSha256: stamp, graph, injections },
          }),
        };
        const managed = await buildManagedAccountAssets();
        const styles = [...index.matchAll(/href="([^"]+\.css)"/g)]
          .map(([, path]) => new URL(path!, host.origin).pathname)
          .filter((path) => path.startsWith('/assets/'));
        listener.on('request', (request, response) => {
          const send = (body: string | Buffer, type: string, status = 200) => {
            response.writeHead(status, { 'content-type': type }).end(body);
          };
          const serve = async () => {
            const url = new URL(request.url!, origin);
            if (url.pathname === '/chatflow/4.0/account')
              return send(
                `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${styles.map((src) => `<link rel="stylesheet" href="${src}">`).join('')}<link rel="stylesheet" href="/managed/employee-account-entry.css"></head><body><div id="app" style="height:100%"></div><script id="allrice-account-bootstrap" type="application/json">${JSON.stringify(state).replaceAll('<', '\\u003c')}</script><script type="module" src="/managed/employee-account-entry.js"></script></body></html>`,
                'text/html; charset=utf-8',
              );
            if (url.pathname.startsWith('/managed/')) {
              const data = managed.get(basename(url.pathname));
              return data
                ? send(
                    Buffer.from(data),
                    url.pathname.endsWith('.css')
                      ? 'text/css'
                      : 'text/javascript',
                  )
                : send('', 'text/plain', 404);
            }
            const forward = async (reply: APIResponse) =>
              send(
                await reply.body(),
                reply.headers()['content-type'] ?? 'application/octet-stream',
                reply.status(),
              );
            if (url.pathname.startsWith('/assets/'))
              return forward(
                await page.request.get(host.origin + url.pathname),
              );
            if (url.pathname === '/api/v1/me/native-task-queue') {
              if (
                request.headers['x-allrice-expected-viewer-id'] !== viewerId ||
                request.headers['x-allrice-expected-session-id'] !==
                  state.loginSessionId ||
                request.headers['x-allrice-expected-workspace-id'] !==
                  workspaceId
              )
                return send('{}', 'application/json', 409);
              if (
                request.method === 'DELETE' &&
                url.searchParams.get('id') === queued.id
              ) {
                cancelled = true;
                return send(
                  JSON.stringify({ outcome: 'cancelled' }),
                  'application/json',
                );
              }
              const tasks =
                !cancelled &&
                url.searchParams.get('threadId') === queued.threadId
                  ? [queued]
                  : [];
              return send(
                JSON.stringify({ activeLimit: 4, tasks, nextCursor: null }),
                'application/json',
              );
            }
            if (url.pathname === '/api/v1/d-entry/account/status')
              return send(
                JSON.stringify(directory),
                'application/json',
                authorityStatus,
              );
            if (
              url.pathname === '/api/v1/d-entry/account/bundle' ||
              url.pathname === '/api/v1/d-entry/account/rpc'
            ) {
              const input: Buffer[] = [];
              for await (const chunk of request) input.push(chunk);
              const { endpoint, envelope, reference } = JSON.parse(
                Buffer.concat(input).toString('utf8'),
              );
              const result = reference
                ? await page.request.get(host.origin + '/' + reference)
                : await page.request.post(host.origin + '/api/' + endpoint, {
                    data: envelope,
                    headers: {
                      'content-type': 'application/json',
                      origin: host.origin,
                    },
                  });
              return forward(result);
            }
            return send('{}', 'application/json', 403);
          };
          void serve().catch((error: Error) => {
            exchanges.push(error.message);
            if (!response.headersSent) send('', 'text/plain', 500);
            else response.destroy(error);
          });
        });
        const sockets: string[] = [];
        page.on('websocket', (socket) =>
          sockets.push(new URL(socket.url()).pathname),
        );
        const errors: string[] = [];
        const consoleErrors: string[] = [];
        page.on('pageerror', (error) => errors.push(error.message));
        page.on('console', (message) => {
          if (message.type() === 'error') consoleErrors.push(message.text());
        });
        await page.goto(origin + '/chatflow/4.0/account');
        const editor = (native: (typeof roots)[number]) =>
          page.locator(
            `[data-conversation-session="${native.nativeSessionId}"] [data-composer-input][contenteditable="true"]`,
          );
        await editor(roots[0]!)
          .waitFor()
          .catch(async (cause: unknown) => {
            throw Error(
              JSON.stringify({
                errors,
                ui: await page.locator('body').ariaSnapshot(),
                sockets,
                exchanges,
              }),
              { cause },
            );
          });
        await page.getByRole('treeitem', { name: /数据分析.*个工作/ }).click();
        await editor(roots[1]!).waitFor();
        const queue = page.getByLabel('任务队列', { exact: true });
        await queue.getByText('排队中', { exact: true }).waitFor();
        await queue.getByRole('button', { name: '取消', exact: true }).click();
        await queue.waitFor({ state: 'hidden' });
        expect(cancelled).toBe(true);
        await page.evaluate(() => history.back());
        await editor(roots[0]!).waitFor();
        await page.evaluate(() => history.forward());
        await editor(roots[1]!).waitFor();
        queued.id = randomUUID();
        cancelled = false;
        await writeFile(join(host.root, 'fixture-plugin', 'release-b'), '');
        await editor(roots[1]!).fill('请整理这周的数据。');
        await page
          .getByRole('button', { name: '发送消息', exact: true })
          .click();
        await page.getByText(/A6-b-complete/).waitFor();
        const dockQueue = page
          .locator('[data-composer-dock]')
          .getByLabel('任务队列', { exact: true });
        await dockQueue.getByText('排队中', { exact: true }).waitFor();
        expect(await queue.count()).toBe(1);
        await dockQueue
          .getByRole('button', { name: '取消', exact: true })
          .click();
        await dockQueue.waitFor({ state: 'hidden' });
        expect(cancelled).toBe(true);
        expect(sockets).toEqual(['/api/v1/d-entry/account-mux']);
        expect(await page.locator('iframe').count()).toBe(0);
        for (const name of ['企业资料', '交付成果', '记忆', '能力']) {
          await page
            .getByRole('button', { name: new RegExp(name) })
            .waitFor()
            .catch(async (cause: unknown) => {
              throw Error(
                JSON.stringify({
                  name,
                  consoleErrors,
                  ui: await page.locator('body').ariaSnapshot(),
                  native: await page.evaluate(() =>
                    window.__a6Observed?.inspect(),
                  ),
                }),
                { cause },
              );
            });
        }
        const artifacts = process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR;
        if (artifacts) {
          for (const width of [1440, 390]) {
            await page.setViewportSize({
              width,
              height: width === 1440 ? 900 : 844,
            });
            for (const theme of ['light', 'dark'] as const) {
              await page.evaluate(
                (theme) => window.__a6Observed!.setTheme(theme),
                theme,
              );
              await page.waitForFunction(
                (theme) =>
                  document.body.hasAttribute('data-ds-dark-theme') ===
                  (theme === 'dark'),
                theme,
              );
              await page.evaluate(() => document.fonts.ready);
              expect(
                await page.evaluate(() => document.documentElement.scrollWidth),
              ).toBe(width);
              await page.screenshot({
                animations: 'disabled',
                path: join(artifacts, 'a8-' + width + '-' + theme + '.png'),
              });
            }
          }
        }
        expect(wire).toBeDefined();
        await page.evaluate(() => {
          const stylesheet = document.querySelector<HTMLLinkElement>(
            'link[href="/managed/employee-account-entry.css"]',
          );
          if (!stylesheet) throw Error('Managed stylesheet is missing');
          stylesheet.disabled = true;
        });
        authorityStatus = 503;
        const firstWire = wire;
        firstWire?.close(1011);
        await page
          .getByRole('status')
          .filter({ hasText: '正在重新连接' })
          .waitFor();
        await editor(roots[1]!).waitFor({ state: 'hidden' });
        await page.evaluate(() => {
          const portal = document.createElement('div');
          portal.id = 'late-private-fixture';
          portal.textContent = 'Private portal during revalidation';
          document.body.append(portal);
        });
        await page.waitForFunction(() => {
          const portal = document.getElementById('late-private-fixture');
          return portal?.inert && !portal.getClientRects().length;
        });
        await vi.waitFor(() => {
          expect(wire).not.toBe(firstWire);
          expect(wire?.readyState).toBe(1);
        });
        wire?.emit(
          'message',
          Buffer.from(
            'allrice-account-v1 ' +
              JSON.stringify({
                type: 'directory',
                directory: { ...directory, revision: 2 },
              }),
          ),
          false,
        );
        await editor(roots[1]!).waitFor();
        expect(sockets).toHaveLength(2);
        wire?.emit(
          'message',
          Buffer.from('allrice-account-v1 {"type":"revoked"}'),
          false,
        );
        await page.waitForURL(
          (url) => url.searchParams.get('openError') === 'denied',
        );
        await editor(roots[1]!).waitFor({ state: 'hidden' });
        expect(errors).toEqual([]);
      } finally {
        await browser?.close();
        await gateway?.close();
        for (const socket of serverSockets) socket.destroy();
        if (listener.listening)
          await new Promise<void>((resolve) => listener.close(() => resolve()));
        await host.close();
      }
    },
  );
});
