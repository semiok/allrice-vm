import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './esbuild-browser-fixture';
import { chromium, type Browser, type Page } from 'playwright-core';
import { parse as parseYaml } from 'yaml';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { startInstalledProfile } from './installed-profile';
import { createBrowserArtifacts } from './browser-artifacts';
import { createSidebarFixtureData } from './fixtures/sidebar-data.mjs';
import { employeeSettingsBrowserCases } from './employee-settings.browser-cases';

interface SettingsEvidence {
  accountOpened: number;
  oldSignalAborted: boolean;
  lateResponseApplied: boolean;
  lateResponseRejected: boolean;
  notificationCalls: number;
  bindings: number;
  unbindings: number;
  feedback: boolean[];
  settingsOpen: boolean;
  launcherReady: boolean;
  scopeKey: string | null;
  nativeShells: number;
  nativeLaunchers: number;
}
declare global {
  interface Window {
    __allriceDetailedUsagePainted?: boolean;
    __allriceSettingsIntegration?: {
      evidence: () => SettingsEvidence;
      markStage: (name: string) => void;
      diagnostics: () => unknown;
      selectLegacyLocale: (preference: string) => Promise<boolean>;
      localeEvidence: () => {
        preference?: string;
        active: string;
        catalog: string[];
        thinking: string;
      };
      closeAccount: () => void;
      setTheme: (theme: 'light' | 'dark') => void;
      toggleSidebar: () => void;
      holdPreferenceWrite: () => void;
      switchIdentity: () => void;
      releaseHeldPreferenceWrite: () => void;
      revokeIdentity: () => void;
      unload: () => Promise<void>;
      staleOpen: () => void;
      rebuild: () => Promise<void>;
      pulseNativeShell: () => Promise<void>;
    };
  }
}
const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      ),
  );

