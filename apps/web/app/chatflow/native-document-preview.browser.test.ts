import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  OfficeRenderResponseSchema,
  WorkbenchDeliverableSchema,
} from '@allrice/contracts';
import { officePreview } from '@allrice/office-runtime';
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
function pixelGeometry(expected: object): object;
function pixelGeometry(expected: unknown): unknown;
function pixelGeometry(expected: unknown): unknown {
  if (typeof expected === 'number') {
    return {
      expectedPx: expected,
      asymmetricMatch: (actual: unknown) =>
        typeof actual === 'number' && Math.abs(actual - expected) <= 0.5,
    };
  }
  if (Array.isArray(expected)) return expected.map(pixelGeometry);
  if (expected !== null && typeof expected === 'object') {
    return Object.fromEntries(
      Object.entries(expected).map(([key, value]) => [
        key,
        pixelGeometry(value),
      ]),
    );
  }
  return expected;
}

const encode = (s: string | Buffer) => Buffer.from(s).toString('base64');
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

function pdf(pageCount = 1, landscape = false) {
  const text = `BT /F1 16 Tf 30 ${landscape ? 180 : 350} Td (Native PDF selectable text) Tj ET`;
  const mediaBox = landscape ? '480 210' : '300 400';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${Array.from({ length: pageCount }, (_, page) => `${page ? 4 + page * 2 : 3} 0 R`).join(' ')}] /Count ${pageCount} >>`,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${mediaBox}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
  ];
  for (let page = 1; page < pageCount; page++)
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${mediaBox}] /Resources << /Font << /F1 4 0 R >> >> /Contents ${5 + page * 2} 0 R >>`,
      `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    );
  let result = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(result));
    result += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(result);
  result += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((n) => String(n).padStart(10, '0') + ' 00000 n ')
    .join(
      '\n',
    )}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return { kind: 'pdf', base64: encode(result) };
}
suite('DSH native document previews', () => {
  let browser: Browser, server: Server, origin: string;
  const excelTransfers: { encoding: string | null; bytes: number }[] = [];
  beforeAll(async () => {
    const { build } =
      await import('../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture');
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
    )!.contents;
    const css = built.outputFiles.find((f: { path: string }) =>
      f.path.endsWith('.css'),
    )!.contents;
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
  function deliveryFile(name: string, mediaType: string) {
    return WorkbenchDeliverableSchema.parse({
      objectId: '00000000-0000-4000-8000-000000009691',
      workspaceId: '00000000-0000-4000-8000-000000000004',
      fileName: name,
      mediaType,
      checksum: 'sha256:' + 'a'.repeat(64),
      sizeBytes: 1024,
      createdAt: '2026-12-01T00:00:00.000Z',
      ownedByMe: true,
      canMaintain: true,
      revision: 1,
      sharing: { scope: 'personal', departmentIds: [], departmentNames: [] },
      category: 'upload',
      sessionIds: [],
      artifact: null,
      isReference: false,
      reference: null,
      origin: 'user-upload',
      sources: [],
      favorite: false,
    });
  }
  function mountDelivery(
    name: string,
    width: number,
    mediaType: string,
    fixturePreview: (page: Page) => Promise<unknown>,
    theme: 'light' | 'dark' = 'light',
  ) {
    const file = deliveryFile(name, mediaType);
    return mount([{ name, deliverable: file }], width, async (page) => {
      if (theme === 'dark')
        await page.addInitScript(() => {
          document.addEventListener('DOMContentLoaded', () => {
            document.documentElement.dataset.theme = 'dark';
            document.body.toggleAttribute('data-ds-dark-theme', true);
            document.body.style.colorScheme = 'dark';
          });
        });
      const preview = await fixturePreview(page);
      await page.route(`**/api/v1/files/${file.objectId}/preview?**`, (route) =>
        route.fulfill({ json: preview }),
      );
    });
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

  const deliveryFormats = [
    ['md', 'text/markdown'],
    [
      'docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ],
    [
      'pptx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ],
    ['pdf', 'application/pdf'],
    [
      'xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ],
    ['png', 'image/png'],
  ] as const;

  it('renders a resolved Word preview while metadata is pending and reuses its authorized query scope', async () => {
    const [, mediaType] = deliveryFormats[1];
    const file = deliveryFile('已归档报告.docx', mediaType);
    const item = {
      name: file.fileName,
      deliverable: file,
      resolvedDelivery: true,
    };
    const metadata = deferred();
    const preview = deferred();
    const pdfModule = deferred();
    let previewCalls = 0;
    let metadataServed = false;
    let deny = false;
    const { page, errors } = await mount([item], 1440, async (page) => {
      await page.route('**/api/dsh-ui/pdf?**', async (route) => {
        pdfModule.resolve();
        await route.continue();
      });
      await page.route(
        '**/api/v1/d-entry/panels/*/deliverables?**',
        async (route) => {
          await metadata.promise;
          metadataServed = true;
          await route.fulfill(
            deny
              ? {
                  status: 403,
                  headers: { 'x-allrice-panel-access-loss': 'item' },
                  json: { error: { code: 'FORBIDDEN', message: '无权访问' } },
                }
              : {
                  json: {
                    files: [file],
                    employees: [],
                    nextCursor: null,
                    quotableFileIds: [],
                  },
                },
          );
        },
      );
      await page.route(
        '**/api/v1/d-entry/panels/*/deliverables/*/preview?**',
        async (route) => {
          previewCalls++;
          await preview.promise;
          await route.fulfill({ json: await readingPreview('docx', page) });
        },
      );
      await page.route(
        '**/api/v1/d-entry/panels/*/deliverables/*/download?**',
        (route) =>
          route.fulfill({ contentType: mediaType, body: 'fixture-original' }),
      );
    });
    try {
      await pdfModule.promise;
      await expect.poll(() => previewCalls).toBe(1);
      expect(metadataServed).toBe(false);
      preview.resolve();
      const firstPage = page
        .getByText('Native PDF selectable text', { exact: true })
        .first();
      await firstPage.waitFor();
      expect(metadataServed).toBe(false);
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page
          .getByRole('button', { name: /^下载/, exact: false })
          .first()
          .click(),
      ]);
      expect(download.suggestedFilename()).toBe(file.fileName);
      metadata.resolve();
      await page.locator('footer').waitFor();
      // React keeps the native PDF viewport while the detail footer fills in.
      expect(await firstPage.isVisible()).toBe(true);
      const setActive = (active: boolean) =>
        page.evaluate(
          ({ item, active }) =>
            Reflect.get(window, 'setPreviewItems')([{ ...item, active }]),
          { item, active },
        );
      await setActive(false);
      await page.evaluate(() => new Promise(requestAnimationFrame));
      deny = true;
      await setActive(true);
      await page.getByText('无权访问', { exact: true }).waitFor();
      expect(await firstPage.count()).toBe(0);
      expect(previewCalls).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      metadata.resolve();
      preview.resolve();
      await page.close();
    }
  });

  it('withholds cached Word bytes until the retained tab is authorized on every reopen', async () => {
    const [, mediaType] = deliveryFormats[1];
    const file = deliveryFile('重新授权的报告.docx', mediaType);
    const allow = deferred();
    const revoke = deferred();
    const details = deferred();
    const resolutions: URLSearchParams[] = [];
    let previewCalls = 0;
    const { page, errors } = await mount(
      [{ name: file.fileName, deliverable: file, retainedDeliveryTab: true }],
      1440,
      async (page) => {
        await page.route('**/deliverables/native?**', async (route) => {
          resolutions.push(new URL(route.request().url()).searchParams);
          const visit = resolutions.length;
          if (visit === 2) await allow.promise;
          if (visit === 3) {
            await revoke.promise;
            await route.fulfill({
              status: 403,
              json: { error: { code: 'FORBIDDEN', message: '无权访问' } },
            });
            return;
          }
          await route.fulfill({
            json: {
              objectId: file.objectId,
              previewFile: { fileName: file.fileName, mediaType },
            },
          });
        });
        await page.route('**/deliverables?**', async (route) => {
          await details.promise;
          await route.abort().catch(() => {});
        });
        await page.route(
          `**/deliverables/${file.objectId}/preview?**`,
          (route) => {
            previewCalls++;
            return route.fulfill({ json: { ...pdf(), converted: true } });
          },
        );
      },
    );
    try {
      const reader = page.locator(`[data-document-id="${file.objectId}"]`);
      const firstPage = reader.getByText('Native PDF selectable text', {
        exact: true,
      });
      const reopen = async (visit: number) => {
        await page.getByRole('button', { name: '收起预览' }).click();
        await reader.waitFor({ state: 'detached' });
        await page.getByRole('button', { name: '重新打开预览' }).click();
        await expect.poll(() => resolutions.length).toBe(visit);
        expect(await reader.count()).toBe(0);
      };
      await firstPage.waitFor();
      expect(previewCalls).toBe(1);
      await reopen(2);
      allow.resolve();
      await firstPage.waitFor();
      expect(previewCalls).toBe(1);
      await reopen(3);
      revoke.resolve();
      await page.getByText('无权访问', { exact: true }).waitFor();
      expect(await reader.count()).toBe(0);
      expect(previewCalls).toBe(1);
      const digest = (coordinates: readonly (string | number)[]) =>
        createHash('sha256').update(JSON.stringify(coordinates)).digest('hex');
      expect(
        resolutions.map((query) => [
          query.get('coordinate'),
          query.get('occurrence'),
        ]),
      ).toEqual(
        Array.from({ length: 3 }, () => [
          digest([
            'session-00000000-0000-4000-8000-000000000009',
            `/work/${file.fileName}`,
          ]),
          digest([1, 1, 'present', 0]),
        ]),
      );
      expect(errors).toEqual([]);
    } finally {
      allow.resolve();
      revoke.resolve();
      details.resolve();
      await page.close();
    }
  });

  it('shows the access notice when a resolved delivery loses preview authority', async () => {
    const [, mediaType] = deliveryFormats[1];
    const file = deliveryFile('预览授权撤回.docx', mediaType);
    const denyPreview = deferred();
    const previewStarted = deferred();
    let previews = 0;
    const { page, errors } = await mount(
      [{ name: file.fileName, deliverable: file, retainedDeliveryTab: true }],
      1440,
      async (page) => {
        await page.route('**/deliverables/native?**', (route) =>
          route.fulfill({
            json: {
              objectId: file.objectId,
              previewFile: { fileName: file.fileName, mediaType },
            },
          }),
        );
        await page.route('**/deliverables?**', (route) =>
          route.fulfill({
            json: {
              files: [file],
              employees: [],
              nextCursor: null,
              quotableFileIds: [],
            },
          }),
        );
        await page.route(
          `**/deliverables/${file.objectId}/preview?**`,
          async (route) => {
            previews++;
            previewStarted.resolve();
            await denyPreview.promise;
            await route.fulfill({
              status: 403,
              headers: { 'x-allrice-panel-access-loss': 'item' },
              json: { error: { code: 'FORBIDDEN', message: '无权访问' } },
            });
          },
        );
      },
    );
    const reader = page.locator(`[data-document-id="${file.objectId}"]`);
    try {
      await reader.waitFor();
      await previewStarted.promise;
      await page.getByRole('button', { name: '收起预览' }).click();
      await reader.waitFor({ state: 'detached' });
      await page.getByRole('button', { name: '重新打开预览' }).click();
      await reader.waitFor();
      denyPreview.resolve();
      await page.getByText('无权访问', { exact: true }).waitFor();
      expect(await reader.count()).toBe(0);
      expect(previews).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      denyPreview.resolve();
      await page.close();
    }
  });

  it('rechecks an ordinary delivery on both panel reopen and cached list selection', async () => {
    const [, mediaType] = deliveryFormats[1];
    const file = deliveryFile('普通成果目录报告.docx', mediaType);
    const allow = deferred();
    const deny = deferred();
    let details = 0;
    let previews = 0;
    const { page, errors } = await mount(
      [{ name: file.fileName, deliverable: file, ordinaryDeliveryPanes: 1 }],
      1440,
      async (page) => {
        await page.route('**/deliverables?**', async (route) => {
          if (new URL(route.request().url()).searchParams.has('objectId')) {
            const visit = ++details;
            if (visit === 2) await allow.promise;
            if (visit === 3) {
              await deny.promise;
              await route.fulfill({
                status: 403,
                headers: { 'x-allrice-panel-access-loss': 'item' },
                json: { error: { code: 'FORBIDDEN', message: '无权访问' } },
              });
              return;
            }
          }
          await route.fulfill({
            json: {
              files: [file],
              employees: [],
              nextCursor: null,
              quotableFileIds: [],
            },
          });
        });
        await page.route(
          `**/deliverables/${file.objectId}/preview?**`,
          (route) => {
            previews++;
            return route.fulfill({ json: { ...pdf(), converted: true } });
          },
        );
      },
    );
    const row = page.getByRole('button', { name: file.fileName, exact: true });
    const reader = page.locator(`[data-document-id="${file.objectId}"]`);
    const text = page.getByText('Native PDF selectable text', { exact: true });
    try {
      await row.click();
      await text.waitFor();
      expect([details, previews]).toEqual([1, 1]);
      await page.getByRole('button', { name: '收起交付面板' }).click();
      await page.getByRole('button', { name: '重新打开交付面板' }).click();
      await expect.poll(() => details).toBe(2);
      expect(await reader.count()).toBe(0);
      expect(await text.count()).toBe(0);
      allow.resolve();
      await text.waitFor();
      expect(previews).toBe(1);

      await page.getByRole('button', { name: '‹ 交付成果' }).click();
      await row.click();
      await expect.poll(() => details).toBe(3);
      expect(await reader.count()).toBe(0);
      expect(await text.count()).toBe(0);
      deny.resolve();
      await page.getByText('无权访问', { exact: true }).waitFor();
      expect(await text.count()).toBe(0);
      expect(previews).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      allow.resolve();
      deny.resolve();
      await page.close();
    }
  });

  it.each(['cancels', 'revalidates'] as const)(
    'keeps cached Word hidden when a sibling %s the shared detail query',
    async (action) => {
      const [, mediaType] = deliveryFormats[1];
      const file = deliveryFile('双栏交付报告.docx', mediaType);
      const deny = deferred();
      const pending = deferred();
      const newer = deferred();
      const stale = deferred();
      const staleFinished = deferred();
      let holdDetails = false;
      let heldReads = 0;
      let previews = 0;
      const catalog = {
        files: [file],
        employees: [],
        nextCursor: null,
        quotableFileIds: [],
      };
      const { page, errors } = await mount(
        [{ name: file.fileName, deliverable: file, ordinaryDeliveryPanes: 2 }],
        1440,
        async (page) => {
          await page.route('**/deliverables?**', async (route) => {
            if (
              holdDetails &&
              new URL(route.request().url()).searchParams.has('objectId')
            ) {
              if (++heldReads === 1) {
                pending.resolve();
                if (action === 'revalidates') {
                  await stale.promise;
                  await route.fulfill({ json: catalog }).catch(() => {});
                  staleFinished.resolve();
                  return;
                }
              } else newer.resolve();
              await deny.promise;
              await route
                .fulfill({
                  status: 403,
                  headers: { 'x-allrice-panel-access-loss': 'item' },
                  json: { error: { code: 'FORBIDDEN', message: '无权访问' } },
                })
                .catch(() => {});
              return;
            }
            await route.fulfill({ json: catalog });
          });
          await page.route(
            `**/deliverables/${file.objectId}/preview?**`,
            (route) => {
              previews++;
              return route.fulfill({ json: { ...pdf(), converted: true } });
            },
          );
        },
      );
      const first = page.getByRole('region', { name: '交付面板 1' });
      const second = page.getByRole('region', { name: '交付面板 2' });
      const pageText = 'Native PDF selectable text';
      try {
        for (const pane of [first, second]) {
          await pane
            .getByRole('button', { name: file.fileName, exact: true })
            .click();
          await pane.getByText(pageText, { exact: true }).waitFor();
        }
        expect(previews).toBe(1);
        await first.getByRole('button', { name: '收起交付面板' }).click();
        holdDetails = true;
        await first.getByRole('button', { name: '重新打开交付面板' }).click();
        await pending.promise;
        const watchReader = await first.evaluateHandle((pane) => {
          let exposed = !!pane.querySelector('[data-document-id]');
          const observer = new MutationObserver(() => {
            exposed ||= !!pane.querySelector('[data-document-id]');
          });
          observer.observe(pane, { childList: true, subtree: true });
          return () => {
            observer.disconnect();
            return exposed;
          };
        });
        if (action === 'cancels') {
          await second.getByRole('button', { name: '收起交付面板' }).click();
        } else {
          await page.evaluate(() =>
            window.dispatchEvent(new Event('allrice:workbench-files-changed')),
          );
          await newer.promise;
          stale.resolve();
          await staleFinished.promise;
        }
        await page.evaluate(async () => {
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
        });
        expect(await first.locator('[data-document-id]').count()).toBe(0);
        expect(await first.getByText(pageText, { exact: true }).count()).toBe(
          0,
        );
        deny.resolve();
        if (action === 'revalidates')
          await second.getByText('无权访问', { exact: true }).waitFor();
        await first.getByText('无权访问', { exact: true }).waitFor();
        const exposed = await watchReader.evaluate((stop) => stop());
        await watchReader.dispose();
        expect(exposed).toBe(false);
        expect(previews).toBe(1);
        expect(errors).toEqual([]);
      } finally {
        stale.resolve();
        deny.resolve();
        await page.close();
      }
    },
  );

  async function readingPreview(
    kind: (typeof deliveryFormats)[number][0],
    page: Page,
  ) {
    if (kind === 'md')
      return {
        kind: 'text',
        mediaType: 'text/markdown',
        text:
          '# 交付成果阅读验收\n\n' +
          '## 原生阅读正文\n\n保留文件身份与正文。\n\n'.repeat(24),
      };
    if (kind === 'xlsx') {
      const ExcelJS = createRequire(resolve('apps/worker/package.json'))(
        'exceljs',
      );
      const book = new ExcelJS.Workbook();
      book
        .addWorksheet('销售明细')
        .addRows(
          Array.from({ length: 80 }, (_, index) => [
            `项目 ${index + 1}`,
            index * 123,
          ]),
        );
      book.addWorksheet('汇总').addRow(['合计', 388680]);
      return {
        kind: 'spreadsheet',
        format: 'xlsx',
        base64: Buffer.from(await book.xlsx.writeBuffer()).toString('base64'),
      };
    }
    if (kind === 'png') {
      const base64 = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 480;
        canvas.height = 220;
        const context = canvas.getContext('2d')!;
        context.fillStyle = '#3970d9';
        context.fillRect(40, 50, 240, 120);
        return canvas.toDataURL('image/png').split(',')[1]!;
      });
      return { kind: 'image', mediaType: 'image/png', base64 };
    }
    return {
      ...pdf(8),
      converted: kind !== 'pdf',
      missingFonts: kind === 'docx' ? ['Noto Sans CJK SC'] : [],
    };
  }

  it('fits a single landscape PDF to its content and places metadata immediately after the page', async () => {
    const { page, errors } = await mountDelivery(
      '单页横向报告.pdf',
      800,
      'application/pdf',
      async () => pdf(1, true),
    );
    try {
      const paper = page.locator(
        '[data-pdf-preview] [data-document-zoom-surface]:visible',
      );
      await page
        .getByText('Native PDF selectable text', { exact: true })
        .waitFor();
      expect(await paper.count()).toBe(1);
      const gap = async () => {
        const surface = (await paper.boundingBox())!;
        const footer = (await page.locator('footer').boundingBox())!;
        return footer.y - surface.y - surface.height;
      };
      await expect.poll(gap).toBeLessThanOrEqual(32);
      expect(await gap()).toBeGreaterThanOrEqual(0);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it.each([1440, 390])(
    'aligns the delivery header and first content across seven document formats at %ipx',
    async (width) => {
      const text = (mediaType: string, text: string) => ({
        kind: 'text',
        mediaType,
        text,
      });
      const docx = deliveryFormats[1];
      const plainPdf = deliveryFormats[3];
      const xlsx = deliveryFormats[4];
      const files = [
        {
          extension: docx[0],
          mediaType: docx[1],
          preview: () => ({ ...pdf(), converted: true }),
          expected: '[data-pdf-preview]',
        },
        {
          extension: plainPdf[0],
          mediaType: plainPdf[1],
          preview: () => pdf(),
          expected: '[data-pdf-preview]',
        },
        {
          extension: 'py',
          mediaType: 'text/x-python',
          preview: () => text('text/x-python', 'print("sample")'),
          expected: '[data-document-text="source"]',
        },
        {
          extension: 'json',
          mediaType: 'application/json',
          preview: () => text('application/json', '{"value": 1}'),
          expected: '[data-document-text="source"]',
        },
        {
          extension: 'txt',
          mediaType: 'text/plain',
          preview: () => text('text/plain', '第一行\n第二行'),
          expected: '[data-document-text="source"]',
        },
        {
          extension: 'csv',
          mediaType: 'text/csv',
          preview: () => ({
            kind: 'spreadsheet',
            format: 'csv',
            base64: encode('Name,Count\nApple,1\n'),
          }),
          expected: '[data-excel-preview]',
        },
        {
          extension: xlsx[0],
          mediaType: xlsx[1],
          preview: (page: Page) => readingPreview('xlsx', page),
          expected: '[data-excel-preview]',
        },
      ];
      const results = [];
      for (const { extension, mediaType, preview, expected } of files) {
        const name = `清单.${extension}`;
        const { page, errors } = await mountDelivery(
          name,
          width,
          mediaType,
          async (page) => preview(page),
        );
        try {
          const detail = page.getByRole('region', { name, exact: true });
          await detail.locator(expected).waitFor();
          const metrics = await detail.evaluate((region, contentSelector) => {
            const header = region.querySelector(
              'header[aria-label="文件操作"]',
            )!;
            const name = header.querySelector('[data-path-label]')!;
            const icon = name.parentElement!.querySelector('svg')!;
            const titleBox = name.getBoundingClientRect();
            const iconBox = icon.getBoundingClientRect();
            const toolbar = header.getBoundingClientRect();
            const content = region.querySelector(contentSelector)!;
            const canvas = content.matches('[data-excel-preview]')
              ? content.parentElement!
              : content;
            const body = canvas.getBoundingClientRect();
            return {
              left: iconBox.x - region.getBoundingClientRect().x,
              titleLeft: titleBox.x - iconBox.x,
              titleTop: titleBox.y - toolbar.y,
              toolbarHeight: toolbar.height,
              firstContentInset:
                body.y -
                toolbar.bottom +
                parseFloat(getComputedStyle(canvas).paddingTop),
            };
          }, expected);
          results.push({ extension, metrics });
          expect(errors).toEqual([]);
        } finally {
          await page.close();
        }
      }
      const reference = results[0]!.metrics;
      expect(reference.left).toBe(width === 390 ? 12 : 20);
      expect(reference.firstContentInset).toBe(8);
      for (const { extension, metrics } of results.slice(1)) {
        expect(metrics, extension).toEqual(pixelGeometry(reference));
      }
    },
    60_000,
  );

  for (const width of [1440, 390])
    for (const theme of ['light', 'dark'] as const)
      it.each(deliveryFormats)(
        `MET247 native delivery paper fits and reaches the footer for %s at ${width}px ${theme}`,
        async (kind, mediaType) => {
          const name = `阅读验收.${kind}`;
          const { page, errors } = await mountDelivery(
            name,
            width,
            mediaType,
            (page) => readingPreview(kind, page),
            theme,
          );
          try {
            const detail = page.getByRole('region', { name, exact: true });
            const toolbar = detail.locator('header[aria-label="文件操作"]');
            const reading = detail.locator('[class*="deliveryReadingArea"]');
            const preview = reading.locator('[class*="deliveryPreview"]');
            const footer = detail.locator('footer');
            const pdfKind =
              kind === 'docx' || kind === 'pptx' || kind === 'pdf';
            const image = kind === 'png';
            if (kind === 'md')
              await preview
                .getByRole('heading', { name: '交付成果阅读验收', exact: true })
                .waitFor();
            else if (kind === 'xlsx') {
              await preview.getByText('销售明细', { exact: true }).waitFor();
              await preview.getByText('汇总', { exact: true }).waitFor();
            } else if (image) await loadedImage(page);
            else
              await preview
                .getByText('Native PDF selectable text', { exact: true })
                .first()
                .waitFor();

            const canvas = pdfKind
              ? preview.locator('[data-pdf-preview]')
              : preview;
            const expectedBackground = pdfKind
              ? theme === 'dark'
                ? 'rgb(21, 21, 23)'
                : 'rgb(235, 238, 242)'
              : theme === 'dark'
                ? 'rgb(15, 15, 15)'
                : 'rgb(245, 245, 245)';
            expect(
              await canvas.evaluate(
                (node) => getComputedStyle(node).backgroundColor,
              ),
            ).toBe(expectedBackground);
            const paper =
              kind === 'md'
                ? preview.getByRole('region', { name: '文件正文', exact: true })
                : preview
                    .locator(
                      kind === 'xlsx'
                        ? '[data-excel-preview]'
                        : '[data-document-zoom-surface]',
                    )
                    .first();
            await paper.waitFor();
            if (!pdfKind)
              expect(
                await paper.evaluate(
                  (node) => getComputedStyle(node).backgroundColor,
                ),
              ).toBe('rgb(255, 255, 255)');
            const topInset = width === 390 ? 8 : 12;
            const uniformCanvas = pdfKind || kind === 'xlsx';
            const inset = image ? topInset : width === 390 ? 12 : 20;
            const geometry = await paper.evaluate((node, image) => {
              const host = image
                ? node.closest('[data-image-preview]')!
                : (node.closest('[data-pdf-preview]') ?? node.parentElement!);
              const style = getComputedStyle(host);
              const box = host.getBoundingClientRect();
              const paper = node.getBoundingClientRect();
              const left = parseFloat(style.paddingLeft),
                right = parseFloat(style.paddingRight);
              const top = parseFloat(style.paddingTop),
                bottom = parseFloat(style.paddingBottom);
              const centred = Math.max(
                0,
                (host.clientWidth - left - right - paper.width) / 2,
              );
              return {
                padding: [top, right, bottom, left],
                left: paper.left - box.left - left - centred,
                right:
                  box.left + host.clientWidth - paper.right - right - centred,
                top:
                  paper.top -
                  box.top -
                  top -
                  (image
                    ? Math.max(
                        0,
                        (host.clientHeight - top - bottom - paper.height) / 2,
                      )
                    : 0),
              };
            }, image);
            expect(geometry.padding).toEqual(
              image
                ? [inset, 8, inset, 8]
                : uniformCanvas
                  ? [8, inset, 8, inset]
                  : [topInset, inset, topInset, inset],
            );
            expect(geometry).toMatchObject(
              pixelGeometry({ left: 0, right: 0, top: 0 }),
            );
            if (image) {
              const outerInset = await preview
                .locator(':scope > div')
                .evaluate((node) =>
                  parseFloat(getComputedStyle(node).paddingLeft),
                );
              expect(outerInset + geometry.padding[3]!).toBe(inset);
              const element = preview.locator('[data-image-preview] img');
              const displayed = (await element.boundingBox())!.width;
              const intrinsic = await element.evaluate(
                (node) => (node as HTMLImageElement).naturalWidth,
              );
              expect(
                await preview
                  .getByRole('button', { name: '选择缩放比例', exact: true })
                  .textContent(),
              ).toBe(`${Math.round((displayed / intrinsic) * 100)}%`);
            }
            if (kind === 'xlsx') {
              const card = (await paper.boundingBox())!;
              const canvas = (await preview.boundingBox())!;
              expect(
                Math.abs(card.width - (canvas.width - inset * 2)),
              ).toBeLessThanOrEqual(0.5);
            }

            const area = (await reading.boundingBox())!;
            const previewBox = (await preview.boundingBox())!;
            const heading = (await toolbar.boundingBox())!;
            const headingInset = pdfKind ? 0 : heading.height;
            expect(area.height).toBeGreaterThan(headingInset);
            expect(Math.abs(previewBox.y - area.y - headingInset)).toBeLessThan(
              1,
            );
            if (kind !== 'md')
              expect(
                Math.abs(previewBox.height - (area.height - headingInset)),
              ).toBeLessThan(1);
            else
              expect(previewBox.height).toBeGreaterThanOrEqual(
                area.height - headingInset - 1,
              );
            expect((await footer.boundingBox())!.y).toBeGreaterThanOrEqual(
              area.y + area.height - 1,
            );
            if (pdfKind) {
              const lastPage = preview.locator('[data-pdf-page="8"]');
              await lastPage.waitFor({ state: 'attached' });
              expect(
                await lastPage
                  .locator('[data-document-zoom-surface]')
                  .isHidden(),
              ).toBe(true);
              await lastPage.scrollIntoViewIfNeeded();
              await lastPage
                .getByText('Native PDF selectable text', { exact: true })
                .waitFor();
            }
            await footer.scrollIntoViewIfNeeded();
            const footerBox = (await footer.boundingBox())!;
            expect(footerBox.y + footerBox.height).toBeLessThanOrEqual(
              area.y + area.height + 1,
            );
            expect(errors).toEqual([]);
          } finally {
            await page.close();
          }
        },
      );

  it.each([
    ['xlsx', 'long', 1440],
    ['csv', 'long', 1440],
    ['xlsx', 'fit', 1440],
    ['csv', 'fit', 1440],
    ['xlsx', 'long', 390],
    ['csv', 'long', 390],
  ] as const)(
    'MET247 ExcelBody private scroll contract chains %s %s at %ipx to delivery actions',
    async (format, length, width) => {
      const rows = Array.from(
        { length: length === 'long' ? 120 : 2 },
        (_, row) =>
          Array.from(
            { length: length === 'long' ? 12 : 2 },
            (_, col) => `R${row + 1}C${col + 1}`,
          ),
      );
      let base64: string;
      if (format === 'xlsx') {
        const ExcelJS = createRequire(resolve('apps/worker/package.json'))(
          'exceljs',
        );
        const book = new ExcelJS.Workbook();
        book.addWorksheet('滚动验收').addRows(rows);
        base64 = Buffer.from(await book.xlsx.writeBuffer()).toString('base64');
      } else {
        base64 = Buffer.from(
          rows.map((row) => row.join(',')).join('\n'),
        ).toString('base64');
      }
      const name = `滚动验收.${format}`;
      const { page, errors } = await mountDelivery(
        name,
        width,
        format === 'xlsx'
          ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : 'text/csv',
        async () => ({ kind: 'spreadsheet', format, base64 }),
      );
      const evidence = createFailureEvidence({
        file: import.meta.url,
        test: `MET247 Excel wheel ${format}/${length}/${width}`,
      });
      evidence.observePage(page);
      try {
        const detail = page.getByRole('region', { name, exact: true });
        const reading = detail.locator('[class*="deliveryReadingArea"]');
        const footer = detail.locator('footer');
        const preview = detail.locator('[data-excel-preview]');
        const grid = preview.locator('.fortune-sheet-container');
        const hit = grid.locator('.fortune-cell-area');
        await hit.waitFor();
        // Deliberately independent of the adapter's selector constants: DSH
        // DOM drift must fail this mounted contract, never silently skip it.
        expect(await preview.count()).toBe(1);
        expect(await grid.count()).toBe(1);
        const x = grid.locator('.luckysheet-scrollbar-x');
        const y = grid.locator('.luckysheet-scrollbar-y');
        expect(await x.count()).toBe(1);
        expect(await y.count()).toBe(1);
        const remaining = () =>
          y.evaluate(
            (node) => node.scrollHeight - node.clientHeight - node.scrollTop,
          );
        if (length === 'long')
          await expect.poll(remaining).toBeGreaterThan(100);
        else await expect.poll(remaining).toBe(0);
        const pointAtTable = async () => {
          const a = (await hit.boundingBox())!,
            b = (await reading.boundingBox())!;
          const top = Math.max(a.y, b.y),
            bottom = Math.min(a.y + a.height, b.y + b.height);
          expect(bottom - top).toBeGreaterThan(20);
          await page.mouse.move(
            a.x + Math.min(100, a.width / 2),
            top + Math.min(80, (bottom - top) / 2),
          );
        };
        const initialOuter = await reading.evaluate((node) => node.scrollTop);
        await pointAtTable();
        await page.mouse.wheel(0, 180);
        if (length === 'long') {
          await expect
            .poll(() => y.evaluate((node) => node.scrollTop))
            .toBeGreaterThan(0);
          expect(await reading.evaluate((node) => node.scrollTop)).toEqual(
            initialOuter,
          );
          await page.mouse.wheel(0, 100_000);
          await expect.poll(remaining).toBeLessThanOrEqual(0.5);
          expect(await reading.evaluate((node) => node.scrollTop)).toEqual(
            initialOuter,
          );
        } else {
          await expect
            .poll(() => reading.evaluate((node) => node.scrollTop))
            .toBeGreaterThan(initialOuter);
          expect(await y.evaluate((node) => node.scrollTop)).toEqual(0);
        }
        // The next real wheel stays over the table. No click/scrollIntoView or
        // programmatic outer scrolling is allowed to make the footer visible.
        await pointAtTable();
        await page.mouse.wheel(0, 1000);
        await expect
          .poll(async () => {
            const a = (await reading.boundingBox())!,
              b = (await footer.boundingBox())!;
            return b.y >= a.y - 0.5 && b.y + b.height <= a.y + a.height + 0.5;
          })
          .toBe(true);
        for (const name of ['引用到对话', '下载']) {
          expect(
            await footer
              .getByRole('button', { name, exact: true })
              .evaluate((node) => {
                const r = node.getBoundingClientRect();
                return node.contains(
                  document.elementFromPoint(
                    r.x + r.width / 2,
                    r.y + r.height / 2,
                  ),
                );
              }),
          ).toBe(true);
        }
        const bottomOuter = await reading.evaluate((node) => node.scrollTop);
        expect(bottomOuter).toBeGreaterThan(initialOuter);
        await pointAtTable();
        if (length === 'long') {
          await page.mouse.wheel(0, -100_000);
          await expect
            .poll(() => y.evaluate((node) => node.scrollTop))
            .toEqual(0);
          expect(await reading.evaluate((node) => node.scrollTop)).toEqual(
            bottomOuter,
          );
        }
        await page.mouse.wheel(0, -1000);
        await expect
          .poll(() => reading.evaluate((node) => node.scrollTop))
          .toEqual(0);
        await pointAtTable();
        // This exception must leave modified wheels at the original grid
        // handler. Excel's existing buttons remain the zoom entry point.
        const zoom = preview.locator('.fortune-zoom-ratio');
        const scale = await zoom.innerText();
        for (const modifier of ['Control', 'Meta']) {
          await page.keyboard.down(modifier);
          await page.mouse.wheel(0, -120);
          await page.keyboard.up(modifier);
          expect(await zoom.innerText()).toBe(scale);
        }
        expect(await page.evaluate(() => window.visualViewport!.scale)).toBe(1);
        await preview
          .getByRole('button', { name: '放大', exact: true })
          .click();
        await expect.poll(() => zoom.innerText()).not.toBe(scale);
        await preview
          .getByRole('button', { name: '缩小', exact: true })
          .click();
        await expect.poll(() => zoom.innerText()).toBe(scale);
        expect(errors).toEqual([]);
      } catch (error) {
        await evidence.capture(error);
        throw error;
      } finally {
        evidence.dispose();
        await page.close();
      }
    },
    30_000,
  );
  it.each([
    ['image-fit', 1440],
    ['image-tall', 1440],
    ['image-tall', 390],
    ['pdf', 1440],
    ['docx', 1440],
    ['pptx', 1440],
  ] as const)(
    'MET247 native wheel chaining reaches delivery footer for %s at %ipx',
    async (kind, width) => {
      const image = kind.startsWith('image');
      const name = `滚动验收.${image ? 'png' : kind}`;
      const { page, errors } = await mountDelivery(
        name,
        width,
        image ? 'image/png' : 'application/pdf',
        async (page) => {
          if (!image) return { ...pdf(4), converted: kind !== 'pdf' };
          const base64 = await page.evaluate((tall) => {
            const canvas = document.createElement('canvas');
            canvas.width = 600;
            canvas.height = tall ? 2400 : 100;
            const ctx = canvas.getContext('2d')!;
            ctx.fillStyle = '#3970d9';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/png').split(',')[1]!;
          }, kind === 'image-tall');
          return { kind: 'image', mediaType: 'image/png', base64 };
        },
      );
      const evidence = createFailureEvidence({
        file: import.meta.url,
        test: `MET247 document wheel ${kind}/${width}`,
      });
      evidence.observePage(page);
      try {
        const detail = page.getByRole('region', { name, exact: true });
        const reading = detail.locator('[class*="deliveryReadingArea"]');
        const footer = detail.locator('footer');
        const frame = detail.locator('[data-document-zoom-frame]');
        if (kind.startsWith('image')) {
          await expect
            .poll(() =>
              detail
                .locator('[data-image-preview] img')
                .evaluate((n) => (n as HTMLImageElement).naturalWidth),
            )
            .toBe(600);
        } else {
          await detail
            .getByText('Native PDF selectable text', { exact: true })
            .first()
            .waitFor();
        }
        if (kind === 'image-tall') {
          // Keep the fractional edge beyond the geometry matcher's tolerance,
          // even when platform metrics give the reading area an integer height.
          await reading.evaluate((node) => {
            if (node.getBoundingClientRect().height % 1 === 0)
              (node as HTMLElement).style.marginBlockEnd = '0.25px';
          });
        }
        const inner = detail.locator('[data-document-zoom-scrollport]');

        if (kind.startsWith('image')) {
          const geometry = await detail.evaluate((node) => {
            const rect = (selector: string) =>
              node.querySelector(selector)!.getBoundingClientRect().toJSON();
            const frame = node.querySelector<HTMLElement>(
              '[data-document-zoom-frame]',
            )!;
            const parent = frame.parentElement!;
            const parentStyle = getComputedStyle(parent);
            return {
              supported: CSS.supports('height', 'round(down, 100%, 1px)'),
              inner: rect('[data-document-zoom-scrollport]'),
              frame: frame.getBoundingClientRect().toJSON(),
              parent: parent.getBoundingClientRect().toJSON(),
              insetLeft:
                parseFloat(parentStyle.borderLeftWidth) +
                parseFloat(parentStyle.paddingLeft),
              insetRight:
                parseFloat(parentStyle.borderRightWidth) +
                parseFloat(parentStyle.paddingRight),
              host: rect('[class*="deliveryViewport"]'),
              reading: rect('[class*="deliveryReadingArea"]'),
              toolbar: rect('header[aria-label="文件操作"]'),
            };
          });

          expect(geometry.supported).toBe(true);
          expect(geometry.inner.height).toEqual(
            pixelGeometry(Math.floor(geometry.frame.height)),
          );
          expect(geometry.frame.height - geometry.inner.height).toBeLessThan(1);
          expect(geometry.parent).toEqual(pixelGeometry(geometry.host));
          // The native frame fills its parent's content box, including when
          // the image canvas gives that parent inline padding.
          expect(geometry.frame.x).toEqual(
            pixelGeometry(geometry.parent.x + geometry.insetLeft),
          );
          expect(geometry.frame.right).toEqual(
            pixelGeometry(geometry.parent.right - geometry.insetRight),
          );
          expect(geometry.frame.width).toEqual(
            pixelGeometry(
              geometry.parent.width - geometry.insetLeft - geometry.insetRight,
            ),
          );
          expect(geometry.reading.x).toEqual(pixelGeometry(geometry.host.x));
          expect(geometry.reading.y).toEqual(pixelGeometry(geometry.toolbar.y));
          expect(geometry.toolbar.bottom).toEqual(
            pixelGeometry(geometry.host.y),
          );
          expect(geometry.reading.bottom).toEqual(
            pixelGeometry(geometry.host.bottom),
          );
          for (const key of ['y', 'height'] as const)
            expect(geometry.frame[key]).toEqual(
              pixelGeometry(geometry.host[key]),
            );
          // Platforms with non-overlay scrollbars reserve width in the reader.
          expect(geometry.host.right).toBeLessThanOrEqual(
            geometry.reading.right,
          );
          for (const key of ['x', 'y', 'width'] as const)
            expect(geometry.inner[key]).toEqual(
              pixelGeometry(geometry.frame[key]),
            );
          // The real long-image cases retain the fractional outer viewport
          // that exposed the failure; only the inner viewport is rounded.
          if (kind === 'image-tall')
            expect(geometry.frame.height % 1).toBeGreaterThan(0);
        }
        const hit = inner;
        const box = (await hit.boundingBox())!;
        await page.mouse.move(
          box.x + box.width / 2,
          box.y + Math.min(box.height / 2, 180),
        );
        const initialOuter = await reading.evaluate((node) => node.scrollTop);

        await page.mouse.wheel(0, 180);
        if (kind === 'image-fit') {
          await expect
            .poll(() => reading.evaluate((n) => n.scrollTop))
            .toBeGreaterThan(initialOuter);
          expect(await inner.evaluate((n) => n.scrollTop)).toEqual(
            pixelGeometry(0),
          );
        } else {
          await expect
            .poll(() => inner.evaluate((n) => n.scrollTop))
            .toBeGreaterThan(0);
          expect(await reading.evaluate((n) => n.scrollTop)).toEqual(
            pixelGeometry(initialOuter),
          );
        }

        // Use actual browser wheel input, not scrollIntoView or a footer click
        // that could auto-scroll and hide the original regression.

        await page.mouse.wheel(0, 100_000);
        await expect
          .poll(() =>
            inner.evaluate(
              (n) => n.scrollHeight - n.clientHeight - n.scrollTop,
            ),
          )
          .toBeLessThanOrEqual(1);

        if (kind === 'image-tall') {
          // Keep the existing separator before the next independent gesture.
          // The d6 first failures show this interval alone does not repair the
          // fractional inner boundary; no additional wheel input is added.
          // https://chromium.googlesource.com/chromium/src/+/HEAD/content/browser/renderer_host/input/mouse_wheel_phase_handler.h
          await page.waitForTimeout(550);
        }

        await page.mouse.wheel(0, 1000);

        await expect
          .poll(async () => {
            const a = (await reading.boundingBox())!,
              b = (await footer.boundingBox())!;
            return b.y >= a.y - 0.5 && b.y + b.height <= a.y + a.height + 0.5;
          })
          .toBe(true);
        for (const name of ['引用到对话', '下载', '收藏']) {
          const button = footer.getByRole('button', { name, exact: true });
          expect(
            await button.evaluate((n) => {
              const r = n.getBoundingClientRect();
              return n.contains(
                document.elementFromPoint(
                  r.x + r.width / 2,
                  r.y + r.height / 2,
                ),
              );
            }),
          ).toBe(true);
        }
        expect(await footer.innerText()).toContain('我的上传');
        expect(await footer.innerText()).toContain('来自对话');
        if (kind.startsWith('image')) {
          await inner.evaluate((n) => {
            n.scrollTop = 0;
          });
          const visible = (await hit.boundingBox())!;
          const outer = (await reading.boundingBox())!;
          const top = Math.max(visible.y, outer.y);
          const bottom = Math.min(
            visible.y + visible.height,
            outer.y + outer.height,
          );
          expect(bottom - top).toBeGreaterThan(0);
          await page.mouse.move(
            visible.x + visible.width / 2,
            top + (bottom - top) / 3,
          );
          await page.waitForTimeout(550);
          await page.mouse.wheel(0, -1000);
          await expect
            .poll(() => reading.evaluate((n) => n.scrollTop))
            .toEqual(pixelGeometry(0));
        }
        {
          await reading.evaluate((n) => {
            n.scrollTop = 0;
          });
          await inner.evaluate((n) => {
            n.scrollTop = 0;
          });
          const b = (await inner.boundingBox())!;
          await page.mouse.move(
            b.x + b.width / 2,
            b.y + Math.min(140, b.height / 2),
          );
          const scale = () =>
            frame.evaluate((n) =>
              Number(n.style.getPropertyValue('--document-zoom')),
            );
          const fitScale = await scale();
          for (const modifier of ['Control', 'Meta']) {
            const before = await scale();
            await page.keyboard.down(modifier);
            await page.mouse.wheel(0, -120);
            await page.keyboard.up(modifier);
            await expect.poll(scale).toBeGreaterThan(before);
          }
          expect(await page.evaluate(() => window.visualViewport!.scale)).toBe(
            1,
          );
          const zoomMenu = detail.getByRole('button', {
            name: '选择缩放比例',
            exact: true,
          });
          await zoomMenu.click();
          await page
            .getByRole('menuitem', { name: '200%', exact: true })
            .click();
          expect(await frame.getAttribute('data-document-zoom-mode')).toBe(
            'fixed',
          );
          await expect
            .poll(() =>
              inner.evaluate((node) => node.scrollWidth - node.clientWidth),
            )
            .toBeGreaterThan(0);
          await inner.evaluate((n) => {
            n.scrollLeft = 0;
            n.scrollTop = 0;
          });
          // Start on blank document space so native PDF text selection keeps
          // its own pointer behavior while image/PDF/Office overflow can pan.
          await page.mouse.move(b.x + 150, b.y + 70);
          await page.mouse.down();
          await page.mouse.move(b.x + 90, b.y + 35, { steps: 5 });
          await page.mouse.up();
          await expect
            .poll(() => inner.evaluate((n) => n.scrollLeft))
            .toBeGreaterThan(0);

          await zoomMenu.press('Enter');
          const fit = page.getByRole('menuitem', {
            name: '适应宽度',
            exact: true,
          });
          await fit.waitFor();
          await page.keyboard.press('Home');
          await expect
            .poll(() => fit.evaluate((node) => document.activeElement === node))
            .toBe(true);
          await page.keyboard.press('Escape');
          await expect
            .poll(() =>
              zoomMenu.evaluate((node) => document.activeElement === node),
            )
            .toBe(true);
          expect(await zoomMenu.getAttribute('aria-expanded')).toBe('false');
          await zoomMenu.press('Enter');
          await fit.waitFor();
          await page.keyboard.press('Home');
          await page.keyboard.press('Enter');
          await expect
            .poll(() => frame.getAttribute('data-document-zoom-mode'))
            .toBe('fit-width');
          await expect.poll(scale).toBe(fitScale);
        }
        expect(errors).toEqual([]);
      } catch (error) {
        await evidence.capture(error);
        throw error;
      } finally {
        evidence.dispose();
        await page.close();
      }
    },
    30000,
  );
  it
    .skipIf(!process.env.ALLRICE_OFFICE_PREVIEW_DIR)
    .each(['docx', 'xlsx', 'pptx'])(
    'MET160 real %s renderer output opens in native zoom viewport',
    { tags: ['manual:ALLRICE_OFFICE_PREVIEW_DIR'], timeout: 25_000 },
    async (format) => {
      const rendered = OfficeRenderResponseSchema.parse(
        JSON.parse(
          await readFile(
            join(process.env.ALLRICE_OFFICE_PREVIEW_DIR!, `${format}.json`),
            'utf8',
          ),
        ),
      );
      const { page: browserPage, errors } = await mount([
        { name: `renderer.${format}`, preview: officePreview(rendered) },
      ]);
      try {
        const preview = browserPage.getByRole('region', {
          name: 'Office 文档预览',
        });
        const page = preview.getByRole('img', { name: 'Office 文档第 1 页' });
        await page.waitFor();
        await expect
          .poll(() =>
            page.evaluate((element: HTMLImageElement) => element.naturalWidth),
          )
          .toBeGreaterThan(500);
        await preview
          .locator('[data-document-zoom-frame]')
          .scrollIntoViewIfNeeded();
        const frame = await preview
          .locator('[data-document-zoom-mode]')
          .boundingBox();
        expect(frame).not.toBeNull();
        await browserPage.mouse.move(
          frame!.x + frame!.width / 2,
          frame!.y + frame!.height - 20,
        );
        await preview.getByRole('button', { name: '选择缩放比例' }).click();
        await browserPage
          .getByRole('menuitem', { name: '150%', exact: true })
          .click();
        await expect
          .poll(() =>
            preview.getByRole('button', { name: '选择缩放比例' }).innerText(),
          )
          .toContain('150%');
        await preview.getByRole('button', { name: '选择缩放比例' }).click();
        await browserPage
          .getByRole('menuitem', { name: '适应宽度', exact: true })
          .click();
        await preview
          .locator('[data-document-zoom-scrollport]')
          .evaluate((element) => {
            element.scrollTop = 0;
            element.scrollLeft = 0;
          });
        await preview.evaluate((element) =>
          element.scrollIntoView({ block: 'start' }),
        );

        if (rendered.pages.length > 1) {
          await preview
            .getByRole('img', { name: 'Office 文档第 2 页' })
            .scrollIntoViewIfNeeded();
        }
      } finally {
        expect(errors).toEqual([]);
        await browserPage.close();
      }
    },
  );

  it('shows Office pages and actual formula errors without confusing rendering with layout approval', async () => {
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=';
    const office = {
      kind: 'office',
      checksum: `sha256:${'a'.repeat(64)}`,
      format: 'xlsx',
      pageCount: 3,
      pages: [
        { number: 1, base64: png },
        { number: 2, base64: png },
      ],
      formulaCount: 2,
      formulaErrorCount: 1,
      formulas: [
        { sheet: '明细', cell: 'C2', formula: 'B2*2', type: 'n', value: 60 },
        {
          sheet: '明细',
          cell: 'D2',
          formula: '1/0',
          type: 'e',
          value: '#DIV/0!',
        },
      ],
    };
    const { page: browserPage, errors } = await mount([
      { name: 'formula.xlsx', preview: office },
    ]);
    try {
      const preview = browserPage.getByRole('region', {
        name: 'Office 文档预览',
      });
      await preview.waitFor();
      expect(await preview.innerText()).toContain('发现 1 个公式错误');
      expect(await preview.innerText()).toContain('展示前 2 页');
      await preview.locator('summary').click();
      expect(await preview.innerText()).toContain('#DIV/0!');
      expect(await preview.innerText()).toContain('60');
      await preview.getByRole('img', { name: 'Office 文档第 2 页' }).waitFor();
      expect(
        await preview.getByRole('button', { name: /上一页|下一页/ }).count(),
      ).toBe(0);
      expect(
        await preview.locator('[data-document-zoom-scrollport]').count(),
      ).toBe(1);
      expect(await preview.innerText()).not.toContain('请检查分页');
    } finally {
      expect(errors).toEqual([]);
      await browserPage.close();
    }
  });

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
  it('previews GIF in the native image context on mobile', async () => {
    const { page, errors } = await mount(
      [
        {
          name: 'image.gif',
          preview: {
            kind: 'image',
            mediaType: 'image/gif',
            base64: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
          },
        },
      ],
      390,
    );
    try {
      await loadedImage(page);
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
  });
  it.each([
    [
      'diagram.svg',
      '<svg xmlns="http://www.w3.org/2000/svg"><title>Source diagram</title></svg>',
    ],
    ['POSCAR', 'Cell lattice source'],
    ['analysis.py', 'print("Source file")'],
  ])('renders %s as read-only source on mobile', async (name, text) => {
    const { page, errors } = await mount(
      [
        {
          name,
          preview: {
            kind: 'text',
            mediaType: 'text/plain',
            text,
            offset: 1,
            lines: 1,
            eof: true,
          },
        },
      ],
      390,
    );
    try {
      await page.getByText(text, { exact: true }).waitFor();
      expect(await page.locator('img, iframe, object, embed').count()).toBe(0);
      expect(await page.locator('[contenteditable="true"]').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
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
