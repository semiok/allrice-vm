import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:http';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeReferenceShortId } from '@allrice/contracts';
import type { Browser, Page } from 'playwright-core';
import type { PanelDataState } from '../../../../packages/dsh-web-composition/tests/fixtures/employee-panels/employee-panel-data-types';

// Business data is an explicit in-browser contract substitute. Product panels,
// hooks, forms, actions and native document components are the actual code.
// This suite proves neither authenticated BFF/PG nor production storage effects.
const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;
const environments = [
  { width: 1440, theme: 'light' },
  { width: 1440, theme: 'dark' },
  { width: 390, theme: 'light' },
  { width: 390, theme: 'dark' },
] as const;
const root = (page: Page) =>
  page.getByRole('main', { name: '资料成果真实组件' });
const evidence = (page: Page) =>
  page.evaluate(() => window.__panelDataFixture.evidence());
const control = (
  page: Page,
  state: PanelDataState,
  kind: 'files' | 'materials',
) =>
  page.evaluate(
    ({ state, kind }) => {
      window.__panelDataFixture.setState(state);
      window.__panelDataFixture.setKind(kind);
    },
    { state, kind },
  );
const readLayout = (page: Page) =>
  root(page).evaluate((node) => {
    const search = node.querySelector<HTMLElement>('[data-search-field]');
    const panel = search?.closest('section')?.getBoundingClientRect();
    const inspect = (selector: string) => {
      const element = node.querySelector<HTMLElement>(selector);
      if (!element) return null;
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        tag: element.tagName,
        className: element.className,
        width: box.width,
        height: box.height,
        top: panel ? box.top - panel.top : null,
        left: panel ? box.left - panel.left : null,
        right: panel ? panel.right - box.right : null,
        alignContent: style.alignContent,
        radius: style.borderTopLeftRadius,
        fontSize: style.fontSize,
        display: style.display,
        visibility: style.visibility,
        cssWidth: style.width,
        minWidth: style.minWidth,
        flex: style.flex,
      };
    };
    return {
      select: inspect('[data-select-field]'),
      selectControl: inspect('[data-select-field] > select'),
      search: inspect('[data-search-field]'),
      tabs: inspect('[role="tablist"]'),
      input: inspect('input[type="search"]'),
      upload: inspect('[data-search-field] + button'),
      root: { width: node.clientWidth, scrollWidth: node.scrollWidth },
      stylesheets: [...document.styleSheets].map((sheet) => ({
        href: sheet.href,
        disabled: sheet.disabled,
      })),
    };
  });
const firstFile = '第四季度销售口径说明.pdf';
const uid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

