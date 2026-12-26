import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page, type Route } from 'playwright-core';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { BrowserProfileSchema } from '@allrice/contracts';
import {
  createControlledBrowserRenderer,
  type BrowserDriverOptions,
  type LiveBrowserDriver,
} from './index.js';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;
const loginHtml = `
  <div role="dialog" aria-label="手机号登录">
    <input id="phone" type="tel" placeholder="请输入手机号">
    <input id="code" placeholder="请输入验证码" inputmode="numeric">
    <button id="send">获取验证码</button>
    <button id="sign-in">登录</button>
    <button id="unrelated">保存设置</button>
  </div>`;
const writeResult = '<output id="result"></output>';
const headers = { 'Content-Type': 'text/html; charset=utf-8' };

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

suite('controlled real Chromium SPA observation and login', () => {
  let browser: Browser;
  let server: Server;
  let work: string;
  let origin: string;
  let foreign: string;
  let html = '';
  let driver: LiveBrowserDriver | undefined;
  let heldResponse: (() => void) | undefined;
  let holdLogin = false;
  let reads = 0;
  let foreignRedirects = 0;
  let writes: Array<{ url: string; bytes: number }> = [];
  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'allrice-browser-spa-'));
    const key = join(work, 'key.pem');
    const cert = join(work, 'cert.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-keyout',
        key,
        '-out',
        cert,
        '-subj',
        '/CN=login.example.test',
      ],
      { stdio: 'ignore' },
    );
    server = createServer(
      { key: await readFile(key), cert: await readFile(cert) },
      (request, response) => {
        const url = request.url ?? '/';
        if (request.method === 'POST' || request.method === 'PUT') {
          if (request.headers.origin === 'https://www.rednote.com') {
            response.setHeader(
              'Access-Control-Allow-Origin',
              'https://www.rednote.com',
            );
          }
          let bytes = 0;
          request.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
          });
          request.on('end', () => {
            writes.push({ url, bytes });
            if (url === '/api/auth/login?redirect') {
              response.writeHead(307, { Location: foreign + '/leak' });
              response.end();
            } else if (
              url === '/traditional' ||
              url === '/api/auth/login?chain'
            ) {
              response.writeHead(303, {
                Location:
                  url === '/traditional' ? '/confirm' : '/foreign-facing-hop',
              });
              response.end();
            } else if (holdLogin) {
              heldResponse = () => response.end('ok');
            } else response.end('ok');
          });
          return;
        }
        if (url === '/confirm' || url === '/foreign-facing-hop') {
          response.writeHead(302, {
            Location: url === '/confirm' ? '/done#/home' : foreign + '/leak',
          });
          response.end();
        } else if (url === '/leak') {
          foreignRedirects++;
          response.end('unexpected');
        } else if (url.startsWith('/resource?')) {
          reads++;
          response.end('ok');
        } else {
          response.writeHead(200, headers);
          response.end(
            url === '/done'
              ? '<title>Welcome</title>Signed in archived-first-step'
              : '<!doctype html>' + html,
          );
        }
      },
    );
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string')
      throw Error('Owned HTTPS port required');
    origin = `https://login.example.test:${address.port}`;
    foreign = `https://foreign.example.net:${address.port}`;
    browser = await chromium.launch({
      headless: true,
      args: [
        '--host-resolver-rules=MAP login.example.test 127.0.0.1, MAP foreign.example.net 127.0.0.1,' +
          ` MAP www.rednote.com 127.0.0.1:${address.port}, MAP edith.xiaohongshu.com 127.0.0.1:${address.port}, MAP * ~NOTFOUND`,
      ],
    });
  }, 30000);
  afterEach(async () => {
    heldResponse?.();
    await driver?.close();
    driver = undefined;
    holdLogin = false;
    heldResponse = undefined;
    reads = 0;
    foreignRedirects = 0;
    writes = [];
  });
  afterAll(async () => {
    await browser?.close();
    server?.closeAllConnections();
    if (server)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    if (work) await rm(work, { recursive: true, force: true });
  });

  async function open(
    document: string,
    overrides: Partial<BrowserDriverOptions> = {},
    landing = origin,
    intercept?: (route: Route) => void,
  ) {
    html = document;
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      serviceWorkers: 'block',
      viewport: { width: 1000, height: 700 },
    });
    if (intercept) {
      const register = context.route.bind(context);
      vi.spyOn(context, 'route').mockImplementation(
        (match, handler, settings) =>
          register(
            match,
            (route, request) => {
              intercept(route);
              return handler(route, request);
            },
            settings,
          ),
      );
    }
    const approve = vi.fn(async (): Promise<never> => {
      throw Error('BROWSER_READ_ONLY');
    });
    try {
      const owned = await createControlledBrowserRenderer(
        context,
        { close: async () => {} } as Browser,
        {
          profileId: randomUUID(),
          profile: BrowserProfileSchema.parse({
            version: 1,
            network: 'public_https',
            origins: [],
            allowHumanCredentials: true,
          }),
          authorizeUrl: (url) =>
            [origin, foreign].includes(new URL(url).origin),
          assertCurrent: async () => {},
          assertHuman: async () => {},
          requestStarted: () => () => {},
          requestSent: () => {},
          requestApproval: approve,
          ...overrides,
        },
        async () => {},
      );
      driver = owned;
      await owned.perform({ type: 'navigate', url: landing + '/' }, null);
      const page = context.pages()[0]!;
      return { owned, page, approve, context };
    } catch (error) {
      await context.close();
      throw error;
    }
  }
  async function click(owned: LiveBrowserDriver, page: Page, selector: string) {
    const box = (await page.locator(selector).boundingBox())!;
    await owned.input({
      type: 'click',
      x: (box.x + box.width / 2) / 999,
      y: (box.y + box.height / 2) / 699,
    });
  }
  async function outcome(page: Page, value: string) {
    await expect.poll(() => page.locator('#result').textContent()).toBe(value);
  }

  it('retries a real SPA shrink between acquiring handles and reading them', async () => {
    const { owned, page } = await open(
      '<title>Feed</title><main>' +
        Array.from(
          { length: 375 },
          (_, index) => `<button class="card">Item ${index}</button>`,
        ).join('') +
        '</main>',
    );
    let snapshots = 0;
    const original = page.locator.bind(page);
    vi.spyOn(page, 'locator').mockImplementation((selector, options) => {
      const locator = original(selector, options);
      if (selector === 'a,button,input,textarea,select') {
        const elementHandles = locator.elementHandles.bind(locator);
        vi.spyOn(locator, 'elementHandles').mockImplementation(async () => {
          const handles = await elementHandles();
          if (++snapshots === 1) {
            expect(handles).toHaveLength(375);
            await page.evaluate(() => {
              document
                .querySelectorAll('.card')
                .forEach((item) => item.remove());
              document.querySelector('main')!.innerHTML =
                '<button>Rendered feed</button>';
            });
          }
          return handles;
        });
      }
      return locator;
    });
    const result = await owned.observeText(1);
    expect(snapshots).toBe(2);
    expect(result.elements).toEqual([
      {
        id: 'e1',
        tag: 'button',
        inputType: '',
        sensitive: false,
        label: 'Rendered feed',
      },
    ]);
    expect(result.text).toBe('Rendered feed');
  });

  it.each([
    ['phone and SMS action', loginHtml, true],
    [
      'RedNote login method choice',
      '<div class="login-container"><div class="title">Log in</div><button>Use phone or QR code</button></div>',
      true,
    ],
    [
      'OAuth login method choice',
      '<div role="dialog"><h2>Sign in</h2><button>Continue with Google</button><button>Continue with Apple</button></div>',
      true,
    ],
    [
      'public Explore with a header login link',
      '<header><button>Log in</button></header><main><h1>Explore</h1><input type="search"><p>Use phone or QR code</p></main>',
      false,
    ],
    [
      'a hidden login method in a visible dialog',
      '<div role="dialog"><h2>Log in</h2><div aria-hidden="true"><button>Use phone or QR code</button></div></div>',
      false,
    ],
    [
      'page title and unrelated sign-in link in separate regions',
      '<main><h1>Log in</h1></main><div role="dialog"><h2>Get updates</h2><button>Continue with Google</button></div>',
      false,
    ],
    [
      'phone and code without a native form',
      '<div role="dialog" aria-label="验证码登录"><input type="tel"><input placeholder="短信验证码"><button>登录</button></div>',
      true,
    ],
    [
      'unlabeled QR image with a login heading',
      '<div class="login-container"><div class="title">微信扫码登录</div><canvas width="130" height="130"></canvas></div>',
      true,
    ],
    [
      'locally grouped SMS login without a named container',
      '<section><div><input type="tel" placeholder="手机号"></div><div><input placeholder="验证码"></div><button>登录</button></section>',
      true,
    ],
    [
      'a standalone accessible QR sign-in',
      '<img alt="微信扫码登录" width="128" height="128">',
      true,
    ],
    [
      'an accessible login QR with an empty alt',
      '<img alt="" aria-label="微信扫码登录" width="128" height="128">',
      true,
    ],
    [
      'a standalone QR for sharing',
      '<img alt="微信扫码分享" width="128" height="128">',
      false,
    ],
    [
      'ordinary search and share QR',
      '<form><input type="search" placeholder="搜索"><button>搜索</button></form><div role="dialog"><h2>扫码分享</h2><canvas width="130" height="130"></canvas></div>',
      false,
    ],
    [
      'ordinary SMS verification form',
      '<form aria-label="验证联系方式"><input type="tel"><input placeholder="短信验证码"><button>获取验证码</button></form>',
      false,
    ],
    ['hidden modal', '<div style="opacity:0">' + loginHtml + '</div>', false],
    ['inert modal', '<div inert>' + loginHtml + '</div>', false],
    [
      'one telephone-shaped OTP field',
      '<div role="dialog" aria-label="登录"><input type="tel" placeholder="验证码"><button>获取验证码</button></div>',
      false,
    ],
  ])(
    'recognizes %s using visible login evidence',
    async (_name, markup, expected) => {
      const { owned } = await open(markup);
      expect(await owned.needsLogin()).toBe(expected);
      if (expected)
        await expect(owned.observeText(1)).rejects.toThrow(
          'BROWSER_LOGIN_REQUIRED',
        );
      else
        await expect(owned.observeText(1)).resolves.toMatchObject({ fence: 1 });
    },
  );

  it('loads more than 200 actual subresources on successive navigations', async () => {
    const { owned, page } = await open('<title>Resource feed</title>');
    for (const navigation of [1, 2]) {
      await owned.perform(
        { type: 'navigate', url: origin + '/feed/' + navigation },
        null,
      );
      const count = await page.evaluate(async (batch) => {
        const statuses = await Promise.all(
          Array.from({ length: 240 }, (_, i) =>
            fetch('/resource?' + batch + ':' + i).then(
              (response) => response.status,
            ),
          ),
        );
        return statuses.filter((status) => status === 200).length;
      }, navigation);
      expect(count).toBe(240);
      expect((await owned.observeText(navigation)).title).toBe('Resource feed');
    }
    expect(reads).toBe(480);
  });

  it('authorizes just one actual login POST per gesture and supports Enter/XHR', async () => {
    let human = false;
    const assertHuman = vi.fn(async () => {
      if (!human) throw Error('BROWSER_HUMAN_REQUIRED');
    });
    const { owned, page, approve } = await open(
      loginHtml +
        writeResult +
        `<script>
      function status(path, body) {
        return fetch(path, {method:'POST',headers:{'content-type':'application/json'},body})
          .then(async r => { await r.text(); return 'allowed:' + r.status; }, () => 'blocked');
      }
      send.onclick = async () => {
        const results = await Promise.all([
          status('/api/auth/send_code', 'x'.repeat(65536)),
          status('/api/auth/send_code', 'x'.repeat(65536)),
        ]);
        result.textContent = results.sort().join(',');
      };
      document.querySelector('#code').onkeydown = event => {
        if (event.key !== 'Enter') return;
        const request = new XMLHttpRequest();
        request.open('POST', '/api/auth/login');
        request.onload = () => {
          document.querySelector('[role=dialog]').remove();
          result.textContent = 'signed in';
        };
        request.onerror = () => { result.textContent = 'XHR blocked'; };
        request.send('{"code":"fixture"}');
      };
    </script>`,
      { assertHuman },
    );

    await expect(click(owned, page, '#send')).rejects.toThrow(
      'BROWSER_HUMAN_REQUIRED',
    );
    await expect(owned.observeText(1)).rejects.toThrow(
      'BROWSER_LOGIN_REQUIRED',
    );
    const { observation } = await owned.observe(1);
    const send = observation.elements.find(
      ({ label }) => label === '获取验证码',
    )!;
    await owned.perform({ type: 'click', elementId: send.id }, observation);
    await outcome(page, 'blocked,blocked');
    human = true;
    await page.locator('#result').evaluate((result) => {
      result.textContent = '';
    });
    await page
      .locator('#send')
      .evaluate((button: HTMLButtonElement) => button.click());
    await outcome(page, 'blocked,blocked');
    expect(writes).toEqual([]);
    const otpFinished = page.waitForEvent(
      'requestfinished',
      (request) =>
        request.url() === origin + '/api/auth/send_code' &&
        request.method() === 'POST',
    );
    await click(owned, page, '#send');
    await otpFinished;
    await outcome(page, 'allowed:200,blocked');
    expect(writes).toEqual([{ url: '/api/auth/send_code', bytes: 65536 }]);
    expect(assertHuman.mock.calls.length).toBeGreaterThanOrEqual(4);
    await click(owned, page, '#code');
    await owned.input({ type: 'key', key: 'Enter' });
    await outcome(page, 'signed in');
    expect(writes.map((request) => request.url)).toEqual([
      '/api/auth/send_code',
      '/api/auth/login',
    ]);
    await expect(owned.prepareForReturn()).resolves.toBeUndefined();
    human = false;
    expect((await owned.observeText(2)).text).toContain('signed in');
    expect(approve).toHaveBeenCalledTimes(5);
  });

  it('keeps unrelated writes, other origins, wrong methods and oversized bodies read-only', async () => {
    const { owned, page } = await open(
      loginHtml +
        writeResult +
        `<script>
      window.fire = (path, method, body) => fetch(path, {method,body})
        .then(r => result.textContent = 'allowed:' + r.status, () => result.textContent = 'blocked');
      window.action = () => fire('/api/auth/login', 'POST', 'fixture');
      document.querySelector('#sign-in').onclick = () => action();
      document.querySelector('#unrelated').onclick = () => action();
    </script>`,
    );
    for (const [path, method, size, selector] of [
      ['/api/auth/login', 'POST', 10, '#unrelated'],
      ['/settings/save', 'POST', 10, '#sign-in'],
      [foreign + '/api/auth/login', 'POST', 10, '#sign-in'],
      ['/api/auth/login', 'PUT', 10, '#sign-in'],
      ['/api/auth/login', 'POST', 65537, '#sign-in'],
    ] as const) {
      await page.evaluate(
        ({ path, method, size }) => {
          const fixture = window as unknown as {
            action: () => void;
            fire: (p: string, m: string, b: string) => void;
          };
          fixture.action = () => fixture.fire(path, method, 'x'.repeat(size));
          document.querySelector('#result')!.textContent = '';
        },
        { path, method, size },
      );
      await click(owned, page, selector);
      await outcome(page, 'blocked');
    }
    expect(writes).toEqual([]);
  });

  it('clears a failed login dispatch even without a browser failure event', async () => {
    const attempted = signal();
    let stalled: Route | undefined;
    const { owned, page } = await open(
      loginHtml +
        `<script>
        document.querySelector('#sign-in').onclick = () => {
          document.querySelector('[role=dialog]').remove();
          fetch('/api/auth/login', {method:'POST',body:'fixture'}).catch(() => {});
        };
      </script>`,
      {},
      origin,
      (route) => {
        if (route.request().method() !== 'POST') return;
        stalled = route;
        vi.spyOn(route, 'fallback').mockRejectedValueOnce(
          Error('synthetic dispatch loss'),
        );
        vi.spyOn(route, 'abort').mockImplementationOnce(async () =>
          attempted.resolve(),
        );
      },
    );
    await click(owned, page, '#sign-in');
    await attempted.promise;
    try {
      await expect(owned.prepareForReturn()).resolves.toBeUndefined();
      expect(writes).toEqual([]);
    } finally {
      await stalled?.abort();
    }
  });

  it('retries creating the login CDP session after a transient failure', async () => {
    const { owned, page, context } = await open(
      loginHtml +
        writeResult +
        `<script>
      send.onclick = () => fetch('/api/auth/send_code', {method:'POST',body:'fixture'})
        .then(() => result.textContent = 'allowed', () => result.textContent = 'blocked');
    </script>`,
    );
    vi.spyOn(context, 'newCDPSession').mockRejectedValueOnce(
      Error('synthetic CDP failure'),
    );
    await expect(click(owned, page, '#send')).rejects.toThrow(
      'synthetic CDP failure',
    );
    expect(writes).toEqual([]);
    await click(owned, page, '#send');
    await outcome(page, 'allowed');
    expect(writes).toEqual([{ url: '/api/auth/send_code', bytes: 7 }]);
  });

  it('uses the exact RedNote-delegated HTTPS login API and denies a sibling account write', async () => {
    const site = 'https://www.rednote.com';
    const auth = 'https://edith.xiaohongshu.com';
    const { owned, page } = await open(
      loginHtml +
        writeResult +
        `<script>
      const call = path => fetch('${auth}' + path, {method:'POST',body:'fixture'})
        .then(async r => { await r.text(); result.textContent = 'allowed'; }, () => result.textContent = 'blocked');
      document.querySelector('#send').onclick = () => call('/api/sns/web/v1/login/send_code');
      document.querySelector('#sign-in').onclick = () => call('/api/sns/web/v1/login/social/bind_phone');
    </script>`,
      {
        authorizeUrl: (url) => [site, auth].includes(new URL(url).origin),
      },
      site,
    );
    await click(owned, page, '#send');
    await outcome(page, 'allowed');
    await click(owned, page, '#sign-in');
    await outcome(page, 'blocked');
    expect(writes).toEqual([
      { url: '/api/sns/web/v1/login/send_code', bytes: 7 },
    ]);
  });

  it('does not borrow credentials from an adjacent form in a login region', async () => {
    const { owned, page, approve } = await open(`
      <div role="dialog" aria-label="登录">
        <form method="post" action="/traditional">
          <input type="password" name="password">
          <button>Sign in</button>
        </form>
        <form method="post" action="/settings/save">
          <input name="nickname" value="fixture">
          <button id="settings">登录</button>
        </form>
      </div>
    `);
    await click(owned, page, '#settings');
    await expect.poll(() => approve.mock.calls.length).toBe(1);
    expect(writes).toEqual([]);
  });

  it('never attaches a new gesture to a POST stalled before the real input', async () => {
    const checking = signal();
    const release = signal();
    const { owned, page } = await open(
      loginHtml +
        writeResult +
        `<script>
      window.fire = () => fetch('/api/auth/login?background', {method:'POST',body:'fixture'})
        .then(() => result.textContent = 'allowed', () => result.textContent = 'blocked');
      document.querySelector('#sign-in').onclick = () => { result.textContent = 'clicked'; };
    </script>`,
      {
        authorizeUrl: async (url) => {
          if (url.endsWith('?background')) {
            checking.resolve();
            await release.promise;
          }
          return new URL(url).origin === origin;
        },
      },
    );
    await page.evaluate(() => {
      (window as unknown as { fire: () => void }).fire();
    });
    try {
      await checking.promise;
      await click(owned, page, '#sign-in');
      await outcome(page, 'clicked');
    } finally {
      release.resolve();
    }
    await outcome(page, 'blocked');
    expect(writes).toEqual([]);
  });

  it('revokes a POST awaiting final human authority and clears the window on return', async () => {
    const checked = signal();
    const release = signal();
    let checks = 0;
    const { owned, page } = await open(
      loginHtml +
        writeResult +
        `<script>
      window.fire = () => fetch('/api/auth/login', {method:'POST',body:'fixture'})
        .then(() => result.textContent = 'allowed', () => result.textContent = 'blocked');
      document.querySelector('#sign-in').onclick = () => {
        document.querySelector('[role=dialog]').remove();
        fire();
      };
    </script>`,
      {
        assertHuman: async () => {
          if (++checks === 3) {
            checked.resolve();
            await release.promise;
          }
        },
      },
    );
    await click(owned, page, '#sign-in');
    try {
      await checked.promise;
      await expect(owned.prepareForReturn()).resolves.toBeUndefined();
    } finally {
      release.resolve();
    }
    await outcome(page, 'blocked');
    expect(writes).toEqual([]);
  });

  it('keeps the handoff closed until an already sent POST settles', async () => {
    const { owned, page } = await open(
      loginHtml +
        writeResult +
        `<script>
      document.querySelector('#sign-in').onclick = async () => {
        document.querySelector('[role=dialog]').remove();
        result.textContent = await fetch('/api/auth/login', {method:'POST',body:'fixture'}).then(r => r.text());
      };
    </script>`,
    );
    holdLogin = true;
    await click(owned, page, '#sign-in');
    await expect.poll(() => writes.length).toBe(1);
    await expect(owned.prepareForReturn()).rejects.toThrow(
      'BROWSER_LOGIN_REQUIRED',
    );
    heldResponse?.();
    await outcome(page, 'ok');
    await expect
      .poll(async () =>
        owned.prepareForReturn().then(
          () => true,
          () => false,
        ),
      )
      .toBe(true);
  });

  it('expires an unused gesture while the human viewer is still attached', async () => {
    const { owned, page } = await open(
      loginHtml +
        writeResult +
        `<script>
      document.querySelector('#sign-in').onclick = () => { result.textContent = 'clicked'; };
      window.fire = () => fetch('/api/auth/login', {method:'POST',body:'fixture'})
        .then(() => result.textContent = 'allowed', () => result.textContent = 'blocked');
    </script>`,
    );
    await click(owned, page, '#sign-in');
    await outcome(page, 'clicked');
    await new Promise((resolve) => setTimeout(resolve, 4100));
    await page.evaluate(() =>
      (window as unknown as { fire: () => void }).fire(),
    );
    await outcome(page, 'blocked');
    expect(writes).toEqual([]);
  }, 10000);

  it('never follows a 307 with the credential body', async () => {
    const { owned, page } = await open(
      loginHtml +
        writeResult +
        `<script>
      document.querySelector('#sign-in').onclick = () => fetch('/api/auth/login?redirect', {method:'POST',body:'fixture'})
        .then(() => result.textContent = 'allowed', () => result.textContent = 'blocked');
    </script>`,
    );
    await click(owned, page, '#sign-in');
    await outcome(page, 'blocked');
    expect(writes).toEqual([{ url: '/api/auth/login?redirect', bytes: 7 }]);
  });

  it('checks the second hop before Chromium leaves the authentication origin', async () => {
    const { owned, page } = await open(
      loginHtml +
        writeResult +
        `<script>
      document.querySelector('#sign-in').onclick = () => fetch('/api/auth/login?chain', {method:'POST',body:'fixture'})
        .then(() => result.textContent = 'allowed', () => result.textContent = 'blocked');
    </script>`,
    );
    await click(owned, page, '#sign-in');
    await outcome(page, 'blocked');
    expect(writes).toEqual([{ url: '/api/auth/login?chain', bytes: 7 }]);
    expect(foreignRedirects).toBe(0);
  });

  it.each(['click', 'enter'])(
    'preserves a traditional login by %s, including private values and its authorized GET chain',
    async (gesture) => {
      const assertCurrent = vi.fn(async () => {});
      const authorizeUrl = vi.fn((url: string) => {
        const candidate = new URL(url);
        return candidate.origin === origin && !candidate.hash;
      });
      const { owned, page } = await open(
        '<form method="post" action="/traditional">' +
          '<input id="first" name="first" value="fixture">' +
          '<input type="password" name="password" value="fixture">' +
          '<textarea name="previous" hidden>archived-first-step</textarea>' +
          '<input type="hidden" name="method" value="sms">' +
          '<input type="hidden" name="action" value="signin">' +
          '<button>Continue</button></form>',
        { assertCurrent, authorizeUrl },
      );
      if (gesture === 'click') await click(owned, page, 'button');
      else {
        await click(owned, page, '#first');
        await owned.input({ type: 'key', key: 'Enter' });
      }
      await page.waitForURL(origin + '/done#/home');
      expect(writes).toEqual([
        {
          url: '/traditional',
          bytes:
            'first=fixture&password=fixture&previous=archived-first-step&method=sms&action=signin'
              .length,
        },
      ]);
      expect(authorizeUrl).toHaveBeenCalledWith(origin + '/confirm');
      expect(authorizeUrl).toHaveBeenCalledWith(origin + '/done');
      await expect(owned.prepareForReturn()).resolves.toBeUndefined();
      const result = await owned.observeText(2);
      expect(result.title).toBe('Welcome');
      expect(result.text).toContain('Signed in [private input]');
      expect(result.text).not.toContain('archived-first-step');
    },
  );
});
