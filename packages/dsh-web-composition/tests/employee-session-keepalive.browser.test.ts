import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { expect, it, vi } from 'vitest';
import type { AccountWorkbenchDirectory } from '../../../apps/web/lib/d-entry/account-workbench';
import { startInstalledProfile } from './installed-profile';

type Seed = {
  sessionId: string;
  workspaceId: string;
  title: string;
  text: string;
};

declare global {
  interface Window {
    __sessionKeepaliveFixture: {
      ids: string[];
      remove(index: number): void;
      revoke(index: number): void;
      resetReadAuthority(): void;
      logout(): void;
    };
    __sessionKeepalive: {
      snapshots(): number[];
      refreshCatalog(): Promise<void>;
      live(): number[];
      retained(nativeId: string): Record<string, number>;
      setCapacity(value: number): number[];
      measureNextClick(text: string): void;
      paint(): Promise<number>;
      holdOpen(id: string): Promise<void>;
      watchHotSelection(): void;
      releaseHotSelection(): number;
    };
  }
}

it.skipIf(process.env.ALLRICE_RUN_BROWSER_INTEGRATION !== '1')(
  'rotates thirteen recent histories, cancels superseded native loading, and clears withdrawn snapshots',
  { timeout: 150_000 },
  async () => {
    const host = await startInstalledProfile(
      new URL('./fixtures/session-keepalive-client.js', import.meta.url),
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
              id: 'composition-test-fixture',
              config: { keepaliveHistoryCount: 15 },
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
          expect(rows).toHaveLength(16);
          return rows;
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
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        await page.route('https://example.invalid/**', (route) =>
          route.abort(),
        );
        await page.goto(host.authUrl);
        const proceed = page.getByRole('button', { name: /^(Continue|继续)$/ });
        if (await proceed.isVisible()) await proceed.click();
        function installFixture({
          seeds,
          ids,
          threadIds,
        }: {
          seeds: Seed[];
          ids: readonly [string, string, string, string, string];
          threadIds: string[];
        }) {
          const [
            organizationId,
            personId,
            vmId,
            workspaceId,
            employeeInstanceId,
          ] = ids;

          const principal = { organizationId, personId, vmId };
          const version = crypto.randomUUID();
          const owner = new AbortController();
          let authority = new AbortController();
          const grants = seeds.map(() => new AbortController());
          const listeners = new Set<() => void>();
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
          const first = roots[0]!.target;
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
            signal: owner.signal,
            queryReadAuthority: () => authority.signal,
            sessionDisplayAuthority: () => ({
              login: 'fixture-login',
              hostGeneration: 'fixture-host',
              signal: owner.signal,
            }),
            initial: {
              workspaceId,
              employeeInstanceId,
              threadId: first.threadId,
            },
            sidebar: { openEmployeeSettings() {} },
            getDirectory: () => directory,
            subscribeDirectory(listener) {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
            async openThread(selection) {
              const chosen = directory.roots.find(
                ({ target }) => target.threadId === selection.threadId,
              );
              if (!chosen || chosen.signal.aborted)
                throw Error('Unknown fixture root');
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
              installAccountWorkbenchDraftStorage({ ...window.__ALLRICE_ACCOUNT_WORKBENCH__, loginSessionId: 'fixture-login' });`,
            resolveDir: process.cwd(),
          },
          bundle: true,
          format: 'iife',
          write: false,
        });
        await context.addInitScript({
          content: `(${installFixture.toString()})(${JSON.stringify({
            seeds,
            ids: Array.from({ length: 5 }, () => randomUUID()),
            threadIds: seeds.map(() => randomUUID()),
          })});\n${storage.outputFiles[0]!.text}`,
        });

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
        const referenceErrors: string[] = [];
        const browserErrors: string[] = [];
        let delaySession: string | undefined;
        const cold = Promise.withResolvers<void>();
        const childId = 'session-00000000-0000-4000-8000-000000000037';
        let childTimeouts = 0;
        let failChildOnce = true;
        let denyMainOnce: string | undefined;
        await page.routeWebSocket(/\/api\/remote\.mux/, (socket) => {
          const upstream = socket.connectToServer();
          const streams = new Map<string, string>();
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
            if (delayed.has(streamId)) return;
            if (streams.get(streamId) === seeds[1]!.sessionId)
              void cold.promise.then(() => {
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
            referenceErrors.push(message.text());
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
        const snapshots = () =>
          page.evaluate(() => window.__sessionKeepalive.snapshots());
        await history(0);
        await page.getByRole('button', { name: '展开其余 11 个会话' }).click();
        await show(1);
        await page
          .getByRole('heading', { name: seeds[1]!.title, exact: true })
          .waitFor();
        await page
          .getByRole('status')
          .filter({ hasText: '载入历史...' })
          .waitFor();
        await page
          .getByRole('treeitem', {
            name: new RegExp(seeds[1]!.title),
            selected: true,
          })
          .waitFor();
        expect(await page.locator('[data-session-opening]').count()).toBe(0);
        expect(
          await page
            .locator('[data-chat-flow]')
            .getByText(seeds[0]!.text, { exact: true })
            .filter({ visible: true })
            .count(),
        ).toBe(0);
        cold.resolve();
        await history(1);
        for (let i = 2; i < 14; i++) {
          await show(i);
          await history(i);
        }
        expect(await snapshots()).toEqual([...Array(13).keys()]);
        expect(
          await page.evaluate(() => window.__sessionKeepalive.live()),
        ).toEqual([13]);
        await expect.poll(() => followCancels).toContain(seeds[0]!.sessionId);

        await page.evaluate(
          (id) => window.__sessionKeepalive.holdOpen(id),
          seeds[13]!.sessionId,
        );
        await show(12);
        await history(12);
        await page.evaluate(() =>
          window.__sessionKeepalive.watchHotSelection(),
        );
        await show(13);
        await history(13);
        expect(
          await page.evaluate(() =>
            window.__sessionKeepalive.releaseHotSelection(),
          ),
        ).toBe(0);

        const samples: number[] = [];
        for (const i of [...Array(13).keys(), ...Array(13).keys()]) {
          await page.evaluate(
            (text) => window.__sessionKeepalive.measureNextClick(text),
            seeds[i]!.text,
          );
          await show(i);
          samples.push(
            await page.evaluate(() => window.__sessionKeepalive.paint()),
          );
          await history(i);
        }
        const sorted = [...samples].sort((a, b) => a - b);
        console.log(
          'session-snapshot-browser',
          JSON.stringify({
            chromium: browser.version(),
            samples,
            p50: sorted[Math.ceil(samples.length * 0.5) - 1],
            p95: sorted[Math.ceil(samples.length * 0.95) - 1],
          }),
        );

        delaySession = seeds[3]!.sessionId;
        await show(3);
        await page
          .locator('[data-allrice-session-snapshot]')
          .getByText(seeds[3]!.text, { exact: true })
          .waitFor();
        const snapshot = page.locator('[data-allrice-session-snapshot]');
        await snapshot.getByRole('heading', { name: '快照示例' }).waitFor();
        await snapshot.getByRole('cell', { name: '42' }).waitFor();
        await snapshot.getByRole('link', { name: '来源' }).waitFor();
        expect(
          await snapshot.locator('strong').filter({ hasText: '重点' }).count(),
        ).toBe(1);
        expect(await snapshot.locator('img').count()).toBe(0);
        expect(
          await snapshot.locator('[data-role="user"]').evaluate((element) => {
            const style = getComputedStyle(element);
            return [style.backgroundColor, style.padding];
          }),
        ).toEqual([
          expect.not.stringMatching(/^(transparent|rgba\(0, 0, 0, 0\))$/),
          '10px 16px',
        ]);
        const loadingCount = followOpens.filter(
          (id) => id === delaySession,
        ).length;
        const cancelsBefore = followCancels.filter(
          (id) => id === delaySession,
        ).length;
        await show(4);
        await history(4);
        await expect
          .poll(() => followCancels.filter((id) => id === delaySession).length)
          .toBe(cancelsBefore + 1);
        delaySession = undefined;
        await show(3);
        await history(3);
        expect(
          followOpens.filter((id) => id === seeds[3]!.sessionId),
        ).toHaveLength(loadingCount + 1);

        expect(await snapshots()).toContain(4);
        denyMainOnce = seeds[4]!.sessionId;
        await show(4);
        await expect
          .poll(async () => (await snapshots()).includes(4))
          .toBe(false);
        delaySession = seeds[4]!.sessionId;
        const attemptsBefore = followOpens.filter(
          (id) => id === delaySession,
        ).length;
        await show(4);
        await expect
          .poll(() => followOpens.filter((id) => id === delaySession).length)
          .toBe(attemptsBefore + 1);
        expect(
          await page
            .locator('[data-allrice-session-snapshot]')
            .getByText(seeds[4]!.text)
            .count(),
        ).toBe(0);
        delaySession = undefined;
        await show(8);
        await history(8);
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
          hasText: '暂时无法打开会话。',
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
        } finally {
          await second.close();
        }

        expect(
          await page.evaluate(() => {
            window.__sessionKeepaliveFixture.remove(1);
            return window.__sessionKeepalive.snapshots();
          }),
        ).not.toContain(1);
        expect(
          await page.evaluate(() => {
            window.__sessionKeepaliveFixture.resetReadAuthority();
            return window.__sessionKeepalive.snapshots();
          }),
        ).toEqual([]);
        await show(7);
        await history(7);
        expect(await snapshots()).toContain(3);
        delaySession = seeds[3]!.sessionId;
        await show(3);
        await page
          .locator('[data-allrice-session-snapshot]')
          .getByText(seeds[3]!.text)
          .waitFor();
        await page.evaluate(() => window.__sessionKeepaliveFixture.revoke(3));
        await page
          .getByRole('status')
          .filter({ hasText: '当前会话不可用。' })
          .waitFor();
        expect(await snapshots()).not.toContain(3);
        expect(
          await page.locator('[data-allrice-session-snapshot]').count(),
        ).toBe(0);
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
        await history(15);
        await page
          .getByRole('button', { name: '1 个子智能体', exact: true })
          .click();
        await page
          .getByRole('tree', { name: '子智能体会话' })
          .getByRole('treeitem')
          .first()
          .click();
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
        await expect
          .poll(() =>
            page.evaluate(
              (id) => window.__sessionKeepalive.retained(id),
              childId,
            ),
          )
          .toEqual({});
        await show(8);
        await history(8);
        await show(9);
        await history(9);
        expect(
          await page.evaluate(() => {
            window.__sessionKeepaliveFixture.logout();
            return window.__sessionKeepalive.snapshots();
          }),
        ).toEqual([]);
        expect(referenceErrors).toEqual([]);
      } finally {
        await browser.close();
      }
    } finally {
      await host.close();
    }
  },
);
