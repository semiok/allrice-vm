/** Real Chrome, synthetic HTTP only. No DB, auth, Dev, device or model. */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  Browser,
  Locator,
  Page,
} from '../../../worker/node_modules/playwright-core/index.js';
import { themeScript } from '../../lib/theme/theme-script';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

type View = 'commands' | 'mcp';
type Theme = 'light' | 'dark';
type Reading = { text: string; ratio: number; need: number; dark: boolean };

// Where each view lives: the theme runtime picks the default by path.
const paths: Record<View, string> = {
  commands: '/chatflow',
  mcp: '/chatflow',
};

// Current local-command and MCP cards share one stylesheet.
suite('local command and MCP cards read in both themes', () => {
  let browser: Browser, server: Server, origin: string;
  beforeAll(async () => {
    const { build } =
      await import('../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture');
    const result = await build({
      entryPoints: ['apps/web/test/local-command-theme-page.tsx'],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      write: false,
      outdir: '/fixture',
      jsx: 'automatic',
      loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
      define: {
        'process.env.NODE_ENV': '"development"',
        'process.env': '{}',
      },
    });
    type Output = { path: string; contents: Uint8Array };
    const output = (extension: string) =>
      (result.outputFiles as Output[]).find((file) =>
        file.path.endsWith(extension),
      )!.contents;
    // The global stylesheets, taken from the root layout in its order (as
    // the theme runtime's own browser test does).
    const layoutStyles = [
      ...readFileSync('apps/web/app/layout.tsx', 'utf8').matchAll(
        /^import '([^']+\.css)';$/gm,
      ),
    ].map((match) => `@import '${match[1]}';`);
    expect(layoutStyles.length).toBeGreaterThanOrEqual(5);
    const globals = await build({
      stdin: {
        contents: layoutStyles.join('\n'),
        resolveDir: resolve('apps/web/app'),
        loader: 'css',
      },
      bundle: true,
      write: false,
    });
    const assets: Record<string, Uint8Array> = {
      '/globals.css': globals.outputFiles[0]!.contents,
      '/components.css': output('.css'),
      '/page.js': output('.js'),
    };
    server = createServer((req, res) => {
      const path = new URL(req.url!, origin).pathname;
      const asset = assets[path];
      if (asset) {
        res.setHeader(
          'Content-Type',
          path.endsWith('.css') ? 'text/css' : 'text/javascript',
        );
        res.end(asset);
      } else {
        // As the root layout: theme script first in <body>.
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(
          `<!doctype html><html data-allrice-framework="v2" lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/globals.css"><link rel="stylesheet" href="/components.css"></head><body><script>${themeScript}</script><div id="root"></div><script src="/page.js"></script></body></html>`,
        );
      }
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const { chromium } = createRequire(
      new URL('../../../worker/package.json', import.meta.url),
    )('playwright-core');
    browser = await chromium.launch({
      headless: true,
      executablePath:
        process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
        (process.platform === 'darwin'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : chromium.executablePath()),
    });
  });
  // The command cards poll while an operation runs; drop open sockets.
  afterAll(async () => {
    await browser?.close();
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  }, 60_000);

  const read = (target: Locator, disabled = false) =>
    target.evaluate(readContrast, disabled) as Promise<Reading[]>;
  const ratio = async (target: Locator) => (await read(target))[0]!.ratio;
  /** Renders a view in a theme and returns the element whose text must all
   * pass. The surface default comes from the pre-paint theme script; the
   * other theme is applied with the runtime's applyTheme. */
  async function open(view: View, width: number, theme: Theme) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const surfaceDefault = 'light';
    await page.goto(
      `${origin}${paths[view]}?view=${view}${theme === surfaceDefault ? '' : `&theme=${theme}`}`,
    );
    const root = '#root';
    await expect
      .poll(() => page.locator('#root article').count())
      .toBe(view === 'commands' ? 5 : 3);
    await page
      .locator(root)
      .first()
      .evaluate((node) =>
        node.querySelectorAll('details').forEach((d) => (d.open = true)),
      );
    return { page, root };
  }
  const overflow = (page: Page) =>
    page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
  /** The keyboard focus ring: drawn at all, its width, and its color against
   * the surface around the control. The browser's own ring (outline-style
   * auto) counts as drawn. */
  async function ring(page: Page, control: Locator) {
    await page.keyboard.press('Tab');
    await control.focus();
    const outline = await control.evaluate((node) => {
      const style = getComputedStyle(node);
      // The ring sits on the parent: measure its color as text there.
      const probe = document.createElement('span');
      probe.id = 'ring-probe';
      probe.textContent = '_';
      probe.style.color = style.outlineColor;
      node.parentElement!.append(probe);
      return {
        visible: node.matches(':focus-visible'),
        style: style.outlineStyle,
        width: parseFloat(style.outlineWidth),
      };
    });
    const probe = page.locator('#ring-probe');
    try {
      return { ...outline, ratio: await ratio(probe) };
    } finally {
      await probe.evaluate((node) => node.remove());
    }
  }
  /** A card's left stroke color, measured as text on the card's parent. */
  async function stroke(page: Page, card: Locator) {
    await card.evaluate((node) => {
      const probe = document.createElement('span');
      probe.id = 'stroke-probe';
      probe.textContent = '_';
      probe.style.color = getComputedStyle(node).borderLeftColor;
      node.parentElement!.append(probe);
    });
    const probe = page.locator('#stroke-probe');
    try {
      return await ratio(probe);
    } finally {
      await probe.evaluate((node) => node.remove());
    }
  }
  /** Reads a control with :hover forced (headless Chrome keeps no pointer). */
  async function hovered(page: Page, control: Locator) {
    await control.evaluate((node) => node.setAttribute('data-hover-probe', ''));
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('DOM.enable');
      await cdp.send('CSS.enable');
      const { root } = await cdp.send('DOM.getDocument');
      const { nodeId } = await cdp.send('DOM.querySelector', {
        nodeId: root.nodeId,
        selector: '[data-hover-probe]',
      });
      await cdp.send('CSS.forcePseudoState', {
        nodeId,
        forcedPseudoClasses: ['hover'],
      });
      return (await read(control))[0]!;
    } finally {
      await cdp.detach();
    }
  }

  const probes: Record<View, [string, (page: Page) => Locator][]> = {
    commands: [
      ['title', (p) => p.getByText('本地命令 · 操作授权').first()],
      ['note', (p) => p.getByText('此授权仅适用于上面显示的操作')],
      ['command', (p) => p.getByLabel('待执行命令').first()],
      ['stderr', (p) => p.getByText('第 12 行缺少金额，已跳过')],
      ['unknown', (p) => p.getByText('尚未取得可信完成回执')],
      ['button', (p) => p.getByRole('button', { name: '批准这一次执行' })],
    ],
    mcp: [
      ['title', (p) => p.getByText('调用本地 MCP 工具')],
      ['arguments', (p) => p.getByLabel('本次工具参数')],
      ['unknown', (p) => p.getByText('此结果不能确定')],
      ['button', (p) => p.getByRole('button', { name: '拒绝' })],
    ],
  };
  // Buttons for focus and hover; the shared summary has none.
  const control: Record<View, ((page: Page) => Locator) | null> = {
    commands: (p) => p.getByRole('button', { name: '拒绝' }),
    mcp: (p) => p.getByRole('button', { name: '拒绝' }),
  };
  // A write left pending shows each card's busy, disabled state.
  const busy: Partial<Record<View, [string, string]>> = {
    commands: ['批准这一次执行', '批准这一次执行'],
    mcp: ['批准这一次调用', '批准这一次调用'],
  };

  const views: View[] = ['commands', 'mcp'];
  for (const view of views)
    for (const width of [1440, 390])
      for (const theme of ['light', 'dark'] as const)
        it(`${view} reads at ${width}px in the ${theme} theme`, async () => {
          const { page, root } = await open(view, width, theme);
          try {
            // Measure everything first and log it, so a failing run still
            // records what it saw.
            const dark = await page.evaluate(() =>
              document.body.hasAttribute('data-ds-dark-theme'),
            );
            const readings = await read(page.locator(root).first());
            const wide = await overflow(page);
            const measured: Record<string, unknown> = {};
            for (const [name, locate] of probes[view])
              measured[name] = +(await ratio(locate(page))).toFixed(2);
            const target = control[view]?.(page);
            const focus = target && (await ring(page, target));
            const hover = target && (await hovered(page, target));
            if (focus)
              measured.ring = `${focus.style} ${focus.width}px ${focus.ratio.toFixed(2)}`;
            if (hover) measured.hover = +hover.ratio.toFixed(2);
            // Failed and to-be-confirmed command cards: their stroke against
            // the surface around the card (needs 3).
            const strokes: number[] = [];
            if (view === 'commands')
              for (const status of ['failed', 'unknown']) {
                const value = await stroke(
                  page,
                  page.locator(`article[data-status="${status}"]`),
                );
                strokes.push(value);
                measured[`${status}Stroke`] = +value.toFixed(2);
              }
            const write = busy[view];
            let disabled: { opacity: number; reading: Reading } | undefined;
            if (write) {
              await page.getByRole('button', { name: write[0] }).click();
              const button = page.getByRole('button', { name: write[1] });
              await expect.poll(() => button.isDisabled()).toBe(true);
              disabled = {
                opacity: await button.evaluate((n) =>
                  Number(getComputedStyle(n).opacity),
                ),
                reading: (await read(button, true))[0]!,
              };
              measured.disabled = +disabled.reading.ratio.toFixed(2);
            }
            console.info(
              `[contrast] ${view} ${width} ${theme} ${JSON.stringify(measured)}`,
            );

            expect(dark).toBe(theme === 'dark');
            expect(readings.length).toBeGreaterThan(10);
            expect(
              readings
                .filter((r) => r.ratio < r.need)
                .map((r) => `${r.text} ${r.ratio.toFixed(2)}`),
            ).toEqual([]);
            // No surface stays in the other theme: a light card in the dark
            // theme reads fine and still breaks the page.
            expect(
              readings
                .filter((r) => r.dark !== (theme === 'dark'))
                .map((r) => r.text),
            ).toEqual([]);
            expect(wide).toBe(false);
            if (focus) {
              expect(focus.visible).toBe(true);
              expect(focus.style).not.toBe('none');
              if (focus.style !== 'auto')
                expect(focus.width).toBeGreaterThanOrEqual(2);
              expect(focus.ratio).toBeGreaterThanOrEqual(3);
            }
            for (const value of strokes)
              expect(value).toBeGreaterThanOrEqual(3);
            if (hover) {
              expect(hover.ratio).toBeGreaterThanOrEqual(hover.need);
              expect(hover.dark).toBe(theme === 'dark');
            }
            if (disabled) {
              expect(disabled.opacity).toBeLessThan(1);
              expect(disabled.reading.dark).toBe(theme === 'dark');
            }
          } finally {
            await page.close();
          }
        });
});

