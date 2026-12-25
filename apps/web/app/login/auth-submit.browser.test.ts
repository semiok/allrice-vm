import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from '../../../worker/node_modules/playwright-core/index.js';
import { buildLoginFallbackScript } from './login-fallback-script';
import {
  accountEntrySessionHeader,
  loginLandingSessionParam,
  sessionRevocationReasonHeader,
} from '@allrice/contracts';
import { handleLoginLanding } from '../../server.mjs';
import { loginLandingScript } from '../../lib/portal/login-landing';
import { LoginForm } from './login-form';
import { LoginWorkspace } from './login-workspace';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;
const password = 'synthetic-test-password';
const fixtureSession = 'd4a82dbb-d16d-4f71-98da-f0ff5bdb0ae5';
const frozenCopy = '你的账号已冻结，请联系管理员';
const assetLoaders = {
  '.svg': 'dataurl',
  '.woff2': 'dataurl',
  '.woff': 'dataurl',
  '.ttf': 'dataurl',
} as const;

suite('auth submission before and after hydration', () => {
  let server: Server, browser: Browser, origin: string;
  const submitted: { method: string; url: string; body: string }[] = [];
  beforeAll(async () => {
    const { build } =
      await import('../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture');
    const built = await build({
      absWorkingDir: process.cwd(),
      stdin: {
        contents: `
          import './app/dsh-upstream/design-platform.css';
          import './app/dsh-upstream/base.css';
          import '@allrice/ui/tokens.css';
          import './app/styles/base.css';
          import './app/styles/auth.css';
          import './app/login/login-v1.css';
          import { createElement } from 'react';
          import { hydrateRoot } from 'react-dom/client';
          import { LoginForm } from './app/login/login-form';
          import { retireAccountDisabledLogin } from './lib/d-entry/auth-revocation-boundary';
          window.retireAccountDisabledLogin = retireAccountDisabledLogin;
          const root = document.getElementById('root');
          if (root) hydrateRoot(root, createElement(LoginForm));
        `,
        resolveDir: resolve('apps/web'),
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      outdir: '/auth-submit',
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      loader: assetLoaders,
      define: { 'process.env.NODE_ENV': '"development"' },
    });
    const script = built.outputFiles.find(({ path }) => path.endsWith('.js'));
    const stylesheet = built.outputFiles.find(({ path }) =>
      path.endsWith('.css'),
    );
    if (!script || !stylesheet) throw Error('Missing login fixture assets');
    server = createServer(async (request, response) => {
      const parsed = new URL(request.url!, 'http://127.0.0.1');
      const path = parsed.pathname;
      if (path === '/freeze-workbench') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('<script src="/app.js" defer></script><p>Workbench</p>');
        return;
      }
      if (path === '/api/v1/auth/session') {
        const frozen = request.headers.cookie?.includes('fixture_login=frozen');
        response.writeHead(frozen ? 403 : 200, {
          'content-type': 'application/json',
          ...(frozen && {
            [accountEntrySessionHeader]: fixtureSession,
            [sessionRevocationReasonHeader]: 'ACCOUNT_DISABLED',
          }),
        });
        response.end(
          JSON.stringify(
            frozen
              ? {
                  error: { code: 'ACCOUNT_DISABLED' },
                }
              : {
                  context: {
                    sessionId: 'f9c22211-29c6-4734-9b59-ce98b507490d',
                  },
                },
          ),
        );
        return;
      }
      if (request.method === 'POST') {
        let body = '';
        for await (const chunk of request) body += chunk;
        submitted.push({ method: request.method, url: request.url!, body });
        const disabled =
          path === '/api/v1/auth/login' &&
          JSON.parse(body).username === 'disabled-fixture';
        response.writeHead(disabled ? 403 : 200, {
          'content-type': 'application/json',
        });
        response.end(
          JSON.stringify(
            disabled
              ? { error: { code: 'ACCOUNT_DISABLED' } }
              : { homePath: '/', sessionId: fixtureSession },
          ),
        );

        return;
      }
      if (path === '/app.js') {
        response.writeHead(200, { 'content-type': 'application/javascript' });
        response.end(script.contents);
        return;
      }
      if (path === '/app.css') {
        response.writeHead(200, { 'content-type': 'text/css' });
        response.end(stylesheet.contents);
        return;
      }
      if (
        ['/', '/chatflow', '/automation', '/runtime-console'].includes(path)
      ) {
        const cookies = request.headers.cookie ?? '';
        if (!cookies.includes('allrice_session='))
          request.headers.cookie =
            cookies + '; allrice_session=' + fixtureSession;
        await handleLoginLanding(
          request,
          response,
          () => {
            response.writeHead(200, { 'content-type': 'text/html' });
            response.end(
              '<script>' + loginLandingScript + '</script><p>Logged in</p>',
            );
          },
          async (token: string) => ({ sessionId: token }),
        );
        return;
      }
      const scriptSrc = parsed.searchParams.get('script') ?? '/app.js';
      const themeAttr =
        parsed.searchParams.get('theme') === 'dark'
          ? ' data-ds-dark-theme=""'
          : '';
      const extraScript = parsed.searchParams.get('extraScript');
      const entry = parsed.searchParams.has('admin')
        ? {
            employee: false,
            employeeHost: 'employee.test',
            adminHost: 'admin.test',
          }
        : undefined;
      const form = createElement(LoginForm, { entry });
      const fallbackScript = buildLoginFallbackScript({ entry });
      const workspace = createElement(LoginWorkspace, {
        title: '登录工作台',
        subtitle: '欢迎回来，使用你的账号继续。',
        children: [
          createElement('div', { id: 'root', key: 'form' }, form),
          createElement('script', {
            key: 'fallback',
            dangerouslySetInnerHTML: { __html: fallbackScript },
          }),
        ],
      });
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(
        `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body${themeAttr}>${renderToString(workspace)}${extraScript ? `<script src="${extraScript}" defer></script>` : ''}<script src="${scriptSrc}" defer></script></body></html>`,
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No server');
    origin = `http://127.0.0.1:${address.port}`;
    const { chromium } = createRequire(resolve('apps/worker/package.json'))(
      'playwright-core',
    );
    browser = await chromium.launch({
      headless: true,
      executablePath:
        process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
        (process.platform === 'darwin'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : chromium.executablePath()),
    });
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    server?.closeAllConnections();
    if (server) await new Promise<void>((done) => server.close(() => done()));
  });

  it.each(['/login'])(
    'protects unhydrated %s including native submission',
    async (path) => {
      const context = await browser.newContext({ javaScriptEnabled: false });
      try {
        const page = await context.newPage();
        await page.goto(origin + path);
        const form = page.locator('form');
        expect(await form.getAttribute('method')).toBe('post');
        expect(await form.locator('[type="submit"]').isDisabled()).toBe(true);
        await form.locator('input').first().fill('synthetic-user');
        await form.locator('[name="password"]').fill(password);
        const before = submitted.length;
        await form.locator('[name="password"]').press('Enter');
        expect(submitted.length).toBe(before);
        const response = page.waitForResponse(
          (r) => r.request().method() === 'POST',
        );
        await form.evaluate((node) => (node as HTMLFormElement).submit());
        await response;
        const request = submitted.at(-1)!;
        expect(request.method).toBe('POST');
        expect(request.url).not.toContain(password);
        expect(request.url).not.toContain('password=');
        expect(request.body).toContain(`password=${password}`);
      } finally {
        await context.close();
      }
    },
  );

  it.each([['/login', '/api/v1/auth/login']])(
    'submits hydrated %s through the JSON API without showing fallback',
    async (path, endpoint) => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.goto(origin + path);
        const form = page.locator('form');
        await expect
          .poll(() => form.locator('[type="submit"]').isEnabled())
          .toBe(true);
        expect(
          await form.getAttribute('data-allrice-login-fallback'),
        ).toBeNull();
        expect(await form.locator('[data-lf="status"]').isVisible()).toBe(
          false,
        );
        await form.locator('input').first().fill('synthetic-user');
        await form.locator('[name="password"]').fill(password);
        await form.locator('[type="submit"]').click();
        await page.waitForURL(origin + '/');
        const request = submitted.at(-1)!;
        expect(request.method).toBe('POST');
        expect(request.url).toBe(endpoint);
        expect(JSON.parse(request.body).password).toBe(password);
        expect(page.url()).not.toContain(password);
      } finally {
        await context.close();
      }
    },
  );

  it.each([false, true])(
    'shows one native frozen toast for a login failure (fallback=%s)',
    async (fallback) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      let hydrate!: () => void;
      const allowHydration = new Promise<void>((resolve) => {
        hydrate = resolve;
      });
      if (fallback)
        await page.route('**/app.js', async (route) => {
          await allowHydration;
          await route.continue();
        });
      try {
        await page.goto(origin + '/login', { waitUntil: 'commit' });
        const form = page.locator('form');
        await form.locator('[name=username]').fill('disabled-fixture');
        await form.locator('[name=password]').fill(password);
        const submit = form.getByRole('button', { name: /^登录/ });
        const denied = page.waitForResponse(
          (reply) =>
            reply.url().endsWith('/api/v1/auth/login') &&
            reply.status() === 403,
        );
        await submit.click();
        await denied;
        if (fallback) {
          await expect.poll(() => submit.isEnabled()).toBe(true);
          expect(
            await form
              .getByRole('alert')
              .filter({ hasText: frozenCopy })
              .count(),
          ).toBe(0);
          hydrate();
        }
        const toast = page
          .getByRole('alert')
          .filter({ hasText: frozenCopy })
          .and(page.locator('body > div'));
        await toast.waitFor();
        expect(
          await page.getByRole('alert').filter({ hasText: frozenCopy }).count(),
        ).toBe(1);
        expect(new URL(page.url()).pathname).toBe('/login');
        await page.reload();
        await form.getByRole('button', { name: /^登录/ }).waitFor();
        expect(
          await page.getByRole('alert').filter({ hasText: frozenCopy }).count(),
        ).toBe(0);
      } finally {
        hydrate();
        await context.close();
      }
    },
  );

  it('discards a frozen fallback result when a sibling received the cookie before hydration', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const sibling = await context.newPage();
    let hydrate!: () => void;
    const hydration = new Promise<void>((resolve) => {
      hydrate = resolve;
    });
    await page.route('**/app.js', async (route) => {
      await hydration;
      await route.continue();
    });
    try {
      await page.goto(origin + '/login', { waitUntil: 'commit' });
      const form = page.locator('form');
      await form.locator('[name=username]').fill('disabled-fixture');
      await form.locator('[name=password]').fill(password);
      const submit = form.getByRole('button', { name: /^登录/ });
      const denied = page.waitForResponse(
        (reply) =>
          reply.url().endsWith('/api/v1/auth/login') && reply.status() === 403,
      );
      await submit.click();
      await denied;
      await expect.poll(() => submit.isEnabled()).toBe(true);
      const alert = page.getByRole('alert').filter({ hasText: frozenCopy });
      await sibling.goto(origin + '/freeze-workbench');
      await context.addCookies([
        {
          name: 'fixture_login',
          value: 'replacement',
          httpOnly: true,
          url: origin,
        },
        {
          name: 'allrice_login_receipt',
          value: crypto.randomUUID(),
          url: origin,
        },
      ]);
      hydrate();
      await expect
        .poll(() => form.getAttribute('data-allrice-login-fallback'))
        .toBeNull();
      expect(await alert.count()).toBe(0);
      expect(new URL(page.url()).pathname).toBe('/login');
    } finally {
      hydrate();
      await context.close();
    }
  });

  it('coalesces concurrent failures across tabs and ignores a freeze receipt after a cookie switch', async () => {
    const context = await browser.newContext();
    try {
      await context.addCookies([
        { name: 'fixture_login', value: 'frozen', url: origin },
      ]);
      const tabs = await Promise.all([context.newPage(), context.newPage()]);
      await Promise.all(
        tabs.map((tab) => tab.goto(origin + '/freeze-workbench')),
      );
      type FreezeWindow = typeof window & {
        retireAccountDisabledLogin(id: string): Promise<boolean>;
      };
      await Promise.all(
        tabs.map((tab) =>
          tab.evaluate((id) => {
            for (let n = 0; n < 10; n++)
              void (window as FreezeWindow).retireAccountDisabledLogin(id);
          }, fixtureSession),
        ),
      );
      await Promise.all(tabs.map((tab) => tab.waitForURL(origin + '/login')));
      await expect
        .poll(async () =>
          (
            await Promise.all(
              tabs.map((tab) =>
                tab.getByRole('alert').filter({ hasText: frozenCopy }).count(),
              ),
            )
          ).reduce((a, b) => a + b, 0),
        )
        .toBe(1);
      await Promise.all(tabs.map((tab) => tab.reload()));
      expect(
        await Promise.all(
          tabs.map((tab) =>
            tab.getByRole('alert').filter({ hasText: frozenCopy }).count(),
          ),
        ),
      ).toEqual([0, 0]);
      await context.addCookies([
        { name: 'fixture_login', value: 'replacement', url: origin },
      ]);
      await tabs[0]!.goto(origin + '/freeze-workbench');
      expect(
        await tabs[0]!.evaluate(
          (id) => (window as FreezeWindow).retireAccountDisabledLogin(id),
          fixtureSession,
        ),
      ).toBe(false);
      expect(new URL(tabs[0]!.url()).pathname).toBe('/freeze-workbench');
    } finally {
      await context.close();
    }
  });

  it('keeps one frozen hint available when the login bundle cannot load', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route('**/app.js', (route) => route.fulfill({ status: 500 }));
    try {
      await page.goto(origin + '/login');
      const form = page.locator('form');
      await expect
        .poll(() => form.getAttribute('data-allrice-login-fallback'))
        .toBe('degraded');
      await form.locator('[name=username]').fill('disabled-fixture');
      await form.locator('[name=password]').fill(password);
      await form.getByRole('button', { name: /^登录/ }).click();
      await form.getByRole('alert').filter({ hasText: frozenCopy }).waitFor();
      expect(
        await page.getByRole('alert').filter({ hasText: frozenCopy }).count(),
      ).toBe(1);
    } finally {
      await context.close();
    }
  });

  it('shows one frozen hint when the hydration request stalls without failing', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/app.js', async (route) => {
      await held;
      await route.continue().catch(() => {});
    });
    try {
      await page.goto(origin + '/login', { waitUntil: 'commit' });
      const form = page.locator('form');
      await form.locator('[name=username]').fill('disabled-fixture');
      await form.locator('[name=password]').fill(password);
      await form.getByRole('button', { name: /^登录/ }).click();
      await form.getByRole('alert').filter({ hasText: frozenCopy }).waitFor();
      release();
      await expect
        .poll(() => form.getAttribute('data-allrice-login-fallback'))
        .toBeNull();
      expect(
        await page.getByRole('alert').filter({ hasText: frozenCopy }).count(),
      ).toBe(1);
    } finally {
      release();
      await context.close();
    }
  }, 15_000);

  it('uses the browser intent store to deduplicate a frozen login when localStorage is unavailable', async () => {
    const context = await browser.newContext();
    await context.addInitScript(() => {
      Object.defineProperty(window, 'localStorage', {
        get() {
          throw new DOMException('Storage blocked', 'SecurityError');
        },
      });
    });
    try {
      await context.addCookies([
        { name: 'fixture_login', value: 'frozen', url: origin },
      ]);
      const tabs = [await context.newPage(), await context.newPage()];
      await Promise.all(
        tabs.map((page) => page.goto(origin + '/freeze-workbench')),
      );
      await Promise.all(
        tabs.map((page) =>
          page.evaluate((id) => {
            void (
              window as typeof window & {
                retireAccountDisabledLogin(id: string): Promise<boolean>;
              }
            ).retireAccountDisabledLogin(id);
          }, fixtureSession),
        ),
      );
      await Promise.all(tabs.map((page) => page.waitForURL(origin + '/login')));
      await expect
        .poll(async () =>
          (
            await Promise.all(
              tabs.map((page) =>
                page.getByRole('alert').filter({ hasText: frozenCopy }).count(),
              ),
            )
          ).reduce((a, b) => a + b, 0),
        )
        .toBe(1);
    } finally {
      await context.close();
    }
  });

  it('shows the frozen toast in a surviving tab if the first login document closes before hydration', async () => {
    const context = await browser.newContext();
    const first = await context.newPage();
    const survivor = await context.newPage();
    let reached!: () => void;
    let release!: () => void;
    const navigating = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await context.addCookies([
        { name: 'fixture_login', value: 'frozen', url: origin },
      ]);
      await Promise.all(
        [first, survivor].map((page) =>
          page.goto(origin + '/freeze-workbench'),
        ),
      );
      await first.route('**/login', async (route) => {
        reached();
        await held;
        await route.abort().catch(() => {});
      });
      void first
        .evaluate((id) => {
          void (
            window as typeof window & {
              retireAccountDisabledLogin(id: string): Promise<boolean>;
            }
          ).retireAccountDisabledLogin(id);
        }, fixtureSession)
        .catch(() => {});
      await navigating;
      await first.close();
      await survivor
        .evaluate((id) => {
          void (
            window as typeof window & {
              retireAccountDisabledLogin(id: string): Promise<boolean>;
            }
          ).retireAccountDisabledLogin(id);
        }, fixtureSession)
        .catch(() => {});
      await survivor.waitForURL(origin + '/login');
      await survivor
        .getByRole('alert')
        .filter({ hasText: frozenCopy })
        .waitFor();
    } finally {
      release();
      await context.close();
    }
  });

  it.each([
    { destination: '/automation', blocked: false, changed: '' },
    {
      destination: '/runtime-console',
      blocked: true,
      changed: 'same-fallback',
    },
    { destination: '/runtime-console', blocked: true, changed: 'fallback' },
    { destination: '/automation', blocked: true, changed: 'hydrated' },
    { destination: '/automation', blocked: true, changed: 'reload-hydrated' },
  ])(
    'clears the revoked login before fallback navigation to $destination ($changed)',
    async ({ destination, blocked, changed }) => {
      const context = await browser.newContext();
      const revoked = '61468671-380e-427e-b12a-39250a5708d6';
      const switched = 'f9c22211-29c6-4734-9b59-ce98b507490d';
      const current = 'ad660f3c-abe2-41f9-9a3f-ce2326eb27b4';
      const handoff = 'allrice:account-draft-handoff:v2';
      const oldKey = `${handoff}:${revoked}:orphan`;
      const switchedKey = `${handoff}:${switched}:orphan`;
      const currentKey = `${handoff}:${current}:current`;
      const unrelated = 'allrice:account-new:unrelated';
      const draftKey = 'allrice:d-entry:conversation:v1:';
      try {
        const closed = await context.newPage();
        await closed.goto(origin + '/automation');
        await closed.evaluate(
          ({ oldKey, switchedKey, currentKey, unrelated }) =>
            new Promise<void>((done, fail) => {
              const open = indexedDB.open('allrice-account-new', 1);
              open.onupgradeneeded = () =>
                open.result.createObjectStore('intents');
              open.onerror = () => fail(open.error);
              open.onsuccess = () => {
                const db = open.result;
                const tx = db.transaction('intents', 'readwrite');
                for (const key of [oldKey, switchedKey, currentKey, unrelated])
                  tx.objectStore('intents').put(
                    new File(['draft'], 'fixture.txt'),
                    key,
                  );
                tx.onabort = () => fail(tx.error);
                tx.oncomplete = () => {
                  db.close();
                  done();
                };
              };
            }),
          { oldKey, switchedKey, currentKey, unrelated },
        );
        await closed.close();
        const page = await context.newPage();
        if (blocked)
          await page.addInitScript(() =>
            Object.defineProperty(window, 'localStorage', {
              get() {
                throw new DOMException(
                  'Blocked by browser policy',
                  'SecurityError',
                );
              },
            }),
          );
        await page.route('**/app.js', (route) => route.abort());
        const accounts: string[] = [];
        const admin = destination === '/runtime-console';
        await page.route('**/api/v1/auth/login', (route) => {
          const account = route.request().postDataJSON().username;
          accounts.push(account);
          return route.fulfill({
            headers: { 'set-cookie': 'fixture-login=' + account + '; Path=/' },
            json: {
              sessionId: fixtureSession,
              homePath:
                admin && !(changed === 'fallback' && accounts.length === 1)
                  ? '/runtime-console'
                  : '/',
              revoked: (accounts.length === 1
                ? revoked
                : switched
              ).toUpperCase(),
            },
          });
        });
        await page.goto(
          `${origin}/login?${new URLSearchParams({ next: destination, ...(admin && { admin: '1' }) })}`,
        );
        await page.evaluate(
          ({
            revoked,
            switched,
            current,
            handoff,
            draftKey,
            blocked,
            changed,
          }) => {
            if (changed === 'hydrated') {
              const remove = Storage.prototype.removeItem;
              Storage.prototype.removeItem = function (key) {
                if (key.startsWith(draftKey + revoked)) {
                  Storage.prototype.removeItem = remove;
                  throw new DOMException(
                    'Draft write temporarily failed',
                    'UnknownError',
                  );
                }
                remove.call(this, key);
              };
            } else if (blocked) {
              const bound = IDBKeyRange.bound;
              IDBKeyRange.bound = () => {
                IDBKeyRange.bound = bound;
                throw new DOMException(
                  'Storage temporarily unavailable',
                  'UnknownError',
                );
              };
            }
            const pointers = [revoked, current].map((loginSessionId) => ({
              loginSessionId,
              id: loginSessionId,
              workspaceId: current,
              employeeInstanceId: current,
              threadId: current,
              organizationId: current,
              personId: current,
              nativeSessionId: 'fixture',
              unpublished: true,
            }));
            sessionStorage.setItem(handoff, JSON.stringify(pointers));
            sessionStorage.setItem(
              draftKey + revoked + '/workspace/dsh.saved',
              'old',
            );
            sessionStorage.setItem(
              draftKey + current + '/workspace/dsh.saved',
              'current',
            );
            sessionStorage.setItem(
              draftKey + switched + '/workspace/dsh.saved',
              'switched',
            );
          },
          { revoked, switched, current, handoff, draftKey, blocked, changed },
        );
        const form = page.locator('form');
        await expect
          .poll(() => form.getAttribute('data-allrice-login-fallback'))
          .toMatch(/slow|degraded/);
        await form.locator('[name="username"]').fill('synthetic-user');
        await form.locator('[name="password"]').fill(password);
        await form.locator('[type="submit"]').click();
        if (blocked) {
          await expect
            .poll(() => form.getByRole('alert').textContent())
            .toBe('暂时登录不了，请稍后再试。');
          expect(new URL(page.url()).pathname).toBe('/login');
          expect(
            await page.evaluate((key) => sessionStorage.getItem(key), handoff),
          ).toContain(revoked);
          const sibling = await context.newPage();
          await sibling.goto(origin + '/automation');
          await sibling.route('**/api/v1/auth/login', (route) =>
            route.fulfill({
              headers: { 'set-cookie': 'fixture-login=switched-tab; Path=/' },
              json: { homePath: '/automation' },
            }),
          );
          expect(
            await sibling.evaluate(async () => {
              const reply = await fetch('/api/v1/auth/login', {
                method: 'POST',
                body: JSON.stringify({ username: 'switched-tab' }),
              });
              return reply.status;
            }),
          ).toBe(200);
          await sibling.close();
          expect(
            (await context.cookies(origin)).find(
              ({ name }) => name === 'fixture-login',
            )?.value,
          ).toBe('switched-tab');
          if (changed === 'hydrated') {
            await page.unroute('**/app.js');
            await page.addScriptTag({ url: origin + '/app.js' });
            await expect
              .poll(() => form.getAttribute('data-allrice-login-fallback'))
              .toBeNull();
          }
          if (changed === 'reload-hydrated') {
            await page.unroute('**/app.js');
            await page.reload();
            await form.locator('[name="username"]').fill('synthetic-user');
            await form.locator('[name="password"]').fill(password);
          }
          if (changed === 'fallback')
            await form.locator('[name="username"]').fill('synthetic-other');
          await form.locator('[type="submit"]').click();
        }
        await page.waitForURL(origin + destination);
        const finalAccount =
          changed === 'fallback' ? 'synthetic-other' : 'synthetic-user';
        expect(accounts).toEqual(
          blocked ? ['synthetic-user', finalAccount] : [finalAccount],
        );
        expect(
          (await context.cookies(origin)).find(
            ({ name }) => name === 'fixture-login',
          )?.value,
        ).toBe(finalAccount);
        const state = await page.evaluate(
          async ({
            revoked,
            switched,
            current,
            handoff,
            draftKey,
            blocked,
          }) => ({
            keys: await new Promise<IDBValidKey[]>((done, fail) => {
              const open = indexedDB.open('allrice-account-new', 1);
              open.onerror = () => fail(open.error);
              open.onsuccess = () => {
                const db = open.result;
                const request = db
                  .transaction('intents')
                  .objectStore('intents')
                  .getAllKeys();
                request.onerror = () => {
                  db.close();
                  fail(request.error);
                };
                request.onsuccess = () => {
                  db.close();
                  done(request.result);
                };
              };
            }),
            pointers: JSON.parse(sessionStorage.getItem(handoff) ?? '[]'),
            revoked: sessionStorage.getItem(
              draftKey + revoked + '/workspace/dsh.saved',
            ),
            current: sessionStorage.getItem(
              draftKey + current + '/workspace/dsh.saved',
            ),
            switched: sessionStorage.getItem(
              draftKey + switched + '/workspace/dsh.saved',
            ),
            marker: blocked
              ? undefined
              : JSON.parse(
                  localStorage.getItem('allrice:auth-authority:' + revoked) ??
                    'null',
                ),
          }),
          { revoked, switched, current, handoff, draftKey, blocked },
        );
        expect(state).toMatchObject({
          keys: [
            unrelated,
            currentKey,
            ...(!blocked ? [switchedKey] : []),
          ].sort(),
          pointers: [{ loginSessionId: current }],
          revoked: null,
          current: 'current',
          switched: blocked ? null : 'switched',
        });
        if (!blocked)
          expect(state.marker).toMatchObject({ kind: 'login', revoked });
      } finally {
        await context.close();
      }
    },
  );

  it.each(['ordinary', 'fallback', 'hydrated'] as const)(
    'keeps the sign-in page when a sibling changes the cookie during draft cleanup (%s)',
    async (mode) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      const revoked = '61468671-380e-427e-b12a-39250a5708d6';
      const siblingSession = '3fb5cffc-1751-44f3-a540-27d41fc95eb4';
      try {
        await context.route('**/api/v1/auth/login', (route) => {
          const other = route.request().postDataJSON().username === 'sibling';
          const sessionId = other ? siblingSession : fixtureSession;
          return route.fulfill({
            json: {
              sessionId,
              revoked: other ? fixtureSession : revoked,
              homePath: '/',
            },
            headers: { 'set-cookie': `allrice_session=${sessionId}; Path=/` },
          });
        });
        if (mode !== 'ordinary')
          await page.route('**/app.js', (route) => route.abort());
        await page.goto(origin + '/login');
        const form = page.locator('form');
        const submit = form.locator('button[type="submit"]');
        await page.evaluate(
          () =>
            new Promise<void>((ready, failed) => {
              const open = indexedDB.open('allrice-account-new', 1);
              open.onupgradeneeded = () =>
                open.result.createObjectStore('intents');
              open.onerror = () => failed(open.error);
              open.onsuccess = () => {
                const db = open.result;
                const tx = db.transaction('intents', 'readwrite');
                const store = tx.objectStore('intents');
                let held = true;
                Object.assign(window, {
                  releaseDraftCleanup: () => {
                    held = false;
                  },
                });
                tx.oncomplete = () => db.close();
                const keepActive = () => {
                  if (held)
                    store.get('transaction-gate').onsuccess = keepActive;
                };
                keepActive();
                ready();
              };
            }),
        );
        await form.locator('[name="username"]').fill('original');
        await form.locator('[name="password"]').fill(password);
        const login = page.waitForResponse('**/api/v1/auth/login');
        await submit.click();
        expect((await login).ok()).toBe(true);
        if (mode === 'hydrated') {
          await page.unroute('**/app.js');
          await page.addScriptTag({ url: origin + '/app.js' });
          await expect
            .poll(() => form.getAttribute('data-allrice-login-fallback'))
            .toBeNull();
          expect(await submit.isEnabled()).toBe(false);
        }
        const sibling = await context.newPage();
        await sibling.goto(origin + '/automation');
        expect(
          await sibling.evaluate(async () => {
            const response = await fetch('/api/v1/auth/login', {
              method: 'POST',
              body: JSON.stringify({ username: 'sibling' }),
            });
            return response.ok;
          }),
        ).toBe(true);
        await sibling.close();
        const confirmation = page.waitForResponse(
          (response) =>
            new URL(response.url()).searchParams.get(
              loginLandingSessionParam,
            ) === fixtureSession,
        );
        await page.evaluate(() =>
          (
            window as unknown as { releaseDraftCleanup(): void }
          ).releaseDraftCleanup(),
        );
        expect((await confirmation).status()).toBe(303);
        await page.waitForURL(
          (url) =>
            url.pathname === '/login' && url.searchParams.get('next') === '/',
        );
        expect(await page.getByText('Logged in').count()).toBe(0);
      } finally {
        await context.close();
      }
    },
  );

  it('unlocks slow-hydration login after 2.5s, toggles password, and submits JSON safely', async () => {
    const context = await browser.newContext();
    let releaseScript!: () => void;
    const scriptHeld = new Promise<void>((resolve) => {
      releaseScript = resolve;
    });
    try {
      const page = await context.newPage();
      await page.route('**/app.js', async (route) => {
        await scriptHeld;
        await route.abort();
      });
      await page.goto(
        `${origin}/login?next=${encodeURIComponent('https://evil.test/steal')}`,
        { waitUntil: 'commit' },
      );
      const form = page.locator('form');
      await form.waitFor();
      const submit = form.locator('[type="submit"]');
      const status = form.locator('[data-lf="status"]');

      // Still safely locked before the 2.5s timeout elapses.
      await page.waitForTimeout(300);
      expect(await submit.isDisabled()).toBe(true);
      expect(await submit.innerText()).toBe('准备登录…');
      expect(await status.isVisible()).toBe(false);

      // After 2.5s, fallback unlocks submit, password toggle, and neutral banner.
      await expect.poll(() => submit.isEnabled(), { timeout: 6000 }).toBe(true);
      expect(await submit.innerText()).toBe('登录');
      expect(await form.getAttribute('data-allrice-login-fallback')).toBe(
        'slow',
      );
      expect(await status.isVisible()).toBe(true);
      expect(await status.getAttribute('data-state')).toBe('slow');
      expect(await status.innerText()).toContain(
        '页面脚本加载较慢，已启用快速登录。',
      );
      expect(
        await status.getByRole('button', { name: '刷新页面' }).isVisible(),
      ).toBe(true);

      // Native password toggle works without React hydration.
      const pwd = form.locator('[name="password"]');
      const toggle = form.locator('.auth-password-toggle');
      await form.locator('[name="username"]').fill('alice@example.com');
      await pwd.fill(password);
      expect(await pwd.getAttribute('type')).toBe('password');
      await toggle.click();
      expect(await pwd.getAttribute('type')).toBe('text');
      expect(await toggle.getAttribute('aria-pressed')).toBe('true');
      expect(await toggle.getAttribute('aria-label')).toBe('隐藏密码');
      await toggle.click();
      expect(await pwd.getAttribute('type')).toBe('password');
      expect(await toggle.getAttribute('aria-pressed')).toBe('false');

      // Submits JSON to /api/v1/auth/login and rejects external `next` redirect.
      const before = submitted.length;
      await submit.click();
      await page.waitForURL(origin + '/');
      expect(submitted.length).toBe(before + 1);
      const request = submitted.at(-1)!;
      expect(request.method).toBe('POST');
      expect(request.url).toBe('/api/v1/auth/login');
      expect(JSON.parse(request.body)).toEqual({
        email: 'alice@example.com',
        password,
      });
      expect(page.url()).not.toContain(password);
    } finally {
      releaseScript();
      await context.close();
    }
  });

  it.each([
    [500, '/app.js'],
    [404, '/app.js'],
    [404, '/_next/static/chunks/main-app.js'],
  ])(
    'shows degraded banner immediately on %s for %s, prevents double submit, and recovers from failure',
    async (statusCode, scriptPath) => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.route(`**${scriptPath}`, (route) =>
          route.fulfill({ status: statusCode, body: 'script load error' }),
        );

        let apiHits = 0;
        let releaseFirst!: () => void;
        const firstHeld = new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        await page.route('**/api/v1/auth/login', async (route) => {
          apiHits += 1;
          if (apiHits === 1) {
            await firstHeld;
            await route.fulfill({
              status: 401,
              json: {
                error: {
                  code: 'AUTHENTICATION_REQUIRED',
                  message: 'Authentication failed',
                },
              },
            });
            return;
          }
          await route.fulfill({
            status: 200,
            json: { homePath: '/', sessionId: fixtureSession },
          });
        });

        await page.goto(
          `${origin}/login?script=${encodeURIComponent(scriptPath)}`,
        );
        const form = page.locator('form');
        const submit = form.locator('[type="submit"]');
        const status = form.locator('[data-lf="status"]');

        await expect
          .poll(() => status.getAttribute('data-state'), { timeout: 5000 })
          .toBe('degraded');
        expect(await submit.isEnabled()).toBe(true);
        expect(await status.isVisible()).toBe(true);
        expect(await status.innerText()).toContain(
          '部分页面资源加载失败，你仍可直接登录，或刷新页面重试。',
        );

        await form.locator('[name="username"]').fill('synthetic-user');
        await form.locator('[name="password"]').fill(password);

        // Rapid double submit only sends one request while locked.
        await submit.click();
        await expect.poll(() => apiHits).toBe(1);
        expect(await submit.isDisabled()).toBe(true);
        expect(await submit.innerText()).toBe('登录中…');
        await form.evaluate((node) => {
          node.dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true }),
          );
        });
        await page.waitForTimeout(100);
        expect(apiHits).toBe(1);

        // Failure shows plain-Chinese error and unlocks retry.
        releaseFirst();
        const alert = form.getByRole('alert');
        await expect
          .poll(() => alert.textContent().catch(() => ''))
          .toBe('账号或密码不对，请检查后重新输入。');
        await expect.poll(() => submit.isEnabled()).toBe(true);
        expect(await submit.innerText()).toBe('登录');

        // Retry succeeds and navigates cleanly.
        await submit.click();
        await page.waitForURL(origin + '/');
        expect(apiHits).toBe(2);
      } finally {
        await context.close();
      }
    },
  );

  it('reloads when clicking the fallback reload button and preserves safe same-origin next links without credential params', async () => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.route('**/app.js', (route) =>
        route.fulfill({ status: 500, body: 'boom' }),
      );
      await page.goto(
        `${origin}/login?next=${encodeURIComponent('/?employee=selected&password=secret')}`,
      );
      const form = page.locator('form');
      const status = form.locator('[data-lf="status"]');
      await expect.poll(() => status.isVisible()).toBe(true);

      // Clicking "刷新页面" reloads the document.
      const reloadNav = page.waitForEvent('load');
      await status.getByRole('button', { name: '刷新页面' }).click();
      await reloadNav;
      await expect.poll(() => status.isVisible()).toBe(true);

      // Safe same-origin `next` keeps benign query params while stripping credential params.
      await form.locator('[name="username"]').fill('synthetic-user');
      await form.locator('[name="password"]').fill(password);
      await form.locator('[type="submit"]').click();
      await page.waitForURL(`${origin}/?employee=selected`);
      expect(page.url()).not.toContain('secret');
      expect(page.url()).not.toContain(password);
    } finally {
      await context.close();
    }
  });

  it('hands off cleanly to late React hydration without mismatch or double submit', async () => {
    const context = await browser.newContext();
    let releaseScript!: () => void;
    const scriptHeld = new Promise<void>((resolve) => {
      releaseScript = resolve;
    });
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    try {
      const page = await context.newPage();
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));
      await page.route('**/app.js', async (route) => {
        await scriptHeld;
        await route.continue();
      });

      let apiHits = 0;
      await page.route('**/api/v1/auth/login', async (route) => {
        apiHits += 1;
        await route.fulfill({
          status: 200,
          json: { homePath: '/', sessionId: fixtureSession },
        });
      });

      await page.goto(origin + '/login', { waitUntil: 'commit' });
      const form = page.locator('form');
      await form.waitFor();
      const submit = form.locator('[type="submit"]');
      const status = form.locator('[data-lf="status"]');

      await expect.poll(() => status.isVisible(), { timeout: 6000 }).toBe(true);
      await form.locator('[name="username"]').fill('late-hydration-user');
      await form.locator('[name="password"]').fill(password);
      await form.locator('.auth-password-toggle').click();
      expect(await form.locator('[name="password"]').getAttribute('type')).toBe(
        'text',
      );

      // Now allow React bundle to load and hydrate over the unlocked form.
      releaseScript();
      await expect.poll(() => status.isVisible()).toBe(false);
      expect(await form.getAttribute('data-allrice-login-fallback')).toBeNull();
      // Stale hidden fallback copy is cleared after hydration handoff.
      expect(await form.textContent()).not.toContain('页面脚本加载较慢');
      // User's password toggle state and typed values survive handoff.
      expect(await form.locator('[name="password"]').getAttribute('type')).toBe(
        'text',
      );
      expect(await form.locator('[name="username"]').inputValue()).toBe(
        'late-hydration-user',
      );
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);

      // Submitting after handoff sends exactly one POST (no duplicate listener).
      await submit.click();
      await page.waitForURL(origin + '/');
      expect(apiHits).toBe(1);
    } finally {
      releaseScript();
      await context.close();
    }
  });

  it('ignores third-party script errors, upgrades slow to degraded on ChunkLoadError, and preserves fallback error across late hydration', async () => {
    const context = await browser.newContext();
    let releaseScript!: () => void;
    const scriptHeld = new Promise<void>((resolve) => {
      releaseScript = resolve;
    });
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    try {
      const page = await context.newPage();
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));
      await page.route('https://foreign.example/**', (route) =>
        route.fulfill({ status: 500, body: 'third-party error' }),
      );
      await page.route('**/app.js', async (route) => {
        await scriptHeld;
        await route.continue();
      });
      await page.route('**/api/v1/auth/login', (route) =>
        route.fulfill({
          status: 401,
          json: {
            error: {
              code: 'AUTHENTICATION_REQUIRED',
              message: 'Authentication failed',
            },
          },
        }),
      );

      await page.goto(
        `${origin}/login?extraScript=${encodeURIComponent('https://foreign.example/ext.js')}`,
        { waitUntil: 'commit' },
      );
      const form = page.locator('form');
      await form.waitFor();
      const submit = form.locator('[type="submit"]');
      const status = form.locator('[data-lf="status"]');

      // Third-party script 500 must NOT prematurely trigger degraded fallback.
      await page.waitForTimeout(400);
      expect(await submit.isDisabled()).toBe(true);
      expect(await status.isVisible()).toBe(false);

      // Slow timeout unlocks in slow state, then ChunkLoadError upgrades slow -> degraded.
      await expect
        .poll(() => status.getAttribute('data-state'), { timeout: 6000 })
        .toBe('slow');
      await page.evaluate(() => {
        const err = new Error('chunk failed');
        err.name = 'ChunkLoadError';
        const ev = new Event('unhandledrejection') as Event & {
          reason?: Error;
        };
        ev.reason = err;
        window.dispatchEvent(ev);
      });
      expect(await status.getAttribute('data-state')).toBe('degraded');
      expect(await status.innerText()).toContain(
        '部分页面资源加载失败，你仍可直接登录，或刷新页面重试。',
      );

      // Trigger a fallback login failure, then let React hydrate and verify error survives.
      await form.locator('[name="username"]').fill('err-handoff-user');
      await form.locator('[name="password"]').fill(password);
      await submit.click();
      await expect
        .poll(() =>
          form
            .getByRole('alert')
            .textContent()
            .catch(() => ''),
        )
        .toBe('账号或密码不对，请检查后重新输入。');

      releaseScript();
      await expect.poll(() => status.isVisible()).toBe(false);
      expect(await form.getByRole('alert').textContent()).toBe(
        '账号或密码不对，请检查后重新输入。',
      );
      expect(await form.textContent()).not.toContain('部分页面资源加载失败');
      expect(pageErrors).toEqual([]);
      expect(consoleErrors.filter((line) => /hydrat/i.test(line))).toEqual([]);
    } finally {
      releaseScript();
      await context.close();
    }
  });

  it('keeps fallback banner light-consistent with >=4.5:1 contrast and zero overflow at 390px in both themes', async () => {
    const contrastRatio = (a: string, b: string) => {
      const lum = (value: string) => {
        const [r, g, bl] = value
          .match(/[\d.]+/g)!
          .slice(0, 3)
          .map((v) => {
            const c = Number(v) / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
      };
      const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
      return (x! + 0.05) / (y! + 0.05);
    };
    for (const theme of ['light', 'dark'] as const) {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
      });
      try {
        const page = await context.newPage();
        await page.route('**/app.js', (route) =>
          route.fulfill({ status: 500, body: 'err' }),
        );
        await page.goto(`${origin}/login?theme=${theme}`);
        const status = page.locator('[data-lf="status"]');
        await expect.poll(() => status.isVisible()).toBe(true);
        const look = await status.evaluate((node) => {
          const style = getComputedStyle(node);
          const reload = node.querySelector('[data-lf="reload"]')!;
          const reloadStyle = getComputedStyle(reload);
          return {
            color: style.color,
            bg: style.backgroundColor,
            border: style.borderColor,
            reloadColor: reloadStyle.color,
            reloadBg: reloadStyle.backgroundColor,
            overflow:
              document.documentElement.scrollWidth >
              document.documentElement.clientWidth,
          };
        });
        expect(look.overflow, theme).toBe(false);
        expect(look.bg, theme).toBe('rgb(249, 250, 251)');
        expect(look.reloadBg, theme).toBe('rgb(255, 255, 255)');
        expect(
          contrastRatio(look.color, look.bg),
          theme,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(look.reloadColor, look.reloadBg),
          theme,
        ).toBeGreaterThanOrEqual(4.5);
      } finally {
        await context.close();
      }
    }
  });

  it('preserves pending lock across late React hydration during an in-flight fallback login', async () => {
    const context = await browser.newContext();
    let releaseScript!: () => void;
    const scriptHeld = new Promise<void>((resolve) => {
      releaseScript = resolve;
    });
    let releaseLogin!: () => void;
    const loginHeld = new Promise<void>((resolve) => {
      releaseLogin = resolve;
    });
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    try {
      const page = await context.newPage();
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));
      await page.route('**/app.js', async (route) => {
        await scriptHeld;
        await route.continue();
      });
      let apiHits = 0;
      await page.route('**/api/v1/auth/login', async (route) => {
        apiHits += 1;
        await loginHeld;
        await route.fulfill({
          status: 401,
          json: {
            error: {
              code: 'AUTHENTICATION_REQUIRED',
              message: 'Authentication failed',
            },
          },
        });
      });

      await page.goto(origin + '/login', { waitUntil: 'commit' });
      const form = page.locator('form');
      await form.waitFor();
      const submit = form.locator('[type="submit"]');
      const status = form.locator('[data-lf="status"]');

      await expect.poll(() => status.isVisible(), { timeout: 6000 }).toBe(true);
      await form.locator('[name="username"]').fill('inflight-user');
      await form.locator('[name="password"]').fill(password);
      await submit.click();
      await expect.poll(() => apiHits).toBe(1);
      expect(await submit.isDisabled()).toBe(true);

      // Hydrate React while the fallback login request is still in flight.
      releaseScript();
      await expect.poll(() => status.isVisible()).toBe(false);
      expect(await submit.isDisabled()).toBe(true);
      expect(await submit.innerText()).toBe('登录中…');
      await form.evaluate((node) => {
        node.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      });
      expect(apiHits).toBe(1);

      // Once the in-flight fallback POST fails, React receives settlement and unlocks.
      releaseLogin();
      await expect
        .poll(() =>
          form
            .getByRole('alert')
            .textContent()
            .catch(() => ''),
        )
        .toBe('账号或密码不对，请检查后重新输入。');
      await expect.poll(() => submit.isEnabled()).toBe(true);
      expect(await submit.innerText()).toBe('登录');
      expect(pageErrors).toEqual([]);
      expect(consoleErrors.filter((line) => /hydrat/i.test(line))).toEqual([]);
    } finally {
      releaseScript();
      releaseLogin();
      await context.close();
    }
  });
});

