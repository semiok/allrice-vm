import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from './esbuild-browser-fixture';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { expect, it, vi } from 'vitest';
import type { createAccountBlankIntents } from '../../../apps/web/lib/d-entry/account-workbench-browser';
import type { AccountWorkbenchDirectory } from '../../../apps/web/lib/d-entry/account-workbench';
import { openSessionPanel, subagentPanel } from './child-pane.browser-cases';
import { startInstalledProfile } from './installed-profile';
import { deliveryName } from './native-history.mjs';

type Seed = {
  sessionId: string;
  workspaceId: string;
  title: string;
  text: string;
  requestId?: string;
};

declare global {
  interface Window {
    __blankCreationIntents: ReturnType<typeof createAccountBlankIntents>;
    __sessionKeepaliveFixture: {
      ids: string[];
      remove(index: number): void;
      revoke(index: number): void;
      regrant(index: number): void;
      resetReadAuthority(): void;
      setSeats(seats: number): void;
      setLongTitle(index: number, title: string): void;
      logout(): void;
    };
    __sessionKeepalive: {
      background(): number[];
      refreshCatalog(): Promise<void>;
      live(): number[];
      retained(nativeId: string): Record<string, number>;
      state(
        nativeId: string,
      ): { openState: string; running: boolean } | undefined;
      sample(id: string): unknown;
      watchFirstFrame(id: string): void;
      firstFrame(): Promise<{
        frame: unknown;
        sameBinding: boolean;
        dropped: boolean;
        missing: boolean;
      }>;
    };
  }
}

