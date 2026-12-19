import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './esbuild-browser-fixture';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertCausalSampling,
  assertToolFaviconOutcome,
} from './employee-panels-causal-proof';
import {
  causalJournal,
  observeCausalPage,
} from './employee-panels-causal-network';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;
const sha = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');

async function checkDomRestoration(page: Page, script: string) {
  await page.setContent(
    '<!doctype html><style>.surface-proof{--dsw-corner-shape:round}</style><body></body>',
  );
  await page.addScriptTag({ content: script });
  return page.evaluate(() => {
    const checks: { name: string; passed: boolean; evidence: unknown }[] = [];
    const assertDom = (condition: boolean, message: string) => {
      if (!condition) throw Error(message);
    };
    const fixture = (raw: string | null, nonce: string) => {
      const app = document.createElement('div'),
        surface = document.createElement('div'),
        panel = document.createElement('section'),
        next = document.createComment('owned-order-control');
      surface.className = 'surface-proof';
      if (raw !== null) surface.setAttribute('style', raw);
      panel.setAttribute('aria-label', 'Rice · 能力');
      panel.style.cssText = 'width:20px;height:20px';
      surface.append(panel);
      app.append(surface);
      document.body.replaceChildren(app, next);
      const helper = window.__allricePanelsCausalDomFactory!();
      helper.attach(nonce);
      return { app, surface, next, helper };
    };
    let active = '';
    try {
      for (const [kind, raw] of [
        ['absent', null],
        ['empty', ''],
        [
          'important',
          'color:rgb(4,5,6); --dsw-corner-shape: round !important; padding : 0px; ',
        ],
      ] as const)
        for (const path of ['N-final', 'cleanup'] as const) {
          active = kind + '-' + path;
          const { app, surface, next, helper } = fixture(raw, active);
          helper.corner(true);
          if (path === 'N-final') {
            helper.corner(false);
            assertDom(
              surface.hasAttribute('style') === (raw !== null) &&
                surface.getAttribute('style') === raw,
              'N-final did not restore the exact attribute',
            );
          }
          const result = helper.restore();
          assertDom(
            result.restored &&
              surface.hasAttribute('style') === (raw !== null) &&
              surface.getAttribute('style') === raw &&
              app.parentNode === document.body &&
              app.nextSibling === next &&
              !document.querySelector('[data-allrice-causal-container]'),
            'Cleanup did not restore exact style/DOM order',
          );
          if (kind === 'important')
            assertDom(
              surface.style.getPropertyPriority('--dsw-corner-shape') ===
                'important',
              'Important priority was lost',
            );
          checks.push({ name: active, passed: true, evidence: result });
        }
      for (const revert of [false, true]) {
        active = revert
          ? 'external-style-ABA-refusal'
          : 'external-style-refusal';
        const { surface, helper } = fixture(null, active);
        helper.corner(true);
        const ownedStyle = surface.getAttribute('style');
        surface.setAttribute('style', 'color: rgb(30,40,50)');
        if (revert) surface.setAttribute('style', ownedStyle!);
        const externalStyle = surface.getAttribute('style');
        let rejection: string | undefined;
        try {
          helper.corner(false);
        } catch (error) {
          rejection = String(error);
        }
        const result = helper.restore();
        assertDom(
          rejection ===
            'Error: External surface style change; refuse overwriting it' &&
            'refusal' in result &&
            result.refusal ===
              'External surface style change; refuse overwriting it' &&
            'externalStyleChanges' in result &&
            result.externalStyleChanges.length >= (revert ? 2 : 1) &&
            !result.restored &&
            surface.getAttribute('style') === externalStyle &&
            !!document.querySelector('[data-allrice-causal-container]'),
          'External style change was overwritten or accepted',
        );
        checks.push({ name: active, passed: true, evidence: result });
      }
      active = 'surface-replacement-refusal';
      const { surface, helper } = fixture('', active);
      helper.corner(true);
      const originalStyle = surface.getAttribute('style');
      const replacement = surface.cloneNode(true) as HTMLElement;
      replacement.setAttribute('style', 'color: rgb(50,40,30)');
      surface.replaceWith(replacement);
      const result = helper.restore();
      assertDom(
        !result.restored &&
          'refusal' in result &&
          result.refusal === 'Wrapper or AllRice surface identity changed' &&
          surface.getAttribute('style') === originalStyle &&
          replacement.getAttribute('style') === 'color: rgb(50,40,30)' &&
          !!document.querySelector('[data-allrice-causal-container]'),
        'A replaced surface was mutated or accepted',
      );
      checks.push({ name: active, passed: true, evidence: result });
    } catch (error) {
      checks.push({ name: active, passed: false, evidence: String(error) });
    }
    return {
      actualBrowserDom: true,
      syntheticDomFixture: true,
      productAcceptance: false,
      expectedChecks: 9,
      checks,
      valid: checks.length === 9 && checks.every((check) => check.passed),
    };
  });
}

