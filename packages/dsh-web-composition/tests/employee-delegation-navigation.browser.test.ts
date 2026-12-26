import { randomUUID } from 'node:crypto';
import {
  delegatedArtifactPreviewPath,
  type DelegatedArtifactReference,
} from '@allrice/contracts';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './esbuild-browser-fixture';
import {
  chromium,
  type Locator,
  type Page,
  type WebSocketRoute,
} from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import {
  accountFramePrefix,
  type AccountBootstrap,
} from '../../../apps/web/lib/d-entry/account-workbench-wire';
import { createBrowserArtifacts } from './browser-artifacts';
import { startInstalledProfile } from './installed-profile';
import { processSession } from './native-history.mjs';

const delegationId = '55555555-5555-4555-8555-555555555555';
const secondDelegationId = '66666666-6666-4666-8666-666666666666';
const resultText = '同事已交付独立复核结果';
const receiptMarkdown =
  '# ' +
  resultText +
  '\n\n**已核对报告数字**\n\n![同事截图](https://receipt.example.test/image.png)';
const settledReceiptText = '同事已受理这项委派。';
const noWaiters = { sessions: 0, workspaces: 0, directory: 0 };
const waiting = { sessions: 1, workspaces: 1, directory: 1 };
const ready = { sessions: false, workspaces: false };

type NativeRoot = {
  employee: 'a' | 'b' | 'c';
  nativeWorkspaceId: string;
  nativeSessionId: string;
  referenceNativeSessionId: string;
};

type Trace = {
  events: string[];
  rosterSettled(): number;
  directoryUpdates(): number;
  directoryHasRoot(threadId: string): boolean;
  attachments(): unknown;

  setTheme(value: 'light' | 'dark'): void;
  setCold(value: { sessions: boolean; workspaces: boolean }): void;
  isSessionOpen(nativeId: string): boolean;
  retained(nativeId: string): number;
  duplicateColleagueTab(): string;
  failNextPromotion(): void;
  captureSidebarSession(): void;
  replacedSidebarSession(): boolean;
  refreshDirectory(): void;
  refreshNativeCatalog(): Promise<void>;
  setWorkspaceAccess(allowed: boolean): void;
  setTeamGrant(enabled: boolean): void;
  failNextTeamAccess(): void;
  holdTeamGrant(nativeSessionId: string): void;
  teamGrantPending(nativeSessionId: string): boolean;
  releaseTeamGrant(): void;
  teamAccessFailures(): number;
  rotateTeamGrant(): void;
  inspect(): {
    rootKnown: boolean;
    nativeSession: boolean;
    nativeWorkspace: boolean;
    selected: string | null;
    waiters: typeof noWaiters;
  };
};

declare global {
  interface Window {
    __delegationNavigation: Trace;
  }
}

function accountFixture(native: NativeRoot[], crossWorkspace = false) {
  const organizationId = randomUUID();
  const viewerId = randomUUID();
  const vmId = randomUUID();
  const workspaceId = randomUUID();
  const peerWorkspaceId = randomUUID();
  const names = { a: '产品策划', b: '数据分析', c: '实验助理' };
  const employees = native.map(({ employee }) => {
    const instanceId = randomUUID();
    return {
      id: randomUUID(),
      instanceId,
      employeeId: randomUUID(),
      isDefault: employee === 'a',
      versions: [],
      currentVersion: {
        id: randomUUID(),
        manifest: {
          name: names[employee],
          appearance: {
            accentColor:
              employee === 'a' ? ('amber' as const) : ('teal' as const),
          },
        },
      },
    };
  });
  const roots = native.map(({ nativeWorkspaceId, nativeSessionId }, i) => ({
    organizationId,
    personId: viewerId,
    vmId,
    workspaceId: crossWorkspace && i === 2 ? peerWorkspaceId : workspaceId,
    employeeInstanceId: employees[i]!.instanceId,
    nativeWorkspaceId,
    nativeSessionId,
    threadId: randomUUID(),
  }));
  const selection = (root: (typeof roots)[number]) => ({
    workspaceId: root.workspaceId,
    employeeInstanceId: root.employeeInstanceId,
    threadId: root.threadId,
  });
  const [first, colleague, secondColleague] = [roots[0]!, roots[1]!, roots[2]!];
  const entry = { id: 'fixture', url: 'plugins/??fixture', rev: '1' };
  const bootstrap: AccountBootstrap = {
    accountId: randomUUID(),
    vmId,
    initial: selection(first),
    directory: {
      revision: 1,
      roots: roots.filter((root) => root.workspaceId === workspaceId),
      workspace: {
        organizationId,
        viewerId,
        workspaceId,
        employees: crossWorkspace ? employees.slice(0, 2) : employees,
        sessions: roots
          .map(({ threadId, employeeInstanceId }, i) => ({
            id: threadId,
            ownerId: viewerId,
            title: ['新品产品方案', '同事的独立复核', '实验助理的独立执行'][i]!,
            employeeAssignmentId: employees[i]!.id,
            employeeInstanceId,
            employeeVersionId: employees[i]!.currentVersion.id,
            visibility: 'private' as const,
            archivedAt: null,
            updatedAt: '2026-12-03T00:00:00Z',
            ...(i > 0 && { teamSession: true }),
          }))
          .filter(
            ({ employeeInstanceId }) =>
              !crossWorkspace ||
              employeeInstanceId !== employees[2]!.instanceId,
          ),
      },
    },
    profile: {
      manifestSha256: 'a'.repeat(64),
      graph: {
        rev: entry.rev,
        release: { version: '0.2.1-rc.2' },
        entries: [entry],
        batches: [
          {
            url: entry.url,
            rev: entry.rev,
            phase: 'bootstrap',
            entries: [entry.id],
          },
        ],
      },
      injections: [{ kind: 'global', name: '__DSH_BOOT__', value: true }],
    },
  };
  return {
    bootstrap,
    first,
    colleague,
    secondColleague,
    colleagues: [
      {
        ...selection(colleague),
        nativeSessionId: colleague.nativeSessionId,
        id: delegationId,
        employeeName: names.b,
        accentColor: 'blue',
        state: 'succeeded',
        tokenUsage: 61_800,
        durationMs: 109_000,
        description:
          '独立复核报告表中的数字，并提交结果和用于核对的依据。' +
          '请对照底稿、复核行项、补全取数来源和更新日期。'.repeat(4),
      },
      {
        ...selection(secondColleague),
        nativeSessionId: secondColleague.nativeSessionId,
        id: secondDelegationId,
        employeeName: names.c,
        accentColor: 'teal',
        state: 'succeeded',
        description:
          '独立整理并核对实验记录。' +
          '逐条对照记录原件、核查数据来源、更新日期并整理复核说明。'.repeat(4),
      },
    ],
    selection,
  };
}

async function accountBrowserBundle() {
  const bundle = await build({
    bundle: true,
    outdir: 'delegation-navigation-fixture',
    write: false,
    stdin: {
      resolveDir: fileURLToPath(new URL('../../../', import.meta.url)),
      contents: `
        import { createAccountWorkbenchBrowser } from './apps/web/lib/d-entry/account-workbench-browser';
        window.installDelegationNavigation = (bootstrap, target, board, teamLogin, holdInitialGrant) => {
          const events = [];
          const directoryListeners = new Set();
          const fetch = window.fetch.bind(window);
          window.fetch = async (path, options) => {
            const select = String(path).endsWith('/account/select');
            if (select) events.push('select:sent');
            const response = await fetch(path, options);
            if (select) events.push('select:' + response.status);
            return response;
          };
          const { workbench, profileTransport } = createAccountWorkbenchBrowser(
            bootstrap, bootstrap.accountId, { root: '', bundles: [] }
          );
          // The installed profile keeps its real native socket. Connect the
          // account browser to the fixture mux for its navigation authority.
          const mux = new URL('api/remote.mux', document.baseURI);
          mux.protocol = mux.protocol === 'https:' ? 'wss:' : 'ws:';
          profileTransport.transport.createWebSocket(mux.href);
          let rosterSettled = 0;
          let directoryUpdates = 0;
          workbench.subscribeDirectory(() => directoryUpdates++);
          let granted = true;
          let failAccess = false;
          let teamAccessFailures = 0;
          const hold = () => ({ pending: false, ...Promise.withResolvers() });
          const initialRoot = bootstrap.directory.roots.find(({ threadId }) => threadId === bootstrap.initial.threadId);
          const grantHolds = new Map();
          if (holdInitialGrant && initialRoot) grantHolds.set(initialRoot.nativeSessionId, hold());
          let grantEpoch = bootstrap.accountId;
          window.__delegationNavigation = {
            target, workbench, events, directoryListeners, roster: board,
            trackHeader: holdInitialGrant && !teamLogin,
            rosterSettled: () => rosterSettled,
            directoryUpdates: () => directoryUpdates,
            directoryHasRoot(threadId) {
              return workbench.getDirectory()?.roots.some(({ target }) => target.threadId === threadId) ?? false;
            },
            teamAccessFailures: () => teamAccessFailures,
            failNextTeamAccess() {
              failAccess = true;
            },
            setTeamGrant(enabled) {
              granted = enabled;
              window.dispatchEvent(new Event('focus'));
            },
            holdTeamGrant(nativeId) {
              grantHolds.get(nativeId)?.resolve();
              grantHolds.set(nativeId, hold());
            },
            teamGrantPending: (nativeId) => grantHolds.get(nativeId)?.pending ?? false,
            releaseTeamGrant() {
              for (const held of grantHolds.values()) held.resolve();
              grantHolds.clear();
            },
            rotateTeamGrant() {
              grantEpoch = crypto.randomUUID();
              window.dispatchEvent(new Event('focus'));
            },
          };
          // The fixture explicitly reads team state on the native selection event.
          window.__ALLRICE_ACCOUNT_WORKBENCH__ = {
            ...workbench,
            async readDelegationTeam(...args) {
              try {
                return await workbench.readDelegationTeam(...args);
              } finally {
                rosterSettled++;
              }
            },
            subscribeDirectory(listener) {
              const off = workbench.subscribeDirectory(listener);
              directoryListeners.add(listener);
              return () => {
                directoryListeners.delete(listener);
                off();
              };
            },
            readTeamAccess: board ? async (root, signal) => {
              const grantHold = grantHolds.get(root.nativeSessionId);
              if (grantHold) {
                grantHold.pending = true;
                await grantHold.promise;
              }
              signal.throwIfAborted();
              if (!granted) throw new DOMException('Team plugin revoked', 'NotAllowedError');
              if (failAccess) {
                failAccess = false;
                teamAccessFailures++;
                throw Error('Temporary Team access read failure');
              }
              return { epoch: grantEpoch };
            } : undefined,
            loginSessionId: teamLogin ? bootstrap.accountId : undefined,
            sidebar: { openEmployeeSettings() {} },
          };
        };
      `,
    },
  });
  return bundle.outputFiles.find(({ path }) => path.endsWith('.js'))!.text;
}

function composer(page: Page, sessionId: string) {
  return page.locator(
    `[data-conversation-session="${sessionId}"] [data-composer-input][contenteditable="true"]`,
  );
}

