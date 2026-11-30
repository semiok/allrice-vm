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
          import '../../styles/base.css';
          import { createRoot, hydrateRoot } from 'react-dom/client';
          import { renderToString } from 'react-dom/server.browser';
          import { EmployeeAccountOpening, EmployeeEntryTransition } from './employee-entry-transition';
          import { EntryStatus } from './employee-entry-status';
          const root = document.getElementById('root');
          if (location.pathname === '/portal') {
            createRoot(root).render(<EmployeeEntryTransition>
              <EntryStatus status="warming" settled={false} retry={() => {}} />
            </EmployeeEntryTransition>);
          } else {
            const view = <EmployeeAccountOpening href="/chatflow/4.0/account?employeeInstanceId=fixture" />;
            root.innerHTML = renderToString(view);
            window.hydrateEntryFixture = () => { hydrateRoot(root, view); };
          }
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
        try {
          await page.route('http://entry.test/**', (route) => {
            const path = new URL(route.request().url()).pathname;
            if (path === '/chatflow/4.0/account') {
              requests++;
              return route.fulfill({
                contentType: 'text/html; charset=utf-8',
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
              contentType: 'text/html; charset=utf-8',
              body: `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
                <style>::-webkit-scrollbar { width: 15px }</style>
                <link rel="stylesheet" href="/entry.css"><div id="root"></div>
                ${path === '/scrollbar-baseline' ? '' : '<script type="module" src="/entry.js"></script>'}`,
            });
          });
          phase = 'checking the classic scrollbar baseline';
          await page.goto('http://entry.test/scrollbar-baseline');
          expect(
            await page.evaluate(
              () => window.innerWidth - document.documentElement.clientWidth,
            ),
          ).toBe(15);
          for (const stage of ['portal', 'before-hydration']) {
            phase = 'measuring ' + stage;
            await page.goto('http://entry.test/' + stage);
            const heading = page.getByRole('heading', { name: '正在打开对话' });
            await heading.waitFor();
            const viewport = await heading.evaluate((element) => {
              const box = element.getBoundingClientRect();
              return {
                center: box.left + box.width / 2,
                gutter: getComputedStyle(document.documentElement)
                  .scrollbarGutter,
                width: document.documentElement.clientWidth,
              };
            });
            expect(viewport).toEqual({
              center: width / 2,
              gutter: 'auto',
              width,
            });
            expect(page.frames()).toHaveLength(1);
          }
          expect(requests).toBe(0);
          phase = 'opening the returned account document';
          await page.evaluate(() => {
            (
              window as unknown as { hydrateEntryFixture(): void }
            ).hydrateEntryFixture();
          });
          await page.waitForURL(
            (url) => url.pathname === '/chatflow/4.0/account',
          );
          await page.getByRole('heading', { name: '员工工作台' }).waitFor();
          expect(requests).toBe(1);
        } catch (cause) {
          throw new Error(
            `${width}px: ${phase}, url=${page.url()}, requests=${requests}, errors=${errors.join(', ')}`,
            {
              cause,
            },
          );
        } finally {
          await page.close();
        }
      }
    } finally {
      await browser.close();
    }
  }, 30_000);
});
