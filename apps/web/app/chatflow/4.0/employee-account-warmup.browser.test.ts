import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { chromium as Chromium } from '../../../../worker/node_modules/playwright-core/index.js';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;

const stamp = 'a'.repeat(64);
const directory = '/_next/static/dsh-profile/' + stamp + '/';
const entry = directory + 'managed/employee-account-entry.js';
const packets = [
  directory + 'bundles/' + 'b'.repeat(64) + '.js',
  directory + 'bundles/' + 'c'.repeat(64) + '.js',
];
const css = directory + 'managed/employee-account-entry.css';
const preparePath = '/api/v1/d-entry/account/prepare';
const browserStep = { timeout: 10_000 };
const publicAssets = new Map<string, string>([
  ...packets.map((path) => [path, 'fetch("/unexpected-execution");'] as const),
  [entry, 'document.querySelector("textarea").disabled = false;'],
  [css, 'textarea { color: rgb(17, 36, 54) }'],
]);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

suite('4.1 account entry cache warmup', () => {
  it('overlaps public downloads with navigation and consumes the HTTP cache in the admitted document', async () => {
    const require = createRequire(import.meta.url);
    const { build } = createRequire(require.resolve('tsx'))('esbuild');
    const { outputFiles }: { outputFiles: { path: string; text: string }[] } =
      await build({
        stdin: {
          contents: `
            import { createRoot } from 'react-dom/client';
            import { EmployeeAccountOpening, EmployeeAccountFirstConversation } from './employee-entry-transition';
            const { first, startupAssets, selection } = JSON.parse(document.getElementById('fixture').textContent);
            createRoot(document.getElementById('root')).render(first
              ? <EmployeeAccountFirstConversation selection={selection}
                  organizationId="org" sessionId="login" startupAssets={startupAssets} />
              : <EmployeeAccountOpening href="/chatflow/4.0/account" organizationId="org" sessionId="login"
                  selection={{...selection, threadId: "00000000-0000-4000-8000-000000000003"}} startupAssets={startupAssets} />);
          `,
          resolveDir: fileURLToPath(new URL('.', import.meta.url)),
          loader: 'tsx',
        },
        bundle: true,
        platform: 'browser',
        jsx: 'automatic',
        format: 'esm',
        outdir: '/fixture',
        write: false,
        define: { 'process.env.NODE_ENV': '"production"' },
        loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
      });
    const js = outputFiles.find(({ path }) => path.endsWith('.js'))!;
    const selection = {
      workspaceId: '00000000-0000-4000-8000-000000000001',
      employeeInstanceId: '00000000-0000-4000-8000-000000000002',
    };
    const { chromium }: { chromium: typeof Chromium } = createRequire(
      new URL('../../../../worker/package.json', import.meta.url),
    )('playwright-core');
    const browser = await chromium.launch({
      executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
    });
    try {
      for (const mode of ['existing', 'first', 'retry', 'partial'] as const) {
        const first = mode === 'first' || mode === 'retry';
        let rejectFirst = mode === 'retry';
        let acceptAssets = !rejectFirst;
        const failedCreate = deferred();
        const account = deferred();
        let prepared = false;
        let prepareReads = 0;
        const create = deferred();
        const commit = deferred();
        const starts: string[] = [];
        const failedDownloads = new Set<string>();
        const downloads: { path: string; cookie: string | undefined }[] = [];
        const unexpected: string[] = [];
        const server = createServer(async (req, res) => {
          const url = new URL(req.url!, 'http://localhost');
          const { pathname } = url;
          const body = publicAssets.get(pathname);
          if (body !== undefined) {
            if (!acceptAssets) {
              failedDownloads.add(pathname);
              res.writeHead(503, { 'cache-control': 'no-store' }).end();
              return;
            }
            downloads.push({ path: pathname, cookie: req.headers.cookie });
            if (mode === 'partial' && pathname === css) await commit.promise;
            res.writeHead(200, {
              'content-type': pathname.endsWith('.css')
                ? 'text/css'
                : 'application/javascript',
              'cache-control': 'public, max-age=31536000, immutable',
            });
            res.end(body);
          } else if (pathname === '/entry.js') {
            res.writeHead(200, { 'content-type': 'application/javascript' });
            res.end(js.text);
          } else if (pathname === '/open') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            const startupAssets = [
              ...publicAssets.keys(),
              ...packets,
              '/api/v1/d-entry/account/secret',
              directory + 'unknown.html',
            ];
            res.end(`<!doctype html><div id="root"></div>
              <script type="application/json" id="fixture">${JSON.stringify({ first, startupAssets, selection })}</script>
              <script type="module" src="/entry.js"></script>`);
          } else if (pathname === preparePath) {
            ++prepareReads;
            expect(req.headers['x-allrice-expected-session-id']).toBe('login');
            if (mode === 'existing' && prepareReads === 1) {
              res.writeHead(503).end();
              return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({ state: prepared ? 'ready' : 'preparing' }),
            );
          } else if (pathname === '/api/v1/sessions') {
            starts.push('create');
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const { operationId } = JSON.parse(
              Buffer.concat(chunks).toString(),
            );
            if (rejectFirst) {
              rejectFirst = false;
              await failedCreate.promise;
              res.writeHead(503).end();
              return;
            }
            await create.promise;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ...selection, threadId: operationId }));
          } else if (pathname === '/chatflow/4.0/account') {
            starts.push('document');
            await account.promise;
            res.writeHead(200, {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'private, no-store',
            });
            res.end(`<!doctype html><link rel="stylesheet" href="${css}">
              <textarea disabled aria-label="对话"></textarea>
              <script type="module">
                await Promise.all(${JSON.stringify(packets)}.map(async url => {
                  await (await fetch(url, { cache: 'force-cache', credentials: 'omit', redirect: 'error' })).arrayBuffer();
                }));
                await import('${entry}');
              </script>`);
          } else {
            if (pathname !== '/favicon.ico') unexpected.push(pathname);
            res.writeHead(404).end();
          }
        });
        const context = await browser.newContext();
        const pageErrors: string[] = [];
        let phase = 'setup';
        try {
          await new Promise<void>((resolve) =>
            server.listen(0, '127.0.0.1', resolve),
          );
          const address = server.address();
          if (!address || typeof address === 'string') throw Error('No port');
          const origin = 'http://127.0.0.1:' + address.port;
          // Warming is the anonymous public download. The document itself
          // retains the existing first-party navigation and credentials mode.
          await context.addCookies([
            { name: 'session', value: 'fixture', url: origin },
          ]);
          const page = await context.newPage();
          page.on('pageerror', ({ message }) => pageErrors.push(message));
          const network = await context.newCDPSession(page);
          await network.send('Network.enable');
          const pending = new Map<string, string>();
          const completed = new Set<string>();
          network.on('Network.responseReceived', ({ requestId, response }) => {
            const path = new URL(response.url).pathname;
            if (response.status === 200 && publicAssets.has(path))
              pending.set(requestId, path);
          });
          network.on('Network.loadingFinished', ({ requestId }) => {
            const path = pending.get(requestId);
            if (path) completed.add(path);
          });
          phase = 'opening the waiting document';
          page.setDefaultTimeout(browserStep.timeout);
          // Navigation commit can precede loading the entry bundle and React's
          // first effect. Subscribe to the actual prepare response before going.
          const prepare = first
            ? undefined
            : page.waitForResponse(
                (response) =>
                  response.url() === origin + preparePath &&
                  response.request().method() === 'POST',
              );
          const [firstPrepare] = await Promise.all([
            prepare,
            page.goto(origin + '/open', { waitUntil: 'commit' }),
          ]);
          if (firstPrepare)
            expect(firstPrepare.status()).toBe(mode === 'existing' ? 503 : 200);
          if (first) {
            const button = page.getByRole('button', { name: '新建会话' });
            await button.waitFor();
            expect(downloads).toHaveLength(0);
            await button.click();
            if (mode === 'retry') {
              await expect
                .poll(() => failedDownloads.size, browserStep)
                .toBe(publicAssets.size);
              failedCreate.resolve();
              await page.getByRole('alert').waitFor();
              starts.length = 0;
              acceptAssets = true;
              await button.click();
            }
          }
          phase = 'checking navigation and warm downloads';
          if (first)
            await expect.poll(() => starts, browserStep).toEqual(['create']);
          else expect(starts).toEqual([]);
          await expect
            .poll(() => downloads.length, browserStep)
            .toBe(publicAssets.size);
          expect(new Set(downloads.map(({ path }) => path))).toEqual(
            new Set(publicAssets.keys()),
          );
          expect(downloads.every(({ cookie }) => cookie === undefined)).toBe(
            true,
          );
          phase = 'waiting for the public bytes to finish';
          await expect
            .poll(() => completed.size, browserStep)
            .toBe(
              mode === 'partial' ? publicAssets.size - 1 : publicAssets.size,
            );
          phase = 'checking the admitted document and cache reuse';
          create.resolve();
          prepared = true;
          account.resolve();
          if (mode === 'partial') {
            await page.waitForURL('**/chatflow/4.0/account', {
              waitUntil: 'commit',
            });
            expect(completed.has(css)).toBe(false);
            commit.resolve();
          }
          await expect
            .poll(
              () =>
                page
                  .getByRole('textbox', { name: '对话' })
                  .isEditable({ timeout: 500 }),
              browserStep,
            )
            .toBe(true);
          expect(
            await page
              .getByRole('textbox', { name: '对话' })
              .evaluate((element) => getComputedStyle(element).color),
          ).toBe('rgb(17, 36, 54)');
          expect(starts).toEqual(first ? ['create', 'document'] : ['document']);
          expect(
            downloads.filter(({ path }) => mode !== 'partial' || path !== css),
          ).toHaveLength(
            mode === 'partial' ? publicAssets.size - 1 : publicAssets.size,
          );
          expect(unexpected).toEqual([]);
        } catch (cause) {
          throw Error(
            `mode=${mode} phase=${phase} prepareReads=${prepareReads} started=${starts} paths=${downloads.map(({ path }) => path)} pageErrors=${pageErrors}`,
            { cause },
          );
        } finally {
          failedCreate.resolve();
          create.resolve();
          account.resolve();
          commit.resolve();
          await context.close();
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});
