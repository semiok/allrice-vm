import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFailed,
} from 'vitest';
import type {
  Browser,
  ElementHandle,
  Frame,
  JSHandle,
  Page,
} from '../../../worker/node_modules/playwright-core/index.js';
import { createFailureEvidence } from '../../../../scripts/test-failure-evidence.mjs';
import { nativeExcelAssetResponse } from '../../lib/chatflow/native-document-asset';
const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;
const encode = (s: string | Buffer) => Buffer.from(s).toString('base64');
function pdf() {
  const text = 'BT /F1 16 Tf 30 350 Td (Native PDF selectable text) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
  ];
  let result = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(result));
    result += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(result);
  result += `xref\n0 6\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((n) => String(n).padStart(10, '0') + ' 00000 n ')
    .join(
      '\n',
    )}\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return { kind: 'pdf', base64: encode(result) };
}
suite('DSH native document previews', () => {
  let browser: Browser, server: Server, origin: string;
  const excelTransfers: { encoding: string | null; bytes: number }[] = [];
  const require = createRequire(import.meta.url);
  beforeAll(async () => {
    const { build } = createRequire(require.resolve('tsx'))('esbuild');
    const built = await build({
      absWorkingDir: process.cwd(),
      entryPoints: ['apps/web/test/native-document-page.tsx'],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      write: false,
      outdir: '/unused-preview',
      jsx: 'automatic',
      loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
      define: { 'process.env.NODE_ENV': '"development"', 'process.env': '{}' },
    });
    const js = built.outputFiles.find((f: { path: string }) =>
      f.path.endsWith('.js'),
    ).contents;
    const css = built.outputFiles.find((f: { path: string }) =>
      f.path.endsWith('.css'),
    ).contents;
    const chunks = await Promise.all(
      ['pdf', 'excel'].map((name) =>
        readFile(
          `apps/web/node_modules/@deepseek-ai/dsh-client-ui-sidebar-documentpreview/lib/client.${name}.js`,
        ),
      ),
    );
    server = createServer((request, response) => {
      const path = new URL(request.url!, 'http://localhost').pathname;
      if (path === '/csv-download-fixture.html') {
        response.setHeader('content-type', 'text/html; charset=utf-8');
        // Keep the Blob URL alive until this fixture's page closes. A click
        // returning does not prove that the browser has consumed the URL.
        response.end(
          `<button>下载差异 CSV</button><script>document.querySelector('button').addEventListener('click', () => { const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['id,amount\\n002,55.00\\n'],{type:'text/csv'}));a.download='diff.csv';a.click() });try { parent.previewEscaped=true } catch {}</script>`,
        );
        return;
      }
      if (path === '/api/dsh-ui/excel') {
        void nativeExcelAssetResponse(
          new Request('http://fixture' + request.url, {
            headers: {
              'accept-encoding': String(
                request.headers['accept-encoding'] ?? '',
              ),
            },
          }),
        )
          .then(async (result) => {
            response.writeHead(
              result.status,
              Object.fromEntries(result.headers),
            );
            const bytes = Buffer.from(await result.arrayBuffer());
            excelTransfers.push({
              encoding: result.headers.get('content-encoding'),
              bytes: bytes.length,
            });
            response.end(bytes);
          })
          .catch(() => {
            response.statusCode = 500;
            response.end();
          });
        return;
      }
      response.setHeader(
        'content-type',
        path.endsWith('.css')
          ? 'text/css'
          : path === '/app.js' || path.startsWith('/api/dsh-ui/')
            ? 'text/javascript'
            : 'text/html',
      );
      response.end(
        path === '/app.js'
          ? js
          : path === '/app.css'
            ? css
            : path === '/api/dsh-ui/pdf'
              ? chunks[0]
              : path === '/api/dsh-ui/excel'
                ? chunks[1]
                : '<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body style="margin:0"><div id="root"></div><script src="/app.js"></script></body></html>',
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string')
      throw Error('missing listener');
    origin = `http://127.0.0.1:${address.port}`;
    const { chromium } = createRequire(resolve('apps/worker/package.json'))(
      'playwright-core',
    );
    const executablePath =
      process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
      (process.platform === 'darwin'
        ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
        : undefined);
    browser = await chromium.launch({
      headless: true,
      // Let Playwright choose its installed headless shell on Linux, as the
      // project gateway browser tests do. executablePath() forces full Chrome.
      ...(executablePath ? { executablePath } : {}),
    });
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    server?.closeAllConnections();
    if (server) await new Promise<void>((done) => server.close(() => done()));
  }, 30_000);
  async function mount(
    items: unknown[],
    width = 1200,
    observe?: (page: Page) => void | Promise<void>,
  ) {
    const page = await browser.newPage({ viewport: { width, height: 820 } });
    await observe?.(page);
    const errors: string[] = [];
    page.on('pageerror', (error) => {
      errors.push(error.message);
      console.error('Native document browser error:', error.message);
    });
    await page.goto(origin);
    await page.waitForFunction(
      () => typeof Reflect.get(window, 'setPreviewItems') === 'function',
    );
    await page.evaluate(() => {
      const seen = new Set<string>();
      Reflect.set(window, 'observedParsingFeedback', seen);
      new MutationObserver(() => {
        for (const node of document.querySelectorAll(
          '[class*="zoomPreview"] [data-document-loading], [class*="nativeContent"] [data-document-loading]',
        )) {
          const name = node
            .closest('section[aria-label]')
            ?.getAttribute('aria-label');
          if (name && node.getAttribute('aria-label')) seen.add(name);
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
    await page.evaluate(
      (values) => Reflect.get(window, 'setPreviewItems')(values),
      items,
    );
    return { page, errors };
  }
  async function loadedImage(page: Page) {
    await expect
      .poll(
        () =>
          page
            .locator('img')
            .evaluateAll(
              (imgs) =>
                imgs.length > 0 &&
                imgs.every(
                  (img) =>
                    (img as HTMLImageElement).complete &&
                    (img as HTMLImageElement).naturalWidth > 0,
                ),
            ),
        { timeout: 15_000 },
      )
      .toBe(true);
  }
  for (const width of [1440, 390])
    for (const theme of ['light', 'dark'] as const) {
      it(`retries the published PDF and Excel chunks with native controls at ${width}/${theme}`, async () => {
        const attempts = { pdf: 0, excel: 0 };
        let releaseFailedChunks!: () => void;
        const failedChunks = new Promise<void>((release) => {
          releaseFailedChunks = release;
        });
        const { page, errors } = await mount(
          [
            { name: 'recovery.pdf', preview: pdf() },
            {
              name: 'recovery.csv',
              preview: {
                kind: 'spreadsheet',
                format: 'csv',
                base64: encode('Name,Count\nApple,1\n'),
              },
            },
          ],
          width,
          async (page) => {
            await page.addInitScript((dark) => {
              document.addEventListener('DOMContentLoaded', () => {
                document.documentElement.dataset.theme = dark
                  ? 'dark'
                  : 'light';
                document.body.toggleAttribute('data-ds-dark-theme', dark);
                document.body.style.colorScheme = dark ? 'dark' : 'light';
              });
            }, theme === 'dark');
            await page.route('**/api/dsh-ui/*?*', (route) => {
              const name = new URL(route.request().url()).pathname
                .split('/')
                .at(-1);
              if (name !== 'pdf' && name !== 'excel') return route.continue();
              return ++attempts[name] === 1
                ? failedChunks.then(() => route.fulfill({ status: 503 }))
                : route.continue();
            });
          },
        );
        try {
          const loading = page.locator('[data-document-preview-loading]');
          await loading
            .getByRole('status', { name: '正在加载 PDF 预览…' })
            .waitFor();
          await loading
            .getByRole('status', { name: '文档渲染中...' })
            .waitFor();
          releaseFailedChunks();
          const retry = (name: string) =>
            page
              .getByRole('alert')
              .filter({ hasText: name })
              .getByRole('button', { name: '重新加载', exact: true });
          const pdfRetry = retry('原生组件加载失败');
          const excelRetry = retry('表格预览组件加载失败');
          await Promise.all([pdfRetry.waitFor(), excelRetry.waitFor()]);
          for (const button of [pdfRetry, excelRetry]) {
            expect(
              await button.evaluate(
                (node) => node.getBoundingClientRect().height,
              ),
            ).toBe(28);
          }
          const output = resolve(
            process.env.ALLRICE_PANEL_DATA_ARTIFACT_DIR ??
              '.local/dsh-ui-native-documents',
          );
          await mkdir(output, { recursive: true });
          await page.screenshot({
            path: join(output, `${width}-${theme}-native-chunk-retry.png`),
          });
          await pdfRetry.click();
          await excelRetry.click();
          await page
            .getByText('Native PDF selectable text', { exact: true })
            .waitFor();
          await page
            .locator('[data-excel-preview] .fortune-sheet-container')
            .waitFor();
          expect(attempts).toEqual({ pdf: 2, excel: 2 });
          expect(errors).toEqual([]);
        } finally {
          releaseFailedChunks();
          await page.close();
        }
      });
    }

  it('keeps missing fonts in the native toolbar notice without blocking the PDF', async () => {
    const { page, errors } = await mount(
      [
        {
          name: '中文文档.docx',
          preview: {
            ...pdf(),
            converted: true,
            missingFonts: ['Microsoft YaHei'],
          },
        },
      ],
      390,
    );
    try {
      await page
        .getByText('Native PDF selectable text', { exact: true })
        .waitFor({ timeout: 30000 });
      expect(await page.getByRole('dialog').count()).toBe(0);
      const warning = page.getByRole('button', {
        name: '缺失 1 种字体，点击查看',
      });
      expect(
        (await warning.locator('svg').boundingBox())!.width,
      ).toBeGreaterThanOrEqual(14);
      await warning.click();
      const dialog = page.getByRole('dialog', { name: '缺失的字体' });
      await dialog.waitFor();
      expect(await dialog.innerText()).toContain('文字和排版可能与原文档不同');
      expect(await dialog.innerText()).toContain('Microsoft YaHei');
      const box = await dialog.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
      await page.keyboard.press('Escape');
      expect(await dialog.count()).toBe(0);
      expect(await warning.evaluate((e) => e === document.activeElement)).toBe(
        true,
      );
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
  it('keeps native PDF text selectable while blank overflow can be dragged', async () => {
    const { page, errors } = await mount([
      { name: 'selection.pdf', preview: pdf() },
    ]);
    try {
      await page.setViewportSize({ width: 900, height: 320 });
      const text = page.getByText('Native PDF selectable text', {
        exact: true,
      });
      await text.waitFor();
      const inner = page.locator('[data-document-zoom-scrollport]');
      await expect
        .poll(() =>
          inner.evaluate((node) => node.scrollHeight - node.clientHeight),
        )
        .toBeGreaterThan(100);
      const box = (await text.boundingBox())!;
      await page.mouse.move(box.x + 1, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, {
        steps: 8,
      });
      await page.mouse.up();
      await expect
        .poll(() => page.evaluate(() => getSelection()?.toString()))
        .toContain('PDF selectable');
      expect(await inner.evaluate((node) => node.scrollTop)).toBe(0);
      const viewport = (await inner.boundingBox())!;
      const canvas = (await page.locator('canvas').first().boundingBox())!;
      const x = Math.min(
        viewport.x + viewport.width - 30,
        canvas.x + canvas.width - 30,
      );
      const y = viewport.y + Math.min(180, viewport.height - 30);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y - 60, { steps: 6 });
      await page.mouse.up();
      await expect
        .poll(() => inner.evaluate((node) => node.scrollTop))
        .toBeGreaterThan(0);
      const stopped = await inner.evaluate((node) => node.scrollTop);
      await page.mouse.move(x, y);
      expect(await inner.evaluate((node) => node.scrollTop)).toBe(stopped);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30_000);

  it('opens native Excel and PDF concurrently without cross-registering chunks', async () => {
    const ExcelJS = createRequire(resolve('apps/worker/package.json'))(
      'exceljs',
    );
    const book = new ExcelJS.Workbook();
    book.addWorksheet('销售明细').addRows([
      ['名称', '金额'],
      ['验收数据', 123],
    ]);
    book.addWorksheet('汇总').addRows([['合计', 123]]);
    const { page, errors } = await mount([
      { name: 'report.pdf', preview: pdf() },
      {
        name: 'report.xlsx',
        preview: {
          kind: 'spreadsheet',
          format: 'xlsx',
          base64: encode(Buffer.from(await book.xlsx.writeBuffer())),
        },
      },
    ]);
    try {
      await page
        .getByText('Native PDF selectable text', { exact: true })
        .waitFor({ timeout: 30_000 });
      await page
        .getByText('销售明细', { exact: true })
        .waitFor({ timeout: 30_000 });
      await page.getByText('汇总', { exact: true }).click();
      expect(await page.locator('[data-excel-preview]').count()).toBe(1);
      // Observe the real native bodies after their chunks have loaded. The
      // wrapper's earlier download placeholder cannot satisfy this assertion.
      expect(
        await page.evaluate(() => [
          ...Reflect.get(window, 'observedParsingFeedback'),
        ]),
      ).toEqual(expect.arrayContaining(['report.pdf', 'report.xlsx']));
      expect(excelTransfers.at(-1)?.encoding).toBe('br');
      expect(excelTransfers.at(-1)?.bytes).toBeLessThan(2_000_000);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);
  it.each(['gif', 'svg'])(
    'previews %s in the native image context on mobile',
    async (format) => {
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120" onload="parent.previewEscaped=true"><rect width="240" height="120" fill="blue"/><script>parent.previewEscaped=true</script></svg>';
      const { page, errors } = await mount(
        [
          {
            name: `image.${format}`,
            preview: {
              kind: 'image',
              mediaType: format === 'svg' ? 'image/svg+xml' : 'image/gif',
              base64:
                format === 'svg'
                  ? encode(svg)
                  : 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
            },
          },
        ],
        390,
      );
      try {
        await loadedImage(page);
        expect(
          await page.evaluate(() => Reflect.get(window, 'previewEscaped')),
        ).toBeUndefined();
        expect(await page.locator('[data-document-zoom-mode]').count()).toBe(1);
        const scrollport = (await page
          .locator('[data-document-zoom-scrollport]')
          .elementHandle())!;
        expect(await scrollport.evaluate((node) => node.style.height)).toBe(
          'round(down, 100%, 1px)',
        );
        await page.evaluate(() => Reflect.get(window, 'setPreviewItems')([]));
        await expect
          .poll(() => scrollport.evaluate((node) => node.isConnected))
          .toBe(false);
        await expect
          .poll(() => scrollport.evaluate((node) => node.style.height))
          .toBe('');
        expect(
          await scrollport.evaluate((node) =>
            node.style.getPropertyPriority('height'),
          ),
        ).toBe('');
        await scrollport.dispose();
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    },
  );
  it.each([1440, 390])(
    'renders a stored tool search response and its exact source text at %ipx',
    async (width) => {
      const objectId = '00000000-0000-4000-8000-000000000110';
      const name = `tool-result-web-search-${objectId}.txt`;
      const text = JSON.stringify({
        provider: 'fixture',
        query: '官方公告',
        output:
          '[查看官方公告](https://example.com/news)\n\n已经发布的公告摘录。\n\nRevenue $100 and price $25.',
      });
      const item = {
        name,
        preview: { kind: 'text', mediaType: 'text/plain', text },
        toolResult: true,
      };
      const { page, errors } = await mount([item], width);
      try {
        const body = page.getByRole('region', {
          name: '文件正文',
          exact: true,
        });
        await body.getByText('已经发布的公告摘录。', { exact: true }).waitFor();
        expect(
          await body
            .getByRole('link', { name: '查看官方公告', exact: true })
            .getAttribute('href'),
        ).toBe('https://example.com/news');
        expect(await body.getByText(/"provider"/).count()).toBe(0);
        await body
          .getByText('Revenue $100 and price $25.', { exact: true })
          .waitFor();
        expect(await body.locator('.katex').count()).toBe(0);
        await page.evaluate(
          (value) =>
            Reflect.get(
              window,
              'setPreviewItems',
            )([{ ...value, source: true }]),
          item,
        );
        const source = page.getByRole('region', {
          name: '源文本',
          exact: true,
        });
        await expect
          .poll(() => source.innerText())
          .toContain('"provider": "fixture"');
        expect(await source.innerText()).toContain(
          'Revenue $100 and price $25.',
        );
        expect(
          await page
            .getByRole('link', { name: '下载', exact: true })
            .getAttribute('href'),
        ).toContain(objectId);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    },
  );
  it('uses native static HTML sanitization and an opaque iframe for interaction', async () => {
    let stage = 'mount',
      cleanupStage = 'not-started',
      lastReadyState: string | undefined;
    const observedPage: { current?: Page } = {};
    const events: unknown[] = [],
      snapshots: unknown[] = [];
    const frameIds = new Map<Frame, number>();
    let dropped = 0,
      priorDocument: JSHandle<Document> | null = null;
    let priorButton: ElementHandle<HTMLElement | SVGElement> | null = null;
    const record = (event: string, detail: unknown) => {
      if (events.length < 32) events.push({ at: Date.now(), event, detail });
      else dropped++;
    };
    const frameId = (frame: Frame) => {
      if (!frameIds.has(frame)) frameIds.set(frame, frameIds.size + 1);
      return frameIds.get(frame);
    };
    const observe = async <T>(phase: string, read: Promise<T> | undefined) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          read,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(Error('Observation exceeded 2000ms')),
              2000,
            );
          }),
        ]);
      } catch (error) {
        snapshots.push({ phase, readError: String(error) });
      } finally {
        clearTimeout(timer);
      }
    };
    const inspect = async (phase: string, failure = false) => {
      try {
        const iframe = await observedPage.current
          ?.locator('section[aria-label="interactive.html"] iframe')
          .elementHandle();
        const frame = await iframe?.contentFrame();
        if (!frame) return { phase, frame: null };
        const value = await frame.evaluate(
          ({ priorDocument, priorButton, failure }) => {
            const button = document.querySelector('button');
            const rect = button?.getBoundingClientRect();
            return {
              html: document.documentElement.outerHTML,
              url: document.URL,
              readyState: document.readyState,
              sameDocument: priorDocument === document,
              sameButton: priorButton === button,
              connected: priorButton?.isConnected,
              heading: document.querySelector('h1')?.textContent,
              button: button?.outerHTML,
              handler: failure ? typeof button?.onclick : undefined,
              events: Reflect.get(document, 'htmlClickEvidence'),
              viewport: {
                width: innerWidth,
                height: innerHeight,
                scrollX,
                scrollY,
              },
              buttonRect: rect?.toJSON(),
              buttonCenterHit: rect
                ? document
                    .elementFromPoint(
                      rect.x + rect.width / 2,
                      rect.y + rect.height / 2,
                    )
                    ?.outerHTML.slice(0, 500)
                : null,
            };
          },
          { priorDocument, priorButton, failure },
        );
        const buttonBox = await priorButton?.boundingBox();
        const host = await observedPage.current?.evaluate((buttonBox) => {
          const iframe = document.querySelector(
            'section[aria-label="interactive.html"] iframe',
          );
          const bounds = (node: Element | null | undefined) => {
            if (!node) return null;
            const style = getComputedStyle(node);
            return {
              rect: node.getBoundingClientRect().toJSON(),
              client: [node.clientWidth, node.clientHeight],
              scroll: [
                node.scrollWidth,
                node.scrollHeight,
                node.scrollLeft,
                node.scrollTop,
              ],
              display: style.display,
              visibility: style.visibility,
              pointerEvents: style.pointerEvents,
              transform: style.transform,
              inert: !!node.closest('[inert]'),
            };
          };
          return {
            iframe: bounds(iframe),
            section: bounds(iframe?.closest('section')),
            viewport: { width: innerWidth, height: innerHeight },
            focused: document.hasFocus(),
            visibility: document.visibilityState,
            buttonCenterHit: buttonBox
              ? document
                  .elementFromPoint(
                    buttonBox.x + buttonBox.width / 2,
                    buttonBox.y + buttonBox.height / 2,
                  )
                  ?.outerHTML.slice(0, 500)
              : null,
            events: Reflect.get(document, 'htmlRootClickEvidence'),
          };
        }, buttonBox);
        const { html, ...detail } = value;
        return {
          phase,
          frame: frameId(frame),
          ...detail,
          buttonBox,
          host,
          sandbox: await iframe?.getAttribute('sandbox'),
          htmlBytes: Buffer.byteLength(html),
          htmlSHA256: createHash('sha256').update(html).digest('hex'),
        };
      } catch (error) {
        return { phase, readError: String(error) };
      }
    };
    const snapshot = async (phase: string, failure = false) => {
      const value = await observe(phase, inspect(phase, failure));
      if (value) snapshots.push(value);
    };
    const evidence = createFailureEvidence({
      file: import.meta.url,
      test: 'native static HTML sanitization and opaque iframe interaction',
      collect: async () => {
        await snapshot('failure', true);
        return {
          stage,
          cleanupStage,
          lastReadyState,
          events,
          dropped,
          snapshots,
        };
      },
    });
    const capture = (errors: unknown) => {
      evidence.mark('cached-html-observations', {
        stage,
        cleanupStage,
        lastReadyState,
        events,
        dropped,
        snapshots,
      });
      return evidence.capture(errors);
    };
    onTestFailed(async ({ task }) => {
      console.error('Native HTML failure stage', {
        stage,
        cleanupStage,
        lastReadyState,
        frames: observedPage.current?.frames().map((frame) => frame.url()),
      });
      await capture(task.result?.errors);
    });
    const html =
      "<h1>原生网页预览</h1><button onclick=\"document.querySelector('h1').textContent='交互成功'\">点击测试</button><script>try { parent.previewEscaped=true } catch {}</script>";
    const { page, errors } = await mount(
      [
        {
          name: 'static.html',
          preview: { kind: 'html', base64: encode(html) },
        },
        {
          name: 'interactive.html',
          preview: { kind: 'html', base64: encode(html) },
          interactive: true,
        },
      ],
      1200,
      (page) => {
        observedPage.current = page;
        const recordFrame = (event: string) => (frame: Frame) =>
          record(event, { frame: frameId(frame), url: frame.url() });
        page.on('frameattached', recordFrame('frameattached'));
        page.on('framenavigated', recordFrame('framenavigated'));
        page.on('framedetached', recordFrame('framedetached'));
        page.on('console', (message) => {
          if (['error', 'warning'].includes(message.type()))
            record('console', {
              type: message.type(),
              text: message.text().slice(0, 1000),
            });
        });
        page.on('pageerror', (error) => record('pageerror', error.message));
      },
    );
    observedPage.current = page;
    try {
      stage = 'static-heading';
      await page
        .frameLocator('section[aria-label="static.html"] iframe')
        .getByRole('heading')
        .waitFor();
      // The packed frame replaces its document; wait until loading finishes before clicking.
      stage = 'interactive-ready';
      await expect
        .poll(
          () =>
            page
              .frameLocator('section[aria-label="interactive.html"] iframe')
              .locator('body')
              .evaluate((node) => node.ownerDocument.readyState)
              .then((value) => (lastReadyState = value)),
          { timeout: 5000 },
        )
        .toBe('complete');
      stage = 'interactive-click';
      const interactiveButton = page
        .frameLocator('section[aria-label="interactive.html"] iframe')
        .getByRole('button');
      priorButton =
        (await observe('button-handle', interactiveButton.elementHandle())) ??
        null;
      const documentRead = priorButton?.evaluateHandle(
        (node) => node.ownerDocument,
      );
      priorDocument = (await observe('owner-document', documentRead)) ?? null;
      const listeners = priorButton?.evaluate((button) => {
        const doc = button.ownerDocument,
          events: unknown[] = [];
        Reflect.set(doc, 'htmlClickEvidence', events);
        const record = (event: Event, phase: string) => {
          if (events.length >= 16) return;
          const target = event.target;
          events.push({
            type: event.type,
            phase,
            trusted: event.isTrusted,
            target:
              target instanceof Element ? target.outerHTML.slice(0, 600) : null,
            heading: doc.querySelector('h1')?.textContent,
            url: doc.URL,
          });
        };
        for (const type of [
          'pointerdown',
          'pointerup',
          'click',
          'securitypolicyviolation',
        ])
          doc.addEventListener(type, (event) => record(event, 'capture'), {
            capture: true,
            passive: true,
          });
        doc.addEventListener('click', (event) => record(event, 'bubble'), {
          passive: true,
        });
      });
      await observe('event-listeners', listeners);
      void observe(
        'root-event-listeners',
        page.evaluate(() => {
          const events: unknown[] = [];
          Reflect.set(document, 'htmlRootClickEvidence', events);
          for (const type of ['pointerdown', 'pointerup', 'click'])
            document.addEventListener(
              type,
              (event) => {
                if (!event.isTrusted || events.length >= 16) return;
                events.push({
                  type: event.type,
                  trusted: event.isTrusted,
                  point:
                    event instanceof MouseEvent
                      ? [event.clientX, event.clientY]
                      : null,
                  target:
                    event.target instanceof Element
                      ? event.target.outerHTML.slice(0, 500)
                      : null,
                  path: event
                    .composedPath()
                    .slice(0, 5)
                    .map((node) =>
                      node instanceof Element ? node.tagName : null,
                    ),
                  focused: document.hasFocus(),
                  visibility: document.visibilityState,
                });
              },
              { capture: true, passive: true },
            );
        }),
      );
      // A blob frame can report complete before Chromium routes pointer input
      // into it. Verify that the actual pointer reaches its button first.
      stage = 'interactive-pointer-ready';
      await expect
        .poll(
          async () => {
            await page.mouse.move(0, 0);
            await interactiveButton.hover({ timeout: 1000 });
            return interactiveButton.evaluate((node) => node.matches(':hover'));
          },
          { timeout: 5000 },
        )
        .toBe(true);
      await snapshot('before-click');
      stage = 'interactive-click';
      await interactiveButton.click();
      await snapshot('after-click');
      stage = 'interactive-heading';
      await page
        .frameLocator('section[aria-label="interactive.html"] iframe')
        .getByRole('heading', { name: '交互成功' })
        .waitFor();
      stage = 'sanitization-assertions';
      expect(
        await page
          .frameLocator('section[aria-label="static.html"] iframe')
          .locator('script')
          .count(),
      ).toBe(0);
      expect(
        await page.evaluate(() => Reflect.get(window, 'previewEscaped')),
      ).toBeUndefined();
      expect(errors).toEqual([]);
      stage = 'complete';
    } catch (error) {
      await capture([error]);
      throw error;
    } finally {
      cleanupStage = 'page-close';
      await page.close();
      cleanupStage = 'complete';
    }
  }, 30_000);
  it('allows a private project to export CSV while keeping its parent origin isolated', async () => {
    const { page, errors } = await mount([
      {
        name: 'CSV project',
        preview: { kind: 'html', base64: encode('unused') },
        liveSrc: `http://rice-preview-download.localhost:${new URL(origin).port}/csv-download-fixture.html`,
      },
    ]);
    const diagnostics: string[] = [];
    let clickCompleted = false;
    page.on('console', (message) => {
      if (
        diagnostics.length < 30 &&
        (message.type() === 'warning' || message.type() === 'error')
      ) {
        diagnostics.push(`${message.type()}: ${message.text()}`);
      }
    });
    page.on('requestfailed', (request) => {
      if (diagnostics.length < 30) {
        diagnostics.push(
          `request failed: ${request.url()} ${request.failure()?.errorText}`,
        );
      }
    });
    try {
      const frame = page.frameLocator('iframe[data-project-service-preview]');
      await expect
        .poll(
          () =>
            frame
              .locator('body')
              .evaluate((node) => node.ownerDocument.readyState),
          { timeout: 5000 },
        )
        .toBe('complete');
      await frame
        .getByRole('button', { name: '下载差异 CSV', exact: true })
        .waitFor({ timeout: 5000 });
      const [downloaded] = await Promise.all([
        page.waitForEvent('download', { timeout: 10000 }),
        frame
          .getByRole('button', { name: '下载差异 CSV', exact: true })
          .click()
          .then(() => {
            clickCompleted = true;
          }),
      ]);
      expect(await downloaded.failure()).toBeNull();
      expect(downloaded.suggestedFilename()).toBe('diff.csv');
      const path = await downloaded.path();
      expect(path).toBeTruthy();
      expect(await readFile(path!, 'utf8')).toBe('id,amount\n002,55.00\n');
      expect(
        await page.evaluate(() => Reflect.get(window, 'previewEscaped')),
      ).toBeUndefined();
      expect(errors).toEqual([]);
    } catch (error) {
      console.error('Private project download diagnostics:', {
        platform: process.platform,
        browserVersion: browser.version(),
        executableOverride: process.env.ALLRICE_TEST_CHROME_EXECUTABLE,
        clickCompleted,
        diagnostics,
        frames: page.frames().map((frame) => frame.url()),
        sandbox: await page
          .locator('iframe[data-project-service-preview]')
          .getAttribute('sandbox', { timeout: 1000 })
          .catch(() => null),
      });
      throw error;
    } finally {
      await page.close();
    }
  }, 30_000);
  it('replaces text pages and reads backwards under StrictMode without accumulating lines', async () => {
    const { page, errors } = await mount([
      {
        name: 'large.txt',
        pageUrl: '/preview?workspaceId=fixture',
        preview: {
          kind: 'text',
          text: 'line 1\nline 2',
          mediaType: 'text/plain',
          offset: 1,
          lines: 2,
          eof: false,
        },
      },
    ]);
    try {
      await page.route('**/preview?**', async (route) => {
        const query = new URL(route.request().url()).searchParams;
        const offset = Number(query.get('offset'));
        expect([1, 3]).toContain(offset);
        await route.fulfill({
          json: {
            kind: 'text',
            text: offset === 3 ? 'line 3\nline 4' : 'line 1\nline 2',
            mediaType: 'text/plain',
            offset,
            lines: 2,
            eof: offset === 3,
          },
        });
      });
      await page.getByRole('button', { name: '下一页' }).click();
      await page.getByText('line 4', { exact: false }).waitFor();
      expect(await page.locator('code').textContent()).toContain(
        'line 3\nline 4',
      );
      expect(await page.locator('code').textContent()).not.toContain('line 1');
      expect(
        await page.getByRole('button', { name: '下一页' }).isDisabled(),
      ).toBe(true);
      await page.getByRole('button', { name: '上一页' }).click();
      await expect
        .poll(() => page.locator('code').textContent())
        .toContain('line 1\nline 2');
      expect(await page.locator('code').textContent()).not.toContain('line 3');
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30_000);
  it('keeps the current page on read failure and discards a late response after file replacement', async () => {
    const item = {
      name: 'large.txt',
      pageUrl: '/preview?version=old',
      preview: {
        kind: 'text',
        text: 'original page',
        mediaType: 'text/plain',
        offset: 1,
        lines: 1,
        eof: false,
      },
    };
    const { page, errors } = await mount([item]);
    let fail = true,
      requested = false;
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    try {
      await page.route('**/preview?**', async (route) => {
        if (fail) return route.fulfill({ status: 503, json: {} });
        requested = true;
        await gate;
        await route
          .fulfill({
            json: {
              kind: 'text',
              text: 'obsolete response',
              mediaType: 'text/plain',
              offset: 2,
              lines: 1,
              eof: true,
            },
          })
          .catch(() => {});
      });
      await page.getByRole('button', { name: '下一页' }).click();
      await page.getByRole('alert').waitFor();
      expect(await page.locator('code').textContent()).toContain(
        'original page',
      );
      fail = false;
      await page.getByRole('button', { name: '下一页' }).click();
      await expect.poll(() => requested).toBe(true);
      await page.evaluate(
        (item) =>
          Reflect.get(
            window,
            'setPreviewItems',
          )([
            {
              ...item,
              pageUrl: '/preview?version=new',
              preview: {
                kind: 'text',
                text: 'replacement file',
                mediaType: 'text/plain',
              },
            },
          ]),
        item,
      );
      release();
      await expect
        .poll(() => page.locator('code').textContent())
        .toContain('replacement file');
      expect(await page.getByRole('alert').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      release();
      await page.close();
    }
  }, 30_000);

  it.each([true, false])(
    'bounds large JSON after formatting (formatted=%s) and preserves the page when hidden',
    async (formatted) => {
      const text = JSON.stringify(
        Array.from({ length: 5000 }, (_, i) => ({
          index: i,
          value: '合成数据',
        })),
        null,
        formatted ? 2 : undefined,
      );
      const item = {
        name: 'large.json',
        preview: { kind: 'text', text, mediaType: 'application/json' },
      };
      const { page, errors } = await mount([item]);
      try {
        await page.getByRole('navigation', { name: '文本分页' }).waitFor();
        const code = page.locator('code');
        const first = await code.textContent();
        expect(first!.length).toBeLessThan(16_001);
        expect(await code.locator('*').count()).toBeLessThan(2500);
        await page.getByRole('button', { name: '下一页' }).click();
        const second = await code.textContent();
        expect(second).not.toBe(first);
        await page.evaluate(
          (item) =>
            Reflect.get(
              window,
              'setPreviewItems',
            )([{ ...item, active: false }]),
          item,
        );
        await expect.poll(() => code.count()).toBe(0);
        await page.evaluate(
          (item) =>
            Reflect.get(window, 'setPreviewItems')([{ ...item, active: true }]),
          item,
        );
        await expect.poll(() => code.textContent()).toBe(second);
        await page.getByRole('button', { name: '上一页' }).click();
        expect(await code.textContent()).toBe(first);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    },
    30_000,
  );
  it.each(['csv', 'tsv'])(
    'opens quoted %s data as a spreadsheet',
    async (format) => {
      const separator = format === 'csv' ? ',' : '\t';
      const { page, errors } = await mount([
        {
          name: `data.${format}`,
          preview: {
            kind: 'spreadsheet',
            format,
            base64: encode(
              `名称${separator}值\n"两行\n文字"${separator}00123\n公式${separator}=1+1`,
            ),
          },
        },
      ]);
      try {
        await page.locator('[data-excel-preview]').waitFor({ timeout: 30_000 });
        expect(
          await page
            .getByText('无法打开此表格。请检查文件格式、内容或密码保护。', {
              exact: true,
            })
            .count(),
        ).toBe(0);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    },
    45_000,
  );
});