type Page = Awaited<ReturnType<Browser['newPage']>>;
type Route = Parameters<Parameters<Page['route']>[1]>[0];

const desktopViewports = [
  { width: 1440, height: 900 },
  { width: 1280, height: 800 },
];
const mobileViewport = { width: 390, height: 844 };

async function expectLoginFits(page: Page) {
  const { width, height } = page.viewportSize()!;
  expect(
    await page.evaluate(() => {
      const root = document.documentElement;
      const body = document.body;
      return [
        Math.max(root.scrollWidth, body.scrollWidth) - root.clientWidth,
        Math.max(root.scrollHeight, body.scrollHeight) - root.clientHeight,
        window.scrollX,
        window.scrollY,
      ];
    }),
  ).toEqual([0, 0, 0, 0]);
  const panel = page.getByRole('region', { name: '登录工作台' });
  const narrow = width <= 900;
  const controls = [
    page.getByText('Do it right. Make it nice.', { exact: true }),
    ...(narrow
      ? []
      : [
          panel.getByRole('heading'),
          panel.getByText('欢迎回来，使用你的账号继续。', { exact: true }),
        ]),
    panel.getByRole('textbox', { name: '账号', exact: true }),
    panel.locator('[name="password"]'),
    panel.getByRole('button', { name: /^(显示|隐藏)密码$/ }),
    panel.getByRole('button', {
      name: narrow ? '登录工作台' : '登录',
      exact: true,
    }),
    panel.getByText('还没有账号？请联系你的团队。', { exact: true }),
  ];
  const alert = panel.getByRole('alert');
  if (await alert.isVisible()) controls.push(alert);
  for (const control of controls) {
    const bounds = await control.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.y).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(height);
  }
}

