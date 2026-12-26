import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { renderToString } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  accountDisabledCode,
  accountEntrySessionHeader,
  sessionRevocationReasonHeader,
  loginLandingSessionParam,
  withheldWriteReceiptHeader,
} from '@allrice/contracts';
import type * as Database from '@allrice/database';
import type {
  Browser,
  chromium as Chromium,
} from '../../../../worker/node_modules/playwright-core/index.js';
import { AUTH_AUTHORITY_CHANNEL } from '../../../lib/d-entry/auth-authority-broadcast';
import { accountNativeDraftPrefix } from '../../../lib/d-entry/account-draft-handoff';
import { controlAccountWorkbench } from '../../../lib/d-entry/account-workbench-http';
import {
  accountWorkbenchLoading,
  accountWorkspaceStartMarkup,
} from '../../../lib/d-entry/account-workbench-loading';
import {
  workspaceStartHandoffKey,
  workspaceStartScope,
} from '../../../lib/d-entry/account-workbench-timing';
import { appearanceScript } from '../../../lib/theme/theme-script';
import { loginLandingScript } from '../../../lib/portal/login-landing';
import { GET as account } from './account/route';
import EmployeeNativeEntryPage from './employee-entry-page';
import { EmployeeAccountEntry } from './employee-entry-transition';
import type { EmployeeEntryStatus } from './employee-entry-status';

const renderedStates = {
  warming: ['workbench-load', 'status'],
  'account-preparing': ['workspace-start', 'status'],
  'first-employee-creating': ['employee-create', 'status'],
  'first-employee-failed': ['employee-create-failed', 'alert'],
  accepted: ['workspace-start', 'status'],
  starting: ['workspace-start', 'status'],
  restarting: ['reconnect', 'status'],
  'waiting-for-capacity': ['workspace-start', 'status'],
  'restart-confirmation': ['reconnect', 'status'],
  opening: ['workbench-load', 'status'],
  cancelled: ['reconnect', 'status'],
  failed: ['workbench-failed', 'alert'],
  'asset-timeout': ['workbench-failed', 'alert'],
  'selection-unavailable': ['conversation-unavailable', 'alert'],
  'sign-in': ['sign-in', 'alert'],
  forbidden: ['access-denied', 'alert'],
  denied: ['access-denied', 'alert'],
  closing: ['reconnect', 'status'],
  unknown: ['reconnect', 'alert'],
} as const satisfies Record<
  Exclude<EmployeeEntryStatus, 'ready'>,
  readonly [string, 'status' | 'alert']
>;

const { coldContext, coldSelection, entryIdentity } = vi.hoisted(() => {
  const selection = {
    mode: 'draft' as const,
    workspaceId: '11111111-1111-4111-8111-111111111111',
    employeeInstanceId: '22222222-2222-4222-8222-222222222222',
  };
  return {
    coldSelection: selection,
    entryIdentity: { denied: false },
    coldContext: {
      actor: { type: 'user', id: '44444444-4444-4444-8444-444444444444' },
      organizationId: '55555555-5555-4555-8555-555555555555',
      sessionId: '66666666-6666-4666-8666-666666666666',
      workspaceId: selection.workspaceId,
    },
  };
});
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => ({ value: 'fixture-login' }) }),
}));
vi.mock('../../../lib/identity/session', async (original) => {
  const { IdentityError } = await import('@allrice/database');
  async function current() {
    if (entryIdentity.denied)
      throw new IdentityError('tenant_context_invalid', coldContext.sessionId);
    return coldContext;
  }
  return {
    ...(await original<object>()),
    getRequestContext: current,
    requireRequestContext: current,
  };
});
vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  requireDEntryAccountStartupIdentity: async () => undefined,
  hasDEntryAccountHttpPublication: () => true,
  findExistingDEntryAccountThread: async () => null,
}));
vi.mock('../../../lib/d-entry/entry-threads', async (original) => ({
  ...(await original<object>()),
  findDEntryEmployee: async () => ({
    workspaceId: coldSelection.workspaceId,
    employeeInstanceId: coldSelection.employeeInstanceId,
  }),
}));
vi.mock('../../../lib/d-entry/released-profile-assets', () => ({
  readStartupProfileAssetUrls: async () => [],
}));
vi.mock('../../../lib/d-entry/native-worker', async (original) => ({
  ...(await original<object>()),
  requestAccountWorkbench: async () => Response.json({ state: 'preparing' }),
}));

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;