suite(
  'MET-282 bound contract -> real materials and deliverables components',
  () => {
    let browser: Browser, server: Server, origin: string;
    const evidenceName = process.env.ALLRICE_RUN_DSH_UI_DETAIL_EVIDENCE;
    const output = resolve(
      process.env.ALLRICE_PANEL_DATA_ARTIFACT_DIR ??
        (evidenceName
          ? join(process.env.HOME!, '..', 'evidence', evidenceName, 'details')
          : '.local/employee-panel-data-browser'),
    );
    beforeAll(async () => {
      await mkdir(output, { recursive: true });
      const require = createRequire(import.meta.url);
      const { build } =
        await import('../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture');
      const built = await build({
        absWorkingDir: process.cwd(),
        entryPoints: [
          'packages/dsh-web-composition/tests/fixtures/employee-panels/employee-panel-data-page.tsx',
        ],
        bundle: true,
        format: 'esm',
        splitting: true,
        platform: 'browser',
        write: false,
        metafile: true,
        outdir: '/unused-employee-panel-data',
        jsx: 'automatic',
        loader: {
          '.woff2': 'dataurl',
          '.woff': 'dataurl',
          '.ttf': 'dataurl',
          '.svg': 'dataurl',
        },
        define: { 'process.env.NODE_ENV': '"production"' },
      });
      await mkdir(join(output, 'fixture-assets'), { recursive: true });
      for (const file of built.outputFiles)
        await writeFile(
          join(output, 'fixture-assets', file.path.split('/').at(-1)!),
          file.contents,
        );
      await writeFile(
        join(output, 'fixture-build.json'),
        JSON.stringify(built.metafile, null, 2),
      );
      const assets = new Map<string, Uint8Array>(
        built.outputFiles.map(
          (file: { path: string; contents: Uint8Array }) => [
            file.path.slice(file.path.lastIndexOf('/')),
            file.contents,
          ],
        ),
      );
      server = createServer((request, response) => {
        const path = new URL(request.url!, origin).pathname;
        const asset = assets.get(path);
        if (asset) {
          response.writeHead(200, {
            'Content-Type': path.endsWith('.css')
              ? 'text/css'
              : 'application/javascript',
          });
          response.end(asset);
        } else if (path === '/') {
          response.writeHead(200, { 'Content-Type': 'text/html' });
          response.end(
            '<!doctype html><html lang="zh-CN" data-allrice-framework="v2"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/employee-panel-data-page.css"></head><body><div id="root"></div><script type="module" src="/employee-panel-data-page.js"></script></body></html>',
          );
        } else {
          response.writeHead(404);
          response.end();
        }
      });
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const { chromium } = require('playwright-core');
      const executablePath =
        process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
        (process.platform === 'darwin'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : undefined);
      browser = await chromium.launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
      });
      await writeFile(
        join(output, 'environment.json'),
        JSON.stringify(
          {
            head: execFileSync('git', ['rev-parse', 'HEAD'], {
              encoding: 'utf8',
            }).trim(),
            browser: browser.version(),
            os: process.platform,
            dpr: 1,
            data: 'explicit synthetic contract; no authenticated BFF/storage',
            components: 'current product components; unchanged rev2 CSS',
            environments,
          },
          null,
          2,
        ),
      );
    }, 60_000);
    afterAll(async () => {
      await browser?.close();
      server?.closeAllConnections();
      if (server) await new Promise<void>((done) => server.close(() => done()));
    });

    it.each(['scoped', 'standalone'])(
      'distinguishes native delivery denial from unarchived files across tabs (%s)',
      async (mode) => {
        const page = await browser.newPage();
        const statuses = [403, 404, 401];
        const requests: string[] = [];
        let releaseMissing!: () => void;
        const missing = new Promise<void>((resolve) => {
          releaseMissing = resolve;
        });
        const denied = page.getByText('无权访问', { exact: true });
        const unarchived = page.getByText('未找到这次交付对应的已归档版本。', {
          exact: true,
        });
        try {
          await page.route('**/deliverables/native?*', async (route) => {
            const status = statuses[requests.length]!;
            requests.push(route.request().method());
            if (status === 404) await missing;
            await route.fulfill({
              status,
              headers: {
                'x-allrice-panel-access-loss':
                  status === 401 ? 'login' : 'item',
              },
              json: {},
            });
          });
          await page.goto(origin + '/?nativeDelivery=' + mode + '#private.md');
          await denied.waitFor();
          expect(await unarchived.count()).toBe(0);
          const cache = () =>
            page.evaluate(() => window.__nativeDeliveryCache.snapshot());
          if (mode === 'scoped') {
            expect((await cache()).revision).toBeGreaterThan(0);
            await page.evaluate(() => window.__nativeDeliveryCache.warm());
          }
          const before = mode === 'scoped' ? await cache() : undefined;
          if (before)
            expect(before).toMatchObject({
              pending: true,
              cached: true,
              aborted: false,
            });
          await page.evaluate(() => {
            location.hash = 'missing.md';
          });
          await page
            .getByRole('status', { name: '正在读取交付成果…' })
            .waitFor();
          expect(await denied.count()).toBe(0);
          releaseMissing();
          await unarchived.waitFor();
          expect(await denied.count()).toBe(0);
          if (before) expect(await cache()).toEqual(before);
          await page.evaluate(() => {
            location.hash = 'expired.md';
          });
          await denied.waitFor();
          expect(await unarchived.count()).toBe(0);
          if (before)
            expect(await cache()).toMatchObject({
              pending: false,
              cached: false,
              aborted: true,
            });
          expect(requests).toEqual(['GET', 'GET', 'GET']);
        } finally {
          releaseMissing();
          await page.close();
        }
      },
    );

    it('retires only an unavailable material selection and keeps that revision disabled across remounts', async () => {
      const page = await browser.newPage();
      const panel = root(page);
      const row = panel.locator('article').filter({ hasText: firstFile });
      const open = row.getByRole('button', { name: firstFile, exact: true });
      const quote = row.getByRole('button', { name: '引用到对话' });
      const menu = row.getByRole('button', { name: '资料选项 ' + firstFile });
      const preview = () =>
        page.evaluate(() => window.__panelDataFixture.hasMaterialPreview());
      const loads = async () =>
        (await evidence(page)).calls.filter(
          (c) => c.method === 'queryMaterials',
        ).length;
      let selections = 0;
      try {
        await page.route('**/materials/revisions/*/selection?*', (route) => {
          const status = [409, 500, 409][selections++]!;
          return route.fulfill({
            status,
            json:
              selections === 3
                ? {
                    error: {
                      code: 'REFERENCE_SELECTION_UNAVAILABLE',
                      message: 'lost',
                      requestId: uid(800),
                      retryable: false,
                      referenceRevisionIds: [uid(200)],
                    },
                  }
                : {},
          });
        });
        await page.goto(origin + '/?httpSelection');
        await page.evaluate(() =>
          window.__panelDataFixture.openPublicationScope(false),
        );
        await open.click();
        await expect.poll(preview).toBe(true);
        await panel
          .getByRole('button', { name: '‹ 企业资料', exact: true })
          .click();
        for (const status of [409, 500]) {
          await quote.click();
          await panel
            .getByRole('alert')
            .filter({ hasText: '(' + status + ')' })
            .waitFor();
          expect(await loads()).toBe(1);
          expect(await preview()).toBe(true);
          expect(await quote.isEnabled()).toBe(true);
        }
        await quote.click();
        await panel
          .getByRole('alert')
          .filter({ hasText: '引用失败，文件可能被调整权限或移除' })
          .waitFor();
        const checkDenied = async () => {
          await open.waitFor();
          expect(await open.isDisabled()).toBe(true);
          expect(await quote.isDisabled()).toBe(true);
          expect(await menu.isDisabled()).toBe(true);
          expect(
            await panel
              .getByRole('button', { name: '客户周报模板.docx', exact: true })
              .isEnabled(),
          ).toBe(true);
          expect(await preview()).toBe(false);
          expect(await loads()).toBe(2);
        };
        await checkDenied();
        await page.evaluate(() => window.__panelDataFixture.setKind('files'));
        await panel.getByRole('region', { name: '交付成果' }).waitFor();
        await page.evaluate(() =>
          window.__panelDataFixture.setKind('materials'),
        );
        await checkDenied();
        expect(selections).toBe(3);
        expect((await evidence(page)).used).toEqual([]);
      } finally {
        await page.close();
      }
    });

    it.each([1440, 390])(
      'explains disabled enterprise material quote controls at %ipx',
      async (width) => {
        const page = await browser.newPage({
          viewport: { width, height: 900 },
        });
        page.setDefaultTimeout(6_000);
        const panel = root(page);
        const examples = [
          [firstFile, '当前格式暂不支持全文检索，暂不可引用到对话。'],
          ['客户周报模板.docx', '资料正在处理中，完成后可引用。'],
          ['销售复盘与行动清单.md', '资料处理失败，重新处理成功后可引用。'],
        ] as const;
        try {
          await page.goto(origin + '/?quoteProcessingReasons');
          await control(page, 'list', 'materials');
          for (const [name, reason] of examples) {
            const open = panel.getByRole('button', { name, exact: true });
            const inRow = open.locator('..').getByRole('button', {
              name: '引用到对话',
              exact: true,
            });
            await inRow.waitFor();
            expect(await inRow.isDisabled()).toBe(true);
            expect(await inRow.getAttribute('aria-description')).toBe(reason);
            await inRow.locator('..').hover();
            const tooltip = page
              .getByRole('tooltip')
              .filter({ hasText: reason });
            await tooltip.waitFor();

            await open.click();
            await tooltip.waitFor({ state: 'hidden' });
            const inDetail = panel
              .locator('header[aria-label="文件操作"]')
              .getByRole('button', { name: '引用到对话', exact: true });
            await inDetail.waitFor();
            expect(await inDetail.isDisabled()).toBe(true);
            expect(await inDetail.getAttribute('aria-description')).toBe(
              reason,
            );
            await page.keyboard.press('Tab');
            await inDetail.focus();
            expect(
              await inDetail.evaluate(
                (node) => node === document.activeElement,
              ),
            ).toBe(true);
            await tooltip.waitFor();
            await panel
              .getByRole('button', { name: '‹ 企业资料', exact: true })
              .click();
          }
          expect((await evidence(page)).used).toEqual([]);
        } finally {
          await page.close();
        }
      },
    );

    it.each(environments)(
      '$width/$theme: shares native detail controls and centers a held preview',
      async ({ width, theme }) => {
        const page = await browser.newPage({
          viewport: { width, height: 900 },
          deviceScaleFactor: 1,
          reducedMotion: 'reduce',
        });
        const panel = root(page);
        const toolbar = panel.locator('header[aria-label="文件操作"]');
        const openFile = (name: string) =>
          panel.getByRole('button', { name, exact: true }).click();
        const capture = (name: string) =>
          panel.screenshot({
            path: join(output, `${width}-${theme}-${name}.png`),
            animations: 'disabled',
          });
        const loading = panel.getByRole('status', {
          name: '正在加载文件预览…',
          exact: true,
        });
        const expectCenteredLoading = async () => {
          await loading.waitFor();
          const metrics = await loading.evaluate((node) => {
            const rect = node.getBoundingClientRect();
            const label = node.lastElementChild!.getBoundingClientRect();
            const spinner = node
              .querySelector('[data-state="ongoing"]')!
              .getBoundingClientRect();
            const style = getComputedStyle(node);
            return {
              height: rect.height,
              font: style.fontSize,
              xOffset: Math.abs(
                label.x + label.width / 2 - rect.x - rect.width / 2,
              ),
              yOffset: Math.abs(
                (spinner.y + label.bottom) / 2 - rect.y - rect.height / 2,
              ),
              spinnerWidth: spinner.width,
            };
          });
          expect(metrics.height).toBeGreaterThan(300);
          expect(['13px', '14px']).toContain(metrics.font);
          expect(metrics.xOffset).toBeLessThanOrEqual(0.5);
          expect(metrics.yOffset).toBeLessThanOrEqual(0.5);
          expect(metrics.spinnerWidth).toBe(28);
        };
        const back = (label: string) =>
          panel.getByRole('button', { name: `‹ ${label}`, exact: true });
        const backStyle = (label: string) =>
          back(label).evaluate((button) => {
            const style = getComputedStyle(button);
            const icon = button.querySelector('svg')!;
            return {
              font: style.font,
              margin: style.margin,
              padding: style.padding,
              gap: style.gap,
              color: style.color,
              background: style.backgroundColor,
              border: style.borderWidth,
              radius: style.borderRadius,
              barHeight: button.parentElement!.getBoundingClientRect().height,
              divider: getComputedStyle(button.parentElement!)
                .borderBottomWidth,
              icon: icon.outerHTML,
            };
          });
        const expectToolbar = async (names: string[]) => {
          for (const name of names) {
            const button = toolbar.getByRole('button', { name, exact: true });
            await button.waitFor();
            expect(
              await button.evaluate((node) => {
                const rect = node.getBoundingClientRect();
                const svg = node.querySelector('svg')!.getBoundingClientRect();
                return [
                  rect.width,
                  rect.height,
                  getComputedStyle(node).borderRadius,
                  svg.width,
                  svg.height,
                ];
              }),
            ).toEqual([28, 28, '8px', 16, 16]);
            if (name === '收藏' || name === '添加为企业资料') {
              expect(
                await button
                  .locator('svg path')
                  .first()
                  .evaluate((path) => {
                    const style = getComputedStyle(path);
                    return [style.strokeWidth, style.vectorEffect];
                  }),
              ).toEqual(['1.5px', 'none']);
            }
          }
        };
        try {
          await page.goto(origin + '/?theme=' + theme);
          await panel
            .getByRole('button', { name: firstFile, exact: true })
            .waitFor();
          await page.evaluate(() =>
            window.__panelDataFixture.holdPreview('listDeliverables'),
          );
          await openFile(firstFile);
          await expectCenteredLoading();
          await page.evaluate(() => {
            window.__panelDataFixture.finishPreview();
            window.__panelDataFixture.holdPreview('previewDeliverable');
          });
          await toolbar.waitFor();
          await expectCenteredLoading();
          await capture('detail-preview-loading');
          await page.evaluate(() => window.__panelDataFixture.finishPreview());
          await panel
            .getByText('这是固定文件第一页。', { exact: false })
            .waitFor();
          await expectToolbar([
            '引用到对话',
            '下载',
            '收藏',
            '添加为企业资料',
            '更多文件操作',
          ]);
          const filesBack = await backStyle('交付成果');
          expect(filesBack).toMatchObject({
            background: 'rgba(0, 0, 0, 0)',
            border: '0px',
            radius: '8px',
            barHeight: 36,
            divider: '1px',
          });
          await capture('deliverables-detail');
          await page.evaluate(() =>
            window.__panelDataFixture.setLegacyPanel(true),
          );
          await expect.poll(() => backStyle('交付成果')).toEqual(filesBack);
          await page.evaluate(() =>
            window.__panelDataFixture.setLegacyPanel(false),
          );
          await toolbar.getByRole('button', { name: '更多文件操作' }).click();
          await page.getByRole('menuitem', { name: '查看源文本' }).waitFor();
          await page.keyboard.press('Escape');
          await page
            .getByRole('menuitem', { name: '查看源文本' })
            .waitFor({ state: 'hidden' });
          await back('交付成果').click();
          await panel.getByRole('searchbox', { name: '查找文件' }).waitFor();

          await control(page, 'list', 'materials');
          await panel
            .getByRole('button', { name: firstFile, exact: true })
            .waitFor();
          await page.evaluate(() =>
            window.__panelDataFixture.holdPreview('previewMaterial'),
          );
          await openFile(firstFile);
          await expectCenteredLoading();
          await page.evaluate(() => window.__panelDataFixture.finishPreview());
          await panel
            .getByText('这是固定文件第一页。', { exact: false })
            .waitFor();
          await expectToolbar([
            '引用到对话',
            '下载',
            '复制链接',
            '编辑资料',
            '撤销资料',
          ]);
          expect(await backStyle('企业资料')).toEqual(filesBack);
          await capture('materials-detail');
          await page.evaluate(() =>
            window.__panelDataFixture.setLegacyPanel(true),
          );
          await expect.poll(() => backStyle('企业资料')).toEqual(filesBack);
          await back('企业资料').click();
          await panel
            .getByRole('searchbox', { name: '查找资料（文件名、用途、正文）' })
            .waitFor();
        } finally {
          await page.close();
        }
      },
    );

    it.each([
      { status: 403 },
      { status: 409, code: 'EMPLOYEE_INSTANCE_ARCHIVED' },
    ])(
      'removes file contents and actions after the terminal metadata status $status',
      async ({ status, code }) => {
        const page = await browser.newPage();
        try {
          await page.goto(origin);
          await root(page).getByText(firstFile, { exact: true }).click();
          await root(page)
            .getByText('这是固定文件第一页。', { exact: false })
            .waitFor();
          await page.evaluate(
            ({ status, code }) =>
              window.__panelDataFixture.refusePreview(status, code),
            { status, code },
          );
          await root(page).getByText('无权访问', { exact: true }).waitFor();
          expect(
            await root(page)
              .getByText('这是固定文件第一页。', { exact: false })
              .count(),
          ).toBe(0);
          expect(
            await root(page).locator('header[aria-label="文件操作"]').count(),
          ).toBe(0);
          expect(
            (await evidence(page)).calls.filter(
              (call) =>
                call.method === 'listDeliverables' &&
                (call.input as { objectId?: string }).objectId,
            ),
          ).toHaveLength(2);
        } finally {
          await page.close();
        }
      },
    );

    it('shows a 404 from the publication download and clears the shared catalog', async () => {
      const page = await browser.newPage();
      const downloads: string[] = [];
      page.on('download', (download) =>
        downloads.push(download.suggestedFilename()),
      );
      try {
        await page.goto(origin);
        await page.evaluate(() =>
          window.__panelDataFixture.openPublicationScope(true),
        );
        const row = root(page).getByRole('button', {
          name: '资料选项 客户周报模板.docx',
        });
        await row.click();
        await page.getByRole('menuitem', { name: '删除资料' }).click();
        const dialog = page.getByRole('dialog', { name: '删除这份企业资料？' });
        await page.evaluate(() => {
          window.__panelDataFixture.withdrawOnMaterialRead('downloadMaterial');
          window.__panelDataFixture.holdPreview('queryMaterials');
        });
        await dialog.getByRole('button', { name: '先下载' }).click();
        await dialog
          .getByRole('alert')
          .filter({ hasText: '此资料版本已不可用。' })
          .waitFor();
        await dialog.getByRole('button', { name: '取消' }).click();
        await dialog.waitFor({ state: 'hidden' });
        expect(await row.count()).toBe(0);
        await page.evaluate(() => window.__panelDataFixture.finishPreview());
        await root(page).getByText('还没有企业资料', { exact: true }).waitFor();
        expect(downloads).toEqual([]);
        expect(
          (await evidence(page)).calls.filter(
            ({ method }) => method === 'downloadMaterial',
          ),
        ).toHaveLength(1);
      } finally {
        await page.close();
      }
    });

    it.each(['standalone', 'hosted', '401'] as const)(
      'retires an in-flight publication on access loss (%s)',
      async (mode) => {
        const page = await browser.newPage();
        try {
          await page.goto(origin);
          await page.evaluate((mode) => {
            const fixture = window.__panelDataFixture;
            fixture.openPublicationScope(mode === 'hosted');
            if (mode === '401') fixture.rejectNextPublication(401);
            else fixture.holdPublication();
            window.addEventListener('allrice:workbench-files-changed', () => {
              document.documentElement.dataset.published = 'true';
            });
          }, mode);
          const upload = root(page).getByRole('button', {
            name: '上传',
            exact: true,
          });
          await upload.click();
          const dialog = page.getByRole('dialog', { name: '上传企业资料' });
          await dialog.getByLabel('选择文件', { exact: true }).setInputFiles({
            name: '原授权.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from('original'),
          });
          const close = dialog.getByRole('button', {
            name: '关闭',
            exact: true,
          });
          await dialog
            .getByRole('button', { name: '发布', exact: true })
            .click();
          if (mode !== '401') {
            await page.waitForFunction(() =>
              window.__panelDataFixture
                .evidence()
                .calls.some(({ method }) => method === 'publishUpload'),
            );
            expect(await close.isDisabled()).toBe(true);
            await page.evaluate(() =>
              window.__panelDataFixture.denyPublicationScope(),
            );
          }
          if (mode !== 'hosted') {
            await dialog
              .getByRole('alert')
              .filter({ hasText: '无权访问' })
              .waitFor();
            expect(await close.isEnabled()).toBe(true);
            expect(await dialog.locator('[aria-busy="true"]').count()).toBe(0);
            expect(
              await dialog
                .getByRole('button', { name: '发布', exact: true })
                .isDisabled(),
            ).toBe(true);
            await close.click();
          }
          await dialog.waitFor({ state: 'hidden' });
          await root(page).getByText('无权访问', { exact: true }).waitFor();
          const writes = async () =>
            (await evidence(page)).calls.filter(
              ({ method }) => method === 'publishUpload',
            );
          expect(await writes()).toEqual([
            expect.objectContaining({ aborted: true }),
          ]);
          if (mode === 'hosted') {
            // Same panel identity, fresh authority. The revoked upload must not reopen.
            await page.evaluate(() =>
              window.__panelDataFixture.openPublicationScope(true),
            );
            await upload.waitFor();
            expect(await dialog.count()).toBe(0);
          }
          await page.evaluate(() =>
            window.__panelDataFixture.finishPublication(),
          );
          await page.evaluate(
            () =>
              new Promise<void>((done) => requestAnimationFrame(() => done())),
          );
          expect(
            await page.locator('html').getAttribute('data-published'),
          ).toBeNull();
          expect(await writes()).toHaveLength(1);
          if (mode === 'hosted') {
            await upload.click();
            await dialog.waitFor();
            expect(await dialog.getByText('已选：原授权.txt').count()).toBe(0);
            await close.click();
          }
        } finally {
          await page.close();
        }
      },
    );

    it('reopens cleanly and retries the original publication through the normal button without a duplicate upload', async () => {
      const page = await browser.newPage();
      try {
        await page.goto(origin);
        await page
          .getByRole('button', { name: '企业资料', exact: true })
          .click();
        await page.evaluate(() =>
          window.__panelDataFixture.losePublicationReply(),
        );
        const open = () =>
          root(page).getByRole('button', { name: '上传', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: '上传企业资料' });
        const choose = () =>
          dialog.getByLabel('选择文件', { exact: true }).setInputFiles({
            name: '上传回归.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from('same canonical write'),
          });
        const publish = () =>
          dialog.getByRole('button', { name: '发布', exact: true }).click();
        await open();
        await choose();
        await publish();
        await dialog.getByText('上传中断，请重试。', { exact: true }).waitFor();
        await dialog.getByRole('button', { name: '取消', exact: true }).click();
        await open();
        await dialog.getByRole('textbox').waitFor();
        expect(await dialog.getByRole('alert').count()).toBe(0);
        expect(await dialog.getByRole('button', { name: /核对/ }).count()).toBe(
          0,
        );
        await expect
          .poll(
            async () =>
              (await evidence(page)).calls.filter(
                ({ method }) => method === 'readWriteReceipt',
              ).length,
          )
          .toBe(1);
        await page.evaluate(() => window.__panelDataFixture.finishReceipt());
        await choose();
        await publish();
        await dialog.waitFor({ state: 'hidden' });
        const calls = (await evidence(page)).calls;
        const uploads = calls.filter((call) => call.method === 'publishUpload');
        expect(uploads).toHaveLength(1);
        const requestId = (uploads[0]!.input as { requestId: string })
          .requestId;
        expect(await page.getByText(requestId, { exact: false }).count()).toBe(
          0,
        );
        expect(
          calls
            .filter((call) => call.method === 'readWriteReceipt')
            .map(({ input }) => input),
        ).toEqual([
          expect.objectContaining({ requestId, operation: 'publish-upload' }),
          expect.objectContaining({ requestId, operation: 'publish-upload' }),
        ]);
      } finally {
        await page.close();
      }
    });

    it('shows the file limit and disables the publishing button until the upload completes', async () => {
      const page = await browser.newPage();
      const folder = await mkdtemp(join(tmpdir(), 'allrice-material-limit-'));
      const oversized = join(folder, '过大的资料.txt');
      try {
        await writeFile(oversized, '');
        await truncate(oversized, 50 * 1024 ** 2 + 1);
        await page.goto(origin);
        await page
          .getByRole('button', { name: '企业资料', exact: true })
          .click();
        await root(page)
          .getByRole('button', { name: '上传', exact: true })
          .click();
        const dialog = page.getByRole('dialog', { name: '上传企业资料' });
        const input = dialog.getByLabel('选择文件', { exact: true });
        const publish = dialog.getByRole('button', {
          name: '发布',
          exact: true,
        });
        const limit = dialog.getByText('文件超过 50 MB 上限。', {
          exact: true,
        });
        const choose = () =>
          input.setInputFiles({
            name: '普通资料.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from('可以上传的资料'),
          });
        await input.setInputFiles(oversized);
        await limit.waitFor();
        expect(await publish.isDisabled()).toBe(true);
        expect(
          (await evidence(page)).calls.filter(
            ({ method }) => method === 'publishUpload',
          ),
        ).toHaveLength(0);
        await choose();
        expect(await limit.count()).toBe(0);
        await page.evaluate(() =>
          window.__panelDataFixture.rejectNextPublication(400),
        );
        await publish.click();
        await dialog.getByText('上传中断，请重试。', { exact: true }).waitFor();
        await page.evaluate(() => window.__panelDataFixture.holdPublication());
        await publish.click();
        const publishing = dialog.getByRole('button', {
          name: '发布中...',
          exact: true,
        });
        await publishing.waitFor();
        expect(await publishing.isDisabled()).toBe(true);
        expect(await publishing.getAttribute('aria-busy')).toBe('true');
        await page.screenshot({
          path: join(output, 'publication-pending.png'),
        });
        await page.evaluate(() =>
          window.__panelDataFixture.finishPublication(),
        );
        await dialog.waitFor({ state: 'hidden' });
        await root(page).getByText('普通资料.txt', { exact: true }).waitFor();
        expect(
          (await evidence(page)).calls.filter(
            ({ method }) => method === 'publishUpload',
          ),
        ).toHaveLength(2);
      } finally {
        await page.close();
        await rm(folder, { recursive: true });
      }
    });

    it('keeps two different intents and permits the second while the first receipt GET is held', async () => {
      const page = await browser.newPage();
      const dialog = page.getByRole('dialog', { name: '上传企业资料' });
      const writes = async () =>
        (await evidence(page)).calls
          .filter((call) => call.method === 'publishUpload')
          .map(
            (call) =>
              call.input as {
                requestId: string;
                purpose: string;
                audience: { scope: string };
              },
          );
      const inquiries = async () =>
        (await evidence(page)).calls
          .filter((call) => call.method === 'readWriteReceipt')
          .map((call) => (call.input as { requestId: string }).requestId);
      const open = () =>
        root(page).getByRole('button', { name: '上传', exact: true }).click();
      async function chooseMaterials() {
        await page
          .getByRole('button', { name: '企业资料', exact: true })
          .click();
      }
      async function selectFile() {
        await dialog.getByLabel('选择文件', { exact: true }).setInputFiles({
          name: '同一个文件.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('相同字节'),
        });
      }
      try {
        await page.goto(origin);
        await chooseMaterials();
        await page.evaluate(() =>
          window.__panelDataFixture.losePublicationReply(),
        );
        await open();
        await selectFile();
        await dialog.getByRole('radio', { name: '全公司' }).check();
        await dialog.getByRole('textbox').fill('A 的用途');
        await dialog.getByRole('button', { name: '发布', exact: true }).click();
        await dialog.getByRole('alert').waitFor();
        await dialog.getByRole('button', { name: '取消', exact: true }).click();
        const [a] = await writes();
        expect(a).toMatchObject({
          purpose: 'A 的用途',
          audience: { scope: 'company' },
        });
        await page.evaluate(() => window.__panelDataFixture.holdReceipt());
        await open();
        await expect.poll(inquiries).toEqual([a!.requestId]);
        await selectFile();
        await dialog.getByRole('radio', { name: '仅自己' }).check();
        await dialog.getByRole('textbox').fill('B 的用途');
        const publish = dialog.getByRole('button', {
          name: '发布',
          exact: true,
        });
        expect(await publish.isEnabled()).toBe(true);
        await publish.click();
        await expect.poll(async () => (await writes()).length).toBe(2);
        const [, b] = await writes();
        expect(b).toMatchObject({
          purpose: 'B 的用途',
          audience: { scope: 'personal' },
        });
        expect(b!.requestId).not.toBe(a!.requestId);
        expect(await inquiries()).toEqual([a!.requestId]);
        expect(await dialog.getByRole('button', { name: /核对/ }).count()).toBe(
          0,
        );
        await page.reload();
        await chooseMaterials();
        await page.evaluate(() => window.__panelDataFixture.holdReceipt());
        await open();
        await expect.poll(inquiries).toEqual([b!.requestId, a!.requestId]);
        expect(await writes()).toEqual([]);
        // Keep the original reads held while replacing the dialog identity.
        for (const scope of [
          { employee: uid(99), thread: uid(7), viewer: uid(1) },
          { employee: uid(3), thread: uid(98), viewer: uid(1) },
          { employee: uid(3), thread: uid(7), viewer: uid(97) },
        ]) {
          const previous = await dialog.elementHandle();
          await page.evaluate(({ employee, thread, viewer }) => {
            window.__panelDataFixture.selectReceiptScope(employee, thread);
            window.__panelDataFixture.selectReceiptViewer(viewer);
          }, scope);
          await expect
            .poll(() => previous!.evaluate((node) => node.isConnected))
            .toBe(false);
          await previous?.dispose();
          expect(await dialog.getByRole('alert').count()).toBe(0);
          expect(await inquiries()).toEqual([b!.requestId, a!.requestId]);
        }
        await page.evaluate(() => window.__panelDataFixture.finishReceipt());
        expect(await dialog.getByRole('alert').count()).toBe(0);
        expect(await writes()).toEqual([]);
      } finally {
        await page.close();
      }
    });

    it('uses the request present at click time when its receipt completes during the same intent hash', async () => {
      const page = await browser.newPage();
      const dialog = page.getByRole('dialog', { name: '上传企业资料' });
      const upload = root(page).getByRole('button', {
        name: '上传',
        exact: true,
      });
      const publish = dialog.getByRole('button', { name: '发布', exact: true });
      const choose = () =>
        dialog.getByLabel('选择文件', { exact: true }).setInputFiles({
          name: '同一意图.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('原件'),
        });
      try {
        await page.goto(origin);
        await page
          .getByRole('button', { name: '企业资料', exact: true })
          .click();
        await page.evaluate(() =>
          window.__panelDataFixture.losePublicationReply(),
        );
        await upload.click();
        await choose();
        await publish.click();
        await dialog.getByRole('alert').waitFor();
        await dialog.getByRole('button', { name: '取消', exact: true }).click();
        await page.evaluate(() => {
          window.__panelDataFixture.holdReceipt();
          window.addEventListener('allrice:workbench-files-changed', () => {
            document.body.dataset.publicationListRefreshed = 'true';
          });
          const original = crypto.subtle.digest.bind(crypto.subtle);
          crypto.subtle.digest = async (algorithm, bytes) => {
            document.body.dataset.publicationHashHeld = 'true';
            await new Promise<void>((resolve) =>
              window.addEventListener(
                'release-publication-hash',
                () => resolve(),
                { once: true },
              ),
            );
            return original(algorithm, bytes);
          };
        });
        await upload.click();
        await expect
          .poll(
            async () =>
              (await evidence(page)).calls.filter(
                (call) => call.method === 'readWriteReceipt',
              ).length,
          )
          .toBe(1);
        await choose();
        await publish.click();
        await page.waitForFunction(
          () => document.body.dataset.publicationHashHeld === 'true',
        );
        await page.evaluate(() => window.__panelDataFixture.finishReceipt());
        await page.waitForFunction(
          () => document.body.dataset.publicationListRefreshed === 'true',
        );
        await page.evaluate(() =>
          window.dispatchEvent(new Event('release-publication-hash')),
        );
        await dialog.waitFor({ state: 'hidden' });
        const calls = (await evidence(page)).calls;
        const writes = calls.filter((call) => call.method === 'publishUpload');
        expect(writes).toHaveLength(1);
        const originalRequest = (writes[0]!.input as { requestId: string })
          .requestId;
        expect(
          calls
            .filter((call) => call.method === 'readWriteReceipt')
            .map((call) => (call.input as { requestId: string }).requestId),
        ).toEqual([originalRequest, originalRequest]);
        await expect.poll(() => dialog.getByRole('alert').count()).toBe(0);
      } finally {
        await page.close();
      }
    });

    it('blocks the POST if session storage refuses the original key', async () => {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          const write = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            if (key.startsWith('allrice:publication-receipts:v2:'))
              throw new DOMException(
                'Storage is unavailable',
                'QuotaExceededError',
              );
            write.call(this, key, value);
          };
        });
        await page.goto(origin);
        await page
          .getByRole('button', { name: '企业资料', exact: true })
          .click();
        await root(page)
          .getByRole('button', { name: '上传', exact: true })
          .click();
        const dialog = page.getByRole('dialog', { name: '上传企业资料' });
        await dialog.getByLabel('选择文件', { exact: true }).setInputFiles({
          name: '未获保留的发布.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('内容'),
        });
        await dialog.getByRole('button', { name: '发布', exact: true }).click();
        await dialog.getByText('上传中断，请重试。', { exact: true }).waitFor();
        expect(
          (await evidence(page)).calls.filter(
            (call) => call.method === 'publishUpload',
          ),
        ).toEqual([]);
      } finally {
        await page.close();
      }
    });

    it('allows the same intent after a definitive rejection even when removing its local receipt fails', async () => {
      const page = await browser.newPage();
      const dialog = page.getByRole('dialog', { name: '上传企业资料' });
      const publish = dialog.getByRole('button', { name: '发布', exact: true });
      try {
        await page.goto(origin);
        await page
          .getByRole('button', { name: '企业资料', exact: true })
          .click();
        await root(page)
          .getByRole('button', { name: '上传', exact: true })
          .click();
        await dialog.getByLabel('选择文件', { exact: true }).setInputFiles({
          name: '真实拒绝后重新提交.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('相同的发布意图'),
        });
        await page.evaluate(() => {
          window.__panelDataFixture.rejectNextPublication();
          const remove = Storage.prototype.removeItem;
          Storage.prototype.removeItem = function (key) {
            if (key.startsWith('allrice:publication-receipts:v2:'))
              throw new DOMException(
                'Cannot remove old receipt',
                'QuotaExceededError',
              );
            remove.call(this, key);
          };
        });
        await publish.click();
        await dialog.getByText('上传中断，请重试。', { exact: true }).waitFor();
        expect(
          await dialog
            .getByRole('button', { name: '核对结果', exact: true })
            .count(),
        ).toBe(0);
        await publish.click();
        await dialog.waitFor({ state: 'hidden' });
        const calls = (await evidence(page)).calls;
        const ids = calls
          .filter(({ method }) => method === 'publishUpload')
          .map(({ input }) => (input as { requestId: string }).requestId);
        expect(ids).toHaveLength(2);
        expect(ids[0]).not.toBe(ids[1]);
        expect(
          calls.filter(({ method }) => method === 'readWriteReceipt'),
        ).toEqual([]);
      } finally {
        await page.close();
      }
    });

    it.each(environments)(
      '$width/$theme: prepares file references inline without moving the list',
      async ({ width, theme }) => {
        const page = await browser.newPage({
          viewport: { width, height: 900 },
          deviceScaleFactor: 1,
          reducedMotion: 'reduce',
        });
        const panel = root(page);
        const rows = panel.locator('[data-native-file-row]');
        const row = rows.filter({ hasText: firstFile }).first();
        const cancel = panel.getByRole('button', {
          name: '取消等待',
          exact: true,
        });
        const screenshot = (state: string) =>
          panel.screenshot({
            path: join(output, `${width}-${theme}-reference-${state}.png`),
            animations: 'disabled',
          });
        const layout = () =>
          rows.evaluateAll((entries) => {
            const box = (element: Element) =>
              element.getBoundingClientRect().toJSON();
            const list = entries[0]!.parentElement!;
            return {
              list: box(list),
              scrollHeight: list.scrollHeight,
              scrollTop: list.scrollTop,
              rows: entries.map((entry) => ({
                box: box(entry),
                actions: [
                  ...entry.querySelectorAll(
                    '[data-file-row-actions] button:not([aria-label="取消等待"])',
                  ),
                ].map(box),
              })),
            };
          });
        try {
          await page.goto(origin + '/?theme=' + theme);
          await row.waitFor();
          let usedCount = 0;
          for (const kind of ['files', 'materials'] as const) {
            await control(page, 'list', kind);
            await panel
              .getByRole('searchbox', {
                name:
                  kind === 'files'
                    ? '查找文件'
                    : '查找资料（文件名、用途、正文）',
              })
              .waitFor();
            await expect.poll(() => rows.count()).toBeGreaterThan(1);
            await row.waitFor();
            await page.evaluate(() =>
              window.__panelDataFixture.holdReferencePreparation(),
            );
            const baseline = await layout();
            const quote = row.getByRole('button', { name: /^引用到对话/ });
            await screenshot(kind + '-before');
            await quote.click();
            const status = row.getByRole('status', {
              name: `正在准备“${firstFile}”…`,
            });
            await status.waitFor();
            await cancel.waitFor();
            expect(await cancel.textContent()).toBe('取消');
            expect(await quote.isDisabled()).toBe(true);
            expect(await layout()).toEqual(baseline);
            expect(
              await cancel.evaluate((button) => ({
                height: button.getBoundingClientRect().height,
                radius: getComputedStyle(button).borderTopLeftRadius,
              })),
            ).toEqual({ height: 28, radius: '8px' });
            await screenshot(kind + '-pending');

            const search = panel.getByRole('searchbox');
            await search.fill('fixture-no-matching-reference');
            await row.waitFor({ state: 'hidden' });
            expect(await cancel.count()).toBe(0);
            await search.clear();
            await cancel.waitFor();
            await cancel.focus();
            await page.keyboard.press('Enter');
            await cancel.waitFor({ state: 'detached' });
            expect(await quote.isEnabled()).toBe(true);
            await expect
              .poll(() =>
                quote.evaluate((node) => node === document.activeElement),
              )
              .toBe(true);
            expect(await layout()).toEqual(baseline);
            expect(
              (await evidence(page)).calls
                .filter(
                  (call) =>
                    call.method ===
                    (kind === 'files' ? 'captureReference' : 'selectMaterial'),
                )
                .at(-1)?.aborted,
            ).toBe(true);
            expect((await evidence(page)).used).toHaveLength(usedCount);

            await quote.click();
            await status.waitFor();
            await cancel.focus();
            expect(await layout()).toEqual(baseline);
            await page.evaluate(() =>
              window.__panelDataFixture.finishReferencePreparation(),
            );
            await cancel.waitFor({ state: 'detached' });
            await expect
              .poll(() =>
                quote.evaluate((node) => node === document.activeElement),
              )
              .toBe(true);
            expect(await layout()).toEqual(baseline);
            expect((await evidence(page)).used).toHaveLength(++usedCount);
            await screenshot(kind + '-complete');
          }

          await control(page, 'list', 'materials');
          await page
            .context()
            .grantPermissions(['clipboard-read', 'clipboard-write']);
          await page.evaluate(() => {
            window.__panelDataFixture.setReferenceExcerpt(
              '销售正文与统计口径对齐，确认每季项目和经营数据。'.repeat(5),
            );
            window.__panelDataFixture.holdReferencePreparation();
          });
          const search = panel.getByRole('searchbox');
          await search.fill('销售正文');
          await row.locator('mark').first().waitFor();
          if (width === 390) {
            await row.evaluate((node) => {
              node.parentElement!.scrollTop = 16;
            });
          }
          const searchIdle = await layout();
          if (width === 390) expect(searchIdle.scrollTop).toBe(16);
          const excerptWidth = () =>
            row
              .locator('mark')
              .first()
              .evaluate(
                (node) =>
                  node.parentElement!.parentElement!.getBoundingClientRect()
                    .width,
              );
          const idleExcerptWidth = await excerptWidth();
          const quoteSearchResult = row.getByRole('button', {
            name: '引用到对话',
            exact: true,
          });
          await quoteSearchResult.click();
          await cancel.waitFor();
          expect(await layout()).toEqual(searchIdle);
          expect(await excerptWidth()).toBe(idleExcerptWidth);
          await screenshot('materials-search-pending');

          await row
            .getByRole('button', { name: '资料选项 ' + firstFile })
            .click();
          await page
            .getByRole('menuitem', { name: '复制链接', exact: true })
            .click();
          await expect
            .poll(
              async () =>
                await page.evaluate(() => navigator.clipboard.readText()),
            )
            .toMatch(/\/r\/[A-Za-z0-9_-]{22}$/);
          expect(await cancel.isVisible()).toBe(true);
          expect(await quoteSearchResult.isDisabled()).toBe(true);
          await cancel.evaluate((button) =>
            button.focus({ preventScroll: true }),
          );
          await page.keyboard.press('Enter');
          expect(await cancel.count()).toBe(0);
          expect(await quoteSearchResult.isEnabled()).toBe(true);
          await expect
            .poll(() =>
              quoteSearchResult.evaluate(
                (node) => node === document.activeElement,
              ),
            )
            .toBe(true);
          expect(await layout()).toEqual(searchIdle);
          expect(await excerptWidth()).toBe(idleExcerptWidth);
          expect(
            (await evidence(page)).calls
              .filter(({ method }) => method === 'selectMaterial')
              .at(-1)?.aborted,
          ).toBe(true);
          expect((await evidence(page)).used).toHaveLength(usedCount);

          await quoteSearchResult.click();
          await cancel.waitFor();
          expect(await layout()).toEqual(searchIdle);
          await page.evaluate(() =>
            window.__panelDataFixture.finishReferencePreparation(),
          );
          await cancel.waitFor({ state: 'detached' });
          expect(await layout()).toEqual(searchIdle);
          expect(await excerptWidth()).toBe(idleExcerptWidth);
          expect((await evidence(page)).used).toHaveLength(++usedCount);
          await screenshot('materials-search-complete');

          await page.evaluate(() =>
            window.__panelDataFixture.holdReferencePreparation(),
          );
          await quoteSearchResult.click();
          await cancel.waitFor();
          await cancel.evaluate((button) =>
            button.focus({ preventScroll: true }),
          );
          await page.evaluate(() =>
            window.__panelDataFixture.setReferenceReadOnly(true),
          );
          await cancel.waitFor({ state: 'detached' });
          expect(await quoteSearchResult.isDisabled()).toBe(true);
          const more = row.getByRole('button', {
            name: '资料选项 ' + firstFile,
          });
          await expect
            .poll(() =>
              more.evaluate((node) => node === document.activeElement),
            )
            .toBe(true);
          await expect
            .poll(
              async () =>
                (await evidence(page)).calls
                  .filter(({ method }) => method === 'selectMaterial')
                  .at(-1)?.aborted,
            )
            .toBe(true);
          expect((await evidence(page)).used).toHaveLength(usedCount);
          await page.evaluate(() =>
            window.__panelDataFixture.setReferenceReadOnly(false),
          );

          await page.evaluate(() =>
            window.__panelDataFixture.holdReferencePreparation(),
          );
          await search.clear();
          await row
            .getByRole('button', { name: firstFile, exact: true })
            .click();
          const materialToolbar = panel.locator(
            'header[aria-label="文件操作"]',
          );
          await materialToolbar
            .getByRole('button', { name: '引用到对话', exact: true })
            .click();
          await materialToolbar
            .getByRole('status', { name: `正在准备“${firstFile}”…` })
            .waitFor();
          await screenshot('materials-preview-pending');
          await materialToolbar
            .getByRole('button', { name: '取消等待', exact: true })
            .click();
          await cancel.waitFor({ state: 'detached' });
          expect(
            await materialToolbar
              .getByRole('button', { name: '引用到对话', exact: true })
              .isEnabled(),
          ).toBe(true);
          expect((await evidence(page)).used).toHaveLength(usedCount);

          await page.evaluate(() =>
            window.__panelDataFixture.holdReferencePreparation(),
          );
          await control(page, 'list', 'files');
          await row
            .getByRole('button', { name: firstFile, exact: true })
            .click();
          await panel
            .getByRole('button', { name: '引用到对话', exact: true })
            .first()
            .click();
          await cancel.waitFor();
          expect(await cancel.textContent()).toBe('取消等待');
          expect(
            await cancel.evaluate(
              (button) => getComputedStyle(button).borderTopLeftRadius,
            ),
          ).toBe('8px');
          await screenshot('preview-pending');
          await cancel.click();
          await cancel.waitFor({ state: 'detached' });
          expect((await evidence(page)).used).toHaveLength(usedCount);
        } finally {
          await page.close();
        }
      },
      30_000,
    );

    it.each(['previewMaterial', 'downloadMaterial'] as const)(
      '%s clears the withdrawn catalog before revalidation returns',
      async (method) => {
        const context = await browser.newContext();
        try {
          const page = await context.newPage();
          await page.goto(origin);
          await control(page, 'list', 'materials');
          const panel = root(page);
          const material = panel.getByText(firstFile, { exact: true }).first();
          await material.waitFor();
          if (method === 'downloadMaterial') await material.click();
          await page.evaluate((failure) => {
            window.__panelDataFixture.withdrawOnMaterialRead(failure);
            window.__panelDataFixture.holdPreview('queryMaterials');
          }, method);
          if (method === 'downloadMaterial')
            await panel
              .locator('header[aria-label="文件操作"]')
              .getByRole('button', {
                name: '下载',
                exact: true,
              })
              .click();
          else await material.click();
          await panel
            .getByRole('alert')
            .filter({ hasText: '此资料版本已不可用。' })
            .waitFor();
          expect(
            await panel.getByText(firstFile, { exact: true }).count(),
          ).toBe(0);
          expect(
            await panel.locator('header[aria-label="文件操作"]').count(),
          ).toBe(0);
          await page.evaluate(() => window.__panelDataFixture.finishPreview());
          await panel.getByText('还没有企业资料', { exact: true }).waitFor();
        } finally {
          await context.close();
        }
      },
    );

    it.each(environments)(
      '$width/$theme: both detail download errors use the danger strip below the toolbar',
      async (env) => {
        const context = await browser.newContext({
          viewport: { width: env.width, height: 900 },
          deviceScaleFactor: 1,
          reducedMotion: 'reduce',
        });
        try {
          await context.grantPermissions(
            ['clipboard-read', 'clipboard-write'],
            { origin },
          );
          const page = await context.newPage();
          await page.goto(origin + '/?theme=' + env.theme);
          let danger: object | undefined;
          for (const kind of ['files', 'materials'] as const) {
            await control(page, 'download-error', kind);
            const panel = root(page);
            await panel.getByText(firstFile, { exact: true }).first().click();
            const toolbar = panel.locator('header[aria-label="文件操作"]');
            await toolbar
              .getByRole('button', { name: '下载', exact: true })
              .click();
            const alert = panel
              .getByRole('alert')
              .filter({ hasText: '文件服务请求失败 (502)。' });
            await alert.waitFor();
            const geometry = await alert.evaluate((node) => {
              const style = getComputedStyle(node);
              const previous = node.previousElementSibling!;
              const next = node.parentElement!.nextElementSibling!;
              const box = node.getBoundingClientRect();
              const siblingBox = previous.getBoundingClientRect();
              return {
                afterToolbar:
                  previous.getAttribute('aria-label') === '文件操作' &&
                  box.top >= siblingBox.bottom,
                beforePreview: next.getBoundingClientRect().top >= box.bottom,
                insets: [
                  box.left - siblingBox.left,
                  siblingBox.right - box.right,
                ],
                toolbarInset: Number.parseFloat(
                  getComputedStyle(previous).paddingInlineStart,
                ),
                style: {
                  text: style.color,
                  fontSize: style.fontSize,
                  lineHeight: style.lineHeight,
                  background: style.backgroundColor,
                  border: style.borderColor,
                  radius: style.borderRadius,
                  borderWidth: style.borderTopWidth,
                },
              };
            });
            expect(geometry.afterToolbar).toBe(true);
            expect(geometry.beforePreview).toBe(true);
            expect(geometry.toolbarInset).toBeGreaterThanOrEqual(8);
            for (const inset of geometry.insets)
              expect(
                Math.abs(inset - geometry.toolbarInset),
              ).toBeLessThanOrEqual(0.5);
            expect(geometry.style.background).not.toBe('rgba(0, 0, 0, 0)');
            expect(geometry.style.borderWidth).toBe('1px');
            expect(geometry.style.radius).toBe('8px');
            if (danger) expect(geometry.style).toEqual(danger);
            danger = geometry.style;
            await page.screenshot({
              path: join(
                output,
                `${env.width}-${env.theme}-${kind}-download-alert.png`,
              ),
            });
            if (kind === 'materials') {
              await toolbar.getByRole('button', { name: '复制链接' }).click();
              const copied = await page.evaluate(() =>
                navigator.clipboard.readText(),
              );
              const url = new URL(copied);
              expect(url.origin).toBe(origin);
              expect(url.pathname).toMatch(/^\/r\/[A-Za-z0-9_-]{22}$/);
              expect(url.search).toBe('');
              const download = (await evidence(page)).calls.find(
                (call) => call.method === 'downloadMaterial',
              );
              expect(decodeReferenceShortId(url.pathname.slice(3))).toBe(
                (download?.input as { revisionId: string }).revisionId,
              );
            }
          }
        } finally {
          await context.close();
        }
      },
    );

    it.each(environments)(
      '$width/$theme keeps independent downloads for three same-name deliverables',
      async ({ width, theme }) => {
        const page = await browser.newPage({
          viewport: { width, height: 900 },
          acceptDownloads: true,
        });
        const names = ['同名交付.md', '同名交付（2）.md', '同名交付（3）.md'];
        const panel = root(page);
        try {
          await page.goto(`${origin}/?theme=${theme}&same-name-deliveries=1`);
          for (const name of names)
            await panel.getByRole('button', { name, exact: true }).waitFor();
          expect(await panel.locator('article').count()).toBe(3);
          expect(
            (await evidence(page)).files.map(({ objectId }) => objectId),
          ).toEqual([uid(980), uid(981), uid(982)]);

          await panel
            .getByRole('button', { name: names[2], exact: true })
            .click();
          const toolbar = panel.locator('header[aria-label="文件操作"]');
          await toolbar.getByText(names[2]!, { exact: true }).waitFor();
          const pending = page.waitForEvent('download');
          await toolbar
            .getByRole('button', { name: '下载', exact: true })
            .click();
          const received = await pending;
          expect(received.suggestedFilename()).toBe(names[2]);
          expect(await readFile((await received.path())!, 'utf8')).toBe(
            '第 3 份对象的原始字节',
          );
          expect(
            (await evidence(page)).calls.filter(
              ({ method }) => method === 'downloadDeliverable',
            ),
          ).toMatchObject([{ input: { objectId: uid(982) } }]);
          await panel
            .getByRole('button', { name: '‹ 交付成果', exact: true })
            .click();
          for (const name of names)
            await panel.getByRole('button', { name, exact: true }).waitFor();
        } finally {
          await page.close();
        }
      },
    );

    for (const env of environments)
      it(`${env.width}/${env.theme}: search, cross-employee favorites, exact quote, preview, download, fixed copy, upload and failure states`, async () => {
        const context = await browser.newContext({
          viewport: { width: env.width, height: 900 },
          deviceScaleFactor: 1,
          reducedMotion: 'reduce',
          acceptDownloads: true,
        });
        const page = await context.newPage();
        const failures: string[] = [],
          legacyRequests: string[] = [];
        page.on('pageerror', (error) => failures.push(error.message));
        page.on('request', (request) => {
          if (new URL(request.url()).pathname.startsWith('/api/'))
            legacyRequests.push(request.url());
        });
        const screenshot = (name: string) =>
          page.screenshot({
            path: join(output, `${env.width}-${env.theme}-${name}.png`),
            fullPage: true,
          });
        let filesRows:
          | { first: number | null; last: number | null; tabs: number | null }
          | undefined;
        const checkSearch = async (kind: 'files' | 'materials') => {
          const layout = await readLayout(page);
          await writeFile(
            join(output, `${env.width}-${env.theme}-${kind}-layout.json`),
            JSON.stringify(layout, null, 2),
          );
          const input = root(page).getByRole('searchbox', {
            name:
              kind === 'files' ? '查找文件' : '查找资料（文件名、用途、正文）',
            exact: true,
          });
          expect(await input.isVisible()).toBe(true);
          expect(await input.isEditable()).toBe(true);
          expect(layout.input!.width).toBeGreaterThan(0);
          expect(layout.input!.height).toBeGreaterThan(0);
          const chrome = {
            height: 38,
            top: 20,
            radius: '9px',
            fontSize: '13px',
          };
          expect(layout.search).toMatchObject(chrome);
          expect(layout.input?.fontSize).toBe(chrome.fontSize);
          if (kind === 'files') {
            expect(layout.select).toMatchObject(chrome);
            expect(Math.abs(layout.select!.width - 126)).toBeLessThanOrEqual(
              0.5,
            );
            expect(layout.selectControl?.alignContent).toBe('center');
          } else expect(layout.upload).toMatchObject(chrome);

          const [first, last] =
            kind === 'files'
              ? [layout.select!, layout.search!]
              : [layout.search!, layout.upload!];
          const rows = {
            first: first.left,
            last: last.right,
            tabs: layout.tabs!.top,
          };
          expect(rows).toEqual({ first: 20, last: 20, tabs: 62 });
          expect(last.left! - first.left! - first.width).toBe(8);
          expect(layout.tabs).toMatchObject({ left: 20, right: 20 });
          if (kind === 'files') filesRows = rows;
          else expect(rows).toEqual(filesRows);
        };
        try {
          await page.goto(origin + '/?theme=' + env.theme);
          await page.waitForFunction(() => !!window.__panelDataFixture);
          await root(page).getByText(firstFile, { exact: true }).waitFor();
          await checkSearch('files');
          expect(
            await root(page)
              .getByRole('combobox', { name: '按员工筛选' })
              .inputValue(),
          ).toBe(uid(3));
          await screenshot('files-list');
          await root(page)
            .getByRole('tab', { name: '我的收藏', exact: true })
            .click();
          await root(page)
            .getByText('销售复盘与行动清单.md', { exact: true })
            .waitFor();
          expect(
            await root(page)
              .getByRole('combobox', { name: '按员工筛选' })
              .isDisabled(),
          ).toBe(true);
          const favoriteRequest = (await evidence(page)).calls
            .filter((call) => call.method === 'listDeliverables')
            .at(-1)!.input as { category: string; employeeInstanceId?: string };
          expect(favoriteRequest).toMatchObject({ category: 'favorite' });
          expect(favoriteRequest.employeeInstanceId).toBeUndefined();
          await screenshot('files-favorites');

          await root(page)
            .getByRole('tab', { name: '全部', exact: true })
            .click();
          await root(page)
            .getByRole('combobox', { name: '按员工筛选' })
            .selectOption('');
          await root(page)
            .getByRole('searchbox', { name: '查找文件', exact: true })
            .fill('第四季度');
          await root(page).getByText(firstFile, { exact: true }).waitFor();
          await root(page)
            .getByRole('button', {
              name: '引用到对话 ' + firstFile,
              exact: true,
            })
            .click();
          await expect
            .poll(async () => (await evidence(page)).used.length)
            .toBe(1);
          expect((await evidence(page)).used[0]).toMatchObject({
            sourceId: uid(100),
            revisionId: uid(200),
            revision: 1,
          });
          await root(page).getByText(firstFile, { exact: true }).click();
          await root(page)
            .getByText('这是固定文件第一页。', { exact: false })
            .waitFor();
          await root(page)
            .getByRole('button', { name: '下一页', exact: true })
            .click();
          await root(page)
            .getByText('这是固定文件末页。', { exact: false })
            .waitFor();
          expect(
            (await evidence(page)).calls.some(
              (call) =>
                call.method === 'previewDeliverable' &&
                (call.input as { offset?: number }).offset === 3,
            ),
          ).toBe(true);
          const download = page.waitForEvent('download');
          await root(page)
            .locator('header[aria-label="文件操作"]')
            .getByRole('button', { name: '下载', exact: true })
            .click();
          const received = await download;
          const path = join(output, `${env.width}-${env.theme}-download.bin`);
          await received.saveAs(path);
          expect(
            createHash('sha256')
              .update(await readFile(path))
              .digest('hex'),
          ).toBe(createHash('sha256').update('固定原件内容').digest('hex'));
          await root(page)
            .locator('header[aria-label="文件操作"]')
            .getByRole('button', { name: '收藏', exact: true })
            .click();
          await expect
            .poll(
              async () =>
                (await evidence(page)).files.find(
                  (f) => f.objectId === uid(300),
                )?.favorite,
            )
            .toBe(true);
          await root(page)
            .locator('header[aria-label="文件操作"]')
            .getByRole('button', { name: '取消收藏', exact: true })
            .click();
          await expect
            .poll(
              async () =>
                (await evidence(page)).files.find(
                  (f) => f.objectId === uid(300),
                )?.favorite,
            )
            .toBe(false);
          await root(page)
            .locator('header[aria-label="文件操作"]')
            .getByRole('button', { name: '添加为企业资料', exact: true })
            .click();
          const dialog = page.getByRole('dialog', {
            name: '添加为企业资料',
            exact: true,
          });
          await dialog
            .getByRole('radio', { name: '全公司', exact: true })
            .check();
          await dialog
            .getByRole('textbox', { name: '用途', exact: true })
            .fill('固定副本，不随原件改变');
          await screenshot('publication-dialog');
          await dialog
            .getByRole('button', { name: '确认', exact: true })
            .click();
          await dialog.waitFor({ state: 'hidden' });
          await expect
            .poll(async () => (await evidence(page)).writes.length)
            .toBe(1);
          await page.evaluate(() => window.__panelDataFixture.mutateOriginal());
          expect((await evidence(page)).copies[0]?.[1]).toBe('固定原件内容');
          await screenshot('files-detail');

          for (let i = 0; i < 2; i++) {
            await page
              .getByLabel('上传个人成果', { exact: true })
              .setInputFiles({
                name: '我的成果.txt',
                mimeType: 'text/plain',
                buffer: Buffer.from('本人独立上传'),
              });
            await expect
              .poll(
                async () =>
                  (await evidence(page)).calls.filter(
                    (call) => call.method === 'uploadDeliverable',
                  ).length,
              )
              .toBe(i + 1);
          }
          const uploaded = (await evidence(page)).files.filter((f) =>
            f.fileName.startsWith('我的成果.txt'),
          );
          expect(uploaded).toHaveLength(2);
          expect(new Set(uploaded.map((f) => f.objectId)).size).toBe(2);

          await control(page, 'list', 'materials');
          await root(page)
            .getByText(firstFile, { exact: true })
            .first()
            .waitFor();
          await checkSearch('materials');
          await root(page)
            .getByRole('button', { name: '上传', exact: true })
            .click();
          const upload = page.getByRole('dialog', { name: '上传企业资料' });
          await upload.getByRole('radio', { name: '指定部门' }).check();
          await upload.getByRole('checkbox', { name: '销售部' }).check();
          await screenshot('upload-dialog');
          await upload
            .getByRole('button', { name: '取消', exact: true })
            .click();
          await upload.waitFor({ state: 'hidden' });
          await root(page)
            .getByRole('button', { name: '资料选项 客户周报模板.docx' })
            .click();
          await page.getByRole('menuitem', { name: '删除资料' }).click();
          const removal = page.getByRole('dialog', {
            name: '删除这份企业资料？',
          });
          const downloadButton = removal.getByRole('button', {
            name: '先下载',
          });
          await downloadButton.waitFor();
          expect(
            await downloadButton.evaluate(
              (button) => getComputedStyle(button).backgroundColor,
            ),
          ).toBe('rgba(0, 0, 0, 0)');
          await screenshot('remove-material-dialog');
          await removal
            .getByRole('button', { name: '取消', exact: true })
            .click();
          await removal.waitFor({ state: 'hidden' });
          await root(page)
            .getByRole('searchbox', { name: '查找资料（文件名、用途、正文）' })
            .fill('销售');
          await root(page).locator('mark').first().waitFor();
          expect(
            await root(page).locator('[data-file-row-scope]').allTextContents(),
          ).toEqual(expect.arrayContaining(['全公司', '销售部', '仅自己']));
          await root(page)
            .getByRole('button', { name: '引用到对话', exact: true })
            .first()
            .click();
          await expect
            .poll(async () => (await evidence(page)).used.length)
            .toBe(2);
          await screenshot('materials-search');

          for (const kind of ['files', 'materials'] as const) {
            for (const state of [
              'empty',
              'loading',
              'error',
              'denied',
              'unbound',
              'longname',
            ] as const) {
              await control(page, state, kind);
              if (state === 'loading')
                await root(page).getByRole('status').first().waitFor();
              else if (state === 'empty')
                await root(page)
                  .getByText(
                    kind === 'files' ? '还没有交付成果' : '还没有企业资料',
                    { exact: true },
                  )
                  .waitFor();
              else if (state === 'longname')
                await root(page)
                  .getByText(
                    '2026年度企业服务重点客户续约与交付情况汇总表（华东区最终确认版本）.xlsx',
                    { exact: true },
                  )
                  .waitFor();
              else {
                const alert = root(page).getByRole('alert');
                await alert.waitFor();
                if (state === 'error') {
                  const retry = alert.getByRole('button', { name: '重新加载' });
                  expect(
                    await retry.evaluate(
                      (button) => button.getBoundingClientRect().height,
                    ),
                  ).toBe(28);
                }
                expect(
                  await root(page)
                    .getByText(firstFile, { exact: true })
                    .count(),
                ).toBe(0);
              }
              const overflow = await root(page).evaluate(
                (node) => node.scrollWidth - node.clientWidth,
              );
              expect(overflow).toBeLessThanOrEqual(1);
              await screenshot(`${kind}-${state}`);
            }
          }
          expect(legacyRequests).toEqual([]);
          expect(failures).toEqual([]);
          await writeFile(
            join(output, `${env.width}-${env.theme}-receipt.json`),
            JSON.stringify(
              {
                ...env,
                legacyRequests,
                failures,
                evidence: await evidence(page),
              },
              null,
              2,
            ),
          );
        } catch (error) {
          await screenshot('first-failure');
          await writeFile(
            join(output, `${env.width}-${env.theme}-first-failure.json`),
            JSON.stringify(
              {
                ...env,
                legacyRequests,
                failures,
                layout: await readLayout(page).catch(() => null),
                evidence: await evidence(page).catch(() => null),
              },
              null,
              2,
            ),
          );
          throw error;
        } finally {
          await context.close();
        }
      }, 120_000);

    it('enforces Section 4.2 cache-revocation convergence across mounted files, preview, deep-link, download, hidden materials, and denied scopes', async () => {
      const { build } =
        await import('../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture');
      const built = await build({
        absWorkingDir: process.cwd(),
        entryPoints: [
          'packages/dsh-web-composition/tests/fixtures/employee-panels/cache-convergence-page.tsx',
        ],
        bundle: true,
        format: 'esm',
        splitting: true,
        platform: 'browser',
        write: false,
        outdir: '/unused-cache-convergence',
        jsx: 'automatic',
        loader: {
          '.woff2': 'dataurl',
          '.woff': 'dataurl',
          '.ttf': 'dataurl',
          '.svg': 'dataurl',
        },
        define: { 'process.env.NODE_ENV': '"production"' },
      });
      const assets = new Map<string, Uint8Array>(
        built.outputFiles.map(
          (file: { path: string; contents: Uint8Array }) => [
            file.path.slice(file.path.lastIndexOf('/')),
            file.contents,
          ],
        ),
      );
      const convServer = createServer((req, res) => {
        const pathname = new URL(req.url!, 'http://127.0.0.1').pathname;
        const asset = assets.get(pathname);
        if (asset) {
          res.writeHead(200, {
            'Content-Type': pathname.endsWith('.css')
              ? 'text/css'
              : 'application/javascript',
          });
          res.end(asset);
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(
            '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="/cache-convergence-page.css"></head><body><div id="root"></div><script type="module" src="/cache-convergence-page.js"></script></body></html>',
          );
        }
      });
      await new Promise<void>((done) =>
        convServer.listen(0, '127.0.0.1', done),
      );
      const convOrigin = `http://127.0.0.1:${(convServer.address() as { port: number }).port}`;
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
      });
      const harness = page.getByRole('main', { name: '缓存收敛夹具' });
      let hoverStatus = 403,
        requests = 0;
      await page.route(
        '**/api/v1/d-entry/panels/*/deliverables?*',
        async (route) => {
          requests++;
          await route.fulfill({
            status: hoverStatus,
            json: {},
            headers: {
              'x-allrice-panel-access-loss':
                hoverStatus === 401 ? 'login' : 'item',
            },
          });
        },
      );
      async function denyByHover(status = 403) {
        hoverStatus = status;
        const before = requests;
        const revision = await page.evaluate(() =>
          window.__convergenceFixture.revision(),
        );
        await page.mouse.move(0, 0);
        await harness
          .getByRole('button', { name: '交付成果', exact: true })
          .hover();
        await expect.poll(() => requests).toBe(before + 1);
        await page.waitForFunction(
          ({ revision, status }) =>
            status === 401
              ? window.__convergenceFixture.loginLost()
              : window.__convergenceFixture.revision() > revision,
          { revision, status },
        );
        await page.mouse.move(0, 0);
      }
      const settle = () =>
        page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        );
      try {
        await page.goto(convOrigin + '/');
        await page.waitForFunction(() => !!window.__convergenceFixture);

        // 1. Mounted WorkbenchFilesPanel on 'artifact': sibling hover-prefetch 403 MUST immediately erase old rows (no keepPreviousData leak).
        await harness.getByText(firstFile, { exact: true }).waitFor();
        await harness
          .getByRole('tab', { name: '员工交付', exact: true })
          .click();
        await harness.getByText(firstFile, { exact: true }).waitFor();
        await page.evaluate(() => {
          const f = window.__convergenceFixture;
          f.holdList(true);
        });
        await denyByHover();
        await expect
          .poll(() => harness.getByText(firstFile, { exact: true }).count())
          .toBe(0);

        // 2. Mounted WorkbenchDeliverablePreview: sibling catalog denial while active=false MUST NOT re-seed initialDeliverable onto rotated key.
        await page.evaluate(() => {
          const f = window.__convergenceFixture;
          f.resetDoc();
          f.setMode('preview');
        });
        await harness.getByText(firstFile, { exact: true }).waitFor();
        await page.evaluate(() => {
          const f = window.__convergenceFixture;
          f.setActive(false);
          f.holdDeepLink(true);
        });
        await page.locator('main[data-active="false"]').waitFor();
        await denyByHover();
        expect(
          await page.evaluate(() =>
            window.__convergenceFixture.hasDeliverableDetailCache(),
          ),
        ).toBe(false);
        expect(
          await harness.getByText(firstFile, { exact: true }).count(),
        ).toBe(0);
        await page.evaluate(() => window.__convergenceFixture.setActive(true));
        await page.locator('main[data-active="true"]').waitFor();
        expect(
          await harness.getByText(firstFile, { exact: true }).count(),
        ).toBe(0);

        // 3. Mounted WorkbenchFilesPanel row download 403 clears warm list + detail cache.
        await page.evaluate(() => {
          const f = window.__convergenceFixture;
          f.resetDoc();
          f.setMode('files');
        });
        await harness.getByText(firstFile, { exact: true }).waitFor();
        await page.evaluate(async () => {
          const f = window.__convergenceFixture;
          await f.seedDeliverableDetail();
          f.rejectDownloadStatus(403);
          f.holdList(true);
        });
        expect(
          await page.evaluate(() =>
            window.__convergenceFixture.hasDeliverableDetailCache(),
          ),
        ).toBe(true);
        await harness
          .getByRole('button', { name: `文件选项 ${firstFile}`, exact: true })
          .click();
        await page.getByRole('menuitem', { name: '下载', exact: true }).click();
        await harness
          .getByRole('alert')
          .filter({ hasText: '无权访问' })
          .waitFor();
        await expect
          .poll(() =>
            page.evaluate(() =>
              window.__convergenceFixture.hasDeliverableDetailCache(),
            ),
          )
          .toBe(false);
        expect(
          await page.evaluate(() =>
            window.__convergenceFixture.hasDeliverableListCache('all'),
          ),
        ).toBe(false);

        // A sibling's real HTTP denial wins even when the original transport returns valid bytes afterwards.
        await page.goto(convOrigin + '/');
        await harness.getByText(firstFile, { exact: true }).waitFor();
        const downloads: string[] = [];
        page.on('download', (download) =>
          downloads.push(download.suggestedFilename()),
        );
        await page.evaluate(() => {
          document.addEventListener(
            'click',
            (event) => {
              if (
                event.target instanceof HTMLAnchorElement &&
                event.target.download
              )
                document.documentElement.dataset.saved = 'true';
            },
            true,
          );
          window.__convergenceFixture.hold('download');
        });
        await harness
          .getByRole('button', { name: `文件选项 ${firstFile}`, exact: true })
          .click();
        await page.getByRole('menuitem', { name: '下载', exact: true }).click();
        await page.waitForFunction(() =>
          window.__convergenceFixture.pending('download'),
        );
        await denyByHover();
        await page.evaluate(() =>
          window.__convergenceFixture.resolve('download'),
        );
        await settle();
        expect(
          await page.locator('html').getAttribute('data-saved'),
        ).toBeNull();
        expect(downloads).toEqual([]);

        await page.goto(
          `${convOrigin}/?mode=idle&file=${uid(300)}&workspaceId=${uid(2)}`,
        );
        await harness.waitFor();
        await page.evaluate(() => {
          const f = window.__convergenceFixture;
          f.holdDeepLink(true);
          f.holdList(true);
          f.setMode('files');
        });
        await page.waitForFunction(() =>
          window.__convergenceFixture.pending('deep'),
        );
        await denyByHover();
        await page.evaluate(() =>
          window.__convergenceFixture.resolveHeldDeepLink(),
        );
        await settle();
        expect(
          await page.evaluate(() => [
            window.__convergenceFixture.openedCount(),
            window.__convergenceFixture.hasDeliverableDetailCache(),
            window.__convergenceFixture.loginLost(),
          ]),
        ).toEqual([0, false, false]);

        // 4a. Mounted ?file= deep-link 403 clears warm list + detail cache and shows "无权访问".
        await page.goto(
          `${convOrigin}/?mode=idle&file=${uid(300)}&workspaceId=${uid(2)}`,
        );
        await page.waitForFunction(() => !!window.__convergenceFixture);
        await page.evaluate(async () => {
          const f = window.__convergenceFixture;
          await f.seedDeliverableList();
          await f.seedDeliverableDetail();
          f.holdList(true);
          f.rejectDeepLinkStatus(403);
          f.setMode('files');
        });
        await harness.getByText('无权访问', { exact: true }).waitFor();
        expect(
          await page.evaluate(() =>
            window.__convergenceFixture.hasDeliverableDetailCache(),
          ),
        ).toBe(false);
        expect(
          await page.evaluate(() =>
            window.__convergenceFixture.hasDeliverableListCache('all'),
          ),
        ).toBe(false);

        // 4b. Mounted ?file= deep-link mid-flight scope abort suppresses onOpen(file) even if transport resolves.
        await page.evaluate(() => {
          const f = window.__convergenceFixture;
          f.resetDoc();
          f.holdList(true);
          f.holdDeepLink(true);
          f.setMode('files');
        });
        await expect
          .poll(() =>
            page.evaluate(() => window.__convergenceFixture.clientCallCount()),
          )
          .toBeGreaterThanOrEqual(2);
        await page.evaluate(() => {
          const f = window.__convergenceFixture;
          f.denyWorkspace();
          f.resolveHeldDeepLink();
        });
        await harness.getByText('无权访问', { exact: true }).waitFor();
        expect(
          await page.evaluate(() => window.__convergenceFixture.openedCount()),
        ).toBe(0);

        // 5. Hidden keep-alive EnterpriseMaterialsPanel receiving preview 403 MUST still purge warm catalog & clear selection.
        await page.goto(convOrigin + '/?mode=idle');
        await page.waitForFunction(() => !!window.__convergenceFixture);
        await page.evaluate(() => {
          const f = window.__convergenceFixture;
          f.resetDoc();
          f.setMode('materials');
        });
        await harness.getByText(firstFile, { exact: true }).waitFor();
        expect(
          await page.evaluate(() =>
            window.__convergenceFixture.hasMaterialsListCache(),
          ),
        ).toBe(true);
        await page.evaluate(() =>
          window.__convergenceFixture.holdMaterialPreview(true),
        );
        await harness.getByText(firstFile, { exact: true }).click();
        await harness
          .getByRole('button', { name: '‹ 企业资料', exact: true })
          .waitFor();
        // Hide the keep-alive materials panel while previewMaterial is still in flight.
        await page.evaluate(() => {
          const f = window.__convergenceFixture;
          f.setActive(false);
          f.holdMaterialsList(true);
        });
        await page.locator('main[data-active="false"]').waitFor();
        await page.waitForFunction(() =>
          window.__convergenceFixture.pending('preview'),
        );
        await page.evaluate(() =>
          window.__convergenceFixture.rejectHeldMaterialPreview(403),
        );
        await expect
          .poll(() =>
            page.evaluate(() =>
              window.__convergenceFixture.hasMaterialsListCache(),
            ),
          )
          .toBe(false);
        // Re-activating materials panel must not show stale detail or stale rows.
        await page.evaluate(() => window.__convergenceFixture.setActive(true));
        await page.locator('main[data-active="true"]').waitFor();
        expect(
          await harness
            .getByRole('button', { name: '‹ 企业资料', exact: true })
            .count(),
        ).toBe(0);
        expect(
          await harness.getByText(firstFile, { exact: true }).count(),
        ).toBe(0);

        // Keep the quote mounted and active until the sibling preview has denied this revision.
        await page.goto(convOrigin + '/?mode=materials');
        await harness.getByText(firstFile, { exact: true }).waitFor();
        await page.evaluate(() => {
          const f = window.__convergenceFixture;
          f.holdMaterialPreview(true);
          f.hold('quote');
        });
        await harness.getByText(firstFile, { exact: true }).click();
        await page.waitForFunction(() =>
          window.__convergenceFixture.pending('preview'),
        );
        await harness
          .locator('footer')
          .getByRole('button', { name: '引用到对话', exact: true })
          .click();
        await page.waitForFunction(() =>
          window.__convergenceFixture.pending('quote'),
        );
        await page.evaluate(() => {
          const f = window.__convergenceFixture;
          f.holdMaterialsList(true);
          f.rejectHeldMaterialPreview(404);
        });
        await page.waitForFunction(
          () => !window.__convergenceFixture.hasMaterialsListCache(),
        );
        await page.evaluate(() => window.__convergenceFixture.resolve('quote'));
        await settle();
        expect(
          await page.evaluate(() => window.__convergenceFixture.delivered()),
        ).toBe(0);

        for (const status of [500, 503, 0, 403, 404]) {
          await page.goto(convOrigin + '/?mode=idle');
          await harness.waitFor();
          await page.evaluate((status) => {
            const f = window.__convergenceFixture;
            f.previewFailure(status);
            f.setMode('snapshot');
          }, status);
          const denied = status === 403 || status === 404;
          const notice = denied
            ? harness.getByText('无权访问', { exact: true })
            : harness
                .getByRole('alert')
                .filter({ hasText: /^预览加载失败\s*重新加载$/ });
          await notice.waitFor();
          await settle();
          expect(
            await page.evaluate(() =>
              window.__convergenceFixture.clientCallCount(),
            ),
          ).toBe(1);
          const retry = harness.getByRole('button', {
            name: '重新加载',
            exact: true,
          });
          expect(await retry.count()).toBe(denied ? 0 : 1);
          if (!denied) {
            await page.evaluate(() =>
              window.__convergenceFixture.previewFailure(null),
            );
            await retry.click();
            await notice.waitFor({ state: 'detached' });
            expect(await retry.count()).toBe(0);
            // DSH renders plain text as a numbered CodeBlock. Verify the
            // complete visible code, independent of syntax highlighting spans.
            const text = harness.locator('[data-code-block-content] code');
            await text.waitFor({ state: 'visible' });
            expect(await text.textContent()).toBe('资料预览正文');
            expect(
              await page.evaluate(() =>
                window.__convergenceFixture.clientCallCount(),
              ),
            ).toBe(2);
          }
        }
        await page.goto(convOrigin + '/');
        await harness.getByText(firstFile, { exact: true }).waitFor();
        await denyByHover(401);
        await harness.getByText('无权访问', { exact: true }).waitFor();
        expect(
          await page.evaluate(() => window.__convergenceFixture.authStatuses()),
        ).toEqual([401]);

        // A real dialog options read must clear both live directories and
        // must remain terminal when the component re-renders.
        await page.goto(convOrigin + '/?mode=materials');
        await harness.getByText(firstFile, { exact: true }).waitFor();
        expect(
          await page.evaluate(() =>
            window.__convergenceFixture.hasMaterialsListCache(),
          ),
        ).toBe(true);
        let optionsReads = 0;
        let releaseOptionsResponse!: () => void;
        const optionsResponse = new Promise<void>((resolve) => {
          releaseOptionsResponse = resolve;
        });
        await page.route(
          '**/api/v1/d-entry/panels/*/materials/options?*',
          async (route) => {
            optionsReads++;
            await optionsResponse;
            await route.fulfill({
              status: 401,
              json: {},
              headers: { 'x-allrice-panel-access-loss': 'login' },
            });
          },
        );
        await page.evaluate(async () => {
          const f = window.__convergenceFixture;
          await f.seedDeliverableDetail();
          f.setMode('publication');
        });
        const dialog = page.getByRole('dialog', {
          name: '添加为企业资料',
          exact: true,
        });
        try {
          await dialog.waitFor();
          await expect.poll(() => optionsReads).toBe(1);
        } finally {
          releaseOptionsResponse();
        }
        await dialog
          .getByRole('alert')
          .filter({ hasText: '无权访问' })
          .waitFor();
        await settle();
        expect(
          await page.evaluate(() => {
            const f = window.__convergenceFixture;
            return [
              f.loginLost(),
              f.authStatuses(),
              f.hasMaterialsListCache(),
              f.hasDeliverableDetailCache(),
              f.delivered(),
            ];
          }),
        ).toEqual([true, [401], false, false, 0]);
        expect(optionsReads).toBe(1);
        await dialog.getByRole('button', { name: '关闭', exact: true }).click();

        // 6. Explicitly denied queryScope renders "无权访问" directly in both real mounted panels with 0 reads.
        await page.evaluate(() => {
          const f = window.__convergenceFixture;
          f.resetDoc();
          f.setMode('denied-both');
        });
        const deniedFiles = harness.getByTestId('denied-files');
        const deniedMaterials = harness.getByTestId('denied-materials');
        await deniedFiles.getByText('无权访问', { exact: true }).waitFor();
        await deniedMaterials.getByText('无权访问', { exact: true }).waitFor();
        expect(
          await deniedFiles
            .getByText('还没有交付成果', { exact: true })
            .count(),
        ).toBe(0);
        expect(
          await deniedMaterials
            .getByText('正在读取企业资料', { exact: true })
            .count(),
        ).toBe(0);
        expect(
          await page.evaluate(() =>
            window.__convergenceFixture.clientCallCount(),
          ),
        ).toBe(0);
      } finally {
        await page.close();
        convServer.closeAllConnections();
        await new Promise<void>((done) => convServer.close(() => done()));
      }
    }, 60_000);
  },
);