suite('login V1 layout, teams and failures in plain words', () => {
  let server: Server, browser: Browser, origin: string;
  beforeAll(async () => {
    const { build } =
      await import('../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture');
    const result = await build({
      entryPoints: ['apps/web/test/login-page.tsx'],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      outdir: '/fixture',
      jsx: 'automatic',
      loader: { ...assetLoaders, '.svg': 'file' },
      define: { 'process.env.NODE_ENV': '"development"' },
    });
    const assets = new Map<string, Uint8Array>(
      result.outputFiles.map((file: { path: string; contents: Uint8Array }) => [
        file.path.slice(file.path.lastIndexOf('/')),
        file.contents,
      ]),
    );
    server = createServer((request, response) => {
      const path = new URL(request.url!, origin).pathname;
      const asset = assets.get(path);
      if (asset) {
        response.setHeader(
          'content-type',
          path.endsWith('.css')
            ? 'text/css'
            : path.endsWith('.svg')
              ? 'image/svg+xml'
              : 'text/javascript',
        );
        response.end(asset);
        return;
      }
      response.setHeader('content-type', 'text/html');
      response.end(
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/login-page.css"><div id="root"></div><script type="module" src="/login-page.js"></script></html>',
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const { chromium } = createRequire(resolve('apps/worker/package.json'))(
      'playwright-core',
    );
    browser = await chromium.launch({
      headless: true,
      executablePath:
        process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
        (process.platform === 'darwin'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : chromium.executablePath()),
    });
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    server?.closeAllConnections();
    if (server) await new Promise<void>((done) => server.close(() => done()));
  });

  const problem =
    (status: number, code: string, message: string) => (route: Route) =>
      route.fulfill({
        status,
        json: {
          error: { code, message, requestId: 'synthetic', retryable: false },
        },
      });
  const splitPortal = {
    employeeHost: 'app.portal.example.test',
    adminHost: 'admin.portal.example.test',
  };
  const wrongEntry = problem(403, 'AUTHORIZATION_DENIED', 'Access denied');
  // Adjacent cases differ in wording, so each one proves a fresh answer.
  const failures: [string, (route: Route) => Promise<void>, string][] = [
    [
      'wrong password',
      problem(401, 'AUTHENTICATION_REQUIRED', 'Authentication failed'),
      '账号或密码不对，请检查后重新输入。',
    ],
    [
      'server error',
      (route) =>
        route.fulfill({ status: 502, body: '<html>Bad gateway</html>' }),
      '暂时登录不了，请稍后再试。',
    ],
    [
      'too many attempts',
      (route) => route.fulfill({ status: 429, body: 'Too Many Requests' }),
      '尝试次数太多，请稍后再试。',
    ],
    [
      'offline',
      (route) => route.abort('internetdisconnected'),
      '暂时登录不了，请稍后再试。',
    ],
    [
      'malformed account',
      problem(400, 'VALIDATION_FAILED', 'Request validation failed'),
      '账号或密码不对，请检查后重新输入。',
    ],
    [
      'wrong entry',
      wrongEntry,
      `此账号无法登录这个入口。管理员请从 ${splitPortal.adminHost} 登录；员工请从 ${splitPortal.employeeHost} 登录。`,
    ],
  ];
  const contrast = (a: string, b: string) => {
    const luminance = (value: string) => {
      const [r, g, b] = value
        .match(/[\d.]+/g)!
        .slice(0, 3)
        .map((v) => {
          const c = Number(v) / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
    return (x! + 0.05) / (y! + 0.05);
  };

  for (const viewport of [...desktopViewports, mobileViewport])
    for (const theme of ['light', 'dark'] as const)
      it(`fits the real form and all failure messages at ${viewport.width} × ${viewport.height} in ${theme}`, async () => {
        const page = await browser.newPage({
          viewport,
          reducedMotion: 'reduce',
        });
        try {
          let reply = failures[0]![1];
          let answered = 0;
          await page.route('**/api/v1/auth/login', (route) => {
            answered += 1;
            return reply(route);
          });
          const params = new URLSearchParams({ ...splitPortal, theme });
          await page.goto(`${origin}/?${params}`);
          const form = page.locator('form');
          const submit = form.locator('[type="submit"]');
          await expect.poll(() => submit.isEnabled()).toBe(true);
          const account = form.locator('[name="username"]');
          if (viewport.width === mobileViewport.width)
            expect(
              await page.getByRole('tablist', { name: '选择团队' }).count(),
            ).toBe(0);
          await expectLoginFits(page);
          const focusLook = () =>
            account.evaluate((node) => {
              const style = getComputedStyle(node);
              const box = node.getBoundingClientRect();
              return {
                width: box.width,
                height: box.height,
                background: style.backgroundColor,
                borderWidth: style.borderWidth,
                border: style.borderColor,
                primary: style
                  .getPropertyValue('--dsw-alias-state-business-primary')
                  .trim(),
                outline: style.outlineStyle,
                shadow: style.boxShadow,
                keyboard: node.matches(':focus-visible'),
              };
            });
          const idle = await focusLook();
          await account.click();
          const pointer = await focusLook();
          expect(pointer.primary).toMatch(/^rgb/);
          expect(pointer.border).toBe(pointer.primary);
          expect(pointer.border).not.toBe(idle.border);
          expect(pointer).toMatchObject({
            width: idle.width,
            height: idle.height,
            background: idle.background,
            borderWidth: idle.borderWidth,
            outline: 'none',
            shadow: 'none',
          });
          await account.press('Tab');
          await page.keyboard.press('Shift+Tab');
          expect(await focusLook()).toEqual({ ...pointer, keyboard: true });
          await submit.click();
          expect(
            await account.evaluate(
              (node: HTMLInputElement) => node.validity.valueMissing,
            ),
          ).toBe(true);
          expect(answered).toBe(0);
          await account.fill('synthetic-user');
          const passwordField = form.locator('[name="password"]');
          await submit.click();
          expect(
            await passwordField.evaluate(
              (node: HTMLInputElement) => node.validity.valueMissing,
            ),
          ).toBe(true);
          expect(answered).toBe(0);
          await passwordField.fill(password);
          await form.getByRole('button', { name: '显示密码' }).click();
          expect(await passwordField.getAttribute('type')).toBe('text');
          await form.getByRole('button', { name: '隐藏密码' }).click();
          expect(await passwordField.getAttribute('type')).toBe('password');
          for (const [index, [name, handler, text]] of failures.entries()) {
            reply = handler;
            await submit.click();
            const alert = form.getByRole('alert');
            await expect
              .poll(() => alert.textContent().catch(() => ''), {
                message: name,
              })
              .toBe(text);
            expect(answered).toBe(index + 1);
            await expect.poll(() => submit.isEnabled()).toBe(true);
            expect(await submit.innerText()).toBe(
              viewport.width <= 900 ? '登录工作台' : '登录',
            );
            if (name !== 'wrong entry')
              expect(text, name).not.toMatch(/[A-Za-z0-9]/);
            const screen = await page.locator('main').innerText();
            for (const word of [
              '登录失败',
              'Authentication',
              'Request',
              'Failed to fetch',
              'Too Many',
              'Bad gateway',
              '401',
              '429',
              '502',
            ])
              expect(screen, name).not.toContain(word);
            const look = await alert.evaluate((node) => {
              let element: Element | null = node;
              let ground = 'rgba(0, 0, 0, 0)';
              while (element && /rgba\(0, 0, 0, 0\)/.test(ground)) {
                ground = getComputedStyle(element).backgroundColor;
                element = element.parentElement;
              }
              const box = node.getBoundingClientRect();
              const panel = node
                .closest('.auth-panel')!
                .getBoundingClientRect();
              return {
                text: getComputedStyle(node).color,
                ground,
                inside: box.left >= panel.left && box.right <= panel.right,
              };
            });
            expect(contrast(look.text, look.ground)).toBeGreaterThanOrEqual(
              4.5,
            );
            expect(look.inside).toBe(true);
            await expectLoginFits(page);
          }
        } finally {
          await page.close();
        }
      });

  it.each([
    {
      portal: 'an unconfigured admin host',
      hosts: { employeeHost: splitPortal.employeeHost, adminHost: '' },
      text: '此账号无法登录这个入口。',
    },
    {
      portal: 'a shared portal host',
      hosts: {
        employeeHost: splitPortal.employeeHost,
        adminHost: splitPortal.employeeHost,
      },
      text: '此账号无法登录这个入口。管理员请从 /login?view=admin 登录；员工请从 /login 登录。',
    },
  ])('shows the wrong-entry message for $portal', async ({ hosts, text }) => {
    const page = await browser.newPage({
      viewport: mobileViewport,
      reducedMotion: 'reduce',
    });
    try {
      const requests: string[] = [];
      await page.route('**/api/v1/auth/login', (route) => {
        requests.push(route.request().method());
        return wrongEntry(route);
      });
      await page.goto(`${origin}/?${new URLSearchParams(hosts)}`);
      const form = page.locator('form');
      await form.locator('[name="username"]').fill('synthetic-user');
      await form.locator('[name="password"]').fill(password);
      await form.locator('[type="submit"]').click();
      const alert = form.getByRole('alert');
      await expect.poll(() => alert.textContent().catch(() => '')).toBe(text);
      expect(requests).toEqual(['POST']);
      await expectLoginFits(page);
    } finally {
      await page.close();
    }
  });

  it('animates the four H5 relays, pauses on both credential fields, and resumes on blur', async () => {
    const page = await browser.newPage({ viewport: mobileViewport });
    try {
      await page.goto(origin);
      const artwork = page.locator('.auth-relay-art');
      await artwork.waitFor();
      expect(await artwork.locator('.auth-relay-node').count()).toBe(4);
      expect(await artwork.locator('.auth-relay-pearl').count()).toBe(4);
      const state = () =>
        artwork.evaluate((node) =>
          Array.from(
            node.getAnimations({ subtree: true }),
            ({ playState }) => playState,
          ),
        );
      await expect.poll(state).toEqual(Array(22).fill('running'));
      for (const name of ['username', 'password']) {
        const field = page.locator(`input[name="${name}"]`);
        await field.fill('synthetic');
        await expect.poll(state).toEqual(Array(22).fill('paused'));
        const pearl = artwork.locator('.auth-relay-pearl').first();
        const [before, after] = await pearl.evaluate(async (node) => {
          const [animation] = node.getAnimations();
          if (!animation) throw Error('Missing relay animation');
          await animation.ready;
          const before = animation.currentTime;
          await new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          );
          return [before, animation.currentTime];
        });
        expect(after).toBe(before);
        await field.blur();
        await expect.poll(state).toEqual(Array(22).fill('running'));
      }
      await page
        .getByRole('button', { name: '登录工作台', exact: true })
        .waitFor();
      await expectLoginFits(page);
    } finally {
      await page.close();
    }
  });

  it('shows all four static H5 avatars with reduced motion and restores the desktop lockup on resize', async () => {
    const page = await browser.newPage({
      viewport: mobileViewport,
      reducedMotion: 'reduce',
    });
    try {
      await page.goto(origin);
      const artwork = page.locator('.auth-relay-art');
      await artwork.waitFor();
      expect(await artwork.locator('.auth-relay-node:visible').count()).toBe(4);
      expect(await artwork.locator('.auth-relay-pearl:visible').count()).toBe(
        0,
      );
      expect(
        await artwork.evaluate(
          (node) => node.getAnimations({ subtree: true }).length,
        ),
      ).toBe(0);
      await expectLoginFits(page);
      await page.setViewportSize({ width: 1440, height: 900 });
      await artwork.waitFor({ state: 'hidden' });
      await page.getByRole('tablist', { name: '选择团队' }).waitFor();
      await expectLoginFits(page);
    } finally {
      await page.close();
    }
  });

  it.each(desktopViewports)(
    'shows the 2.4 second relay and opens each team sample at $width × $height',
    async (viewport) => {
      const page = await browser.newPage({ viewport });
      try {
        await page.clock.install();
        await page.goto(origin);
        const tabs = page.getByRole('tablist', { name: '选择团队' });
        const relay = page.getByRole('tabpanel');
        const activeTab = () =>
          tabs.getByRole('tab', { selected: true }).innerText();
        await relay.waitFor();
        await expect.poll(() => relay.getAttribute('data-paused')).toBeNull();
        await relay.getByText('正在调研全网热点', { exact: true }).waitFor();
        const duration = (step: number) =>
          relay.locator(`[data-carrier="${step}"]`).evaluate((node) => {
            const css = getComputedStyle(node);
            return [css.animationDuration, css.animationTimingFunction];
          });
        expect(await duration(0)).toEqual(['2.4s', 'ease-in-out']);
        const account = page.getByRole('textbox', {
          name: '账号',
          exact: true,
        });
        await account.focus();
        await expect.poll(() => relay.getAttribute('data-paused')).toBe('');
        expect(await duration(0)).toEqual(['0s', 'ease']);
        await account.blur();
        await expect.poll(() => relay.getAttribute('data-paused')).toBeNull();
        expect(await duration(0)).toEqual(['2.4s', 'ease-in-out']);
        await page.clock.runFor(2400);
        await relay.getByText('正在制作品牌提案', { exact: true }).waitFor();
        expect(await duration(1)).toEqual(['2.4s', 'ease-in-out']);
        await page.clock.runFor(2400);
        await relay.getByText('已交付', { exact: true }).waitFor();
        await page.getByRole('textbox', { name: '账号', exact: true }).focus();
        await expect.poll(() => relay.getAttribute('data-paused')).toBe('');
        await page.clock.runFor(5000);
        expect(
          await relay.getByText('已交付', { exact: true }).isVisible(),
        ).toBe(true);

        const artwork = relay.locator('.auth-team-avatar, .auth-team-cover');
        const teams = [
          ['市场团队', '春季品牌提案', '让通勤，轻一点'],
          ['科研团队', '固态电解质研究报告', '固态电解质离子传输特性'],
          ['产品团队', '共享空间需求文档', '团队共享空间'],
          ['研发团队', '研发验收报告', '共享空间 · 版本验收'],
        ] as const;
        expect(await tabs.getByRole('tab').allTextContents()).toEqual(
          teams.map(([label]) => label),
        );
        for (const [index, [label, title, sample]] of teams.entries()) {
          if (index === 1)
            await tabs
              .getByRole('tab', { name: '市场团队' })
              .press('ArrowRight');
          else
            await tabs.getByRole('tab', { name: label, exact: true }).click();
          await expect.poll(activeTab).toBe(label);
          if (index === 1) {
            await page.clock.runFor(620);
            expect(await relay.getAttribute('data-switching')).toBeNull();
          }
          const result = relay.getByRole('button', {
            name: '预览' + title,
            exact: true,
          });
          await result.waitFor();
          expect(await artwork.count()).toBe(3);
          expect(
            await artwork.evaluateAll((nodes) =>
              Promise.all(
                nodes.map(async (node) => {
                  const urls = [
                    ...getComputedStyle(node).backgroundImage.matchAll(
                      /url\("([^"]+)"\)/g,
                    ),
                  ];
                  return (
                    urls.length > 0 &&
                    (
                      await Promise.all(
                        urls.map(async ([, url]) => {
                          const image = new Image();
                          image.src = url!;
                          return image.decode().then(
                            () => true,
                            () => false,
                          );
                        }),
                      )
                    ).every(Boolean)
                  );
                }),
              ),
            ),
          ).toEqual([true, true, true]);
          const relayBounds = await relay.boundingBox();
          await result.click();
          const preview = page.getByRole('dialog', {
            name: title,
            exact: true,
          });
          await preview.getByText(sample, { exact: true }).waitFor();
          expect(await page.locator('#auth-team-relay').boundingBox()).toEqual(
            relayBounds,
          );
          await page.keyboard.press('Escape');
          await preview.waitFor({ state: 'hidden' });
          await expect
            .poll(() =>
              result.evaluate((node) => document.activeElement === node),
            )
            .toBe(true);
          await expectLoginFits(page);
        }
        await tabs.getByRole('tab', { name: '研发团队' }).press('Home');
        await expect.poll(activeTab).toBe('市场团队');
      } finally {
        await page.close();
      }
    },
    30_000,
  );

  it('keeps all team samples usable with reduced motion', async () => {
    const page = await browser.newPage({
      viewport: desktopViewports[0],
      reducedMotion: 'reduce',
    });
    try {
      await page.goto(origin);
      const relay = page.getByRole('tabpanel');
      await relay.getByText('已交付', { exact: true }).waitFor();
      await page.getByRole('tab', { name: '科研团队' }).click();
      expect(await relay.getByText('已交付', { exact: true }).isVisible()).toBe(
        true,
      );
      expect(
        await relay
          .locator('[data-carrier]')
          .evaluateAll((paths) =>
            paths.map((path) => getComputedStyle(path).animationName),
          ),
      ).toEqual(['none', 'none']);
      await relay
        .getByRole('button', { name: '预览固态电解质研究报告' })
        .click();
      await page
        .getByRole('dialog')
        .getByRole('img', { name: '阻抗拟合与温度变化示意图' })
        .waitFor();
      await page.getByRole('button', { name: '关闭成品预览' }).click();
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
    } finally {
      await page.close();
    }
  });
});
