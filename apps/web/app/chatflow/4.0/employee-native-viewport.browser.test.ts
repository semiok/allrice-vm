import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { extname, join, resolve } from 'node:path';
import type { Browser } from '../../../../worker/node_modules/playwright-core/index.js';
import { expect, it, vi } from 'vitest';
import * as database from '@allrice/database';
import { deferred } from '../../../../../packages/d-entry-principal/test/host-fixture';
import {
  buildProfileFixture,
  closes,
  fixture,
  sessionToken,
} from '../../../../worker/src/d-entry/principal-page-carrier.fixture';
import * as authorization from '../../../lib/identity/session';
import * as nativeRequest from '../../../lib/d-entry/native-request';
import * as assets from '../../../lib/d-entry/released-profile-assets';
import { GET as documentRedirect } from './document/route';
import { GET as documentRoute } from './document/[...publicationPath]/route';

it.skipIf(process.env.ALLRICE_RUN_BROWSER_INTEGRATION !== '1')(
  'fits the native workbench to the viewport without scrolling either document',
  { timeout: 90_000 },
  async () => {
    const release = await buildProfileFixture();
    const f = await fixture(release);
    const { identity, selection } = f;
    f.host.catalog.items = f.host.catalog.items.map((row) =>
      String(row.sessionId) === 'root' ? { ...row, cwd: '/work' } : row,
    );
    f.host.catalog.pageRecords = [
      {
        type: 'event',
        event: {
          type: 'fixture-viewport',
          seq: 0,
          time: 1,
          data: {},
          ignorable: true,
        },
      },
    ];
    const version = {
      id: identity.employeeVersionId,
      manifest: {
        name: '验收员工',
        description: '隔离的工作台布局测试',
        appearance: undefined,
      },
    };
    const created = await f.registerOtherEmployee();
    const createdName = '新建的资料整理员工';
    let createPosts = 0;
    let sessionPosts = 0;
    let createdVisible = false;
    const allowCreate = deferred<void>();
    const allowCreatedDocument = deferred<void>();
    let documentRequested = false;
    const newSelection = {
      workspaceId: selection.workspaceId,
      employeeInstanceId: created.identity.employeeInstanceId,
      threadId: created.identity.threadId,
    };
    const visibleDirectory = () => {
      const entries = createdVisible
        ? [
            {
              address: identity,
              threadId: selection.threadId,
              name: version.manifest.name,
            },
            {
              address: created.identity,
              threadId: created.identity.threadId,
              name: createdName,
            },
          ]
        : [
            {
              address: identity,
              threadId: selection.threadId,
              name: version.manifest.name,
            },
          ];
      return {
        organizationId: identity.organizationId,
        workspaceId: identity.workspaceId,
        viewerId: identity.personId,
        employees: entries.map(({ address, name }) => {
          const named = { ...version, manifest: { ...version.manifest, name } };
          return {
            id: address.employeeInstanceId,
            instanceId: address.employeeInstanceId,
            employeeId: address.employeeInstanceId,
            isDefault: false,
            currentVersion: named,
            versions: [named],
          };
        }),
        sessions: entries.map(({ address, name, threadId }) => ({
          id: threadId,
          employeeInstanceId: address.employeeInstanceId,
          organizationId: address.organizationId,
          workspaceId: address.workspaceId,
          employeeAssignmentId: address.employeeInstanceId,
          employeeVersionId: address.employeeVersionId,
          ownerId: address.personId,
          visibility: 'private' as const,
          archivedAt: null,
          employeeName: name,
          activeRunIds: [],
          running: false,
          pendingInteraction: undefined,
          updatedAt: '2026-01-01T00:00:00.000Z',
          createdAt: '2026-01-01T00:00:00.000Z',
          title: '工作台布局验收',
        })),
      };
    };
    vi.spyOn(database, 'readDEntryEmployeeDirectory').mockImplementation(
      async () => visibleDirectory(),
    );
    vi.spyOn(authorization, 'requireRequestContext').mockResolvedValue(
      f.context,
    );
    vi.spyOn(nativeRequest, 'currentNativeRequest').mockImplementation(
      async (request, selected, context) => ({
        identity: f.selectionIdentity(selected),
        selection: selected,
        context,
        token: sessionToken,
        signal: request.signal,
      }),
    );
    vi.stubEnv(
      'ALLRICE_WORKER_INTERNAL_URL',
      'http://127.0.0.1:' + (f.worker.address() as AddressInfo).port,
    );

    const bytes = await readFile(join(release.directory, 'artifact.json'));
    const stamp = createHash('sha256').update(bytes).digest('hex');
    const manifest: { files: { path: string }[] } = JSON.parse(
      bytes.toString(),
    );
    const files = new Set(manifest.files.map(({ path }) => path));
    const assetRoot = '/_next/static/dsh-profile/' + stamp + '/';
    vi.spyOn(assets, 'readLocalProfileAssets').mockResolvedValue({
      stamp,
      root: assetRoot,
      paths: files,
      bundles: [],
      startup: [],
    });
    const require = createRequire(
      new URL(
        '../../../../../packages/dsh-web-composition/package.json',
        import.meta.url,
      ),
    );
    const bundle: { outputFiles: { path: string; contents: Uint8Array }[] } =
      await require('esbuild').build({
        stdin: {
          contents: `import './app/dsh-upstream/design-platform.css';
        import './app/dsh-upstream/base.css';
        import '@allrice/ui/tokens.css';
        import './app/styles/base.css';
        import { createRoot } from 'react-dom/client';
        import { EmployeeNativePage } from './app/chatflow/4.0/employee-native-page';
        createRoot(document.getElementById('root')).render(<EmployeeNativePage prepare query={location.search.slice(1)} />);`,
          loader: 'tsx',
          resolveDir: join(process.cwd(), 'apps/web'),
        },
        bundle: true,
        write: false,
        outdir: '/viewport-test',
        jsx: 'automatic',
        loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
      });
    const markup =
      '<!doctype html><link rel="stylesheet" href="/stdin.css"><div id="root"></div><script src="/stdin.js"></script>';
    const types: Record<string, string> = {
      '.css': 'text/css',
      '.js': 'text/javascript',
      '.wasm': 'application/wasm',
    };
    const errors: string[] = [];
    const loadDocument = deferred<void>();
    f.web.on('request', async (request, response) => {
      const url = new URL(request.url!, f.origin);
      const send = (type: string, data: string | Uint8Array) =>
        response.writeHead(200, { 'content-type': type }).end(data);
      const relay = async (result: Response) =>
        response
          .writeHead(result.status, Object.fromEntries(result.headers))
          .end(Buffer.from(await result.arrayBuffer()));
      try {
        const output = bundle.outputFiles.find(
          ({ path }) => path === '/viewport-test' + url.pathname,
        );
        if (output) return send(types[extname(url.pathname)]!, output.contents);
        if (url.pathname === '/chatflow/4.0') return send('text/html', markup);
        if (url.pathname === '/api/v1/d-entry/native-prewarm')
          return response.writeHead(204).end();
        if (url.pathname === '/api/v1/d-entry/identity')
          return send(
            'application/json',
            JSON.stringify({
              identity: f.selectionIdentity({
                workspaceId: url.searchParams.get('workspaceId'),
                employeeInstanceId: url.searchParams.get('employeeInstanceId'),
                ...(url.searchParams.get('threadId') && {
                  threadId: url.searchParams.get('threadId'),
                }),
              }),
            }),
          );
        if (
          url.pathname === '/api/v1/employee-instances' &&
          request.method === 'POST'
        ) {
          createPosts++;
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const input = JSON.parse(Buffer.concat(chunks).toString());
          expect(input.expectedOwnerId).toBe(identity.personId);
          expect(input.profile.name).toBe(createdName);
          await allowCreate.promise;
          createdVisible = true;
          const source = {
            kind: 'tenant_version',
            employeeVersionId: identity.employeeVersionId,
          };
          return send(
            'application/json',
            JSON.stringify({
              instance: {
                id: newSelection.employeeInstanceId,
                assignmentId: newSelection.employeeInstanceId,
                organizationId: identity.organizationId,
                workspaceId: identity.workspaceId,
                ownerId: identity.personId,
                kind: 'custom',
                revision: 1,
                profile: input.profile,
                source,
                creationSource: source,
                createdAt: '2026-11-28T00:00:00.000Z',
                updatedAt: '2026-11-28T00:00:00.000Z',
              },
            }),
          );
        }
        if (url.pathname === '/api/v1/sessions' && request.method === 'POST') {
          sessionPosts++;
          return send('application/json', JSON.stringify(newSelection));
        }
        if (url.pathname === '/api/v1/sessions')
          return send(
            'application/json',
            JSON.stringify({
              sessions: visibleDirectory().sessions,
              nextCursor: null,
            }),
          );
        if (url.pathname === '/api/v1/d-entry/native-rpc') {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const input = JSON.parse(Buffer.concat(chunks).toString());
          return await relay(
            await f.invoke(input.scopeId, sessionToken, input),
          );
        }
        for (const kind of ['bootstrap', 'assets'] as const) {
          if (url.pathname === '/api/v1/d-entry/profile/' + kind)
            return await relay(
              await f.publish(
                kind,
                url.searchParams.get('scopeId')!,
                Object.fromEntries(url.searchParams),
              ),
            );
        }
        if (url.pathname === '/chatflow/4.0/document') {
          await loadDocument.promise;
          if (
            url.searchParams.get('employeeInstanceId') ===
            newSelection.employeeInstanceId
          ) {
            documentRequested = true;
            await allowCreatedDocument.promise;
          }
          return await relay(await documentRedirect(new Request(url)));
        }
        const documentPrefix = '/chatflow/4.0/document/';
        if (url.pathname.startsWith(documentPrefix))
          return await relay(
            await documentRoute(new Request(url), {
              params: Promise.resolve({
                publicationPath: url.pathname
                  .slice(documentPrefix.length)
                  .split('/'),
              }),
            }),
          );
        if (url.pathname.startsWith(assetRoot)) {
          const asset = url.pathname.slice(assetRoot.length);
          if (files.has(asset))
            return send(
              types[extname(asset)] ?? 'application/octet-stream',
              await readFile(join(release.directory, asset)),
            );
        }
        return response.writeHead(404).end();
      } catch (error) {
        errors.push(String(error));
        return response.writeHead(500).end();
      }
    });

    const executablePath =
      process.env.ALLRICE_BROWSER_EXECUTABLE ??
      process.env.ALLRICE_MANAGED_BROWSER_EXECUTABLE;
    const browser: Browser = await require('playwright-core').chromium.launch({
      executablePath,
    });
    closes.push(() => browser.close());
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      reducedMotion: 'reduce',
    });
    context.setDefaultTimeout(12_000);
    await context.addCookies([
      { name: 'allrice_session', value: sessionToken, url: f.origin },
    ]);
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('response', (result) => {
      if (result.status() >= 400)
        errors.push(result.status() + ' ' + new URL(result.url()).pathname);
    });
    await page.goto(
      f.origin + '/chatflow/4.0?' + new URLSearchParams(selection),
      { waitUntil: 'domcontentloaded' },
    );
    const iframe = page.locator('iframe[title="员工工作区"]');
    const workbench = iframe.contentFrame();
    const editor = workbench.locator(
      '[role="textbox"][data-composer-input][contenteditable="true"]',
    );
    try {
      try {
        await iframe.waitFor({ state: 'attached' });
        expect(
          await iframe.evaluate((frame) => getComputedStyle(frame).visibility),
        ).toBe('hidden');
        const waiting = await page.evaluate(() => {
          const root = document.documentElement;
          const style = getComputedStyle(root);
          return {
            overflowY: style.overflowY,
            gutter: style.scrollbarGutter,
            viewportWidth: root.clientWidth,
            windowWidth: window.innerWidth,
          };
        });
        expect(waiting.overflowY).toBe('hidden');
        expect(waiting.gutter).toBe('auto');
        expect(waiting.viewportWidth).toBe(waiting.windowWidth);
      } finally {
        loadDocument.resolve();
      }
      await editor.waitFor();
      await iframe.waitFor();
      await workbench.locator('#chat-sidebar').waitFor();
      await workbench.locator('#app [data-phase="active"]').waitFor();
      expect(await editor.isEditable()).toBe(true);
    } catch (error) {
      throw Error(JSON.stringify(errors), { cause: error });
    }
    await editor.fill('你好，帮我检查工作台布局。');
    for (const [width, height] of [
      [1440, 900],
      [1920, 1080],
      [1280, 720],
      [1050, 610],
    ] as const) {
      await page.setViewportSize({ width, height });
      const outer = await iframe.evaluate((frame) => ({
        bottom: frame.getBoundingClientRect().bottom,
        width: frame.getBoundingClientRect().width,
        scrollHeight: document.scrollingElement!.scrollHeight,
        overflowY: getComputedStyle(document.documentElement).overflowY,
      }));
      const inner = await editor.evaluate((input) => ({
        mount: document.getElementById('app')!.getBoundingClientRect().bottom,
        sidebar: document
          .getElementById('chat-sidebar')!
          .getBoundingClientRect().bottom,
        conversation: input
          .closest('[data-phase="active"]')!
          .getBoundingClientRect().bottom,
        composer: input.closest('[data-composer-card]')!.getBoundingClientRect()
          .bottom,
        scrollHeight: document.scrollingElement!.scrollHeight,
        overflowY: [document.documentElement, document.body].map(
          (element) => getComputedStyle(element).overflowY,
        ),
        height: innerHeight,
      }));
      expect(outer.bottom).toBeCloseTo(height, 0);
      expect(outer.width).toBeCloseTo(width, 0);
      expect(outer.scrollHeight).toBe(height);
      expect(inner.height).toBe(height);
      expect(inner.mount).toBeCloseTo(height, 0);
      expect(inner.sidebar).toBeCloseTo(height, 0);
      expect(inner.conversation).toBeCloseTo(height, 0);
      expect(inner.composer).toBeGreaterThan(height - 32);
      expect(inner.composer).toBeLessThanOrEqual(height);
      expect(inner.scrollHeight).toBe(height);
      expect(inner.overflowY).not.toContain('scroll');
      expect(outer.overflowY).not.toBe('scroll');
    }
    const evidence = process.env.ALLRICE_RUN_PASS_A_EVIDENCE;
    const directory = evidence
      ? resolve(process.env.HOME!, '..', 'evidence', evidence, 'native-handoff')
      : undefined;
    async function capture(stage: string, includeFrame = false) {
      if (!directory) return;
      await mkdir(directory, { recursive: true });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme });
          await page.evaluate((dark) => {
            document.body.toggleAttribute('data-ds-dark-theme', dark);
          }, colorScheme === 'dark');
          // The held target navigation deliberately has no execution context.
          if (includeFrame)
            await page
              .frameLocator('iframe:visible')
              .locator('body')
              .evaluate((body, dark) => {
                body.toggleAttribute('data-ds-dark-theme', dark);
              }, colorScheme === 'dark');
          await page.screenshot({
            path: join(directory, `${stage}-${width}-${colorScheme}.png`),
            animations: 'disabled',
          });
        }
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    try {
      await workbench
        .getByRole('button', { name: '创建员工', exact: true })
        .click();
      const create = workbench.getByRole('dialog', { name: '创建 AI 员工' });
      await create.locator('[data-employee-name]').fill(createdName);
      await create.getByRole('button', { name: '确认创建' }).click();
      await expect.poll(() => createPosts).toBe(1);
      await capture('create-submitting', true);
      allowCreate.resolve();
      await expect
        .poll(() => ({ createPosts, sessionPosts, documentRequested }))
        .toEqual({ createPosts: 1, sessionPosts: 1, documentRequested: true });
      const waiting = page.getByRole('dialog', { name: '打开员工工作台' });
      await waiting.waitFor();
      expect(await page.locator('iframe:visible').count()).toBe(0);
      expect(await waiting.boundingBox()).toEqual({
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
      });
      expect(
        await page
          .locator('iframe')
          .first()
          .evaluate(
            (frame: HTMLIFrameElement) =>
              frame.contentDocument?.documentElement.inert,
          ),
      ).toBe(true);
      await page.mouse.click(100, 94);
      await page.keyboard.press('Tab');
      expect(
        await waiting.evaluate((node) => node.contains(document.activeElement)),
      ).toBe(true);
      await capture('awaiting-native-editor');
      const firstReady = page.evaluate(
        ({ employeeId, name }) =>
          new Promise<{
            hero: boolean;
            editor: boolean;
            sidebar: boolean;
            header: boolean;
          }>((resolve, reject) => {
            const timeout = setTimeout(
              () => reject(new Error('Target frame never became interactive')),
              12_000,
            );
            function sample() {
              for (const frame of document.querySelectorAll('iframe')) {
                const target = frame.contentDocument;
                const app = target?.getElementById('app');
                if (
                  !target ||
                  app?.dataset.employeeInstanceId !== employeeId ||
                  target.documentElement.inert ||
                  getComputedStyle(frame).visibility !== 'visible'
                )
                  continue;
                clearTimeout(timeout);
                resolve({
                  hero: !!target.querySelector('[data-allrice-hero-brand]'),
                  editor: !!target.querySelector(
                    '[data-composer-input][contenteditable="true"]',
                  ),
                  sidebar:
                    target
                      .getElementById('chat-sidebar')
                      ?.textContent?.includes(name) ?? false,
                  header: !!target.querySelector(
                    '[data-conversation-header-leading]',
                  ),
                });
                return;
              }
              requestAnimationFrame(sample);
            }
            requestAnimationFrame(sample);
          }),
        { employeeId: newSelection.employeeInstanceId, name: createdName },
      );
      allowCreatedDocument.resolve();
      const firstFrame = await firstReady;
      expect(firstFrame).toEqual({
        hero: true,
        editor: true,
        sidebar: true,
        header: true,
      });
      const target = page.frameLocator('iframe:visible');
      await target.locator('[data-allrice-hero-brand]').waitFor();
      const next = target.locator('[role="textbox"][data-composer-input]');
      expect(await next.isEditable()).toBe(true);
      expect(await waiting.count()).toBe(0);
      expect(new URL(page.url()).searchParams.get('employeeInstanceId')).toBe(
        newSelection.employeeInstanceId,
      );
      await target
        .locator('#chat-sidebar')
        .getByText(createdName, { exact: true })
        .waitFor();
      await next.fill('验收新员工的输入框');
      expect(await next.textContent()).toBe('验收新员工的输入框');
      await next.fill('');
      expect(createPosts).toBe(1);
      expect(sessionPosts).toBe(1);
      await capture('native-brand-hero-ready', true);
      if (directory)
        await writeFile(
          join(directory, 'browser.json'),
          JSON.stringify(
            {
              chromium: browser.version(),
              node: process.version,
              platform: process.platform,
              profile: 'locked rc.2',
              deviceScaleFactor: 1,
              reducedMotion: 'reduce',
              createPosts,
              sessionPosts,
              firstFrame,
            },
            null,
            2,
          ),
        );
    } catch (error) {
      const state = await page.evaluate(() => ({
        wait: [...document.querySelectorAll('[role="dialog"]')].map(
          (dialog) => ({
            title: dialog.getAttribute('aria-label'),
            labelledBy: dialog.getAttribute('aria-labelledby'),
            heading: dialog.querySelector('h1')?.textContent,
          }),
        ),
      }));
      throw Error(
        JSON.stringify({
          errors,
          createPosts,
          sessionPosts,
          documentRequested,
          state,
        }),
        { cause: error },
      );
    } finally {
      allowCreate.resolve();
      allowCreatedDocument.resolve();
    }
    await context.close();
  },
);
