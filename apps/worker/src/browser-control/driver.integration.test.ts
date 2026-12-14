import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BrowserProfileSchema } from '@allrice/contracts';
import {
  attachControlledContext,
  type BrowserDriverOptions,
} from './driver.js';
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
