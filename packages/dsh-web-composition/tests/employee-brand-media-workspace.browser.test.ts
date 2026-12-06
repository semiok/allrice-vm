import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrandMediaAiRun, BrandMediaArticle } from '@allrice/contracts';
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
        if (view === 'calendar')
          return route.fulfill({ json: { view, items: [] } });
        if (view === 'articles' && url.searchParams.has('state'))
          await waitForRead;
        if (view === 'articles')
          return route.fulfill({
            json: {
              view,
              items: articles,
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
});
