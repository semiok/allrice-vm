import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdtemp,
  copyFile,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createBrowserArtifacts } from '../../../dsh-web-composition/tests/browser-artifacts';
import { startInstalledProfile } from '../../../dsh-web-composition/tests/installed-profile';

const fixture = fileURLToPath(new URL('./', import.meta.url));
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const web = join(repo, 'apps/web');
const run = promisify(execFile);
const sheet = (name: string) => join(web, 'app/dsh-upstream', name + '.css');
const cssPaths = [
  sheet('design-platform'),
  sheet('base'),
  sheet('ui-radius-tokens'),
  sheet('ui-focus-tokens'),
  sheet('ui-surface-tokens'),
  sheet('ui-content-tokens'),
  join(repo, 'packages/ui/src/tokens.css'),
];
const externals = [
  'react',
  'react-dom',
  'react/jsx-runtime',
  '@deepseek-ai/dsh-client-ui-primitives',
];
const galleryCss =
  'body{margin:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}';
const dshMaskColor = {
  light: 'rgba(0, 0, 0, 0.24)',
  dark: 'rgba(0, 0, 0, 0.5)',
};

async function freePort() {
  const server = createServer().listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing test port');
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

async function stop(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null)
    return;
  const exited = once(child, 'exit');
  process.kill(-child.pid, 'SIGTERM');
  await Promise.race([exited, delay(3000)]);
  if (child.exitCode === null && child.signalCode === null) {
    process.kill(-child.pid, 'SIGKILL');
    await exited;
  }
}

async function startNext(directory: string) {
  const app = join(directory, 'app');
  await mkdir(app, { recursive: true });
  await symlink(
    join(web, 'node_modules'),
    join(directory, 'node_modules'),
    'dir',
  );
  await writeFile(
    join(app, 'layout.jsx'),
    [
      ...cssPaths.map(
        (path) => `import ${JSON.stringify(relative(app, path))};`,
      ),
      "import './gallery.css';",
      `export default function Layout({children}) { return <html lang="zh-CN"><body>${'{children}'}</body></html> }`,
    ].join('\n'),
  );
  await writeFile(
    join(app, 'page.jsx'),
    `import {WorkbenchGallery} from ${JSON.stringify(relative(app, join(fixture, 'gallery.tsx')))};
import {QueryProbe} from ${JSON.stringify(relative(app, join(fixture, 'query-probe.tsx')))};
export default function Page() { return <><WorkbenchGallery/><QueryProbe/></> }
`,
  );
  await writeFile(join(app, 'gallery.css'), galleryCss);
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({ name: 'workbench-next-fixture', private: true }),
  );
  await copyFile(
    join(web, 'next.config.mjs'),
    join(directory, 'next.config.mjs'),
  );
  await copyFile(
    join(web, 'dsh-client-source-entries.mjs'),
    join(directory, 'dsh-client-source-entries.mjs'),
  );
  await copyFile(
    join(web, 'tsconfig.next-build.json'),
    join(directory, 'tsconfig.next-build.json'),
  );
  const tsconfig = JSON.parse(
    await readFile(join(web, 'tsconfig.json'), 'utf8'),
  );
  await writeFile(
    join(directory, 'tsconfig.json'),
    JSON.stringify({
      ...tsconfig,
      extends: relative(directory, join(repo, 'tsconfig.base.json')),
    }),
  );
  const next = createRequire(join(web, 'package.json')).resolve(
    'next/dist/bin/next',
  );
  const env = {
    PATH: process.env.PATH,
    HOME: directory,
    NEXT_TELEMETRY_DISABLED: '1',
  };
  try {
    await run(process.execPath, [next, 'build'], {
      cwd: directory,
      env,
      timeout: 90_000,
    });
  } catch (cause) {
    const { stdout, stderr } = cause as { stdout?: string; stderr?: string };
    throw Error(
      'Next production gallery build failed: ' +
        (stdout ?? '') +
        (stderr ?? ''),
      { cause },
    );
  }
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const child = spawn(
    process.execPath,
    [next, 'start', '--hostname', '127.0.0.1', '--port', String(port)],
    {
      cwd: directory,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let logs = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (data) => {
      logs = (logs + data.toString()).slice(-8_000);
    });
  try {
    const until = Date.now() + 45_000;
    while (Date.now() < until && child.exitCode === null) {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined);
      if (response?.ok) return { url, close: () => stop(child) };
      await delay(200);
    }
    throw Error('Next fixture failed to start: ' + logs);
  } catch (error) {
    await stop(child);
    throw error;
  }
}

