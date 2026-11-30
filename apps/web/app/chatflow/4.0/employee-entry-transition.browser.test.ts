import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import type { chromium as Chromium } from '../../../../worker/node_modules/playwright-core/index.js';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;

suite('4.1 single-document workbench entry', () => {
  it('keeps the waiting dialog centered when the page reserves a scrollbar gutter', async () => {
    const require = createRequire(import.meta.url);
    const { build } = createRequire(require.resolve('tsx'))('esbuild');
    const {
      outputFiles,
    }: {
      outputFiles: { path: string; text: string }[];
    } = await build({
      stdin: {
        contents: `
          import { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { EmployeeEntryTransition } from './employee-entry-transition';
          import { EntryStatus } from './employee-entry-status';
          function Fixture() {
            const [waiting, setWaiting] = useState(false);
            return waiting
              ? <EmployeeEntryTransition><EntryStatus status="starting"
                  settled={false} retry={() => {}} /></EmployeeEntryTransition>
              : <button onClick={() => setWaiting(true)}>打开工作台</button>;
          }
          createRoot(document.getElementById('root')).render(<Fixture />);
        `,
        resolveDir: process.cwd() + '/apps/web/app/chatflow/4.0',
        loader: 'tsx',
      },
      bundle: true,
      platform: 'browser',
      format: 'esm',
      jsx: 'automatic',
      outdir: '/fixture',
      write: false,
      define: { 'process.env.NODE_ENV': '"production"' },
      loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
    });
    const script = outputFiles.find(({ path }) => path.endsWith('.js'))!;
    const styles = outputFiles.find(({ path }) => path.endsWith('.css'))!;
    const { chromium }: { chromium: typeof Chromium } = createRequire(
      new URL('../../../../worker/package.json', import.meta.url),
    )('playwright-core');
    const browser = await chromium.launch({
      executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
      ignoreDefaultArgs: ['--hide-scrollbars'],
    });
    try {
      for (const width of [1440, 390]) {
        const page = await browser.newPage({
          viewport: { width, height: 800 },
        });
        try {
          await page.route('http://entry.test/**', (route) => {
            const path = new URL(route.request().url()).pathname;
            if (path === '/entry.js')
              return route.fulfill({
                contentType: 'text/javascript',
                body: script.text,
              });
            if (path === '/entry.css')
              return route.fulfill({
                contentType: 'text/css',
                body: styles.text,
              });
            return route.fulfill({
              contentType: 'text/html',
              body: `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
                <style>html { scrollbar-gutter: stable; overflow-y: scroll }</style>
                <link rel="stylesheet" href="/entry.css"><div id="root"></div>
                <script type="module" src="/entry.js"></script>`,
            });
          });
          await page.goto('http://entry.test/');
          expect(
            await page
              .locator('html')
              .evaluate((root) => getComputedStyle(root).scrollbarGutter),
          ).toBe('stable');
          await page.getByRole('button', { name: '打开工作台' }).click();
          const dialog = page.getByRole('dialog');
          await dialog.getByText('正在启动工作台', { exact: true }).waitFor();
          const viewport = await dialog.evaluate((element) => {
            const box = element.getBoundingClientRect();
            return {
              gutter: getComputedStyle(document.documentElement)
                .scrollbarGutter,
              left: box.left,
              width: box.width,
            };
          });
          expect(viewport).toEqual({ gutter: 'auto', left: 0, width });
          expect(page.frames()).toHaveLength(1);
        } finally {
          await page.close();
        }
      }
    } finally {
      await browser.close();
    }
  }, 30_000);
});
