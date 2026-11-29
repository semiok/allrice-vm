import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import {
  chromium,
  type Frame,
  type FrameLocator,
  type Page,
} from 'playwright-core';
import { expect, it } from 'vitest';
import { startInstalledProfile } from './installed-profile';
import type {} from './fixtures/embed-layout-client';

const enabled = process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1';

it.skipIf(!enabled)(
  'keeps the default Web layout and embeds without a left rail',
  { timeout: 150_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'allrice-embed-gate-'));
    const output = process.env.ALLRICE_EMBED_GATE_ARTIFACT_DIR ?? directory;
    try {
      await mkdir(output, { recursive: true });
      const bundle = await build({
        entryPoints: [
          fileURLToPath(
            new URL('./fixtures/embed-layout-client.tsx', import.meta.url),
          ),
        ],
        bundle: true,
        write: false,
        outdir: directory,
        format: 'cjs',
        platform: 'browser',
        jsx: 'automatic',
        external: [
          'react',
          'react-dom',
          'react/jsx-runtime',
          '@deepseek-ai/dsh-client-ui-primitives',
          'zod',
        ],
      });
      const js = bundle.outputFiles.find((file) => file.path.endsWith('.js'))!;
      const css = bundle.outputFiles.find((file) => file.path.endsWith('.css'));
      const fixture = join(directory, 'client.js');
      await writeFile(
        fixture,
        `window.__ModuleLoader__.load({id:'@allrice/composition-test-fixture',factory:(require)=>{
const module={exports:{}},exports=module.exports;${js.text}
const fixture=module.exports.createEmbedGate(require);
const apply=fixture.apply;
fixture.apply=(ctx)=>{
ctx.effect(()=>{const node=document.createElement('style'); node.textContent=${JSON.stringify(css?.text ?? '')};
document.head.append(node);return()=>node.remove();});
apply(ctx);
};
return fixture;
}});`,
      );
      const host = await startInstalledProfile(pathToFileURL(fixture));
      try {
        const browser = await chromium.launch({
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
          const pageErrors: string[] = [];
          async function openProbe(
            width: number,
            embed: boolean,
            shortcutPlatform?: string,
          ) {
            const page = await browser.newPage({
              storageState,
              viewport: { width, height: 900 },
              deviceScaleFactor: 1,
            });
            page.setDefaultTimeout(4000);
            const consoleErrors: string[] = [];
            page.on('pageerror', (error) => pageErrors.push(error.message));
            page.on('console', (message) => {
              if (message.type() === 'error')
                consoleErrors.push(message.text());
            });
            if (shortcutPlatform)
              await page.addInitScript((platform) => {
                Object.defineProperty(Navigator.prototype, 'platform', {
                  configurable: true,
                  get: () => platform,
                });
              }, shortcutPlatform);
            const shell = host.origin + '/__embed_gate_outer';
            await page.route(shell, (route) =>
              route.fulfill({
                contentType: 'text/html',
                body: '<!doctype html><title>Embed gate</title><body style="margin:0"><iframe title="workbench" src="/" style="border:0;width:100%;height:100dvh;display:block"></iframe></body>',
              }),
            );
            if (embed) {
              await page.addInitScript(() => {
                if (window === window.top) return;
                const mark = () =>
                  document.documentElement?.setAttribute(
                    'data-allrice-embed-no-sidebar',
                    '',
                  );
                if (document.documentElement) mark();
                else {
                  const observer = new MutationObserver(() => {
                    if (!document.documentElement) return;
                    observer.disconnect();
                    mark();
                  });
                  observer.observe(document, { childList: true });
                }
              });
            }
            await page.goto(shell);
            const workbench = page.frameLocator('iframe[title="workbench"]');
            const frame = await workbench
              .owner()
              .elementHandle()
              .then(async (element) => (await element.contentFrame())!);
            try {
              await frame.waitForFunction(
                () =>
                  !!window.__embedGate && !!window.__allricePanelsIntegration,
              );
            } catch (error) {
              throw new Error(
                JSON.stringify({
                  width,
                  embed,
                  pageErrors,
                  consoleErrors,
                  flags: await frame.evaluate(() => ({
                    optIn: document.documentElement.hasAttribute(
                      'data-allrice-embed-no-sidebar',
                    ),
                    app: !!document.getElementById('app'),
                    test: !!window.__embedGate,
                  })),
                }),
                { cause: error },
              );
            }
            const chat = workbench.locator('[data-conversation-region="chat"]');
            await chat.waitFor();
            return { page, frame, workbench, chat };
          }
          let { page, frame, workbench, chat } = await openProbe(1440, false);
          const geometry = () =>
            chat.evaluate((element) => {
              const bottom = document.querySelector('[data-shell-bottom]');
              const grid = bottom?.parentElement;
              if (!grid) throw Error('Missing original AppFrame grid');
              let column = element;
              while (column.parentElement !== grid && column.parentElement)
                column = column.parentElement;
              const rect = column.getBoundingClientRect();
              const gridX = grid.getBoundingClientRect().left;
              return {
                mainLeft: rect.left - gridX,
                mainWidth: rect.width,
                tracks: getComputedStyle(grid).gridTemplateColumns,
                viewport: window.innerWidth,
                platform: document.documentElement.dataset.platform ?? null,
                theme: document.documentElement.style.colorScheme,
              };
            });
          const mount = async (
            frame: Frame,
            width: number,
            theme: 'light' | 'dark',
          ) => {
            await frame.evaluate(
              (mode) => window.__embedGate!.theme(mode),
              theme,
            );
            await frame.waitForFunction(
              ([width, mode]) =>
                window.innerWidth === width &&
                document.documentElement.style.colorScheme === mode,
              [width, theme] as const,
            );
            await frame.evaluate(
              () =>
                new Promise<void>((done) =>
                  requestAnimationFrame(() =>
                    requestAnimationFrame(() => done()),
                  ),
                ),
            );
          };
          const expanded = await geometry();
          expect(expanded.mainLeft).toBe(280);
          expect(await workbench.locator('#chat-sidebar').count()).toBe(1);
          await frame.evaluate(() => window.__embedGate!.toggleLeft());
          await expect.poll(async () => (await geometry()).mainLeft).toBe(56);

          const checks: Array<{ name: string; result: string }> = [];
          async function observe(name: string, run: () => Promise<void>) {
            try {
              await run();
              checks.push({ name, result: 'pass' });
            } catch (error) {
              checks.push({
                name,
                result: String(error).replaceAll(host.origin, '<probe-origin>'),
              });
            }
          }
          async function exerciseSettings(
            page: Page,
            workbench: FrameLocator,
            options: { screenshot?: string; reopenChord?: string },
          ) {
            const button = workbench.getByRole('button', {
              name: '设置',
              exact: true,
            });
            const dialog = workbench.getByRole('dialog');
            const general = dialog
              .getByText('通用设置', { exact: true })
              .first();
            await button.click();
            await general.waitFor();
            if (options.screenshot)
              await page.screenshot({ path: options.screenshot });
            await page.keyboard.press('Tab');
            expect(
              await dialog.evaluate((node) =>
                node.contains(document.activeElement),
              ),
            ).toBe(true);
            await page.keyboard.press('Escape');
            await dialog.waitFor({ state: 'hidden' });
            await expect
              .poll(() =>
                button.evaluate(
                  (element) => element === document.activeElement,
                ),
              )
              .toBe(true);
            if (options.reopenChord) {
              await page.keyboard.press(options.reopenChord);
              await general.waitFor();
              await page.keyboard.press('Escape');
              await dialog.waitFor({ state: 'hidden' });
            }
          }

          const layouts = [false, true];
          const widths = [1440, 390];
          const themes = ['light', 'dark'] as const;
          const rows = [];
          for (const embed of layouts)
            for (const width of widths)
              for (const mode of themes) {
                await page.close();
                ({ page, frame, workbench, chat } = await openProbe(
                  width,
                  embed,
                ));
                await mount(frame, width, mode);
                const prefix = `${embed ? 'embed' : 'default'}-${width}-${mode}`;
                const left = embed ? 0 : width === 1440 ? 280 : 56;
                await expect
                  .poll(async () => (await geometry()).tracks)
                  .toBe(`${left}px ${width - left}px 0px`);
                const settled = await geometry();
                rows.push({
                  ...settled,
                  embed,
                  settingsProviders: await frame.evaluate(() =>
                    window.__embedGate!.settingsEntries(),
                  ),
                  sidebarContentCount: await workbench
                    .locator('#chat-sidebar')
                    .count(),
                });
                await page.screenshot({
                  path: join(output, prefix + '-layout.png'),
                  animations: 'disabled',
                });

                await observe(prefix + ' settings and focus', async () => {
                  const button = workbench.getByRole('button', {
                    name: '设置',
                    exact: true,
                  });
                  if (embed) {
                    const launcher = await button.boundingBox();
                    const composer = await workbench
                      .locator('[data-conversation-region="composer"]')
                      .boundingBox();
                    expect(launcher).not.toBeNull();
                    expect(composer).not.toBeNull();
                    expect(launcher!.y).toBeGreaterThanOrEqual(
                      composer!.y + composer!.height,
                    );
                  }
                  await exerciseSettings(page, workbench, {
                    screenshot: join(output, prefix + '-settings.png'),
                  });
                });

                await observe(prefix + ' rightbar', async () => {
                  const toggle = workbench.getByRole('button', {
                    name: '打开右侧边栏',
                    exact: true,
                  });
                  if (await toggle.isVisible()) await toggle.click();
                  else
                    await frame.evaluate(() =>
                      window.__embedGate!.toggleRight(),
                    );
                  const panel = workbench
                    .locator(
                      '[data-sidebar-right-panel][data-sidebar-right-open]',
                    )
                    .first();
                  await panel.waitFor();
                  await expect
                    .poll(() => panel.getAttribute('data-sidebar-right-panel'))
                    .toBe(width === 390 ? 'fullscreen' : 'push');
                  if (width === 390)
                    await expect
                      .poll(async () =>
                        Math.round((await panel.boundingBox())!.width),
                      )
                      .toBe(390);
                  else
                    await expect
                      .poll(async () => (await geometry()).mainWidth)
                      .toBeLessThan(width - left);
                  for (const [label, title] of [
                    ['交付成果', '交付成果'],
                    ['企业资料', '企业资料'],
                    ['记忆', 'Rice · 记忆'],
                    ['能力', 'Rice · 能力'],
                  ]) {
                    if (width === 1440)
                      await workbench
                        .getByLabel('工作台入口')
                        .getByRole('button', {
                          name: new RegExp('^' + label + '(?:，|$)'),
                        })
                        .click();
                    else {
                      let entry = workbench
                        .getByRole('button')
                        .filter({
                          has: workbench
                            .locator('strong')
                            .getByText(label, { exact: true }),
                        })
                        .first();
                      if (!(await entry.isVisible())) {
                        const guide = workbench
                          .getByRole('tab', { name: /^开始/ })
                          .first();
                        if (await guide.isVisible()) await guide.click();
                        else
                          await workbench
                            .getByRole('button', {
                              name: '新标签页',
                              exact: true,
                            })
                            .click();
                        entry = workbench
                          .getByRole('button')
                          .filter({
                            has: workbench
                              .locator('strong')
                              .getByText(label, { exact: true }),
                          })
                          .first();
                      }
                      await entry.click();
                    }
                    await workbench
                      .getByRole('region', { name: title, exact: true })
                      .filter({ visible: true })
                      .first()
                      .waitFor();
                  }
                  await page.screenshot({
                    path: join(output, prefix + '-rightbar.png'),
                  });
                  await frame.evaluate(() => window.__embedGate!.toggleRight());
                  await panel.waitFor({ state: 'hidden' });
                });
              }

          // Exercise both rc.2 Web bindings after Escape restores launcher
          // focus. The main layout matrix still runs on the actual platform.
          for (const [platform, chord] of [
            ['MacIntel', 'Alt+Meta+Comma'],
            ['Win32', 'Alt+Control+Comma'],
          ])
            for (const embed of layouts)
              for (const width of widths)
                for (const mode of themes)
                  await observe(
                    `${embed ? 'embed' : 'default'}-${width}-${mode} ${platform} settings shortcut`,
                    async () => {
                      const probe = await openProbe(width, embed, platform);
                      try {
                        await mount(probe.frame, width, mode);
                        await exerciseSettings(probe.page, probe.workbench, {
                          reopenChord: chord,
                        });
                      } finally {
                        await probe.page.close();
                      }
                    },
                  );

          await observe('shell.overlay mount and unmount', async () => {
            const output = workbench.locator('[data-embed-overlay]');
            const toggle = () =>
              frame.evaluate(() => window.__embedGate!.overlay());
            await toggle();
            await output.waitFor();
            await toggle();
            await output.waitFor({ state: 'detached' });
            const lifecycle = await frame.evaluate(() => ({
              mounted: window.__embedGate!.overlayMounts,
              unmounted: window.__embedGate!.overlayUnmounts,
            }));
            expect(lifecycle).toEqual({ mounted: 1, unmounted: 1 });
          });
          await observe(
            'AllRice account settings entry reaches its bound owner',
            async () => {
              await workbench
                .getByRole('button', { name: '设置', exact: true })
                .click();
              const dialog = workbench.getByRole('dialog');
              await dialog
                .getByRole('button', { name: 'AllRice 账号', exact: true })
                .click();
              await page.screenshot({
                path: join(output, 'embed-390-dark-account-entry.png'),
              });
              await dialog
                .getByRole('button', { name: '打开账号设置', exact: true })
                .click();
              await expect
                .poll(() =>
                  frame.evaluate(() => window.__embedGate!.accountCalls),
                )
                .toBe(1);
            },
          );
          const result = {
            browser: browser.version(),
            expanded,
            rows,
            checks,
            pageErrors,
          };
          await writeFile(
            join(output, 'chromium.json'),
            JSON.stringify(result, null, 2) + '\n',
          );
          expect(rows.map(({ mainLeft }) => mainLeft)).toEqual([
            280, 280, 56, 56, 0, 0, 0, 0,
          ]);
          expect(
            rows.map(({ sidebarContentCount }) => sidebarContentCount),
          ).toEqual([1, 1, 1, 1, 0, 0, 0, 0]);
          expect(checks.filter(({ result }) => result !== 'pass')).toEqual([]);
          expect(pageErrors).toEqual([]);
        } finally {
          await browser.close();
        }
      } finally {
        await host.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