// Exercise hit testing on a controlled DOM in Chromium.
async function checkSamplingDom(page: Page, script: string) {
  await page.setContent(
    '<!doctype html><style>html,body{margin:0}</style><body></body>',
  );
  await page.addScriptTag({ content: script });
  const checks = [];
  for (const kind of [
    'clear',
    'native-control',
    'foreign-control',
    'opaque-control',
    'interior-overlay',
    'subject-in-strip',
    'duplicate-control',
    'short-control',
    'subject-sibling-center',
    'subject-sibling-corner',
    'svg-blank-ancestor',
    'svg-painted-ancestor',
  ]) {
    const value = await page.evaluate((kind) => {
      document.body.innerHTML =
        '<div id="frame" style="position:relative;width:200px;height:160px"><div data-rightbar-col style="position:absolute;left:80px;top:0;width:120px;height:160px;box-sizing:border-box;border-left:1px solid transparent;padding-top:12px"><div><section aria-label="Rice · 能力" style="height:148px;position:relative"><i id="subject" class="diagnostic-subject" style="position:absolute;left:12px;top:12px;width:16px;height:16px;border-radius:8px;background:red"></i></section></div></div><div data-side="rightbar" style="position:absolute;left:80px;top:0;bottom:0;width:8px;margin-left:-4px;cursor:col-resize;z-index:11"></div></div>';
      const control = document.querySelector<HTMLElement>(
        '[data-side="rightbar"]',
      )!;
      if (kind === 'clear') {
        control.remove();
        document
          .querySelector('[data-rightbar-col]')!
          .removeAttribute('data-rightbar-col');
      }
      if (kind === 'foreign-control') {
        const foreign = control.cloneNode() as HTMLElement;
        foreign.removeAttribute('data-side');
        foreign.style.zIndex = '12';
        control.parentElement!.append(foreign);
      }
      if (kind === 'opaque-control') control.style.backgroundColor = 'red';
      if (kind === 'interior-overlay') {
        const overlay = document.createElement('div');
        overlay.style.cssText =
          'position:absolute;left:84px;top:12px;width:116px;height:148px;z-index:12';
        control.parentElement!.append(overlay);
      }
      if (kind === 'subject-in-strip')
        document.getElementById('subject')!.style.left = '0';
      if (kind === 'duplicate-control')
        control.parentElement!.append(control.cloneNode());
      if (kind === 'short-control') control.style.bottom = '50px';
      if (
        kind === 'subject-sibling-center' ||
        kind === 'subject-sibling-corner'
      ) {
        const subject = document.getElementById('subject')!;
        const overlay = document.createElement('div');
        overlay.id = 'same-section-overlay';
        overlay.style.cssText =
          'position:absolute;width:2px;height:2px;z-index:12;background:red;' +
          (kind === 'subject-sibling-center'
            ? 'left:19px;top:19px'
            : 'left:12px;top:12px');
        subject.parentElement!.append(overlay);
      }
      if (kind === 'svg-blank-ancestor' || kind === 'svg-painted-ancestor') {
        const subject = document.getElementById('subject')!;
        subject.parentElement!.innerHTML =
          '<svg style="position:absolute;left:12px;top:12px;width:16px;height:16px" viewBox="0 0 16 16"><path id="subject" class="diagnostic-subject" d="M1 1L15 15" fill="none" stroke="black"' +
          (kind === 'svg-painted-ancestor'
            ? ' style="pointer-events:none"'
            : '') +
          ' /></svg>';
      }
      return window.__allricePanelsCausalDomFactory!().snapshot();
    }, kind);
    let rejection: string | undefined;
    try {
      assertCausalSampling(value);
    } catch (error) {
      rejection = String(error);
    }
    const subjectId = value.nodes.find(
      (node) => node.className === 'diagnostic-subject',
    )?.identity;
    const subject = value.sampling.subjects.find(
      (entry) => entry.identity === subjectId,
    );
    const sibling =
      kind === 'subject-sibling-center' || kind === 'subject-sibling-corner';
    const covered = subject?.hits[kind === 'subject-sibling-center' ? 4 : 0];
    const validSvgBlank = subject?.hits.some(
      (hit) =>
        hit.relation === 'ancestor' &&
        hit.blank?.kind === 'svg-blank' &&
        hit.element?.tag === 'svg',
    );
    checks.push({
      kind,
      passed: sibling
        ? !!rejection?.includes('subject hit') &&
          covered?.rootContains === true &&
          covered.relation === 'unrelated' &&
          covered.element?.attributes.id === 'same-section-overlay'
        : kind === 'svg-blank-ancestor'
          ? !rejection && validSvgBlank === true
          : ['clear', 'native-control'].includes(kind)
            ? !rejection && (kind !== 'native-control' || !value.unclipped)
            : !!rejection,
      rejection,
      snapshot: value,
    });
  }
  return {
    actualBrowserDom: true,
    syntheticDomFixture: true,
    productAcceptance: false,
    expectedChecks: 12,
    checks,
    valid: checks.length === 12 && checks.every((check) => check.passed),
  };
}

