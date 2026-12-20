import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { build } from './esbuild-browser-fixture';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  transitionBrandMediaPublication,
  type BrandMediaAiRun,
  type BrandMediaArticle,
  type BrandMediaExportResult,
} from '@allrice/contracts';
import type { createEmployeeBrandMediaClient } from '../src/employee-brand-media-client';
import { createBrowserArtifacts } from './browser-artifacts';
import {
  brandMediaFixtureEmployee,
  brandMediaFixtureScope,
} from './fixtures/employee-brand-media-http';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;

suite('BrandMedia workspace reading and rewrite continuity', () => {
  let browser: Browser;
  let server: Server;
  let origin: string;
  let artifacts: string;

  beforeAll(async () => {
    const evidence = process.env.ALLRICE_RUN_BRAND_POLISH_ARTIFACTS;
    artifacts = await createBrowserArtifacts(
      evidence && join(process.env.HOME!, '..', 'evidence', evidence),
    );
    console.info('BrandMedia polish Chromium evidence:', artifacts);
    const bundle = await build({
      stdin: {
        sourcefile: 'brand-polish.tsx',
        resolveDir: join(process.cwd(), 'packages/dsh-web-composition'),
        contents: `
          import { createRoot } from 'react-dom/client';
          import { brandMediaRelease } from '@allrice/contracts';
          import { EmployeeBrandMediaWorkspace } from './src/employee-brand-media-workspace';
          import '../../apps/web/app/dsh-upstream/design-platform.css';
          import '../../apps/web/app/dsh-upstream/base.css';
          import '@allrice/ui/tokens.css';
          const dark = new URLSearchParams(location.search).has('dark');
          document.body.toggleAttribute('data-ds-dark-theme', dark);
          const scope = ${JSON.stringify(brandMediaFixtureScope)};
          const lifetime = new AbortController();
          const target = { scope, grant: {
            release: brandMediaRelease, revision: 1,
            employee: ${JSON.stringify(brandMediaFixtureEmployee)},
          }, signal: lifetime.signal };
          const panel = {
            ...target, returnToChat: () => lifetime.abort(),
            write: (submit) => submit(target),
          };
          createRoot(document.getElementById('root')).render(
            <EmployeeBrandMediaWorkspace panel={panel} uploadRetry={{}} loginSessionId="${randomUUID()}" />,
          );
        `,
        loader: 'tsx',
      },
      outfile: '/brand-polish/brand-polish.js',
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      jsx: 'automatic',
      loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
      define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}' },
    });
    const files = new Map(
      bundle.outputFiles.map(({ path, contents }) => [
        path.split('/').at(-1),
        contents,
      ]),
    );
    server = createServer((request, response) => {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;
      const file = files.get(path.slice(1));
      response.setHeader(
        'Content-Type',
        file
          ? path.endsWith('.css')
            ? 'text/css'
            : 'application/javascript'
          : 'text/html',
      );
      response.end(
        file ??
          `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
        <link rel="stylesheet" href="/brand-polish.css">
        <div id="root" style="height:100dvh"></div><script type="module" src="/brand-polish.js"></script>`,
      );
    });
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    browser = await chromium.launch({
      executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
    });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    server?.closeAllConnections();
    if (server) await new Promise<void>((done) => server.close(() => done()));
  });

  it.each([
    [1440, 'light'],
    [1440, 'dark'],
    [390, 'light'],
    [390, 'dark'],
  ] as const)(
    'keeps list geometry and isolates article draft text at %ipx %s',
    async (width, theme) => {
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 1000 },
        reducedMotion: 'reduce',
      });
      const pageErrors: string[] = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      const scope = brandMediaFixtureScope;
      const articles: BrandMediaArticle[] = Array.from(
        { length: 26 },
        (_, i) => ({
          id: randomUUID(),
          instanceId: scope.employeeInstanceId,
          workspaceId: scope.workspaceId,
          revision: 1,
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-01T00:00:00Z',
          topicId: randomUUID(),
          title: '稿件 ' + (i + 1),
          requirements: '',
          references: [],
          images: [],
          body: null,
          publication: { state: 'draft', schedule: null, links: null },
        }),
      );
      const a = articles[0]!;
      const b = articles[1]!;
      const pin = {
        objectId: randomUUID(),
        versionId: randomUUID(),
        checksum: 'sha256:' + 'a'.repeat(64),
      };
      a.body = pin;
      const text = Array.from(
        { length: 140 },
        (_, i) => '正文行 ' + (i + 1),
      ).join('\n');
      let runs: BrandMediaAiRun[] = [];
      let releaseMetadata = () => {};
      let waitForMetadata: Promise<void> | undefined;
      let releaseBody = () => {};
      let waitForBody: Promise<void> | undefined;
      let release = () => {};
      let waitForRead: Promise<void> | undefined;
      let deny = false;
      let removed: BrandMediaArticle | undefined;
      let listReads = 0,
        calendarReads = 0;
      const holdRead = () => {
        waitForRead = new Promise<void>((resume) => (release = resume));
      };
      const unauthorized: string[] = [];
      await page.route('**/api/v1/**', async (route) => {
        const url = new URL(route.request().url());
        if (
          route.request().method() !== 'GET' ||
          url.searchParams.get('workspaceId') !== scope.workspaceId ||
          route.request().headers()['x-allrice-expected-viewer-id'] !==
            scope.personId
        ) {
          unauthorized.push(url.pathname);
          return route.fulfill({ status: 403 });
        }
        if (url.pathname.endsWith('/context'))
          return route.fulfill({
            json: {
              brands: [],
              truncated: false,
              publicationPlatforms: ['wechat'],
            },
          });
        if (url.pathname.endsWith('/ai')) return route.fulfill({ json: runs });
        if (url.pathname === '/api/v1/workbench/files/' + pin.objectId)
          return route.fulfill({
            json: {
              fileName: '长正文.md',
              viewerId: scope.personId,
              objectId: pin.objectId,
              checksum: pin.checksum,
            },
          });
        if (
          url.pathname ===
          '/api/v1/workbench/files/' + pin.objectId + '/preview'
        ) {
          await waitForBody;
          return route.fulfill({
            json: { kind: 'text', text, mediaType: 'text/markdown' },
          });
        }
        const view = url.searchParams.get('view');
        if (view === 'calendar') {
          calendarReads++;
          return route.fulfill({ json: { view, items: [] } });
        }
        if (view === 'articles') listReads++;
        if (view === 'articles' && url.searchParams.has('state'))
          await waitForRead;
        if (view === 'articles')
          return route.fulfill({
            json: {
              view,
              items: articles.filter((article) => article !== removed),
              nextCursor: null,
              ...(url.searchParams.has('state')
                ? {}
                : {
                    counts: {
                      draft: articles.length,
                      scheduled: 0,
                      published: 0,
                    },
                  }),
            },
          });
        if (view === 'article') {
          const article = articles.find(
            ({ id }) => id === url.searchParams.get('articleId'),
          );
          if (removed && article === removed)
            return route.fulfill({ status: 404, json: {} });
          if (article === b) await waitForRead;
          if (article === a) await waitForMetadata;
          return deny
            ? route.fulfill({ status: 403 })
            : route.fulfill({ json: { view, article } });
        }
        return route.fulfill({ status: 404 });
      });
      try {
        await page.goto(origin + (theme === 'dark' ? '?dark' : ''));
        const workspace = page.getByRole('main', { name: '品牌自媒体工作区' });
        const tab = (name: string) =>
          workspace.getByRole('tab', { name, exact: true });
        const draft = workspace.getByRole('textbox', { name: '改稿要求' });
        const open = (article: BrandMediaArticle) =>
          workspace
            .getByRole('button', { name: article.title, exact: true })
            .click();
        await tab('文章库').click();
        const scroller = workspace.getByRole('tabpanel');
        const filter = workspace.getByRole('button', {
          name: /^草稿(?:\s*\d+)?$/,
        });
        const published = workspace.getByRole('button', {
          name: /^已发布(?:\s*\d+)?$/,
        });
        await workspace
          .getByRole('button', { name: a.title, exact: true })
          .waitFor();
        const before = await scroller.evaluate((node) => {
          node.scrollTop = 340;
          return node.scrollTop;
        });
        const chipWidth = () =>
          published.evaluate((node) => node.getBoundingClientRect().width);
        const beforeWidth = await chipWidth();
        expect(before).toBe(340);
        holdRead();
        // Do not let Playwright scroll the clicked filter into view.
        await filter.evaluate((node: HTMLButtonElement) => node.click());
        await scroller.getByText('正在读取文章…', { exact: true }).waitFor();
        expect(await scroller.evaluate((node) => node.scrollTop)).toBe(before);
        expect(await filter.getAttribute('aria-pressed')).toBe('true');
        expect(await chipWidth()).toBeCloseTo(beforeWidth, 1);
        expect(
          await workspace
            .getByRole('button', { name: a.title, exact: true })
            .count(),
        ).toBe(0);
        await page.screenshot({
          path: join(artifacts, `brand-filter-pending-${width}-${theme}.png`),
        });
        release();
        await workspace
          .getByRole('button', { name: a.title, exact: true })
          .waitFor();
        expect(await scroller.evaluate((node) => node.scrollTop)).toBe(before);
        expect(await chipWidth()).toBeCloseTo(beforeWidth, 1);
        await workspace
          .getByRole('button', { name: a.title, exact: true })
          .evaluate((node: HTMLButtonElement) => node.click());
        const body = scroller.getByText('正文行 140', { exact: false });
        const imageHeading = scroller.getByRole('heading', {
          name: '配图 0 张',
        });
        const headingTop = () =>
          imageHeading.evaluate((node) => node.getBoundingClientRect().top);
        await body.waitFor();
        const deep = await scroller.evaluate((node) => {
          node.scrollTop = 1850;
          return node.scrollTop;
        });
        expect(deep).toBe(1850);
        const beforeHeading = await headingTop();
        waitForMetadata = new Promise<void>(
          (resume) => (releaseMetadata = resume),
        );
        waitForBody = new Promise<void>((resume) => (releaseBody = resume));
        runs = [
          {
            id: randomUUID(),
            articleId: a.id,
            state: 'succeeded',
            input: {
              operation: 'rewrite',
              articleId: a.id,
              expectedRevision: 1,
              instructions: '已有改稿结果',
              requestId: randomUUID(),
            },
          },
        ];
        await page.evaluate(() =>
          document.dispatchEvent(new Event('visibilitychange')),
        );
        const metadataStatus = scroller.getByText('正在读取稿件…', {
          exact: true,
        });
        await metadataStatus.waitFor();
        expect(await scroller.evaluate((node) => node.scrollTop)).toBe(deep);
        expect(
          await metadataStatus.evaluate((node) => {
            const box = node.getBoundingClientRect();
            return box.bottom > 0 && box.top < window.innerHeight;
          }),
        ).toBe(true);
        expect(await imageHeading.count()).toBe(0);
        expect(
          await scroller
            .locator('[data-brand-media-detail-placeholder]')
            .count(),
        ).toBe(1);
        await page.screenshot({
          path: join(artifacts, `brand-metadata-pending-${width}-${theme}.png`),
        });
        releaseMetadata();
        await scroller.getByText('正在读取正文…', { exact: true }).waitFor();
        expect(await scroller.evaluate((node) => node.scrollTop)).toBe(deep);
        expect(await headingTop()).toBeCloseTo(beforeHeading, 1);
        expect(await body.count()).toBe(0);
        releaseBody();
        await body.waitFor();
        expect(await scroller.evaluate((node) => node.scrollTop)).toBe(deep);
        await draft.fill('把第一篇的开场缩短。');
        holdRead();
        await open(b);
        await scroller.getByText('正在读取稿件…', { exact: true }).waitFor();
        expect(
          await workspace.getByRole('heading', { name: a.title }).count(),
        ).toBe(0);
        expect(await draft.count()).toBe(0);
        await page.screenshot({
          path: join(artifacts, `brand-article-pending-${width}-${theme}.png`),
        });
        release();
        await draft.waitFor();
        expect(await draft.inputValue()).toBe('');
        await draft.fill('补一段第二篇的结尾。');
        await open(a);
        expect(await draft.inputValue()).toBe('把第一篇的开场缩短。');
        await scroller.evaluate((node) => (node.scrollTop = 1850));
        await tab('排期表').click();
        await workspace
          .getByRole('button', { name: '上个月', exact: true })
          .waitFor();
        holdRead();
        await tab('文章库').click();
        const pendingList = scroller.getByText('正在读取文章…', {
          exact: true,
        });
        await pendingList.waitFor();
        expect(await scroller.evaluate((node) => node.scrollTop)).toBe(before);
        release();
        await open(b);
        expect(await draft.inputValue()).toBe('补一段第二篇的结尾。');
        const beforeDenial = { listReads, calendarReads };
        removed = articles[2]!;
        await open(removed);
        await expect
          .poll(() => listReads)
          .toBeGreaterThan(beforeDenial.listReads);
        await workspace
          .getByRole('button', { name: b.title, exact: true })
          .waitFor();
        expect(
          await workspace
            .getByRole('button', { name: removed.title, exact: true })
            .count(),
        ).toBe(0);
        expect(await draft.count()).toBe(0);
        await tab('排期表').click();
        await expect
          .poll(() => calendarReads)
          .toBeGreaterThan(beforeDenial.calendarReads);
        await tab('文章库').click();
        await workspace
          .getByRole('button', { name: a.title, exact: true })
          .waitFor();
        expect(
          await workspace
            .getByRole('button', { name: removed.title, exact: true })
            .count(),
        ).toBe(0);
        deny = true;
        await open(a);
        await workspace.waitFor({ state: 'detached' });
        expect(await draft.count()).toBe(0);
        expect(unauthorized).toEqual([]);
        expect(pageErrors).toEqual([]);
      } finally {
        release();
        releaseMetadata();
        releaseBody();
        await page.close();
      }
    },
    30_000,
  );

  it.each([
    [1440, 'light'],
    [1440, 'dark'],
    [390, 'light'],
    [390, 'dark'],
  ] as const)(
    'closes unschedule, publish/unpublish with URL validation, and export-to-deliverable flows at %ipx %s',
    async (width, theme) => {
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 1000 },
        reducedMotion: 'reduce',
      });
      const pageErrors: string[] = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      const scope = brandMediaFixtureScope;
      const nowMonth = new Date().toISOString().slice(0, 7);
      const bodyPin = {
        objectId: randomUUID(),
        versionId: randomUUID(),
        checksum: 'sha256:' + 'b'.repeat(64),
      };
      const imagePin = {
        objectId: randomUUID(),
        versionId: randomUUID(),
        checksum: 'sha256:' + 'c'.repeat(64),
      };
      const withBody: BrandMediaArticle = {
        id: randomUUID(),
        instanceId: scope.employeeInstanceId,
        workspaceId: scope.workspaceId,
        revision: 2,
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
        topicId: randomUUID(),
        title: '年末品牌故事收口稿',
        requirements: '',
        references: [],
        images: [{ source: 'uploaded', file: imagePin }],
        body: bodyPin,
        publication: {
          state: 'scheduled',
          schedule: {
            plannedAt: `${nowMonth}-15T12:00:00.000Z`,
            timezone: 'UTC',
          },
          links: null,
        },
      };
      const withoutBody: BrandMediaArticle = {
        ...withBody,
        id: randomUUID(),
        topicId: randomUUID(),
        title: '暂无正文的排期稿',
        body: null,
        images: [],
      };
      const deletedFromCalendar: BrandMediaArticle = {
        ...withBody,
        id: randomUUID(),
        topicId: randomUUID(),
        title: '并发删除的排期稿',
        body: null,
        images: [],
      };
      const deletedOnDetailExport: BrandMediaArticle = {
        ...withBody,
        id: randomUUID(),
        topicId: randomUUID(),
        title: '详情导出时被删的稿件',
      };
      const staleProbeArticle: BrandMediaArticle = {
        ...withBody,
        id: randomUUID(),
        topicId: randomUUID(),
        title: '背景升版后探针失败的稿件',
      };
      const articles = new Map<string, BrandMediaArticle>([
        [withBody.id, withBody],
        [withoutBody.id, withoutBody],
        [deletedFromCalendar.id, deletedFromCalendar],
        [deletedOnDetailExport.id, deletedOnDetailExport],
        [staleProbeArticle.id, staleProbeArticle],
      ]);
      const exportRequests: string[] = [];
      const commandActions: string[] = [];
      let conflictFirstCalendarUnschedule = true;
      let conflictTerminalPublishOnWithoutBody = true;
      let deleteWithoutBodyOnNextSchedule = false;
      let failFirstExportRetryable409 = true;
      let failSecondExportBodyUnavailable409 = true;
      let failThirdExportRequestConflict409 = true;
      let failArticleRefreshOnce = false;
      let failFourthExportQuota413 = true;
      let failSourceDeniedExport = false;
      let releaseStaleBgAiReceipt: (() => void) | undefined;
      const waitStaleBgAiReceipt = new Promise<void>(
        (resolve) => (releaseStaleBgAiReceipt = resolve),
      );
      const staleBgRunId = randomUUID();
      const staleBgReqId = randomUUID();
      const staleProbeArticleExports: number[] = [];
      let releaseSlowExport: (() => void) | undefined;
      let slowExportStarted: (() => void) | undefined;
      const waitForSlowExportStart = new Promise<void>(
        (resolve) => (slowExportStarted = resolve),
      );
      const waitForSlowExportRelease = new Promise<void>(
        (resolve) => (releaseSlowExport = resolve),
      );
      await page.route('**/api/v1/**', async (route) => {
        const url = new URL(route.request().url());
        const method = route.request().method();
        if (url.pathname.endsWith('/context'))
          return route.fulfill({
            json: {
              brands: [{ id: randomUUID(), name: '纸间小岛' }],
              truncated: false,
              publicationPlatforms: ['wechat', 'xiaohongshu'],
            },
          });
        if (url.pathname.endsWith('/ai')) {
          if (url.searchParams.get('articleId') === staleProbeArticle.id) {
            await waitStaleBgAiReceipt;
            const latest = articles.get(staleProbeArticle.id);
            if (latest && latest.revision === 2) {
              articles.set(staleProbeArticle.id, {
                ...latest,
                title: `${staleProbeArticle.title}（背景v3）`,
                revision: 3,
              });
            }
            const completedRun: BrandMediaAiRun = {
              id: staleBgRunId,
              input: {
                operation: 'rewrite',
                articleId: staleProbeArticle.id,
                expectedRevision: 2,
                instructions: '背景改稿',
                requestId: staleBgReqId,
              },
              state: 'succeeded',
              articleId: staleProbeArticle.id,
            };
            return route.fulfill({ json: [completedRun] });
          }
          return route.fulfill({ json: [] });
        }
        if (url.pathname === '/api/v1/workbench/files/' + bodyPin.objectId)
          return route.fulfill({
            json: {
              fileName: '正文.md',
              viewerId: scope.personId,
              objectId: bodyPin.objectId,
              checksum: bodyPin.checksum,
            },
          });
        if (
          url.pathname ===
          '/api/v1/workbench/files/' + bodyPin.objectId + '/preview'
        )
          return route.fulfill({
            json: {
              kind: 'text',
              text: '这是品牌自媒体测试正文。',
              mediaType: 'text/markdown',
            },
          });
        if (url.pathname === '/api/v1/workbench/files/' + imagePin.objectId)
          return route.fulfill({
            json: {
              fileName: '封面.png',
              viewerId: scope.personId,
              objectId: imagePin.objectId,
              checksum: imagePin.checksum,
            },
          });
        if (
          url.pathname ===
          '/api/v1/workbench/files/' + imagePin.objectId + '/preview'
        )
          return route.fulfill({
            json: {
              kind: 'image',
              mediaType: 'image/png',
              base64:
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
            },
          });
        if (method === 'POST' && url.pathname.endsWith('/export')) {
          const payload = route.request().postDataJSON() as {
            articleId: string;
            expectedRevision: number;
            requestId: string;
          };
          exportRequests.push(payload.requestId);
          const current = articles.get(payload.articleId);
          if (payload.articleId === deletedOnDetailExport.id) {
            articles.delete(deletedOnDetailExport.id);
            return route.fulfill({
              status: 409,
              headers: {
                'x-allrice-brand-media-reason': 'version_conflict',
              },
              json: {
                error: {
                  code: 'CONFLICT',
                  message: '记录已更新，请刷新后继续；本次没有覆盖。',
                  requestId: randomUUID(),
                  retryable: false,
                },
              },
            });
          }
          if (payload.articleId === staleProbeArticle.id) {
            staleProbeArticleExports.push(payload.expectedRevision);
            if (!current || current.revision !== payload.expectedRevision) {
              return route.fulfill({
                status: 409,
                headers: {
                  'x-allrice-brand-media-reason': 'version_conflict',
                },
                json: {
                  error: {
                    code: 'CONFLICT',
                    message: '记录已更新，请刷新后继续；本次没有覆盖。',
                    requestId: randomUUID(),
                    retryable: false,
                  },
                },
              });
            }
            const exported: BrandMediaExportResult = {
              articleId: current.id,
              articleRevision: current.revision,
              sessionId: scope.threadId,
              deliverable: {
                objectId: randomUUID(),
                versionId: randomUUID(),
                seriesId: randomUUID(),
                fileName: `${current.title}.md`,
                format: 'markdown',
                mediaType: 'text/markdown',
                sizeBytes: 256,
                checksum: 'sha256:' + 'd'.repeat(64),
                role: 'article',
              },
              images: [],
              replayed: false,
            };
            return route.fulfill({ json: exported });
          }
          if (failFirstExportRetryable409) {
            failFirstExportRetryable409 = false;
            return route.fulfill({
              status: 409,
              json: {
                error: {
                  code: 'CONFLICT',
                  message: '当前记录正在处理中，本次操作未生效，请稍后重试。',
                  requestId: randomUUID(),
                  retryable: true,
                },
              },
            });
          }
          if (failSecondExportBodyUnavailable409) {
            failSecondExportBodyUnavailable409 = false;
            failArticleRefreshOnce = true;
            return route.fulfill({
              status: 409,
              headers: {
                'x-allrice-brand-media-reason': 'body_text_unavailable',
              },
              json: {
                error: {
                  code: 'CONFLICT',
                  message:
                    '文章正文暂不可读或编码格式无效，请重新生成正文后再导出。',
                  requestId: randomUUID(),
                  retryable: false,
                },
              },
            });
          }
          if (failThirdExportRequestConflict409) {
            failThirdExportRequestConflict409 = false;
            return route.fulfill({
              status: 409,
              headers: {
                'x-allrice-brand-media-reason': 'request_conflict',
              },
              json: {
                error: {
                  code: 'CONFLICT',
                  message: '这个请求标识已用于另一项操作，请核对原结果。',
                  requestId: randomUUID(),
                  retryable: false,
                },
              },
            });
          }
          if (failFourthExportQuota413) {
            failFourthExportQuota413 = false;
            return route.fulfill({
              status: 413,
              json: {
                error: {
                  code: 'QUOTA_EXCEEDED',
                  message: '当前工作区存储空间配额不足，请清理空间后重试。',
                  requestId: randomUUID(),
                  retryable: false,
                },
              },
            });
          }
          if (failSourceDeniedExport) {
            return route.fulfill({
              status: 409,
              headers: {
                'x-allrice-brand-media-reason': 'source_unavailable',
              },
              json: {
                error: {
                  code: 'CONFLICT',
                  message: '固定资料、来源记录或交付文件已不可用，请重新核对。',
                  requestId: randomUUID(),
                  retryable: false,
                },
              },
            });
          }
          if (!current || current.revision !== payload.expectedRevision)
            return route.fulfill({
              status: 409,
              json: {
                error: {
                  code: 'CONFLICT',
                  message: '记录已更新，请刷新后继续；本次没有覆盖。',
                  requestId: randomUUID(),
                  retryable: false,
                },
              },
            });
          slowExportStarted?.();
          await waitForSlowExportRelease;
          const exported: BrandMediaExportResult = {
            articleId: current.id,
            articleRevision: current.revision,
            sessionId: scope.threadId,
            deliverable: {
              objectId: randomUUID(),
              versionId: randomUUID(),
              seriesId: randomUUID(),
              fileName: `${current.title}.md`,
              format: 'markdown',
              mediaType: 'text/markdown',
              sizeBytes: 256,
              checksum: 'sha256:' + 'd'.repeat(64),
              role: 'article',
            },
            images: current.images.map((_, index) => ({
              objectId: randomUUID(),
              versionId: randomUUID(),
              seriesId: randomUUID(),
              fileName: `${current.title}-${index === 0 ? '封面图' : `配图${index}`}.png`,
              format: 'png',
              mediaType: 'image/png',
              sizeBytes: 128,
              checksum: 'sha256:' + 'e'.repeat(64),
              role: index === 0 ? 'cover' : 'image',
            })),
            replayed: false,
          };
          return route.fulfill({ json: exported });
        }
        if (method === 'POST' && url.pathname.endsWith('/workspace')) {
          const payload = route.request().postDataJSON() as Parameters<
            ReturnType<typeof createEmployeeBrandMediaClient>['command']
          >[0];
          if (payload.operation === 'article.publication') {
            commandActions.push(payload.change.action);
            const current = articles.get(payload.articleId);
            if (payload.articleId === deletedOnDetailExport.id) {
              articles.delete(deletedOnDetailExport.id);
              return route.fulfill({
                status: 409,
                headers: {
                  'x-allrice-brand-media-reason': 'version_conflict',
                },
                json: {
                  error: {
                    code: 'CONFLICT',
                    message: '记录已更新，请刷新后继续；本次没有覆盖。',
                    requestId: randomUUID(),
                    retryable: false,
                  },
                },
              });
            }
            if (!current || current.revision !== payload.expectedRevision)
              return route.fulfill({ status: 409, json: {} });
            if (
              payload.change.action === 'unschedule' &&
              payload.articleId === deletedFromCalendar.id
            ) {
              // Simulate concurrent edit then deletion -> 409 followed by probe 404 (P1-1)
              articles.delete(deletedFromCalendar.id);
              return route.fulfill({
                status: 409,
                headers: {
                  'x-allrice-brand-media-reason': 'version_conflict',
                },
                json: {
                  error: {
                    code: 'CONFLICT',
                    message: '记录已更新，请刷新后继续；本次没有覆盖。',
                    requestId: randomUUID(),
                    retryable: false,
                  },
                },
              });
            }
            if (
              payload.change.action === 'schedule' &&
              payload.articleId === withoutBody.id &&
              deleteWithoutBodyOnNextSchedule
            ) {
              deleteWithoutBodyOnNextSchedule = false;
              articles.delete(withoutBody.id);
              return route.fulfill({
                status: 404,
                headers: {
                  'x-allrice-brand-media-reason': 'not_found',
                },
                json: {
                  error: {
                    code: 'RESOURCE_NOT_FOUND',
                    message: '未找到当前员工的品牌自媒体记录。',
                    requestId: randomUUID(),
                    retryable: false,
                  },
                },
              });
            }
            if (
              payload.change.action === 'unschedule' &&
              payload.articleId === withoutBody.id &&
              conflictFirstCalendarUnschedule
            ) {
              conflictFirstCalendarUnschedule = false;
              // Simulate another edit bumping revision AND moving the article to NEXT month
              // so it disappears from current month's calendar list while still scheduled!
              const nextMonthDate = new Date();
              nextMonthDate.setUTCMonth(nextMonthDate.getUTCMonth() + 1, 15);
              articles.set(current.id, {
                ...current,
                revision: current.revision + 1,
                publication: {
                  state: 'scheduled',
                  schedule: {
                    plannedAt: `${nextMonthDate.toISOString().slice(0, 7)}-15T12:00:00.000Z`,
                    timezone: 'UTC',
                  },
                  links: null,
                },
              });
              return route.fulfill({
                status: 409,
                headers: {
                  'x-allrice-brand-media-reason': 'version_conflict',
                },
                json: {
                  error: {
                    code: 'CONFLICT',
                    message: '记录已更新，请刷新后继续；本次没有覆盖。',
                    requestId: randomUUID(),
                    retryable: false,
                  },
                },
              });
            }
            if (
              payload.change.action === 'publish' &&
              payload.articleId === withoutBody.id &&
              conflictTerminalPublishOnWithoutBody
            ) {
              conflictTerminalPublishOnWithoutBody = false;
              // Simulate concurrent unschedule moving article back to draft (terminal for publish!)
              articles.set(current.id, {
                ...current,
                revision: current.revision + 1,
                publication: { state: 'draft', schedule: null, links: null },
              });
              return route.fulfill({
                status: 409,
                headers: {
                  'x-allrice-brand-media-reason': 'version_conflict',
                },
                json: {
                  error: {
                    code: 'CONFLICT',
                    message: '记录已更新，请刷新后继续；本次没有覆盖。',
                    requestId: randomUUID(),
                    retryable: false,
                  },
                },
              });
            }
            const next: BrandMediaArticle = {
              ...current,
              revision: current.revision + 1,
              publication: transitionBrandMediaPublication(
                current.publication,
                payload.change,
              ),
            };
            articles.set(next.id, next);
            return route.fulfill({
              json: {
                result: { kind: 'article', article: next },
                replayed: false,
              },
            });
          }
          return route.fulfill({ status: 422, json: {} });
        }
        const view = url.searchParams.get('view');
        if (view === 'calendar') {
          const requestedMonth = url.searchParams.get('month') ?? nowMonth;
          return route.fulfill({
            json: {
              view,
              items: [...articles.values()].filter(
                (item) =>
                  item.publication.state !== 'draft' &&
                  item.publication.schedule?.plannedAt.startsWith(
                    requestedMonth,
                  ),
              ),
            },
          });
        }
        if (view === 'articles') {
          const state = url.searchParams.get('state');
          const all = [...articles.values()];
          const counts = { draft: 0, scheduled: 0, published: 0 };
          for (const item of all) counts[item.publication.state]++;
          return route.fulfill({
            json: {
              view,
              items: state
                ? all.filter((item) => item.publication.state === state)
                : all,
              nextCursor: null,
              ...(state ? {} : { counts }),
            },
          });
        }
        if (view === 'article') {
          if (failSourceDeniedExport) {
            return route.fulfill({
              status: 409,
              headers: {
                'x-allrice-brand-media-reason': 'source_unavailable',
              },
              json: {
                error: {
                  code: 'CONFLICT',
                  message: '固定资料、来源记录或交付文件已不可用，请重新核对。',
                  requestId: randomUUID(),
                  retryable: false,
                },
              },
            });
          }
          if (failArticleRefreshOnce) {
            failArticleRefreshOnce = false;
            return route.fulfill({
              status: 500,
              json: {
                error: {
                  code: 'INTERNAL_ERROR',
                  message: '临时读取失败，请重试。',
                  requestId: randomUUID(),
                  retryable: true,
                },
              },
            });
          }
          const item = articles.get(url.searchParams.get('articleId') ?? '');
          return item
            ? route.fulfill({ json: { view, article: item } })
            : route.fulfill({ status: 404, json: {} });
        }
        return route.fulfill({ status: 404, json: {} });
      });

      try {
        await page.goto(origin + (theme === 'dark' ? '?dark' : ''));
        const workspace = page.getByRole('main', { name: '品牌自媒体工作区' });

        // 1. Cancel schedule directly from Calendar semantic <article> card ->
        //    handle 409 conflict via「按最新版本继续」, confirm card removed & focus preserved
        await workspace
          .getByRole('button', { name: withoutBody.title, exact: true })
          .waitFor();
        const withoutBodyCard = workspace.getByRole('article', {
          name: withoutBody.title,
          exact: true,
        });
        const calendarUnscheduleButton = withoutBodyCard.getByRole('button', {
          name: '取消排期',
          exact: true,
        });
        expect(
          await calendarUnscheduleButton.getAttribute('aria-describedby'),
        ).toBe(`brand-calendar-article-${withoutBody.id}`);
        await calendarUnscheduleButton.click();
        const unscheduleDialog = page.getByRole('dialog', { name: '取消排期' });
        await unscheduleDialog.waitFor();
        await unscheduleDialog
          .getByRole('button', { name: '确认取消排期', exact: true })
          .click();
        // Cross-month calendar 409 recovery fetches view='article', surfaces
        // 「按最新版本继续」, and moves keyboard focus directly onto it (P1-1 + P2-2)
        const adoptButton = unscheduleDialog.getByRole('button', {
          name: '按最新版本继续',
          exact: true,
        });
        await adoptButton.waitFor();
        await expect
          .poll(() =>
            page.evaluate(
              () =>
                document.activeElement?.getAttribute(
                  'data-brand-media-adopt-revision',
                ) !== null,
            ),
          )
          .toBe(true);
        await adoptButton.click();
        await unscheduleDialog
          .getByRole('button', { name: '确认取消排期', exact: true })
          .click();
        await workspace
          .getByText('排期已取消，文章已退回草稿。', { exact: true })
          .waitFor();
        expect(
          await workspace
            .getByRole('button', { name: withoutBody.title, exact: true })
            .count(),
        ).toBe(0);
        await expect
          .poll(() =>
            page.evaluate(() => document.activeElement !== document.body),
          )
          .toBe(true);

        // 1b. Calendar 409 -> probe 404 (deleted concurrently, P1-1):
        //     shows explicit deleted terminal message, disables confirm, and removes card from calendar
        const deletedCalCard = workspace.getByRole('article', {
          name: deletedFromCalendar.title,
          exact: true,
        });
        await deletedCalCard
          .getByRole('button', { name: '取消排期', exact: true })
          .click();
        const deletedCalDialog = page.getByRole('dialog', { name: '取消排期' });
        await deletedCalDialog.waitFor();
        await deletedCalDialog
          .getByRole('button', { name: '确认取消排期', exact: true })
          .click();
        await deletedCalDialog
          .getByText(
            '文章已被删除，当前操作不再适用，请关闭弹窗查看最新列表。',
            {
              exact: true,
            },
          )
          .waitFor();
        expect(
          await deletedCalDialog
            .getByRole('button', { name: '确认取消排期', exact: true })
            .isDisabled(),
        ).toBe(true);
        await deletedCalDialog
          .getByRole('button', { name: '取消', exact: true })
          .click();
        await expect
          .poll(() =>
            workspace
              .getByRole('button', {
                name: deletedFromCalendar.title,
                exact: true,
              })
              .count(),
          )
          .toBe(0);

        // 2. Open scheduled article with body in Articles tab
        await workspace
          .getByRole('tab', { name: '文章库', exact: true })
          .click();
        await workspace
          .getByRole('button', { name: withBody.title, exact: true })
          .click();
        await workspace
          .getByRole('button', { name: '标记已发布', exact: true })
          .waitFor();
        await page.screenshot({
          path: join(artifacts, `brand-scheduled-${width}-${theme}.png`),
        });
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);

        // 3. Publish modal rejects invalid wechat & xiaohongshu URLs (including
        //    backslash anywhere), then accepts valid wechat + xiaohongshu links
        await workspace
          .getByRole('button', { name: '标记已发布', exact: true })
          .click();
        const publishDialog = page.getByRole('dialog', { name: '标记已发布' });
        await publishDialog.waitFor();
        const wechatInput = publishDialog.getByLabel('微信公众号链接（选填）');
        const xhsInput = publishDialog.getByLabel('小红书链接（选填）');
        const confirmPublish = publishDialog.getByRole('button', {
          name: '确认已发布',
          exact: true,
        });
        await wechatInput.fill('javascript:alert(1)');
        const wechatErrId = await wechatInput.getAttribute('aria-describedby');
        expect(wechatErrId).toBeTruthy();
        const wechatErrNode = publishDialog.locator(`[id="${wechatErrId!}"]`);
        await wechatErrNode.waitFor();
        expect(await wechatErrNode.getAttribute('aria-live')).toBe('polite');
        expect(await wechatErrNode.textContent()).toContain(
          '请输入以 http:// 或 https:// 开头的有效链接',
        );
        expect(await confirmPublish.isDisabled()).toBe(true);
        await page.screenshot({
          path: join(artifacts, `brand-publish-dialog-${width}-${theme}.png`),
        });
        // Full-width space (\u3000) & NBSP (\u00A0) around valid URL submit cleanly
        // without browser native <input type="url"> blocking submission
        await wechatInput.fill(
          '\u3000https://mp.weixin.qq.com/s/demo-article\u00A0',
        );
        // Xiaohongshu backslash URL is rejected with aria-describedby feedback
        await xhsInput.fill('https://www.xiaohongshu.com\\explore/demo');
        const xhsErrId = await xhsInput.getAttribute('aria-describedby');
        expect(xhsErrId).toBeTruthy();
        expect(await confirmPublish.isDisabled()).toBe(true);
        await xhsInput.fill('https://www.xiaohongshu.com/explore/demo-note');
        expect(await confirmPublish.isDisabled()).toBe(false);
        // Submit publish form via keyboard Enter from the xiaohongshu input
        await xhsInput.press('Enter');
        await workspace
          .getByText('已标记为已发布。', { exact: true })
          .waitFor();
        await workspace.getByRole('link', { name: /微信公众号/u }).waitFor();
        await workspace.getByRole('link', { name: /小红书/u }).waitFor();
        await workspace
          .getByRole('button', { name: '撤回发布', exact: true })
          .waitFor();
        await expect
          .poll(() =>
            page.evaluate(() => document.activeElement !== document.body),
          )
          .toBe(true);
        await page.screenshot({
          path: join(artifacts, `brand-published-${width}-${theme}.png`),
        });

        // 4. Export flows:
        //    (a) Escape pressed while focus is still on <main> outside [role="dialog"]
        //        closes the dialog without closing BrandMedia workspace
        //    (b) Non-version-conflict 409 unlocks without showing「按最新版本继续」
        //        and rotates requestId
        //    (c) Slow export guards against rapid double-click and blocks Escape while busy,
        //        then dispatches allrice:workbench-files-changed on completion
        await page.evaluate(() => {
          (
            window as unknown as { __brandFilesChanged?: number }
          ).__brandFilesChanged = 0;
          window.addEventListener('allrice:workbench-files-changed', () => {
            const win = window as unknown as { __brandFilesChanged: number };
            win.__brandFilesChanged += 1;
          });
        });
        await workspace
          .getByRole('button', { name: '导出为交付成果', exact: true })
          .click();
        const exportDialog = page.getByRole('dialog', {
          name: '导出为交付成果',
        });
        await exportDialog.waitFor();
        // Simulate Escape firing on <main> before async dialog autofocus settles
        // (Base-UI marks <main> aria-hidden while open, so dispatch directly on the trigger node)
        const preFocusEscapeCancelled = await page.evaluate(() => {
          const trigger = document.querySelector<HTMLButtonElement>(
            'main button[data-brand-media-return="export"]',
          );
          if (!trigger) return false;
          const event = new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          });
          trigger.dispatchEvent(event);
          return event.defaultPrevented;
        });
        expect(preFocusEscapeCancelled).toBe(true);
        await exportDialog.waitFor({ state: 'hidden' });
        expect(await workspace.isVisible()).toBe(true);

        // Reopen export dialog ->
        // (1) First submit hits retryable 409 (EmployeeAccessBusyError):
        //     stays immediately retryable, keeps focus inside dialog, preserves SAME requestId!
        await workspace
          .getByRole('button', { name: '导出为交付成果', exact: true })
          .click();
        await exportDialog.waitFor();
        const confirmExport = exportDialog.getByRole('button', {
          name: '确认导出',
          exact: true,
        });
        await confirmExport.click();
        await exportDialog
          .getByText('当前记录正在处理中，本次操作未生效，请稍后重试。', {
            exact: true,
          })
          .waitFor();
        expect(await confirmExport.isDisabled()).toBe(false);
        await expect
          .poll(() =>
            page.evaluate(() =>
              Boolean(document.activeElement?.closest('[role="dialog"]')),
            ),
          )
          .toBe(true);

        // (2) Second submit hits non-retryable same-revision 409 (body_text_unavailable) whose
        //     first background article refresh fails with 500 -> surfaces「重新读取最新版本」
        //     and moves focus directly onto it (P2-2); clicking it recovers with same
        //     revision, unlocks confirmExport WITHOUT stealing focus to background <h2>,
        //     and preserves SAME requestId!
        await confirmExport.click();
        await exportDialog
          .getByText(
            '文章正文暂不可读或编码格式无效，请重新生成正文后再导出。',
            { exact: true },
          )
          .waitFor();
        const retryRefreshButton = exportDialog.getByRole('button', {
          name: '重新读取最新版本',
          exact: true,
        });
        await retryRefreshButton.waitFor();
        await expect
          .poll(() =>
            page.evaluate(
              () =>
                document.activeElement?.getAttribute(
                  'data-brand-media-conflict-retry',
                ) !== null,
            ),
          )
          .toBe(true);
        await retryRefreshButton.click();
        expect(
          await exportDialog
            .getByRole('button', { name: '按最新版本继续', exact: true })
            .count(),
        ).toBe(0);
        await expect.poll(() => confirmExport.isDisabled()).toBe(false);
        // P1-1 regression check: ArticleDetail remount after 409 refresh MUST NOT steal focus!
        await expect
          .poll(() =>
            page.evaluate(() =>
              Boolean(document.activeElement?.closest('[role="dialog"]')),
            ),
          )
          .toBe(true);

        // (3) Third submit hits same-revision request_conflict 409 -> unlocks AND rotates requestId (P1-2)
        await confirmExport.click();
        await exportDialog
          .getByText('这个请求标识已用于另一项操作，请核对原结果。', {
            exact: true,
          })
          .waitFor();
        await expect.poll(() => confirmExport.isDisabled()).toBe(false);

        // (4) Fourth submit hits HTTP 413 QUOTA_EXCEEDED -> displays clear message & allows retry with SAME requestId
        await confirmExport.click();
        await exportDialog
          .getByText('当前工作区存储空间配额不足，请清理空间后重试。', {
            exact: true,
          })
          .waitFor();
        expect(await confirmExport.isDisabled()).toBe(false);
        // Submit final export via keyboard Enter on focused confirm button
        await confirmExport.focus();
        await page.keyboard.press('Enter');
        await waitForSlowExportStart;
        // Rapid duplicate click while busy is ignored & Escape (inside or outside dialog) while busy does not close
        const busyExportButton = exportDialog.getByRole('button', {
          name: '正在导出…',
          exact: true,
        });
        expect(await busyExportButton.isDisabled()).toBe(true);
        await busyExportButton.evaluate((node: HTMLButtonElement) =>
          node.click(),
        );
        await page.keyboard.press('Escape');
        await page.evaluate(() => {
          const trigger = document.querySelector<HTMLButtonElement>(
            'main button[data-brand-media-return="export"]',
          );
          trigger?.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Escape',
              bubbles: true,
              cancelable: true,
            }),
          );
        });
        expect(await exportDialog.isVisible()).toBe(true);
        expect(exportRequests).toHaveLength(5);
        // Retryable 409 & body_text_unavailable preserve requestId (req[1]===req[0], req[2]===req[0]);
        // request_conflict rotates requestId (req[3]!==req[0]); 413 preserves rotated requestId (req[4]===req[3])!
        expect(exportRequests[1]).toBe(exportRequests[0]);
        expect(exportRequests[2]).toBe(exportRequests[0]);
        expect(exportRequests[3]).not.toBe(exportRequests[0]);
        expect(exportRequests[4]).toBe(exportRequests[3]);
        releaseSlowExport?.();
        await workspace
          .getByText(
            `已导出为交付成果：${withBody.title}.md及 1 张配图，可在对话「交付成果」和个人文件台查看下载。`,
            { exact: true },
          )
          .waitFor();
        expect(exportRequests).toHaveLength(5);
        expect(
          await page.evaluate(
            () =>
              (window as unknown as { __brandFilesChanged?: number })
                .__brandFilesChanged,
          ),
        ).toBe(1);

        // 5. Unpublish returns to scheduled and clears platform links
        await workspace
          .getByRole('button', { name: '撤回发布', exact: true })
          .click();
        const unpublishDialog = page.getByRole('dialog', { name: '撤回发布' });
        await unpublishDialog.waitFor();
        await unpublishDialog
          .getByRole('button', { name: '确认撤回发布', exact: true })
          .click();
        await workspace
          .getByText('已撤回发布，文章回到已排期状态。', { exact: true })
          .waitFor();
        expect(
          await workspace.getByRole('link', { name: /微信公众号/u }).count(),
        ).toBe(0);
        expect(
          await workspace.getByRole('link', { name: /小红书/u }).count(),
        ).toBe(0);
        await workspace
          .getByRole('button', { name: '取消排期', exact: true })
          .waitFor();

        // 5b. Unschedule from Article Detail toolbar, reschedule, and publish with BOTH links empty (null)
        await workspace
          .getByRole('button', { name: '取消排期', exact: true })
          .click();
        const detailUnscheduleDialog = page.getByRole('dialog', {
          name: '取消排期',
        });
        await detailUnscheduleDialog
          .getByRole('button', { name: '确认取消排期', exact: true })
          .click();
        await workspace
          .getByText('排期已取消，文章已退回草稿。', { exact: true })
          .waitFor();
        await workspace
          .getByRole('button', { name: '排期', exact: true })
          .click();
        const rescheduleDialog = page.getByRole('dialog', { name: '修改排期' });
        await rescheduleDialog
          .getByLabel('发布时间')
          .fill(`${nowMonth}-18T09:00`);
        await rescheduleDialog
          .getByRole('button', { name: '保存排期', exact: true })
          .click();
        await workspace.getByText('排期已保存。', { exact: true }).waitFor();
        await workspace
          .getByRole('button', { name: '标记已发布', exact: true })
          .click();
        const emptyLinksPublishDialog = page.getByRole('dialog', {
          name: '标记已发布',
        });
        await emptyLinksPublishDialog
          .getByRole('button', { name: '确认已发布', exact: true })
          .click();
        await workspace
          .getByText('已标记为已发布。', { exact: true })
          .waitFor();
        expect(
          await workspace.getByRole('link', { name: /微信公众号/u }).count(),
        ).toBe(0);
        expect(
          await workspace.getByRole('link', { name: /小红书/u }).count(),
        ).toBe(0);

        // 6. Re-schedule draft article without body -> verify export dialog blocks empty body cleanly
        await workspace
          .getByRole('button', { name: withoutBody.title, exact: true })
          .click();
        await workspace
          .getByRole('button', { name: '排期', exact: true })
          .click();
        const scheduleDialog = page.getByRole('dialog', { name: '修改排期' });
        await scheduleDialog
          .getByLabel('发布时间')
          .fill(`${nowMonth}-20T10:00`);
        await scheduleDialog
          .getByRole('button', { name: '保存排期', exact: true })
          .click();
        await workspace.getByText('排期已保存。', { exact: true }).waitFor();
        await workspace
          .getByRole('button', { name: '导出为交付成果', exact: true })
          .click();
        const emptyExportDialog = page.getByRole('dialog', {
          name: '导出为交付成果',
        });
        await emptyExportDialog
          .getByText('文章暂无正文，请先生成正文后再导出为交付成果。', {
            exact: true,
          })
          .waitFor();
        expect(
          await emptyExportDialog
            .getByRole('button', { name: '确认导出', exact: true })
            .isDisabled(),
        ).toBe(true);
        await emptyExportDialog
          .getByRole('button', { name: '取消', exact: true })
          .click();

        // 6b. Terminal-state 409 (P1-1): open「标记已发布」on scheduled article, server
        //     concurrently moves it back to draft -> clear terminal message, inputs & confirm disabled
        await workspace
          .getByRole('button', { name: '标记已发布', exact: true })
          .click();
        const terminalPublishDialog = page.getByRole('dialog', {
          name: '标记已发布',
        });
        await terminalPublishDialog.waitFor();
        await terminalPublishDialog
          .getByRole('button', { name: '确认已发布', exact: true })
          .click();
        await terminalPublishDialog
          .getByText(
            '文章已更新为草稿，当前操作不再适用，请关闭弹窗查看最新状态。',
            {
              exact: true,
            },
          )
          .waitFor();
        expect(
          await terminalPublishDialog
            .getByLabel('微信公众号链接（选填）')
            .isDisabled(),
        ).toBe(true);
        expect(
          await terminalPublishDialog
            .getByLabel('小红书链接（选填）')
            .isDisabled(),
        ).toBe(true);
        expect(
          await terminalPublishDialog
            .getByRole('button', { name: '确认已发布', exact: true })
            .isDisabled(),
        ).toBe(true);
        expect(
          await terminalPublishDialog
            .getByRole('button', { name: '按最新版本继续', exact: true })
            .count(),
        ).toBe(0);
        await terminalPublishDialog
          .getByRole('button', { name: '取消', exact: true })
          .click();

        // 6b-2. Direct POST 404 on detail schedule (already deleted, P1-1):
        //       locks dialog with deleted terminal message, disables input/confirm,
        //       and closing dialog unmounts zombie ArticleDetail + restores list focus
        await workspace
          .getByRole('button', { name: '排期', exact: true })
          .click();
        const direct404Dialog = page.getByRole('dialog', { name: '修改排期' });
        await direct404Dialog
          .getByLabel('发布时间')
          .fill(`${nowMonth}-22T11:00`);
        deleteWithoutBodyOnNextSchedule = true;
        await direct404Dialog
          .getByRole('button', { name: '保存排期', exact: true })
          .click();
        await direct404Dialog
          .getByText(
            '文章已被删除，当前操作不再适用，请关闭弹窗查看最新列表。',
            {
              exact: true,
            },
          )
          .waitFor();
        expect(await direct404Dialog.getByLabel('发布时间').isDisabled()).toBe(
          true,
        );
        expect(
          await direct404Dialog
            .getByRole('button', { name: '保存排期', exact: true })
            .isDisabled(),
        ).toBe(true);
        await direct404Dialog
          .getByRole('button', { name: '取消', exact: true })
          .click();
        await expect
          .poll(() =>
            workspace
              .getByRole('button', { name: withoutBody.title, exact: true })
              .count(),
          )
          .toBe(0);
        // Zombie ArticleDetail MUST unmount & focus must return to valid list control!
        expect(
          await workspace.locator('[data-brand-media-article-heading]').count(),
        ).toBe(0);
        await expect
          .poll(() =>
            page.evaluate(
              () =>
                document.activeElement instanceof Element &&
                document.activeElement.isConnected &&
                document.activeElement !== document.body &&
                Boolean(document.activeElement.closest('main')),
            ),
          )
          .toBe(true);

        // 6b-3. Detail export 409 -> probe 404 (deleted concurrently, P1-1):
        //       stays in deleted terminal dialog state (not hijacked by denyArticle),
        //       and closing dialog unmounts zombie ArticleDetail + removes from list
        await workspace
          .getByRole('button', {
            name: deletedOnDetailExport.title,
            exact: true,
          })
          .click();
        await workspace
          .getByRole('button', { name: '导出为交付成果', exact: true })
          .click();
        const deletedExportDialog = page.getByRole('dialog', {
          name: '导出为交付成果',
        });
        await deletedExportDialog.waitFor();
        await deletedExportDialog
          .getByRole('button', { name: '确认导出', exact: true })
          .click();
        await deletedExportDialog
          .getByText(
            '文章已被删除，当前操作不再适用，请关闭弹窗查看最新列表。',
            {
              exact: true,
            },
          )
          .waitFor();
        expect(
          await deletedExportDialog
            .getByRole('button', { name: '确认导出', exact: true })
            .isDisabled(),
        ).toBe(true);
        await deletedExportDialog
          .getByRole('button', { name: '取消', exact: true })
          .click();
        await expect
          .poll(() =>
            workspace
              .getByRole('button', {
                name: deletedOnDetailExport.title,
                exact: true,
              })
              .count(),
          )
          .toBe(0);
        expect(
          await workspace.locator('[data-brand-media-article-heading]').count(),
        ).toBe(0);
        await expect
          .poll(() =>
            page.evaluate(
              () =>
                document.activeElement instanceof Element &&
                document.activeElement.isConnected &&
                document.activeElement !== document.body &&
                Boolean(document.activeElement.closest('main')),
            ),
          )
          .toBe(true);

        // 6b-4. Stale background rev-3 while probe fails 500 (P1-2):
        //       background AI receipt bumps detail to rev 3 while dialog holds rev 2;
        //       server advances to rev 4; submit rev 2 hits 409 and probe returns 500 ->
        //       MUST show「重新读取最新版本」and ZERO stale rev-3「按最新版本继续」!
        await workspace
          .getByRole('button', {
            name: staleProbeArticle.title,
            exact: true,
          })
          .click();
        await workspace
          .getByRole('button', { name: '导出为交付成果', exact: true })
          .click();
        const staleDialog = page.getByRole('dialog', {
          name: '导出为交付成果',
        });
        await staleDialog.waitFor();
        // Release background AI receipt so detail refreshes in background to rev 3
        releaseStaleBgAiReceipt?.();
        await expect
          .poll(() =>
            page.evaluate(
              () =>
                document
                  .querySelector('[data-brand-media-article-heading]')
                  ?.textContent?.includes('背景v3') ?? false,
            ),
          )
          .toBe(true);
        // Server advances further to rev 4 and next probe read fails with 500
        const currentStale = articles.get(staleProbeArticle.id)!;
        articles.set(staleProbeArticle.id, { ...currentStale, revision: 4 });
        failArticleRefreshOnce = true;
        await staleDialog
          .getByRole('button', { name: '确认导出', exact: true })
          .click();
        const staleRetryBtn = staleDialog.getByRole('button', {
          name: '重新读取最新版本',
          exact: true,
        });
        await staleRetryBtn.waitFor();
        expect(
          await staleDialog
            .getByRole('button', { name: '按最新版本继续', exact: true })
            .count(),
        ).toBe(0);
        // Retry probe succeeds with rev 4 -> adopts rev 4 and exports cleanly
        await staleRetryBtn.click();
        const staleAdoptBtn = staleDialog.getByRole('button', {
          name: '按最新版本继续',
          exact: true,
        });
        await staleAdoptBtn.waitFor();
        await staleAdoptBtn.click();
        await staleDialog
          .getByRole('button', { name: '确认导出', exact: true })
          .click();
        await staleDialog.waitFor({ state: 'hidden' });
        expect(staleProbeArticleExports).toEqual([2, 4]);

        // 6c. Real source_unavailable 409 on export + article read closes dialog via denyArticle
        await workspace
          .getByRole('button', { name: withBody.title, exact: true })
          .click();
        await workspace
          .getByRole('button', { name: '导出为交付成果', exact: true })
          .click();
        const deniedExportDialog = page.getByRole('dialog', {
          name: '导出为交付成果',
        });
        await deniedExportDialog.waitFor();
        failSourceDeniedExport = true;
        await deniedExportDialog
          .getByRole('button', { name: '确认导出', exact: true })
          .click();
        await deniedExportDialog.waitFor({ state: 'hidden' });
        await workspace
          .getByText('固定资料、来源记录或交付文件已不可用，请重新核对。', {
            exact: true,
          })
          .waitFor();

        expect(commandActions).toEqual([
          'unschedule',
          'unschedule',
          'unschedule',
          'publish',
          'unpublish',
          'unschedule',
          'schedule',
          'publish',
          'schedule',
          'publish',
          'schedule',
        ]);
        expect(pageErrors).toEqual([]);
      } finally {
        releaseStaleBgAiReceipt?.();
        releaseSlowExport?.();
        await page.close();
      }
    },
    30_000,
  );
});
