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
          import { EmployeeAccountOpening } from './employee-entry-transition';
          function Fixture() {
            const [waiting, setWaiting] = useState(false);
            return waiting
              ? <EmployeeAccountOpening href="/chatflow/4.0/account?employeeInstanceId=fixture" />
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
        page.setDefaultTimeout(5_000);
        let phase = 'loading the fixture';
        const errors: string[] = [];
        page.on('pageerror', (error) => errors.push(error.message));
        let requests = 0;
        let releaseAccount!: () => void;
        const accountReady = new Promise<void>((resolve) => {
          releaseAccount = resolve;
        });
        try {
          await page.route('http://entry.test/**', async (route) => {
            const path = new URL(route.request().url()).pathname;
            if (path === '/chatflow/4.0/account') {
              requests++;
              await accountReady;
              return route.fulfill({
                contentType: 'text/html',
                body: '<!doctype html><h1>员工工作台</h1>',
              });
            }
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
          phase = 'waiting for the account request';
          const sent = page.waitForRequest(
            (request) =>
              new URL(request.url()).pathname === '/chatflow/4.0/account',
          );
          await page
            .getByRole('button', { name: '打开工作台' })
            .dispatchEvent('click');
          await sent;
          phase = 'measuring the waiting dialog';
          // Playwright locators wait for pending document navigations. Read
          // the still-visible old document while the account response is held.
          const inspector = await page.context().newCDPSession(page);
          await expect
            .poll(
              async () => {
                const { result } = await inspector.send('Runtime.evaluate', {
                  returnByValue: true,
                  expression: `(() => {
                  const dialog = document.querySelector('[role="dialog"]');
                  if (!dialog) return null;
                  const { left, width } = dialog.getBoundingClientRect();
                  return {
                    title: dialog.querySelector('h1')?.textContent,
                    gutter: getComputedStyle(document.documentElement).scrollbarGutter,
                    left, width, frames: window.frames.length
                  };
                })()`,
                });
                return result.value;
              },
              { timeout: 5_000 },
            )
            .toEqual({
              title: '正在打开对话',
              gutter: 'auto',
              left: 0,
              width,
              frames: 0,
            });
          await inspector.detach();
          phase = 'opening the returned account document';
          releaseAccount();
          await page.getByRole('heading', { name: '员工工作台' }).waitFor();
          expect(requests).toBe(1);
        } catch (cause) {
          throw new Error(
            `${width}px: ${phase}, requests=${requests}, errors=${errors.join(', ')}`,
            {
              cause,
            },
          );
        } finally {
          releaseAccount();
          await page.close();
        }
      }
    } finally {
      await browser.close();
    }
  }, 30_000);
});