it.skipIf(process.env.ALLRICE_RUN_BROWSER_INTEGRATION !== '1')(
  'mounts native cold and warm history, yields mux seats, and withdraws native leases',
  { timeout: 150_000 },
  async () => {
    const host = await startInstalledProfile(
      new URL('./fixtures/session-keepalive-client.js', import.meta.url),
      {
        stockLayout: true,
        hostFixture: {
          source: new URL(
            './fixtures/account-workbench-host.js',
            import.meta.url,
          ),
          patch: [
            {
              id: 'composition-test-fixture',
              config: { keepaliveHistoryCount: 51 },
            },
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
      await writeFile(join(fixture, 'release-a'), '');
      const seeds = await vi.waitFor(
        async () => {
          const rows = JSON.parse(
            await readFile(join(fixture, 'keepalive.json'), 'utf8'),
          ) as Seed[];
          expect(rows).toHaveLength(53);
          // Preserve the indices of the two separately seeded native fixtures.
          return [
            ...rows.slice(0, 15),
            ...rows.slice(51),
            ...rows.slice(15, 51),
          ];
        },
        { timeout: 15000 },
      );
      const browser = await chromium.launch({
        headless: true,
        executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
      });
      try {
        const context = await browser.newContext({
          viewport: { width: 1440, height: 900 },
        });
        const registry = await build({
          stdin: {
            contents: `import { createAccountBlankIntents } from "./apps/web/lib/d-entry/account-workbench-browser.ts";
              window.__blankCreationIntents = createAccountBlankIntents();`,
            resolveDir: process.cwd(),
          },
          bundle: true,
          write: false,
          loader: { '.module.css': 'empty', '.css': 'empty' },
          logLevel: 'silent',
        });
        await context.addInitScript({ content: registry.outputFiles[0]!.text });
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        await page.goto(host.authUrl);
        const proceed = page.getByRole('button', { name: /^(Continue|继续)$/ });
        if (await proceed.isVisible()) await proceed.click();
        function installFixture({
          seeds,
          ids,
          threadIds,
        }: {
          seeds: Seed[];
          ids: readonly [string, string, string, string, string, string];
          threadIds: string[];
        }) {
          const [
            organizationId,
            personId,
            vmId,
            workspaceId,
            employeeInstanceId,
            loginSessionId,
          ] = ids;

          const principal = { organizationId, personId, vmId };
          const version = crypto.randomUUID();
          const owner = new AbortController();
          let authority = new AbortController();
          const grants = seeds.map(() => new AbortController());
          const listeners = new Set<() => void>();
          const budgets = new Set<() => void>();
          let seats = 6;
          const roots = seeds.map((seed, i) => ({
            target: {
              ...principal,
              workspaceId,
              employeeInstanceId,
              threadId: threadIds[i]!,
              nativeSessionId: seed.sessionId,
              nativeWorkspaceId: seed.workspaceId,
            },
            signal: grants[i]!.signal,
          }));
          let hostSelection = roots[0]!;
          const first = hostSelection.target;
          let directory: AccountWorkbenchDirectory = {
            roots,
            workspace: {
              workspaceId,
              organizationId,
              viewerId: personId,
              employees: [
                {
                  id: employeeInstanceId,
                  employeeId: employeeInstanceId,
                  isDefault: true,
                  currentVersion: {
                    id: version,
                    manifest: { name: '验收员工' },
                  },
                  versions: [],
                },
              ],
              sessions: roots.map(({ target }, i) => ({
                id: target.threadId,
                title: seeds[i]!.title,
                ownerId: personId,
                visibility: 'private',
                employeeAssignmentId: employeeInstanceId,
                employeeVersionId: version,
                archivedAt: null,
                updatedAt: new Date().toISOString(),
              })),
              employeeProfiles: [],
              sessionModels: [],
              canAdminister: false,
            },
          };
          window.__ALLRICE_ACCOUNT_WORKBENCH__ = {
            principal,
            loginSessionId,
            signal: owner.signal,
            queryReadAuthority: () => authority.signal,
            sessionMuxBudget: {
              seats: () => seats,
              subscribe(listener) {
                budgets.add(listener);
                return () => budgets.delete(listener);
              },
            },
            sessionDisplayAuthority: () => ({
              login: loginSessionId,
              hostGeneration: 'fixture-host',
              signal: owner.signal,
            }),
            initial: {
              workspaceId,
              employeeInstanceId,
              threadId: first.threadId,
            },
            sidebar: { openEmployeeSettings() {} },
            async readTeamAccess(root, signal) {
              signal.throwIfAborted();
              if (root.nativeSessionId !== seeds[15]!.sessionId)
                throw new DOMException(
                  'No fixture team grant',
                  'NotAllowedError',
                );
              return { epoch: version };
            },
            async readDelegationTeam(root, signal) {
              signal.throwIfAborted();
              return {
                lead: { ...root, employeeName: '验收员工' },
                leadRunning: false,
                tasks: [],
              };
            },
            getDirectory: () => directory,
            subscribeDirectory(listener) {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
            isHostSelectionCurrent(target) {
              return (
                hostSelection.target === target && !hostSelection.signal.aborted
              );
            },
            async openThread(selection, options) {
              options.signal.throwIfAborted();
              const chosen = directory.roots.find(
                ({ target }) => target.threadId === selection.threadId,
              );
              if (!chosen || chosen.signal.aborted)
                throw Error('Unknown fixture root');
              hostSelection = chosen;
              return chosen.target.threadId;
            },
          };
          window.__sessionKeepaliveFixture = {
            ids: seeds.map(({ sessionId }) => sessionId),
            remove(index) {
              const { threadId } = roots[index]!.target;
              directory = {
                roots: directory.roots.filter(
                  ({ target }) => target.threadId !== threadId,
                ),
                workspace: {
                  ...directory.workspace,
                  sessions: directory.workspace.sessions.filter(
                    ({ id }) => id !== threadId,
                  ),
                },
              };
              for (const listener of listeners) listener();
            },
            revoke: (index) => grants[index]!.abort(),
            regrant(index) {
              grants[index] = new AbortController();
              roots[index] = {
                ...roots[index]!,
                signal: grants[index]!.signal,
              };
              directory = {
                ...directory,
                roots: directory.roots.map((root) =>
                  root.target === roots[index]!.target ? roots[index]! : root,
                ),
              };
              for (const listener of listeners) listener();
            },
            setLongTitle(index, title) {
              directory = {
                ...directory,
                workspace: {
                  ...directory.workspace,
                  sessions: directory.workspace.sessions.map((row) =>
                    row.id === roots[index]!.target.threadId
                      ? {
                          ...row,
                          title,
                          nativeTask: { state: 'failed', terminalTurn: 1 },
                        }
                      : row,
                  ),
                },
              };
              listeners.forEach((listener) => listener());
            },
            setSeats(value) {
              seats = value;
              budgets.forEach((listener) => listener());
            },
            resetReadAuthority() {
              authority.abort();
              authority = new AbortController();
            },
            logout: () => owner.abort('sign-in'),
          };
        }
        // The installed profile fixture skips the production account-entry
        // bootstrap. Apply its real storage adapter before either tab loads DSH.
        const storageAdapter = fileURLToPath(
          new URL('../src/employee-draft-storage.ts', import.meta.url),
        );
        const storage = await build({
          stdin: {
            contents: `import { installAccountWorkbenchDraftStorage } from ${JSON.stringify(storageAdapter)};
              installAccountWorkbenchDraftStorage(window.__ALLRICE_ACCOUNT_WORKBENCH__);`,
            resolveDir: process.cwd(),
          },
          bundle: true,
          format: 'iife',
          write: false,
        });
        const accountIds = Array.from({ length: 6 }, () => randomUUID());
        const threadIds = seeds.map(() => randomUUID());
        await context.addInitScript({
          content: `(${installFixture.toString()})(${JSON.stringify({
            seeds,
            ids: accountIds,
            threadIds,
          })});\n${storage.outputFiles[0]!.text}`,
        });
        const queueUrl = (url: URL) =>
          url.pathname === '/api/v1/me/native-task-queue';
        await page.route(queueUrl, (route) => {
          const id = new URL(route.request().url()).searchParams.get(
            'threadId',
          );
          const firstPrompt =
            id === threadIds[3]
              ? {
                  requestId: seeds[3]!.requestId,
                  text: seeds[3]!.text,
                  state: 'failed',
                  nativeAccepted: true,
                }
              : id === threadIds[0]
                ? {
                    requestId: 'isolated-first-prompt',
                    text: '提交失败的首问',
                    state: 'failed',
                    nativeAccepted: false,
                  }
                : undefined;
          return route.fulfill({
            json: { activeLimit: 16, tasks: [], nextCursor: null, firstPrompt },
          });
        });
        await page.route(/\/deliverables\?.*projection=unread/, (route) =>
          route.fulfill({ json: { viewerId: accountIds[1], objectIds: [] } }),
        );

        let hiddenFromCatalog: string | undefined;
        await page.route('**/api/session/list', async (route) => {
          if (!hiddenFromCatalog) return route.fallback();
          const response = await route.fetch();
          const json = await response.json();
          json.result.value.items = json.result.value.items.filter(
            ({ sessionId }: { sessionId: string }) =>
              sessionId !== hiddenFromCatalog,
          );
          await route.fulfill({ response, json });
        });
        const followOpens: string[] = [];
        const followCancels: string[] = [];
        let connectionIds = new Map<string, string>();
        const referenceErrors: string[] = [];
        const browserErrors: string[] = [];
        let delaySession: string | undefined;
        const cold = Promise.withResolvers<void>();
        const delayedHistory = Promise.withResolvers<void>();
        const teamHistory = Promise.withResolvers<void>();
        const childId = 'session-00000000-0000-4000-8000-000000000037';
        let childTimeouts = 0;
        let failChildOnce = true;
        let denyMainOnce: string | undefined;
        await page.routeWebSocket(/\/api\/remote\.mux/, (socket) => {
          const upstream = socket.connectToServer();
          const streams = new Map<string, string>();
          connectionIds = streams;
          const delayed = new Set<string>();
          socket.onMessage((data) => {
            const frame =
              typeof data === 'string' && data.startsWith('{')
                ? JSON.parse(data)
                : {};
            if (frame.type === 'open' && frame.endpoint === 'session/follow') {
              const address = frame.payload.args.request.address;
              const id = address.sessionId ?? address.childSessionId;
              if (id === denyMainOnce) {
                denyMainOnce = undefined;
                socket.send(
                  JSON.stringify({
                    type: 'error',
                    streamId: frame.streamId,
                    error: {
                      code: 'gateway/forbidden',
                      message: 'History withdrawn',
                      details: {},
                    },
                  }),
                );
                return;
              }
              if (id === childId && failChildOnce) {
                failChildOnce = false;
                childTimeouts++;
                socket.send(
                  JSON.stringify({
                    type: 'error',
                    streamId: frame.streamId,
                    error: {
                      code: 'gateway/unavailable',
                      message: 'History temporarily timed out',
                      details: {},
                    },
                  }),
                );
                return;
              }
              streams.set(frame.streamId, id);
              followOpens.push(id);
              if (delaySession && id === delaySession)
                delayed.add(frame.streamId);
            } else if (frame.type === 'cancel') {
              const id = streams.get(frame.streamId);
              if (id) followCancels.push(id);
              streams.delete(frame.streamId);
            }
            upstream.send(data);
          });
          upstream.onMessage((data) => {
            const { streamId } =
              typeof data === 'string' && data.startsWith('{')
                ? JSON.parse(data)
                : {};
            if (delayed.has(streamId)) {
              void delayedHistory.promise.then(() => {
                if (streams.has(streamId)) socket.send(data);
              });
              return;
            }
            if (streams.get(streamId) === seeds[1]!.sessionId)
              void cold.promise.then(() => {
                if (streams.has(streamId)) socket.send(data);
              });
            else if (streams.get(streamId) === seeds[15]!.sessionId)
              void teamHistory.promise.then(() => {
                if (streams.has(streamId)) socket.send(data);
              });
            else socket.send(data);
          });
        });
        page.on('console', (message) => {
          if (['error', 'warning'].includes(message.type()))
            browserErrors.push(
              message.text().split('\n', 2).join('\n').slice(0, 450),
            );
          if (/session reference.*is released/i.test(message.text()))
            referenceErrors.push(message.text().split('\n', 1)[0]!);
        });
        page.on('pageerror', (error) => {
          browserErrors.push(error.message);
          if (/session reference.*is released/i.test(error.message))
            referenceErrors.push(error.message);
        });

        await page.goto(host.origin);
        expect(
          await page.evaluate(() => ({
            fixture: Boolean(window.__sessionKeepaliveFixture),
            workbench: Boolean(window.__ALLRICE_ACCOUNT_WORKBENCH__),
          })),
        ).toEqual({ fixture: true, workbench: true });
        const show = (index: number) =>
          page.getByText(seeds[index]!.title, { exact: true }).first().click();
        async function history(index: number) {
          await page
            .locator('[data-chat-flow]')
            .getByText(seeds[index]!.text, { exact: true })
            .waitFor()
            .catch(async (error: unknown) => {
              throw Error(
                JSON.stringify({
                  index,
                  browserErrors,
                  followOpens,
                  visible: (await page.locator('body').innerText()).slice(
                    0,
                    1200,
                  ),
                }),
                { cause: error },
              );
            });
        }
        const background = () =>
          page.evaluate(() => window.__sessionKeepalive.background());
        const bootStarted = performance.now();
        await history(0);
        const initialFrameMs = performance.now() - bootStarted;
        const localFailure = page.locator(
          '[data-allrice-first-prompt="failed"] [role="alert"]',
        );
        await localFailure
          .getByText('首条消息处理失败。', { exact: true })
          .waitFor();
        expect(
          await localFailure.evaluate((node) => {
            const { borderRadius, paddingInlineStart, backgroundColor } =
              getComputedStyle(node);
            const notice = node.getBoundingClientRect();
            const composer = document
              .querySelector('[data-composer-card]')!
              .getBoundingClientRect();
            return {
              aligned:
                Math.abs(composer.left - notice.left) <= 0.5 &&
                Math.abs(composer.width - notice.width) <= 0.5,
              padded: parseFloat(paddingInlineStart) > 0,
              rounded: parseFloat(borderRadius) > 0,
              colored: backgroundColor !== 'rgba(0, 0, 0, 0)',
            };
          }),
        ).toEqual({
          aligned: true,
          padded: true,
          rounded: true,
          colored: true,
        });
        const overflow = page.getByRole('button', {
          name: `展开其余 ${seeds.length - 5} 个会话`,
        });
        await overflow.click();
        await show(1);
        const nativeHeader = page
          .locator('header[data-window-drag="true"]')
          .filter({ hasText: seeds[1]!.title });
        await nativeHeader.waitFor();
        await nativeHeader
          .locator('[data-conversation-header-corner] button')
          .first()
          .waitFor();
        const loading = page
          .locator('[data-chat-flow]')
          .getByText('载入历史…', { exact: true });
        await loading.waitFor();
        const placement = await loading.evaluate((node) => {
          const flow = node.closest('[data-chat-flow]')!;
          const scroll = flow.parentElement!;
          const column = flow.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(node);
          const text = range.getBoundingClientRect();
          return {
            flowTop: column.top - scroll.getBoundingClientRect().top,
            nativePadding: Number.parseFloat(
              getComputedStyle(scroll).paddingBlockStart,
            ),
            textStart: text.left - column.left,
            textTop: text.top - column.top,
            blockSize: node.getBoundingClientRect().height,
            lineHeight: Number.parseFloat(getComputedStyle(node).lineHeight),
          };
        });
        expect(placement.flowTop).toBeCloseTo(placement.nativePadding, 0);
        expect(placement.textStart).toBeCloseTo(0, 0);
        expect(placement.textTop).toBeGreaterThanOrEqual(0);
        expect(placement.textTop).toBeLessThan(placement.lineHeight);
        expect(placement.blockSize).toBeCloseTo(placement.lineHeight, 0);
        expect(await page.locator('[data-composer-card]:visible').count()).toBe(
          0,
        );
        expect(
          await page
            .getByRole('heading', { name: seeds[1]!.title, exact: true })
            .count(),
        ).toBe(0);
        cold.resolve();
        await history(1);
        await show(2);
        await history(2);
        const nativeFailureReceipt = page.waitForResponse((response) => {
          const url = new URL(response.url());
          return (
            queueUrl(url) && url.searchParams.get('threadId') === threadIds[3]
          );
        });
        await show(3);
        await history(3);
        await page
          .locator('[data-chat-flow-kind="turn-error"]')
          .getByRole('status')
          .getByText('HTTP_400', { exact: true })
          .waitFor()
          .catch(async (error: unknown) => {
            throw Error(await page.locator('[data-chat-flow]').innerText(), {
              cause: error,
            });
          });
        expect(await (await nativeFailureReceipt).json()).toMatchObject({
          firstPrompt: {
            state: 'failed',
            requestId: seeds[3]!.requestId,
            nativeAccepted: true,
          },
        });
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        );
        expect(
          await page.getByText('首条消息处理失败。', { exact: true }).count(),
        ).toBe(0);
        await expect.poll(background).toEqual([0, 1, 2]);
        expect(
          await page.evaluate(() => window.__sessionKeepalive.live()),
        ).toEqual([3]);

        for (const i of [0, 1, 2, 3, 2, 1, 0]) {
          const id = seeds[i]!.sessionId;
          const count = followOpens.filter(
            (followed) => followed === id,
          ).length;
          await page.evaluate(
            (id) => window.__sessionKeepalive.watchFirstFrame(id),
            id,
          );
          await show(i);
          const first = await page.evaluate(() =>
            window.__sessionKeepalive.firstFrame(),
          );
          await history(i);
          expect(first).toEqual({
            frame: await page.evaluate(
              (id) => window.__sessionKeepalive.sample(id),
              id,
            ),
            sameBinding: true,
            dropped: false,
            missing: false,
          });
          expect(
            followOpens.filter((followed) => followed === id),
          ).toHaveLength(count);
        }
        expect(referenceErrors).toEqual([]);
        await page.evaluate(() => window.__sessionKeepaliveFixture.setSeats(2));
        await expect.poll(background).toEqual([1, 2]);
        await expect.poll(() => followCancels).toContain(seeds[3]!.sessionId);

        delaySession = seeds[4]!.sessionId;
        await show(4);
        await loading.waitFor();
        await expect.poll(() => followOpens).toContain(delaySession);
        const delayedId = delaySession;
        expect(
          await page.evaluate(
            (id) => window.__sessionKeepalive.state(id),
            delayedId,
          ),
        ).toEqual({ openState: 'loading', running: true });
        await show(1);
        await history(1);
        const retainedLoading = await page.evaluate(
          (id) => window.__sessionKeepalive.retained(id),
          delayedId,
        );
        expect(retainedLoading.mainView).toBeUndefined();
        expect(retainedLoading.allriceAccountBackground).toBeUndefined();
        // Native command and skill catalogs may still own their opening reads.
        delayedHistory.resolve();
        await expect.poll(() => followCancels).toContain(delayedId);
        delaySession = undefined;

        // Compare both running frames at the same wall time so elapsed text cannot tick between them.
        await page.clock.setFixedTime(Date.now());
        await show(4);
        await history(4);
        await show(1);
        await history(1);
        expect(await background()).toContain(4);
        const runningFollows = followOpens.filter((id) => id === delayedId);
        await page.evaluate(
          (id) => window.__sessionKeepalive.watchFirstFrame(id),
          delayedId,
        );
        await show(4);
        const runningFrame = await page.evaluate(() =>
          window.__sessionKeepalive.firstFrame(),
        );
        expect(runningFrame).toEqual({
          frame: await page.evaluate(
            (id) => window.__sessionKeepalive.sample(id),
            delayedId,
          ),
          sameBinding: true,
          dropped: false,
          missing: false,
        });
        expect(followOpens.filter((id) => id === delayedId)).toEqual(
          runningFollows,
        );
        await page.clock.setSystemTime(Date.now());
        await show(1);
        await history(1);
        await writeFile(join(fixture, 'release-keepalive-run'), '');
        await page
          .getByRole('treeitem', { name: /保活会话 5/ })
          .locator('[data-state="done"]')
          .waitFor();

        denyMainOnce = seeds[5]!.sessionId;
        await show(5);
        await page
          .getByRole('status')
          .filter({ hasText: '当前会话不可用' })
          .waitFor();
        expect(await background()).not.toContain(5);
        await show(3);
        await history(3);

        hiddenFromCatalog = seeds[10]!.sessionId;
        await page.evaluate(() => window.__sessionKeepalive.refreshCatalog());
        await show(10);
        const retryOpen = page
          .getByRole('button', { name: '重试', exact: true })
          .filter({ visible: true });
        await retryOpen.waitFor({ timeout: 9000 });
        const notice = page.getByRole('status').filter({
          hasText: '暂时无法打开会话',
        });
        const noticeStyle = await notice.evaluate((element) => {
          const style = getComputedStyle(element);
          const bounds = element.getBoundingClientRect();
          const column = element.parentElement!.getBoundingClientRect();
          return {
            font: style.fontSize,
            inFlow: !['absolute', 'fixed'].includes(style.position),
            centered:
              Math.abs(
                bounds.left + bounds.right - column.left - column.right,
              ) < 1,
          };
        });
        expect(noticeStyle).toEqual({
          font: '13px',
          inFlow: true,
          centered: true,
        });
        hiddenFromCatalog = undefined;
        await retryOpen.click();
        await history(10);
        await show(3);
        await history(3);

        const longTitle =
          '首字不能被状态挡住，跟踪非常长的历史标题在侧栏里的几何位置';
        await page.evaluate(
          (title) => window.__sessionKeepaliveFixture.setLongTitle(6, title),
          longTitle,
        );
        const row = page.getByRole('treeitem', { name: /首字不能被状态挡住/ });
        const geometry = () =>
          row.evaluate((node) => {
            const icon = node.children[0]!.querySelector(
              '[data-session-outcome]',
            )!.getBoundingClientRect();
            const title = node.children[1] as HTMLSpanElement;
            const range = document.createRange();
            range.setStart(title.firstChild!, 0);
            range.setEnd(title.firstChild!, 1);
            return {
              gap: range.getBoundingClientRect().left - icon.right,
              scroll: title.scrollLeft,
              overflow: getComputedStyle(title).textOverflow,
            };
          });
        for (const reducedMotion of ['no-preference', 'reduce'] as const) {
          await page.emulateMedia({ reducedMotion });
          await page.mouse.move(700, 60);
          await row.hover();
          await expect
            .poll(async () => (await geometry()).scroll)
            .toBeGreaterThan(8);
          // Select while the native marquee is still displaced under the pointer.
          await row.press('Enter');
          await row.and(page.locator('[aria-selected="true"]')).waitFor();
          expect(await geometry()).toMatchObject({
            scroll: 0,
            overflow: 'ellipsis',
          });
          expect((await geometry()).gap).toBeGreaterThanOrEqual(0);
          await page.mouse.move(700, 60);
          await row.hover();
          await history(6);
          expect(await geometry()).toMatchObject({
            scroll: 0,
            overflow: 'ellipsis',
          });
          expect((await geometry()).gap).toBeGreaterThanOrEqual(0);
          await show(3);
          await history(3);
        }

        await show(16);
        await history(16);
        const document = page.locator('[data-chat-flow]');
        await document.getByText(deliveryName, { exact: true }).waitFor();
        await document
          .locator('[data-chat-flow-kind="turn-process"]')
          .first()
          .waitFor();
        await show(3);
        await history(3);
        const documentId = seeds[16]!.sessionId;
        const documentFollows = followOpens.filter(
          (id) => id === documentId,
        ).length;
        await page.evaluate(
          (id) => window.__sessionKeepalive.watchFirstFrame(id),
          documentId,
        );
        await show(16);
        expect(
          await page.evaluate(() => window.__sessionKeepalive.firstFrame()),
        ).toEqual({
          frame: await page.evaluate(
            (id) => window.__sessionKeepalive.sample(id),
            documentId,
          ),
          sameBinding: true,
          dropped: false,
          missing: false,
        });
        expect(followOpens.filter((id) => id === documentId)).toHaveLength(
          documentFollows,
        );
        await show(3);
        await history(3);

        const second = await context.newPage();
        second.setDefaultTimeout(8000);
        try {
          await second.goto(host.origin);
          await second
            .locator('[data-chat-flow]')
            .getByText(seeds[0]!.text, { exact: true })
            .waitFor();
          await second
            .getByText(seeds[2]!.title, { exact: true })
            .first()
            .click();
          await second
            .locator('[data-chat-flow]')
            .getByText(seeds[2]!.text, { exact: true })
            .waitFor();
          await history(3);
          expect(
            await page.evaluate(() => window.__sessionKeepalive.live()),
          ).toEqual([3]);
          expect(
            await second.evaluate(() => window.__sessionKeepalive.live()),
          ).toEqual([2]);
          const saved = (tab: typeof page) =>
            tab.evaluate(
              () =>
                JSON.parse(localStorage.getItem('dsh.sessions.current') ?? '{}')
                  .sessionId,
            );
          expect(await saved(page)).toBe(seeds[3]!.sessionId);
          expect(await saved(second)).toBe(seeds[2]!.sessionId);
          const intentScope = crypto.randomUUID();
          const claim = (
            tab: typeof page,
            anchor: string,
            scope = intentScope,
          ) =>
            tab.evaluate(
              ({ scope, anchor }) =>
                window.__blankCreationIntents.claim(
                  scope,
                  anchor,
                  false,
                  new AbortController().signal,
                  () => true,
                ),
              { scope, anchor },
            );
          const [first, repeat] = await Promise.all([
            claim(page, 'original-anchor'),
            claim(second, 'original-anchor'),
          ]);
          expect(repeat).toBe(first);
          await page.evaluate(
            ({ scope, first }) =>
              window.__blankCreationIntents.change(
                scope,
                first,
                'sending',
                new AbortController().signal,
                'fixture-first-request',
              ),
            { scope: intentScope, first },
          );
          expect(await claim(second, 'other-anchor')).not.toBe(first);
          await second.reload();
          const afterSend = await claim(second, first);
          expect(afterSend).not.toBe(first);
          const transition = (
            phase: 'sending' | 'retired' | 'accepted',
            requestId: string,
          ) =>
            page.evaluate(
              ({ scope, first, phase, requestId }) =>
                window.__blankCreationIntents.change(
                  scope,
                  first,
                  phase,
                  new AbortController().signal,
                  requestId,
                ),
              { scope: intentScope, first, phase, requestId },
            );
          await transition('retired', 'fixture-first-request');
          const nextFromSameAnchor = await claim(second, 'original-anchor');
          expect(nextFromSameAnchor).not.toBe(first);
          await transition('sending', 'fixture-retry-request');
          await transition('retired', 'fixture-first-request');
          await second.reload();
          expect(await claim(second, first)).toBe(afterSend);
          await transition('accepted', 'fixture-retry-request');
          expect(await claim(second, 'original-anchor')).toBe(
            nextFromSameAnchor,
          );
          expect(await claim(second, first)).not.toBe(first);

          const staleScope = crypto.randomUUID();
          await Promise.all(
            [page, second].map((tab) =>
              tab.evaluate((key) => {
                const get = Storage.prototype.getItem;
                Storage.prototype.getItem = function (name) {
                  return this === localStorage && name === key
                    ? null
                    : get.call(this, name);
                };
              }, 'allrice:account-new:' + staleScope),
            ),
          );
          // Independent renderers can hold stale Web Storage reads even when the
          // callbacks run under a shared Web Lock.
          const [winner, competitor] = await Promise.all([
            claim(page, 'stale-anchor', staleScope),
            claim(second, 'stale-anchor', staleScope),
          ]);
          expect(competitor).toBe(winner);

          const legacyScope = crypto.randomUUID();
          const legacyIntentId = crypto.randomUUID();
          const legacyKey = 'allrice:account-new:' + legacyScope;
          await page.evaluate(
            ({ key, id }) =>
              localStorage.setItem(
                key,
                JSON.stringify({ id, anchor: 'legacy-anchor' }),
              ),
            { key: legacyKey, id: legacyIntentId },
          );
          expect(
            await page.evaluate(
              ({ scope, id }) =>
                window.__blankCreationIntents.readIntent(
                  scope,
                  id,
                  new AbortController().signal,
                ),
              { scope: legacyScope, id: legacyIntentId },
            ),
          ).toMatchObject({ id: legacyIntentId, phase: 'empty' });
          await page.evaluate((key) => localStorage.removeItem(key), legacyKey);
          expect(await claim(second, 'legacy-anchor', legacyScope)).toBe(
            legacyIntentId,
          );
        } finally {
          await second.close();
        }

        expect(
          await page.evaluate(() => {
            window.__sessionKeepaliveFixture.remove(1);
            return window.__sessionKeepalive.background();
          }),
        ).not.toContain(1);
        expect(
          await page.evaluate(() => {
            window.__sessionKeepaliveFixture.resetReadAuthority();
            return window.__sessionKeepalive.background();
          }),
        ).toEqual([]);
        await show(7);
        await history(7);
        expect(await background()).toContain(3);
        await page.evaluate(() => window.__sessionKeepaliveFixture.revoke(3));
        await expect.poll(background).not.toContain(3);
        await show(14);
        await history(14);
        expect(
          await page
            .locator('[data-slot="conversation.session.header"] nav')
            .innerText(),
        ).toContain(seeds[14]!.title);
        expect(
          await page
            .locator('[data-slot="conversation.session.header"] nav')
            .innerText(),
        ).not.toContain('abcdefab-1234-4123-a123-abcdefabcdef');
        await show(15);
        await loading.waitFor();
        const teamHeader = page
          .locator('[data-slot="main.conversation"]')
          .filter({
            has: page.locator(
              `[data-conversation-content][data-conversation-session="${seeds[15]!.sessionId}"]`,
            ),
          })
          .locator('header[data-window-drag="true"]');
        const teamAction = teamHeader.getByRole('button', {
          name: '智能体团队',
          exact: true,
        });
        const activityToggle = teamHeader.locator(
          '[data-session-panel-toggle]',
        );
        const filesAction = teamHeader.getByRole('button', {
          name: '交付成果',
          exact: true,
        });
        const materialsAction = teamHeader.getByRole('button', {
          name: '企业资料',
          exact: true,
        });
        const cornerAction = teamHeader
          .locator('[data-conversation-header-corner] button')
          .first();
        const headerActions = [
          teamAction,
          activityToggle,
          filesAction,
          materialsAction,
          cornerAction,
        ];
        await Promise.all(headerActions.map((action) => action.waitFor()));
        await expect
          .poll(() => teamHeader.locator('nav').innerText())
          .toBe(seeds[15]!.title);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const actionPositions = () =>
          Promise.all(headerActions.map((action) => action.boundingBox()));
        const coldActions = await actionPositions();
        const coldTitle = await teamHeader.locator('nav').innerText();
        expect(await loading.isVisible()).toBe(true);
        teamHistory.resolve();
        await history(15);
        expect(
          await actionPositions(),
          JSON.stringify({
            coldTitle,
            currentTitle: await teamHeader.locator('nav').innerText(),
          }),
        ).toEqual(coldActions);
        await openSessionPanel(page);
        const childRows = subagentPanel(page).locator('[data-activity-row]');
        await expect.poll(() => childRows.count()).toBe(1);
        expect(await childRows.first().getAttribute('data-activity-row')).toBe(
          childId,
        );
        await childRows.first().locator(':scope > button').first().click();
        const child = page.locator('[data-sidebar-chat]:visible');
        await child
          .getByRole('button', { name: '重试', exact: true })
          .waitFor();
        await child
          .getByText('请独立核对三条销售记录。', { exact: true })
          .waitFor();
        expect(childTimeouts).toBe(1);
        expect(
          await page.evaluate(
            (id) => window.__sessionKeepalive.retained(id),
            childId,
          ),
        ).toMatchObject({ allriceChildHistory: 1 });
        await page.evaluate(() => window.__sessionKeepaliveFixture.revoke(15));
        await child.waitFor({ state: 'hidden' });
        const withdrawnParent = seeds[15]!.sessionId;
        await expect
          .poll(() =>
            page.evaluate(
              (id) => window.__sessionKeepalive.retained(id),
              withdrawnParent,
            ),
          )
          .toEqual({});
        await expect
          .poll(() =>
            page.evaluate(
              (id) => window.__sessionKeepalive.retained(id),
              childId,
            ),
          )
          .toEqual({});
        await expect
          .poll(() => page.evaluate(() => window.__sessionKeepalive.live()))
          .toEqual([]);
        const parked = 14;
        await expect.poll(background).toContain(parked);
        const parkedId = seeds[parked]!.sessionId;
        await expect
          .poll(() =>
            page.evaluate(
              (id) => window.__sessionKeepalive.state(id)?.openState,
              parkedId,
            ),
          )
          .toBe('open');
        await page.evaluate(
          (index) => window.__sessionKeepaliveFixture.revoke(index),
          parked,
        );
        await expect
          .poll(() =>
            page.evaluate(
              (id) => window.__sessionKeepalive.retained(id),
              parkedId,
            ),
          )
          .toEqual({});
        const parkedFollows = followOpens.filter(
          (id) => id === parkedId,
        ).length;
        await page.evaluate(
          (index) => window.__sessionKeepaliveFixture.regrant(index),
          parked,
        );
        await show(parked);
        await history(parked);
        expect(followOpens.filter((id) => id === parkedId)).toHaveLength(
          parkedFollows + 1,
        );
        const priorFollows = followOpens.filter(
          (id) => id === withdrawnParent,
        ).length;
        await page.evaluate(async () => {
          window.__sessionKeepaliveFixture.regrant(15);
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
        });
        expect(followOpens.filter((id) => id === withdrawnParent)).toHaveLength(
          priorFollows,
        );
        expect(
          await page.evaluate(
            (id) => window.__sessionKeepalive.retained(id),
            childId,
          ),
        ).toEqual({});
        await show(15);
        await history(15);
        expect(followOpens.filter((id) => id === withdrawnParent)).toHaveLength(
          priorFollows + 1,
        );
        // Measure the installed controller on a clean document at each size.
        // These counters describe the loopback native Host, whose model is a fixture.
        const journalReads: string[] = [];
        page.on('request', (request) => {
          const path = new URL(request.url()).pathname;
          if (/\/api\/session\/(?:events|page|projections|list)$/.test(path))
            journalReads.push(path);
        });
        const indexes = seeds.flatMap((_, i) =>
          i === 14 || i === 15 || i === 16 ? [] : [i],
        );
        const samples = [];
        for (const count of [1, 8, 13, 50]) {
          if (await overflow.isVisible()) await overflow.click();
          await show(0);
          await history(0);
          const before = performance.now();
          const opens = followOpens.length;
          const rpc = journalReads.length;
          const closes = followCancels.length;
          await page.reload();
          await history(0);
          const reloadFrameMs = performance.now() - before;
          if (count > 1 && (await overflow.isVisible())) await overflow.click();
          await page.evaluate(() =>
            window.__sessionKeepaliveFixture.setSeats(12),
          );
          for (const index of indexes.slice(1, count)) {
            await show(index);
            await history(index);
            expect(connectionIds.size).toBeLessThanOrEqual(13);
          }
          const coldOpens = followOpens.length - opens;
          const coldRpc = journalReads.length - rpc;
          const backgroundLeases = (await background()).length;
          const last = indexes[count - 1]!;
          const warmIndex = indexes[Math.max(0, count - 2)]!;
          const warmStart = performance.now();
          const warmOpens = followOpens.length;
          const warmRpc = journalReads.length;
          if (warmIndex !== last) {
            await show(warmIndex);
            await history(warmIndex);
          }
          expect(followOpens.length - warmOpens).toBe(0);
          const warmFrameMs =
            count > 1 ? performance.now() - warmStart : undefined;
          const warmHistoryRpc =
            count > 1 ? journalReads.length - warmRpc : undefined;
          let evictedReopenMs: number | undefined;
          if (count === 50) {
            expect(backgroundLeases).toBe(12);
            const coldStart = performance.now();
            const evictedOpens = followOpens.length;
            await show(0);
            await history(0);
            evictedReopenMs = performance.now() - coldStart;
            expect(followOpens.length - evictedOpens).toBe(1);
          }
          samples.push({
            count,
            initialFrameMs,
            reloadFrameMs,
            coldOpens,
            coldRpc,
            warmFollowOpens: count > 1 ? 0 : undefined,
            warmRpc: warmHistoryRpc,
            warmFrameMs,
            connections: connectionIds.size,
            backgroundLeases,
            evictedReopenMs,
            followCancels: followCancels.length - closes,
          });
        }
        console.info('MET-309 U5-A native history', JSON.stringify(samples));
        await show(9);
        await history(9);

        const fromHistory = await page.evaluateHandle(() => {
          const port = window.__ALLRICE_ACCOUNT_WORKBENCH__!;
          const originalIntent = port.blankCreationIntent;
          const originalOpen = port.openThread;
          const hold = Promise.withResolvers<'empty'>();
          let reads = 0;
          let creations = 0;
          port.blankCreationIntent = () => {
            reads++;
            return hold.promise;
          };
          port.openThread = (target, options) => {
            if (!options.create)
              return originalOpen.call(port, target, options);
            creations++;
            return new Promise((_, reject) => {
              const { signal } = options;
              if (signal.aborted) reject(signal.reason);
              else
                signal.addEventListener('abort', () => reject(signal.reason), {
                  once: true,
                });
            });
          };
          return {
            status: () => ({ reads, creations }),
            release() {
              port.blankCreationIntent = originalIntent;
              port.openThread = originalOpen;
              hold.resolve('empty');
            },
          };
        });
        try {
          await page
            .getByRole('button', { name: /验收员工.*开新会话/ })
            .click();
          const local = page.locator('[data-allrice-session-draft]');
          const input = local.getByRole('textbox');
          await input.waitFor().catch(async (cause: unknown) => {
            throw Error(
              JSON.stringify({
                browserErrors,
                ui: (await page.locator('body').ariaSnapshot()).slice(0, 4500),
              }),
              { cause },
            );
          });
          expect(await fromHistory.evaluate((gate) => gate.status())).toEqual({
            reads: 0,
            creations: 0,
          });
          await input.fill('保活切换中的草稿首问');
          await local.getByRole('button', { name: '发送消息' }).click();
          await expect
            .poll(() => fromHistory.evaluate((gate) => gate.status()))
            .toEqual({ reads: 0, creations: 1 });
          expect(await local.getAttribute('data-allrice-session-draft')).toBe(
            '',
          );
          expect(
            await page
              .locator(
                `[data-conversation-session="${seeds[9]!.sessionId}"] [data-composer-input][contenteditable="true"]`,
              )
              .isVisible(),
          ).toBe(false);
          await show(9);
          await history(9);
        } finally {
          await fromHistory.evaluate((gate) => gate.release());
          await fromHistory.dispose();
        }

        await page.setViewportSize({ width: 390, height: 844 });
        const mobileHeader = page.locator('header[data-window-drag="true"]');
        const back = mobileHeader.getByRole('button', {
          name: '展开侧边栏',
          exact: true,
        });
        const backGlyph = back.locator('svg');
        const panelGlyph = mobileHeader.locator(
          '[data-sidebar-right-expand] svg',
        );
        const glyphStyle = (glyph: typeof backGlyph) =>
          glyph.evaluate((node) => {
            const { width, height, strokeWidth, color } =
              getComputedStyle(node);
            return { width, height, strokeWidth, color };
          });
        await expect
          .poll(() => glyphStyle(backGlyph))
          .toEqual(await glyphStyle(panelGlyph));
        const chevron = 'dsw-icon-chevron-left-outline-regular';
        expect(await backGlyph.locator('use').getAttribute('href')).toBe(
          '#' + chevron,
        );
        const artwork = page.locator('symbol[id="' + chevron + '"]');
        expect(await artwork.getAttribute('viewBox')).toBe('1 1 14 14');
        expect(await artwork.locator('path').getAttribute('d')).toBeTruthy();
        await back.click();
        await page.getByRole('dialog', { name: '任务与历史' }).waitFor();
        expect(
          await page.evaluate(() => {
            window.__sessionKeepaliveFixture.logout();
            return window.__sessionKeepalive.background();
          }),
        ).toEqual([]);
        expect(
          referenceErrors,
          JSON.stringify(
            seeds.map(({ sessionId, title }) => ({ sessionId, title })),
          ),
        ).toEqual([]);

        const promptPage = await context.newPage();
        try {
          await promptPage.clock.install();
          let accepted = false;
          const text = '等待原始首问回执';
          await promptPage.route(queueUrl, (route) =>
            route.fulfill({
              json: {
                activeLimit: 16,
                tasks: [],
                nextCursor: null,
                firstPrompt: {
                  requestId: 'checking-original-prompt',
                  text,
                  state: accepted ? 'running' : 'recovering',
                  nativeAccepted: accepted,
                },
              },
            }),
          );
          await promptPage.goto(host.origin);
          const echo = promptPage.locator(
            '[data-allrice-first-prompt] [data-role="user"]',
          );
          const checking = promptPage.getByRole('button', { name: '核对状态' });
          await echo.filter({ hasText: text }).waitFor();
          expect(await checking.count()).toBe(0);
          await promptPage.clock.fastForward(4_000);
          await checking.waitFor();
          expect(
            await promptPage
              .locator('[data-allrice-first-prompt="checking"]')
              .innerText(),
          ).toContain('正在核对首条消息…');
          accepted = true;
          await checking.click();
          await checking.waitFor({ state: 'hidden' });
          expect(await echo.allTextContents()).toEqual([text]);
          expect(await promptPage.getByText('消息已接收。').count()).toBe(0);
        } finally {
          await promptPage.close();
        }
      } finally {
        await browser.close();
      }
    } finally {
      await host.close();
    }
  },
);
