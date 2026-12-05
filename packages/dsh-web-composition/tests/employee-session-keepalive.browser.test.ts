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
      revokeDuringHandoff(from: number, to: number): void;
      previousViewRetired(): boolean;
      kept(): number[];
      setCapacity(value: number): number[];
      startWarmTrace(): void;
      takeWarmTrace(): { arrivals: string[]; loading: number };
      measureNextClick(text: string): void;
      paint(): Promise<number>;
    };
  }
}

it.skipIf(process.env.ALLRICE_RUN_BROWSER_INTEGRATION !== '1')(
  'reuses eight actual rc.2 history windows and synchronously releases evicted and withdrawn references',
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
              config: { keepaliveHistoryCount: 9 },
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
          expect(rows).toHaveLength(9);
          return rows;
        },
        { timeout: 15000 },
      );
      const browser = await chromium.launch({
        headless: true,
        executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
      });
      try {
        const page = await browser.newPage({
          viewport: { width: 1440, height: 900 },
        });
        page.setDefaultTimeout(7000);
        await page.goto(host.authUrl);
        const proceed = page.getByRole('button', { name: /^(Continue|继续)$/ });
        if (await proceed.isVisible()) await proceed.click();
        await page.addInitScript((seeds) => {
          const organizationId = crypto.randomUUID();
          const personId = crypto.randomUUID();
          const vmId = crypto.randomUUID();
          const workspaceId = crypto.randomUUID();
          const employeeInstanceId = crypto.randomUUID();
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
              threadId: crypto.randomUUID(),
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
        }, seeds);

        const followOpens: string[] = [];
        const followCancels: string[] = [];
        let historyHttp = 0;
        const referenceErrors: string[] = [];
        page.on('websocket', (socket) => {
          const streams = new Map<string, string>();
          socket.on('framesent', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return;
            const frame = JSON.parse(payload);
            if (frame.type === 'open' && frame.endpoint === 'session/follow') {
              const id = frame.payload.args.request.address.sessionId;
              if (seeds.some(({ sessionId }) => sessionId === id)) {
                streams.set(frame.streamId, id);
                followOpens.push(id);
              }
            }
            if (frame.type === 'cancel') {
              const id = streams.get(frame.streamId);
              if (id) followCancels.push(id);
              streams.delete(frame.streamId);
            }
          });
        });
        page.on('request', (request) => {
          if (
            /\/api\/session[./](?:page|follow)$/.test(
              new URL(request.url()).pathname,
            )
          )
            historyHttp++;
        });
        page.on('console', (message) => {
          if (/session reference.*is released/i.test(message.text()))
            referenceErrors.push(message.text());
        });
        page.on('pageerror', (error) => {
          if (/session reference.*is released/i.test(error.message))
            referenceErrors.push(error.message);
        });

        await page.goto(host.origin);
        const show = (index: number) =>
          page.getByText(seeds[index]!.title, { exact: true }).first().click();
        async function history(index: number) {
          await page
            .locator('[data-chat-flow]')
            .getByText(seeds[index]!.text, { exact: true })
            .waitFor();
        }
        const kept = () =>
          page.evaluate(() => window.__sessionKeepalive.kept());
        await history(0);
        await page.getByRole('button', { name: '展开其余 4 个会话' }).click();
        for (let i = 1; i < 8; i++) {
          await show(i);
          await history(i);
        }
        expect(await kept()).toEqual([0, 1, 2, 3, 4, 5, 6]);
        expect(followOpens).toEqual(
          seeds.slice(0, 8).map(({ sessionId }) => sessionId),
        );

        const coldHttp = historyHttp;
        await page.evaluate(() => window.__sessionKeepalive.startWarmTrace());
        const samples: number[] = [];
        for (const i of [
          ...seeds.slice(0, 8).keys(),
          ...seeds.slice(0, 8).keys(),
        ]) {
          await page.evaluate(
            (text) => window.__sessionKeepalive.measureNextClick(text),
            seeds[i]!.text,
          );
          await show(i);
          await history(i);
          samples.push(
            await page.evaluate(() => window.__sessionKeepalive.paint()),
          );
        }
        const trace = await page.evaluate(() =>
          window.__sessionKeepalive.takeWarmTrace(),
        );
        expect(trace).toEqual({
          arrivals: samples.map(() => 'open'),
          loading: 0,
        });
        expect(followOpens).toHaveLength(8);
        expect(followCancels).toEqual([]);
        expect(historyHttp).toBe(coldHttp);
        const sorted = [...samples].sort((a, b) => a - b);
        console.log(
          'session-keepalive-browser',
          JSON.stringify({
            chromium: browser.version(),
            samples,
            p50: sorted[Math.ceil(samples.length * 0.5) - 1],
            p95: sorted[Math.ceil(samples.length * 0.95) - 1],
            warmLoading: trace.loading,
            warmFollowOpens: followOpens.length - 8,
            warmHistoryHttp: historyHttp - coldHttp,
          }),
        );

        await show(8);
        await history(8);
        expect(await kept()).toEqual([1, 2, 3, 4, 5, 6, 7]);
        await expect.poll(() => followCancels).toEqual([seeds[0]!.sessionId]);
        expect(
          await page.evaluate(() => window.__sessionKeepalive.setCapacity(3)),
        ).toEqual([6, 7]);
        expect(
          await page.evaluate(() => window.__sessionKeepalive.setCapacity(0)),
        ).toEqual([]);
        await expect
          .poll(() => [...followCancels].sort())
          .toEqual(
            seeds
              .slice(0, 8)
              .map(({ sessionId }) => sessionId)
              .sort(),
          );
        expect(followOpens).toHaveLength(9);
        await page.evaluate(() => window.__sessionKeepalive.setCapacity(8));

        await page.evaluate(() => window.__sessionKeepalive.startWarmTrace());
        await show(1);
        await history(1);
        expect(
          (await page.evaluate(() => window.__sessionKeepalive.takeWarmTrace()))
            .arrivals,
        ).toEqual(['loading']);
        await show(2);
        await history(2);
        expect(await kept()).toEqual([1, 8]);
        expect(
          await page.evaluate(() => {
            window.__sessionKeepaliveFixture.remove(1);
            return window.__sessionKeepalive.kept();
          }),
        ).toEqual([8]);
        await page
          .getByText(seeds[1]!.title, { exact: true })
          .waitFor({ state: 'hidden' });
        expect(
          await page.evaluate(() => {
            window.__sessionKeepaliveFixture.resetReadAuthority();
            return window.__sessionKeepalive.kept();
          }),
        ).toEqual([]);

        await show(3);
        await history(3);
        expect(await kept()).toEqual([2]);
        expect(
          await page.evaluate(() => {
            window.__sessionKeepaliveFixture.revoke(3);
            return window.__sessionKeepalive.kept();
          }),
        ).toEqual([]);
        await page
          .getByRole('status')
          .filter({ hasText: '当前会话不可用。' })
          .waitFor();
        await page
          .locator('[data-chat-flow]')
          .getByText(seeds[3]!.text, { exact: true })
          .waitFor({ state: 'hidden' });

        await show(4);
        await history(4);
        await show(5);
        await history(5);
        expect(await kept()).toEqual([4]);
        const beforeWithdrawal = followOpens.length;
        await page.evaluate(() =>
          window.__sessionKeepalive.revokeDuringHandoff(5, 6),
        );
        await show(6);
        await page
          .getByRole('status')
          .filter({ hasText: '当前会话不可用。' })
          .waitFor();
        expect(
          await page.evaluate(() =>
            window.__sessionKeepalive.previousViewRetired(),
          ),
        ).toBe(true);
        expect(await kept()).toEqual([]);
        expect(followOpens.slice(beforeWithdrawal)).not.toContain(
          seeds[6]!.sessionId,
        );

        await show(7);
        await history(7);
        await show(8);
        await history(8);
        expect(await kept()).toEqual([7]);
        expect(
          await page.evaluate(() => {
            window.__sessionKeepaliveFixture.logout();
            return window.__sessionKeepalive.kept();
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