async function bundleGallery(
  entry: string,
  fixtureRoot: string,
  native: boolean,
) {
  const result = await build({
    absWorkingDir: repo,
    entryPoints: [join(fixture, entry)],
    bundle: true,
    write: false,
    outdir: fixtureRoot,
    jsx: 'automatic',
    format: native ? 'cjs' : 'iife',
    platform: 'browser',
    external: native ? externals : [],
    define: { 'process.env.NODE_ENV': '"production"' },
    target: 'es2022',
    metafile: true,
    minifyWhitespace: true,
    minifySyntax: true,
    // The installed profile has a separate, prebuilt CSS Modules graph.
    // Keep this fixture's module names instead of reusing its short names.
    minifyIdentifiers: !native,
  });
  const js = result.outputFiles.find((file) => file.path.endsWith('.js'))?.text;
  const css = result.outputFiles.find((file) =>
    file.path.endsWith('.css'),
  )?.text;
  if (!js || !css) throw Error('Missing gallery bundle');
  if (native) {
    expect(
      Object.keys(result.metafile.inputs).filter((name) =>
        /\/node_modules\/(?:react|react-dom)\//.test(name),
      ),
    ).toEqual([]);
    expect(
      Object.values(result.metafile.outputs)
        .flatMap(({ imports }) => imports)
        .map(({ path, external }) => [path, external]),
    ).toEqual(
      expect.arrayContaining([
        ['react', true],
        ['react-dom', true],
        ['react/jsx-runtime', true],
      ]),
    );
  }
  return { js, css };
}

async function startNative(directory: string) {
  const { js, css } = await bundleGallery('native.tsx', directory, true);
  console.info(
    'Workbench standalone Cordis contribution bytes (raw/gzip):',
    JSON.stringify({
      js: [Buffer.byteLength(js), gzipSync(js).length],
      css: [Buffer.byteLength(css), gzipSync(css).length],
    }),
  );
  const target = join(directory, 'gallery-client.js');
  await writeFile(
    target,
    `window.__ModuleLoader__.load({
    id: '@allrice/composition-test-fixture',
    factory: (require) => {
      const module = { exports: {} };
      ((module, exports) => {
        ${js}
      })(module, module.exports);
      const apply = module.exports.apply;
      return { ...module.exports, apply(ctx) {
        ctx.effect(() => {
          const style = document.createElement('style');
          style.dataset.workbenchGallery = '';
          style.textContent = ${JSON.stringify(css)};
          document.head.appendChild(style);
          return () => style.remove();
        });
        apply(ctx);
      }};
    },
  });\n`,
  );
  return startInstalledProfile(pathToFileURL(target));
}

