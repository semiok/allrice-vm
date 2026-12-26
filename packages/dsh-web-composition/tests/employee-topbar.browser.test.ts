import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type WebSocketRoute,
} from 'playwright-core';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import { startInstalledProfile } from './installed-profile';
import { writeEmployeePanelsFixture } from './employee-panels-fixture';
import {
  createSyntheticPanelsData,
  panelsClock,
} from './fixtures/employee-panels/data';
import type { PanelsIntegration } from './fixtures/employee-panels/client';
import {
  childPaneBrowserCases,
  openSessionPanel,
  sessionPanelToggle,
  subagentPanel,
} from './child-pane.browser-cases';
import {
  fitSidebarBrowserScreencast,
  sidebarBrowserFrameHeaderBytes,
  sidebarBrowserViewerReplaced,
  type SidebarBrowserInput,
  type SidebarBrowserView,
  type SidebarBrowserViewport,
  type SidebarBrowserViewportSize,
} from '@allrice/contracts';

declare global {
  interface Window {
    __sidebarBrowserFixture?: boolean;
    __allriceCompositionTest?: {
      openSession: (id: string) => void;
      setTheme: (mode: 'light' | 'dark') => void;
    };
  }
}

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;
const labels = ['交付成果', '企业资料'];
const descriptions = [
  '员工交付的文件和你在对话中上传的文件',
  '公司、部门和你自己可用的参考资料',
];
const kinds = ['files', 'materials'];
const session = 'session-00000000-0000-4000-8000-000000000036';
const shortTitle = '销售复盘';
const longTitle =
  '核对销售记录并计算合计，整理每个部门本季度交付成果和工作参考资料';
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      ),
  );