// Real installed native Host/Renderer/SettingsRoot. Every business surface is
// explicitly a synthetic test owner, never evidence of migrated 3.x business.
suite(
  'installed native settings with synthetic business owner (not 3.x migration)',
  () => {
    let browser: Browser, page: Page, artifacts: string;
    let host: Awaited<ReturnType<typeof startInstalledProfile>>;
    const errors: string[] = [],
      legacyRequests: string[] = [];
    const errorEvents: {
      observedDuringTest: string | null;
      source: 'pageerror' | 'console';
      message: string;
    }[] = [];
    let currentTest: string | null = null;
    const nativePanel = () => page.locator('[data-shortcut-modal="settings"]');
    const evidence = () =>
      page.evaluate(() => window.__allriceSettingsIntegration!.evidence());
    const openSettings = async () => {
      await page.evaluate(() => {
        window.__allriceSettingsIntegration!.markStage('openSettings:before');
        window.__allriceSettingsIntegration!.closeAccount();
      });
      if (await nativePanel().isVisible()) return;
      await page.waitForFunction(
        () => window.__allriceSettingsIntegration?.evidence().launcherReady,
      );
      const trigger = page
        .locator('#chat-sidebar')
        .getByRole('button', { name: '设置', exact: true });
      if (!(await trigger.isVisible()))
        await page.evaluate(() =>
          window.__allriceSettingsIntegration!.toggleSidebar(),
        );
      // This actually clicks the product button and its committed native action.
      await trigger.click();
      await nativePanel().waitFor({ state: 'visible' });
    };
    beforeAll(async () => {
      artifacts = await createBrowserArtifacts();
      console.info(`Synthetic-owner native settings evidence: ${artifacts}`);
      host = await startInstalledProfile(
        new URL('./fixtures/settings-integration-client.js', import.meta.url),
        {
          fixtureGlobals: {
            __allriceSidebarFixtureData: createSidebarFixtureData(),
          },
        },
      );
      browser = await chromium.launch({
        headless: true,
        ...(process.env.ALLRICE_BROWSER_EXECUTABLE
          ? { executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE }
          : {}),
      });
      await writeFile(
        join(artifacts, 'browser-identity.json'),
        JSON.stringify(
          {
            browser: browser.version(),
            node: process.version,
            nativeVersion: host.dshVersion,
            clock: '2026-11-21T12:00:00.000Z',
            dpr: 1,
            reducedMotion: 'reduce',
            screenshots: [1440, 390].flatMap((width) =>
              ['light', 'dark'].map((theme) => ({ width, theme })),
            ),
            businessOwner: 'synthetic fixture, not 3.x migration',
            artifactSha256: createHash('sha256')
              .update(
                await readFile(new URL('../dist/client.js', import.meta.url)),
              )
              .digest('hex'),
          },
          null,
          2,
        ),
      );
      const context = await browser.newContext({
        viewport: { width: 1440, height: 1000 },
        deviceScaleFactor: 1,
        reducedMotion: 'reduce',
        timezoneId: 'UTC',
        locale: 'en-US',
      });
      await context.addInitScript(() => {
        Date.now = () => Date.parse('2026-11-21T12:00:00.000Z');
      });
      page = await context.newPage();
      page.setDefaultTimeout(15_000);
      page.on('pageerror', (error) => {
        errors.push(error.message);
        errorEvents.push({
          observedDuringTest: currentTest,
          source: 'pageerror',
          message: error.message,
        });
      });
      page.on('console', (message) => {
        if (message.type() === 'error') {
          errors.push(message.text());
          errorEvents.push({
            observedDuringTest: currentTest,
            source: 'console',
            message: message.text(),
          });
        }
      });
      page.on('request', (request) => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith('/api/v1/')) legacyRequests.push(path);
      });
      await page.goto(host.authUrl);
      const proceed = page.getByRole('button', { name: /^(Continue|继续)$/ });
      await proceed
        .waitFor({ state: 'visible', timeout: 5000 })
        .catch(() => undefined);
      if (await proceed.isVisible()) await proceed.click();
    }, 90_000);
    beforeEach(async ({ task }) => {
      currentTest = task.name;
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto(host.origin);
      await page.waitForFunction(
        () => window.__allriceSettingsIntegration?.evidence().launcherReady,
      );
      await settle(page);
    });
    afterEach(async ({ task }) => {
      const nativeDiagnostics =
        page && !page.isClosed()
          ? await page
              .evaluate(() =>
                window.__allriceSettingsIntegration?.diagnostics(),
              )
              .catch((error) => ({ captureError: String(error) }))
          : null;
      if (artifacts && page && !page.isClosed())
        await writeFile(
          join(artifacts, `owner-state-${task.id}.json`),
          JSON.stringify(
            {
              name: task.name,
              state: task.result?.state,
              owner: await evidence().catch(() => null),
              pageErrors: errors,
              errorEvents,
              nativeDiagnostics,
              legacyRequests,
            },
            null,
            2,
          ),
        );
      if (task.result?.state === 'fail' && artifacts) {
        await writeFile(
          join(artifacts, `first-failure-${task.id}.json`),
          JSON.stringify(
            {
              name: task.name,
              errors: task.result.errors,
              pageErrors: errors,
              errorEvents,
              nativeDiagnostics,
              legacyRequests,
              owner:
                page && !page.isClosed()
                  ? await evidence().catch(() => null)
                  : null,
            },
            null,
            2,
          ),
        );
        if (page && !page.isClosed())
          await page.screenshot({
            path: join(artifacts, `first-failure-${task.id}.png`),
            fullPage: true,
            animations: 'disabled',
          });
      }
    });
    afterAll(async () => {
      try {
        await browser?.close();
      } finally {
        await host?.close();
      }
    });

    employeeSettingsBrowserCases({
      page: () => page,
      artifacts: () => artifacts,
      openSettings,
      setTheme: async (theme) => {
        await page.evaluate(
          (mode) => window.__allriceSettingsIntegration!.setTheme(mode),
          theme,
        );
        await settle(page);
      },
      holdPreferenceWrite: async () => {
        await page.evaluate(() =>
          window.__allriceSettingsIntegration!.holdPreferenceWrite(),
        );
      },
      switchIdentity: async () => {
        await page.evaluate(() =>
          window.__allriceSettingsIntegration!.switchIdentity(),
        );
      },
      releaseHeldPreferenceWrite: async () => {
        await page.evaluate(() =>
          window.__allriceSettingsIntegration!.releaseHeldPreferenceWrite(),
        );
        expect((await evidence()).lateResponseRejected).toBe(true);
        expect(
          await page
            .getByRole('switch', { name: '流式输出', exact: true })
            .getAttribute('aria-checked'),
        ).toBe('true');
      },
      revokeIdentity: async () => {
        await page.evaluate(() =>
          window.__allriceSettingsIntegration!.revokeIdentity(),
        );
      },
      ownerEvidence: evidence,
    });

    it.each(['en', 'en-x-allrice', 'zh'])(
      'restores AllRice Chinese when the native settings deliver the former %s preference',
      async (preference) => {
        expect(await page.evaluate(() => navigator.language)).toBe('en-US');
        expect(
          await page.evaluate(
            (legacy) =>
              window.__allriceSettingsIntegration!.selectLegacyLocale(legacy),
            preference,
          ),
        ).toBe(true);
        await page.waitForFunction(() => {
          const locale = window.__allriceSettingsIntegration!.localeEvidence();
          return (
            locale.preference === 'zh-x-allrice' &&
            locale.active === 'zh-x-allrice' &&
            document.documentElement.lang === 'zh-x-allrice'
          );
        });
        const locale = await page.evaluate(() =>
          window.__allriceSettingsIntegration!.localeEvidence(),
        );
        expect(locale.catalog).not.toContain('en-x-allrice');
        expect(locale.thinking).toBe('思考中');
      },
    );

    it('starts General settings with native Appearance and no language row or leading divider', async () => {
      await openSettings();
      await nativePanel()
        .getByRole('button', { name: '通用设置', exact: true })
        .click();
      const general = nativePanel().locator(
        '[data-slot="settings.general.item"]',
      );
      const appearance = general.getByText('外观', { exact: true });
      await appearance.waitFor();
      for (const mode of ['浅色', '深色', '跟随系统'])
        await general
          .getByRole('button', { name: mode, exact: true })
          .waitFor();
      expect(await general.getByText('语言', { exact: true }).count()).toBe(0);
      expect(
        await general.getByText('当前版本', { exact: false }).count(),
      ).toBe(0);
      expect(
        await general.evaluate((slot) => {
          const firstRow = [
            ...slot.querySelectorAll(':scope > [data-slot-item] > *'),
          ].find((child) => child.getClientRects().length > 0);
          return {
            title:
              firstRow?.firstElementChild?.textContent ?? firstRow?.textContent,
            borderTop: firstRow && getComputedStyle(firstRow).borderTopWidth,
          };
        }),
      ).toEqual({ title: '外观', borderTop: '0px' });
      await page.screenshot({
        path: join(artifacts, 'general-settings-allrice-zh.png'),
        animations: 'disabled',
      });
    });

    it('opens with compact usage and restores the choice from native Host settings on reload', async () => {
      const stats = '[data-composer-stat] button[aria-haspopup="dialog"]';
      await page.addInitScript((selector) => {
        window.__allriceDetailedUsagePainted = false;
        new MutationObserver(() => {
          if (document.querySelector(selector))
            window.__allriceDetailedUsagePainted = true;
        }).observe(document, { subtree: true, childList: true });
      }, stats);
      const profilePatch = join(
        host.root,
        'dsh/profiles/allrice-web/cordis.patch.yml',
      );
      const savedUsage = async () =>
        (
          parseYaml(await readFile(profilePatch, 'utf8')) as Array<{
            id?: string;
            config?: { performanceUsage?: string };
          }>
        ).find(({ id }) => id === 'ui-chat')?.config?.performanceUsage;
      expect(await savedUsage()).toBeUndefined();

      const history = page.getByText(
        '请核对三条销售记录，计算合计，并简要说明结果。',
        { exact: true },
      );
      const row = () =>
        nativePanel().getByText('性能与用量', { exact: true }).locator('../..');
      const selected = (name: string) =>
        row().getByRole('button', { name, exact: true });
      const close = async () => {
        await nativePanel()
          .getByRole('button', { name: '关闭', exact: true })
          .click();
        await nativePanel().waitFor({ state: 'hidden' });
      };
      let initialReads = 0;
      await page.route(
        '**/api/settings/describe',
        async (route) => {
          if (++initialReads === 1) {
            const { rpcId } = route.request().postDataJSON();
            await route.fulfill({
              json: {
                type: 'server-response',
                rpcId,
                result: {
                  ok: false,
                  error: {
                    code: 'gateway/internal',
                    message: 'Fixture first read unavailable',
                  },
                },
              },
            });
            return;
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 650));
          await route.continue();
        },
        { times: 2 },
      );
      await page.reload();
      await history.waitFor();
      const evidence = process.env.ALLRICE_RUN_BRAND_EVIDENCE;
      const target = evidence
        ? resolve(process.env.HOME!, '..', 'evidence', evidence)
        : artifacts;
      await mkdir(target, { recursive: true });
      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate(
          (theme) => window.__allriceSettingsIntegration!.setTheme(theme),
          theme,
        );
        await page.waitForFunction(
          (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
          theme === 'dark',
        );
        await page.evaluate(() => document.fonts.ready);
        expect(await page.locator(stats).count()).toBe(0);
        await page.screenshot({
          path: join(target, `usage-compact-1440-${theme}.png`),
          animations: 'disabled',
        });
        await openSettings();
        await selected('简洁').waitFor();
        await page.screenshot({
          path: join(target, `usage-general-1440-${theme}.png`),
          animations: 'disabled',
        });
        await close();
      }
      expect(
        await page.evaluate(() => window.__allriceDetailedUsagePainted),
      ).toBe(false);
      expect(initialReads).toBe(2);

      async function setUsage(
        previous: string,
        next: string,
        override: 'detailed' | undefined,
      ) {
        await openSettings();
        await selected(previous).click();
        await page.getByRole('menuitem', { name: next, exact: true }).click();
        await selected(next).waitFor();
        await expect.poll(savedUsage).toBe(override);
        await close();
      }
      await setUsage('简洁', '详细', 'detailed');
      await page.locator(stats).first().waitFor();
      await page.screenshot({
        path: join(target, 'usage-detailed-1440-dark.png'),
        animations: 'disabled',
      });
      await page.reload();
      await history.waitFor();
      await page.locator(stats).first().waitFor();
      await setUsage('详细', '简洁', undefined);
      await page.reload();
      await history.waitFor();
      await openSettings();
      await selected('简洁').waitFor();
      expect(await page.locator(stats).count()).toBe(0);
      expect(
        await page.evaluate(() => window.__allriceDetailedUsagePainted),
      ).toBe(false);
      await close();
    });

    it('clicks the only AllRice trigger in the real native shell and feeds native open state back', async () => {
      const trigger = page
        .locator('#chat-sidebar')
        .getByRole('button', { name: '设置', exact: true });
      expect(await trigger.count()).toBe(1);
      expect((await evidence()).nativeShells).toBe(1);
      expect((await evidence()).nativeLaunchers).toBe(1);
      await openSettings();
      expect(await nativePanel().count()).toBe(1);
      expect(await trigger.getAttribute('aria-expanded')).toBe('true');
      expect((await evidence()).settingsOpen).toBe(true);
      // The native shell owns the row; the renderer contributes the button alone.
      expect(
        await trigger.evaluate(
          (node) =>
            node.parentElement?.querySelectorAll(
              ':scope > button[aria-label="设置"]',
            ).length,
        ),
      ).toBe(1);
      await nativePanel()
        .getByRole('button', { name: '关闭', exact: true })
        .click();
      await nativePanel().waitFor({ state: 'detached' });
      expect((await evidence()).settingsOpen).toBe(false);
      expect((await evidence()).feedback).toEqual([true, false]);
      expect(legacyRequests).toEqual([]);
      expect(errors).toEqual([]);
    });

    it('unloads the actual installed composition fiber, invalidates its old action and reapplies through public Cordis', async () => {
      await openSettings();
      await page.evaluate(() => window.__allriceSettingsIntegration!.unload());
      await nativePanel().waitFor({ state: 'detached' });
      expect((await evidence()).nativeShells).toBe(0);
      expect((await evidence()).launcherReady).toBe(false);
      await page.evaluate(() =>
        window.__allriceSettingsIntegration!.staleOpen(),
      );
      expect(await nativePanel().count()).toBe(0);
      await page.evaluate(() => window.__allriceSettingsIntegration!.rebuild());
      await page.waitForFunction(
        () => window.__allriceSettingsIntegration?.evidence().launcherReady,
      );
      expect((await evidence()).nativeShells).toBe(1);
      await openSettings();
      await nativePanel()
        .getByRole('button', { name: 'AllRice 账号', exact: true })
        .click();
      await page
        .getByRole('button', { name: '打开账号设置', exact: true })
        .waitFor();
      expect(errors).toEqual([]);
    });

    it('settles bindings when real SettingsRoot recreates onboarding and shortcut props on parent renders', async () => {
      await openSettings();
      const before = (await evidence()).bindings;
      await page.evaluate(() =>
        window.__allriceSettingsIntegration!.pulseNativeShell(),
      );
      await settle(page);
      const settled = (await evidence()).bindings;
      expect(settled).toBeGreaterThan(before);
      expect(settled - before).toBeLessThanOrEqual(48);
      await settle(page);
      expect((await evidence()).bindings).toBe(settled);
      expect((await evidence()).settingsOpen).toBe(true);
      expect(await nativePanel().count()).toBe(1);
      expect(errors).toEqual([]);
    });
  },
);