async function savePreview(directory: string) {
  const { js, css } = await bundleGallery('standalone.tsx', directory, false);
  const theme = (
    await Promise.all(cssPaths.map((file) => readFile(file, 'utf8')))
  ).join('\n');
  await writeFile(
    join(directory, 'PREVIEW.html'),
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>工作台组件</title><style>${theme}\n${galleryCss}\n${css}</style><body><div id="root"></div><script>${js.replace(/<\/script/gi, '<\\/script')}</script></body></html>`,
  );
}

type Harness = { open(): void; theme(mode: 'light' | 'dark'): void };
type GalleryWindow = Window & {
  __workbenchGallery?: Harness;
  __workbenchQueryProbe: {
    start(): void;
    mounted(value: boolean): void;
    complete(): Promise<string>;
    afterWrite(): Promise<void>;
    revoke(): void;
    admit(): void;
  };
};

async function nativeGallery(
  page: Page,
  host: Awaited<ReturnType<typeof startNative>>,
) {
  await page.goto(host.authUrl);
  const proceed = page.getByRole('button', { name: /^(继续|Continue)$/ });
  await proceed.waitFor({ timeout: 3000 }).catch(() => undefined);
  if (await proceed.isVisible()) await proceed.click();
  await page.waitForFunction(
    () => !!(window as GalleryWindow).__workbenchGallery,
  );
  await page.evaluate(() =>
    (window as GalleryWindow).__workbenchGallery!.open(),
  );
  const collisions = await page.evaluate(() => {
    const classes = (rules: CSSRuleList): string[] =>
      [...rules].flatMap((rule) => {
        if (rule instanceof CSSStyleRule)
          return [...rule.selectorText.matchAll(/\.([\w-]+)/g)].map(
            ([, name]) => name!,
          );
        return rule instanceof CSSGroupingRule ? classes(rule.cssRules) : [];
      });
    const sheets = [...document.styleSheets];
    const fixture = sheets.find(
      ({ ownerNode }) =>
        ownerNode instanceof HTMLStyleElement &&
        ownerNode.hasAttribute('data-workbench-gallery'),
    );
    if (!fixture) throw Error('Missing gallery CSS Modules');
    const original = new Set(
      sheets
        .filter((sheet) => sheet !== fixture)
        .flatMap((sheet) => classes(sheet.cssRules)),
    );
    return classes(fixture.cssRules).filter((name) => original.has(name));
  });
  expect(collisions).toEqual([]);
}

async function setTheme(page: Page, native: boolean, mode: 'light' | 'dark') {
  await page.evaluate(
    ({ native, mode }) => {
      if (native) (window as GalleryWindow).__workbenchGallery!.theme(mode);
      else document.body.toggleAttribute('data-ds-dark-theme', mode === 'dark');
    },
    { native, mode },
  );
  await page.waitForFunction(
    (mode) =>
      document.body.hasAttribute('data-ds-dark-theme') === (mode === 'dark'),
    mode,
  );
}

async function controls(page: Page, size: number) {
  const tabs = page.getByRole('tablist', { name: '能力分类' });
  const catalog = tabs.getByRole('tab', { name: '能力目录' });
  const people = tabs.getByRole('tab', { name: '员工启停' });
  await catalog.focus();
  await page.keyboard.press('ArrowRight');
  expect(await people.evaluate((node) => node === document.activeElement)).toBe(
    true,
  );
  expect(await catalog.getAttribute('aria-selected')).toBe('true');
  await page.keyboard.press('Enter');
  await people.waitFor();
  expect(await people.getAttribute('aria-selected')).toBe('true');
  const employeeGrid = page
    .getByRole('tabpanel', { name: '员工启停' })
    .locator('[data-slot="workbench-capability-grid"]');
  expect(
    await employeeGrid.evaluate(
      (el) => getComputedStyle(el).gridTemplateColumns.split(' ').length,
    ),
  ).toBe(size === 1440 ? 2 : 1);
  const employeeSwitch = page.getByRole('switch', {
    name: '资料整理',
    exact: true,
  });
  await employeeSwitch.focus();
  await page.keyboard.press('Space');
  expect(await employeeSwitch.getAttribute('aria-checked')).toBe('true');
  expect(
    await page.getByRole('button', { name: '暂不可用' }).first().isDisabled(),
  ).toBe(true);
  await catalog.click();
  await expect.poll(() => catalog.getAttribute('aria-selected')).toBe('true');

  const select = page.getByRole('combobox', { name: '适用员工' });
  await select.click();
  await page.getByRole('option', { name: '内容编辑' }).click();
  await expect.poll(() => select.textContent()).toContain('内容编辑');
  await page.getByRole('button', { name: '分配说明' }).click();
  await page.getByRole('heading', { name: '员工能力' }).waitFor();
  await page.keyboard.press('Escape');
  await page
    .getByRole('heading', { name: '员工能力' })
    .waitFor({ state: 'hidden' });

  const menu = page.getByRole('button', { name: '更多操作' });
  await menu.focus();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: '复制说明' }).waitFor();
  await page.getByRole('menuitem', { name: '复制说明' }).click();
  await page.getByText('已复制说明', { exact: true }).waitFor();

  const catalogCards = page
    .getByRole('tabpanel', { name: '能力目录' })
    .getByRole('article');
  await expect.poll(() => catalogCards.count()).toBe(3);
  const edges = await catalogCards.evaluateAll((cards) =>
    cards.map((card) => {
      const { x, top, height } = card.getBoundingClientRect();
      return { x, top, height };
    }),
  );
  expect(new Set(edges.map(({ x }) => x)).size).toBe(size === 1440 ? 3 : 1);
  if (size === 1440)
    expect(new Set(edges.map(({ height }) => height)).size).toBe(1);
  if (size === 1440) {
    const grid = page
      .getByRole('tabpanel', { name: '能力目录' })
      .locator('[data-slot="workbench-capability-grid"]');
    expect(
      await grid.evaluate((el) => {
        const host = el.parentElement!;
        host.style.inlineSize = '680px';
        try {
          return getComputedStyle(el).gridTemplateColumns.split(' ').length;
        } finally {
          host.style.removeProperty('inline-size');
        }
      }),
    ).toBe(2);
  }

  const mainCta = catalogCards.getByRole('button', { name: '打开' });
  const outline = catalogCards.getByRole('button', {
    name: '安装',
    exact: true,
  });
  const installed = catalogCards.getByRole('button', {
    name: '已安装',
    exact: true,
  });
  for (const [button, height] of [
    [mainCta, '36px'],
    [outline, '32px'],
    [installed, '32px'],
  ] as const)
    expect(
      await button.evaluate((el) => getComputedStyle(el, '::before').height),
    ).toBe(height);
  expect(
    await mainCta.evaluate(
      (el) => getComputedStyle(el, '::before').backgroundColor,
    ),
  ).toBe('rgb(0, 0, 0)');
  if (size === 390) {
    const actions = catalogCards.first().getByRole('button');
    const touch = await actions.evaluateAll((buttons) =>
      buttons.map((button) => {
        const { width, height, left, right } = button.getBoundingClientRect();
        return { width, height, left, right };
      }),
    );
    expect(touch).toHaveLength(2);
    expect(
      touch.every(({ width, height }) => width >= 44 && height >= 44),
    ).toBe(true);
    expect(touch[0]!.right).toBeLessThanOrEqual(touch[1]!.left);
  }
}

async function queryContract(page: Page) {
  await page.waitForFunction(
    () => !!(window as GalleryWindow).__workbenchQueryProbe,
  );
  const probe = page.locator('[data-workbench-probe]');
  await page.evaluate(() =>
    (window as GalleryWindow).__workbenchQueryProbe.start(),
  );
  await expect.poll(() => probe.textContent()).toBe('pending');
  await page.evaluate(() =>
    (window as GalleryWindow).__workbenchQueryProbe.mounted(false),
  );
  await probe.waitFor({ state: 'detached' });
  expect(
    await page.evaluate(() =>
      (window as GalleryWindow).__workbenchQueryProbe.complete(),
    ),
  ).toBe('first grant');
  await page.evaluate(() =>
    (window as GalleryWindow).__workbenchQueryProbe.mounted(true),
  );
  await expect.poll(() => probe.textContent()).toBe('first grant');
  await page.evaluate(() =>
    (window as GalleryWindow).__workbenchQueryProbe.afterWrite(),
  );
  await expect.poll(() => probe.textContent()).toBe('after write receipt');
  await page.evaluate(() =>
    (window as GalleryWindow).__workbenchQueryProbe.revoke(),
  );
  await expect.poll(() => probe.textContent()).toBe('revoked');
  await page.evaluate(() =>
    (window as GalleryWindow).__workbenchQueryProbe.admit(),
  );
  await expect.poll(() => probe.textContent()).toBe('second grant');
}

async function nativeDialogHandoff(
  page: Page,
  mode: keyof typeof dshMaskColor,
) {
  const trigger = page.getByRole('button', { name: '原生对话框', exact: true });
  await trigger.click();
  const native = page.getByRole('dialog', { name: '原生对话框' });
  await native.waitFor();
  expect(
    await native.evaluate((el) => {
      const mask = el.previousElementSibling!;
      return {
        background: getComputedStyle(mask, '::after').backgroundColor,
        filter: getComputedStyle(mask).backdropFilter,
      };
    }),
  ).toEqual({ background: dshMaskColor[mode], filter: 'none' });
  await expect
    .poll(() => native.evaluate((el) => el.contains(document.activeElement)))
    .toBe(true);
  await native.getByRole('button', { name: '关闭原生对话框' }).click();
  await native.waitFor({ state: 'hidden' });
  await expect
    .poll(() => trigger.evaluate((el) => el === document.activeElement))
    .toBe(true);
}

async function dialogContract(
  page: Page,
  directory: string,
  name: string,
  size: number,
  mode: keyof typeof dshMaskColor,
) {
  const trigger = page.getByRole('button', { name: '能力详情', exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: '分配资料整理' });
  const note = dialog.getByRole('textbox', { name: '分配备注' });
  await dialog.waitFor();
  await expect
    .poll(() => note.evaluate((el) => el === document.activeElement))
    .toBe(true);
  const dimensions = await dialog.evaluate((el) => ({
    width: el.getBoundingClientRect().width,
    inGallery: !!el.closest(
      'section[aria-labelledby="workbench-gallery-heading"]',
    ),
    background: getComputedStyle(el).backgroundColor,
    token: getComputedStyle(el).getPropertyValue('--dsw-alias-bg-layer-2'),
    motion: getComputedStyle(el).transitionDuration,
  }));
  expect(dimensions.width).toBe(size === 1440 ? 560 : 358);
  expect(dimensions.inGallery).toBe(false);
  expect(dimensions.background).not.toBe('rgba(0, 0, 0, 0)');
  expect(dimensions.token.trim()).not.toBe('');
  expect(dimensions.motion).toBe('0s');
  const mask = page.locator('[data-slot="workbench-dialog-backdrop"]');
  expect(
    await mask.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        background: style.backgroundColor,
        filter: style.backdropFilter,
      };
    }),
  ).toEqual({ background: dshMaskColor[mode], filter: 'none' });
  expect(
    await mask.evaluate((el) => {
      document.body.style.setProperty('--dsw-mask-blur', 'saturate(0.8)');
      try {
        return getComputedStyle(el).backdropFilter;
      } finally {
        document.body.style.removeProperty('--dsw-mask-blur');
      }
    }),
  ).toBe('saturate(0.8)');
  await page.screenshot({ path: join(directory, name + '-dialog.png') });

  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Input.imeSetComposition', {
      text: '分配完成',
      selectionStart: 4,
      selectionEnd: 4,
    });
    await page.keyboard.press('Escape');
    expect(await dialog.isVisible()).toBe(true);
    await session.send('Input.imeSetComposition', {
      text: '分配完成',
      selectionStart: 4,
      selectionEnd: 4,
    });
    await session.send('Input.insertText', { text: '分配完成' });
    expect(await note.inputValue()).toBe('分配完成');
    expect(await dialog.isVisible()).toBe(true);
  } finally {
    await session.detach();
  }
  for (let index = 0; index < 5; index++) {
    await page.keyboard.press('Tab');
    await expect
      .poll(() =>
        dialog.evaluate((el) => {
          const active = document.activeElement;
          return el.contains(active)
            ? 'dialog'
            : (active?.getAttribute('data-slot') ?? active?.tagName);
        }),
      )
      .toBe('dialog');
  }
  await dialog.getByRole('combobox', { name: '分配给' }).click();
  await page.getByRole('option', { name: '内容编辑' }).click();
  expect(await dialog.isVisible()).toBe(true);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await expect
    .poll(() => trigger.evaluate((el) => el === document.activeElement))
    .toBe(true);

  for (const [button, expected] of [
    ['窄确认', 528],
    ['宽表格', 640],
  ] as const) {
    await page.getByRole('button', { name: button }).click();
    await dialog.waitFor();
    expect(
      await dialog.evaluate((el) => el.getBoundingClientRect().width),
    ).toBe(size === 1440 ? expected : 358);
    await dialog.getByRole('button', { name: '取消' }).click();
    await dialog.waitFor({ state: 'hidden' });
  }
}

describe.skipIf(process.env.ALLRICE_RUN_BROWSER_INTEGRATION !== '1')(
  'workbench primitives in real carriers',
  () => {
    let directory: string;
    let evidence: string;

    beforeAll(async () => {
      const staging = join(repo, '.local');
      await mkdir(staging, { recursive: true });
      directory = await realpath(
        await mkdtemp(join(staging, 'allrice-workbench-')),
      );
      evidence = await createBrowserArtifacts();
    });

    afterAll(async () => {
      if (directory) await rm(directory, { recursive: true, force: true });
    });

    it.each(['Next', 'DSH'] as const)(
      'renders the same accessible controls in %s',
      { timeout: 170_000 },
      async (carrier) => {
        const native = carrier === 'DSH';
        const child = native
          ? await startNative(directory)
          : await startNext(directory);
        try {
          const executablePath =
            process.env.ALLRICE_BROWSER_EXECUTABLE ||
            process.env.ALLRICE_MANAGED_BROWSER_EXECUTABLE;
          const browser = await chromium.launch(
            executablePath ? { executablePath } : {},
          );
          try {
            for (const size of [1440, 390]) {
              const page = await browser.newPage({
                viewport: { width: size, height: 900 },
                isMobile: size === 390,
                hasTouch: size === 390,
                reducedMotion: 'reduce',
              });
              const errors: string[] = [];
              page.on('pageerror', (error) => errors.push(error.message));
              try {
                if ('authUrl' in child) await nativeGallery(page, child);
                else await page.goto(child.url);
                await page
                  .getByRole('heading', { name: '工作台组件' })
                  .waitFor();
                await controls(page, size);
                if (size === 1440) await queryContract(page);

                const backgrounds: string[] = [];
                for (const mode of ['light', 'dark'] as const) {
                  await setTheme(page, native, mode);
                  const toggle = page.getByRole('switch', {
                    name: '允许员工使用',
                  });
                  const track = toggle.locator(
                    '[data-slot="workbench-switch-thumb"]',
                  );
                  expect(
                    await track.evaluate(
                      (el) => getComputedStyle(el).borderTopWidth,
                    ),
                  ).toBe('0px');
                  expect(
                    await track.evaluate(
                      (el) => getComputedStyle(el).boxShadow,
                    ),
                  ).not.toBe('none');
                  await page.evaluate(() => window.scrollTo(0, 0));
                  const name = carrier.toLowerCase() + '-' + size + '-' + mode;
                  await page.screenshot({
                    path: join(evidence, name + '.png'),
                  });
                  if (native && size === 1440)
                    await nativeDialogHandoff(page, mode);
                  await dialogContract(page, evidence, name, size, mode);
                  if (native && size === 1440)
                    await nativeDialogHandoff(page, mode);
                  const card = page.getByRole('article', { name: '资料整理' });
                  backgrounds.push(
                    await card.evaluate(
                      (el) => getComputedStyle(el).backgroundColor,
                    ),
                  );
                }
                expect(backgrounds[0]).not.toBe(backgrounds[1]);
                expect(errors).toEqual([]);
              } catch (cause) {
                await page
                  .screenshot({
                    path: join(
                      evidence,
                      carrier.toLowerCase() + '-' + size + '-failed.png',
                    ),
                  })
                  .catch(() => undefined);
                throw Error(
                  `${carrier} ${size} browser contract failed. Evidence: ${evidence}\n` +
                    errors.join('\n'),
                  { cause },
                );
              } finally {
                await page.close();
              }
            }
          } finally {
            await browser.close();
          }
        } finally {
          await child.close();
        }
        if (native) await savePreview(evidence);
        console.info(`Workbench UI ${carrier} browser evidence: ${evidence}`);
      },
    );
  },
);
