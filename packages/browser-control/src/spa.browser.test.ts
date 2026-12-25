import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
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
          let bytes = 0;
          request.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
          });
          request.on('end', () => {
            writes.push({ url, bytes });
            if (url === '/api/auth/login?redirect') {
              response.writeHead(307, { Location: foreign + '/leak' });
              response.end();
            } else if (url === '/traditional') {
              response.writeHead(303, { Location: '/done' });
              response.end();
            } else if (holdLogin) {
              heldResponse = () => response.end('ok');
            } else response.end('ok');
          });
          return;
        }
        if (url.startsWith('/resource?')) {
          reads++;
          response.end('ok');
        } else {
          response.writeHead(200, headers);
          response.end(
            url === '/done'
              ? '<title>Welcome</title>Signed in'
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
        '--host-resolver-rules=MAP login.example.test 127.0.0.1, MAP foreign.example.net 127.0.0.1, MAP * ~NOTFOUND',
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
  ) {
    html = document;
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      serviceWorkers: 'block',
      viewport: { width: 1000, height: 700 },
    });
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
      await owned.perform({ type: 'navigate', url: origin + '/' }, null);
      const page = context.pages()[0]!;
      return { owned, page, approve };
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

  it('preserves exact HTTPS form login and its authorized 303 GET', async () => {
    const assertCurrent = vi.fn(async () => {});
    const authorizeUrl = vi.fn((url: string) => new URL(url).origin === origin);
    const { owned, page } = await open(
      '<form method="post" action="/traditional"><input type="password" name="password" value="fixture"><button>Sign in</button></form>',
      { assertCurrent, authorizeUrl },
    );
    await click(owned, page, 'button');
    await page.waitForURL(origin + '/done');
    expect(writes).toEqual([
      { url: '/traditional', bytes: 'password=fixture'.length },
    ]);
    expect(authorizeUrl).toHaveBeenCalledWith(origin + '/done');
    expect((await owned.observeText(2)).title).toBe('Welcome');
  });
});
