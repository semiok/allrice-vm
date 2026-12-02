import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it.skipIf(process.env.ALLRICE_RUN_BROWSER_INTEGRATION !== '1')(
  'opens a native rc.2 two-column menu for the fifth authorized plugin',
  async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import { createRoot } from 'react-dom/client';
          import { IconListPenOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
          import { EmployeePluginShortcuts } from './src/employee-plugin-shortcuts';
          const available = Array.from({ length: 6 }, (_, index) => ({
            id: String(index + 1),
            name: '插件 ' + (index + 1),
            color: 'orange',
            Icon: IconListPenOutlineRegular,
          }));
          createRoot(document.getElementById('dock')).render(
            <EmployeePluginShortcuts
              available={available} isActive={() => false}
              mountLauncher={() => {}}
              onOpen={(plugin) => document.body.dataset.opened = plugin.id}
              openManagement={() => document.body.dataset.opened = 'manage'}
            />
          );
        `,
        resolveDir: fileURLToPath(new URL('../', import.meta.url)),
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      platform: 'browser',
      jsx: 'automatic',
      outdir: '/test-plugin-shortcuts',
      loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
    });
    const browser = await chromium.launch({
      headless: true,
      executablePath:
        process.env.ALLRICE_BROWSER_EXECUTABLE ??
        process.env.ALLRICE_MANAGED_BROWSER_EXECUTABLE,
    });
    try {
      const page = await browser.newPage({
        viewport: { width: 390, height: 680 },
      });
      await page.setContent(
        '<section id="dock" aria-label="应用插件快捷区"></section>',
      );
      await page.addStyleTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.css'))!
          .text,
      });
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js'))!
          .text,
      });
      const dock = page.getByRole('region', { name: '应用插件快捷区' });
      const more = dock.getByRole('button', { name: '更多 2 项' });
      await more.waitFor();
      expect(await dock.getByRole('button', { name: /^插件 / }).count()).toBe(
        4,
      );
      await more.click();
      const menu = page.getByRole('menu');
      const item = (index: number) =>
        menu.getByRole('menuitem', { name: '插件 ' + index, exact: true });
      await item(5).waitFor();
      const first = (await item(1).boundingBox())!;
      const second = (await item(2).boundingBox())!;
      const third = (await item(3).boundingBox())!;
      expect(second.x).toBeGreaterThan(first.x);
      expect(second.y).toBe(first.y);
      expect(third.x).toBe(first.x);
      expect(third.y).toBeGreaterThan(first.y);
      const manage = menu.getByRole('menuitem', { name: '在职业技能中管理' });
      const last = (await item(6).boundingBox())!;
      const footer = (await manage.boundingBox())!;
      expect(footer.y).toBeGreaterThan(last.y);
      expect(footer.width).toBeGreaterThan(first.width);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(390);
      await item(5).click();
      expect(await page.locator('body').getAttribute('data-opened')).toBe('5');
      await more.click();
      await manage.click();
      expect(await page.locator('body').getAttribute('data-opened')).toBe(
        'manage',
      );
      await more.click();
      await item(1).focus();
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      await expect
        .poll(() =>
          more.evaluate((button) => button === document.activeElement),
        )
        .toBe(true);
    } finally {
      await browser.close();
    }
  },
);
