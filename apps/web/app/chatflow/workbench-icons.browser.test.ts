/** Real header and guide components in Chrome, with synthetic directory data. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, type Server } from 'node:http';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DshIconSprite } from '../../components/theme/dsh-icon-sprite';
import type { NativeSubagentSummary } from '@allrice/contracts';
import { NativeSubagentFixtureFeed } from '../../test/native-subagent-fixture-feed';
import type {
  Browser,
  Locator,
} from '../../../worker/node_modules/playwright-core/index.js';

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
const summary: NativeSubagentSummary = {
  rootId: 'root',
  root: { source: 'live', cursor: 1 },
  descendants: [
    {
      kind: 'child',
      id: 'child',
      parentId: 'root',
      depth: 1,
      mode: 'continuable',
      label: '核对数据',
      title: '核对数据',
      task: '核对数据',
      running: false,
      activity: 'running',
      observation: { source: 'live', cursor: 1 },
      timing: { settledMs: 1000, lastTurnCompleted: true },
      usage: {
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      },
      lastReply: '核对完成',
    },
  ],
};

suite('workbench icon scale and supported modules', () => {
  let browser: Browser, server: Server, origin: string;
  it('names only current desktop dock modules in an empty pane', async () => {
    const { desktopEmptyPane, moduleLabels } =
      await import('./workbench-modules');
    expect(Object.keys(moduleLabels)).toEqual(['files', 'materials']);
    expect(desktopEmptyPane).toBe('打开交付成果或企业资料');
  });
  const feed = new NativeSubagentFixtureFeed();
  beforeAll(async () => {
    const { build } =
      await import('../../../../packages/dsh-web-composition/tests/esbuild-browser-fixture');
    const result = await build({
      entryPoints: ['apps/web/test/native-subagent-page.tsx'],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      outdir: '/fixture',
      jsx: 'automatic',
      loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
      define: { 'process.env.NODE_ENV': '"development"' },
    });
    const assets = new Map<string, Uint8Array>(
      result.outputFiles.map((file: { path: string; contents: Uint8Array }) => [
        file.path.slice(file.path.lastIndexOf('/')),
        file.contents,
      ]),
    );
    const globals = await build({
      stdin: {
        contents: [
          ...readFileSync('apps/web/app/layout.tsx', 'utf8').matchAll(
            /^import '([^']+\.css)';$/gm,
          ),
        ]
          .map((match) => `@import '${match[1]}';`)
          .join('\n'),
        resolveDir: resolve('apps/web/app'),
        loader: 'css',
      },
      bundle: true,
      write: false,
    });
    assets.set('/layout.css', globals.outputFiles[0]!.contents);
    const iconSprite = renderToStaticMarkup(createElement(DshIconSprite));
    server = createServer((req, res) => {
      if (feed.handle(req, res)) return;
      const path = new URL(req.url!, origin).pathname;
      if (path.endsWith('/subagents')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ summary }));
        return;
      }
      const asset = assets.get(path);
      res.setHeader(
        'Content-Type',
        asset
          ? path.endsWith('.css')
            ? 'text/css'
            : 'text/javascript'
          : 'text/html',
      );
      res.end(
        asset ??
          `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/layout.css"><link rel="stylesheet" href="/native-subagent-page.css">${iconSprite}<div id="root"></div><script type="module" src="/native-subagent-page.js"></script>`,
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    feed.attach(server);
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
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    await feed.close();
    server?.closeAllConnections();
    if (server) await new Promise<void>((done) => server.close(() => done()));
  }, 60_000);

  // Measure the rendered artwork, including its non-scaling stroke, rather
  // than accepting equal CSS boxes around differently sized drawings.
  const ink = (icon: Locator) =>
    icon.evaluate((element) => {
      const svg = (element.querySelector('svg[data-icon]') ??
        element) as SVGSVGElement;
      const box = svg.getBBox();
      const matrix = svg.getScreenCTM()!;
      const reference = svg.querySelector('use')?.getAttribute('href');
      const artwork = reference
        ? document.getElementById(reference.slice(1))
        : svg;
      if (!artwork || box.width === 0 || box.height === 0)
        throw new Error('Missing rendered icon artwork');
      const inheritedStroke = parseFloat(
        getComputedStyle(svg).getPropertyValue('--workbench-icon-stroke-width'),
      );
      const stroke = Number.isFinite(inheritedStroke)
        ? inheritedStroke
        : Math.max(
            0,
            ...Array.from(artwork.querySelectorAll('path, circle, line')).map(
              (node) => parseFloat(getComputedStyle(node).strokeWidth),
            ),
          );
      return {
        width: box.width * matrix.a + stroke,
        height: box.height * matrix.d + stroke,
      };
    });

  const focusState = (target: Locator) =>
    target.evaluate((element) => {
      const style = getComputedStyle(element);
      // Outline width alone may remain nonzero when its style/color paints nothing.
      const pixel = document.createElement('canvas').getContext('2d')!;
      pixel.fillStyle = style.outlineColor;
      pixel.fillRect(0, 0, 1, 1);
      return {
        tag: element.tagName,
        active: document.activeElement === element,
        visible: element.matches(':focus-visible'),
        outline: style.outlineWidth,
        outlineStyle: style.outlineStyle,
        outlineColor: style.outlineColor,
        ring:
          style.outlineStyle !== 'none' &&
          style.outlineStyle !== 'hidden' &&
          parseFloat(style.outlineWidth) > 0 &&
          pixel.getImageData(0, 0, 1, 1).data[3]! > 0,
        modality: document.documentElement.getAttribute('data-input-modality'),
      };
    });

  for (const theme of ['light', 'dark'])
    it(`“鼠标点图标不要像被选中，键盘仍能看见焦点”：${theme}`, async () => {
      const page = await browser.newPage({
        viewport: { width: 1200, height: 800 },
      });
      const fixture = feed.register({ summary: () => summary });
      const directory = join(process.cwd(), '.local', 'pointer-focus');
      mkdirSync(directory, { recursive: true });
      try {
        await feed.bindPage(page, origin, fixture);
        await page.goto(`${origin}/?icons&focus&theme=${theme}`);
        const agents = page.getByRole('button', { name: '1 个子智能体' });
        await agents.waitFor();
        await agents.click();
        await page.screenshot({
          path: join(directory, `${theme}-first-mouse.png`),
        });
        writeFileSync(
          join(directory, `${theme}-first-mouse.json`),
          JSON.stringify(await focusState(agents)),
        );
        expect(await focusState(agents)).toMatchObject({
          tag: 'BUTTON',
          active: true,
          ring: false,
          modality: 'pointer',
        });
        // Closing without entering a row keeps focus on the same trigger.
        await page.keyboard.press('Escape');
        expect(await focusState(agents)).toMatchObject({
          active: true,
          outline: '2px',
          ring: true,
          modality: 'keyboard',
        });
        await agents.click();
        expect(await focusState(agents)).toMatchObject({
          active: true,
          ring: false,
          modality: 'pointer',
        });
        await page.keyboard.press('ArrowDown');
        const child = page.getByRole('treeitem', { name: '核对数据摘要' });
        await expect
          .poll(() => child.evaluate((node) => node === document.activeElement))
          .toBe(true);
        await page.keyboard.press('Escape');
        expect(await focusState(agents)).toMatchObject({
          active: true,
          visible: true,
          outline: '2px',
          ring: true,
          modality: 'keyboard',
        });
        await page.screenshot({
          path: join(directory, `${theme}-keyboard.png`),
        });
        await agents.click();
        const clicked = await focusState(agents);
        await page.screenshot({ path: join(directory, `${theme}-mouse.png`) });
        writeFileSync(
          join(directory, `${theme}-mouse.json`),
          JSON.stringify(clicked),
        );
        expect
          .soft(clicked)
          .toMatchObject({ active: true, ring: false, modality: 'pointer' });
        // A pointer-only second open/close must not regain the old keyboard ring.
        await page.getByRole('heading', { level: 1 }).click();
        await agents.click();
        expect.soft(await focusState(agents)).toMatchObject({ ring: false });
        await page.getByRole('heading', { level: 1 }).click();
        const entries = page.getByLabel('工作台入口');
        for (const name of ['交付成果，33 项新增', '企业资料']) {
          const button = entries.getByRole('button', { name, exact: true });
          await button.click();
          await page.keyboard.press('Tab');
          await page.keyboard.press('Shift+Tab');
          expect(await focusState(button)).toMatchObject({
            active: true,
            outline: '2px',
            ring: true,
            modality: 'keyboard',
          });
          await button.click();
          expect.soft(await focusState(button)).toMatchObject({
            active: true,
            ring: false,
            modality: 'pointer',
          });
        }
        const form = page.getByRole('button', { name: '打开焦点测试表单' });
        await form.click();
        const dialog = page.getByRole('dialog', { name: '焦点测试表单' });
        await expect
          .poll(() =>
            page
              .getByRole('textbox', { name: '表单内容' })
              .evaluate((node) => node === document.activeElement),
          )
          .toBe(true);
        expect(
          (await focusState(page.getByRole('textbox', { name: '表单内容' })))
            .ring,
        ).toBe(true);
        await page.keyboard.type('保留输入焦点');
        expect(
          (await focusState(page.getByRole('textbox', { name: '表单内容' })))
            .ring,
        ).toBe(true);
        await page.keyboard.press('Tab');
        expect(
          await focusState(dialog.getByRole('button', { name: '关闭' })),
        ).toMatchObject({ active: true, visible: true });
        await page.keyboard.press('Shift+Tab');
        expect(
          await focusState(page.getByRole('textbox', { name: '表单内容' })),
        ).toMatchObject({ active: true, visible: true, modality: 'keyboard' });
        // The existing dialog keeps its focus trap and return target on both inputs.
        await page.keyboard.press('Escape');
        expect(await focusState(form)).toMatchObject({
          active: true,
          outline: '2px',
          ring: true,
          modality: 'keyboard',
        });
        await form.click();
        await dialog.getByRole('button', { name: '关闭' }).click();
        expect
          .soft(await focusState(form))
          .toMatchObject({ active: true, ring: false, modality: 'pointer' });
        await form.click();
        await page.getByRole('textbox', { name: '表单内容' }).waitFor();
        await page.mouse.click(5, 5);
        await dialog.waitFor({ state: 'detached' });
        // Backdrop mousedown may move focus to the page after dialog cleanup.
        // Preserve that pointer behavior; keyboard return is asserted above.
        expect
          .soft(await focusState(form))
          .toMatchObject({ ring: false, modality: 'pointer' });
      } finally {
        await page.close();
      }
    });

  for (const width of [1440, 390])
    for (const theme of ['light', 'dark'] as const)
      it(`工作台与子智能体图标尺寸：${width}px ${theme}`, async () => {
        const page = await browser.newPage({
          viewport: { width, height: 900 },
          reducedMotion: 'reduce',
        });
        const fixture = feed.register({ summary: () => summary });
        try {
          await feed.bindPage(page, origin, fixture);
          await page.goto(`${origin}/?icons&theme=${theme}`);
          const agents = page.getByRole('button', { name: '1 个子智能体' });
          await agents.waitFor();
          const entries = page.getByLabel('工作台入口');
          const buttons = [
            agents,
            entries.getByRole('button', { name: '交付成果，33 项新增' }),
            entries.getByRole('button', { name: '企业资料' }),
          ];
          const measured = [];
          for (const button of buttons) {
            const box = (await button.boundingBox())!;
            expect([box.width, box.height]).toEqual([32, 32]);
            const icon = button.locator('svg').first();
            const iconBox = (await icon.boundingBox())!;
            expect([iconBox.width, iconBox.height]).toEqual([20, 20]);
            measured.push(await ink(icon));
          }
          expect(
            await buttons[1]!.locator('svg use').getAttribute('href'),
          ).toBe('#dsw-icon-folder-open-outline-regular');
          const largestPeer = Math.max(
            ...measured.slice(1).flatMap((size) => [size.width, size.height]),
          );
          expect(
            Math.max(measured[0]!.width, measured[0]!.height),
          ).toBeLessThanOrEqual(largestPeer);
          for (const size of [measured[0]!]) {
            expect(Math.min(size.width, size.height)).toBeGreaterThanOrEqual(
              15,
            );
            expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(20);
          }
          const guide = page.getByLabel('图标工作台');
          expect(
            await guide.getByRole('button', { name: /能力/ }).count(),
          ).toBe(0);
          const materialsCard = guide.getByRole('button', {
            name: /^企业资料/,
          });
          expect(
            (await materialsCard.locator('svg').first().boundingBox())!.width,
          ).toBe(27);
          await agents.click();
          await page.getByRole('treeitem', { name: '核对数据摘要' }).waitFor();
          expect(await agents.getAttribute('aria-expanded')).toBe('true');
          expect(
            await page
              .getByRole('button', { name: '查看核对数据摘要' })
              .count(),
          ).toBe(0);
          await page.keyboard.press('Escape');
          await buttons[2]!.click();
          expect(await page.getByLabel('当前工作台模块').innerText()).toBe(
            '企业资料',
          );
          expect(await buttons[2]!.getAttribute('aria-pressed')).toBe('true');
          await buttons[1]!.click();
          expect(await page.getByLabel('当前工作台模块').innerText()).toBe(
            '交付成果',
          );
          await materialsCard.click();
          expect(await page.getByLabel('当前工作台模块').innerText()).toBe(
            '企业资料',
          );
          const directory = join(tmpdir(), 'allrice-met214-icons');
          mkdirSync(directory, { recursive: true });
          await page.screenshot({
            path: join(directory, `${width}-${theme}.png`),
          });
          writeFileSync(
            join(directory, `${width}-${theme}.json`),
            JSON.stringify({ measured }),
          );
          console.info(
            `${width}px ${theme}: ${JSON.stringify(measured)}; evidence ${directory}`,
          );

          await page.goto(`${origin}/?workbench&compare&theme=${theme}`);
          const process = page.getByRole('region', {
            name: '主过程布局对照（测试）',
          });
          const disclosure = process.locator('[data-disclosure-row]').first();
          await disclosure.waitFor();
          if ((await disclosure.getAttribute('aria-expanded')) === 'true')
            await disclosure.press('Enter');
          const think = disclosure.locator(
            'svg[data-icon="dsw-icon-think-outline-regular"]',
          );
          await page.mouse.move(0, 0);
          await think.waitFor();
          expect(await think.locator('use').getAttribute('href')).toBe(
            '#dsw-icon-think-outline-regular',
          );
          const painted = await ink(think);
          expect(Math.min(painted.width, painted.height)).toBeGreaterThan(0);
          await disclosure.press('Space');
          expect(await disclosure.getAttribute('aria-expanded')).toBe('true');
          const step = process.locator('[data-step-id="tool:comparison"]');
          await step.waitFor();
          expect(await step.getAttribute('data-status')).toBe('未成功');
          await disclosure.press('Enter');
          expect(await disclosure.getAttribute('aria-expanded')).toBe('false');
          await step.waitFor({ state: 'hidden' });
          await page.screenshot({
            path: join(directory, `process-${width}-${theme}.png`),
            animations: 'disabled',
          });
        } finally {
          await page.close();
        }
      });
});
