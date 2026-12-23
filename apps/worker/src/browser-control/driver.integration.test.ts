import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BrowserProfileSchema } from '@allrice/contracts';
import {
  attachControlledContext,
  startBrowserControlDriver,
  type BrowserDriverOptions,
} from './driver.js';
import * as managedBrowser from '../managed-browser.js';
import { sidebarFrameSender } from './sidebar-socket.js';
import { browserProcessPresent } from './sidebar-recovery.js';
const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
let browser: Browser;
const origin = 'https://controlled.example.test';
const html = `<!doctype html><title>Synthetic site</title><form id="f" method="post" action="/submit"><input name="username" aria-label="username"><input name="password" type="password" aria-label="password"><button type="submit">Save</button></form>
<input type="file" aria-label="Upload"><a href="/download" download>Download</a><div id="result"></div>
<script>f.addEventListener('submit',async e=>{e.preventDefault();const r=await fetch('/submit',{method:'POST',body:new URLSearchParams(new FormData(f))});document.querySelector('#result').textContent=await r.text()})</script>`;
const hash = (b: Buffer) =>
  'sha256:' + createHash('sha256').update(b).digest('hex');
suite(
  'P21 real isolated Chromium DOM/request interception (synthetic origin, not production DNS)',
  () => {
    beforeAll(async () => {
      browser = await chromium.launch({
        executablePath:
          process.env.ALLRICE_MANAGED_BROWSER_EXECUTABLE ??
          (process.platform === 'darwin'
            ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
            : chromium.executablePath()),
        headless: true,
        chromiumSandbox: true,
      });
    }, 30000);
    afterAll(async () => {
      await browser?.close();
    });
    it('releases the node slot and the temporary Chromium files on idle', async () => {
      const root = await mkdtemp(join(tmpdir(), 'allrice-sidebar-node-test-'));
      function noop() {}
      let onClosed = noop;
      let pid: number | undefined;
      const stopped = new Promise<void>((resolve) => {
        onClosed = resolve;
      });
      vi.stubEnv('TMPDIR', root);
      vi.stubEnv('ALLRICE_BROWSER_NODE_LIMIT', '1');
      const options = {
        profileId: randomUUID(),
        profile: BrowserProfileSchema.parse({ version: 1, origins: [origin] }),
        live: true as const,
        idleTimeoutMs: 250,
        onIdle: noop,
        onClosed: () => onClosed(),
        onChromiumProcess: async (id: number) => {
          pid = id;
        },
        assertCurrent: async () => {},
        requestApproval: async () => ({ complete: async () => {} }),
        requestSent: noop,
        requestStarted: () => noop,
      };
      let driver:
        Awaited<ReturnType<typeof startBrowserControlDriver>> | undefined;
      try {
        const onStarting = vi.fn();
        const executable = vi
          .spyOn(chromium, 'executablePath')
          .mockReturnValue(join(root, 'missing-chromium'));
        try {
          await expect(
            startBrowserControlDriver({ ...options, onStarting }),
          ).rejects.toThrow('BROWSER_EXECUTABLE_MISSING');
          expect(onStarting).not.toHaveBeenCalled();
          expect(await readdir(root)).toEqual([]);
        } finally {
          executable.mockRestore();
        }
        driver = await startBrowserControlDriver(options);
        expect(pid).toBeDefined();
        expect(browserProcessPresent(-pid!)).toBe(true);
        await expect(startBrowserControlDriver(options)).rejects.toThrow(
          'BROWSER_NODE_CAPACITY',
        );
        await stopped;
        await driver.close();
        expect(await readdir(root)).toEqual([]);
        expect(browserProcessPresent(-pid!)).toBe(false);
        const reopened = await startBrowserControlDriver(options);
        await reopened.close();
        expect(await readdir(root)).toEqual([]);
      } finally {
        await driver?.close();
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
      }
    });
    it('reopens a live browser at capacity one after a non-live Chromium exits during failed teardown', async () => {
      vi.stubEnv('ALLRICE_BROWSER_NODE_LIMIT', '1');
      vi.stubEnv('ALLRICE_SIDEBAR_BROWSER_ENABLED', '1');
      vi.stubEnv(
        'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH',
        process.env.ALLRICE_MANAGED_BROWSER_EXECUTABLE ??
          (process.platform === 'darwin'
            ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
            : chromium.executablePath()),
      );
      const launch = vi.spyOn(chromium, 'launch');
      const openProxy = managedBrowser.startManagedBrowserPinnedProxy;
      const proxy = vi
        .spyOn(managedBrowser, 'startManagedBrowserPinnedProxy')
        .mockImplementationOnce(async (options) => {
          const opened = await openProxy(options);
          return {
            ...opened,
            async close() {
              await opened.close();
              throw Error('synthetic proxy teardown failure');
            },
          };
        });
      const options = {
        profileId: randomUUID(),
        profile: BrowserProfileSchema.parse({ version: 1, origins: [origin] }),
        live: true as const,
        assertCurrent: async () => {},
        requestApproval: async () => ({ complete: async () => {} }),
        requestSent: () => {},
        requestStarted: () => () => {},
      };
      let first:
        Awaited<ReturnType<typeof startBrowserControlDriver>> | undefined;
      let second: typeof first;
      try {
        const onClosed = vi.fn();
        first = await startBrowserControlDriver({
          ...options,
          live: undefined,
          onClosed,
        });
        const launched = launch.mock.results[0];
        if (launched?.type !== 'return') throw Error('Chromium launch missing');
        const instance: Browser = await launched.value;
        const admin = await instance.newBrowserCDPSession();
        const { processInfo } = await admin.send('SystemInfo.getProcessInfo');
        const group = processInfo.find(({ type }) => type === 'browser')!.id;
        await admin.detach();
        expect(browserProcessPresent(-group)).toBe(true);
        await expect(startBrowserControlDriver(options)).rejects.toThrow(
          'BROWSER_NODE_CAPACITY',
        );
        await expect(first.close()).rejects.toThrow('BROWSER_STOP_UNCONFIRMED');
        expect(browserProcessPresent(-group)).toBe(false);
        expect(onClosed).not.toHaveBeenCalled();
        second = await startBrowserControlDriver(options);
        await second.close();
      } finally {
        await first?.close().catch(() => {});
        await second?.close().catch(() => {});
        proxy.mockRestore();
        launch.mockRestore();
        vi.unstubAllEnvs();
      }
    });
    async function setup(
      overrides: Partial<BrowserDriverOptions> = {},
      document = html,
      owner = browser,
    ) {
      const context = await owner.newContext({
          acceptDownloads: true,
          serviceWorkers: 'block',
        }),
        requests: { method: string; path: string; body: Buffer }[] = [];
      await context.route('**/*', async (route) => {
        const request = route.request(),
          path = new URL(request.url()).pathname;
        requests.push({
          method: request.method(),
          path,
          body: Buffer.from(request.postDataBuffer() ?? Buffer.alloc(0)),
        });
        if (path === '/submit')
          await route.fulfill({
            status: 200,
            contentType: 'text/plain',
            body: 'saved:synthetic',
          });
        else if (path === '/download')
          await route.fulfill({
            status: 200,
            headers: {
              'content-type': 'application/octet-stream',
              'content-disposition': 'attachment; filename="synthetic.txt"',
            },
            body: 'synthetic-download',
          });
        else
          await route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: document,
          });
      });
      // Explicit test context injection covers renderer behavior, never the public pinned proxy.
      const driver = await attachControlledContext(
        context,
        {
          close: async () => {
            await context.close();
          },
        } as Browser,
        {
          profileId: randomUUID(),
          profile: BrowserProfileSchema.parse({
            version: 1,
            origins: [origin],
            allowHumanCredentials: true,
            allowDownloads: true,
            allowUploads: true,
          }),
          assertCurrent: async () => {},
          requestApproval: async () => ({ complete: async () => {} }),
          requestSent: () => {},
          requestStarted: () => () => {},
          ...overrides,
        },
        async () => {},
      );
      return { driver, context, requests };
    }
    it('streams from the action Page while observations remain text-only', async () => {
      const pinned = await chromium.launch({ chromiumSandbox: true });
      try {
        const { driver, context } = await setup(
          {},
          `
        <title>Synthetic stream</title><button id="change">Change</button>
        <article id="result">Before</article>
        <script>change.onclick=()=>{result.textContent='After';document.body.style.background='lightgray'}</script>
      `,
          pinned,
        );
        const screenshot = vi.spyOn(context.pages()[0]!, 'screenshot');
        const frames: Buffer[] = [];
        await driver.startScreencast(({ data }) => {
          if (frames.length < 200) frames.push(data);
        });
        await driver.perform({ type: 'navigate', url: origin }, null);
        const before = await driver.observeText(1);
        expect(before.text).toContain('Before');
        expect(before.screenshotObjectId).toBeNull();
        await expect.poll(() => frames.length).toBeGreaterThan(0);
        const frameCount = frames.length;
        expect([...frames[0]!.subarray(0, 2)]).toEqual([0xff, 0xd8]);
        await driver.perform({ type: 'click', elementId: 'e1' }, before);
        const after = await driver.observeText(1);
        expect(after.text).toContain('After');
        expect(screenshot).not.toHaveBeenCalled();
        await expect.poll(() => frames.length).toBeGreaterThan(frameCount);
        await driver.stopScreencast();
        const stoppedCount = frames.length;
        await context.pages()[0]!.evaluate(() => {
          document.body.style.background = 'white';
        });
        expect((await driver.observe(1)).screenshot.length).toBeGreaterThan(0);
        expect(screenshot).toHaveBeenCalledOnce();
        expect(frames).toHaveLength(stoppedCount);
      } finally {
        await pinned.close();
      }
    });

    it('joins a real login submission and observes only fresh redacted text after private IME input', async () => {
      const pinned = await chromium.launch({ chromiumSandbox: true });
      try {
        let human = false;
        let fence = 1;
        const { driver, context, requests } = await setup(
          {
            assertHuman: async () => {
              if (!human) throw Error('HUMAN_REQUIRED');
            },
            assertModelObservation: (requested) => {
              if (human || requested !== fence) throw Error('CONTROL_CHANGED');
            },
            requestApproval: async () => {
              throw Error('READ_ONLY');
            },
          },
          `<!doctype html><meta charset="utf-8"><title>Protected studies</title>
          <form action="/submit" method="post"><input name="username"><input name="password" type="password">
          <button type="submit">Sign in</button></form>`,
          pinned,
        );
        const page = context.pages()[0]!;
        const screenshot = vi.spyOn(page, 'screenshot');
        await driver.perform({ type: 'navigate', url: origin }, null);
        await expect(driver.observeText(fence)).rejects.toThrow(
          'BROWSER_LOGIN_REQUIRED',
        );
        human = true;
        fence++;
        await expect(driver.observeText(fence)).rejects.toThrow(
          'CONTROL_CHANGED',
        );
        await expect(driver.observe(fence)).rejects.toThrow(
          'BROWSER_LIVE_PNG_DISABLED',
        );
        const viewport = page.viewportSize()!;
        const click = async (selector: string) => {
          const box = (await page.locator(selector).boundingBox())!;
          await driver.input({
            type: 'click',
            x: (box.x + box.width / 2) / (viewport.width - 1),
            y: (box.y + box.height / 2) / (viewport.height - 1),
          });
        };
        await click('[name=username]');
        await driver.input({ type: 'composition', text: 'ni' });
        await driver.input({ type: 'composition', text: 'nihao' });
        await expect
          .poll(() => page.locator('[name=username]').inputValue())
          .toBe('nihao');
        await driver.input({ type: 'commit', text: '你好' });
        await driver.input({ type: 'text', text: ' AllRice' });
        expect(await page.locator('[name=username]').inputValue()).toBe(
          '你好 AllRice',
        );
        expect(
          await page.evaluate(
            () => (document.activeElement as HTMLInputElement).name,
          ),
        ).toBe('username');
        await click('[name=password]');
        await driver.input({ type: 'text', text: 'o' });
        await driver.input({ type: 'text', text: '.synthetic-secret-502x' });
        await driver.input({ type: 'key', key: 'Backspace' });
        expect(driver.siteOrigin()).toBe(origin);
        expect(driver.address()).toBe(origin);
        expect(await page.locator('[name=password]').inputValue()).toBe(
          'o.synthetic-secret-502',
        );
        await click('button');
        await page.waitForURL(origin + '/submit');
        const writes = requests.filter((request) => request.method === 'POST');
        expect(writes).toHaveLength(1);
        expect(
          new URLSearchParams(writes[0]!.body.toString()).get('username'),
        ).toBe('你好 AllRice');
        await page.evaluate(() => {
          document.body.textContent += ' · o.synthetic-secret-502';
          document.title = ' '.repeat(198) + 'o.synthetic-secret-502';
          history.replaceState(null, '', '/private/o.synthetic-secret-502');
        });
        human = false;
        fence++;
        await expect(driver.observeText(fence - 1)).rejects.toThrow(
          'CONTROL_CHANGED',
        );
        const fresh = await driver.observeText(fence);
        expect(fresh.text).toContain('saved:synthetic');
        expect(fresh.url).toBe(origin);
        expect(fresh.title).not.toContain('o.');
        expect(JSON.stringify(fresh)).not.toContain('o.synthetic-secret-502');
        expect(fresh.screenshotObjectId).toBeNull();
        expect(screenshot).not.toHaveBeenCalled();
        await driver.close();
      } finally {
        await pinned.close();
      }
    });

    it('keeps long private edits redacted and refuses a truly oversized return', async () => {
      let human = true;
      const { driver, context } = await setup(
        {
          assertHuman: async () => {
            if (!human) throw Error('HUMAN_REQUIRED');
          },
          assertModelObservation: () => {
            if (human) throw Error('CONTROL_CHANGED');
          },
        },
        '<meta charset="utf-8"><title>Public article</title><input id="typed" value=" · preset"><input id="pasted"><output></output>',
      );
      try {
        const page = context.pages()[0]!;
        await driver.perform({ type: 'navigate', url: origin }, null);
        const field = page.locator('#typed');
        await field.focus();
        await field.evaluate((node) =>
          (node as HTMLInputElement).setSelectionRange(0, 0),
        );
        const typed = 'draft text with private details '.repeat(5);
        const typedValue = typed + ' · preset';
        const pasted = 'private pasted data '.repeat(8);
        for (const character of typed)
          await driver.input({ type: 'text', text: character });
        await driver.input({ type: 'key', key: 'Tab' });
        await driver.input({ type: 'text', text: pasted });
        expect(await field.inputValue()).toBe(typedValue);
        expect(await page.locator('#pasted').inputValue()).toBe(pasted);
        await page.locator('output').evaluate(
          (output, values) => {
            output.textContent = 'Published result · ' + values.join(' · ');
          },
          [typedValue, pasted],
        );
        await expect(driver.prepareForReturn()).resolves.toBeUndefined();
        human = false;
        const observation = await driver.observeText(2);
        expect(observation.text).toContain('Published result');
        expect(observation.text).not.toContain(typed);
        expect(observation.text).not.toContain(pasted);

        human = true;
        for (let chunk = 0; chunk < 9; chunk++)
          await driver.input({ type: 'text', text: 'z'.repeat(512) });
        await expect(driver.prepareForReturn()).rejects.toThrow(
          'BROWSER_PRIVATE_INPUT_LIMIT',
        );
        expect(page.isClosed()).toBe(false);
      } finally {
        await driver.close();
      }
    }, 30000);

    it('redacts earlier values that the page retains after equal and longer rewrites', async () => {
      let human = true;
      const { driver, context } = await setup(
        {
          assertHuman: async () => {
            if (!human) throw Error('HUMAN_REQUIRED');
          },
          assertModelObservation: () => {
            if (human) throw Error('CONTROL_CHANGED');
          },
        },
        '<title>Public article</title><input><output>Search history </output>',
      );
      try {
        const page = context.pages()[0]!;
        await driver.perform({ type: 'navigate', url: origin }, null);
        const field = page.locator('input');
        await field.focus();
        await field.evaluate((node) => {
          const field = node as HTMLInputElement;
          field.addEventListener('input', () => {
            if (field.value.length >= 8)
              document.querySelector('output')!.append(field.value + ' ');
          });
        });
        await driver.input({ type: 'text', text: 'case-741' });
        await driver.input({ type: 'key', key: 'Backspace' });
        await driver.input({ type: 'text', text: '2' });
        await driver.input({ type: 'key', key: 'Backspace' });
        await driver.input({ type: 'text', text: '3-extended' });
        const values = ['case-741', 'case-742', 'case-743-extended'];
        const rendered = await page.locator('output').textContent();
        for (const value of values) expect(rendered).toContain(value);
        await driver.prepareForReturn();
        human = false;
        const fresh = await driver.observeText(2);
        expect(fresh.text).toContain('Search history');
        for (const value of values) expect(fresh.text).not.toContain(value);
      } finally {
        await driver.close();
      }
    });

    it.each(['reject', 'close-before-late-approval'] as const)(
      'actual Chromium form navigation retains ownership and sends zero writes on %s',
      async (outcome) => {
        let entered!: () => void, release!: () => void;
        const waiting = new Promise<void>((r) => {
          entered = r;
        });
        const approval = new Promise<void>((r) => {
          release = r;
        });
        const completions: boolean[] = [];
        let sent = 0;
        const f = await setup(
          {
            requestSent: () => {
              sent++;
            },
            requestApproval: async () => {
              entered();
              await approval;
              if (outcome === 'reject') throw Error('APPROVAL_REJECTED');
              return {
                complete: async (confirmed) => {
                  completions.push(confirmed);
                },
              };
            },
          },
          '<!doctype html><title>Form</title><form method="post" action="/submit"><button>Submit</button></form>',
        );
        let returned = false;
        let clicking: Promise<unknown> | undefined;
        try {
          await f.driver.perform({ type: 'navigate', url: origin + '/' }, null);
          const { observation } = await f.driver.observe(1);
          clicking = f.driver
            .perform(
              { type: 'click', elementId: observation.elements[0]!.id },
              observation,
            )
            .finally(() => {
              returned = true;
            });
          void clicking.catch(() => undefined);
          await waiting;
          expect(returned).toBe(false);
          expect(f.requests.filter((r) => r.method === 'POST')).toEqual([]);
          if (outcome === 'close-before-late-approval') await f.driver.close();
          release();
          await clicking.catch(() => undefined);
          if (outcome === 'close-before-late-approval') {
            for (let i = 0; i < 40 && !completions.length; i++) await delay(25);
            expect(completions).toEqual([false]);
          }
          expect(sent).toBe(0);
          expect(f.requests.filter((r) => r.method === 'POST')).toEqual([]);
        } finally {
          release();
          await f.driver.close();
          await clicking?.catch(() => undefined);
        }
      },
      15000,
    );
    it('real fill/click cannot send form POST until exact request approval; passwords never appear in observation', async () => {
      let allow!: () => void;
      const pending = new Promise<void>((r) => {
          allow = r;
        }),
        effects: unknown[] = [];
      let finished = false;
      const f = await setup({
        requestApproval: async (effect) => {
          effects.push(effect);
          await pending;
          return {
            complete: async (confirmed) => {
              finished = confirmed;
            },
          };
        },
      });
      try {
        await f.driver.perform({ type: 'navigate', url: origin + '/' }, null);
        let o = (await f.driver.observe(1)).observation;
        const password = o.elements.find((e) => e.sensitive)!;
        await expect(
          f.driver.perform(
            { type: 'fill', elementId: password.id, value: 'forbidden' },
            o,
          ),
        ).rejects.toThrow('BROWSER_SENSITIVE_INPUT_DENIED');
        const bytes = Buffer.from('SyntheticPrivateValue');
        await f.driver.perform(
          {
            type: 'sensitive_fill',
            elementId: password.id,
            inputId: randomUUID(),
          },
          o,
          bytes,
        );
        expect(bytes.every((v) => v === 0)).toBe(true);
        o = (await f.driver.observe(1)).observation;
        expect(JSON.stringify(o)).not.toContain('SyntheticPrivateValue');
        await f.driver.perform(
          {
            type: 'click',
            elementId: o.elements.find((e) => e.tag === 'button')!.id,
          },
          o,
        );
        for (let i = 0; i < 40 && !effects.length; i++) await delay(25);
        expect(effects).toHaveLength(1);
        expect(f.requests.some((r) => r.method === 'POST')).toBe(false);
        expect(effects[0]).toMatchObject({
          url: origin + '/submit',
          method: 'POST',
          urlDigest: hash(Buffer.from(origin + '/submit')),
          bodyDigest: hash(
            Buffer.from('username=&password=SyntheticPrivateValue'),
          ),
          bodyBytes: Buffer.byteLength(
            'username=&password=SyntheticPrivateValue',
          ),
        });
        expect(JSON.stringify(effects)).not.toContain('SyntheticPrivateValue');
        allow();
        for (let i = 0; i < 80 && !finished; i++) await delay(25);
        expect(finished).toBe(true);
        expect(f.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
        expect(f.requests.find((r) => r.method === 'POST')!.body).toEqual(
          Buffer.from('username=&password=SyntheticPrivateValue'),
        );
        expect((await f.driver.observe(1)).observation.text).toContain(
          'saved:synthetic',
        );
      } finally {
        allow();
        await f.driver.close();
      }
    }, 30000);
    it('changed DOM/link, stale observation and different profile elements never execute', async () => {
      const f = await setup();
      try {
        await f.driver.perform({ type: 'navigate', url: origin + '/' }, null);
        const o = (await f.driver.observe(1)).observation;
        const link = o.elements.find((e) => e.tag === 'a')!;
        await f.context
          .pages()[0]!
          .evaluate(() =>
            document.querySelector('a')!.setAttribute('href', '/changed'),
          );
        await expect(
          f.driver.perform({ type: 'click', elementId: link.id }, o),
        ).rejects.toThrow('BROWSER_PAGE_CHANGED');
        await expect(
          f.driver.perform(
            { type: 'click', elementId: link.id },
            { ...o, id: randomUUID() },
          ),
        ).rejects.toThrow('BROWSER_OBSERVATION_STALE');
        expect(f.requests.filter((r) => r.path === '/changed')).toHaveLength(0);
      } finally {
        await f.driver.close();
      }
    }, 30000);
    it('cross-origin subresource and navigation are blocked; revocation denies next request/input', async () => {
      let revoked = false;
      const f = await setup({
        assertCurrent: async () => {
          if (revoked) throw Error('REVOKED');
        },
      });
      try {
        await f.driver.perform({ type: 'navigate', url: origin + '/' }, null);
        const response = await f.context.pages()[0]!.evaluate(async () => {
          try {
            await fetch('https://other.example.test/exfil');
            return 'sent';
          } catch {
            return 'blocked';
          }
        });
        expect(response).toBe('blocked');
        expect(f.requests.some((r) => r.path === '/exfil')).toBe(false);
        await expect(
          f.driver.perform(
            { type: 'navigate', url: 'https://other.example.test/' },
            null,
          ),
        ).rejects.toThrow('BROWSER_ORIGIN_DENIED');
        const o = (await f.driver.observe(1)).observation;
        revoked = true;
        await expect(
          f.driver.perform(
            {
              type: 'click',
              elementId: o.elements.find((e) => e.tag === 'button')!.id,
            },
            o,
          ),
        ).rejects.toThrow('REVOKED');
      } finally {
        await f.driver.close();
      }
    }, 30000);
    it('real file input upload uses bounded checked bytes, never a model-supplied local path', async () => {
      const f = await setup();
      try {
        await f.driver.perform({ type: 'navigate', url: origin + '/' }, null);
        const o = (await f.driver.observe(1)).observation;
        const bytes = Buffer.from('synthetic-upload'),
          file = o.elements.find((e) => e.inputType === 'file')!;
        await f.driver.perform(
          {
            type: 'upload',
            elementId: file.id,
            objectId: randomUUID(),
            checksum: hash(bytes),
            fileName: 'fixture.txt',
          },
          o,
          bytes,
        );
        expect(
          await f.context
            .pages()[0]!
            .locator('input[type=file]')
            .evaluate((el) => (el as HTMLInputElement).files?.[0]?.name),
        ).toBe('fixture.txt');
        // Downloads require the actual HTTPS transport: covered by driver.production.integration.
      } finally {
        await f.driver.close();
      }
    }, 30000);
  },
);

it('drops superseded JPEGs under backpressure and discards the pending frame on revoke', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  let valid = true;
  const sent: Buffer[] = [];
  const peer = {
    readyState: 1,
    bufferedAmount: 7,
    send: (packet: Buffer) => {
      sent.push(packet);
    },
  };
  const flow = sidebarFrameSender(peer, 3, () => valid);
  const frame = (id: number) => ({
    data: Buffer.from([0xff, 0xd8, id]),
    timestamp: id,
    viewportWidth: 1,
    viewportHeight: 1,
  });
  try {
    flow.offer(frame(1));
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(0);
    for (const id of [2, 3, 4]) flow.offer(frame(id));
    peer.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(60);
    expect(sent).toEqual([Buffer.from([0, 0, 0, 3, 0xff, 0xd8, 4])]);
    flow.offer(frame(5));
    valid = false;
    await vi.advanceTimersByTimeAsync(60);
    expect(sent).toHaveLength(1);
  } finally {
    flow.close();
    vi.useRealTimers();
  }
});