suite('diagnostic-only panels causal probes; no acceptance claim', () => {
  let browser: Browser, artifacts: string;
  beforeAll(async () => {
    const parent = resolve(
      process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR ??
        join(tmpdir(), 'allrice-composition-evidence'),
    );
    await mkdir(parent, { recursive: true });
    artifacts = await mkdtemp(join(parent, 'employee-panels-causal-'));
    browser = await chromium.launch({
      headless: true,
      // The favicon control requires Chromium's unified headless browser.
      ...(process.env.ALLRICE_BROWSER_EXECUTABLE
        ? { executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE }
        : { channel: 'chromium' }),
    });
    await writeFile(
      join(artifacts, 'identity.json'),
      JSON.stringify(
        {
          diagnosticOnly: true,
          acceptanceSatisfied: false,
          cases: 2,
          expectedActualDomChecks: 9,
          expectedSamplingDomChecks: 12,
          expectedBCompletePhases: ['OFF', 'ON'],
          browser: browser.version(),
          node: process.version,
          productSha256: sha(
            await readFile(new URL('../dist/client.js', import.meta.url)),
          ),
        },
        null,
        2,
      ),
    );
  });
  afterAll(async () => {
    await browser?.close();
  });

  it('checks DOM restoration and hit sampling on synthetic fixtures', async () => {
    const out = join(artifacts, 'dom');
    await mkdir(out);
    const dom = await build({
      entryPoints: [
        fileURLToPath(
          new URL('./employee-panels-causal-dom.ts', import.meta.url),
        ),
      ],
      bundle: true,
      write: false,
      format: 'iife',
      globalName: 'AllriceCausalDom',
      platform: 'browser',
    });
    const script =
      dom.outputFiles[0]!.text +
      '\nwindow.__allricePanelsCausalDomFactory=AllriceCausalDom.createPanelsCausalDom;';
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const journal = causalJournal();
      const observer = await observeCausalPage(
        page,
        'dom-restoration',
        journal,
      );
      try {
        const restoration = await checkDomRestoration(page, script);
        const sampling = await checkSamplingDom(page, script);
        await Promise.all([
          writeFile(
            join(out, 'dom-restoration-checks.json'),
            JSON.stringify(restoration, null, 2),
          ),
          writeFile(
            join(out, 'sampling-dom-checks.json'),
            JSON.stringify(sampling, null, 2),
          ),
        ]);
        expect(restoration.valid).toBe(true);
        expect(sampling.valid).toBe(true);
        await observer.flush();
        observer.assertClean();
      } finally {
        await observer.close();
      }
    } finally {
      await context.close();
    }
  }, 180_000);

  it('B: proves route OFF/ON favicon order using only the same local HTTP entities', async () => {
    const out = join(artifacts, 'b');
    await mkdir(out);
    const journal = causalJournal(),
      results: unknown[] = [],
      contexts: BrowserContext[] = [];
    const icon = await readFile(
      new URL('../../../apps/web/public/favicon.ico', import.meta.url),
    );
    const html =
      '<!doctype html><html><head><title>Tool-only route probe</title><link rel="icon" href="/favicon.ico" type="image/x-icon"></head><body>Not panel acceptance.</body></html>';
    let active: 'OFF' | 'ON' = 'OFF',
      valid = false;
    const failures: unknown[] = [];
    const hits: {
      mode: string;
      path: string;
      method: string;
      status: number;
      sha256: string;
    }[] = [];
    const unknown: unknown[] = [];
    const server = createServer((request, response) => {
      const path = request.url,
        provided =
          request.method === 'GET' && (path === '/' || path === '/favicon.ico');
      const body = path === '/favicon.ico' ? icon : Buffer.from(html),
        status = provided ? 200 : 404;
      const record = {
        mode: active,
        path: path ?? '',
        method: request.method ?? '',
        status,
        sha256: sha(body),
      };
      hits.push(record);
      journal.record('server', 'request', record);
      if (!provided) unknown.push(record);
      response.writeHead(status, {
        'Content-Type':
          path === '/favicon.ico' ? 'image/x-icon' : 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      response.on('finish', () => journal.record('server', 'finish', record));
      response.end(body);
    });
    server.on('error', (error) => {
      unknown.push(String(error));
      journal.record('server', 'error', String(error));
    });
    server.on('clientError', (error, socket) => {
      unknown.push(String(error));
      journal.record('server', 'clientError', String(error));
      socket.destroy();
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string')
        throw Error('Missing owned loopback HTTP address');
      const origin = `http://127.0.0.1:${address.port}`;
      for (const mode of ['OFF', 'ON'] as const) {
        active = mode;
        const context = await browser.newContext({
          viewport: { width: 1440, height: 1000 },
          deviceScaleFactor: 1,
          reducedMotion: 'reduce',
          timezoneId: 'UTC',
        });
        contexts.push(context);
        const page = await context.newPage();
        page.setDefaultTimeout(15_000);
        const trace = await observeCausalPage(page, mode, journal),
          routes: string[] = [];
        if (mode === 'ON')
          await page.route(origin + '/**', async (route) => {
            routes.push(route.request().url());
            journal.record(mode, 'route-entry', {
              url: route.request().url(),
              method: route.request().method(),
            });
            await route.continue();
            journal.record(mode, 'route-continued', {
              url: route.request().url(),
            });
          });
        await Promise.all([
          trace.terminal(origin + '/favicon.ico'),
          page.goto(origin),
        ]);
        await trace.flush();
        await trace.close();
        await context.close();
        const requests = [...trace.requests.values()];
        const found = requests.filter(
          (request) => request.url === origin + '/favicon.ico',
        );
        const outcome = {
          mode,
          starts: found.length,
          method: found[0]?.method ?? '',
          status: found[0]?.status,
          finished: found[0]?.finished,
          failure: found[0]?.failure,
          canceled: found[0]?.canceled,
          routeEntries: routes.filter((url) => url === origin + '/favicon.ico')
            .length,
          serverHits: hits.filter(
            (hit) => hit.mode === mode && hit.path === '/favicon.ico',
          ).length,
          unknownErrors: unknown.length + trace.errors.length,
        };
        results.push({
          ...outcome,
          requests,
          routeEntriesRaw: routes,
          publicErrors: trace.errors,
          cdpFailures: trace.cdpFailures,
        });
        assertToolFaviconOutcome(outcome);
        if (mode === 'OFF') expect(trace.cdpFailures).toEqual([]);
        else {
          expect(trace.cdpFailures).toHaveLength(1);
          expect(trace.cdpFailures[0]).toMatchObject({
            requestId: found[0]!.id,
            errorText: 'net::ERR_ABORTED',
            canceled: true,
          });
        }
        expect(requests.map((request) => request.url).sort()).toEqual(
          [origin + '/', origin + '/favicon.ico'].sort(),
        );
        expect(requests.every((request) => request.method === 'GET')).toBe(
          true,
        );
        const document = requests.find(
          (request) => request.url === origin + '/',
        );
        expect(document?.status).toBe(200);
        expect(document?.finished).toBe(true);
        expect(document?.failure).toBeUndefined();
        expect(routes).toEqual(mode === 'ON' ? [origin + '/'] : []);
        expect(
          hits.filter((hit) => hit.mode === mode && hit.path === '/'),
        ).toEqual([
          { mode, path: '/', method: 'GET', status: 200, sha256: sha(html) },
        ]);
      }
      expect(
        hits.map((hit) => hit.sha256).filter((value) => value === sha(icon)),
      ).toHaveLength(1);
      valid = true;
    } catch (error) {
      failures.push(error);
      journal.record('experiment', 'failure', {
        message: String(error),
        stack: error instanceof Error ? error.stack : null,
      });
    } finally {
      try {
        try {
          for (const context of contexts) await context.close();
        } finally {
          server.closeAllConnections();
          if (server.listening)
            await new Promise<void>((resolve, reject) =>
              server.close((error) => (error ? reject(error) : resolve())),
            );
        }
      } catch (error) {
        valid = false;
        failures.push(error);
        journal.record('cleanup', 'failure', String(error));
      } finally {
        if (unknown.length) {
          valid = false;
          failures.push(new Error('Unknown owned HTTP fixture errors remain'));
        }
        await writeFile(
          join(out, 'result.json'),
          JSON.stringify(
            {
              diagnosticOnly: true,
              acceptanceSatisfied: false,
              valid,
              phases: results,
              hits,
              unknown,
              htmlSha256: sha(html),
              iconSha256: sha(icon),
              events: journal.events,
            },
            null,
            2,
          ),
        );
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, 'Tool experiment/cleanup failed');
  }, 180_000);
});