suite('4.1 single-document workbench entry', () => {
  let browser: Browser;
  let entryScript: string;
  let entryStyles: string;

  beforeAll(async () => {
    const { build } =
      await import('../../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture');
    const {
      outputFiles,
    }: {
      outputFiles: { path: string; text: string }[];
    } = await build({
      stdin: {
        contents: `
          import '../../dsh-upstream/design-platform.css';
          import '../../dsh-upstream/base.css';
          import '@allrice/ui/tokens.css';
          import '../../styles/base.css';
          import { createRoot, hydrateRoot } from 'react-dom/client';
          import { renderToString } from 'react-dom/server.browser';
          import { EmployeeAccountEntry, EmployeeAccountInitialSetup, EmployeeAccountOpening, EmployeeEntryTransition } from './employee-entry-transition';
          import { EntryStatus } from './employee-entry-status';
          import { EmployeeFirstStart } from './employee-first-start';
          const root = document.getElementById('root');
          const path = location.pathname;
          if (path === '/states') {
            const app = createRoot(root);
            window.renderEntryStatus = (status) => {
              app.render(status === 'no-employees'
                ? <EmployeeFirstStart organizationId="org" workspaceId="workspace" viewerId="viewer" />
                : <EntryStatus status={status} activeLimit={24} settled
                    stop={status === 'waiting-for-capacity' ? () => {} : undefined}
                    retry={() => {}} />);

            };
          } else if (path === '/onboarding') {
            createRoot(root).render(<EmployeeEntryTransition><EmployeeAccountInitialSetup organizationId="org" workspaceId="11111111-1111-4111-8111-111111111111" sessionId="login" startupAssets={[]} /></EmployeeEntryTransition>);
          } else if (window.resolveEntry) {
            const view = <EmployeeAccountEntry initiallyFailed={window.initiallyFailed} />;
            if (window.hydrateResolvedEntry) hydrateRoot(root, view);
            else createRoot(root).render(view);
          } else if (path === '/empty') {
            createRoot(root).render(<EmployeeFirstStart organizationId="org" workspaceId="workspace" viewerId="viewer" />);
          } else if (path === '/portal' || path === '/creating' || path === '/failed') {
            const status = path === '/creating' ? 'first-employee-creating' :
              path === '/failed' ? 'first-employee-failed' : 'account-preparing';
            createRoot(root).render(<EmployeeEntryTransition>
              <EntryStatus status={status} settled={path === '/failed'} retry={() => { root.dataset.retried = 'true'; }} />
            </EmployeeEntryTransition>);
          } else {
            const view = <EmployeeEntryTransition><EmployeeAccountOpening href="/?employeeInstanceId=fixture"
              organizationId="org" sessionId="login"
              selection={{workspaceId:"11111111-1111-4111-8111-111111111111",employeeInstanceId:"22222222-2222-4222-8222-222222222222",threadId:"33333333-3333-4333-8333-333333333333"}} /></EmployeeEntryTransition>;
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
    entryScript = outputFiles.find(({ path }) => path.endsWith('.js'))!.text;
    entryStyles = outputFiles.find(({ path }) => path.endsWith('.css'))!.text;
    const { chromium }: { chromium: typeof Chromium } = createRequire(
      new URL('../../../../worker/package.json', import.meta.url),
    )('playwright-core');
    browser = await chromium.launch({
      executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
      ignoreDefaultArgs: ['--hide-scrollbars'],
    });
  }, 30_000);

  afterAll(() => browser?.close());

  it.each([
    ['light', '', 'rgb(255, 255, 255)'],
    ['dark', ' data-ds-dark-theme', 'rgb(21, 21, 23)'],
  ] as const)(
    'defers the raw workbench illustration over the %s canvas',
    async (scheme, body, color) => {
      const page = await browser.newPage({ colorScheme: scheme });
      try {
        for (const mountEarly of [false, true]) {
          await page.setContent(
            `<!doctype html>${accountWorkbenchLoading.styles}<body${body}><div id="app"></div>${accountWorkbenchLoading.overlay}`,
          );
          const paint = await page
            .locator('#allrice-workbench-loading')
            .evaluate((surface, mount) => {
              const panel = surface.querySelector('section')!;
              const animation = panel.getAnimations()[0]!;
              animation.pause();
              animation.currentTime = 359;
              const before = {
                canvas: getComputedStyle(surface).backgroundColor,
                visibility: getComputedStyle(panel).visibility,
              };
              if (mount) {
                const workbench = document.createElement('main');
                workbench.textContent = '员工工作台';
                document.getElementById('app')!.replaceChildren(workbench);
              }
              animation.currentTime = 360;
              const revealOpacity = getComputedStyle(panel).opacity;
              animation.currentTime = 480;
              return {
                before,
                revealOpacity,
                visibility: getComputedStyle(panel).visibility,
                opacity: getComputedStyle(panel).opacity,
                display: getComputedStyle(surface).display,
              };
            }, mountEarly);
          expect(paint.before).toEqual({ canvas: color, visibility: 'hidden' });
          if (mountEarly) {
            expect(paint.display).toBe('none');
            expect(
              await page
                .getByRole('heading', { name: '正在加载工作台' })
                .count(),
            ).toBe(0);
          } else {
            expect(paint).toMatchObject({
              display: 'grid',
              revealOpacity: '0',
              visibility: 'visible',
              opacity: '1',
            });
          }
        }
      } finally {
        await page.close();
      }
    },
  );

  it.each([
    ['entry', 401],
    ['entry', 403],
    ['entry', 404],
    ['entry-no-storage', 403],
    ['entry-without-login-proof', 403],
    ['ssr-account-withdrawn', 403],
    ['ssr-organization-withdrawn', 403],
    ['prepare', 401],
    ['prepare', 403],
    ['prepare', 404],
    ['prepare-replaced-login', 401],
    ['logout-broadcast', 200],
    ['explicit-logout', 200],
  ] as const)(
    'keeps local drafts unless the original login is retired on %s %i',
    async (phase, status) => {
      const page = await browser.newPage();
      const origin = 'https://entry-draft.test';
      const blockedStorage = phase === 'entry-no-storage';
      const unknownLogin = phase === 'entry-without-login-proof';
      const accountWithdrawn = phase === 'ssr-account-withdrawn';
      const organizationWithdrawn = phase === 'ssr-organization-withdrawn';
      const ssrWithdrawn = accountWithdrawn || organizationWithdrawn;
      const entryUrl =
        origin +
        (ssrWithdrawn ? '/' : '/?' + new URLSearchParams(coldSelection));
      const currentThread = crypto.randomUUID();
      const explicitLogout = phase === 'explicit-logout';
      const broadcast = phase === 'logout-broadcast';
      const replaced =
        phase === 'prepare-replaced-login' || broadcast || explicitLogout;
      const clearsLogin = status === 401 || broadcast || explicitLogout;
      const otherLogin =
        replaced || blockedStorage || unknownLogin
          ? crypto.randomUUID()
          : coldContext.sessionId;
      const otherWorkspace =
        organizationWithdrawn || (phase === 'prepare' && status === 403)
          ? crypto.randomUUID()
          : coldSelection.workspaceId;
      const otherOrganization = organizationWithdrawn
        ? crypto.randomUUID()
        : coldContext.organizationId;
      let entryPosts = 0;
      let returned = false;
      try {
        if (ssrWithdrawn) entryIdentity.denied = true;
        await page.route(origin + '/**', async (route) => {
          const url = new URL(route.request().url());
          if (url.pathname === '/entry.js')
            return route.fulfill({
              body: entryScript,
              contentType: 'text/javascript',
            });
          if (url.pathname.endsWith('/account/entry')) {
            if (ssrWithdrawn) {
              expect(route.request().method()).toBe('POST');
              entryPosts++;
              const reply = await controlAccountWorkbench(
                new Request(url, { method: 'POST', headers: { origin } }),
                'entry',
              );
              expect(reply.status).toBe(403);
              expect(reply.headers.get(accountEntrySessionHeader)).toBe(
                coldContext.sessionId,
              );
              expect(reply.headers.has('x-allrice-entry-draft-scope')).toBe(
                false,
              );
              return route.fulfill({
                status: reply.status,
                headers: Object.fromEntries(reply.headers),
                body: await reply.text(),
              });
            }
            if (unknownLogin) return route.fulfill({ status });
            if (phase === 'entry' || blockedStorage)
              return route.fulfill({
                status,
                headers: { [accountEntrySessionHeader]: coldContext.sessionId },
              });
            return route.fulfill({
              json: {
                kind: 'opening',
                href: '/',
                selection: coldSelection,
                organizationId: coldContext.organizationId,
                sessionId: coldContext.sessionId,
              },
            });
          }
          if (url.pathname.endsWith('/account/prepare'))
            return broadcast
              ? route.fulfill({ json: { state: 'preparing' } })
              : explicitLogout
                ? route.fulfill({ json: { state: 'failed' } })
                : route.fulfill({ status });
          if (url.pathname === '/api/v1/auth/logout')
            return route.fulfill({ status: 204 });
          const open = url.pathname === '/' && !returned;
          returned ||= open;
          if (open && ssrWithdrawn) {
            const entry = await EmployeeNativeEntryPage({
              searchParams: Promise.resolve({}),
            });
            expect(entry.type).toBe(EmployeeAccountEntry);
            expect(entry.props).toEqual({});
            const html = renderToString(entry);
            expect(html).not.toContain(coldContext.sessionId);
            expect(html).not.toContain(coldContext.organizationId);
            return route.fulfill({
              contentType: 'text/html; charset=utf-8',
              body: `<style>${entryStyles}</style><div id="root">${html}</div><script>window.resolveEntry=true;window.hydrateResolvedEntry=true</script><script type="module" src="/entry.js"></script>`,
            });
          }
          return route.fulfill({
            contentType: 'text/html; charset=utf-8',
            body: open
              ? `<style>${entryStyles}</style><div id="root"></div><script>window.resolveEntry = true</script><script type="module" src="/entry.js"></script>`
              : '<h1>已离开中转页</h1>',
          });
        });
        await page.goto(origin + '/seed');
        const marker = 'allrice:account-draft-handoff:v2';
        const current = crypto.randomUUID();
        const other = crypto.randomUUID();
        const otherThread = crypto.randomUUID();
        const otherEmployee =
          blockedStorage || unknownLogin
            ? coldSelection.employeeInstanceId
            : crypto.randomUUID();
        const currentKey = [
          marker,
          coldContext.sessionId,
          coldSelection.workspaceId,
          coldSelection.employeeInstanceId,
          currentThread,
          current,
        ].join(':');
        const otherKey = [
          marker,
          otherLogin,
          otherWorkspace,
          otherEmployee,
          otherThread,
          other,
        ].join(':');
        await page.evaluate(
          async ({
            marker,
            current,
            currentKey,
            other,
            otherKey,
            otherLogin,
            otherWorkspace,
            otherOrganization,
            currentThread,
            otherThread,
            otherEmployee,
            selection,
            login,
          }) => {
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
              const request = indexedDB.open('allrice-account-new', 1);
              request.onupgradeneeded = () =>
                request.result.createObjectStore('intents');
              request.onsuccess = () => resolve(request.result);
              request.onerror = () => reject(request.error);
            });
            try {
              await new Promise<void>((resolve, reject) => {
                const tx = db.transaction('intents', 'readwrite');
                const store = tx.objectStore('intents');
                store.put(
                  {
                    organizationId: login.organizationId,
                    files: [new File(['old bytes'], 'private.txt')],
                  },
                  currentKey,
                );
                store.put(
                  {
                    organizationId: otherOrganization,
                    files: [new File(['other employee bytes'], 'other.txt')],
                  },
                  otherKey,
                );
                for (const key of [
                  marker + ':' + login.sessionId,
                  'allrice:account-draft-handoff:v1',
                ])
                  store.put(
                    {
                      organizationId: login.organizationId,
                      files: [new File(['orphaned bytes'], 'orphan.txt')],
                    },
                    key + ':orphan',
                  );
                store.put(
                  { requestId: 'receipt' },
                  'allrice:account-new:unrelated',
                );
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error);
              });
              const scope = {
                workspaceId: selection.workspaceId,
                employeeInstanceId: selection.employeeInstanceId,
                loginSessionId: login.sessionId,
                organizationId: login.organizationId,
                personId: login.actor.id,
                unpublished: true,
              };
              sessionStorage.setItem(
                marker,
                JSON.stringify([
                  {
                    ...scope,
                    id: current,
                    threadId: currentThread,
                    nativeSessionId: 'current',
                  },
                  {
                    ...scope,
                    id: other,
                    loginSessionId: otherLogin,
                    workspaceId: otherWorkspace,
                    organizationId: otherOrganization,
                    threadId: otherThread,
                    nativeSessionId: 'other',
                    employeeInstanceId: otherEmployee,
                  },
                ]),
              );
            } finally {
              db.close();
            }
          },
          {
            marker,
            current,
            currentKey,
            other,
            otherKey,
            otherLogin,
            otherWorkspace,
            otherOrganization,
            currentThread,
            otherThread,
            otherEmployee,
            selection: coldSelection,
            login: coldContext,
          },
        );
        if (broadcast) {
          const preparing = page.waitForRequest((request) =>
            request.url().endsWith('/account/prepare'),
          );
          await page.goto(entryUrl);
          await preparing;
          const reload = page.waitForNavigation();
          await page.evaluate(
            ({ channelName, revokedLoginSessionId }) => {
              const bound = IDBKeyRange.bound;
              IDBKeyRange.bound = () => {
                IDBKeyRange.bound = bound;
                throw new DOMException(
                  'Storage is temporarily unavailable',
                  'UnknownError',
                );
              };
              const channel = new BroadcastChannel(channelName);
              channel.postMessage({
                epoch: 'new-login-epoch',
                kind: 'logout',
                sourceId: 'sibling',
                revoked: revokedLoginSessionId,
              });
              channel.close();
            },
            {
              channelName: AUTH_AUTHORITY_CHANNEL,
              revokedLoginSessionId: coldContext.sessionId,
            },
          );
          const blocked = page.getByRole('alert').filter({
            hasText: '暂时无法清理本地会话草稿，请重试。',
          });
          await blocked.waitFor();
          expect(page.url()).toBe(entryUrl);
          await blocked
            .getByRole('button', { name: '重试', exact: true })
            .click();
          await reload;
        } else if (explicitLogout) {
          await page.goto(entryUrl);
          await page
            .getByRole('button', { name: '退出登录', exact: true })
            .click();
          await page.waitForURL(origin + '/login?**');
        } else {
          if (blockedStorage)
            await page.addInitScript(() => {
              Object.defineProperty(window, 'sessionStorage', {
                configurable: true,
                get() {
                  throw new DOMException(
                    'Storage is disabled',
                    'SecurityError',
                  );
                },
              });
            });
          await page.goto(entryUrl);
          if (status === 401) await page.waitForURL(origin + '/login?**');
          else if (phase === 'prepare')
            await page.waitForURL(
              (url) => url.searchParams.get('openError') === 'denied',
            );
          else
            await page
              .locator('[data-employee-entry-status="denied"]')
              .waitFor();
        }
        const remaining = await page.evaluate(
          async ({ key, blockedStorage }) => {
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
              const request = indexedDB.open('allrice-account-new', 1);
              request.onsuccess = () => resolve(request.result);
              request.onerror = () => reject(request.error);
            });
            try {
              const keys = await new Promise<IDBValidKey[]>(
                (resolve, reject) => {
                  const request = db
                    .transaction('intents')
                    .objectStore('intents')
                    .getAllKeys();
                  request.onsuccess = () => resolve(request.result);
                  request.onerror = () => reject(request.error);
                },
              );
              const pointers = blockedStorage
                ? []
                : (JSON.parse(sessionStorage.getItem(key) ?? '[]') as {
                    id: string;
                  }[]);
              return { pointers: pointers.map(({ id }) => id), keys };
            } finally {
              db.close();
            }
          },
          { key: marker, blockedStorage },
        );
        if (ssrWithdrawn) expect(entryPosts).toBe(1);
        const preserveSibling = !clearsLogin || replaced;
        expect(remaining.pointers).toEqual(
          blockedStorage
            ? []
            : [
                ...(!clearsLogin ? [current] : []),
                ...(preserveSibling ? [other] : []),
              ],
        );
        expect(remaining.keys.toSorted()).toEqual(
          [
            ...(!clearsLogin
              ? [currentKey, marker + ':' + coldContext.sessionId + ':orphan']
              : []),
            ...(preserveSibling ? [otherKey] : []),
            'allrice:account-draft-handoff:v1:orphan',
            'allrice:account-new:unrelated',
          ].toSorted(),
        );
      } finally {
        entryIdentity.denied = false;
        await page.close();
      }
    },
    20_000,
  );

  describe('first-entry layout and recovery', () => {
    describe.each([1440, 390])('%i px viewport', (width) => {
      it('keeps the waiting dialog centered when the page reserves a scrollbar gutter', async () => {
        const page = await browser.newPage({
          viewport: { width, height: width === 390 ? 844 : 900 },
          colorScheme: 'light',
        });
        const background = () =>
          page
            .locator('[data-employee-entry-status]')
            .evaluate((element) => getComputedStyle(element).backgroundColor);
        page.setDefaultTimeout(5_000);
        let phase = 'loading the fixture';
        const errors: string[] = [];
        page.on('pageerror', (error) => errors.push(error.message));
        const timingLogs: Array<{ flow?: string; phase?: string }> = [];
        page.on('console', (message) => {
          if (message.type() !== 'info') return;
          const text = message.text();
          if (!text.startsWith('[d-entry.client-timing] ')) return;
          try {
            const payload = JSON.parse(
              text.slice('[d-entry.client-timing] '.length),
            ) as { flow?: string; phase?: string };
            timingLogs.push(payload);
          } catch {
            // Ignore unrelated console lines.
          }
        });
        let requests = 0;
        let prepareCalls = 0;
        let createCalls = 0;
        const attempts: string[] = [];
        let releaseCreation: () => void;
        const createReceipt = new Promise<void>((resolve) => {
          releaseCreation = resolve;
        });
        const recoveredSelection = {
          workspaceId: '11111111-1111-4111-8111-111111111111',
          employeeInstanceId: '22222222-2222-4222-8222-222222222222',
          mode: 'draft',
        };
        const originalProof = '44444444-4444-4444-8444-444444444444';
        const renewedProof = '55555555-5555-4555-8555-555555555555';
        const beforeHydrationUrl = 'http://entry.test/?before-hydration';
        try {
          await page.addInitScript((waitingUrl) => {
            if (location.href === waitingUrl) {
              localStorage.setItem(
                'allrice:account-workbench-appearance:fixture',
                'system',
              );
            }
            const originalFetch = window.fetch.bind(window);
            window.fetch = async (...args) => {
              const response = await originalFetch(...args);
              if (!response.headers.has('x-fixture-body-disconnected'))
                return response;
              return new Response(
                new ReadableStream({
                  start(controller) {
                    controller.error(
                      new TypeError('Synthetic body disconnect'),
                    );
                  },
                }),
                { status: response.status },
              );
            };
          }, beforeHydrationUrl);
          await page.route('http://entry.test/**', async (route) => {
            const url = new URL(route.request().url());
            const path = url.pathname;
            const beforeHydration = url.href === beforeHydrationUrl;
            if (path === '/api/v1/d-entry/account/first-entry') {
              const body = route.request().postDataJSON();
              expect(
                route.request().headers()['x-allrice-expected-session-id'],
              ).toBe('login');
              attempts.push(body.phase);
              if (body.phase === 'prepare') {
                prepareCalls++;
                if (prepareCalls === 1)
                  return route.fulfill({ json: { state: 'failed' } });
                if (prepareCalls === 2) expect(body.retry).toBe(true);
                if (width === 1440 && prepareCalls === 2) {
                  await page.evaluate(() => {
                    const originalNow = performance.now.bind(performance);
                    performance.now = () => originalNow() + 311_000;
                  });
                  return route.fulfill({ json: { state: 'preparing' } });
                }
                if (createCalls === 1) {
                  expect(body.retry).toBe(true);
                  if (width === 1440) {
                    return route.fulfill({ json: { state: 'existing' } });
                  }
                  return route.fulfill({
                    json: { state: 'ready', proofId: renewedProof },
                  });
                }
                if (width === 390 && createCalls === 2) {
                  expect(body.retry).toBe(true);
                  return route.fulfill({ json: { state: 'existing' } });
                }
                return route.fulfill({
                  json: { state: 'ready', proofId: originalProof },
                });
              }
              createCalls++;
              expect(body.proofId).toBe(
                createCalls === 1 ? originalProof : renewedProof,
              );
              await createReceipt;
              if (createCalls === 1) {
                if (width === 1440) {
                  // Lose the acknowledgement at the old cutoff, after the
                  // owner committed the selection.
                  await delay(4_500);
                  return route.abort('timedout');
                }
                return route.fulfill({ status: 404 });
              }
              return route.fulfill({
                headers: { 'x-fixture-body-disconnected': 'yes' },
                json: { state: 'created', selection: recoveredSelection },
              });
            }
            if (path === '/api/v1/d-entry/account/prepare')
              return route.fulfill({ json: { state: 'ready' } });
            if (path === '/' && url.searchParams.get('mode') === 'draft') {
              requests++;
              return route.fulfill({
                contentType: 'text/html; charset=utf-8',
                body: '<!doctype html><h1>员工工作台</h1>',
              });
            }
            if (path === '/' && !beforeHydration) {
              const target = '/?' + new URLSearchParams(recoveredSelection);
              return route.fulfill({
                contentType: 'text/html; charset=utf-8',
                body: `<!doctype html><script>location.replace(${JSON.stringify(target)})</script>`,
              });
            }
            if (path === '/entry.js')
              return route.fulfill({
                contentType: 'text/javascript',
                body: entryScript,
              });
            if (path === '/entry.css')
              return route.fulfill({
                contentType: 'text/css',
                body: entryStyles,
              });
            return route.fulfill({
              contentType: 'text/html; charset=utf-8',
              body: `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
                <style>::-webkit-scrollbar { width: 15px }</style>
                <link rel="stylesheet" href="/entry.css"><body>
                ${beforeHydration ? `<script>${appearanceScript({ choice: null, viewer: 'fixture' })}</script>` : ''}
                <div id="root"></div>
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
            await page.goto(
              stage === 'before-hydration'
                ? beforeHydrationUrl
                : 'http://entry.test/portal',
            );
            const heading = page.getByRole('heading', {
              name:
                stage === 'before-hydration'
                  ? '正在加载工作台'
                  : '正在启动工作空间',
            });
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
            expect(Math.abs(viewport.center - width / 2)).toBeLessThan(0.5);
            expect(viewport.gutter).toBe('auto');
            expect(viewport.width).toBe(width);
            expect(page.frames()).toHaveLength(1);
            if (stage === 'before-hydration') {
              expect(
                await heading.evaluate(
                  (node) =>
                    getComputedStyle(node.closest('section')!).animationDelay,
                ),
              ).toBe('0.36s');
              expect(errors).toEqual([]);
              expect(
                await page.locator('html').getAttribute('data-appearance'),
              ).toBe('system');
              expect(await background()).toBe('rgb(255, 255, 255)');
              await page.emulateMedia({ colorScheme: 'dark' });
              expect(await background()).toBe('rgb(21, 21, 23)');
              await page.emulateMedia({ colorScheme: 'light' });
              expect(await background()).toBe('rgb(255, 255, 255)');
            }
          }
          expect(requests).toBe(0);
          phase = 'checking the approved first-entry states';
          await page.emulateMedia({ reducedMotion: 'reduce' });
          await page.goto('http://entry.test/portal');
          const preparing = page.getByRole('status');
          await preparing
            .getByText('准备好后会自动继续', { exact: true })
            .waitFor();
          expect(await background()).toBe('rgb(255, 255, 255)');
          const readTypography = (element: Element) =>
            Array.from(element.querySelectorAll('h1, p'), (child) => {
              const { fontFamily, fontSize, fontWeight, lineHeight } =
                getComputedStyle(child);
              return { fontFamily, fontSize, fontWeight, lineHeight };
            });
          const preparingTypography = await preparing.evaluate(readTypography);
          expect(preparingTypography).toMatchObject([
            { fontSize: '20px', fontWeight: '600', lineHeight: '28px' },
            width === 390
              ? { fontSize: '14px', fontWeight: '400', lineHeight: '22px' }
              : { fontSize: '15px', fontWeight: '400', lineHeight: '26px' },
          ]);
          const preparingArt = preparing.locator(
            '[data-entry-scene="workspace-start"]',
          );
          expect(await preparingArt.count()).toBe(1);
          const preparingBox = (await preparingArt.boundingBox())!;
          expect(
            await preparingArt.evaluate(
              (el) => el.getAnimations({ subtree: true }).length,
            ),
          ).toBe(0);
          await page.goto('http://entry.test/creating');
          const creating = page.getByRole('status');
          await creating
            .getByRole('heading', { name: '正在创建 AI 员工' })
            .waitFor();
          expect(await background()).toBe('rgb(255, 255, 255)');
          await page.evaluate(() =>
            document.body.setAttribute('data-ds-dark-theme', ''),
          );
          expect(await background()).toBe('rgb(21, 21, 23)');
          await page.evaluate(() =>
            document.body.removeAttribute('data-ds-dark-theme'),
          );
          expect(await creating.evaluate(readTypography)).toEqual(
            preparingTypography,
          );
          const creatingArt = creating.locator(
            '[data-entry-scene="employee-create"]',
          );
          const creatingBox = await creatingArt.boundingBox();
          expect(creatingBox).toMatchObject({
            width: preparingBox.width,
            height: preparingBox.height,
            x: preparingBox.x,
          });
          expect(
            await creatingArt.evaluate(
              (el) => el.getAnimations({ subtree: true }).length,
            ),
          ).toBe(0);
          expect(await creating.getByText('小', { exact: true }).count()).toBe(
            0,
          );
          expect(await page.getByRole('button').count()).toBe(0);
          await page.goto('http://entry.test/failed');
          await page
            .getByRole('alert')
            .getByText('请重试，继续完成首次设置', { exact: true })
            .waitFor();
          await page.getByRole('button', { name: '重试', exact: true }).click();
          expect(await page.locator('#root').getAttribute('data-retried')).toBe(
            'true',
          );
          await page.goto('http://entry.test/empty');
          await page.getByRole('heading', { name: '还没有 AI 员工' }).waitFor();
          const createButton = page.getByRole('button', {
            name: '创建 AI 员工',
            exact: true,
          });
          expect(await page.getByRole('button').count()).toBe(1);
          expect(await page.getByRole('link').count()).toBe(0);
          const action = await createButton.evaluate((button) => {
            const box = button.getBoundingClientRect();
            return {
              center: (box.left + box.right) / 2,
              viewportCenter: document.documentElement.clientWidth / 2,
            };
          });
          expect(Math.abs(action.center - action.viewportCenter)).toBeLessThan(
            0.5,
          );
          await createButton.press('Enter');
          const creation = page.getByRole('dialog', { name: '创建 AI 员工' });
          await creation.getByPlaceholder('例如：文案专家、财务专员').waitFor();
          expect(
            await page.locator('main').getAttribute('inert'),
          ).not.toBeNull();
          await creation.getByRole('button', { name: '关闭' }).click();
          await creation.waitFor({ state: 'hidden' });
          await expect
            .poll(() =>
              createButton.evaluate(
                (button) => button.ownerDocument.activeElement === button,
              ),
            )
            .toBe(true);
          expect(requests).toBe(0);
          await page.goto(beforeHydrationUrl);
          phase = 'opening the returned account document';
          await page.evaluate(() => {
            (
              window as unknown as { hydrateEntryFixture(): void }
            ).hydrateEntryFixture();
          });
          await page.waitForURL(
            (url) =>
              url.pathname === '/' && url.searchParams.get('mode') === 'draft',
          );
          await page.getByRole('heading', { name: '员工工作台' }).waitFor();
          expect(requests).toBe(1);
          phase = 'retrying the real initial setup control';
          await page.goto('http://entry.test/onboarding');
          await page
            .getByRole('alert')
            .getByRole('heading', { name: '暂时无法创建员工', exact: true })
            .waitFor();
          expect(attempts).toEqual(['prepare']);
          await page.getByRole('button', { name: '重试', exact: true }).click();
          await page
            .getByRole('heading', { name: '正在创建 AI 员工' })
            .waitFor();
          await page
            .getByRole('status')
            .locator('[data-entry-scene="employee-create"]')
            .waitFor();
          releaseCreation!();
          await page
            .getByRole('heading', { name: '员工工作台' })
            .waitFor({ timeout: 12_000 });
          const query = new URL(page.url()).searchParams;
          expect(query.get('mode')).toBe('draft');
          expect(query.has('threadId')).toBe(false);
          expect(query.get('employeeInstanceId')).toBe(
            recoveredSelection.employeeInstanceId,
          );
          expect(attempts).toEqual(
            width === 1440
              ? ['prepare', 'prepare', 'prepare', 'create', 'prepare']
              : [
                  'prepare',
                  'prepare',
                  'create',
                  'prepare',
                  'create',
                  'prepare',
                ],
          );
          expect(await page.getByRole('alert').count()).toBe(0);
          expect(requests).toBe(2);
          await expect
            .poll(
              () =>
                timingLogs
                  .filter((entry) => entry.flow === 'account-opening')
                  .map((entry) => entry.phase),
              { timeout: 2_000 },
            )
            .toEqual(
              expect.arrayContaining([
                'first-prepare-start',
                'prepare-settled',
                'navigate-to-account',
              ]),
            );
          await expect
            .poll(
              () =>
                timingLogs
                  .filter((entry) => entry.flow === 'account-first-entry')
                  .map((entry) => entry.phase),
              { timeout: 2_000 },
            )
            .toEqual(
              expect.arrayContaining([
                'first-prepare-start',
                'prepare-settled',
                'create-start',
                'navigate-to-account',
              ]),
            );
          const serializedTimings = JSON.stringify(timingLogs);
          expect(serializedTimings).not.toContain(originalProof);
          expect(serializedTimings).not.toContain(renewedProof);
          expect(serializedTimings).not.toContain('"sessionId"');
          expect(serializedTimings).not.toContain('"organizationId"');
          expect(serializedTimings).not.toContain('"workspaceId"');
          expect(serializedTimings).not.toContain(
            '11111111-1111-4111-8111-111111111111',
          );
          expect(errors).toEqual([]);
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
      }, 30_000);
    });
  });

  it.each([1440, 390])(
    'renders the ten illustrations and every live region within a %ipx viewport in both themes',
    async (width) => {
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 900 },
        reducedMotion: 'reduce',
      });
      const screenshotDir = process.env.ALLRICE_E2E_SCREENSHOT_DIR;
      if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
      await page.route('http://entry.test/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/entry.js')
          return route.fulfill({
            contentType: 'text/javascript',
            body: entryScript,
          });
        if (path === '/entry.css')
          return route.fulfill({ contentType: 'text/css', body: entryStyles });
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/entry.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
        });
      });
      const states = Object.entries({
        ...renderedStates,
        'no-employees': ['no-employees', 'status'] as const,
      });
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.setDefaultTimeout(5_000);
      try {
        await page.goto('http://entry.test/states');
        await page.waitForFunction(() => 'renderEntryStatus' in window);

        for (const theme of ['light', 'dark'] as const) {
          await page.evaluate((color) => {
            document.documentElement.dataset.theme = color;
            document.body.toggleAttribute(
              'data-ds-dark-theme',
              color === 'dark',
            );
          }, theme);
          const captured = new Set<string>();
          for (const [status, [scene, role]] of states) {
            await page.evaluate((value) => {
              (
                window as unknown as { renderEntryStatus(status: string): void }
              ).renderEntryStatus(value);
            }, status);
            const card = page.locator(
              `[data-employee-entry-status="${status}"]`,
            );
            const live = card.getByRole(role);
            const art = live.locator(`[data-entry-scene="${scene}"]`);
            await art.waitFor();
            expect(await art.getAttribute('aria-hidden')).toBe('true');
            expect(await live.getAttribute('aria-atomic')).toBe('true');
            const viewport = await card.evaluate((element) => {
              const root = document.documentElement;
              const controlsAndArt = element.querySelectorAll(
                'h1, p, svg g[data-slot], button, a',
              );
              return {
                background: getComputedStyle(element).backgroundColor,
                horizontalOverflow: root.scrollWidth - root.clientWidth,
                verticalOverflow: root.scrollHeight - root.clientHeight,
                clipped: Array.from(controlsAndArt).some((node) => {
                  const box = node.getBoundingClientRect();
                  return (
                    box.width <= 0 ||
                    box.height <= 0 ||
                    box.left < 0 ||
                    box.right > root.clientWidth ||
                    box.top < 0 ||
                    box.bottom > root.clientHeight
                  );
                }),
                // Reduced motion keeps the waiting delay and skips the fade.
                animations: element
                  .getAnimations({ subtree: true })
                  .filter(
                    ({ effect }) =>
                      effect?.getComputedTiming().activeDuration !== 0,
                  ).length,
              };
            });
            expect(viewport, `${status} (${theme}, ${width}px)`).toEqual({
              background:
                theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(21, 21, 23)',
              horizontalOverflow: 0,
              verticalOverflow: 0,
              clipped: false,
              animations: 0,
            });
            if (screenshotDir && !captured.has(scene)) {
              await page.screenshot({
                path: join(screenshotDir, `${scene}-${width}-${theme}.png`),
              });
            }
            captured.add(scene);
          }
          expect(captured.size).toBe(10);
        }

        await page.evaluate(() => {
          (
            window as unknown as { renderEntryStatus(status: string): void }
          ).renderEntryStatus('first-employee-creating');
        });
        const creating = page.locator('[data-entry-scene="employee-create"]');
        await creating.waitFor();
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        expect(
          await creating.evaluate(
            (art) => art.getAnimations({ subtree: true }).length,
          ),
        ).toBeGreaterThan(0);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        expect(
          await creating.evaluate(
            (art) => art.getAnimations({ subtree: true }).length,
          ),
        ).toBe(0);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    },
    30_000,
  );

  it.each([
    { failure: 'entry', next: 'opening' },
    { failure: 'prepare', next: 'opening' },
    { failure: 'entry', next: 'initial-setup' },
    { failure: 'server', next: 'initial-setup' },
  ] as const)(
    'rediscovers $next at the bare URL after one retry on $failure failure',
    async ({ failure, next }) => {
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 },
      });
      page.setDefaultTimeout(5_000);
      const path = '/';
      const original = {
        workspaceId: coldSelection.workspaceId,
        employeeInstanceId: '77777777-7777-4777-8777-777777777777',
        threadId: '33333333-3333-4333-8333-333333333333',
      };
      const originalQuery = new URLSearchParams(original);
      if (failure === 'entry') originalQuery.set('openError', 'failed');
      const discoveries: string[] = [];
      const preparations: unknown[] = [];
      const creates: unknown[] = [];
      const proofId = '88888888-8888-4888-8888-888888888888';
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });

      await page.route('http://entry.test/**', async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname === '/entry.js')
          return route.fulfill({
            contentType: 'text/javascript',
            body: entryScript,
          });
        if (url.pathname === '/entry.css')
          return route.fulfill({
            contentType: 'text/css',
            body: entryStyles,
          });
        if (url.pathname === '/api/v1/d-entry/account/entry') {
          discoveries.push(url.search);
          if (url.search && failure === 'entry')
            return route.fulfill({ status: 503 });
          if (!url.search && next === 'initial-setup')
            return route.fulfill({
              json: {
                kind: 'initial-setup',
                ...coldContext,
                startupAssets: [],
              },
            });
          const selection = url.search ? original : coldSelection;
          return route.fulfill({
            json: {
              kind: 'opening',
              ...coldContext,
              selection,
              href: path + '?' + new URLSearchParams(selection),
            },
          });
        }
        if (url.pathname === '/api/v1/d-entry/account/prepare') {
          expect(request.headers()['x-allrice-expected-session-id']).toBe(
            coldContext.sessionId,
          );
          preparations.push(request.postDataJSON());
          if (discoveries.length === 1)
            return route.fulfill({ json: { state: 'failed' } });
          await held;
          return route.fulfill({ json: { state: 'ready' } });
        }
        if (url.pathname === '/api/v1/d-entry/account/first-entry') {
          expect(request.headers()['x-allrice-expected-session-id']).toBe(
            coldContext.sessionId,
          );
          const body = request.postDataJSON();
          if (body.phase === 'create') {
            creates.push(body);
            return route.fulfill({
              json: { state: 'created', selection: coldSelection },
            });
          }
          preparations.push(body);
          await held;
          return route.fulfill({ json: { state: 'ready', proofId } });
        }
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body:
            url.pathname === path && url.searchParams.get('mode') === 'draft'
              ? '<!doctype html><h1>员工工作台</h1>'
              : `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/entry.css"><div id="root"></div><script>window.resolveEntry=true;window.initiallyFailed=${failure === 'server'}</script><script type="module" src="/entry.js"></script>`,
        });
      });

      try {
        await page.goto('http://entry.test' + path + '?' + originalQuery);
        const retry = page.getByRole('button', { name: '重试', exact: true });
        await page
          .getByRole('alert')
          .getByRole('heading', {
            name: '暂时打不开工作台',
            exact: true,
          })
          .waitFor();
        expect(await page.getByRole('button').count()).toBe(2);
        expect(
          await page
            .getByRole('button', { name: '退出登录', exact: true })
            .isVisible(),
        ).toBe(true);
        expect(await page.getByRole('link').count()).toBe(0);
        const attemptedQueries =
          failure === 'server' ? [] : ['?' + originalQuery];
        expect(discoveries).toEqual(attemptedQueries);
        await retry.click();
        await expect
          .poll(() => preparations.length)
          .toBe(failure === 'prepare' ? 2 : 1);
        expect(page.url()).toBe('http://entry.test' + path);
        expect(discoveries).toEqual([...attemptedQueries, '']);
        expect(preparations).toEqual([
          ...(failure === 'prepare' ? [{ selection: original }] : []),
          next === 'opening'
            ? { selection: coldSelection, retry: true }
            : {
                workspaceId: coldSelection.workspaceId,
                phase: 'prepare',
                retry: true,
              },
        ]);
        release();
        await page.waitForURL(
          (url) =>
            url.pathname === path && url.searchParams.get('mode') === 'draft',
        );
        expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual(
          coldSelection,
        );
        await page.getByRole('heading', { name: '员工工作台' }).waitFor();
        expect(creates).toEqual(
          next === 'opening'
            ? []
            : [
                {
                  workspaceId: coldSelection.workspaceId,
                  phase: 'create',
                  proofId,
                },
              ],
        );
      } finally {
        release();
        await page.close();
      }
    },
    15_000,
  );

  it.each(['entry', 'prepare', 'first-prepare', 'first-create'] as const)(
    'hands one frozen login intent through %s to the login document',
    async (phase) => {
      const page = await browser.newPage();
      const origin = 'http://entry.test';
      const login = coldContext.sessionId;
      const disabled = {
        status: 403,
        headers: {
          [accountEntrySessionHeader]: login,
          [sessionRevocationReasonHeader]: accountDisabledCode,
        },
        json: { error: { code: accountDisabledCode } },
      };
      const navigations: string[] = [];
      let confirmations = 0;
      const requests: string[] = [];
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame())
          navigations.push(new URL(frame.url()).pathname);
      });
      try {
        await page.route(origin + '/**', (route) => {
          const request = route.request();
          const path = new URL(request.url()).pathname;
          if (path === '/entry.js')
            return route.fulfill({
              body: entryScript,
              contentType: 'text/javascript',
            });
          if (path.endsWith('/account/entry'))
            return route.fulfill(
              phase === 'entry'
                ? disabled
                : {
                    json:
                      phase === 'prepare'
                        ? {
                            kind: 'opening',
                            ...coldContext,
                            selection: coldSelection,
                            href: '/workbench',
                          }
                        : {
                            kind: 'initial-setup',
                            ...coldContext,
                            startupAssets: [],
                          },
                  },
            );
          if (path.endsWith('/account/prepare')) {
            requests.push('prepare');
            return route.fulfill(disabled);
          }
          if (path.endsWith('/account/first-entry')) {
            const operation = request.postDataJSON().phase;
            requests.push(operation);
            if (operation === 'prepare' && phase === 'first-create')
              return route.fulfill({
                json: { state: 'ready', proofId: crypto.randomUUID() },
              });
            return route.fulfill(disabled);
          }
          if (path === '/api/v1/auth/session') {
            expect(request.headers()['x-allrice-expected-session-id']).toBe(
              login,
            );
            confirmations++;
            return route.fulfill(disabled);
          }
          if (path === '/api/v1/auth/logout')
            throw Error('Frozen sessions are already revoked');
          if (path === '/login')
            return route.fulfill({
              body: '<h1>登录</h1>',
              contentType: 'text/html',
            });
          return route.fulfill({
            body: '<div id="root"></div><script>window.resolveEntry=true</script><script type="module" src="/entry.js"></script>',
            contentType: 'text/html',
          });
        });
        await page.goto(origin);
        await page.waitForURL(origin + '/login');
        expect(navigations).toEqual(['/', '/login']);
        expect(confirmations).toBe(1);
        expect(requests).toEqual(
          phase === 'entry'
            ? []
            : phase === 'first-create'
              ? ['prepare', 'create']
              : ['prepare'],
        );
        expect(
          await page.evaluate(() =>
            sessionStorage.getItem('allrice:account-disabled-login'),
          ),
        ).toBe(login);
      } finally {
        await page.close();
      }
    },
  );

  it('consumes the login landing marker and binds denied logout despite a sibling login', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(5_000);
    const origin = 'http://entry.test';
    const sent: (string | undefined)[] = [];
    const logoutCalls: (string | undefined)[] = [];
    const old = coldContext.sessionId;
    const current = crypto.randomUUID();
    const oldDraft = accountNativeDraftPrefix + old + '/scope';
    const currentDraft = accountNativeDraftPrefix + current + '/scope';
    try {
      await page
        .context()
        .addCookies([
          { name: 'allrice_session', value: old, url: origin, httpOnly: true },
        ]);
      await page.route(origin + '/**', async (route) => {
        const request = route.request();
        switch (new URL(request.url()).pathname) {
          case '/entry.js':
            return route.fulfill({
              contentType: 'text/javascript',
              body: entryScript,
            });
          case '/api/v1/d-entry/account/entry':
            sent.push(request.headers()['x-allrice-expected-session-id']);
            return route.fulfill({
              status: 403,
              headers: { [accountEntrySessionHeader]: old },
            });
          case '/api/v1/auth/session':
            throw Error('A denied entry must use its own login proof');
          case '/api/v1/auth/logout': {
            expect(request.method()).toBe('POST');
            const bound = request.headers()['x-allrice-expected-session-id'];
            logoutCalls.push(bound);
            // A sibling login sets the replacement cookie while the verified
            // logout response is still in transit.
            await page.context().addCookies([
              {
                name: 'allrice_session',
                value: current,
                url: origin,
                httpOnly: true,
              },
            ]);
            return route.fulfill({
              status: 204,
              headers:
                bound === old
                  ? { 'x-allrice-revoked-session-id': old }
                  : { 'set-cookie': 'allrice_session=; Max-Age=0; Path=/' },
            });
          }
          case '/login':
            return route.fulfill({
              contentType: 'text/html',
              body: '<h1>登录</h1>',
            });
          default:
            return route.fulfill({
              contentType: 'text/html',
              body: `<script>${loginLandingScript}</script><div id="root"></div><script>window.resolveEntry=true</script><script type="module" src="/entry.js"></script>`,
            });
        }
      });
      await page.goto(
        origin +
          '/?' +
          new URLSearchParams({ [loginLandingSessionParam]: old }),
      );
      const logout = page.getByRole('button', {
        name: '退出登录',
        exact: true,
      });
      await logout.waitFor();
      expect(page.url()).toBe(origin + '/');
      expect(
        await page.evaluate(
          (key) => history.state?.[key],
          loginLandingSessionParam,
        ),
      ).toBeUndefined();
      await page.evaluate(
        ([first, second]) => {
          sessionStorage.setItem(first, 'old draft');
          sessionStorage.setItem(second, 'new draft');
        },
        [oldDraft, currentDraft] as const,
      );
      await page.reload();
      await logout.click();
      await page.waitForURL((url) => url.pathname === '/login');
      expect(sent).toEqual([old, undefined]);
      expect(logoutCalls).toEqual([old]);
      expect(await page.context().cookies(origin)).toContainEqual(
        expect.objectContaining({ name: 'allrice_session', value: current }),
      );
      expect(
        await page.evaluate(
          ([first, second]) => [
            sessionStorage.getItem(first),
            sessionStorage.getItem(second),
          ],
          [oldDraft, currentDraft] as const,
        ),
      ).toEqual([null, 'new draft']);
    } finally {
      await page.close();
    }
  }, 15_000);

  it('does not acquire a replacement login on behalf of an unbound denied page', async () => {
    const page = await browser.newPage();
    const origin = 'http://entry.test';
    const logoutCalls: string[] = [];
    let visited = 0;
    try {
      await page.route(origin + '/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/entry.js')
          return route.fulfill({
            contentType: 'text/javascript',
            body: entryScript,
          });
        if (path === '/api/v1/auth/logout' || path === '/api/v1/auth/session')
          logoutCalls.push(path);
        if (path.startsWith('/api/')) return route.fulfill({ status: 403 });
        visited++;
        return route.fulfill({
          contentType: 'text/html',
          body: '<div id="root"></div><script>window.resolveEntry=true</script><script type="module" src="/entry.js"></script>',
        });
      });
      await page.goto(origin);
      const replacement = crypto.randomUUID();
      await page.context().addCookies([
        {
          name: 'allrice_session',
          value: replacement,
          url: origin,
          httpOnly: true,
        },
      ]);
      await page.getByRole('button', { name: '退出登录' }).click();
      await expect.poll(() => visited).toBe(2);
      expect(logoutCalls).toEqual([]);
      expect(await page.context().cookies(origin)).toContainEqual(
        expect.objectContaining({
          name: 'allrice_session',
          value: replacement,
        }),
      );
    } finally {
      await page.close();
    }
  });

  it('rediscovers the employee after an authoritative withheld create reply', async () => {
    const page = await browser.newPage();
    const origin = 'http://127.0.0.1';
    page.setDefaultTimeout(5_000);
    const posted: string[] = [];
    try {
      await page.route(origin + '/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/entry.js')
          return route.fulfill({
            contentType: 'text/javascript',
            body: entryScript,
          });
        if (path === '/api/v1/d-entry/account/entry') {
          return route.fulfill({
            json: {
              kind: 'first-employee',
              ...coldContext,
              viewerId: coldContext.actor.id,
            },
          });
        }
        if (path === '/api/v1/employee-instances') {
          posted.push(route.request().postDataJSON().requestId);
          return route.fulfill({
            status: 503,
            headers: { [withheldWriteReceiptHeader]: '1' },
            json: { error: { code: 'DEPENDENCY_UNAVAILABLE' } },
          });
        }
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: posted.length
            ? '<h1>已创建员工</h1>'
            : '<!doctype html><div id="root"></div><script>window.resolveEntry=true</script><script type="module" src="/entry.js"></script>',
        });
      });
      await page.goto(origin + '/');
      await page
        .getByRole('button', { name: '创建 AI 员工', exact: true })
        .click();
      const dialog = page.getByRole('dialog');
      await dialog
        .getByPlaceholder('例如：文案专家、财务专员')
        .fill('验收员工');
      await dialog
        .getByLabel('使命')
        .fill('验证账号撤权时核对已提交的员工创建回执');
      const receipt = page.waitForResponse(
        (reply) =>
          new URL(reply.url()).pathname === '/api/v1/employee-instances',
      );
      await dialog.getByRole('button', { name: '确认创建' }).press('Enter');
      expect((await receipt).headers()[withheldWriteReceiptHeader]).toBe('1');
      expect(posted).toHaveLength(1);
      await page.getByRole('heading', { name: '已创建员工' }).waitFor();
      expect(posted).toHaveLength(1);
      expect(await dialog.count()).toBe(0);
    } finally {
      await page.close();
    }
  }, 15_000);

  it.each(['opening', 'initial-setup'] as const)(
    'can retry or revoke the current login after VM preparation fails for %s',
    async (kind) => {
      const page = await browser.newPage();
      page.setDefaultTimeout(5_000);
      const origin = 'http://entry.test';
      const path = '/';
      let preparations = 0;
      const logoutSessions: Array<string | undefined> = [];
      let releaseRetryPreparation!: () => void;
      const retryPreparation = new Promise<void>((resolve) => {
        releaseRetryPreparation = resolve;
      });
      try {
        await page.route(origin + '/**', async (route) => {
          const request = route.request();
          switch (new URL(request.url()).pathname) {
            case '/entry.js':
              return route.fulfill({
                contentType: 'text/javascript',
                body: entryScript,
              });
            case '/api/v1/d-entry/account/entry':
              return route.fulfill({
                json:
                  kind === 'opening'
                    ? {
                        kind,
                        ...coldContext,
                        selection: coldSelection,
                        href:
                          path +
                          '/account?' +
                          new URLSearchParams(coldSelection),
                      }
                    : { kind, ...coldContext, startupAssets: [] },
              });
            case '/api/v1/d-entry/account/prepare':
            case '/api/v1/d-entry/account/first-entry':
              preparations++;
              if (preparations === 2) await retryPreparation;
              return route.fulfill({ json: { state: 'failed' } });
            case '/api/v1/auth/logout':
              expect(request.method()).toBe('POST');
              logoutSessions.push(
                request.headers()['x-allrice-expected-session-id'],
              );
              return route.fulfill({
                status: logoutSessions.length === 1 ? 503 : 204,
              });
            case '/login':
              return route.fulfill({
                contentType: 'text/html',
                body: '<h1>登录</h1>',
              });
            default:
              return route.fulfill({
                contentType: 'text/html',
                body: '<div id="root"></div><script>window.resolveEntry=true</script><script type="module" src="/entry.js"></script>',
              });
          }
        });
        await page.goto(origin + path);
        const failure = page.getByRole('heading', {
          name: kind === 'opening' ? '暂时打不开工作台' : '暂时无法创建员工',
          exact: true,
        });
        const logout = page.getByRole('button', {
          name: '退出登录',
          exact: true,
        });
        const logoutError = page.getByText('退出登录失败，请重试。', {
          exact: true,
        });
        await failure.waitFor();
        await logout.click();
        await logoutError.waitFor();
        await page.getByRole('button', { name: '重试', exact: true }).click();
        await failure.waitFor({ state: 'hidden' });
        releaseRetryPreparation();
        await failure.waitFor();
        expect(await logoutError.count()).toBe(0);
        await logout.click();
        await page.waitForURL(
          (url) =>
            url.pathname === '/login' && url.searchParams.get('next') === path,
        );
        expect(preparations).toBe(2);
        expect(logoutSessions).toEqual([
          coldContext.sessionId,
          coldContext.sessionId,
        ]);
      } finally {
        releaseRetryPreparation();
        await page.close();
      }
    },
    15_000,
  );

  it.each(['prepare', 'create'] as const)(
    'retires the old login with %s in flight when a sibling logs in',
    async (operation) => {
      const browserContext = await browser.newContext();
      const page = await browserContext.newPage();
      const sibling = await browserContext.newPage();
      let started = false;
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.setDefaultTimeout(6_000);
      sibling.setDefaultTimeout(6_000);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const pendingPath =
        operation === 'prepare'
          ? '/api/v1/d-entry/account/prepare'
          : '/api/v1/employee-instances';
      let settlePending!: () => void;
      const pendingSettled = new Promise<void>((resolve) => {
        settlePending = resolve;
      });
      let switched = false;
      const oldNavigations: string[] = [];
      await page.addInitScript((target) => {
        const fetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
          const signal = init?.signal;
          if (
            typeof input !== 'string' ||
            input.split('?')[0] !== target ||
            !signal
          )
            return fetch(input, init);
          signal.addEventListener(
            'abort',
            () => sessionStorage.setItem('old-operation-aborted', 'yes'),
            { once: true },
          );
          return fetch(input, init).catch((error: unknown) => {
            if (
              signal.aborted &&
              error instanceof DOMException &&
              error.name === 'AbortError'
            )
              sessionStorage.setItem('old-operation-rejected', 'yes');
            throw error;
          });
        };
      }, pendingPath);
      await sibling.route('**/login-tab', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><title>登录</title>',
        }),
      );
      await page.route('http://127.0.0.1/**', async (route) => {
        const url = new URL(route.request().url());
        const path = url.pathname;
        if (path === '/entry.js')
          return route.fulfill({
            contentType: 'text/javascript',
            body: entryScript,
          });
        if (path === '/api/v1/d-entry/account/entry')
          return route.fulfill({
            json:
              operation === 'prepare'
                ? {
                    kind: 'opening',
                    ...coldContext,
                    selection: coldSelection,
                    href: '/?old-login',
                  }
                : {
                    kind: 'first-employee',
                    ...coldContext,
                    viewerId: coldContext.actor.id,
                  },
          });
        if (path === pendingPath) {
          started = true;
          await held;
          await route
            .fulfill({ json: { state: 'ready', instances: [] } })
            .catch(() => {});
          settlePending();
          return;
        }
        if (path.startsWith('/api/'))
          return route.fulfill({ json: { sessions: [] } });
        if (
          url.searchParams.has('old-login') ||
          url.searchParams.has('employeeInstanceId')
        )
          oldNavigations.push(url.href);
        await route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: switched
            ? '<!doctype html><h1>当前登录入口</h1>'
            : '<!doctype html><div id="root"></div><script>window.resolveEntry=true</script><script type="module" src="/entry.js"></script>',
        });
      });
      try {
        await sibling.goto('http://127.0.0.1/login-tab');
        await page.goto('http://127.0.0.1/');
        if (operation === 'create') {
          await page
            .getByRole('button', { name: '创建 AI 员工', exact: true })
            .click();
          const dialog = page.getByRole('dialog');
          await dialog
            .getByPlaceholder('例如：文案专家、财务专员')
            .fill('旧登录员工');
          await dialog.getByLabel('使命').fill('验证切换登录时取消员工创建');
          await dialog.getByRole('button', { name: '确认创建' }).press('Enter');
        }
        await expect.poll(() => started, { timeout: 6_000 }).toBe(true);
        switched = true;
        await sibling.evaluate((name) => {
          const channel = new BroadcastChannel(name);
          channel.postMessage({
            epoch: 'new-session',
            kind: 'login',
            sourceId: 'login-tab',
            at: Date.now(),
          });
          channel.close();
        }, AUTH_AUTHORITY_CHANNEL);
        await page.getByRole('heading', { name: '当前登录入口' }).waitFor();
        expect(
          await page.evaluate(() => ({
            aborted: sessionStorage.getItem('old-operation-aborted'),
            rejected: sessionStorage.getItem('old-operation-rejected'),
          })),
        ).toEqual({ aborted: 'yes', rejected: 'yes' });
        release();
        await pendingSettled;
        expect(oldNavigations).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        release();
        await browserContext.close();
      }
    },
    20_000,
  );

  describe('bare account URL', () => {
    it('recovers through discovery and preparation', async () => {
      const page = await browser.newPage();
      let origin: string;
      let ready = false;
      let bareRedirect: string | null = null;
      let prepareCalls = 0;
      const target = '/?' + new URLSearchParams(coldSelection);
      const server = createServer((incoming, outgoing) => {
        void (async () => {
          const url = new URL(incoming.url ?? '/', origin);
          if (
            url.pathname === '/chatflow/4.0/account' ||
            (url.pathname === '/' &&
              url.searchParams.get('mode') === 'draft' &&
              !url.searchParams.has('prepare'))
          ) {
            if (url.pathname === '/chatflow/4.0/account') {
              const response = await account(new Request(url));
              bareRedirect = response.headers.get('location');
              outgoing.writeHead(
                response.status,
                Object.fromEntries(response.headers),
              );
              return outgoing.end(await response.text());
            }
            expect(url.pathname + url.search).toBe(target);
            expect(ready).toBe(true);
            outgoing.setHeader('content-type', 'text/html; charset=utf-8');
            return outgoing.end(
              '<!doctype html>' +
                accountWorkbenchLoading.styles +
                accountWorkspaceStartMarkup(
                  workspaceStartScope(coldContext.sessionId, coldSelection),
                ) +
                '<main id="app"></main>' +
                accountWorkbenchLoading.overlayFor(true),
            );
          }
          if (url.pathname === '/') {
            expect(url.search).toBe('');
            const opening = await EmployeeNativeEntryPage({
              searchParams: Promise.resolve({}),
            });
            expect(opening.type).toBe(EmployeeAccountEntry);
            expect(opening.props).toEqual({});
            outgoing.setHeader('content-type', 'text/html; charset=utf-8');
            return outgoing.end(`<!doctype html><link rel="stylesheet" href="/entry.css"><div id="root"></div>
              <script>window.resolveEntry = true;</script><script type="module" src="/entry.js"></script>`);
          }
          if (url.pathname === '/api/v1/d-entry/account/entry') {
            const response = await controlAccountWorkbench(
              new Request(url, { method: 'POST', headers: { origin } }),
              'entry',
            );
            outgoing.writeHead(
              response.status,
              Object.fromEntries(response.headers),
            );
            return outgoing.end(await response.text());
          }
          if (url.pathname === '/api/v1/d-entry/account/prepare') {
            const body = [];
            for await (const bytes of incoming) body.push(bytes);
            expect(JSON.parse(Buffer.concat(body).toString())).toEqual({
              selection: coldSelection,
            });
            expect(incoming.headers['x-allrice-expected-session-id']).toBe(
              coldContext.sessionId,
            );
            prepareCalls++;
            outgoing.writeHead(200, { 'content-type': 'application/json' });
            return outgoing.end(
              JSON.stringify({ state: ready ? 'ready' : 'preparing' }),
            );
          }
          if (url.pathname === '/entry.js' || url.pathname === '/entry.css') {
            const loadScript = url.pathname.endsWith('.js');
            outgoing.setHeader(
              'content-type',
              loadScript ? 'text/javascript' : 'text/css',
            );
            return outgoing.end(loadScript ? entryScript : entryStyles);
          }
          outgoing.writeHead(404).end();
        })().catch((error: unknown) => {
          outgoing.writeHead(500).end(String(error));
        });
      });
      try {
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', resolve),
        );
        const address = server.address();
        if (!address || typeof address === 'string')
          throw Error('Cold entry fixture failed to listen');
        origin = `http://127.0.0.1:${address.port}`;
        await page.goto(origin + '/chatflow/4.0/account');
        expect(bareRedirect).toBe('/');
        await page.getByRole('heading', { name: '正在启动工作空间' }).waitFor();
        await expect.poll(() => prepareCalls).toBeGreaterThan(0);
        expect(page.url()).toBe(origin + '/');
        ready = true;
        await page.waitForURL(origin + target);
        await page
          .locator('#allrice-workbench-loading')
          .getByRole('heading', { name: '正在启动工作空间' })
          .waitFor();
        const resumed = await page.evaluate(
          (key) => ({
            delay: document.documentElement.style.getPropertyValue(
              '--ar-workspace-start-delay',
            ),
            initialDocument:
              Number(
                document.documentElement.dataset.allriceWorkspaceStartedAt,
              ) < performance.timeOrigin,
            pendingMarker: sessionStorage.getItem(key),
          }),
          workspaceStartHandoffKey,
        );
        expect(resumed).toEqual({
          delay: '0ms',
          initialDocument: true,
          pendingMarker: null,
        });
        expect(await page.getByRole('alert').count()).toBe(0);
      } finally {
        await page.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }, 30_000);
  });
});