suite('production settings owner in the installed rc.2 workbench', () => {
  let host: Awaited<ReturnType<typeof startInstalledProfile>>;
  let browser: Browser;
  let artifacts: string;
  const id = (index: number) =>
    '10000000-0000-4000-8000-' + String(index).padStart(12, '0');
  const loginSessionId = id(6);

  beforeAll(async () => {
    artifacts = await createBrowserArtifacts();
    host = await startInstalledProfile(
      new URL('./fixtures/settings-workbench-client.js', import.meta.url),
      {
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
    browser = await chromium.launch({
      headless: true,
      ...(process.env.ALLRICE_BROWSER_EXECUTABLE
        ? { executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE }
        : {}),
    });
  }, 90_000);
  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      await host?.close();
    }
  });

  it('keeps the team guide in the employee dialog with accessible back and close', async () => {
    const bundle = await build({
      entryPoints: [
        fileURLToPath(
          new URL('./fixtures/team-task-guide-browser.tsx', import.meta.url),
        ),
      ],
      outfile: join(artifacts, 'team-task-guide.js'),
      bundle: true,
      platform: 'browser',
      format: 'iife',
      jsx: 'automatic',
      write: false,
      define: { 'process.env.NODE_ENV': '"production"' },
      loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
    });
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
    });
    try {
      await page.setContent('<div id="root"></div>');
      await page.addStyleTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.css'))!
          .text,
      });
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js'))!
          .text,
      });
      await page.getByRole('button', { name: '员工详情', exact: true }).click();
      const outer = page.getByRole('dialog', { name: '员工详情', exact: true });
      const openGuide = outer.getByRole('button', {
        name: '打开团队协作指南',
        exact: true,
      });
      const frame = await outer.elementHandle();
      await page.screenshot({ path: join(artifacts, 'employee-dialog.png') });
      await openGuide.click();
      const guide = page.getByRole('dialog', { name: '团队协作', exact: true });
      const back = guide.getByRole('button', {
        name: '返回员工详情',
        exact: true,
      });
      const close = guide.getByRole('button', { name: '关闭', exact: true });
      expect(
        await guide.evaluate((node, original) => node === original, frame),
      ).toBe(true);
      await frame.dispose();
      expect(await page.getByRole('dialog').count()).toBe(1);
      expect(await close.count()).toBe(1);
      expect(
        await back.evaluate((node) => node === document.activeElement),
      ).toBe(true);
      await page.screenshot({
        path: join(artifacts, 'team-guide-same-dialog.png'),
      });
      await close.focus();
      await page.keyboard.press('Tab');
      expect(await guide.getByRole('switch').count()).toBe(0);
      const insert = guide.getByRole('button', {
        name: '填入示例到对话',
        exact: true,
      });
      expect(
        await insert.evaluate((element) => element === document.activeElement),
      ).toBe(true);
      await page.keyboard.press('Escape');
      await guide.waitFor({ state: 'hidden' });
      await outer.waitFor();
      await expect
        .poll(() =>
          openGuide.evaluate((element) => element === document.activeElement),
        )
        .toBe(true);
      await openGuide.click();
      await back.click();
      await outer.waitFor();
      await openGuide.click();
      await close.click();
      expect(await page.getByRole('dialog').count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('opens the native dialog directly and fences account actions to the exact login and section lifetime', async () => {
    const context = await browser.newContext({
      reducedMotion: 'reduce',
      viewport: { width: 1440, height: 1000 },
      deviceScaleFactor: 1,
    });
    try {
      await context.addInitScript((origin) => {
        if (location.origin !== origin || location.pathname !== '/') return;
        const lifetime = new AbortController();
        Object.assign(window, {
          __ALLRICE_D_ENTRY_LIFETIME__: lifetime.signal,
        });
      }, host.origin);
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(host.authUrl);
      const proceed = page.getByRole('button', { name: /^(Continue|继续)$/ });
      await proceed.waitFor({ timeout: 5_000 }).catch(() => {});
      if (await proceed.isVisible()) await proceed.click();
      const employee = createSidebarFixtureData().employees[1]!;
      employee.currentVersion.manifest.name = '虚拟哥';
      const roster = {
        organizationId: id(1),
        workspaceId: id(2),
        viewerId: id(3),
        employees: [{ ...employee, id: id(4), employeeId: id(4) }],
        sessions: [
          {
            ...createSidebarFixtureData().sessions[1],
            id: id(5),
            ownerId: id(3),
            employeeInstanceId: id(4),
            employeeAssignmentId: id(4),
            executionGeneration: '4.0',
          },
        ],
      };
      const documentOwner = `        <div hidden id="app" data-organization-id="${id(1)}" data-workspace-id="${id(2)}" data-viewer-id="${id(3)}" data-employee-instance-id="${id(4)}" data-thread-id="${id(5)}" data-login-session-id="${loginSessionId}" data-scope-id="${id(7)}" data-native-session-id="session-00000000-0000-4000-8000-000000000036"></div>
        <script id="allrice-employee-directory" type="application/json">${JSON.stringify(roster).replaceAll('<', '\\u003c')}</script>`;
      await page.route('**/api/v1/d-entry/panels/**', (route) =>
        route.fulfill({ status: 403, json: {} }),
      );
      let passwordRequests = 0;
      let sessionChecks = 0;
      let logoutRequests = 0;
      const pendingPassword = Promise.withResolvers<void>();
      await page.route('**/api/v1/auth/password', async (route) => {
        expect(route.request().method()).toBe('POST');
        expect(route.request().headers()['x-allrice-expected-session-id']).toBe(
          loginSessionId,
        );
        expect(route.request().postDataJSON()).toEqual({
          currentPassword: 'old-test-password',
          newPassword: 'new-test-password',
        });
        if (++passwordRequests === 1) return route.fulfill({ status: 401 });
        await pendingPassword.promise;
        await route.fulfill({ status: 204 }).catch(() => {});
      });
      await page.route('**/api/v1/auth/logout', (route) => {
        expect(route.request().method()).toBe('POST');
        expect(route.request().headers()['x-allrice-expected-session-id']).toBe(
          loginSessionId,
        );
        logoutRequests++;
        return route.fulfill({ status: 204 });
      });
      await page.route('**/api/v1/auth/session', (route) => {
        sessionChecks++;
        return route.fulfill({ status: 401 });
      });
      await page.goto(
        host.origin +
          '/?' +
          new URLSearchParams({
            workspaceId: id(2),
            employeeInstanceId: id(4),
            threadId: id(5),
          }),
      );
      await page.waitForFunction(() =>
        Object.hasOwn(window, '__allriceSettingsWorkbench'),
      );
      await page.evaluate(
        (markup) =>
          (
            window as unknown as {
              __allriceSettingsWorkbench: {
                mount(markup: string): Promise<void>;
              };
            }
          ).__allriceSettingsWorkbench.mount(markup),
        documentOwner,
      );
      const sidebar = page.locator('#chat-sidebar');
      const conversation = page.getByText(
        '请核对三条销售记录，计算合计，并简要说明结果。',
        { exact: true },
      );
      await conversation.waitFor();
      const evidence = process.env.ALLRICE_RUN_BRAND_EVIDENCE;
      const target = evidence
        ? resolve(process.env.HOME!, '..', 'evidence', evidence)
        : artifacts;
      await mkdir(target, { recursive: true });
      console.info('Production non-brand screenshots: ' + target);
      const { schedules } = await vi.waitFor(async () => {
        const seed = JSON.parse(
          await readFile(
            join(host.root, 'fixture-plugin', 'account-workbench.json'),
            'utf8',
          ),
        ) as { schedules: Record<string, string> };
        expect(Object.keys(seed.schedules)).toHaveLength(2);
        return seed;
      });
      const directory = {
        employees: [
          { id: id(4), workspaceId: id(2), name: '虚拟哥', available: true },
          {
            id: id(8),
            workspaceId: id(2),
            name: '数据分析',
            available: true,
          },
        ],
        tasks: Object.entries(schedules).map(([sessionId, taskId]) => ({
          id: taskId,
          sessionId,
          employeeId: id(4),
          threadId: id(5),
        })),
      };
      function publishDirectory(value: typeof directory) {
        return page.evaluate((snapshot) => {
          Object.defineProperty(
            document,
            Symbol.for('allrice.d-entry.schedule-directory'),
            {
              configurable: true,
              value: snapshot,
            },
          );
          document.dispatchEvent(
            new Event('allrice:d-entry:schedule-directory'),
          );
        }, value);
      }
      const schedule = sidebar.getByRole('button', {
        name: '自动化任务',
        exact: true,
      });
      const taskManager = page.getByTestId('task-manager-page');
      const createTask = taskManager.getByRole('button', {
        name: '新建',
        exact: true,
      });
      const employeePicker = page.getByRole('dialog', {
        name: '选择员工',
        exact: true,
      });
      const setTheme = (mode: 'light' | 'dark') =>
        page.evaluate((theme) => {
          const fixture = window as unknown as {
            __allriceSettingsWorkbench: { setTheme(theme: string): void };
          };
          fixture.__allriceSettingsWorkbench.setTheme(theme);
        }, mode);
      const directoryRead = Promise.withResolvers<void>();
      let directoryReads = 0;
      const scheduleCatalog = '**/api/schedule/catalog';
      await page.route(scheduleCatalog, async (route) => {
        directoryReads++;
        await directoryRead.promise;
        await route.continue();
      });
      try {
        await schedule.click();
        await conversation.waitFor({ state: 'hidden' });
        // The native subscription and the broader manager read start on mount.
        // New must join the latter, even when the button is pressed twice.
        await expect.poll(() => directoryReads).toBe(2);
        await createTask.click();
        const reading = taskManager
          .getByRole('button', {
            name: '正在读取员工…',
            exact: true,
          })
          .first();
        await reading.waitFor();
        await reading.click();
        expect(await employeePicker.count()).toBe(0);
        for (const mode of ['light', 'dark'] as const) {
          await setTheme(mode);
          await settle(page);
          await page.screenshot({
            path: join(
              target,
              'automation-reading-employees-1440-' + mode + '.png',
            ),
            animations: 'disabled',
          });
        }
        expect(directoryReads).toBe(2);
        await publishDirectory(directory);
      } finally {
        directoryRead.resolve();
      }
      await employeePicker.waitFor();
      await page.keyboard.press('Escape');
      await employeePicker.waitFor({ state: 'hidden' });
      await page.unroute(scheduleCatalog);
      await taskManager
        .getByText('侧栏定时任务', { exact: true })
        .first()
        .waitFor();
      for (const mode of ['light', 'dark'] as const) {
        await setTheme(mode);
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: 900 });
          await settle(page);
          const createGeometry = await createTask.evaluate((button) => {
            const style = getComputedStyle(button);
            const menu = button.parentElement?.querySelector<HTMLButtonElement>(
              'button[aria-haspopup="menu"][aria-label=""]',
            );
            menu?.focus();
            return {
              radii: [
                style.borderTopLeftRadius,
                style.borderTopRightRadius,
                style.borderBottomRightRadius,
                style.borderBottomLeftRadius,
              ],
              height: button.getBoundingClientRect().height,
              menu: menu
                ? {
                    display: getComputedStyle(menu).display,
                    focused: menu === document.activeElement,
                  }
                : null,
            };
          });
          expect(createGeometry).toEqual({
            radii: ['12px', '12px', '12px', '12px'],
            height: 32,
            menu: { display: 'none', focused: false },
          });
          await page.screenshot({
            path: join(
              target,
              'automation-list-' + width + '-' + mode + '.png',
            ),
            animations: 'disabled',
          });
          await createTask.click();
          await employeePicker
            .getByRole('button', { name: '数据分析', exact: true })
            .waitFor();
          expect(
            await employeePicker.evaluate(
              (popup) => popup.getBoundingClientRect().width,
            ),
          ).toBeCloseTo(width === 1440 ? 528 : 358, 0);
          expect(await employeePicker.getAttribute('aria-modal')).toBe('true');
          await page.keyboard.press('Shift+Escape');
          expect(await employeePicker.isVisible()).toBe(true);
          await page.keyboard.press(
            process.platform === 'darwin'
              ? 'Meta+Alt+Comma'
              : 'Control+Alt+Comma',
          );
          await settle(page);
          expect(
            await page
              .getByRole('dialog', { name: '设置', exact: true })
              .count(),
          ).toBe(0);
          await page.screenshot({
            path: join(
              target,
              'automation-create-' + width + '-' + mode + '.png',
            ),
            animations: 'disabled',
          });
          await page.keyboard.press('Escape');
          await employeePicker.waitFor({ state: 'hidden' });
          await expect
            .poll(() =>
              createTask.evaluate(
                (button) => button === document.activeElement,
              ),
            )
            .toBe(true);
        }
      }
      const longPrefix = '团队协作中的运营与数据分析岗位'.repeat(4);
      const names = [longPrefix + '甲', longPrefix + '乙'];
      await publishDirectory({
        ...directory,
        employees: directory.employees.map((employee, index) => ({
          ...employee,
          name: names[index]!,
        })),
      });
      await createTask.click();
      for (const name of names) {
        const text = employeePicker.getByText(name, { exact: true });
        expect(
          await text.evaluate(
            (element) =>
              getComputedStyle(element).whiteSpace === 'normal' &&
              element.scrollWidth <= element.clientWidth &&
              element.getBoundingClientRect().height >
                parseFloat(getComputedStyle(element).lineHeight),
          ),
        ).toBe(true);
      }
      await page.keyboard.press('Escape');
      await employeePicker.waitFor({ state: 'hidden' });
      await publishDirectory(directory);
      await page.setViewportSize({ width: 1440, height: 900 });
      await taskManager
        .getByText('侧栏定时任务', { exact: true })
        .first()
        .click();
      const taskName = taskManager.getByLabel('自动化任务名称', {
        exact: true,
      });
      await taskName.fill('汇总每周工作');
      const saveRule = taskManager.getByRole('button', {
        name: '保存修改',
        exact: true,
      });
      await saveRule.waitFor();
      for (const mode of ['light', 'dark'] as const) {
        await setTheme(mode);
        await settle(page);
        await page.screenshot({
          path: join(target, 'automation-rule-1440-' + mode + '.png'),
          animations: 'disabled',
        });
      }
      await saveRule.click();
      await taskManager
        .getByText('汇总每周工作', { exact: true })
        .first()
        .waitFor();
      await taskManager
        .getByRole('button', { name: '关闭详情', exact: true })
        .click();
      const search = taskManager.getByRole('searchbox', {
        name: '搜索任务',
        exact: true,
      });
      await search.fill('汇总每周工作');
      const onlyTask = taskManager.locator('li > button[aria-describedby]');
      await expect.poll(() => onlyTask.count()).toBe(1);
      await page.keyboard.press('Tab');
      await onlyTask.focus();
      expect(
        await onlyTask.evaluate((button) => {
          const style = getComputedStyle(button);
          return (
            button.matches(':focus-visible') &&
            parseFloat(style.outlineOffset) < 0
          );
        }),
      ).toBe(true);
      await search.clear();
      const trigger = sidebar.getByRole('button', {
        name: '设置',
        exact: true,
      });
      const dialog = page.getByRole('dialog', { name: '设置', exact: true });
      await trigger.click();
      await dialog.waitFor();
      expect(await trigger.getAttribute('aria-expanded')).toBe('true');
      expect(
        await dialog.locator('nav').getByRole('button').allTextContents(),
      ).toEqual(['通用设置', '账号管理']);
      expect(
        await page.getByRole('tab', { name: '设置', exact: true }).count(),
      ).toBe(0);
      const general = dialog.getByRole('button', {
        name: '通用设置',
        exact: true,
      });
      const account = dialog.getByRole('button', {
        name: '账号管理',
        exact: true,
      });
      const appearance = dialog.getByText('外观', { exact: true });
      const password = dialog.getByText('修改登录密码', { exact: true });
      const logout = dialog.getByRole('button', {
        name: '退出登录',
        exact: true,
      });
      const currentPassword = dialog.getByLabel('当前密码', { exact: true });
      await appearance.waitFor();
      expect(await general.getAttribute('aria-current')).toBe('true');
      expect(await dialog.getByText('语言', { exact: true }).count()).toBe(0);
      expect(await dialog.getByText(/当前版本|0\.3\.0-rc\.4/).count()).toBe(0);

      expect(
        await dialog
          .getByRole('heading', { name: '版本与更新', exact: true })
          .count(),
      ).toBe(0);
      expect(
        await dialog
          .locator('section[aria-labelledby$="-updates"]:visible')
          .count(),
      ).toBe(0);
      expect(
        await dialog.getByText('启用新版文件预览', { exact: true }).count(),
      ).toBe(0);

      const originalPlatform = await page
        .locator('html')
        .getAttribute('data-platform');
      const setPlatform = (platform: string | null) =>
        page.locator('html').evaluate((html, value) => {
          if (value === null) html.removeAttribute('data-platform');
          else html.setAttribute('data-platform', value);
        }, platform);
      for (const mode of ['light', 'dark'] as const) {
        await setTheme(mode);
        await general.click();
        try {
          for (const platform of [null, 'darwin']) {
            await setPlatform(platform);
            for (const width of [390, 600, 767, 768, 1440]) {
              await page.setViewportSize({ width, height: 900 });
              await settle(page);
              const layout = await dialog.evaluate((popup) => {
                const title = popup.firstElementChild!;
                const nav = popup.querySelector(':scope > nav > :only-child')!;
                const close = popup.querySelector(
                  ':scope > nav + div > button:last-child',
                )!;
                const options = popup.lastElementChild!;
                const titleText = document.createRange();
                titleText.selectNodeContents(title);
                const edges = ({ left, right, top, bottom }: DOMRect) => ({
                  left,
                  right,
                  top,
                  bottom,
                });
                return {
                  title: edges(titleText.getBoundingClientRect()),
                  pill: edges(nav.getBoundingClientRect()),
                  close: edges(close.getBoundingClientRect()),
                  contentLeft:
                    options.getBoundingClientRect().left +
                    parseFloat(getComputedStyle(options).paddingLeft),
                  areas: getComputedStyle(popup).gridTemplateAreas,
                };
              });
              const where = `${platform ?? 'browser'} ${width}px ${mode}`;
              if (width <= 767) {
                expect(layout.areas, where).toBe(
                  '"title header" "nav nav" "options options"',
                );
                expect(layout.title.bottom, where).toBeLessThanOrEqual(
                  layout.pill.top,
                );
                expect(layout.close.bottom, where).toBeLessThanOrEqual(
                  layout.pill.top,
                );
                expect(layout.title.left, where).toBe(layout.pill.left);
                expect(layout.contentLeft, where).toBe(layout.pill.left);
              } else {
                expect(layout.areas, where).toBe(
                  '"title nav header" "options options options"',
                );
                expect(layout.title.right, where).toBeLessThanOrEqual(
                  layout.pill.left,
                );
                expect(layout.close.left, where).toBeGreaterThanOrEqual(
                  layout.pill.right,
                );
                expect(layout.title.bottom, where).toBeGreaterThan(
                  layout.pill.top,
                );
                expect(layout.close.top, where).toBeLessThan(
                  layout.pill.bottom,
                );
              }
            }
          }
        } finally {
          await setPlatform(originalPlatform);
        }
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: 900 });
          await general.click();
          await appearance.waitFor();
          await settle(page);
          expect(
            await dialog.evaluate(
              (popup) => popup.getBoundingClientRect().width,
            ),
          ).toBeCloseTo(width === 1440 ? 640 : 358, 0);
          const [generalBox, accountBox] = await Promise.all([
            general.boundingBox(),
            account.boundingBox(),
          ]);
          expect(accountBox!.y).toBeCloseTo(generalBox!.y, 0);
          expect(accountBox!.x).toBeGreaterThan(generalBox!.x);
          await page.screenshot({
            path: join(target, 'general-' + width + '-' + mode + '.png'),
            animations: 'disabled',
          });
          await account.click();
          await password.waitFor();
          await currentPassword.waitFor();
          await logout.waitFor();
          await page.screenshot({
            path: join(target, 'account-' + width + '-' + mode + '.png'),
            animations: 'disabled',
          });
        }
      }
      await page.setViewportSize({ width: 1440, height: 900 });

      const submit = dialog.getByRole('button', { name: '修改密码并重新登录' });
      const enterPasswords = async () => {
        await currentPassword.fill('old-test-password');
        await dialog
          .getByLabel('新密码', { exact: true })
          .fill('new-test-password');
        await dialog
          .getByLabel('确认新密码', { exact: true })
          .fill('new-test-password');
        await submit.click();
      };
      await enterPasswords();
      await dialog
        .getByRole('alert')
        .getByText('当前密码不正确，或登录已过期。')
        .waitFor();

      try {
        const dispatched = page.waitForRequest((request) =>
          request.url().endsWith('/api/v1/auth/password'),
        );
        await enterPasswords();
        await dispatched;
        // Leaving the native tab must abort the same in-flight account request.
        const aborted = page.waitForEvent('requestfailed', (request) =>
          request.url().endsWith('/api/v1/auth/password'),
        );
        await general.click();
        await aborted;
        expect(sessionChecks).toBe(0);
      } finally {
        pendingPassword.resolve();
      }
      await account.click();
      await password.waitFor();
      expect(await currentPassword.inputValue()).toBe('');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      expect(await schedule.getAttribute('aria-current')).toBe('page');
      expect(await trigger.getAttribute('aria-expanded')).toBe('false');
      await trigger.click();
      await dialog.waitFor();
      await account.click();
      const entryUrl = host.origin + '/';
      expect(page.url()).not.toBe(entryUrl);
      await page.route(entryUrl, (route) =>
        route.fulfill({ body: 'synthetic employee entry' }),
      );
      const logoutResponse = page.waitForResponse(
        (response) => response.url().endsWith('/api/v1/auth/logout'),
        { timeout: 5000 },
      );
      await logout.click();
      expect((await logoutResponse).status()).toBe(204);
      await expect.poll(() => sessionChecks).toBe(1);
      await page.waitForURL(entryUrl, { waitUntil: 'commit', timeout: 5000 });
      expect(page.url()).toBe(entryUrl);
      expect(passwordRequests).toBe(2);
      expect(logoutRequests).toBe(1);
      expect(sessionChecks).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 45_000);
});