suite('installed employee topbar and native Start', () => {
  let browser: Browser, context: BrowserContext, page: Page;
  let host: Awaited<ReturnType<typeof startInstalledProfile>>;
  let artifacts: string;
  let browserView: SidebarBrowserView | undefined;
  let sidebarJpeg: Buffer | undefined;
  let sidebarSocket: WebSocketRoute | undefined;
  let sidebarZoom = 1;
  let viewportAckGate:
    ((size: SidebarBrowserViewportSize) => Promise<void>) | undefined;
  let failNextZoom = false;
  let dropNextReturn = false;
  let returnGate: Promise<void> | undefined;
  let wheelAckDelay = 0;
  let wheelAckGate: Promise<void> | undefined;
  const returnRequests: Array<string | null> = [];
  const browserInput: SidebarBrowserInput[] = [];
  const wireTrace: string[] = [];
  let savedLogins: Array<{ origin: string; lastUsedAt: string }>;
  const runtimeErrors: string[] = [];
  const command = <K extends keyof PanelsIntegration>(
    name: K,
    ...args: Parameters<PanelsIntegration[K]>
  ) =>
    page.evaluate(
      ({ name, args }) => {
        const fn = window.__allricePanelsIntegration![name] as (
          ...values: unknown[]
        ) => unknown;
        return fn(...args);
      },
      { name, args },
    );
  const right = () =>
    page.locator(
      `[data-sidebar-right-session="${session}"][data-sidebar-right-panel]`,
    );
  // Native closable tabs include their close button in the accessible name.
  const tab = (title: string) =>
    right()
      .getByRole('tab')
      .filter({ has: page.getByText(title, { exact: true }) });
  const entries = () => page.locator('[aria-label="工作台入口"]');
  const title = (text: string) =>
    page
      .getByRole('navigation', { name: '会话层级', exact: true })
      .getByText(text, { exact: true });
  const catalog = () => sessionPanelToggle(page);
  const corner = () =>
    page.getByRole('button', { name: '打开右侧边栏', exact: true });
  const collapse = () =>
    right().getByRole('button', { name: '收起右侧边栏', exact: true }).click();
  const openStart = async () => {
    await corner().click();
    await tab('开始').waitFor();
    await right().getByText(descriptions[0]!, { exact: true }).waitFor();
  };
  const card = (label: string) =>
    right()
      .getByRole('button')
      .filter({
        has: page.locator('strong').getByText(label, { exact: true }),
      });
  const reachable = async (control: Locator, label: string) => {
    expect(await control.isVisible(), `${label} must remain visible`).toBe(
      true,
    );
    // DOM visibility alone does not detect a native pane covering the header.
    expect(
      await control.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const hit = document.elementFromPoint(
          box.x + box.width / 2,
          box.y + box.height / 2,
        );
        return hit !== null && node.contains(hit);
      }),
      `${label} must remain pointer-reachable`,
    ).toBe(true);
  };
  const assertWorkbenchEntriesVisible = async () => {
    expect(await entries().getByRole('button').count()).toBe(labels.length);
    expect(
      await page.evaluate(
        () =>
          performance
            .getEntriesByType('resource')
            .filter((e) => e.name.includes('/api/v1/memories')).length,
      ),
    ).toBe(0);
    for (const label of labels)
      await reachable(
        entries().getByRole('button', {
          name: new RegExp(`^${label}(?:，|$)`),
        }),
        label,
      );
  };
  const nativeHeader = async (text: string, width: number) => {
    const current = title(text);
    await current.waitFor();
    await reachable(current, '原生标题');
    await reachable(catalog(), '原生子智能体目录');
    await reachable(corner(), '原生侧栏总开关');
    const titleBox = (await current.boundingBox())!,
      countBox = (await catalog().boundingBox())!,
      cornerBox = (await corner().boundingBox())!;
    expect(titleBox.x).toBeGreaterThanOrEqual(0);
    expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(countBox.x);
    expect(countBox.x + countBox.width).toBeLessThanOrEqual(cornerBox.x);
    expect(cornerBox.x + cornerBox.width).toBeLessThanOrEqual(width);
    expect(
      await page
        .locator('header')
        .filter({ has: current })
        .getByRole('button')
        .last()
        .getAttribute('aria-label'),
    ).toBe('打开右侧边栏');
  };
  const shot = async (name: string) => {
    await settle(page);
    await page.screenshot({
      path: join(artifacts, `${name}.png`),
      fullPage: true,
    });
  };

  const sidebarImage = async (width: number, height: number) => {
    const jpeg = await page.evaluate(
      ({ width, height }) => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d')!;
        context.fillStyle = '#fff';
        context.fillRect(0, 0, width, height);
        context.fillStyle = '#151517';
        context.font = 'bold 16px sans-serif';
        context.fillText('Climate archive · Studies', 16, 30);
        return canvas.toDataURL('image/jpeg').split(',')[1]!;
      },
      { width, height },
    );
    return Buffer.from(jpeg, 'base64');
  };

  beforeAll(async () => {
    const parent = resolve(
      process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR ??
        join(tmpdir(), 'allrice-composition-evidence'),
    );
    await mkdir(parent, { recursive: true });
    artifacts = await mkdtemp(join(parent, 'employee-topbar-'));
    console.info(`Installed employee topbar evidence: ${artifacts}`);
    host = await startInstalledProfile(
      await writeEmployeePanelsFixture(artifacts),
    );
    browser = await chromium.launch({
      headless: true,
      ...(process.env.ALLRICE_BROWSER_EXECUTABLE
        ? { executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE }
        : {}),
    });
    await writeFile(
      join(artifacts, 'identity.json'),
      JSON.stringify(
        {
          browser: browser.version(),
          node: process.version,
          nativeVersion: host.dshVersion,
          dpr: 1,
          clock: panelsClock,
          reducedMotion: 'reduce',
          fixture:
            'existing synthetic panels owner; native installed Host/registry/child history',
          authenticatedHost: 'not exercised; MET-271 remains a separate gate',
          productSha256: createHash('sha256')
            .update(
              await readFile(new URL('../dist/client.js', import.meta.url)),
            )
            .digest('hex'),
        },
        null,
        2,
      ),
    );
  }, 180_000);
  beforeEach(async ({ task }) => {
    browserView = task.name.startsWith('opens and hands off the cloud sidebar')
      ? {
          id: '00000000-0000-4000-8000-000000000099',
          fence: 1,
          mode: 'agent',
          address: 'https://climate-archive.test/studies',
          occupyingEmployee: null,
        }
      : undefined;
    savedLogins = [
      {
        origin: 'https://climate-archive.test',
        lastUsedAt: '2026-12-14T08:00:00.000Z',
      },
    ];
    context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
      timezoneId: 'UTC',
    });
    sidebarJpeg = undefined;
    sidebarSocket = undefined;
    sidebarZoom = 1;
    viewportAckGate = undefined;
    failNextZoom = false;
    dropNextReturn = false;
    returnGate = undefined;
    wheelAckDelay = 0;
    wheelAckGate = undefined;
    returnRequests.length = 0;
    browserInput.length = 0;
    wireTrace.length = 0;
    if (browserView)
      await context.routeWebSocket(
        (url) => url.pathname === '/api/v1/d-entry/sidebar-browser',
        (socket) => {
          sidebarSocket = socket;
          wireTrace.push('fixture attached');
          let viewport: SidebarBrowserViewport = {
            width: 1280,
            height: 720,
            viewportRevision: 1,
            zoom: sidebarZoom,
          };
          function sendFrame(jpeg: Buffer) {
            const packet = Buffer.alloc(
              sidebarBrowserFrameHeaderBytes + jpeg.length,
            );
            packet.writeUInt32BE(browserView!.fence);
            packet.writeUInt32BE(viewport.viewportRevision, 4);
            packet.set(jpeg, sidebarBrowserFrameHeaderBytes);
            socket.send(packet);
          }
          socket.onMessage(async (raw) => {
            const message = JSON.parse(raw.toString());
            wireTrace.push(message.kind);
            if (message.kind === 'ready' && sidebarJpeg) {
              socket.send(
                JSON.stringify({ kind: 'state', view: browserView, viewport }),
              );
              sendFrame(sidebarJpeg);
            } else if (message.kind === 'viewport') {
              if (viewportAckGate) await viewportAckGate(message.size);
              viewport = {
                ...message.size,
                viewportRevision: viewport.viewportRevision + 1,
                zoom: sidebarZoom,
              };
              const size = fitSidebarBrowserScreencast(viewport);
              const image = await sidebarImage(size.width, size.height);
              socket.send(
                JSON.stringify({
                  kind: 'viewport',
                  seq: message.seq,
                  viewport,
                }),
              );
              sendFrame(image);
            } else if (message.kind === 'input') {
              expect(message.viewportRevision).toBe(viewport.viewportRevision);
              const input: SidebarBrowserInput = message.input;
              browserInput.push(input);
              if (input.type === 'zoom' && failNextZoom) {
                failNextZoom = false;
                socket.send(
                  JSON.stringify({
                    kind: 'ack',
                    seq: message.seq,
                    failed: true,
                  }),
                );
                return;
              }
              if (input.type === 'zoom' || input.type === 'refresh') {
                if (input.type === 'zoom') sidebarZoom = input.scale;
                viewport = {
                  ...viewport,
                  zoom: sidebarZoom,
                  viewportRevision: viewport.viewportRevision + 1,
                };
                const size = fitSidebarBrowserScreencast(viewport);
                const image = await sidebarImage(size.width, size.height);
                socket.send(
                  JSON.stringify({ kind: 'ack', seq: message.seq, viewport }),
                );
                sendFrame(image);
                return;
              }
              if (input.type === 'wheel') {
                const gate = wheelAckGate;
                if (wheelAckDelay)
                  await new Promise<void>((resolve) =>
                    setTimeout(resolve, wheelAckDelay),
                  );
                await gate;
              }
              socket.send(JSON.stringify({ kind: 'ack', seq: message.seq }));
            } else if (message.kind === 'control') {
              expect(message.control.fence).toBe(browserView!.fence);
              if (message.control.action === 'return') {
                returnRequests.push(message.control.saveLoginOrigin);
                if (dropNextReturn) {
                  dropNextReturn = false;
                  void socket.close({ code: 1012 });
                  return;
                }
                await returnGate;
              }
              browserView = {
                ...browserView!,
                fence: browserView!.fence + 1,
                mode:
                  message.control.action === 'takeover'
                    ? 'human'
                    : message.control.action === 'return'
                      ? 'agent'
                      : 'closed',
              };
              void socket.close({ code: 1000 });
            }
          });
        },
      );
    await context.addInitScript((clock) => {
      Date.now = () => Date.parse(clock);
      // The reviewed child helper uses this older fixture name. Delegate only
      // to the existing owner public navigation; no product/store replacement.
      Object.defineProperty(window, '__allriceCompositionTest', {
        configurable: true,
        get: () =>
          window.__allricePanelsIntegration
            ? {
                openSession: (id: string) =>
                  window.__allricePanelsIntegration!.openSession(
                    id as Parameters<PanelsIntegration['openSession']>[0],
                  ),
                setTheme: (mode: 'light' | 'dark') =>
                  window.__allricePanelsIntegration!.setTheme(mode),
              }
            : undefined,
      });
    }, panelsClock);
    if (task.name.includes('pending native history'))
      await context.addInitScript(() => {
        window.__holdNativeHistory = true;
      });
    if (browserView)
      await context.addInitScript(() => {
        window.__sidebarBrowserFixture = true;
      });
    page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', (error) => runtimeErrors.push(error.message));
    await page.route('**/api/v1/**', async (route) => {
      const request = route.request(),
        url = new URL(request.url());
      if (browserView && url.pathname === '/api/v1/d-entry/sidebar-browser') {
        if (request.method() === 'POST') {
          const origin = request.postDataJSON().origin;
          savedLogins = savedLogins.filter(
            (login) => origin !== null && login.origin !== origin,
          );
        }
        await route.fulfill({
          json: url.searchParams.has('view')
            ? { logins: savedLogins }
            : { view: browserView },
        });
        return;
      }
      if (request.method() !== 'GET') {
        await route.fulfill({
          status: 403,
          json: { error: { code: 'SYNTHETIC_READ_ONLY' } },
        });
        return;
      }
      const data = createSyntheticPanelsData('list');
      if (url.pathname === '/api/v1/references/publications')
        await route.fulfill({ json: data.catalog });
      else if (url.pathname === '/api/v1/workbench/files')
        await route.fulfill({ json: data.files });
      else
        await route.fulfill({
          status: 404,
          json: { error: { code: 'SYNTHETIC_NOT_PROVIDED' } },
        });
    });
    await page.goto(host.authUrl);
    const proceed = page.getByRole('button', { name: /^(Continue|继续)$/ });
    await proceed
      .waitFor({ state: 'visible', timeout: 5000 })
      .catch(() => undefined);
    if (await proceed.isVisible()) await proceed.click();
    await page.waitForFunction(
      () =>
        window.__allricePanelsIntegration?.evidence().nativeInputReady &&
        !!document.querySelector('[aria-label="工作台入口"]'),
    );
    await command('clearInput');
  });

  it(
    'opens and hands off the cloud sidebar in the native DSH workbench',
    { timeout: 30_000 },
    async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      page.on('console', (message) => {
        if (message.type() === 'error') wireTrace.push(message.text());
      });
      page.on('websocket', (socket) => {
        if (socket.url().includes('sidebar-browser')) {
          wireTrace.push(`opened ${socket.url()}`);
          socket.on('socketerror', (error) => wireTrace.push(error));
        }
      });
      sidebarJpeg = await sidebarImage(320, 180);
      await reachable(catalog(), '原生子智能体目录');
      await openSessionPanel(page);
      await subagentPanel(page).waitFor();
      await catalog().click();
      await subagentPanel(page).waitFor({ state: 'hidden' });
      const statusCard = page.locator('[data-allrice-sidebar-browser-card]');
      await page.setViewportSize({ width: 390, height: 844 });
      await command('renameSession', shortTitle);
      await settle(page);
      await nativeHeader(shortTitle, 390);
      expect(
        await entries()
          .getByRole('button', { name: '云端浏览器', exact: true })
          .count(),
      ).toBe(0);
      const group = (await entries().boundingBox())!;
      const titleBox = (await title(shortTitle).boundingBox())!;
      const toggleBox = (await corner().boundingBox())!;
      expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(group.x);
      expect(group.x + group.width).toBeLessThanOrEqual(toggleBox.x);
      const status = (await statusCard.boundingBox())!;
      const composer = (await page
        .locator('[data-composer-card]')
        .boundingBox())!;
      expect(status.x).toBeCloseTo(composer.x, 1);
      expect(status.width).toBeCloseTo(composer.width, 1);
      await reachable(
        statusCard.getByRole('button', { name: '查看浏览器' }),
        '查看浏览器',
      );
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(390);
      await shot('sidebar-browser-390-light-collapsed');

      await page.setViewportSize({ width: 1440, height: 900 });
      await openStart();
      for (const theme of ['light', 'dark'] as const) {
        await command('setTheme', theme);
        const icons = await Promise.all(
          ['交付成果', '企业资料', '云端浏览器'].map((name) =>
            card(name)
              .locator('svg')
              .first()
              .evaluate((icon) => ({
                width: icon.getAttribute('width'),
                height: icon.getAttribute('height'),
                background: getComputedStyle(icon.parentElement!)
                  .backgroundColor,
                color: getComputedStyle(icon).color,
                stroke: getComputedStyle(icon.firstElementChild!).strokeWidth,
                symbolStroke: icon.style.getPropertyValue(
                  '--workbench-icon-stroke-width',
                ),
              })),
          ),
        );
        for (const icon of icons) {
          expect([icon.width, icon.height, icon.background]).toEqual([
            '27',
            '27',
            'rgba(0, 0, 0, 0)',
          ]);
          expect(icon.symbolStroke || icon.stroke).toBe('1.75px');
        }
        expect(new Set(icons.map(({ color }) => color)).size).toBe(3);
        await shot('sidebar-browser-start-' + theme);
      }
      await card('云端浏览器').click();
      await tab('云端浏览器').waitFor();
      await reachable(catalog(), '原生子智能体目录');
      const browserTab = tab('云端浏览器');
      for (const width of [390, 1440]) {
        await page.setViewportSize({
          width,
          height: width === 390 ? 844 : 900,
        });
        for (const theme of ['light', 'dark'] as const) {
          await command('setTheme', theme);
          await expect
            .poll(() =>
              browserTab.evaluate((chip) => {
                const title = chip.querySelector('[data-dockkit-tab-title]')!;
                const close = chip.querySelector('[data-dockkit-tab-close]')!;
                const bounds = title.getBoundingClientRect();
                const closeBox = close.getBoundingClientRect();
                const text = document.createRange();
                text.selectNodeContents(title);
                const ink = text.getBoundingClientRect();
                return {
                  text: title.textContent,
                  fullyVisible:
                    ink.left >= bounds.left - 0.5 &&
                    ink.right <= bounds.right + 0.5,
                  separateClose: bounds.right <= closeBox.left,
                  mask: getComputedStyle(title).maskImage,
                  closeHit: close.contains(
                    document.elementFromPoint(
                      closeBox.left + closeBox.width / 2,
                      closeBox.top + closeBox.height / 2,
                    ),
                  ),
                };
              }),
            )
            .toEqual({
              text: '云端浏览器',
              fullyVisible: true,
              separateClose: true,
              mask: 'none',
              closeHit: true,
            });
          await shot('sidebar-browser-' + width + '-tab-' + theme);
        }
      }
      await command('setTheme', 'light');
      await page.setViewportSize({ width: 1440, height: 900 });
      const panel = page.getByRole('region', {
        name: '云端浏览器',
        exact: true,
      });
      await panel
        .getByRole('button', { name: '接管操作', exact: true })
        .waitFor();
      expect(
        await panel.evaluate((node) => {
          const surface = getComputedStyle(node.parentElement!);
          return { position: surface.position, minHeight: surface.minHeight };
        }),
      ).toEqual({ position: 'relative', minHeight: '0px' });
      await page
        .waitForFunction(
          () =>
            (
              document.querySelector(
                'canvas[aria-label="实时网页画面"]',
              ) as HTMLCanvasElement
            )?.width > 0,
          undefined,
          { timeout: 5000 },
        )
        .catch(async (error: unknown) => {
          await writeFile(
            join(artifacts, 'sidebar-wire.json'),
            JSON.stringify(
              {
                wireTrace,
                location: await page.evaluate(() => ({
                  url: location.href,
                  hidden: document.hidden,
                })),
              },
              null,
              2,
            ),
          );
          throw error;
        });
      await shot('sidebar-browser-1440-light-agent');
      const geometry = (selector: string) =>
        panel
          .getByRole('button', { name: selector, exact: true })
          .evaluate((node) => {
            const style = getComputedStyle(node);
            const swatch = document.createElement('canvas').getContext('2d')!;
            swatch.fillStyle = style.backgroundColor;
            swatch.fillRect(0, 0, 1, 1);
            return {
              height: node.getBoundingClientRect().height,
              radius: style.borderRadius,
              foreground: style.color,
              fill: Array.from(swatch.getImageData(0, 0, 1, 1).data),
            };
          });
      const takeover = await geometry('接管操作');
      expect(takeover).toEqual({
        height: 28,
        radius: '8px',
        foreground: 'rgb(255, 255, 255)',
        fill: [18, 19, 22, 255],
      });
      const viewerCount = () =>
        wireTrace.filter((event) => event === 'fixture attached').length;
      const viewers = viewerCount();
      await sidebarSocket!.close({ code: sidebarBrowserViewerReplaced });
      await panel.getByText('已在其他窗口打开', { exact: true }).waitFor();
      // An automatic reconnect would race the explicit action and add a second
      // attached transport. Let the initial reconnect delay elapse first.
      await page.waitForTimeout(1250);
      expect(viewerCount()).toBe(viewers);
      await panel.getByRole('button', { name: '重新接管查看' }).click();
      await expect.poll(viewerCount).toBe(viewers + 1);
      await expect
        .poll(() => panel.getByRole('button', { name: '接管操作' }).isEnabled())
        .toBe(true);

      browserView = {
        ...browserView!,
        mode: 'login',
        fence: browserView!.fence + 1,
      };
      await sidebarSocket!.close({ code: 1000 });
      await panel.getByText('需要登录后继续', { exact: true }).waitFor();
      await shot('sidebar-browser-1440-light-login');
      await panel
        .getByRole('button', { name: '接管操作', exact: true })
        .last()
        .click();
      await panel.getByText('隐私保护中', { exact: true }).waitFor();
      await page.mouse.move(24, 130);
      await expect.poll(() => geometry('交还给 AI')).toEqual(takeover);
      const giveBack = panel.getByRole('button', {
        name: '交还给 AI',
        exact: true,
      });
      const canvas = panel.locator('canvas');
      const bitmapSize = () =>
        canvas.evaluate((node) => {
          const { width, height } = node as HTMLCanvasElement;
          return { width, height };
        });
      const currentSizePainted = () =>
        canvas.evaluate((node) => {
          const paint = node as HTMLCanvasElement;
          return (
            paint.width > 0 &&
            Math.abs(
              paint.width * node.clientHeight - paint.height * node.clientWidth,
            ) <=
              2 * Math.max(node.clientWidth, node.clientHeight)
          );
        });
      const menu = panel.getByRole('button', { name: '浏览器更多操作' });
      const enlarge = page.getByRole('button', { name: '放大', exact: true });
      const refresh = panel.getByRole('button', {
        name: '刷新网页',
        exact: true,
      });
      const inputSink = panel.getByRole('textbox', { name: '网页键盘输入' });
      await expect.poll(currentSizePainted).toBe(true);
      await expect.poll(() => refresh.isEnabled()).toBe(true);
      const originalBitmap = await bitmapSize();
      await canvas.click();
      expect(
        await inputSink.evaluate((node) => node === document.activeElement),
      ).toBe(true);
      const releaseViewportAck = Promise.withResolvers<void>();
      let expandedBitmap: SidebarBrowserViewportSize | undefined;
      viewportAckGate = (size) => {
        expandedBitmap = fitSidebarBrowserScreencast(size);
        return releaseViewportAck.promise;
      };
      try {
        await page.setViewportSize({ width: 1440, height: 980 });
        await expect.poll(() => expandedBitmap).toBeDefined();
        expect(expandedBitmap).not.toEqual(originalBitmap);
        await expect.poll(() => refresh.isDisabled()).toBe(true);
        const keyboard = await context.newCDPSession(page);
        try {
          await keyboard.send('Input.imeSetComposition', {
            text: 'weifa',
            selectionStart: 5,
            selectionEnd: 5,
          });
          expect(await inputSink.inputValue()).toBe('weifa');
          await keyboard.send('Input.insertText', { text: '未发' });
          await expect.poll(() => inputSink.inputValue()).toBe('');
          expect(
            browserInput.filter(
              ({ type }) =>
                type === 'composition' || type === 'commit' || type === 'text',
            ),
          ).toEqual([]);
        } finally {
          await keyboard.detach();
        }
        await menu.click();
        await expect.poll(() => enlarge.isDisabled()).toBe(true);
        expect(await bitmapSize()).toEqual(originalBitmap);
      } finally {
        viewportAckGate = undefined;
        releaseViewportAck.resolve();
      }
      await expect.poll(bitmapSize).toEqual(expandedBitmap);
      await expect.poll(currentSizePainted).toBe(true);
      await expect.poll(() => enlarge.isEnabled()).toBe(true);
      await expect.poll(() => refresh.isEnabled()).toBe(true);
      await page.keyboard.press('Escape');
      await page.setViewportSize({ width: 1440, height: 900 });
      await expect.poll(bitmapSize).toEqual(originalBitmap);
      await expect.poll(currentSizePainted).toBe(true);
      await expect.poll(() => refresh.isEnabled()).toBe(true);
      await refresh.click();
      await expect
        .poll(() => browserInput.filter(({ type }) => type === 'refresh'))
        .toEqual([{ type: 'refresh' }]);
      await expect.poll(() => refresh.isEnabled()).toBe(true);
      await menu.click();
      failNextZoom = true;
      await enlarge.click();
      await panel
        .getByText('此次输入未确认，请核对页面。', { exact: true })
        .waitFor();
      await page.getByText('100%', { exact: true }).waitFor();
      await enlarge.click();
      await page.getByText('125%', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      const priorViewer = sidebarSocket!;
      await priorViewer.close({ code: 1012 });
      await expect
        .poll(() => sidebarSocket !== priorViewer, { timeout: 7000 })
        .toBe(true);
      await expect.poll(() => giveBack.isEnabled()).toBe(true);
      await menu.click();
      await page.getByText('125%', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await expect
        .poll(() => giveBack.isEnabled(), { timeout: 7000 })
        .toBe(true);
      await inputSink.evaluate((input) => {
        const events: string[] = [];
        for (const type of [
          'focus',
          'blur',
          'compositionstart',
          'compositionupdate',
          'compositionend',
          'input',
        ]) {
          input.addEventListener(type, (event) => {
            events.push(type + '/' + ((event as InputEvent).data ?? ''));
            input.dataset.imeEvents = JSON.stringify(events);
          });
        }
      });
      await expect.poll(currentSizePainted).toBe(true);
      await expect.poll(() => refresh.isEnabled()).toBe(true);
      await panel.locator('canvas[aria-label="实时网页画面"]').click();
      const keyboard = await context.newCDPSession(page);
      try {
        await keyboard.send('Input.imeSetComposition', {
          text: 'nihao',
          selectionStart: 5,
          selectionEnd: 5,
        });
        await expect
          .poll(() =>
            browserInput.some(
              (event) => event.type === 'composition' && event.text === 'nihao',
            ),
          )
          .toBe(true);
        await keyboard.send('Input.insertText', { text: '你好' });
        await keyboard.send('Input.insertText', { text: ' AllRice' });
        await expect
          .poll(() =>
            browserInput.filter(
              ({ type }) => type === 'commit' || type === 'text',
            ),
          )
          .toEqual([
            { type: 'commit', text: '你好' },
            { type: 'text', text: ' AllRice' },
          ]);
        expect(
          await inputSink.evaluate((node) => node === document.activeElement),
        ).toBe(true);
        expect(browserInput.some(({ type }) => type === 'blur')).toBe(false);
      } catch (error) {
        await writeFile(
          join(artifacts, 'sidebar-ime-events.json'),
          JSON.stringify(
            {
              native: await inputSink.getAttribute('data-ime-events'),
              browserInput,
            },
            null,
            2,
          ),
        );
        throw error;
      } finally {
        await keyboard.detach();
      }
      await inputSink.blur();
      await expect
        .poll(() => browserInput.some(({ type }) => type === 'blur'))
        .toBe(true);
      await sidebarSocket!.close({ code: sidebarBrowserViewerReplaced });
      await panel.getByRole('button', { name: '重新接管查看' }).click();
      await expect.poll(() => giveBack.isEnabled()).toBe(true);
      await expect.poll(currentSizePainted).toBe(true);
      await expect.poll(() => refresh.isEnabled()).toBe(true);
      const previousWheels = browserInput.filter(
        ({ type }) => type === 'wheel',
      ).length;
      const connectedViewers = viewerCount();
      const expectedWheels = Array.from({ length: 72 }, (_, index) =>
        index < 36 ? -120 : 120,
      );
      const scroll = (deltas: number[], interval = 0) =>
        canvas.evaluate(
          async (node, { deltas, interval }) => {
            const bounds = node.getBoundingClientRect();
            for (const deltaY of deltas) {
              node.dispatchEvent(
                new WheelEvent('wheel', {
                  deltaY,
                  clientX: bounds.left + bounds.width / 2,
                  clientY: bounds.top + bounds.height / 2,
                  cancelable: true,
                }),
              );
              if (interval)
                await new Promise<void>((resolve) =>
                  setTimeout(resolve, interval),
                );
            }
          },
          { deltas, interval },
        );
      wheelAckDelay = 8;
      await scroll(expectedWheels, 16);
      await expect
        .poll(() =>
          browserInput
            .filter((event) => event.type === 'wheel')
            .slice(previousWheels)
            .map(({ dy }) => dy),
        )
        .toEqual(expectedWheels);
      expect(viewerCount()).toBe(connectedViewers);
      wheelAckDelay = 0;
      await shot('sidebar-browser-1440-light-human');
      await page.setViewportSize({ width: 1280, height: 800 });
      await shot('sidebar-browser-1280-light-human');
      await page.setViewportSize({ width: 390, height: 844 });
      await command('setTheme', 'dark');
      await expect
        .poll(() =>
          canvas.evaluate((node) => {
            const surface = node as HTMLCanvasElement;
            return surface.width > 0 && surface.height > surface.width;
          }),
        )
        .toBe(true);
      await shot('sidebar-browser-390-dark-human');
      const saveLogin = panel.getByRole('checkbox', {
        name: '保存此站点的登录状态',
      });
      await saveLogin.check();
      browserView = { ...browserView!, address: 'https://another.test/' };
      sidebarSocket!.send(JSON.stringify({ kind: 'state', view: browserView }));
      await panel.getByText('another.test/', { exact: true }).waitFor();
      expect(await saveLogin.isChecked()).toBe(false);

      const overloadedAck = Promise.withResolvers<void>();
      wheelAckGate = overloadedAck.promise;
      try {
        await scroll(expectedWheels);
        await panel.getByText('连接较慢，请核对页面后继续输入。').waitFor();
        await expect
          .poll(viewerCount, { timeout: 7000 })
          .toBe(connectedViewers + 1);
        await expect.poll(() => giveBack.isEnabled()).toBe(true);
        expect(returnRequests).toEqual([]);
      } finally {
        overloadedAck.resolve();
        wheelAckGate = undefined;
      }

      await expect.poll(currentSizePainted).toBe(true);
      await expect.poll(() => refresh.isEnabled()).toBe(true);
      dropNextReturn = true;
      const lastAck = Promise.withResolvers<void>();
      const inputsBeforeReturn = browserInput.length;
      wheelAckGate = lastAck.promise;
      try {
        await scroll([120]);
        await expect
          .poll(() => browserInput.slice(inputsBeforeReturn))
          .toEqual([expect.objectContaining({ type: 'wheel', dy: 120 })]);
        await giveBack.click();
        expect(await giveBack.isDisabled()).toBe(true);
        await settle(page);
        expect(returnRequests).toEqual([]);
      } finally {
        lastAck.resolve();
        wheelAckGate = undefined;
      }
      await expect.poll(() => returnRequests.slice()).toEqual([null]);
      // The first return never reached the owner. The original human fence
      // becomes actionable after reconnect, without replaying that return.
      await expect
        .poll(() => giveBack.isEnabled(), { timeout: 7000 })
        .toBe(true);
      expect(returnRequests).toEqual([null]);
      await saveLogin.check();
      const finishReturn = Promise.withResolvers<void>();
      returnGate = finishReturn.promise;
      try {
        await giveBack.click();
        await expect
          .poll(() => returnRequests.slice())
          .toEqual([null, 'https://another.test']);
        expect(await giveBack.isDisabled()).toBe(true);
        const inputs = browserInput.length;
        await canvas.dispatchEvent('pointermove', {
          clientX: 150,
          clientY: 150,
        });
        await canvas.dispatchEvent('wheel', {
          deltaY: 120,
          clientX: 150,
          clientY: 150,
        });
        await settle(page);
        expect(browserInput).toHaveLength(inputs);
      } finally {
        finishReturn.resolve();
        returnGate = undefined;
      }
      await panel.getByText('已交还给 AI', { exact: true }).waitFor();
      await shot('sidebar-browser-390-dark-return');
      await page.setViewportSize({ width: 1440, height: 900 });
      await command('setTheme', 'light');
      browserView = {
        ...browserView!,
        mode: 'queued',
        occupyingEmployee: null,
      };
      await sidebarSocket!.close({ code: 1000 });
      await panel.getByText('等待浏览器任务启动', { exact: true }).waitFor();
      expect(await panel.getByText('结束后自动为你接力').count()).toBe(0);
      const sessionCard = statusCard;
      await sessionCard
        .getByText('云端浏览器 · 等待启动', { exact: true })
        .click();
      await sessionCard
        .getByText('可在右栏查看页面与当前进度', { exact: true })
        .waitFor();
      expect(
        await sessionCard.getByText('当前浏览结束后自动为你接力').count(),
      ).toBe(0);
      browserView = { ...browserView, occupyingEmployee: '自媒体内容官' };
      await panel.getByText('云端浏览器正由 自媒体内容官 使用中').waitFor();
      await sessionCard
        .getByText('云端浏览器 · 等待接力', { exact: true })
        .waitFor();
      await sessionCard
        .getByText('当前浏览结束后自动为你接力', { exact: true })
        .waitFor();
      await shot('sidebar-browser-1440-light-queue');
      browserView = { ...browserView, mode: 'closed' };
      await panel.getByText('云端实例已释放', { exact: true }).waitFor();
      await shot('sidebar-browser-1440-light-closed');
      await page.setViewportSize({ width: 390, height: 844 });
      const editor = page
        .locator('[data-composer-input]')
        .filter({ visible: true });
      await editor.fill('这段草稿继续保留');
      const beforeOpen = await command('input');
      await panel
        .getByRole('button', { name: '手动打开浏览器', exact: true })
        .click();
      const openSite = page.getByRole('dialog', { name: '打开云端浏览器' });
      const siteInput = openSite.getByRole('textbox', { name: '网站地址' });
      await siteInput.fill('http://example.com');
      await openSite.getByRole('button', { name: '由当前员工打开' }).click();
      await openSite.getByRole('alert').waitFor();
      expect(await siteInput.inputValue()).toBe('http://example.com');
      expect(await command('input')).toEqual(beforeOpen);
      await siteInput.fill('xiaohongshu.com');
      expect(await siteInput.getAttribute('inputmode')).toBe('url');
      await shot('sidebar-browser-390-open-site');
      await openSite.getByRole('button', { name: '取消', exact: true }).click();
      await openSite.waitFor({ state: 'hidden' });
      expect(await command('input')).toEqual(beforeOpen);
      await page.setViewportSize({ width: 1440, height: 900 });
      await panel.getByRole('button', { name: '浏览器更多操作' }).click();
      await page.getByRole('button', { name: '已保存的登录状态' }).click();
      const dialog = page.getByRole('dialog', { name: '已保存的登录状态' });
      await dialog.getByText('climate-archive.test', { exact: true }).waitFor();
      await shot('sidebar-browser-1440-light-logins');
      await dialog
        .getByRole('button', { name: '清除 climate-archive.test 的登录态' })
        .click();
      await dialog.getByRole('button', { name: '确认清除' }).click();
      await dialog.getByText('暂无已保存的登录状态', { exact: true }).waitFor();
      expect(runtimeErrors).toEqual([]);
    },
  );
  afterEach(async (test) => {
    if (test.task.result?.state === 'fail') {
      const id = test.task.id.replace(/\W/g, '-');
      await shot(`first-failure-${id}`);
      await writeFile(
        join(artifacts, `first-failure-${id}.json`),
        JSON.stringify(
          {
            test: test.task.name,
            errors: runtimeErrors,
            evidence: await command('evidence').catch(String),
            sessionPanel: await page.locator('body').evaluate((body) => ({
              toggle: body.querySelector('[data-session-panel-toggle]')
                ?.outerHTML,
              panel: body.querySelector('[data-session-panel]')?.textContent,
              probes: body.querySelectorAll('[data-session-panel-probe]')
                .length,
              sections: Array.from(
                body.querySelectorAll('[data-session-panel-section]'),
                (section) => section.getAttribute('data-session-panel-section'),
              ),
            })),
          },
          null,
          2,
        ),
      );
    }
    await context?.close();
    await writeFile(
      join(artifacts, 'runtime-errors.json'),
      JSON.stringify(runtimeErrors, null, 2),
    );
  });
  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      await host?.close();
    }
  });

  for (const viewport of [
    { width: 1440, height: 1000 },
    { width: 1280, height: 900 },
    { width: 390, height: 844 },
    { width: 740, height: 360 },
  ])
    for (const theme of ['light', 'dark'] as const) {
      it(`keeps controls in native order, opens Start, switches panels and returns closed ${viewport.width}x${viewport.height} ${theme}`, async () => {
        const { width, height } = viewport;
        const mobile = width < 768;
        await page.setViewportSize({ width, height });
        await command('setTheme', theme);
        await settle(page);
        await command('renameSession', shortTitle);
        await nativeHeader(shortTitle, width);
        const headerMetrics = await page
          .locator('header[data-window-drag]')
          .evaluate((node) => ({
            top: node.getBoundingClientRect().top,
            bottom: node.getBoundingClientRect().bottom,
            borderBottomWidth: getComputedStyle(node).borderBottomWidth,
          }));
        expect(headerMetrics.top).toBe(0);
        expect(headerMetrics.borderBottomWidth).toBe('1px');
        const shortMetrics = await title(shortTitle).evaluate((node) => ({
          clientWidth: node.clientWidth,
          scrollWidth: node.scrollWidth,
        }));
        expect(shortMetrics.scrollWidth).toBeLessThanOrEqual(
          shortMetrics.clientWidth,
        );
        // Exercise native log-backed title projection, never patch title DOM.
        // The Host may truncate input; exact matching follows its accepted title.
        const renamed = await page.evaluate(
          (value) => window.__allricePanelsIntegration!.renameSession(value),
          longTitle,
        );
        if (!renamed.ok)
          throw Error(`Native title rename failed: ${renamed.error.code}`);
        const acceptedLongTitle = renamed.value.title;
        await nativeHeader(acceptedLongTitle, width);
        const longMetrics = await title(acceptedLongTitle).evaluate((node) => {
          const style = getComputedStyle(node);
          return {
            clientWidth: node.clientWidth,
            scrollWidth: node.scrollWidth,
            overflow: style.overflowX,
            textOverflow: style.textOverflow,
            whiteSpace: style.whiteSpace,
          };
        });
        expect(longMetrics).toMatchObject({
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        });
        expect(longMetrics.clientWidth).toBeGreaterThan(0);
        expect(longMetrics.scrollWidth).toBeGreaterThan(
          longMetrics.clientWidth,
        );
        await command('renameSession', shortTitle);
        await nativeHeader(shortTitle, width);
        await writeFile(
          join(artifacts, `title-geometry-${width}x${height}-${theme}.json`),
          JSON.stringify({ shortMetrics, longMetrics }, null, 2),
        );
        expect(await page.getByText('标准模式', { exact: true }).count()).toBe(
          0,
        );
        await assertWorkbenchEntriesVisible();
        const launchers = entries().getByRole('button');
        expect(
          (
            await launchers.evaluateAll((nodes) =>
              nodes.map((node) => node.getAttribute('aria-label')),
            )
          ).map((label) => label?.split('，')[0]),
        ).toEqual(labels);
        const countBox = (await catalog().boundingBox())!,
          firstBox = (await launchers.first().boundingBox())!,
          lastBox = (await launchers.last().boundingBox())!,
          cornerBox = (await corner().boundingBox())!;
        expect(countBox.x + countBox.width).toBeLessThanOrEqual(firstBox.x);
        expect(lastBox.x + lastBox.width).toBeLessThanOrEqual(cornerBox.x);
        await openSessionPanel(page);
        const tree = subagentPanel(page);
        await tree.waitFor();
        await catalog().click();
        await tree.waitFor({ state: 'hidden' });
        await shot(`topbar-closed-${width}x${height}-${theme}`);
        await openStart();
        const stripMetrics = await right()
          .locator('[data-dockkit-strip]')
          .first()
          .evaluate((strip) => ({
            height: Math.round(strip.getBoundingClientRect().height),
            bottom: Math.round(strip.getBoundingClientRect().bottom),
            borderBottomWidth: getComputedStyle(strip).borderBottomWidth,
          }));
        expect(stripMetrics).toEqual({
          height: 38,
          bottom: 38,
          borderBottomWidth: '1px',
        });
        if (!mobile) expect(headerMetrics.bottom).toBe(stripMetrics.bottom);
        const cards = right()
          .getByRole('button')
          .filter({ has: page.locator('strong') });
        expect(await cards.locator('strong').allTextContents()).toEqual(labels);
        expect(await cards.locator('small').allTextContents()).toEqual(
          descriptions,
        );
        for (const description of descriptions)
          expect(
            await right().getByText(description, { exact: true }).isVisible(),
          ).toBe(true);
        expect(
          await page.getByRole('button', { name: /新建终端/ }).count(),
        ).toBe(0);
        await shot(`start-${width}x${height}-${theme}`);
        for (const [index, kind] of kinds.entries()) {
          if (index > 0) {
            await collapse();
            await openStart();
          }
          await card(labels[index]!).click();
          await page.waitForFunction(
            (kind) =>
              window.__allricePanelsIntegration!.evidence().activeKind ===
              `allrice-employee-panels.${kind}`,
            kind,
          );
          await tab(labels[index]!).waitFor();
          if (index === 0)
            await shot(`topbar-open-${width}x${height}-${theme}`);
        }
        expect(
          await right()
            .getByRole('button', { name: '分栏', exact: true })
            .count(),
        ).toBe(1);
        expect(await right().locator('[data-sidebar-right-mode]').count()).toBe(
          1,
        );
        expect(
          await right()
            .getByRole('button', { name: '收起右侧边栏', exact: true })
            .count(),
        ).toBe(1);
        if (!mobile) {
          await assertWorkbenchEntriesVisible();
          for (const [index, kind] of kinds.entries()) {
            await entries()
              .getByRole('button', {
                name: new RegExp(`^${labels[index]}(?:，|$)`),
              })
              .click();
            await page.waitForFunction(
              (kind) =>
                window.__allricePanelsIntegration!.evidence().activeKind ===
                `allrice-employee-panels.${kind}`,
              kind,
            );
            await assertWorkbenchEntriesVisible();
          }
        }
        await collapse();
        await assertWorkbenchEntriesVisible();
        await nativeHeader(shortTitle, width);
        if (mobile) {
          // The mobile topbar opens the selected workbench pane directly.
          await entries()
            .getByRole('button', { name: /^企业资料(?:，|$)/ })
            .click();
          await page.waitForFunction(
            () =>
              window.__allricePanelsIntegration!.evidence().activeKind ===
              'allrice-employee-panels.materials',
          );
          await collapse();
          await assertWorkbenchEntriesVisible();
        }
        await openStart(); // Reopening after a selected business tab must be Start.
        await collapse();
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth > innerWidth,
          ),
        ).toBe(false);
        expect(runtimeErrors).toEqual([]);
      });
    }

  it('pins the chat header at top=0 while scrolling a long transcript at 390x844', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await command('setTheme', 'light');
    await settle(page);
    await command('renameSession', shortTitle);
    await assertWorkbenchEntriesVisible();
    try {
      // Inject a tall spacer inside the message scroller so scrollTop > 400 exercises real scroll lock.
      const scrolled = await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>(
          '[data-conversation-variant="main"] > [data-slot="conversation.hero.frame"] [data-conversation-scroll]',
        );
        if (!scroller) return null;
        const spacer = document.createElement('div');
        spacer.dataset.stickyScrollProbe = '';
        spacer.style.height = '1800px';
        spacer.style.flexShrink = '0';
        scroller.prepend(spacer);
        scroller.scrollTop = 600;
        const header = document.querySelector<HTMLElement>(
          'header[data-window-drag]',
        );
        const headerRect = header?.getBoundingClientRect();
        return {
          scrollerTop: scroller.scrollTop,
          docScrollTop: document.documentElement.scrollTop,
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          headerTop: headerRect?.top ?? -1,
          headerBorderBottom: header
            ? getComputedStyle(header).borderBottomWidth
            : '',
        };
      });
      expect(scrolled).toEqual({
        scrollerTop: 600,
        docScrollTop: 0,
        overflowX: false,
        headerTop: 0,
        headerBorderBottom: '1px',
      });
      await assertWorkbenchEntriesVisible();
      await reachable(corner(), '原生侧栏总开关');
      await shot('topbar-sticky-scrolled-390-light');
      expect(runtimeErrors).toEqual([]);
    } finally {
      await page.evaluate(() => {
        document.querySelector('[data-sticky-scroll-probe]')?.remove();
      });
    }
  });

  for (const theme of ['light', 'dark'] as const) {
    it(`pins composer above shrunk iOS visualViewport without outer scroll at 390x844 ${theme}`, async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await command('setTheme', theme);
      await settle(page);
      await command('renameSession', shortTitle);

      const metrics = await page.evaluate(async () => {
        const vv = window.visualViewport;
        if (!vv) return null;
        const origHeight = Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(vv),
          'height',
        );
        const origOffsetTop = Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(vv),
          'offsetTop',
        );
        let mockHeight = 500;
        let mockOffsetTop = 44;
        Object.defineProperty(vv, 'height', {
          configurable: true,
          get: () => mockHeight,
        });
        Object.defineProperty(vv, 'offsetTop', {
          configurable: true,
          get: () => mockOffsetTop,
        });
        try {
          const scroller = document.querySelector<HTMLElement>(
            '[data-conversation-variant="main"][data-content-phase="active"] > [data-slot="conversation.hero.frame"] [data-conversation-scroll]',
          );
          const seat = scroller?.querySelector<HTMLElement>(
            '[data-composer-seat]',
          );
          const root = scroller?.closest<HTMLElement>('#app, #root');
          if (!scroller || !seat || !root)
            throw Error('Missing active DSH viewport');
          const input = seat.querySelector<HTMLElement>(
            'textarea, [contenteditable]:not([contenteditable="false"])',
          );
          if (!input) throw Error('Missing native composer');
          input.focus();
          const measure = async (height: number, offset: number) => {
            mockHeight = height;
            mockOffsetTop = offset;
            vv.dispatchEvent(new Event('resize'));
            vv.dispatchEvent(new Event('scroll'));
            await new Promise<void>((r) =>
              requestAnimationFrame(() => requestAnimationFrame(() => r())),
            );
            const app = root.getBoundingClientRect();
            const seatBox = seat.getBoundingClientRect();
            const field = input.getBoundingClientRect();
            return {
              focused: document.activeElement === input,
              width: field.width,
              height: field.height,
              seatHeight: seatBox.height,
              appDelta: app.top - offset,
              heightDelta: app.height - height,
              bottomDelta: seatBox.bottom - (offset + height),
              inputTop: field.top - offset,
              inputBottom: field.bottom - offset - height,
              scroll: window.scrollY,
            };
          };
          vv.dispatchEvent(new Event('resize'));
          vv.dispatchEvent(new Event('scroll'));
          await new Promise<void>((r) =>
            requestAnimationFrame(() => requestAnimationFrame(() => r())),
          );
          const cssVar = document.documentElement.style.getPropertyValue(
            '--ar-viewport-height',
          );
          const appRect = root.getBoundingClientRect();
          const seatRect = seat.getBoundingClientRect();
          const whileOpen = {
            cssVar,
            appHeight: Math.round(appRect.height),
            seatTop: Math.round(seatRect.top),
            seatBottom: Math.round(seatRect.bottom - vv.offsetTop),
            windowScrollY: Math.round(window.scrollY),
            scrollerOverflowY: getComputedStyle(scroller).overflowY,
          };

          const candidateBar = [
            await measure(500, 44),
            await measure(451.5, 62.25),
            await measure(500, 44),
          ];
          await measure(500, window.innerHeight);
          const overscrollTop =
            document.documentElement.style.getPropertyValue(
              '--ar-viewport-top',
            );
          // Pinch-zoom (scale > 1) must NOT clamp --ar-viewport-height or lock shrunk mode.
          const origScale = Object.getOwnPropertyDescriptor(
            Object.getPrototypeOf(vv),
            'scale',
          );
          let mockScale = 1.5;
          Object.defineProperty(vv, 'scale', {
            configurable: true,
            get: () => mockScale,
          });
          let whilePinchZoomed: { cssVar: string; shrunk: boolean };
          try {
            mockHeight = 500;
            mockOffsetTop = 100;
            vv.dispatchEvent(new Event('resize'));
            await new Promise<void>((r) =>
              requestAnimationFrame(() => requestAnimationFrame(() => r())),
            );
            whilePinchZoomed = {
              cssVar: document.documentElement.style.getPropertyValue(
                '--ar-viewport-height',
              ),
              shrunk: 'arViewportShrunk' in document.documentElement.dataset,
            };
          } finally {
            mockScale = 1;
            if (origScale) Object.defineProperty(vv, 'scale', origScale);
            else delete (vv as unknown as Record<string, unknown>).scale;
          }

          // Close keyboard -> viewport restores cleanly.
          input.blur();
          mockHeight = window.innerHeight;
          mockOffsetTop = 0;
          vv.dispatchEvent(new Event('resize'));
          await new Promise<void>((r) =>
            requestAnimationFrame(() => requestAnimationFrame(() => r())),
          );
          const restoredVar = document.documentElement.style.getPropertyValue(
            '--ar-viewport-height',
          );
          return {
            whileOpen,
            overscrollTop,
            whilePinchZoomed,
            restoredVar,
            candidateBar,
            closed: await measure(window.innerHeight, 0),
            restoredTop:
              document.documentElement.style.getPropertyValue(
                '--ar-viewport-top',
              ),
          };
        } finally {
          if (origHeight) Object.defineProperty(vv, 'height', origHeight);
          else delete (vv as unknown as Record<string, unknown>).height;
          if (origOffsetTop)
            Object.defineProperty(vv, 'offsetTop', origOffsetTop);
          else delete (vv as unknown as Record<string, unknown>).offsetTop;
          vv.dispatchEvent(new Event('resize'));
        }
      });

      expect(metrics).not.toBeNull();
      expect(metrics!.overscrollTop).toBe('344px');
      expect(metrics!.whileOpen.cssVar).toBe('500px');
      expect(metrics!.whileOpen.appHeight).toBe(500);
      expect(metrics!.whileOpen.windowScrollY).toBe(0);
      expect(metrics!.whileOpen.seatTop).toBeGreaterThanOrEqual(0);
      expect(metrics!.whileOpen.seatBottom).toBeLessThanOrEqual(501);
      expect(metrics!.whileOpen.scrollerOverflowY).toBe('auto');
      expect(metrics!.whilePinchZoomed).toEqual({ cssVar: '', shrunk: false });
      expect(metrics!.restoredVar).toBe('');
      expect(metrics!.restoredTop).toBe('');
      expect(metrics!.closed.focused).toBe(false);
      const inputInset = metrics!.closed.inputBottom;
      for (const sample of metrics!.candidateBar) {
        expect(sample.focused).toBe(true);
        // Keep the native composer's own padding, with no keyboard-sized gap.
        expect(Math.abs(sample.inputBottom - inputInset)).toBeLessThanOrEqual(
          0.5,
        );
      }
      for (const sample of [...metrics!.candidateBar, metrics!.closed]) {
        expect(sample.width).toBeGreaterThan(0);
        expect(sample.height).toBeGreaterThan(0);
        expect(sample.seatHeight).toBeGreaterThan(0);
        expect(Math.abs(sample.appDelta)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(sample.heightDelta)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(sample.bottomDelta)).toBeLessThanOrEqual(0.5);
        expect(sample.inputTop).toBeGreaterThanOrEqual(0);
        expect(sample.inputBottom).toBeLessThanOrEqual(0);
        expect(sample.scroll).toBe(0);
      }
      expect(runtimeErrors).toEqual([]);
    });
  }

  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    for (const theme of ['light', 'dark'] as const) {
      it(`shows centered floating scroll-to-bottom button in active conversation and scrolls back to bottom ${viewport.width}x${viewport.height} ${theme}`, async () => {
        await page.setViewportSize(viewport);
        await command('setTheme', theme);
        await settle(page);
        await command('renameSession', shortTitle);

        const scrollBtn = page.getByRole('button', {
          name: '回到底部',
          exact: true,
        });
        try {
          // Ensure active conversation has long scrollable content and starts at bottom.
          const setup = await page.evaluate(async () => {
            const content = document.querySelector<HTMLElement>(
              '[data-conversation-content][data-content-phase="active"]',
            );
            const scroller = content?.querySelector<HTMLElement>(
              ':scope > [data-slot="conversation.hero.frame"] [data-conversation-scroll]',
            );
            if (!content || !scroller) return null;
            const priorPhase = content.getAttribute('data-content-phase');
            const flow = scroller.querySelector<HTMLElement>(
              '[data-chat-flow]:not([data-chat-flow] [data-chat-flow])',
            );
            if (!flow) throw Error('Missing DSH flow');
            const spacer = document.createElement('div');
            spacer.dataset.scrollBottomProbe = '';
            spacer.style.height = '2400px';
            spacer.style.flexShrink = '0';
            flow.append(spacer);
            scroller.scrollTop = scroller.scrollHeight;
            scroller.dispatchEvent(new Event('scroll'));
            await new Promise<void>((r) =>
              requestAnimationFrame(() => requestAnimationFrame(() => r())),
            );
            return { priorPhase };
          });
          expect(setup).toEqual({ priorPhase: 'active' });
          // Hidden when at bottom.
          await scrollBtn.waitFor({ state: 'hidden' });
          expect(await scrollBtn.isVisible()).toBe(false);

          // DSH has stopped following even at a short distance from the tail.
          await page.evaluate(() => {
            const scroller = document.querySelector<HTMLElement>(
              '[data-conversation-variant="main"][data-content-phase="active"] > [data-slot="conversation.hero.frame"] [data-conversation-scroll]',
            )!;
            scroller.scrollTop =
              scroller.scrollHeight - scroller.clientHeight - 50;
          });
          await page
            .locator(
              '[data-conversation-variant="main"][data-content-phase="active"] > [data-slot="conversation.hero.frame"] [data-conversation-scroll] button[aria-label="回到底部"]',
            )
            .waitFor({ state: 'attached' });
          await scrollBtn.waitFor({ state: 'visible' });
          await scrollBtn.click();
          await scrollBtn.waitFor({ state: 'hidden' });

          // Scroll farther up and verify placement above the composer.
          await page.evaluate(async () => {
            const scroller = document.querySelector<HTMLElement>(
              '[data-conversation-variant="main"][data-content-phase="active"] > [data-slot="conversation.hero.frame"] [data-conversation-scroll]',
            )!;
            scroller.scrollTop = 400;
            scroller.dispatchEvent(new Event('scroll'));
            await new Promise<void>((r) =>
              requestAnimationFrame(() => requestAnimationFrame(() => r())),
            );
          });
          await scrollBtn.waitFor({ state: 'visible' });

          const geometry = await page.evaluate(() => {
            const btn = document.querySelector<HTMLElement>(
              '[data-scroll-to-bottom]',
            )!;
            const scroller = document.querySelector<HTMLElement>(
              '[data-conversation-variant="main"][data-content-phase="active"] > [data-slot="conversation.hero.frame"] [data-conversation-scroll]',
            )!;
            const seat = document.querySelector<HTMLElement>(
              '[data-conversation-content][data-content-phase="active"] [data-composer-seat]',
            )!;
            const btnRect = btn.getBoundingClientRect();
            const scrollRect = scroller.getBoundingClientRect();
            const seatRect = seat.getBoundingClientRect();
            const style = getComputedStyle(btn);
            return {
              width: Math.round(btnRect.width),
              height: Math.round(btnRect.height),
              centerDeltaX: Math.abs(
                btnRect.left +
                  btnRect.width / 2 -
                  (scrollRect.left + scrollRect.width / 2),
              ),
              gapAboveSeat: Math.round(seatRect.top - btnRect.bottom),
              bg: style.backgroundColor,
              color: style.color,
              borderRadius: parseFloat(style.borderTopLeftRadius),
            };
          });
          expect(geometry.width).toBe(36);
          expect(geometry.height).toBe(36);
          expect(geometry.borderRadius).toBeGreaterThanOrEqual(18);
          expect(geometry.centerDeltaX).toBeLessThanOrEqual(2);
          expect(geometry.gapAboveSeat).toBeGreaterThanOrEqual(10);
          expect(geometry.gapAboveSeat).toBeLessThanOrEqual(14);
          expect(geometry.bg).not.toBe('rgba(0, 0, 0, 0)');
          expect(geometry.color).not.toBe(geometry.bg);

          await shot(`return-to-tail-${viewport.width}-${theme}`);
          const nativeFlow = page.locator(
            '[data-conversation-variant="main"][data-content-phase="active"] > [data-slot="conversation.hero.frame"] [data-conversation-scroll] [data-chat-following-tail] [data-chat-flow]:has(> [data-scroll-bottom-probe])',
          );
          expect(await nativeFlow.count()).toBe(0);
          const nativeAction = page.locator(
            '[data-conversation-variant="main"][data-content-phase="active"] > [data-slot="conversation.hero.frame"] [data-conversation-scroll] button[aria-label="回到底部"]',
          );
          await nativeAction.waitFor({ state: 'attached' });
          // DSH owns the actual click, history cancellation and followTail.
          await scrollBtn.click();
          await scrollBtn.waitFor({ state: 'hidden' });
          expect(await scrollBtn.isVisible()).toBe(false);
          const distanceAfter = await page.evaluate(() => {
            const scroller = document.querySelector<HTMLElement>(
              '[data-conversation-variant="main"][data-content-phase="active"] > [data-slot="conversation.hero.frame"] [data-conversation-scroll]',
            )!;
            return (
              scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
            );
          });
          expect(distanceAfter).toBeLessThanOrEqual(40);
          await nativeFlow.waitFor();
          for (const chunk of [210, 370]) {
            const previous = await nativeFlow.evaluate((flow, chunk) => {
              const scroller = flow.closest('[data-conversation-scroll]')!;
              const height = scroller.scrollHeight;
              const row = flow.querySelector<HTMLElement>(
                '[data-scroll-bottom-probe]',
              )!;
              row.append(document.createTextNode('流式追加'));
              row.style.height = row.offsetHeight + chunk + 'px';
              return height;
            }, chunk);
            await expect
              .poll(() =>
                nativeFlow.evaluate((flow) => {
                  const scroller = flow.closest('[data-conversation-scroll]')!;
                  return [
                    scroller.scrollHeight,
                    Math.abs(
                      scroller.scrollHeight -
                        scroller.scrollTop -
                        scroller.clientHeight,
                    ),
                  ];
                }),
              )
              .toEqual([previous + chunk, expect.closeTo(0, 0)]);
            expect(await scrollBtn.isVisible()).toBe(false);
          }
          expect(runtimeErrors).toEqual([]);
        } finally {
          await page.evaluate(() => {
            document.querySelector('[data-scroll-bottom-probe]')?.remove();
          });
        }
      });
    }
  }

  const mainContent = () =>
    page.locator(`[data-conversation-session="${session}"]`);
  const mainScroll = () =>
    mainContent().locator(
      ':scope > [data-slot="conversation.hero.frame"] [data-conversation-scroll]',
    );
  const proxy = () => page.locator('[data-scroll-to-bottom]');
  const nativeTail = (scroll: Locator) =>
    scroll.locator('button[aria-label="回到底部"]');
  async function scrollAway(scroll: Locator) {
    const flow = scroll.locator(
      '[data-chat-flow]:not([data-chat-flow] [data-chat-flow])',
    );
    await flow.evaluate((node) => {
      const spacer = document.createElement('div');
      spacer.style.cssText = 'height:2600px;flex:none';
      node.append(spacer);
    });
    await settle(page);
    await scroll.evaluate((node) => {
      node.scrollTop = 300;
      node.dispatchEvent(new Event('scroll'));
    });
    await nativeTail(scroll).waitFor({ state: 'attached' });
  }

  it('keeps the embedded native tail independent of the main chat and hero', async () => {
    await openSessionPanel(page);
    const row = subagentPanel(page).locator('[data-activity-row]').first();
    await row.hover();
    await row.locator('[data-subagent-open-aside]').click();
    const side = right().locator(
      '[data-sidebar-chat] [data-conversation-scroll]',
    );
    await side.getByText('请独立核对三条销售记录。', { exact: true }).waitFor();
    await scrollAway(side);
    await scrollAway(mainScroll());
    await proxy().waitFor();
    expect(await nativeTail(mainScroll()).isVisible()).toBe(false);
    await reachable(nativeTail(side), '侧栏原生回底');
    await proxy().click();
    await mainScroll().locator('[data-chat-following-tail]').waitFor();
    await proxy().waitFor({ state: 'hidden' });
    expect(await side.locator('[data-chat-following-tail]').count()).toBe(0);

    // Isolate the phase transition without closing the live child tab.
    await mainContent().evaluate((node) =>
      node.setAttribute('data-content-phase', 'hero'),
    );
    await settle(page);
    expect(await proxy().isVisible()).toBe(false);
    await nativeTail(side).click();
    await side.locator('[data-chat-following-tail]').waitFor();
    expect(runtimeErrors).toEqual([]);
  });

  it('rebinds the main native tail after conversation.view replaces the chat frame', async () => {
    await command('addAlternateView');
    const tabs = page.locator('[data-conversation-tabs]');
    const alternate = tabs.getByRole('tab', { name: '测试视图' });
    await alternate.waitFor();
    await scrollAway(mainScroll());
    await proxy().waitFor();
    const previous = await nativeTail(mainScroll()).elementHandle();
    const outlet = await mainScroll()
      .locator('[data-slot="conversation.view"]')
      .elementHandle();
    await alternate.click();
    await mainScroll().getByText('另一页内容', { exact: true }).waitFor();
    expect(
      await outlet.evaluate((node) => node.isConnected && node.textContent),
    ).toBe('另一页内容');
    await proxy().waitFor({ state: 'hidden' });
    expect(
      await previous.evaluate(
        (node) => node.isConnected || node.hasAttribute('data-ar-tail-proxied'),
      ),
    ).toBe(false);
    await tabs.getByRole('tab', { name: '对话', exact: true }).click();
    await scrollAway(mainScroll());
    await proxy().waitFor();
    expect(
      await page.getByRole('button', { name: '回到底部', exact: true }).count(),
    ).toBe(1);
    await proxy().click();
    await mainScroll().locator('[data-chat-following-tail]').waitFor();
    expect(runtimeErrors).toEqual([]);
  });

  it('leaves nested actions and the native tail without a usable composer anchor visible', async () => {
    const scroll = mainScroll();
    await scroll
      .locator('[data-chat-flow]')
      .first()
      .evaluate((flow) => {
        const group = document.createElement('div');
        group.innerHTML =
          '<div><div><div data-chat-flow></div></div></div><div><button type="button" aria-label="分组操作">分组操作</button></div>';
        flow.append(group);
      });
    const nested = scroll.getByRole('button', { name: '分组操作' });
    await scrollAway(scroll);
    await proxy().waitFor();
    expect(await nested.isVisible()).toBe(true);
    expect(await nativeTail(scroll).isVisible()).toBe(false);
    const seat = scroll.locator(':scope > [data-composer-seat]');
    await seat.evaluate((node) => {
      node.style.display = 'none';
    });
    await proxy().waitFor({ state: 'hidden' });
    await nativeTail(scroll).waitFor();
    await seat.evaluate((node) => {
      node.style.removeProperty('display');
    });
    await proxy().waitFor();
    await proxy().click();
    await scroll.locator('[data-chat-following-tail]').waitFor();
    expect(await nested.isVisible()).toBe(true);
    expect(runtimeErrors).toEqual([]);
  });

  it('cancels pending native history before loadThrough settles and resumes tail following', async () => {
    await command('renameSession', shortTitle);
    const active = page.locator(
      '[data-conversation-variant="main"][data-content-phase="active"] > [data-slot="conversation.hero.frame"] [data-conversation-scroll]',
    );
    const flow = active.locator(
      '[data-chat-flow]:not([data-chat-flow] [data-chat-flow])',
    );
    await flow.waitFor();
    await flow.evaluate((node) => {
      const row = document.createElement('div');
      row.style.cssText = 'height:2600px;flex:none';
      node.append(row);
    });
    await settle(page);
    await active.evaluate((node) => {
      node.scrollTop = 300;
      node.dispatchEvent(new Event('scroll'));
    });
    const jump = page.getByRole('button', {
      name: '加载并跳转到第 81 轮',
      exact: true,
    });
    await jump.click();
    await expect.poll(() => jump.getAttribute('aria-busy')).toBe('true');
    expect(await command('historyPending')).toBe(true);
    expect(await active.locator('[data-chat-following-tail]').count()).toBe(0);
    expect(
      await active.evaluate(
        (node) => node.scrollHeight - node.scrollTop - node.clientHeight,
      ),
    ).toBeGreaterThan(0);
    await page.locator('[data-scroll-to-bottom]').click();
    await expect.poll(() => jump.getAttribute('aria-busy')).toBeNull();
    expect(await command('historyPending')).toBe(true);
    await active.locator('[data-chat-following-tail]').waitFor();
    await command('finishHistory');
    await settle(page);
    expect(await command('historyPending')).toBe(false);
    expect(await active.locator('[data-chat-following-tail]').count()).toBe(1);
    expect(
      await active.evaluate((node) =>
        Math.abs(node.scrollHeight - node.scrollTop - node.clientHeight),
      ),
    ).toBeLessThanOrEqual(1);
    expect(runtimeErrors).toEqual([]);
  });

  it('preserves the native catalog trailing arrow and opens the same read-only right child', async () => {
    await openSessionPanel(page);
    const row = subagentPanel(page).locator('[data-activity-row]').first();
    await row.hover();
    await row.locator('[data-subagent-open-aside]').click();
    const child = page.locator('[data-sidebar-chat]');
    await child
      .getByRole('status')
      .filter({ hasText: '只读会话 · 由主员工安排后续工作' })
      .waitFor();
    expect(
      await child
        .locator('textarea:visible,[contenteditable=true]:visible')
        .count(),
    ).toBe(0);
    await page.getByRole('tab', { name: /复核三条销售记录/ }).waitFor();
    expect(
      await page
        .locator(`[data-conversation-session="${session}"]`)
        .isVisible(),
    ).toBe(true);
  });

  childPaneBrowserCases(() => page);
});