async function assertTeamSidebar(
  page: Page,
  fixture: ReturnType<typeof accountFixture>,
  releaseColleague: () => Promise<void>,
  holdCatalogRead: () => void,
  revealNativeCatalog: () => Promise<void>,
  introduceMismatchedRow: () => void,
  revokePlugin: () => Promise<void>,
) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const { first, colleague, secondColleague, bootstrap } = fixture;
  const leadEditor = composer(page, first.nativeSessionId);
  const draft = '先核对方案，保留这条未发送的草稿。';
  await leadEditor.fill(draft);
  const main = page.url();
  const trigger = page.getByRole('button', { name: '智能体团队', exact: true });
  const subagents = page.locator(
    'header[data-window-drag] [data-session-panel-toggle]',
  );
  await subagents.waitFor();
  expect((await trigger.boundingBox())!.x).toBeLessThan(
    (await subagents.boundingBox())!.x,
  );
  const menu = page.getByRole('dialog', { name: '智能体团队' });
  const show = async () => {
    await trigger.click();
    await menu
      .getByRole('button', { name: /^产品策划/ })
      .waitFor()
      .catch(async (cause: unknown) => {
        throw Error(await page.locator('body').ariaSnapshot(), { cause });
      });
    expect(await trigger.getAttribute('aria-expanded')).toBe('true');
  };
  const theme = async (mode: 'light' | 'dark') => {
    await page.emulateMedia({ colorScheme: mode });
    await page.evaluate(
      (value) => window.__delegationNavigation.setTheme(value),
      mode,
    );
    await page.waitForFunction(
      (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
      mode === 'dark',
    );
  };
  const output =
    process.env.ALLRICE_RUN_TEAM_TASK_SCREENSHOTS === '1'
      ? await createBrowserArtifacts()
      : undefined;
  const capture = (name: string) =>
    output &&
    page.screenshot({
      path: join(output, name + '.png'),
      animations: 'disabled',
    });
  const retained = (id: string) =>
    page.evaluate((value) => window.__delegationNavigation.retained(value), id);
  const pane = page.locator('[data-team-conversation]:visible');
  const tab = (name: string) => page.getByRole('tab', { name });
  const member = (name: string) =>
    menu.getByRole('button', { name: new RegExp('^' + name) });
  const task = (title: string) =>
    menu
      .getByRole('article')
      .filter({ hasText: title })
      .getByRole('button', { name: '查看会话' });
  const otherTask = () => task('独立整理并核对实验记录');
  const closeTab = async (name: string) => {
    await tab(name).click();
    await tab(name).getByRole('button', { name: '关闭', exact: true }).click();
  };
  const confirmMain = async () => {
    expect(page.url()).toBe(main);
    expect(await leadEditor.textContent()).toBe(draft);
    expect(await leadEditor.isVisible()).toBe(true);
    await pane.getByRole('status').filter({ hasText: '只读会话' }).waitFor();
    const teamFlow = pane.locator('[data-chat-flow]').first();
    const mainFlow = page
      .locator('[data-chat-flow]:not([data-sidebar-right-panel] *)')
      .first();
    const layout = (flow: Locator) =>
      flow.evaluate((node) => {
        const scroll = node.parentElement!;
        const content = node.getBoundingClientRect();
        const bounds = scroll.getBoundingClientRect();
        return {
          padding: getComputedStyle(scroll).paddingInlineStart,
          left: content.left - bounds.left,
          overflows:
            content.right > bounds.right ||
            scroll.scrollWidth > scroll.clientWidth,
        };
      });
    const mainLayout = await layout(mainFlow);
    const teamLayout = await layout(teamFlow);
    expect(teamLayout.padding).toBe(mainLayout.padding);
    expect(teamLayout.left).toBeCloseTo(parseFloat(mainLayout.padding), 1);
    expect(teamLayout.overflows).toBe(false);
    expect(
      await pane
        .locator('[data-composer-input]:visible, textarea:visible')
        .count(),
    ).toBe(0);
  };

  await trigger.focus();
  await trigger.press('Enter');
  await menu.waitFor();
  await member('数据分析').getByText('61.8K tok', { exact: true }).waitFor();
  await member('数据分析').getByText('1 分 49 秒', { exact: true }).waitFor();
  expect(await member('实验助理').getByText(/tok$/).count()).toBe(0);
  await expect
    .poll(() => menu.evaluate((node) => document.activeElement === node))
    .toBe(true);
  // Base UI protects the active IME composition. A subsequent ordinary
  // Escape must still close and return focus to the trigger.
  await menu.evaluate((node) => {
    node.dispatchEvent(
      new CompositionEvent('compositionstart', { bubbles: true }),
    );
    node.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );
  expect(await menu.isVisible()).toBe(true);
  expect(await menu.evaluate((node) => document.activeElement === node)).toBe(
    true,
  );
  await menu.evaluate((node) =>
    node.dispatchEvent(
      new CompositionEvent('compositionend', { bubbles: true }),
    ),
  );
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  expect(
    await trigger.evaluate((node) => node === document.activeElement),
  ).toBe(true);

  // Forward Tab past the last popup control must exit and dismiss the dialog
  // rather than cycling back through the trigger focus guards.
  await trigger.press('Enter');
  await menu.getByRole('button', { name: /^产品策划/ }).waitFor();
  await menu.locator('button:not([disabled])').last().focus();
  await page.keyboard.press('Tab');
  await menu.waitFor({ state: 'hidden' });
  expect(
    await trigger.evaluate(
      (node) =>
        document.activeElement !== null &&
        document.activeElement !== document.body &&
        document.activeElement !== node,
    ),
  ).toBe(true);

  // Backward Shift+Tab returns to the trigger first, then exits the dialog.
  await trigger.focus();
  await trigger.press('Enter');
  await menu.waitFor();
  await expect
    .poll(() => menu.evaluate((node) => document.activeElement === node))
    .toBe(true);
  await page.keyboard.press('Shift+Tab');
  await expect
    .poll(() => trigger.evaluate((node) => node === document.activeElement))
    .toBe(true);
  await page.keyboard.press('Shift+Tab');
  await menu.waitFor({ state: 'hidden' });
  expect(
    await trigger.evaluate(
      (node) =>
        document.activeElement !== null &&
        document.activeElement !== document.body &&
        document.activeElement !== node,
    ),
  ).toBe(true);

  // Outside pointerdown (including secondary button) dismisses immediately before
  // release, matching stock rc.2 TeamAction, while press-less synthetic clicks do not.
  await trigger.click();
  await menu.waitFor();
  await leadEditor.evaluate((node) => {
    node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(await menu.isVisible()).toBe(true);
  const editorBox = await leadEditor.boundingBox();
  expect(editorBox).not.toBeNull();
  await page.mouse.move(
    editorBox!.x + editorBox!.width / 2,
    editorBox!.y + editorBox!.height / 2,
  );
  await page.mouse.down({ button: 'right' });
  try {
    await menu.waitFor({ state: 'hidden' });
  } finally {
    await page.mouse.up({ button: 'right' });
  }
  // The stock hover gesture is available while the trigger label fits.
  // With the right panel open the native compact icon is click-only.
  await leadEditor.focus();
  await trigger.hover();
  await menu.getByRole('button', { name: /^产品策划/ }).waitFor();
  expect(
    await leadEditor.evaluate((node) => node === document.activeElement),
  ).toBe(true);
  await trigger.click();
  await expect
    .poll(() => menu.evaluate((node) => document.activeElement === node))
    .toBe(true);
  await trigger.click();
  expect(await menu.isVisible()).toBe(true);
  expect(await trigger.locator('svg').count()).toBe(1);
  const summary = menu
    .getByRole('article')
    .filter({ hasText: '独立复核报告表中的数字' });
  await summary.getByRole('button', { name: '展开', exact: true }).click();
  const collapseTask = summary.getByRole('button', {
    name: '收起',
    exact: true,
  });
  expect(await collapseTask.getAttribute('aria-expanded')).toBe('true');
  await collapseTask.click();
  const currentBadge = member('产品策划').getByText('当前会话', {
    exact: true,
  });
  const assertEmployeeAccent = () =>
    currentBadge.evaluate((node) => {
      const style = getComputedStyle(node);
      const background = style.backgroundColor;
      node.style.setProperty('--dsw-alias-state-business-primary', '#06B6D4');
      const comparison = getComputedStyle(node).backgroundColor;
      node.style.removeProperty('--dsw-alias-state-business-primary');
      const baseline = (element: Element) => {
        const text = element.firstChild!;
        const line = document.createElement('span');
        const marker = document.createElement('span');
        marker.style.cssText = 'display:inline-block;width:0;height:0';
        line.append(text, marker);
        element.append(line);
        const y = marker.getBoundingClientRect().top;
        element.replaceChild(text, line);
        return y;
      };
      return {
        accent: style
          .getPropertyValue('--dsw-alias-state-business-primary')
          .trim(),
        usesEmployeeColor: background !== comparison,
        baselineDifference: Math.abs(
          baseline(node) - baseline(node.previousElementSibling!),
        ),
      };
    });
  expect(await assertEmployeeAccent()).toEqual({
    accent: '#EAB308',
    usesEmployeeColor: true,
    baselineDifference: 0,
  });
  await member('产品策划').click();
  await menu.waitFor({ state: 'hidden' });
  expect(
    await leadEditor.evaluate((node) => node === document.activeElement),
  ).toBe(true);
  expect(await pane.count()).toBe(0);

  const verifyAnchor = async () => {
    const anchor = (await trigger.boundingBox())!;
    const surface = (await menu.boundingBox())!;
    expect(surface.y - (anchor.y + anchor.height)).toBeGreaterThanOrEqual(0);
    expect(surface.y - (anchor.y + anchor.height)).toBeLessThanOrEqual(8);
    expect(Math.abs(surface.x - anchor.x)).toBeLessThanOrEqual(1);
    expect(
      await menu.evaluate((node) => {
        const style = getComputedStyle(node);
        return (
          style.backdropFilter === 'none' &&
          style.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
          !style.backgroundColor.startsWith('rgba(') &&
          style.borderRadius === '12px' &&
          node.getBoundingClientRect().width === 500 &&
          node.getBoundingClientRect().right <= innerWidth
        );
      }),
    ).toBe(true);
  };

  for (const mode of ['light', 'dark'] as const) {
    await theme(mode);
    await show();
    await verifyAnchor();
    expect(await assertEmployeeAccent()).toEqual({
      accent: '#EAB308',
      usesEmployeeColor: true,
      baselineDifference: 0,
    });
    await capture('team-menu-1440-' + mode);
    await member('数据分析').click();
    await tab('数据分析')
      .waitFor()
      .catch(async (cause: unknown) => {
        await capture('first-sidebar-failure-' + mode);
        throw Error(
          JSON.stringify({
            errors,
            tabs: await page.getByRole('tab').allTextContents(),
            pane: await pane.allTextContents(),
          }),
          { cause },
        );
      });
    if (mode === 'light') {
      // A completed list pull with no member has an immediate retry action.
      // The fixture then holds the retry's real pull until the row arrives.
      await pane
        .getByText('暂时无法查看这段会话。', { exact: true })
        .waitFor({ timeout: 2500 });
      expect(await retained(colleague.nativeSessionId)).toBe(0);
      holdCatalogRead();
      await pane.getByRole('button', { name: '重试', exact: true }).click();
      await pane
        .getByRole('status')
        .filter({ hasText: '正在读取会话' })
        .waitFor();
      expect(await retained(colleague.nativeSessionId)).toBe(0);
      await revealNativeCatalog();
    }
    await pane.getByText('A6-b-start', { exact: true }).waitFor();
    await confirmMain();
    const viewport = page.viewportSize()!;
    await page.mouse.move(viewport.width - 1, viewport.height - 1);
    await menu.waitFor({ state: 'hidden' });
    await show();
    await otherTask().click();
    await pane
      .getByText(settledReceiptText, { exact: true })
      .waitFor()
      .catch(async (cause: unknown) => {
        await capture('first-peer-failure-' + mode);
        throw Error(
          JSON.stringify({
            errors,
            tabs: await page.getByRole('tab').allTextContents(),
            pane: await pane.allTextContents(),
            nativeRetain: await retained(secondColleague.nativeSessionId),
          }),
          { cause },
        );
      });
    await pane.getByText('已受理', { exact: true }).waitFor({
      state: 'attached',
    });
    expect(
      await pane
        .locator('button')
        .and(pane.getByRole('button', { name: /打开.*的会话/ }))
        .count(),
    ).toBe(0);
    await tab('实验助理').waitFor();
    await tab('数据分析').click();
    await pane.getByText('A6-b-start', { exact: true }).waitFor();
    await capture('member-sidebar-1440-' + mode);
    await closeTab('实验助理');
    await closeTab('数据分析');
    await expect.poll(() => retained(colleague.nativeSessionId)).toBe(0);
  }

  await show();
  await member('数据分析').click();
  await pane.getByText('A6-b-start', { exact: true }).waitFor();
  await show();
  await otherTask().click();
  await pane.getByText(settledReceiptText, { exact: true }).waitFor();
  await tab('数据分析').waitFor();
  await tab('实验助理').waitFor();
  await expect.poll(() => retained(colleague.nativeSessionId)).toBe(0);
  await tab('数据分析').click();
  await pane.getByText('A6-b-start', { exact: true }).waitFor();
  await page.evaluate(() =>
    window.__delegationNavigation.duplicateColleagueTab(),
  );
  await expect.poll(() => tab('数据分析').count()).toBe(2);
  await tab('数据分析')
    .and(page.getByRole('tab', { selected: true }))
    .getByRole('button', { name: '关闭', exact: true })
    .click();
  await expect.poll(() => tab('数据分析').count()).toBe(1);
  await tab('数据分析').click();
  await releaseColleague();
  await pane.getByText('A6-b-start A6-b-complete', { exact: true }).waitFor();
  await confirmMain();
  const uploadedTo: string[] = [];
  await page.route('**/api/session/uploadFileBinary?*', (route) => {
    uploadedTo.push(
      new URL(route.request().url()).searchParams.get('sessionId')!,
    );
    return route.continue();
  });
  const transfer = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.items.add(
      new File(['main draft only'], 'main-only.txt', { type: 'text/plain' }),
    );
    return data;
  });
  try {
    await leadEditor.dispatchEvent('dragenter', { dataTransfer: transfer });
    await leadEditor.dispatchEvent('dragover', { dataTransfer: transfer });
    await page
      .getByText('文件或图片拖动到此处即可添加', { exact: true })
      .waitFor()
      .catch(async (cause: unknown) => {
        throw Error(
          JSON.stringify({
            attachments: await page.evaluate(() =>
              window.__delegationNavigation.attachments(),
            ),
            statuses: await page.getByRole('status').allTextContents(),
          }),
          { cause },
        );
      });
    expect(
      await page.getByText('当前无法添加文件或图片', { exact: true }).count(),
    ).toBe(0);
    await leadEditor.dispatchEvent('drop', { dataTransfer: transfer });
  } finally {
    await transfer.dispose();
  }
  await expect.poll(() => uploadedTo).toEqual([first.nativeSessionId]);

  // A confirmed native catalog removal clears the content even while the
  // authorized business roster still has the old row.
  await page.route(
    '**/api/session/list',
    async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      json.result.value.items = json.result.value.items.filter(
        ({ sessionId }: { sessionId: string }) =>
          sessionId !== colleague.nativeSessionId,
      );
      await route.fulfill({ response, json });
    },
    { times: 1 },
  );
  await page.evaluate(() =>
    window.__delegationNavigation.refreshNativeCatalog(),
  );
  await expect.poll(() => retained(colleague.nativeSessionId)).toBe(0);
  await tab('协作会话').waitFor();
  expect(
    await pane.getByText('A6-b-start A6-b-complete', { exact: true }).count(),
  ).toBe(0);

  // A cold native catalog still follows by the directory's exact A1 address.
  // An authenticated directory revocation ends the retain and removes content.
  await page.route('**/api/v1/d-entry/account/status', (route) =>
    route.fulfill({
      json: {
        ...bootstrap.directory,
        revision: 3,
        roots: bootstrap.directory.roots.filter(
          (root) => root.threadId !== colleague.threadId,
        ),
      },
    }),
  );
  await page.evaluate(() => window.__delegationNavigation.refreshDirectory());
  await expect.poll(() => retained(colleague.nativeSessionId)).toBe(0);
  expect(
    await pane.getByText('A6-b-start A6-b-complete', { exact: true }).count(),
  ).toBe(0);
  await tab('实验助理').click();
  await pane.getByText(settledReceiptText, { exact: true }).waitFor();
  await confirmMain();
  for (const name of ['实验助理', '协作会话']) await closeTab(name);
  await expect.poll(() => retained(secondColleague.nativeSessionId)).toBe(0);

  await page.setViewportSize({ width: 390, height: 650 });
  // The native AppFrame applies its drawer layout after the viewport resize.
  await page
    .locator('[data-sidebar-drawer][data-sidebar-collapsed]')
    .waitFor({ state: 'attached' });
  const mobileSummary = menu
    .getByRole('article')
    .filter({ hasText: '独立整理并核对实验记录' });
  for (const mode of ['light', 'dark'] as const) {
    await theme(mode);
    await trigger.scrollIntoViewIfNeeded();
    await show();
    const expand = mobileSummary.getByRole('button', {
      name: '展开',
      exact: true,
    });
    await expand.click();
    const bounds = (await menu.boundingBox())!;
    const anchor = (await trigger.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
    expect(bounds.y - (anchor.y + anchor.height)).toBeGreaterThanOrEqual(0);
    expect(bounds.y - (anchor.y + anchor.height)).toBeLessThanOrEqual(8);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(650);
    await mobileSummary
      .getByRole('button', { name: '收起', exact: true })
      .click();
    await capture('team-menu-390-' + mode);
    await trigger.press('Escape');
    await menu.waitFor({ state: 'hidden' });
  }
  introduceMismatchedRow();
  await show();
  expect(await task('会话归属不符').isDisabled()).toBe(true);
  await otherTask().click();
  await pane.getByText(settledReceiptText, { exact: true }).waitFor();
  await revokePlugin();
  await expect.poll(() => retained(secondColleague.nativeSessionId)).toBe(0);
  await trigger.waitFor({ state: 'hidden' });
  // The tab title is rendered separately from the released history reference.
  await expect.poll(() => tab('协作会话').count()).toBe(1);
  expect(await tab('实验助理').count()).toBe(0);
  expect(uploadedTo).toEqual([first.nativeSessionId]);
  expect(errors).toEqual([]);
  if (output)
    console.info('Team popover and member sidebar screenshots:', output);
}

async function delegationLink(page: Page, name = '打开数据分析的会话') {
  const action = page.locator(`button[aria-label="${name}"]`);
  await action.waitFor({ state: 'attached' });
  const turnId = await action.evaluate((node) =>
    node.closest('[data-chat-turn]')?.getAttribute('data-chat-turn'),
  );
  expect(turnId).toBeTruthy();
  const turn = page.locator(`button[data-turn-process="${turnId}"]`);
  if ((await turn.getAttribute('aria-expanded')) === 'false')
    await turn.click();
  const step = page.locator('[data-step-process]').filter({ has: action });
  if ((await step.count()) && !(await action.isVisible())) {
    const group = step.getByRole('button').first();
    if ((await group.getAttribute('aria-expanded')) === 'false')
      await group.click();
  }
  return page.getByRole('button', { name, exact: true });
}

async function assertDelegationCard(
  page: Page,
  editor: Locator,
  link: Locator,
  reads: TeamReads,
  directory: AccountBootstrap['directory'],
  statusReads: () => number,
) {
  const mainUrl = page.url();
  const draft = '核对任务回执后继续这条草稿。';
  await editor.fill(draft);
  const output =
    process.env.ALLRICE_RUN_TEAM_TASK_SCREENSHOTS === '1'
      ? await createBrowserArtifacts()
      : undefined;
  const receipt = page.locator(`[data-delegation-receipt="${delegationId}"]`);
  const summary = receipt.getByRole('button', { name: /数据分析 · 团队任务/ });
  const heading = receipt.getByRole('heading', {
    name: resultText,
    exact: true,
  });
  const pane = page.locator('[data-team-conversation]:visible');
  const tab = page.getByRole('tab', { name: '数据分析' });
  const scroll = link.locator(
    'xpath=ancestor::*[@data-conversation-scroll][1]',
  );
  await scroll.evaluate((node) => {
    // Make the short history scrollable on desktop too.
    const spacer = document.createElement('div');
    spacer.style.cssText = 'height: 900px; flex: none;';
    node.prepend(spacer);
  });
  const scrollPosition = () => scroll.evaluate((node) => node.scrollTop);
  let imageReads = 0;
  await page.route('https://receipt.example.test/**', (route) => {
    imageReads++;
    return route.abort();
  });
  await receipt.getByText('已完成', { exact: true }).waitFor();
  const rendered = await receipt.evaluateHandle((row) => {
    const faults: string[] = [];
    const observer = new MutationObserver(() => {
      if (!row.querySelector('button[aria-label="打开数据分析的会话"]'))
        faults.push('missing conversation action');
      if (row.textContent?.includes('已受理，排队中'))
        faults.push('returned to queued');
    });
    observer.observe(row, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return { faults, observer };
  });
  try {
    for (const revision of [3, 4, 5]) {
      const before = await page.evaluate(() =>
        window.__delegationNavigation.directoryUpdates(),
      );
      await page.route(
        '**/api/v1/d-entry/account/status',
        (route) => route.fulfill({ json: { ...directory, revision } }),
        { times: 1 },
      );
      await page.evaluate(() =>
        window.__delegationNavigation.refreshDirectory(),
      );
      await page.waitForFunction(
        (seen) => window.__delegationNavigation.directoryUpdates() > seen,
        before,
      );
      expect(await link.count()).toBe(1);
      expect(await receipt.getByText('已完成', { exact: true }).count()).toBe(
        1,
      );
    }
  } finally {
    expect(
      await rendered.evaluate(({ faults, observer }) => {
        observer.disconnect();
        return faults;
      }),
    ).toEqual([]);
    await rendered.dispose();
  }

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      await page.evaluate(
        (theme) => window.__delegationNavigation.setTheme(theme),
        theme,
      );
      await page.waitForFunction(
        (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
        theme === 'dark',
      );
      await summary.waitFor();
      expect(await summary.getAttribute('aria-expanded')).toBe('false');
      expect(await heading.count()).toBe(0);
      expect(await receipt.locator('details, summary').count()).toBe(0);
      expect((await summary.boundingBox())!.height).toBe(24);
      expect(await link.textContent()).toBe('查看会话');
      expect(await summary.locator('button').count()).toBe(0);
      if (output) {
        await summary.scrollIntoViewIfNeeded();
        await page.screenshot({
          path: join(output, `task-receipt-collapsed-${width}-${theme}.png`),
          animations: 'disabled',
        });
      }
      await summary.press('Enter');
      await heading.waitFor();
      await receipt
        .locator('strong')
        .getByText('已核对报告数字', { exact: true })
        .waitFor();
      expect(await receipt.locator('img').count()).toBe(0);
      expect(
        await page
          .getByText('数据分析 · 团队任务', { exact: true })
          .filter({ visible: true })
          .count(),
      ).toBeGreaterThan(0);
      expect(
        await page
          .getByText('已完成', { exact: true })
          .filter({ visible: true })
          .count(),
      ).toBeGreaterThan(0);
      await link.evaluate((node) =>
        node.scrollIntoView({ block: 'center', behavior: 'instant' }),
      );
      if (output)
        await page.screenshot({
          path: join(output, `task-receipt-${width}-${theme}.png`),
          animations: 'disabled',
        });
      const top = await scrollPosition();
      expect(top).toBeGreaterThan(0);
      await link.click();
      expect(await summary.getAttribute('aria-expanded')).toBe('true');
      await pane
        .getByText('A6-b-start A6-b-complete', { exact: true })
        .waitFor()
        .catch(async (cause: unknown) => {
          throw Error(
            `${width}px ${theme} · ${await page.locator('body').ariaSnapshot()}`,
            { cause },
          );
        });
      await pane.getByRole('status').filter({ hasText: '只读会话' }).waitFor();
      expect(await pane.locator('[data-composer-input]:visible').count()).toBe(
        0,
      );
      expect(page.url()).toBe(mainUrl);
      if (output)
        await page.screenshot({
          path: join(output, `task-drawer-${width}-${theme}.png`),
          animations: 'disabled',
        });
      await tab.click();
      await tab.getByRole('button', { name: '关闭', exact: true }).click();
      await pane.waitFor({ state: 'hidden' });
      await editor.waitFor();
      expect(await editor.textContent()).toBe(draft);
      expect(await scrollPosition()).toBeCloseTo(top, 0);
      await summary.press('Enter');
      await heading.waitFor({ state: 'hidden' });
    }
  }
  expect(imageReads).toBe(0);

  reads.receiptFailNext = true;
  await link.click();
  await receipt
    .getByText('暂时无法在右侧打开这段会话。', { exact: true })
    .waitFor();
  expect(await receipt.getByText('已完成', { exact: true }).isVisible()).toBe(
    true,
  );
  await link.click();
  await pane.getByText('A6-b-start A6-b-complete', { exact: true }).waitFor();
  expect(await summary.getAttribute('aria-expanded')).toBe('false');
  await tab.getByRole('button', { name: '关闭', exact: true }).click();
  await pane.waitFor({ state: 'hidden' });

  await summary.press('Enter');
  await heading.waitFor();
  const readsAtWithdrawal = statusReads();
  await page.evaluate(() =>
    window.__delegationNavigation.setWorkspaceAccess(false),
  );
  await receipt.getByText('已失去委派访问权限', { exact: true }).waitFor();
  expect(await heading.count()).toBe(0);
  expect(await link.count()).toBe(0);
  expect(statusReads()).toBe(readsAtWithdrawal);
  await page.evaluate(() =>
    window.__delegationNavigation.setWorkspaceAccess(true),
  );
  await link.waitFor();

  reads.removeColleague = true;
  await link.click();
  await receipt.getByText('已失去委派访问权限', { exact: true }).waitFor();
  expect(await link.count()).toBe(0);
  await pane.waitFor({ state: 'hidden' });
  expect(page.url()).toBe(mainUrl);
  expect(await editor.textContent()).toBe(draft);
  expect(
    await page.getByRole('button', { name: '前往同事所在工作区' }).count(),
  ).toBe(0);
}

type TeamReads = {
  sources: string[];
  hold?: Promise<void>;
  removeColleague: boolean;
  denyNext?: boolean;
  failNext?: boolean;
  failing?: boolean;
  receiptFailNext?: boolean;
  queued?: boolean;
  stopped?: boolean;
};

async function assertTeamStop(
  page: Page,
  fixture: ReturnType<typeof accountFixture>,
  reads: TeamReads,
  drawerFirst: boolean,
  revealCatalog: () => void,
  replaceMemberRoot: (available: boolean) => Promise<void>,
  releaseTurnEnd: () => void,
  switchLeadAndReturn: () => Promise<void>,
) {
  const trigger = page.getByRole('button', { name: '智能体团队', exact: true });
  const menu = page.getByRole('dialog', { name: '智能体团队' });
  const task = menu
    .getByRole('article')
    .filter({ hasText: '独立复核报告表中的数字' });
  const pane = page.locator('[data-team-conversation]:visible');
  const reply = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const requests: string[] = [];
  const main = page.url();
  const editor = composer(page, fixture.first.nativeSessionId);
  await editor.fill('保留负责人的草稿');
  let queueCancellations = 0;
  if (drawerFirst)
    await page.route(
      (url) => url.pathname === '/api/v1/me/native-task-queue',
      async (route) => {
        if (route.request().method() !== 'DELETE') return route.fallback();
        const { searchParams } = new URL(route.request().url());
        expect(Object.fromEntries(searchParams)).toEqual({
          id: fixture.colleagues[0]!.id,
          teamThreadId: fixture.first.threadId,
        });
        expect(route.request().headers()['x-allrice-expected-session-id']).toBe(
          fixture.bootstrap.accountId,
        );
        queueCancellations++;
        reads.queued = false;
        await route.fulfill({ json: { outcome: 'already_started' } });
      },
    );
  await page.route('**/api/session/cancel', async (route) => {
    const wire = route.request().postDataJSON();
    requests.push(wire.payload.args.request.sessionId);
    await reply.promise;
    try {
      const result = await route.fetch();
      expect((await result.json()).result).toEqual({
        ok: true,
        value: { accepted: true },
      });
      if (drawerFirst) {
        // The original Host accepted the stop. Deliver the error a lossy
        // carrier presents before the browser sees that turn's terminal event.
        await route.fulfill({
          json: {
            type: 'server-response',
            rpcId: wire.rpcId,
            result: {
              ok: false,
              error: {
                code: 'gateway/service-unavailable',
                message: 'Response lost',
                details: {},
              },
            },
          },
        });
      } else {
        reads.stopped = true;
        await route.fulfill({ response: result });
      }
    } finally {
      released.resolve();
    }
  });
  const cancel = task.getByRole('button', { name: '取消任务', exact: true });
  const view = task.getByRole('button', { name: '查看会话', exact: true });
  const submitted = () =>
    expect
      .poll(() => requests, { timeout: 7000 })
      .toEqual([fixture.colleague.nativeSessionId]);
  try {
    await trigger.click();
    if (drawerFirst) {
      await task.getByRole('button', { name: '查看会话', exact: true }).click();
      await pane.getByText('暂时无法查看这段会话。', { exact: true }).waitFor();
      expect(
        await pane
          .getByRole('button', { name: '停止生成', exact: true })
          .count(),
      ).toBe(0);
      await trigger.click();
      await cancel.click();
      await task.getByText('进行中', { exact: true }).waitFor();
      expect(queueCancellations).toBe(1);
      expect(requests).toEqual([]);
      await trigger.press('Escape');
      revealCatalog();
      await pane.getByRole('button', { name: '停止生成', exact: true }).click();
      await submitted();
      expect(
        await pane.getByRole('button', { name: '正在停止…' }).isDisabled(),
      ).toBe(true);
      await trigger.click();
      await task.getByRole('button', { name: '正在取消…' }).waitFor();
      expect(
        await task.getByRole('button', { name: '正在取消…' }).isDisabled(),
      ).toBe(true);
      await trigger.press('Escape');
    } else {
      await task.waitFor();
      await trigger.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      await replaceMemberRoot(false);
      await replaceMemberRoot(true);
      const nextRoster = Promise.withResolvers<void>();
      reads.hold = nextRoster.promise;
      try {
        await trigger.click();
        await menu.getByRole('button', { name: /^实验助理/ }).waitFor();
        expect(await task.count()).toBe(0);
      } finally {
        reads.hold = undefined;
        nextRoster.resolve();
      }
      await cancel.waitFor();
      const bounds = (await task.boundingBox())!;
      const danger = (await cancel.boundingBox())!;
      const safe = (await view.boundingBox())!;
      expect(danger.x - bounds.x).toBeLessThan(15);
      expect(safe.x - danger.x - danger.width).toBeGreaterThan(40);
      expect(await cancel.getAttribute('data-tone')).toBe('neutral');
      expect(await view.getAttribute('data-tone')).toBe('neutral');
      await cancel.click();
      await submitted();
      expect(
        await task.getByRole('button', { name: '正在取消…' }).isDisabled(),
      ).toBe(true);
      await task.getByRole('button', { name: '查看会话', exact: true }).click();
      await pane.getByRole('button', { name: '正在停止…' }).waitFor();
      expect(
        await pane.getByRole('button', { name: '正在停止…' }).isDisabled(),
      ).toBe(true);
    }
    expect(requests).toEqual([fixture.colleague.nativeSessionId]);
  } finally {
    reply.resolve();
    if (requests.length) await released.promise;
  }
  if (drawerFirst) {
    try {
      await page.waitForResponse(
        (response) =>
          response.ok() && response.url().endsWith('/delegation?metrics=1'),
      );
      expect(
        await pane.getByRole('button', { name: '正在停止…' }).isDisabled(),
      ).toBe(true);
      await switchLeadAndReturn();
      await trigger.click();
      await task.getByRole('button', { name: '正在取消…' }).waitFor();
      expect(
        await task.getByRole('button', { name: '正在取消…' }).isDisabled(),
      ).toBe(true);
      await trigger.press('Escape');
      expect(requests).toEqual([fixture.colleague.nativeSessionId]);
    } finally {
      reads.stopped = true;
      releaseTurnEnd();
    }
    await page.evaluate(() =>
      window.__delegationNavigation.refreshNativeCatalog(),
    );
    const retry = pane.getByRole('button', { name: '重试', exact: true });
    if (await retry.isVisible()) await retry.click();
  }
  if (!drawerFirst) {
    await pane
      .getByText(
        '同一步骤连续 12 次没有进展，已停止本次任务。请检查工具权限或调整任务。',
        { exact: true },
      )
      .waitFor();
  }
  await pane
    .getByRole('button', { name: '正在停止…' })
    .waitFor({ state: 'hidden' });
  expect(requests).toEqual([fixture.colleague.nativeSessionId]);
  if (drawerFirst)
    expect(new URL(page.url()).searchParams.get('threadId')).toBe(
      fixture.first.threadId,
    );
  else expect(page.url()).toBe(main);
  expect(await editor.textContent()).toBe('保留负责人的草稿');
}

async function conversationStatus(
  pane: Locator,
  text: string,
  loading: boolean,
) {
  const message = pane.getByText(text, { exact: true });
  await message.waitFor();
  expect(
    await message.evaluate((element) => {
      const state = element.closest('[role="status"]')!;
      const bounds = state.getBoundingClientRect();
      const panel = state.parentElement!.getBoundingClientRect();
      const toolbarHeight =
        state
          .parentElement!.querySelector(':scope > header')
          ?.getBoundingClientRect().height ?? 0;
      const style = getComputedStyle(state);
      const native = document.createElement('span');
      native.style.color = 'var(--dsw-alias-label-secondary)';
      state.append(native);
      try {
        return {
          font: style.fontSize,
          secondary: style.color === getComputedStyle(native).color,
          centered:
            style.justifyContent === 'center' &&
            style.alignItems === 'center' &&
            Math.abs(bounds.height + toolbarHeight - panel.height) < 1,
          spinner: state.querySelector('[data-state="ongoing"]') !== null,
        };
      } finally {
        native.remove();
      }
    }),
  ).toEqual({
    font: '13px',
    secondary: true,
    centered: true,
    spinner: loading,
  });
  return message;
}

async function assertTeamRestored(
  page: Page,
  fixture: ReturnType<typeof accountFixture>,
  unrelated: { threadId: string; nativeSessionId: string },
  reads: TeamReads,
  grantOtherRoot: (enabled: boolean) => void,
  setGrant: (enabled: boolean) => Promise<void>,
  reconnectNative: () => Promise<void>,
) {
  const { first, colleague } = fixture;
  const editor = composer(page, first.nativeSessionId);
  const draft = '切回以后，继续编辑这条尚未发送的草稿。';
  const pane = page.locator('[data-team-conversation]:visible');
  const tab = page.getByRole('tab', { name: '数据分析' });
  const emptyTab = page.getByRole('tab', { name: '实验助理' });
  const fallback = page.getByRole('tab', { name: '协作会话' });
  const reply = pane.getByText('A6-b-start A6-b-complete', { exact: true });
  const message = pane.getByText('请核对报告里的数字。', { exact: true });
  const unavailable = '这段会话已失去访问权限。';
  const transient = '暂时无法查看这段会话。';
  const output =
    process.env.ALLRICE_RUN_TEAM_TASK_SCREENSHOTS === '1'
      ? await createBrowserArtifacts()
      : undefined;
  const capture = (name: string) =>
    output &&
    page.screenshot({
      path: join(output, name + '.png'),
      animations: 'disabled',
    });
  if (output) console.info('Colleague viewer screenshots:', output);

  const captureState = async (
    state: string,
    mode: string,
    visible: Locator,
  ) => {
    if (!output) return;
    await capture(`${state}-1440-${mode}`);
    await page.setViewportSize({ width: 390, height: 650 });
    try {
      await visible.waitFor();
      await capture(`${state}-390-${mode}`);
    } finally {
      await page.setViewportSize({ width: 1440, height: 900 });
    }
  };
  const status = (text: string, loading = false) =>
    conversationStatus(pane, text, loading);

  const row = (threadId: string) =>
    page.locator(`[data-row-key="session:${threadId}"]`);
  const trigger = page.getByRole('button', { name: '智能体团队', exact: true });
  const preview = page.locator('[data-team-trigger-preview]');
  const menu = page.getByRole('dialog', { name: '智能体团队' });
  const waitForGrant = (nativeId = first.nativeSessionId) =>
    page.waitForFunction(
      (id) => window.__delegationNavigation.teamGrantPending(id),
      nativeId,
    );
  const releaseGrant = () =>
    page.evaluate(() => window.__delegationNavigation.releaseTeamGrant());
  const expectNoTrigger = async () => {
    expect(await trigger.count()).toBe(0);
    expect(await preview.count()).toBe(0);
  };
  await waitForGrant();
  await expectNoTrigger();
  await releaseGrant();
  await trigger.waitFor();
  const show = async (name: string) => {
    const before = reads.sources.length;
    try {
      await trigger.waitFor();
      // This case tests the restored history and roster. The sidebar case
      // exercises hover and pointer activation independently.
      await trigger.press('Enter');
      await menu.getByRole('button', { name: new RegExp('^' + name) }).click();
    } catch (cause) {
      throw Error(
        JSON.stringify({
          member: name,
          expanded: await trigger.evaluateAll((buttons) =>
            buttons.map((button) => button.getAttribute('aria-expanded')),
          ),
          menu: await menu.allTextContents(),
          rosterReads: reads.sources.length - before,
        }),
        { cause },
      );
    }
    await menu.waitFor({ state: 'hidden' });
  };
  const closeMenu = async () => {
    await trigger.press('Escape');
    await menu.waitFor({ state: 'hidden' });
  };
  const teamTabCount = (id: string) =>
    page.evaluate((session) => {
      const stored = localStorage.getItem('dsh.sidebar-right.v1.' + session);
      if (!stored) return null;
      return Object.values(
        JSON.parse(stored).bySession[session].layout.tabs as Record<
          string,
          { kind: string }
        >,
      ).filter((record) => record.kind === 'allrice-team-conversation').length;
    }, id);
  const retainCount = () =>
    page.evaluate(
      (id) => window.__delegationNavigation.retained(id),
      colleague.nativeSessionId,
    );
  const otherDraft = '保留在另一段对话中的草稿';
  let visitedOther = false;
  const away = async () => {
    await row(unrelated.threadId).click();
    const otherEditor = composer(page, unrelated.nativeSessionId);
    await otherEditor.waitFor();
    if (!visitedOther) {
      // The native blank row will remain available for later switches while
      // it has unsent input, independently from the colleague's draft.
      await page.waitForFunction(
        (id) => window.__delegationNavigation.isSessionOpen(id),
        unrelated.nativeSessionId,
      );
      expect(await otherEditor.textContent()).toBe('');
      await otherEditor.fill(otherDraft);
      visitedOther = true;
    } else await expect.poll(() => otherEditor.textContent()).toBe(otherDraft);
    await page.waitForURL(
      (url) => url.searchParams.get('threadId') === unrelated.threadId,
    );
    expect(await tab.count()).toBe(0);
    expect(await fallback.count()).toBe(0);
    expect(
      await page
        .getByText(unavailable, { exact: true })
        .filter({ visible: true })
        .count(),
    ).toBe(0);
    await expect.poll(retainCount).toBe(0);
    // rc.2 can mount the composer before the native history baseline arrives.
    // Wait for the unrelated conversation to open before switching back.
    await page.waitForFunction(
      (id) => window.__delegationNavigation.isSessionOpen(id),
      unrelated.nativeSessionId,
    );
  };
  const back = async () => {
    await row(first.threadId).click();
    await editor.waitFor();
    await page.waitForURL(
      (url) => url.searchParams.get('threadId') === first.threadId,
    );
    await expect.poll(() => editor.textContent()).toBe(draft);
    await page.waitForFunction(
      (id) => window.__delegationNavigation.isSessionOpen(id),
      first.nativeSessionId,
    );
  };
  await editor.fill(draft);

  const siblingPositions = async () =>
    Promise.all(
      ['交付成果', '企业资料'].map(async (name) => {
        const button = page.getByRole('button', {
          name: new RegExp('^' + name),
        });
        await button.waitFor().catch(async (cause: unknown) => {
          const buttons = (await page.locator('body').ariaSnapshot())
            .split('\n')
            .filter((line) => /button|toolbar/.test(line))
            .join('\n');
          throw Error(buttons, { cause });
        });
        return (await button.boundingBox())!.x;
      }),
    );
  grantOtherRoot(true);
  try {
    await away();
    await page.evaluate(
      (id) => window.__delegationNavigation.holdTeamGrant(id),
      first.nativeSessionId,
    );
    await back();
    await waitForGrant();
    await preview.waitFor();
    expect(await trigger.count()).toBe(0);
    expect(await preview.getAttribute('aria-hidden')).toBe('true');
    const label = preview.getByText('智能体团队', { exact: true });
    await label.waitFor();
    expect(await preview.locator('svg').count()).toBe(1);
    expect(
      await preview.evaluate((element) => ({
        tag: element.tagName,
        width: element.parentElement!.getBoundingClientRect().width,
        tabIndex: (element as HTMLElement).tabIndex,
        pointerEvents: getComputedStyle(element).pointerEvents,
        containsFocus: element.contains(document.activeElement),
      })),
    ).toEqual({
      tag: 'SPAN',
      width: 93,
      tabIndex: -1,
      pointerEvents: 'none',
      containsFocus: false,
    });
    const readsBeforePreview = reads.sources.length;
    const bounds = (await preview.boundingBox())!;
    await page.mouse.click(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2,
    );
    expect(await menu.count()).toBe(0);
    const desktopPending = await siblingPositions();
    await capture('team-grant-pending-1440-light');
    await page.setViewportSize({ width: 390, height: 844 });
    await label.waitFor({ state: 'hidden' });
    expect(await trigger.count()).toBe(0);
    expect((await preview.boundingBox())?.width).toBe(28);
    const mobilePending = await siblingPositions();
    await capture('team-grant-pending-390-light');
    expect(reads.sources.length).toBe(readsBeforePreview);
    const failureCount = await page.evaluate((id) => {
      const trace = window.__delegationNavigation;
      trace.failNextTeamAccess();
      trace.holdTeamGrant(id);
      return trace.teamAccessFailures();
    }, first.nativeSessionId);
    await page.waitForFunction(
      (count) =>
        window.__delegationNavigation.teamAccessFailures() === count + 1,
      failureCount,
    );
    await waitForGrant();
    expect(await preview.getAttribute('aria-hidden')).toBe('true');
    expect(await trigger.count()).toBe(0);
    expect(await siblingPositions()).toEqual(mobilePending);
    await releaseGrant();
    await trigger.waitFor();
    expect(await preview.count()).toBe(0);
    expect(await siblingPositions()).toEqual(mobilePending);
    await capture('team-grant-confirmed-390-light');
    await page.setViewportSize({ width: 1440, height: 900 });
    // rc.2 restores the desktop sidebar asynchronously after a mobile resize.
    await expect.poll(siblingPositions).toEqual(desktopPending);
    await capture('team-grant-confirmed-1440-light');
  } finally {
    grantOtherRoot(false);
    await releaseGrant();
    await page.setViewportSize({ width: 1440, height: 900 });
  }

  // Hold both roots so the round trip cannot replace the denied appearance
  // with a fresh proof before we inspect the original session's header.
  reads.denyNext = true;
  await trigger.press('Enter');
  await menu.getByText('团队进展已失去访问权限。', { exact: true }).waitFor();
  await closeMenu();
  grantOtherRoot(true);
  try {
    await page.evaluate(
      (ids) => {
        for (const id of ids) window.__delegationNavigation.holdTeamGrant(id);
      },
      [unrelated.nativeSessionId, first.nativeSessionId],
    );
    await away();
    await waitForGrant(unrelated.nativeSessionId);
    await back();
    await waitForGrant();
    await siblingPositions();
    await expectNoTrigger();
  } finally {
    grantOtherRoot(false);
    await releaseGrant();
  }
  await trigger.waitFor();

  // The menu can close while it is the only consumer of a slow response.
  // Reopening must start a fresh read, even before the old response arrives.
  const oldRead = Promise.withResolvers<void>();
  reads.hold = oldRead.promise;
  let before = reads.sources.length;
  try {
    await trigger.click();
    await expect.poll(() => reads.sources.length - before).toBe(1);
    await closeMenu();
    reads.hold = undefined;
    reads.removeColleague = true;
    await trigger.click();
    await menu.getByRole('button', { name: /^产品策划/ }).waitFor();
    expect(reads.sources.length - before).toBe(2);
    expect(await menu.getByRole('button', { name: /^数据分析/ }).count()).toBe(
      0,
    );
    await closeMenu();
  } finally {
    reads.removeColleague = false;
    reads.hold = undefined;
    oldRead.resolve();
  }

  await show('数据分析');
  await tab.waitFor();
  await reply.waitFor();
  await message.waitFor();
  const originalId = await page.evaluate(() =>
    window.__delegationNavigation.duplicateColleagueTab(),
  );
  await expect.poll(() => tab.count()).toBe(2);
  const originalSelector = `[data-dockkit-tab="${originalId}"]`;
  const original = tab.and(page.locator(originalSelector));
  const duplicate = tab.and(
    page.locator(`[data-dockkit-tab]:not(${originalSelector})`),
  );
  const activeDuplicate = duplicate.and(
    page.getByRole('tab', { selected: true }),
  );
  const close = activeDuplicate.getByRole('button', {
    name: '关闭',
    exact: true,
  });
  await close.hover();
  await close.click();
  await duplicate.waitFor({ state: 'detached' });
  await expect.poll(() => tab.count()).toBe(1);
  await original.click();
  await reply.waitFor();
  expect(await retainCount()).toBe(1);
  await reconnectNative();
  await reply.waitFor();
  await expect.poll(retainCount).toBe(1);
  expect(await editor.textContent()).toBe(draft);
  await show('实验助理');
  await emptyTab.waitFor();
  await tab.click();
  await reply.waitFor();
  await expect.poll(() => teamTabCount(first.nativeSessionId)).toBe(2);
  await page.evaluate(
    ({ source, other }) => {
      const layout = localStorage.getItem('dsh.sidebar-right.v1.' + source);
      if (layout === null) throw Error('Missing original sidebar layout');
      localStorage.setItem(
        'dsh.sidebar-right.v1.' + other,
        JSON.stringify({
          bySession: { [other]: JSON.parse(layout).bySession[source] },
        }),
      );
    },
    { source: first.nativeSessionId, other: unrelated.nativeSessionId },
  );
  const beforeForeignScope = reads.sources.length;
  await away();
  await expect.poll(() => teamTabCount(unrelated.nativeSessionId)).toBe(0);
  expect(reads.sources.length).toBe(beforeForeignScope);
  await back();
  await reply.waitFor();

  const failureCount = await page.evaluate(() => {
    const count = window.__delegationNavigation.teamAccessFailures();
    window.__delegationNavigation.failNextTeamAccess();
    window.dispatchEvent(new Event('focus'));
    return count;
  });
  await page.waitForFunction(
    (count) => window.__delegationNavigation.teamAccessFailures() === count + 1,
    failureCount,
  );
  expect(await reply.isVisible()).toBe(true);
  expect(await trigger.isVisible()).toBe(true);
  expect(await retainCount()).toBe(1);

  for (const mode of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: mode });
    await page.evaluate(
      (value) => window.__delegationNavigation.setTheme(value),
      mode,
    );
    await page.waitForFunction(
      (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
      mode === 'dark',
    );
    await away();
    const read = Promise.withResolvers<void>();
    reads.hold = read.promise;
    const before = reads.sources.length;
    try {
      await back();
      await expect
        .poll(() => reads.sources.slice(before))
        .toEqual([first.threadId]);
      const pending = await status('正在读取会话', true);
      expect(await tab.count()).toBe(0);
      expect(await emptyTab.count()).toBe(0);
      expect(
        await fallback.and(page.getByRole('tab', { selected: true })).count(),
      ).toBe(1);
      expect(await reply.count()).toBe(0);
      expect(await retainCount()).toBe(0);
      await captureState('loading', mode, pending);
      // A simultaneous menu open must join the same authorized roster read.
      await trigger.click();
      await menu.getByText('正在加载团队…', { exact: true }).waitFor();
      await expect
        .poll(() => menu.evaluate((node) => node === document.activeElement))
        .toBe(true);
      // Async composer focus moving away from the trigger while the dialog is
      // open emits Base UI's non-guard focus-out; it must not dismiss the menu.
      await trigger.focus();
      await expect
        .poll(() => trigger.evaluate((node) => node === document.activeElement))
        .toBe(true);
      await editor.evaluate((node) => (node as HTMLElement).focus());
      await expect
        .poll(() => editor.evaluate((node) => node === document.activeElement))
        .toBe(true);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          ),
      );
      expect(
        await menu.getByText('正在加载团队…', { exact: true }).isVisible(),
      ).toBe(true);
    } catch (cause) {
      await capture('first-restore-failure-1440-' + mode);
      throw Error(
        JSON.stringify({
          tabs: await page.getByRole('tab').allTextContents(),
          status: await page.getByRole('status').allTextContents(),
          teamReads: reads.sources.length - before,
        }),
        { cause },
      );
    } finally {
      reads.hold = undefined;
      read.resolve();
    }

    await menu.getByRole('button', { name: /^产品策划/ }).waitFor();
    expect(reads.sources.slice(before)).toEqual([first.threadId]);
    const size = (await menu.boundingBox())!;
    const settledBeforeFailure = await page.evaluate(() =>
      window.__delegationNavigation.rosterSettled(),
    );
    const rendered = await menu.evaluateHandle((panel) => {
      const faults: string[] = [];
      const observer = new MutationObserver(() => {
        if (panel.querySelector('[role="alert"]'))
          faults.push('unexpected alert');
        if (!panel.textContent?.includes('数据分析'))
          faults.push('member disappeared');
      });
      observer.observe(panel, {
        subtree: true,
        childList: true,
        characterData: true,
      });
      return { faults, observer };
    });
    reads.failing = true;
    try {
      await page.waitForFunction(
        (before) => window.__delegationNavigation.rosterSettled() > before,
        settledBeforeFailure,
      );
      expect(await menu.getByRole('alert').count()).toBe(0);
      expect(
        await menu.getByRole('heading', { name: /^成员/ }).isVisible(),
      ).toBe(true);
      const colleagueCard = menu.getByRole('button', { name: /^数据分析/ });
      expect(await colleagueCard.isVisible()).toBe(true);
      expect(
        await colleagueCard
          .locator('svg[data-employee-avatar]')
          .getAttribute('data-employee-avatar'),
      ).toBe('teal');
      const sharedTask = menu
        .getByRole('article')
        .filter({ hasText: '数据分析' });
      expect(
        await sharedTask
          .locator('svg[data-employee-avatar]')
          .getAttribute('data-employee-avatar'),
      ).toBe('teal');
      const failedSize = (await menu.boundingBox())!;
      expect(failedSize.width).toBeCloseTo(size.width, 0);
      expect(failedSize.height).toBeCloseTo(size.height, 0);
      await capture('team-refresh-failed-1440-' + mode);
    } finally {
      reads.failing = false;
      expect(
        await rendered.evaluate(({ observer, faults }) => {
          observer.disconnect();
          return faults;
        }),
      ).toEqual([]);
      await rendered.dispose();
    }
    await closeMenu();
    await tab.waitFor();
    await reply.waitFor();
    await message.waitFor();
    const avatar = pane.locator('[data-allrice-chat-avatar] svg').first();
    expect(await avatar.getAttribute('data-employee-avatar')).toBe('teal');
    expect(await pane.locator('[contenteditable="true"]').count()).toBe(0);
    expect(await pane.getByText(unavailable, { exact: true }).count()).toBe(0);
    expect(await editor.textContent()).toBe(draft);
    await captureState('restored', mode, reply);
    await emptyTab.click();
    await status('这段会话还没有消息。');
    await tab.click();
    await reply.waitFor();

    // The original native tab may be present even though the team's current
    // authorized roster has changed while the source conversation was hidden.
    await away();
    reads.removeColleague = true;
    await back();
    const failed = await status(unavailable);
    expect(await tab.count()).toBe(0);
    expect(await reply.count()).toBe(0);
    expect(await retainCount()).toBe(0);
    await captureState('unavailable', mode, failed);

    reads.removeColleague = false;
    await emptyTab.click();
    const empty = await status('这段会话还没有消息。');
    await captureState('empty', mode, empty);
    await show('数据分析');
    await reply.waitFor();
  }
  const beforeReload = reads.sources.length;
  await page.reload();
  await waitForGrant();
  await expectNoTrigger();
  await releaseGrant();
  await tab.waitFor();
  await reply.waitFor();
  await message.waitFor();
  await emptyTab.waitFor();
  expect(reads.sources.slice(beforeReload)).toEqual([first.threadId]);

  // Restore the same tab automatically after a transient roster read failure.
  await away();
  reads.failNext = true;
  await back();
  await pane.getByText(transient, { exact: true }).waitFor();
  await pane.getByRole('button', { name: '重试', exact: true }).waitFor();
  await reply.waitFor();

  await away();
  const slowSelection = Promise.withResolvers<void>();
  reads.hold = slowSelection.promise;
  try {
    const settled = await page.evaluate(() =>
      window.__delegationNavigation.rosterSettled(),
    );
    await back();
    await status('正在读取会话', true);
    await away();
    await page.waitForFunction(
      (count) => window.__delegationNavigation.rosterSettled() > count,
      settled,
    );
    reads.hold = undefined;
    slowSelection.resolve();
    expect(await pane.count()).toBe(0);
    expect(await retainCount()).toBe(0);
  } finally {
    reads.hold = undefined;
    slowSelection.resolve();
  }
  await back();
  await reply.waitFor();

  expect(
    await page
      .getByRole('switch', { name: '当前会话的团队任务', exact: true })
      .count(),
  ).toBe(0);
  expect(await reply.isVisible()).toBe(true);
  expect(await retainCount()).toBe(1);

  // A grant renewal also retires a still-pending restore from the same root.
  await away();
  const staleRoster = Promise.withResolvers<void>();
  reads.hold = staleRoster.promise;
  before = reads.sources.length;
  try {
    await back();
    await expect
      .poll(() => reads.sources.slice(before))
      .toEqual([first.threadId]);
    await status('正在读取会话', true);
    reads.hold = undefined;
    reads.removeColleague = true;
    await page.evaluate(() => window.__delegationNavigation.rotateTeamGrant());
    await expect
      .poll(() => reads.sources.slice(before), { timeout: 5000 })
      .toEqual([first.threadId, first.threadId]);
    await status(unavailable);
  } finally {
    reads.hold = undefined;
    staleRoster.resolve();
  }
  expect(await tab.count()).toBe(0);
  await expect.poll(retainCount).toBe(0);
  reads.removeColleague = false;
  await show('数据分析');
  await reply.waitFor();

  await emptyTab.click();
  await status('这段会话还没有消息。');
  await page.route(
    '**/api/session/list',
    async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      for (const row of json.result.value.items)
        if (row.sessionId === fixture.secondColleague.nativeSessionId)
          row.running = true;
      await route.fulfill({ response, json });
    },
    { times: 1 },
  );
  await page.evaluate(() =>
    window.__delegationNavigation.refreshNativeCatalog(),
  );
  await status('同事正在处理，消息尚未到达。', true).catch(
    async (cause: unknown) => {
      throw Error(await pane.ariaSnapshot(), { cause });
    },
  );
  // A native catalog hint does not authorize stopping a settled Team task.
  expect(
    await pane.getByRole('button', { name: '停止生成', exact: true }).count(),
  ).toBe(0);
  await tab.click();
  await reply.waitFor();

  // A revoke/regrant pair can be observed only as a new grant epoch.
  await trigger.click();
  const listedColleague = menu.getByRole('button', { name: /^数据分析/ });
  await listedColleague.waitFor();
  const newRoster = Promise.withResolvers<void>();
  reads.hold = newRoster.promise;
  try {
    reads.removeColleague = true;
    before = reads.sources.length;
    await page.evaluate(() => window.__delegationNavigation.rotateTeamGrant());
    await expect
      .poll(() => reads.sources.slice(before), { timeout: 5000 })
      .toEqual([first.threadId]);
    await listedColleague.waitFor({ state: 'hidden' });
    await menu.getByText('正在加载团队…', { exact: true }).waitFor();
    expect(await tab.count()).toBe(0);
  } finally {
    reads.hold = undefined;
    newRoster.resolve();
  }
  await menu.getByRole('button', { name: /^产品策划/ }).waitFor();
  expect(await listedColleague.count()).toBe(0);
  await closeMenu();
  await status(unavailable);
  expect(await tab.count()).toBe(0);
  await expect.poll(retainCount).toBe(0);
  reads.removeColleague = false;
  await show('数据分析');
  await reply.waitFor();

  await setGrant(false);
  await trigger.waitFor({ state: 'hidden' });
  await expect.poll(retainCount).toBe(0);
  expect(await tab.count()).toBe(0);
  reads.removeColleague = true;
  before = reads.sources.length;
  await page.evaluate(
    (id) => window.__delegationNavigation.holdTeamGrant(id),
    first.nativeSessionId,
  );
  const accessFailures = await page.evaluate(() =>
    window.__delegationNavigation.teamAccessFailures(),
  );
  try {
    await setGrant(true);
    await waitForGrant();
    await expectNoTrigger();
    await page.evaluate(() =>
      window.__delegationNavigation.failNextTeamAccess(),
    );
  } finally {
    await releaseGrant();
  }
  await page.waitForFunction(
    (failures) =>
      window.__delegationNavigation.teamAccessFailures() === failures + 1,
    accessFailures,
  );
  await trigger.waitFor();
  await expect
    .poll(() => reads.sources.slice(before))
    .toEqual([first.threadId]);
  await status(unavailable);
  expect(await tab.count()).toBe(0);
  expect(await retainCount()).toBe(0);
  expect(reads.sources.every((source) => source === first.threadId)).toBe(true);
}

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;