/** Every element under root (root included) with its own visible text, its
 * contrast against the composited background (needs 4.5, or 3 for large
 * text), and whether that background is the dark one of the pair. Disabled
 * controls are left out unless asked for (they need no contrast; the
 * reading ignores their opacity). Self-contained: it runs in the page. */
function readContrast(root: Element, disabled = false) {
  const parse = (value: string) => {
    // Chrome serializes some color-mix() results in Oklab.
    const oklab = value.match(
      /oklab\(([-\d.e]+) ([-\d.e]+) ([-\d.e]+)(?: \/ ([\d.]+))?/,
    );
    if (oklab) {
      const [L, a, b] = oklab.slice(1, 4).map(Number) as [
        number,
        number,
        number,
      ];
      const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
      const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
      const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
      const encode = (c: number) =>
        255 *
        Math.min(
          1,
          Math.max(
            0,
            c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055,
          ),
        );
      return [
        encode(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
        encode(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
        encode(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
        oklab[4] === undefined ? 1 : Number(oklab[4]),
      ];
    }
    if (!/^(rgba?|color\(srgb)/.test(value))
      throw Error(`unparsed color ${value}`);
    const srgb = value.match(
      /color\(srgb ([-\d.e]+) ([-\d.e]+) ([-\d.e]+)(?: \/ ([\d.]+))?/,
    );
    if (srgb)
      return [
        Number(srgb[1]) * 255,
        Number(srgb[2]) * 255,
        Number(srgb[3]) * 255,
        srgb[4] === undefined ? 1 : Number(srgb[4]),
      ];
    const [r, g, b, a] = value.match(/[\d.]+/g)!.map(Number);
    return [r!, g!, b!, a ?? 1];
  };
  const over = (top: number[], base: number[]) =>
    [0, 1, 2].map((i) => top[i]! * top[3]! + base[i]! * (1 - top[3]!));
  const luminance = (rgb: number[]) => {
    const [r, g, b] = rgb.map((v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const readings: {
    text: string;
    ratio: number;
    need: number;
    dark: boolean;
  }[] = [];
  for (const node of [root, ...root.querySelectorAll('*')]) {
    const own = [...node.childNodes].some(
      (child) => child.nodeType === 3 && child.textContent!.trim(),
    );
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    if (
      !own ||
      !box.width ||
      !box.height ||
      style.visibility !== 'visible' ||
      (!disabled && node.closest(':disabled'))
    )
      continue;
    const layers: number[][] = [];
    for (let at: Element | null = node; at; at = at.parentElement) {
      const fill = parse(getComputedStyle(at).backgroundColor);
      if (fill[3]) layers.push(fill);
      if (fill[3] === 1) break;
    }
    let ground = [255, 255, 255];
    for (const layer of layers.reverse()) ground = over(layer, ground);
    const ink = over(parse(style.color), ground);
    const [x, y] = [luminance(ink), luminance(ground)].sort((m, n) => n - m);
    const size = parseFloat(style.fontSize);
    readings.push({
      text: node.textContent!.trim().slice(0, 20),
      ratio: (x! + 0.05) / (y! + 0.05),
      need:
        size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700)
          ? 3
          : 4.5,
      dark: luminance(ground) < luminance(ink),
    });
  }
  return readings;
}
