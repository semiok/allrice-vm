import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AccountWorkbenchDirectory } from '../../../apps/web/lib/d-entry/account-workbench';
import { createBrowserArtifacts } from './browser-artifacts';
import { startInstalledProfile } from './installed-profile';
import { routeManagedAccountEntry } from './managed-account-boot.fixture';

declare global {
  interface Window {
    __setSidebarTaskOutcome: (
      state: 'succeeded' | 'failed' | 'cancelled' | 'uncertain',
    ) => void;
    __withdrawSidebarQueue: () => void;
    __sidebarStatusFixture: {
      pending(sessionId: string, kind?: string): void;
      schedule(sessionId: string): Promise<boolean>;
      deleteSchedule(id: string): Promise<boolean>;
      theme(mode: 'light' | 'dark'): void;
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
  schedules: z.record(z.string(), z.string()),
});

it.skipIf(process.env.ALLRICE_RUN_BROWSER_INTEGRATION !== '1')(
  'renders native attention, running, unread, schedule and pin state across two account employees',
  { timeout: 90_000 },
  async () => {
    const host = await startInstalledProfile(
      new URL('./fixtures/sidebar-status-client.js', import.meta.url),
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
              config: { sidebarSchedules: true },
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
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      const fixture = join(host.root, 'fixture-plugin');
      const { roots, schedules } = await vi.waitFor(
        async () =>
          receipt.parse(
            JSON.parse(
              await readFile(join(fixture, 'account-workbench.json'), 'utf8'),
            ),
          ),
        { timeout: 15_000 },
      );
      const a = roots.find(({ employee }) => employee === 'a')!;
      const b = roots.find(({ employee }) => employee === 'b')!;
      browser = await chromium.launch({
        headless: true,
        executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
      });
      const login = await browser.newPage();
      await login.goto(host.authUrl);
      const proceed = login.getByRole('button', { name: /^(Continue|继续)$/ });
      if (await proceed.isVisible()) await proceed.click();
      const storageState = await login.context().storageState();
      await login.close();
      const page = await browser.newPage({
        storageState,
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 1,
        reducedMotion: 'reduce',
      });
      page.setDefaultTimeout(8000);
      await page.addInitScript((nativeRoots) => {
        const principal = {
          organizationId: 'fixture-org',
          personId: 'fixture-person',
          vmId: 'fixture-vm',
        };
        const workspaceId = 'fixture-workspace';
        const control = new AbortController();
        const entries = nativeRoots.flatMap((root) => [
          {
            ...root,
            id: 'thread-' + root.employee,
            title: root.employee === 'a' ? '策划工作' : '分析工作',
          },
          {
            ...root,
            id: 'reference-' + root.employee,
            title: root.referenceTitle,
            nativeSessionId: root.referenceNativeSessionId,
          },
        ]);
        let directory: AccountWorkbenchDirectory = {
          workspace: {
            organizationId: principal.organizationId,
            viewerId: principal.personId,
            workspaceId,
            canAdminister: false,
            employeeProfiles: [],
            sessionModels: [],
            employees: nativeRoots.map(({ employee }) => ({
              id: employee,
              employeeId: 'profile-' + employee,
              isDefault: employee === 'a',
              versions: [],
              currentVersion: {
                id: 'version-' + employee,
                manifest: { name: employee === 'a' ? '产品策划' : '数据分析' },
              },
            })),
            sessions: entries.map(({ id, employee, title }) => ({
              id,
              title,
              ownerId: principal.personId,
              employeeAssignmentId: employee,
              employeeVersionId: 'version-' + employee,
              visibility: 'private',
              archivedAt: null,
              updatedAt: id.startsWith('thread-')
                ? '2026-12-02T10:00:00Z'
                : '2026-12-01T10:00:00Z',
              pinnedAt: id === 'thread-a' ? '2026-12-02T10:00:00Z' : null,
            })),
          },
          roots: entries.map(
            ({ id, employee, nativeWorkspaceId, nativeSessionId }) => ({
              target: {
                ...principal,
                workspaceId,
                threadId: id,
                employeeInstanceId: employee,
                nativeWorkspaceId,
                nativeSessionId,
              },
              signal: control.signal,
            }),
          ),
        };
        const observers = new Set<() => void>();
        const queueObservers = new Set<() => void>();
        const bQueue = new AbortController();
        const firstPrompt = {
          read: () => undefined,
          readAuthority: ({
            target,
          }: AccountWorkbenchDirectory['roots'][number]) =>
            target.threadId === 'thread-b' ? bQueue.signal : control.signal,
          subscribe(listener: () => void) {
            queueObservers.add(listener);
            return () => queueObservers.delete(listener);
          },
        } as typeof window.__a6Admission.firstPrompt;
        window.__withdrawSidebarQueue = () => {
          bQueue.abort();
          queueObservers.forEach((notify) => notify());
        };
        window.__setSidebarTaskOutcome = (state) => {
          directory = {
            ...directory,
            workspace: {
              ...directory.workspace,
              sessions: directory.workspace.sessions.map((session) =>
                session.id === 'thread-b'
                  ? { ...session, nativeTask: { state, terminalTurn: 1 } }
                  : session,
              ),
            },
          };
          for (const notify of observers) notify();
        };
        window.__a6Sockets = [];
        window.__a6Admission = {
          principal,
          firstPrompt,
          signal: control.signal,
          sessionDisplayAuthority: () => ({
            login: 'sidebar-test',
            hostGeneration: 'sidebar-test-host',
            signal: control.signal,
          }),
          sessionMuxBudget: { seats: () => 3, subscribe: () => () => {} },
          initial: {
            workspaceId,
            employeeInstanceId: 'a',
            threadId: 'thread-a',
          },
          sidebar: { createEmployee() {}, openEmployeeSettings() {} },
          getDirectory: () => directory,
          subscribeDirectory(notify) {
            observers.add(notify);
            return () => {
              observers.delete(notify);
            };
          },
          async openThread() {
            throw Error('Expected a retained native catalog entry');
          },
        };
      }, roots);
      await routeManagedAccountEntry(page, host.origin);
      await page.goto(host.origin);
      await page.bringToFront();
      await page.waitForFunction(() => !!window.__sidebarStatusFixture);
      const row = (id: string) =>
        page.locator(`[data-row-key="session:${id}"]`);
      const dot = (state: string) => `[data-state="${state}"]`;
      const clock = '[data-session-schedule-mark]';
      const aRow = row('thread-a');
      const bRow = row('thread-b');
      const bReference = row('reference-b');
      const aClock = aRow.locator(clock);
      const referenceClock = row('reference-a').locator(clock);
      const composer = (id: string) =>
        page.locator(
          `[data-conversation-session="${id}"] [data-composer-input][contenteditable="true"]`,
        );
      const send = async (id: string, message: string) => {
        await composer(id).fill(message);
        await page
          .getByRole('button', { name: '发送消息', exact: true })
          .click();
      };
      const pending = (sessionId: string, kind?: string) =>
        page.evaluate(
          ({ sessionId, kind }) =>
            window.__sidebarStatusFixture.pending(sessionId, kind),
          { sessionId, kind },
        );
      async function expectDotSlot(id: string, state: 'done' | 'error') {
        const marker = row(id).locator(
          `:scope > span:first-child ${dot(state)}`,
        );
        await marker.waitFor();
        const bounds = await marker.evaluate((element) => {
          const row = element.closest('[data-row-key]')!;
          const slot = row.children[0]!.getBoundingClientRect();
          const title = row.children[1]!.getBoundingClientRect();
          const marker = element.getBoundingClientRect();
          return {
            slotWidth: slot.width,
            visible:
              marker.width > 0 &&
              marker.height > 0 &&
              marker.left >= slot.left &&
              marker.right <= title.left,
          };
        });
        expect(bounds).toEqual({ slotWidth: 16, visible: true });
      }

      await composer(a.nativeSessionId).waitFor();
      await aClock.waitFor();
      await aRow.getByRole('img', { name: '已置顶' }).waitFor();
      await page
        .getByRole('treeitem', { name: '数据分析', exact: true })
        .click();
      await bRow.waitFor();
      await composer(a.nativeSessionId).waitFor();
      // The native scheduled inbox starts B while A owns the open view.
      await bRow.locator(dot('ongoing')).waitFor({ timeout: 15_000 });
      await send(a.nativeSessionId, '当前员工的工作');
      await aRow.locator(dot('ongoing')).waitFor();
      await bRow.locator(dot('ongoing')).waitFor();
      expect(await aClock.count()).toBe(0);
      const workingAvatar = page
        .getByRole('treeitem', { name: '产品策划', exact: true })
        .locator('svg[data-employee-avatar][data-working="true"]');
      const avatarDurations = () =>
        workingAvatar.evaluate((svg) =>
          svg
            .getAnimations({ subtree: true })
            .map((animation) => animation.effect?.getTiming().duration),
        );
      expect(await avatarDurations()).toEqual([]);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      expect(await avatarDurations()).toEqual([2400, 2400]);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      expect(await avatarDurations()).toEqual([]);

      await writeFile(join(fixture, 'release-b'), '');
      await expectDotSlot('thread-b', 'done');
      expect(await composer(b.nativeSessionId).count()).toBe(0);
      for (const [kind, label] of [
        ['approval', '待审批'],
        ['plan-review', '计划待审'],
        ['question', '待回答'],
      ]) {
        await pending(b.nativeSessionId, kind);
        await bRow.locator(dot('warning')).waitFor();
        await bRow
          .getByText(label, { exact: true })
          .and(bRow.locator('span[aria-hidden="true"]'))
          .waitFor();
        expect(await bRow.locator(dot('done')).count()).toBe(0);
      }
      await pending(a.nativeSessionId, 'question');
      await aRow.locator(dot('warning')).waitFor();
      expect(await aRow.locator(dot('ongoing')).count()).toBe(0);
      expect(await aClock.count()).toBe(0);
      await pending(a.nativeSessionId);
      await aRow.locator(dot('ongoing')).waitFor();
      await bRow.locator(dot('done')).waitFor();
      await referenceClock.waitFor();

      const evidence =
        process.env.ALLRICE_CAPTURE_SIDEBAR_STATES === '1'
          ? await createBrowserArtifacts()
          : undefined;
      if (evidence) console.info('Sidebar status screenshots ' + evidence);
      async function capture(phase: string) {
        if (!evidence) return;
        for (const mode of ['light', 'dark'] as const) {
          await page.evaluate(
            (theme) => window.__sidebarStatusFixture.theme(theme),
            mode,
          );
          await page.waitForFunction(
            (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
            mode === 'dark',
          );
          await page.screenshot({
            path: join(evidence, `${phase}-1440-${mode}.png`),
          });
        }
      }
      await capture('live');
      await page.evaluate(() => window.__setSidebarTaskOutcome('succeeded'));
      await expectDotSlot('thread-b', 'done');
      await composer(a.nativeSessionId).waitFor();
      expect(await composer(b.nativeSessionId).count()).toBe(0);
      for (const state of ['failed', 'cancelled', 'uncertain'] as const) {
        await page.evaluate(
          (outcome) => window.__setSidebarTaskOutcome(outcome),
          state,
        );
        await bRow.locator(dot('done')).waitFor({ state: 'hidden' });
        if (state === 'uncertain')
          await bRow
            .locator('[data-session-outcome]')
            .waitFor({ state: 'hidden' });
        else await bRow.locator(`[data-session-outcome="${state}"]`).waitFor();
        if (state === 'failed') await expectDotSlot('thread-b', 'error');
        if (state === 'cancelled') {
          await bRow.hover();
          await bRow.getByRole('button', { name: /分析工作/ }).click();
          await page
            .getByRole('menuitem', { name: '标为已读', exact: true })
            .click();
          await bRow.hover();
          await bRow.getByRole('button', { name: /分析工作/ }).click();
          await page
            .getByRole('menuitem', { name: '标为未读', exact: true })
            .click();
          await expectDotSlot('thread-b', 'done');
        }
      }
      await page.evaluate(() => window.__setSidebarTaskOutcome('succeeded'));
      await bRow.locator(dot('done')).waitFor();
      await bRow.click();
      await page.getByText('A6-b-start A6-b-complete').waitFor();
      await bRow.locator(dot('done')).waitFor({ state: 'hidden' });
      await bRow.locator(clock).waitFor({ state: 'hidden' });
      await aRow.locator(dot('ongoing')).waitFor();
      await capture('read');
      await aRow.click();
      await composer(a.nativeSessionId).waitFor();
      await bRow.hover();
      await bRow.getByRole('button', { name: /分析工作/ }).click();
      await page
        .getByRole('menuitem', { name: '标为未读', exact: true })
        .click();
      await expectDotSlot('thread-b', 'done');
      await bRow.click();
      await bRow.locator(dot('done')).waitFor({ state: 'hidden' });
      await page.evaluate(() => window.__withdrawSidebarQueue());
      await expect
        .poll(() => bRow.locator('[data-session-outcome]').count())
        .toBe(0);
      await page.evaluate(() => window.__setSidebarTaskOutcome('succeeded'));
      expect(await bRow.locator(dot('done')).count()).toBe(0);

      await writeFile(join(fixture, 'release-a'), '');
      await aRow.locator(dot('done')).waitFor();
      expect(
        await aRow.locator('[data-session-outcome="unknown"]').count(),
      ).toBe(0);
      expect(await composer(a.nativeSessionId).count()).toBe(0);
      expect(await aClock.count()).toBe(0);
      await aRow.click();
      await aClock.waitFor();
      await composer(a.nativeSessionId).hover();
      await aRow.getByRole('img', { name: '已置顶' }).waitFor();
      await page.setViewportSize({ width: 390, height: 844 });
      const drawer = page.locator('[data-sidebar-drawer]');
      const directory = drawer.locator('#chat-sidebar[data-mobile-page]');
      const hiddenDirectory = drawer.locator(
        '#chat-sidebar[data-mobile-hidden]',
      );
      const openDirectory = drawer
        .locator('[data-conversation-header-leading]')
        .getByRole('button', { name: '展开侧边栏', exact: true });
      // The frame and the sidebar consume the new viewport separately.
      await directory.or(hiddenDirectory).waitFor({ state: 'attached' });
      if (await hiddenDirectory.count()) await openDirectory.click();
      await directory.waitFor();
      const mobileRow = directory.locator('[data-row-key="session:thread-a"]');
      await mobileRow.hover();
      await mobileRow.getByRole('button', { name: /策划工作/ }).click();
      await page
        .getByRole('menuitem', { name: '标为未读', exact: true })
        .click();
      await mobileRow.locator(dot('done')).waitFor();
      await directory
        .getByRole('button', { name: '收起侧边栏', exact: true })
        .click();
      await hiddenDirectory.waitFor({ state: 'attached' });
      await composer(a.nativeSessionId).waitFor();
      await openDirectory.click();
      await mobileRow.waitFor();
      await mobileRow.locator(dot('done')).waitFor({ state: 'hidden' });
      await page.setViewportSize({ width: 1440, height: 900 });
      await drawer.waitFor({ state: 'detached' });
      expect(
        await page.evaluate(
          (id) => window.__sidebarStatusFixture.deleteSchedule(id),
          schedules[a.referenceNativeSessionId]!,
        ),
      ).toBe(true);
      await referenceClock.waitFor({ state: 'hidden' });
      await aClock.waitFor();

      expect(
        await page.evaluate(
          (id) => window.__sidebarStatusFixture.schedule(id),
          b.referenceNativeSessionId,
        ),
      ).toBe(true);
      await bReference.locator(dot('ongoing')).waitFor({ timeout: 15_000 });
      await writeFile(join(fixture, 'release-sidebar-status-failure'), '');
      await expectDotSlot('reference-b', 'error');
      expect(await composer(b.referenceNativeSessionId).count()).toBe(0);
      await bReference.click();
      await composer(b.referenceNativeSessionId).waitFor();
      await bReference.locator(dot('error')).waitFor({ state: 'hidden' });
    } finally {
      await browser?.close();
      await host.close();
    }
  },
);