suite(
  'Cross-employee delegation navigation with the stock rc.2 AppFrame',
  () => {
    it.each([
      {
        label:
          'authorizes a colleague session when either catalog is cold and fences team state until selection commits',
        modes: [
          'coldRootKnown',
          'coldRootUnknown',
          'warmRootKnown',
          'cancelColdRootKnown',
          'teamSidebar',
          'teamPromotion',
        ] as const,
      },
      {
        label:
          'opens task receipts in the native read-only drawer and requires an explicit cross-workspace jump',
        modes: ['cardDrawer', 'cardWorkspaceFallback'] as const,
      },
      {
        label:
          'clears pending and published card drawers when the individual delegation is withdrawn',
        modes: ['cardRevoked', 'cardOpenedRevoked'] as const,
      },
      {
        label:
          'restores colleague history and draft after switching the main session, subject to current team authority',
        modes: ['teamRestore', 'teamRecipient'] as const,
      },
      {
        label:
          'stops one running native colleague from the popover and shares the pending state with the drawer',
        modes: ['teamStopPopover'] as const,
      },
      {
        label:
          'stops one running native colleague from a drawer with unavailable history',
        modes: ['teamStopDrawer'] as const,
      },
    ])(
      // Each case boots an isolated rc.2 Host and an independent browser.
      '$label',
      { timeout: 150_000 },
      async ({ modes }) => {
        const host = await startInstalledProfile(
          new URL(
            './fixtures/delegation-navigation-client.js',
            import.meta.url,
          ),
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
                  config: {
                    thirdEmployee: true,
                    teamLeadSession: processSession,
                  },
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
          await Promise.all(
            ['a', 'c'].map((id) =>
              writeFile(join(host.root, 'fixture-plugin/release-' + id), ''),
            ),
          );
          const { roots, teamLead } = await vi.waitFor(
            async () => {
              const fixture = JSON.parse(
                await readFile(
                  join(host.root, 'fixture-plugin/account-workbench.json'),
                  'utf8',
                ),
              ) as {
                roots?: NativeRoot[];
                teamLead?: NativeRoot;
                error?: string;
              };
              if (
                fixture.error ||
                fixture.roots?.length !== 3 ||
                !fixture.teamLead
              )
                throw Error(
                  fixture.error ?? 'Three native employee roots are required',
                );
              return { roots: fixture.roots, teamLead: fixture.teamLead };
            },
            { timeout: 15_000 },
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
            const bundle = await accountBrowserBundle();

            for (const mode of modes) {
              const restoring = mode === 'teamRestore';
              const stopping =
                mode === 'teamStopPopover' || mode === 'teamStopDrawer';
              const receiving = mode === 'teamRecipient';
              const revokedCard = mode === 'cardRevoked';
              const openedRevoked = mode === 'cardOpenedRevoked';
              const viaCard =
                mode === 'cardDrawer' ||
                mode === 'cardWorkspaceFallback' ||
                revokedCard ||
                openedRevoked;
              const teamFixture =
                restoring ||
                stopping ||
                receiving ||
                mode === 'teamSidebar' ||
                mode === 'teamPromotion';
              const roster = teamFixture || viaCard;
              const fixture = accountFixture(
                teamFixture
                  ? [
                      teamLead,
                      roots[1]!,
                      {
                        ...roots[0]!,
                        employee: 'c',
                        nativeSessionId: restoring
                          ? roots[0]!.referenceNativeSessionId
                          : roots[0]!.nativeSessionId,
                      },
                    ]
                  : roots,
                teamFixture || mode === 'cardWorkspaceFallback',
              );
              const unrelated = {
                ...fixture.first,
                threadId: randomUUID(),
                nativeSessionId: teamLead.referenceNativeSessionId,
              };
              const reads: TeamReads = {
                sources: [],
                removeColleague: false,
                queued: mode === 'teamStopDrawer',
              };
              const turnEnd = Promise.withResolvers<void>();
              if (receiving)
                fixture.bootstrap.initial = fixture.selection(
                  fixture.colleague,
                );
              if (restoring || mode === 'teamStopDrawer') {
                const directory = fixture.bootstrap.directory;
                directory.roots.push(unrelated);
                directory.workspace.sessions.push({
                  ...directory.workspace.sessions[0]!,
                  id: unrelated.threadId,
                  title: '整理内部资料',
                });
              }
              if (mode === 'teamPromotion' || !roster) {
                const colleague = fixture.colleague;
                fixture.bootstrap.directory.workspace.sessions =
                  fixture.bootstrap.directory.workspace.sessions.map((row) =>
                    row.id === colleague.threadId
                      ? { ...row, teamSession: false }
                      : row,
                  );
              }
              const page = await browser.newPage({
                storageState,
                ...(roster && { viewport: { width: 1440, height: 900 } }),
              });
              let nativeSocket: WebSocketRoute | undefined;
              const nativeOpens: string[] = [];
              if (restoring || stopping || revokedCard || openedRevoked)
                await page.routeWebSocket(/\/api\/remote\.mux/, (socket) => {
                  nativeSocket = socket;
                  const upstream = socket.connectToServer();
                  const streams = new Map<string, string>();
                  if (stopping) {
                    upstream.onMessage((raw) => {
                      const frame =
                        typeof raw === 'string' ? JSON.parse(raw) : undefined;
                      const event =
                        frame?.type === 'item' && frame.value?.event;
                      if (
                        event?.type === 'turn/end' &&
                        event.data.reason.kind === 'aborted' &&
                        streams.get(frame.streamId) ===
                          fixture.colleague.nativeSessionId
                      ) {
                        if (mode === 'teamStopDrawer') {
                          void turnEnd.promise.then(() => socket.send(raw));
                          return;
                        }
                        event.data.reason = {
                          kind: 'aborted',
                          reason: {
                            kind: 'hook',
                            reason: 'ACCOUNT_STEP_NO_PROGRESS',
                          },
                        };
                        socket.send(JSON.stringify(frame));
                      } else socket.send(raw);
                    });
                  }
                  socket.onMessage((raw) => {
                    const frame =
                      typeof raw === 'string' && raw.startsWith('{')
                        ? JSON.parse(raw)
                        : undefined;
                    if (
                      frame?.type === 'open' &&
                      frame.endpoint === 'session/follow'
                    ) {
                      const id = frame.payload.args.request.address.sessionId;
                      streams.set(frame.streamId, id);
                      nativeOpens.push(id);
                    }
                    upstream.send(raw);
                  });
                });
              const release = Promise.withResolvers<void>();
              const catalog = Promise.withResolvers<void>();
              const releaseRoster = Promise.withResolvers<void>();
              const revokeStatus = Promise.withResolvers<void>();
              const statusInFlight = Promise.withResolvers<void>();
              const pageInFlight = Promise.withResolvers<void>();
              let waitForCatalog = false;
              let catalogRevealed = false;
              let catalogReads = 0;
              let teamEnabled = !receiving;
              let otherRootGranted = false;
              let denyOpenedReceipt = false;
              const selects: unknown[] = [];
              const teamStatuses: number[] = [];
              let delegationRequests = 0;
              let delivery: DelegatedArtifactReference = {
                kind: 'delegated-artifact',
                id: randomUUID(),
                format: 'text',
                fileName: '同事最终交付的跨工作区采购记录核对报告.txt',
              };
              const deliveryBytes = Buffer.from('独立交付预览：复核数量 42');
              let deliveryReads = 0;
              let deliveryDisclosed = false;
              let deliveryRevoked = false;
              let delayedPreview:
                | {
                    started: PromiseWithResolvers<void>;
                    release: PromiseWithResolvers<void>;
                    sent: PromiseWithResolvers<void>;
                  }
                | undefined;
              const deliveryRequests: string[] = [];
              if (mode === 'cardWorkspaceFallback') {
                page.on('request', (request) => {
                  if (/workspaceFiles|account\/rpc/u.test(request.url()))
                    deliveryRequests.push(new URL(request.url()).pathname);
                });
              }
              const pageErrors: string[] = [];
              const failedHttp: string[] = [];
              if (roster) {
                page.on('response', (response) => {
                  if (response.status() >= 400)
                    failedHttp.push(
                      `${response.request().method()} ${new URL(response.url()).pathname} ${response.status()}`,
                    );
                });
                page.on('pageerror', (error) => pageErrors.push(error.message));
                page.on('console', (message) => {
                  if (
                    message.type() === 'error' ||
                    message.type() === 'warning'
                  )
                    pageErrors.push(message.text());
                });
              }
              try {
                page.setDefaultTimeout(7000);
                const { bootstrap, first, colleagues } = fixture;
                const pagedCard = revokedCard || openedRevoked;
                const targetPage = 'member-page';
                let directoryResponse: AccountBootstrap['directory'] = {
                  ...bootstrap.directory,
                  revision: 2,
                  ...(pagedCard && {
                    nextCursor: targetPage,
                    roots: [first],
                    workspace: {
                      ...bootstrap.directory.workspace,
                      sessions: bootstrap.directory.workspace.sessions.filter(
                        ({ id }) => id === first.threadId,
                      ),
                    },
                  }),
                };
                const target =
                  mode === 'cardWorkspaceFallback'
                    ? fixture.secondColleague
                    : fixture.colleague;
                const selection = fixture.selection(target);
                let accountPeer:
                  { connectionId: string; sequence: number } | undefined;
                let serverThread = bootstrap.initial.threadId;
                let mismatchedRow = false;
                const initial = pagedCard
                  ? { ...bootstrap, directory: directoryResponse }
                  : mode === 'coldRootUnknown' ||
                      mode === 'teamSidebar' ||
                      mode === 'cardDrawer'
                    ? {
                        ...bootstrap,
                        directory: { ...bootstrap.directory, roots: [first] },
                      }
                    : bootstrap;
                await page.routeWebSocket(
                  '**/api/v1/d-entry/account-mux?*',
                  (socket) => {
                    const { workspace } = initial.directory;
                    expect(
                      Object.fromEntries(new URL(socket.url()).searchParams),
                    ).toEqual({
                      accountId: bootstrap.accountId,
                      organizationId: workspace.organizationId,
                      workspaceId: workspace.workspaceId,
                      brandMedia: '1',
                      displaySnapshots: '1',
                    });
                    const peer = { connectionId: randomUUID(), sequence: 0 };
                    accountPeer = peer;
                    socket.onClose(() => {
                      if (accountPeer === peer) accountPeer = undefined;
                    });
                    socket.send(
                      accountFramePrefix +
                        JSON.stringify({
                          type: 'directory',
                          directory: initial.directory,
                          brandMediaConnectionId: peer.connectionId,
                        }),
                    );
                  },
                );
                await page.addInitScript({
                  content: `${bundle}\nwindow.installDelegationNavigation(${JSON.stringify(initial)}, ${JSON.stringify(target)}, ${roster}, ${mode === 'teamStopDrawer' || restoring}, ${restoring});`,
                });
                if (mode === 'teamStopDrawer' || restoring) {
                  const { organizationId, workspaceId, viewerId } =
                    bootstrap.directory.workspace;
                  // These signed-in cases also start the independent account readers.
                  await page.route(
                    (url) => url.pathname === '/api/v1/me/native-task-queue',
                    (route) =>
                      route.request().method() === 'GET'
                        ? route.fulfill({
                            json: {
                              activeLimit: 16,
                              tasks: [],
                              nextCursor: null,
                            },
                          })
                        : route.fallback(),
                  );
                  await page.route('**/api/v1/me/industry-packs?*', (route) =>
                    route.fulfill({
                      json: {
                        organizationId,
                        workspaceId,
                        viewerId,
                        packs: [],
                      },
                    }),
                  );
                  await page.route('**/subagent-plugin?*', (route) =>
                    route.fulfill({
                      json: {
                        installed: false,
                        revision: 1,
                        enabledEmployeeIds: [],
                      },
                    }),
                  );
                  await page.route(
                    /\/api\/v1\/employee-instances\/[^/]+\/modules\?/,
                    (route) => route.fulfill({ json: { bindings: [] } }),
                  );
                  await page.route(
                    /\/api\/v1\/d-entry\/panels\/[^/]+\/modules\?/,
                    (route) =>
                      route.fulfill({
                        json: {
                          instanceId: new URL(route.request().url()).pathname
                            .split('/')
                            .at(-2),
                          modules: [],
                        },
                      }),
                  );
                  await page.route('**/deliverables?*', (route) =>
                    route.fulfill({ json: { viewerId, objectIds: [] } }),
                  );
                }
                if (roster) {
                  await page.route(
                    '**/api/v1/d-entry/account/status',
                    async (route) => {
                      if (
                        !pagedCard ||
                        route.request().postDataJSON()?.cursor !== targetPage
                      )
                        return route.fulfill({ json: directoryResponse });
                      pageInFlight.resolve();
                      if (revokedCard) await releaseRoster.promise;
                      const { directory } = bootstrap;
                      return route.fulfill({
                        json: {
                          ...directory,
                          nextCursor: null,
                          revision: directoryResponse.revision,
                          roots: directory.roots.filter(
                            ({ threadId }) => threadId !== first.threadId,
                          ),
                          workspace: {
                            ...directory.workspace,
                            sessions: directory.workspace.sessions.filter(
                              ({ id }) => id !== first.threadId,
                            ),
                          },
                        },
                      });
                    },
                  );
                  if (mode === 'teamSidebar' || mode === 'teamStopDrawer')
                    await page.route('**/api/session/list', async (route) => {
                      if (catalogRevealed) return route.fallback();
                      if (waitForCatalog) {
                        catalogReads++;
                        await catalog.promise;
                        return route.fallback();
                      }
                      const response = await route.fetch();
                      const json = await response.json();
                      json.result.value.items = json.result.value.items.filter(
                        ({ sessionId }: { sessionId: string }) =>
                          sessionId !== target.nativeSessionId,
                      );
                      await route.fulfill({ response, json });
                    });
                }
                await page.route(
                  '**/api/v1/d-entry/account/select',
                  async (route) => {
                    const request = route.request().postDataJSON();
                    selects.push(request);
                    const peer = accountPeer;
                    if (!peer) throw Error('Account mux unavailable');
                    expect(request.navigation).toEqual({
                      connectionId: peer.connectionId,
                      sequence: ++peer.sequence,
                    });
                    await release.promise;
                    serverThread = request.selection.threadId;
                    await route.fulfill({
                      json: {
                        threadId: serverThread,
                        directory: {
                          ...bootstrap.directory,
                          revision: selects.length + 1,
                        },
                      },
                    });
                  },
                );
                await page.route(
                  (url) =>
                    url.pathname === '/api/v1/d-entry/account/delegation',
                  async (route) => {
                    const request = route.request().postDataJSON();
                    if (roster && request.threadId && !request.statusIds) {
                      expect(request.threadId).toBe(
                        restoring || receiving ? serverThread : first.threadId,
                      );
                      expect(
                        new URL(route.request().url()).searchParams.get(
                          'metrics',
                        ),
                      ).toBe('1');
                      const removeColleague = reads.removeColleague;
                      if (viaCard || receiving)
                        reads.sources.push(request.threadId);
                      if (revokedCard) await releaseRoster.promise;
                      if (stopping || openedRevoked) await reads.hold;
                      if (restoring) {
                        expect([
                          first.threadId,
                          fixture.colleague.threadId,
                        ]).toContain(serverThread);
                        reads.sources.push(request.threadId);
                        if (reads.denyNext) {
                          reads.denyNext = false;
                          await route.fulfill({ status: 403, json: {} });
                          return;
                        }
                        if (reads.failNext || reads.failing) {
                          reads.failNext = false;
                          await route.fulfill({ json: {} });
                          return;
                        }
                        await reads.hold;
                      }
                      await route.fulfill({
                        json: {
                          lead: {
                            ...fixture.selection(first),
                            nativeSessionId: first.nativeSessionId,
                            employeeName: '产品策划',
                            accentColor: 'blue',
                          },
                          leadRunning: false,
                          tasks: [
                            ...(!removeColleague
                              ? [
                                  {
                                    ...colleagues[0],
                                    ...(!receiving &&
                                      !reads.stopped && { canCancel: true }),
                                    state: reads.stopped
                                      ? 'cancelled'
                                      : reads.queued
                                        ? 'queued'
                                        : 'running',
                                  },
                                ]
                              : []),
                            ...(mode === 'cardWorkspaceFallback'
                              ? []
                              : [colleagues[1]]),
                            ...(mismatchedRow
                              ? [
                                  {
                                    ...colleagues[0],
                                    id: randomUUID(),
                                    employeeInstanceId: randomUUID(),
                                    employeeName: '会话归属不符',
                                    description: '会话归属不符',
                                  },
                                ]
                              : []),
                          ],
                        },
                      });
                      return;
                    }
                    expect(request).toEqual({
                      accountId: bootstrap.accountId,
                      workspaceId: first.workspaceId,
                      threadId: first.threadId,
                      statusIds: [delegationId],
                    });
                    delegationRequests++;
                    if (reads.receiptFailNext) {
                      reads.receiptFailNext = false;
                      await route.fulfill({
                        json: { statuses: [], retryableIds: [delegationId] },
                      });
                      return;
                    }
                    if (revokedCard && reads.sources.length) {
                      statusInFlight.resolve();
                      await revokeStatus.promise;
                      await route.fulfill({ json: { statuses: [] } });
                      return;
                    }
                    if (denyOpenedReceipt) {
                      await route.fulfill({ json: { statuses: [] } });
                      return;
                    }
                    await route.fulfill({
                      json: {
                        statuses: [
                          {
                            ...selection,
                            id: delegationId,
                            state:
                              revokedCard || openedRevoked
                                ? 'running'
                                : 'succeeded',
                            result: receiptMarkdown,
                            ...(mode === 'cardWorkspaceFallback' &&
                              deliveryDisclosed &&
                              !deliveryRevoked && {
                                delegatedArtifacts: [delivery],
                              }),
                          },
                        ],
                      },
                    });
                  },
                );
                if (mode === 'cardWorkspaceFallback')
                  await page.route(
                    '**/api/workspaceFiles/readBytes',
                    async (route) => {
                      const { rpcId, payload } = route.request().postDataJSON();
                      const path = delegatedArtifactPreviewPath(delivery);
                      expect(payload.args).toEqual({
                        workspaceFileScopeId: first.nativeSessionId,
                        path,
                        options: {},
                      });
                      deliveryReads++;
                      if (deliveryRevoked)
                        return route.fulfill({
                          json: {
                            type: 'server-response',
                            rpcId,
                            result: {
                              ok: false,
                              error: {
                                code: 'gateway/forbidden',
                                message: 'Unavailable',
                                details: {},
                              },
                            },
                          },
                        });
                      const body = new FormData();
                      body.set(
                        'bytes-0',
                        new Blob([new Uint8Array(deliveryBytes)]),
                      );
                      body.set(
                        'metadata',
                        JSON.stringify({
                          type: 'server-response',
                          rpcId,
                          result: {
                            ok: true,
                            value: {
                              absolutePath: path,
                              version: delivery.id,
                              bytes: deliveryBytes.byteLength,
                              offset: 0,
                              data: null,
                              eof: true,
                            },
                          },
                          attachments: [
                            { path: ['data'], codec: 'bytes', part: 'bytes-0' },
                          ],
                        }),
                      );
                      const response = new Response(body);
                      const pending = delayedPreview;
                      if (pending) {
                        pending.started.resolve();
                        await pending.release.promise;
                      }
                      try {
                        await route.fulfill({
                          contentType: response.headers.get('content-type')!,
                          body: Buffer.from(await response.arrayBuffer()),
                        });
                      } finally {
                        pending?.sent.resolve();
                      }
                    },
                  );
                await page.route(
                  '**/api/v1/d-entry/account/rpc',
                  async (route) => {
                    const { endpoint, envelope } = route
                      .request()
                      .postDataJSON();
                    const { rpcId, payload } = JSON.parse(envelope);
                    const status =
                      serverThread === target.threadId &&
                      endpoint === 'allrice-delegation/access' &&
                      payload.args.sessionId === target.nativeSessionId
                        ? 200
                        : 404;
                    teamStatuses.push(status);
                    await route.fulfill({
                      status,
                      json: {
                        rpcId,
                        result: {
                          ok: true,
                          value: {
                            epoch:
                              teamEnabled &&
                              (!restoring ||
                                otherRootGranted ||
                                serverThread === first.threadId)
                                ? first.threadId
                                : null,
                          },
                        },
                      },
                    });
                  },
                );
                await page.goto(host.origin);
                const firstComposer = composer(
                  page,
                  receiving
                    ? fixture.colleague.nativeSessionId
                    : first.nativeSessionId,
                );
                await firstComposer.waitFor().catch(async (cause: unknown) => {
                  throw Error(
                    mode +
                      ' ' +
                      JSON.stringify({
                        errors: pageErrors,
                        markup: (
                          await page.locator('body').ariaSnapshot()
                        ).slice(0, 3000),
                      }),
                    { cause },
                  );
                });
                if (receiving) {
                  // An admitted receiving root keeps its historical team link
                  // even when the employee has no grant to initiate tasks.
                  const main = page.url();
                  expect(
                    await page
                      .getByRole('switch', { name: '当前会话的团队任务' })
                      .count(),
                  ).toBe(0);
                  await page
                    .getByRole('button', { name: '智能体团队', exact: true })
                    .click();
                  await page
                    .getByRole('dialog', { name: '智能体团队' })
                    .getByRole('button', { name: /^产品策划/ })
                    .click();
                  await page
                    .locator('[data-team-conversation]:visible')
                    .getByRole('status')
                    .filter({ hasText: '只读会话' })
                    .waitFor();
                  expect(reads.sources).toEqual([fixture.colleague.threadId]);
                  expect(page.url()).toBe(main);
                  expect(selects).toEqual([]);
                  expect(pageErrors).toEqual([]);
                  continue;
                }
                if (restoring) {
                  release.resolve();
                  await writeFile(
                    join(host.root, 'fixture-plugin/release-b'),
                    '',
                  );
                  await assertTeamRestored(
                    page,
                    fixture,
                    unrelated,
                    reads,
                    (enabled) => {
                      otherRootGranted = enabled;
                    },
                    async (enabled) => {
                      teamEnabled = enabled;
                      await page.evaluate(
                        (value) =>
                          window.__delegationNavigation.setTeamGrant(value),
                        enabled,
                      );
                    },
                    async () => {
                      const connection = nativeSocket;
                      if (!connection) throw Error('Missing native mux');
                      const followed = () =>
                        nativeOpens.filter(
                          (id) => id === fixture.colleague.nativeSessionId,
                        ).length;
                      const before = followed();
                      expect(before).toBeGreaterThan(0);
                      await connection.close({
                        code: 1012,
                        reason: 'fixture reconnect',
                      });
                      await expect
                        .poll(() => nativeSocket !== connection)
                        .toBe(true);
                      await expect.poll(followed).toBeGreaterThan(before);
                    },
                  );
                  expect(pageErrors).toEqual([
                    'Failed to load resource: the server responded with a status of 403 (Forbidden)',
                    '[connection] connection lost, retry #1',
                  ]);
                  continue;
                }
                if (mode === 'teamPromotion') {
                  release.resolve();
                  await page
                    .getByRole('button', { name: '智能体团队', exact: true })
                    .click();
                  await page
                    .getByRole('dialog', { name: '智能体团队' })
                    .getByRole('button', { name: /^数据分析/ })
                    .click();
                  await page
                    .locator('[data-team-conversation]:visible')
                    .getByText('A6-b-start A6-b-complete', { exact: true })
                    .waitFor();
                  await page.evaluate(() =>
                    window.__delegationNavigation.captureSidebarSession(),
                  );
                  const targetThread = page.locator(
                    `[data-row-key="session:${target.threadId}"]`,
                  );
                  if (!(await targetThread.isVisible()))
                    await page
                      .getByRole('treeitem', { name: '数据分析', exact: true })
                      .click();
                  await page.evaluate(() =>
                    window.__delegationNavigation.failNextPromotion(),
                  );
                  await targetThread.click();
                  await expect
                    .poll(() =>
                      page.evaluate(() =>
                        window.__delegationNavigation.replacedSidebarSession(),
                      ),
                    )
                    .toBe(true);
                  await page
                    .locator('[data-team-conversation]:visible')
                    .getByText('A6-b-start A6-b-complete', { exact: true })
                    .waitFor();
                  await firstComposer.waitFor();
                  await page.evaluate(() =>
                    window.__delegationNavigation.captureSidebarSession(),
                  );
                  await targetThread.click();
                  await composer(page, target.nativeSessionId).waitFor();
                  expect(
                    await page.evaluate(() =>
                      window.__delegationNavigation.replacedSidebarSession(),
                    ),
                  ).toBe(true);
                  await page.waitForURL(
                    (url) =>
                      url.searchParams.get('threadId') === target.threadId,
                  );
                  expect(
                    await page
                      .locator('[data-team-conversation]:visible')
                      .count(),
                  ).toBe(0);
                  const visibleMain = page
                    .locator(
                      `[data-conversation-session="${target.nativeSessionId}"]:visible`,
                    )
                    .filter({
                      has: page.locator(
                        '[data-composer-input][contenteditable="true"]',
                      ),
                    });
                  const reply = visibleMain
                    .getByText('A6-b-start A6-b-complete', { exact: true })
                    .filter({ visible: true });
                  await expect.poll(() => reply.count()).toBe(1);
                  await composer(page, target.nativeSessionId).fill(
                    '验证主会话收到新回复',
                  );
                  await page
                    .getByRole('button', { name: '发送消息', exact: true })
                    .click();
                  await expect.poll(() => reply.count()).toBe(2);
                  continue;
                }
                if (stopping) {
                  release.resolve();
                  await assertTeamStop(
                    page,
                    fixture,
                    reads,
                    mode === 'teamStopDrawer',
                    () => {
                      catalogRevealed = true;
                    },
                    async (available) => {
                      const { directory } = bootstrap;
                      const id = fixture.colleague.threadId;
                      directoryResponse = {
                        ...directory,
                        revision: directoryResponse.revision + 1,
                        roots: directory.roots.filter(
                          ({ threadId }) => available || threadId !== id,
                        ),
                        workspace: {
                          ...directory.workspace,
                          sessions: directory.workspace.sessions.filter(
                            (row) => available || row.id !== id,
                          ),
                        },
                      };
                      await page.evaluate(() =>
                        window.__delegationNavigation.refreshDirectory(),
                      );
                      await page.waitForFunction(
                        ({ id, available }) =>
                          window.__delegationNavigation.directoryHasRoot(id) ===
                          available,
                        { id, available },
                      );
                    },
                    () => turnEnd.resolve(),
                    async () => {
                      for (const target of [unrelated, first]) {
                        await page
                          .locator(
                            `[data-row-key="session:${target.threadId}"]`,
                          )
                          .click();
                        await composer(page, target.nativeSessionId).waitFor();
                        await page.waitForURL(
                          (url) =>
                            url.searchParams.get('threadId') ===
                            target.threadId,
                        );
                      }
                    },
                  );
                  expect(
                    selects.map(
                      (call) =>
                        (call as { selection: { threadId: string } }).selection
                          .threadId,
                    ),
                  ).toEqual(
                    mode === 'teamStopDrawer'
                      ? [unrelated.threadId, first.threadId]
                      : [],
                  );
                  expect(pageErrors, failedHttp.join('\n')).toEqual([]);
                  continue;
                }
                if (teamFixture) {
                  expect(
                    await page.evaluate(
                      () =>
                        window.__delegationNavigation.inspect().nativeSession,
                    ),
                  ).toBe(false);
                  await assertTeamSidebar(
                    page,
                    fixture,
                    () =>
                      writeFile(
                        join(host.root, 'fixture-plugin/release-b'),
                        '',
                      ),
                    () => {
                      waitForCatalog = true;
                    },
                    async () => {
                      await expect.poll(() => catalogReads).toBeGreaterThan(0);
                      catalog.resolve();
                    },
                    () => {
                      mismatchedRow = true;
                    },
                    async () => {
                      teamEnabled = false;
                      await page.evaluate(() =>
                        window.__delegationNavigation.setTeamGrant(false),
                      );
                    },
                  );
                  expect(selects).toEqual([]);
                  expect(teamStatuses).toEqual([]);
                  continue;
                }
                if (
                  mode === 'coldRootKnown' ||
                  mode === 'cardDrawer' ||
                  revokedCard
                ) {
                  const send = page.getByRole('button', {
                    name: '发送消息',
                    exact: true,
                  });
                  // The native first turn includes session setup in its prompt.
                  await firstComposer.fill('开始复核');
                  await send.click();
                  await page
                    .getByText('A6-a-start A6-a-complete', { exact: true })
                    .waitFor();
                  await firstComposer.fill('把这一项委派给同事');
                  await send.click();
                }
                const link = await delegationLink(
                  page,
                  mode === 'cardWorkspaceFallback'
                    ? '打开同事的会话'
                    : undefined,
                ).catch(async (cause: unknown) => {
                  throw new Error(
                    `${mode} could not load the delegation card\n${await page.locator('body').ariaSnapshot()}`,
                    { cause },
                  );
                });
                if (viaCard) {
                  await page
                    .getByRole('button', { name: '智能体团队', exact: true })
                    .waitFor();
                  if (revokedCard) {
                    const main = page.url();
                    await link.click();
                    const drawer = page.locator(
                      '[data-team-conversation]:visible',
                    );
                    const loading = drawer.getByRole('status', {
                      name: '正在读取会话',
                      exact: true,
                    });
                    await loading.waitFor();
                    // Both HTTP requests reach the server with the roster
                    // still held. The visible drawer has no native follow.
                    await Promise.all([
                      expect
                        .poll(() => reads.sources)
                        .toEqual([first.threadId]),
                      statusInFlight.promise,
                      pageInFlight.promise,
                    ]);
                    await conversationStatus(drawer, '正在读取会话', true);
                    expect(await drawer.getByRole('status').count()).toBe(1);
                    expect(
                      await page.getByRole('tab', { name: '协作会话' }).count(),
                    ).toBe(1);
                    expect(
                      await page.getByRole('tab', { name: '数据分析' }).count(),
                    ).toBe(0);
                    expect(
                      await drawer
                        .getByText('数据分析', { exact: true })
                        .count(),
                    ).toBe(0);
                    expect(await drawer.getByRole('button').count()).toBe(0);
                    expect(
                      await drawer.locator('img, a, [data-chat-flow]').count(),
                    ).toBe(0);
                    expect(nativeOpens).not.toContain(
                      fixture.colleague.nativeSessionId,
                    );
                    revokeStatus.resolve();
                    await page
                      .getByText('已失去委派访问权限', { exact: true })
                      .waitFor();
                    releaseRoster.resolve();
                    await page.waitForFunction(
                      () => window.__delegationNavigation.rosterSettled() === 1,
                    );
                    await page.evaluate(
                      () =>
                        new Promise<void>((done) =>
                          requestAnimationFrame(() =>
                            requestAnimationFrame(() => done()),
                          ),
                        ),
                    );
                    expect(
                      await page.getByRole('tab', { name: '数据分析' }).count(),
                    ).toBe(0);
                    expect(
                      await page.locator('[data-team-conversation]').count(),
                    ).toBe(0);
                    expect(nativeOpens).not.toContain(
                      fixture.colleague.nativeSessionId,
                    );
                    expect(page.url()).toBe(main);
                    expect(
                      await page.evaluate(
                        (id) =>
                          window.__delegationNavigation.directoryHasRoot(id),
                        fixture.colleague.threadId,
                      ),
                    ).toBe(false);
                  } else if (openedRevoked) {
                    const main = page.url();
                    await writeFile(
                      join(host.root, 'fixture-plugin/release-b'),
                      '',
                    );
                    await link.click();
                    const pane = page.locator(
                      '[data-team-conversation]:visible',
                    );
                    const transcript = pane.getByText(
                      'A6-b-start A6-b-complete',
                      { exact: true },
                    );
                    await transcript.waitFor().catch(async (cause: unknown) => {
                      throw Error(
                        JSON.stringify({
                          errors: pageErrors,
                          requests: reads.sources,
                          natives: nativeOpens,
                          memberKnown: await page.evaluate(
                            (id) =>
                              window.__delegationNavigation.directoryHasRoot(
                                id,
                              ),
                            fixture.colleague.threadId,
                          ),
                          body: (
                            await page.locator('body').ariaSnapshot()
                          ).slice(0, 3300),
                        }),
                        { cause },
                      );
                    });
                    await pageInFlight.promise;
                    const title = page.getByRole('tab', {
                      name: /^数据分析/,
                    });
                    await title.waitFor();
                    const retained = () =>
                      page.evaluate(
                        (id) => window.__delegationNavigation.retained(id),
                        fixture.colleague.nativeSessionId,
                      );
                    await expect.poll(retained).toBeGreaterThan(0);
                    const beforeReopen = reads.sources.length;
                    await link.click();
                    await transcript.waitFor();
                    expect(reads.sources).toHaveLength(beforeReopen);
                    reads.hold = releaseRoster.promise;
                    await page
                      .getByRole('button', { name: '智能体团队', exact: true })
                      .click();
                    await expect
                      .poll(() => reads.sources.length)
                      .toBeGreaterThanOrEqual(2);
                    denyOpenedReceipt = true;
                    await page
                      .getByText('已失去委派访问权限', { exact: true })
                      .waitFor();
                    await transcript.waitFor({ state: 'hidden' });
                    await title.waitFor({ state: 'hidden' });
                    await expect.poll(retained).toBe(0);
                    expect(
                      await pane
                        .locator('img, a, [data-chat-flow], button')
                        .count(),
                    ).toBe(0);
                    releaseRoster.resolve();
                    await expect
                      .poll(() =>
                        page.evaluate(() =>
                          window.__delegationNavigation.rosterSettled(),
                        ),
                      )
                      .toBeGreaterThanOrEqual(2);
                    expect(await transcript.count()).toBe(0);
                    expect(await retained()).toBe(0);
                    expect(page.url()).toBe(main);
                  } else if (mode === 'cardDrawer') {
                    await writeFile(
                      join(host.root, 'fixture-plugin/release-b'),
                      '',
                    );
                    await assertDelegationCard(
                      page,
                      firstComposer,
                      link,
                      reads,
                      fixture.bootstrap.directory,
                      () => delegationRequests,
                    );
                  } else {
                    const main = page.url();
                    await firstComposer.fill('继续保留主会话草稿');
                    const receipt = page.locator(
                      `[data-delegation-receipt="${delegationId}"]`,
                    );
                    const preview = receipt.getByRole('button', {
                      name: '预览 ' + delivery.fileName,
                      exact: true,
                    });
                    const summary = receipt.getByRole('button', {
                      name: /^团队任务/,
                    });
                    const beforeExpansion = delegationRequests;
                    await summary.click();
                    await expect
                      .poll(() => delegationRequests)
                      .toBeGreaterThan(beforeExpansion);
                    expect(await preview.count()).toBe(0);
                    deliveryDisclosed = true;
                    await preview.waitFor();
                    expect(deliveryReads).toBe(0);
                    await preview.click();
                    const contents = page.getByText(deliveryBytes.toString(), {
                      exact: true,
                    });
                    await contents.waitFor().catch(async (cause: unknown) => {
                      throw Error(
                        JSON.stringify({
                          deliveryReads,
                          deliveryRequests,
                          pageErrors,
                          view: (
                            await page.locator('body').ariaSnapshot()
                          ).slice(0, 4800),
                        }),
                        { cause },
                      );
                    });
                    expect(deliveryReads).toBe(1);
                    expect(page.url()).toBe(main);
                    const tab = page.getByRole('tab', {
                      name: delivery.fileName + ' 关闭',
                      exact: true,
                    });
                    const position = async () =>
                      (await tab.boundingBox())?.x ?? Infinity;
                    await expect.poll(position).toBeGreaterThan(200);
                    await page.setViewportSize({ width: 390, height: 900 });
                    await contents.waitFor();
                    await expect.poll(position).toBeLessThan(100);
                    await page.setViewportSize({ width: 1440, height: 900 });
                    await expect.poll(position).toBeGreaterThan(200);
                    const readLayout = () =>
                      page.evaluate(
                        (sessionId) =>
                          localStorage.getItem(
                            'dsh.sidebar-right.v1.' + sessionId,
                          ),
                        first.nativeSessionId,
                      );
                    await expect.poll(readLayout).toContain(delivery.id);
                    expect(await readLayout()).not.toContain(delivery.fileName);
                    expect(await readLayout()).not.toContain(
                      encodeURIComponent(delivery.fileName),
                    );

                    const deniedPreview = page.getByText(
                      '此交付物已无法查看。',
                      {
                        exact: true,
                      },
                    );
                    const revokedTab = page.getByRole('tab', {
                      name: '交付物预览 关闭',
                      exact: true,
                    });
                    deliveryRevoked = true;
                    await deniedPreview.waitFor();
                    await tab.waitFor({ state: 'hidden' });
                    await preview.waitFor({ state: 'hidden' });
                    await contents.waitFor({ state: 'hidden' });
                    expect(deliveryReads).toBe(1);
                    await revokedTab
                      .getByRole('button', { name: '关闭', exact: true })
                      .click();

                    delivery = { ...delivery, id: randomUUID() };
                    deliveryRevoked = false;
                    const pendingPreview = {
                      started: Promise.withResolvers<void>(),
                      release: Promise.withResolvers<void>(),
                      sent: Promise.withResolvers<void>(),
                    };
                    delayedPreview = pendingPreview;
                    try {
                      await preview.waitFor();
                      await preview.click();
                      await pendingPreview.started.promise;
                      deliveryRevoked = true;
                      await deniedPreview.waitFor();
                      pendingPreview.release.resolve();
                      await pendingPreview.sent.promise;
                      await page.evaluate(
                        () =>
                          new Promise<void>((resolve) =>
                            requestAnimationFrame(() =>
                              requestAnimationFrame(() => resolve()),
                            ),
                          ),
                      );
                      expect(await contents.count()).toBe(0);
                      await deniedPreview.waitFor();
                    } finally {
                      pendingPreview.release.resolve();
                      delayedPreview = undefined;
                    }
                    await preview.waitFor({ state: 'hidden' });
                    expect(await firstComposer.textContent()).toBe(
                      '继续保留主会话草稿',
                    );
                    await expect.poll(readLayout).toContain(delivery.id);

                    await link.click();
                    await page
                      .getByText('当前工作区无法在右侧打开这段会话。', {
                        exact: true,
                      })
                      .waitFor();
                    expect(page.url()).toBe(main);
                    expect(await firstComposer.textContent()).toBe(
                      '继续保留主会话草稿',
                    );
                    expect(
                      await page
                        .locator('[data-team-conversation]:visible')
                        .count(),
                    ).toBe(0);
                    await summary.click();
                    const beforeJump = delegationRequests;
                    await page.route('**/?*', (route) =>
                      route.fulfill({
                        contentType: 'text/html',
                        body: '<title>目标工作区</title>',
                      }),
                    );
                    await Promise.all([
                      page.waitForURL(
                        (url) =>
                          url.pathname === '/' &&
                          url.searchParams.get('workspaceId') ===
                            target.workspaceId,
                      ),
                      page
                        .getByRole('button', { name: '前往同事所在工作区' })
                        .click(),
                    ]);
                    expect(
                      Object.fromEntries(new URL(page.url()).searchParams),
                    ).toEqual(selection);
                    expect(delegationRequests).toBe(beforeJump + 1);

                    await page.unroute('**/?*');
                    await page.goto(main);
                    await firstComposer.waitFor();
                    expect(await tab.count()).toBe(0);
                    expect(await preview.count()).toBe(0);
                    expect(await contents.count()).toBe(0);
                  }
                  expect(reads.sources.length).toBeGreaterThan(0);
                  expect(new Set(reads.sources)).toEqual(
                    new Set([first.threadId]),
                  );
                  expect(selects).toEqual([]);
                  expect(teamStatuses).toEqual([]);
                  expect(pageErrors).toEqual([]);
                  continue;
                }
                if (mode === 'coldRootKnown') {
                  const afterTerminal = delegationRequests;
                  // Observe two of the former recheck intervals in the real card.
                  await new Promise((resolve) => setTimeout(resolve, 4200));
                  expect(delegationRequests).toBe(afterTerminal);
                }
                const inspect = () =>
                  page.evaluate(() => window.__delegationNavigation.inspect());
                const events = () =>
                  page.evaluate(() => window.__delegationNavigation.events);
                const setCold = (value: typeof ready) =>
                  page.evaluate(
                    (next) => window.__delegationNavigation.setCold(next),
                    value,
                  );
                await expect.poll(inspect).toMatchObject({
                  nativeSession: true,
                  nativeWorkspace: true,
                  selected: first.threadId,
                  waiters: noWaiters,
                });
                const cold = mode !== 'warmRootKnown';
                await setCold({ sessions: cold, workspaces: cold });
                expect(await inspect()).toEqual({
                  rootKnown: mode !== 'coldRootUnknown',
                  nativeSession: !cold,
                  nativeWorkspace: !cold,
                  selected: first.threadId,
                  waiters: noWaiters,
                });
                if (mode === 'warmRootKnown') {
                  await link.click();
                  await page
                    .getByText('暂时无法在右侧打开这段会话。', { exact: true })
                    .waitFor();
                  expect(selects).toEqual([]);
                }
                // Explicit navigation in the native tree still exercises the
                // account selection path, including its cold catalogue fences.
                const targetThread = page.locator(
                  `[data-row-key="session:${target.threadId}"]`,
                );
                if (!(await targetThread.isVisible()))
                  await page
                    .getByRole('treeitem', { name: '数据分析', exact: true })
                    .click();
                await targetThread.click();
                try {
                  await expect
                    .poll(() => selects.length, { timeout: 5000 })
                    .toBe(1);
                } catch (error) {
                  throw new Error(
                    `${mode} issued no immediate account select; ${JSON.stringify(await inspect())}`,
                    { cause: error },
                  );
                }
                const { connectionId } = accountPeer!;
                expect(selects).toEqual([
                  {
                    accountId: bootstrap.accountId,
                    selection,
                    navigation: { connectionId, sequence: 1 },
                  },
                ]);
                expect(teamStatuses).toEqual([]);
                if (cold)
                  expect(await inspect()).toMatchObject({
                    selected: first.threadId,
                    waiters: noWaiters,
                  });
                release.resolve();
                if (cold) {
                  await expect.poll(inspect).toMatchObject({
                    selected: first.threadId,
                    waiters: waiting,
                  });
                  expect(teamStatuses).toEqual([]);
                  if (mode === 'cancelColdRootKnown') {
                    await page
                      .getByRole('treeitem', { name: /新品产品方案/ })
                      .click();
                    await expect
                      .poll(events)
                      .toEqual([
                        'select:sent',
                        'select:200',
                        'select:sent',
                        'select:200',
                      ]);
                    expect(selects).toEqual([
                      {
                        accountId: bootstrap.accountId,
                        selection,
                        navigation: { connectionId, sequence: 1 },
                      },
                      {
                        accountId: bootstrap.accountId,
                        selection: bootstrap.initial,
                        navigation: { connectionId, sequence: 2 },
                      },
                    ]);
                    expect(serverThread).toBe(first.threadId);
                    await setCold(ready);
                    await firstComposer.waitFor();
                    expect(await inspect()).toMatchObject({
                      selected: first.threadId,
                      waiters: noWaiters,
                    });
                    expect(teamStatuses).toEqual([]);
                    console.info(
                      mode +
                        ' restored A on the Host and cleared all three subscriptions',
                    );
                    continue;
                  }
                  const workspaceFirst = mode === 'coldRootKnown';
                  await setCold({
                    sessions: workspaceFirst,
                    workspaces: !workspaceFirst,
                  });
                  expect(await inspect()).toMatchObject({
                    nativeSession: !workspaceFirst,
                    nativeWorkspace: workspaceFirst,
                    selected: first.threadId,
                    waiters: waiting,
                  });
                  expect(teamStatuses).toEqual([]);
                  await setCold(ready);
                }
                await composer(page, target.nativeSessionId).waitFor();
                await expect.poll(events).toContain('team:ok');
                expect(await inspect()).toMatchObject({
                  selected: target.threadId,
                  waiters: noWaiters,
                });
                const trace = await events();
                expect(trace.indexOf('team:ok')).toBeGreaterThan(
                  trace.indexOf('select:200'),
                );
                expect(trace.indexOf('team:ok')).toBeGreaterThan(
                  trace.indexOf('committed'),
                );
                if (cold)
                  expect(trace).toEqual([
                    'select:sent',
                    'select:200',
                    'committed',
                    'team:ok',
                  ]);
                expect(teamStatuses).toEqual([200]);
                expect(selects).toHaveLength(1);
                expect(new URL(page.url()).searchParams.get('threadId')).toBe(
                  target.threadId,
                );
                console.info(
                  mode +
                    ' ' +
                    JSON.stringify({ trace, teamStatuses, waiters: noWaiters }),
                );
              } finally {
                revokeStatus.resolve();
                releaseRoster.resolve();
                release.resolve();
                catalog.resolve();
                await page.context().close();
              }
            }
          } finally {
            await browser.close();
          }
        } finally {
          await host.close();
        }
      },
    );
  },
);
