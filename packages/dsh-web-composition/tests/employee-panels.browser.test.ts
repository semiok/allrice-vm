import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type Route,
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
import {
  installedFixtureComposition,
  startInstalledProfile,
} from './installed-profile';
import { writeEmployeePanelsFixture } from './employee-panels-fixture';
import {
  compareNativePanelsHostBudget,
  writeEmployeePanelsReferenceCarrier,
} from './employee-panels-reference-carrier';
import {
  panelsRev2Head,
  writeEmployeePanelsBaseline,
} from './employee-panels-baseline';
import {
  compareApprovedPanelPixels,
  readPanelPixelBrowser,
} from './employee-panels-pixel-approvals';
import { projectPanelReferenceRegion } from './employee-panels-reference-origin';
import {
  createSyntheticPanelsData,
  panelsClock,
  panelsEmployee,
  panelsViewer,
  panelsWorkspace,
  uid,
  panelStates,
  type PanelsState,
} from './fixtures/employee-panels/data';
import type { PanelsIntegration } from './fixtures/employee-panels/client';
import type { SessionIdOf } from '@deepseek-ai/dsh-client-ui-slots';
import {
  fixtureAbortCode,
  isPanelsCatalogResponse,
  observePanelsNetwork,
  PanelsNetworkErrors,
} from './employee-panels-network-errors';
import { readPanelsRenderingDiagnostics } from './employee-panels-rendering-diagnostics';
import type {} from './fixtures/employee-panels/reference';
import { approvedPanelToolbarLayout } from './employee-panels-reference-style';

// Pinned host only, applied after preserving the unmodified rev2 capture.
// Use the approved WB font family, empty body role and xs outline reload.
// Rows, tabs and the search field retain rev2's own layout and typography.
const workbenchReferenceStyle = `
  .workbench_files_panel_panel { font-family: var(--dsw-font-family); }
  .workbench_files_panel_panel .workbench_files_panel_empty { font: 400 14px/22px var(--dsw-font-family); }
  [data-reference-danger-alert] [data-reference-native-reload] {
    display: inline-flex; position: relative; isolation: isolate;
    align-items: center; justify-content: center;
    box-sizing: border-box; height: 28px; padding: 0 12px;
    border: 0; border-radius: 12px; background: transparent;
    color: var(--dsw-alias-label-primary);
    font: 500 12px/18px var(--dsw-font-family);
  }
  [data-reference-danger-alert] [data-reference-native-reload]::before {
    content: ''; position: absolute; inset: 0; z-index: -1;
    border-radius: inherit; border: 1px solid var(--dsw-alias-border-l3);
    background: var(--dsw-alias-bg-layer-1);
  }
`;

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;
const kinds = ['files', 'materials'] as const;
const names = {
  files: '交付成果',
  materials: '企业资料',
};
const labels = {
  files: '交付成果',
  materials: '企业资料',
};
const sessions = [
  'session-00000000-0000-4000-8000-000000000036',
  'session-00000000-0000-4000-8000-000000000038',
] as SessionIdOf[];
type Kind = (typeof kinds)[number];
const body = (page: Page, kind: Kind) =>
  page
    .locator(`section[aria-label="${names[kind]}"]`)
    .filter({ visible: true });
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      ),
  );

async function advanceNativePanelsEntry(page: Page) {
  const entry = await page.waitForFunction(() => {
    if (window.__allricePanelsIntegration || window.__allricePanelsReference)
      return true;
    return [...document.querySelectorAll('button')].find((button) =>
      /^(Continue|继续)$/.test(button.textContent?.trim() ?? ''),
    );
  });
  try {
    await entry.asElement()?.click();
  } catch (error) {
    // A valid launch cookie can finish booting while this exact button is
    // being clicked. The caller still waits for the initialized native view.
    if (
      !(error instanceof Error) ||
      !error.message.includes('Element is not attached to the DOM')
    )
      throw error;
  } finally {
    await entry.dispose();
  }
}

const catalogResponse = (page: Page, kind: Kind, state: PanelsState) =>
  state === 'loading' || (kind !== 'materials' && kind !== 'files')
    ? Promise.resolve()
    : page
        .waitForResponse((response) =>
          isPanelsCatalogResponse(
            response.url(),
            response.request().method(),
            new URL(page.url()).origin,
            kind,
          ),
        )
        .then(async (response) => {
          // Headers alone precede the completed network outcome. A subsequent
          // native tab cleanup must not cancel the response under inspection.
          const failure = await response.finished();
          if (failure) throw failure;
        });
const contentReady = async (page: Page, kind: Kind, state: PanelsState) => {
  const root = body(page, kind);
  if (state === 'loading') {
    if (kind === 'materials')
      await root
        .getByRole('status', { name: '正在读取企业资料', exact: true })
        .waitFor({ state: 'visible' });
    else await root.getByRole('status').waitFor({ state: 'visible' });
  } else if (state === 'denied') {
    // Materials keeps its existing generic catalog failure wording.
    if (kind === 'materials' || kind === 'files') {
      const alert = root.getByRole('alert');
      await alert.waitFor({ state: 'visible' });
      if (kind === 'files')
        expect(await alert.textContent()).toBe(
          '当前权限已撤销或不允许此操作。重新加载',
        );
    } else
      await root
        .getByText('无权访问', { exact: false })
        .first()
        .waitFor({ state: 'visible' });
  } else if (state === 'empty') {
    await root
      .getByText(
        {
          files: '还没有交付成果',
          materials: '还没有企业资料',
        }[kind],
        { exact: true },
      )
      .waitFor({ state: 'visible' });
  } else if (kind === 'materials' || kind === 'files') {
    await root
      .getByText(
        createSyntheticPanelsData(state).catalog.references[0]!.fileName,
        { exact: true },
      )
      .first()
      .waitFor({ state: 'visible' });
  }
};
const inspectContent = (page: Page, kind: Kind, includePaint = false) =>
  body(page, kind).evaluate((node, includePaint) => {
    const box = (element: Element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      const s = getComputedStyle(element);
      return {
        tag: element.tagName,
        text: element.textContent?.trim().slice(0, 100),
        x,
        y,
        width,
        height,
        display: s.display,
        position: s.position,
        styleAttribute: element.getAttribute('style'),
        referenceCarrier: element.getAttribute('data-panels-reference-carrier'),
        boxSizing: s.boxSizing,
        fontFamily: s.fontFamily,
        fontSize: s.fontSize,
        fontWeight: s.fontWeight,
        lineHeight: s.lineHeight,
        letterSpacing: s.letterSpacing,
        color: s.color,
        background: s.backgroundColor,
        padding: s.padding,
        border: s.borderWidth,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
      };
    };
    const paintStyle = (s: CSSStyleDeclaration) => ({
      backgroundColor: s.backgroundColor,
      backgroundImage: s.backgroundImage,
      backgroundClip: s.backgroundClip,
      backgroundOrigin: s.backgroundOrigin,
      color: s.color,
      borderRadius: s.borderRadius,
      borderWidth: s.borderWidth,
      borderColor: s.borderColor,
      borderStyle: s.borderStyle,
      cornerShape: s.getPropertyValue('corner-shape'),
      cornerToken: s.getPropertyValue('--dsw-corner-shape'),
      opacity: s.opacity,
      transform: s.transform,
      translate: s.translate,
      scale: s.scale,
      rotate: s.rotate,
      filter: s.filter,
      backdropFilter: s.backdropFilter,
      willChange: s.willChange,
      contain: s.contain,
      isolation: s.isolation,
      mixBlendMode: s.mixBlendMode,
      maskImage: s.maskImage,
      clipPath: s.clipPath,
      boxShadow: s.boxShadow,
      colorScheme: s.colorScheme,
      zoom: s.zoom,
      fontSmoothing: s.getPropertyValue('-webkit-font-smoothing'),
      textAutospace: s.getPropertyValue('text-autospace'),
    });
    const paintNode = (element: Element) => ({
      ...box(element),
      className: element.getAttribute('class'),
      role: element.getAttribute('role'),
      label: element.getAttribute('aria-label'),
      hovered: element.matches(':hover'),
      focused: element === document.activeElement,
      paint: paintStyle(getComputedStyle(element)),
      before: paintStyle(getComputedStyle(element, '::before')),
      after: paintStyle(getComputedStyle(element, '::after')),
      animations: element.getAnimations().map((animation) => ({
        playState: animation.playState,
        currentTime: animation.currentTime,
        timing: animation.effect?.getComputedTiming(),
      })),
    });
    const rootBounds = node.getBoundingClientRect();
    const rasterControl = (element: Element | null) => {
      if (!element) return null;
      const { x, y, width, height } = element.getBoundingClientRect();
      if (
        width <= 0 ||
        height <= 0 ||
        element.matches(':hover,:focus-within') ||
        element
          .getAnimations({ subtree: true })
          .some(
            (animation) =>
              animation.pending || animation.playState === 'running',
          )
      )
        return null;
      const paint = (part: Element) => {
        const style = getComputedStyle(part);
        return {
          // Compare computed corner shape; the legacy CSS does not name its
          // intermediary corner token the same way as the native wrapper.
          styles: Object.entries(paintStyle(style)).filter(
            ([name]) => name !== 'cornerToken',
          ),
          fill: style.fill,
          fillOpacity: style.fillOpacity,
          fillRule: style.fillRule,
          stroke: style.stroke,
          strokeWidth: style.strokeWidth,
          strokeOpacity: style.strokeOpacity,
          outline: style.outline,
        };
      };
      return {
        x: x - rootBounds.x,
        y: y - rootBounds.y,
        width,
        height,
        paint: JSON.stringify({
          style: paint(element),
          svg: element instanceof SVGElement ? element.outerHTML : null,
          parts: [...element.querySelectorAll('path')].map(paint),
        }),
      };
    };
    const ancestors: ReturnType<typeof paintNode>[] = [];
    if (includePaint)
      for (
        let parent = node.parentElement;
        parent;
        parent = parent.parentElement
      )
        ancestors.push(paintNode(parent));
    // Official SidebarRight renders these public DOM markers outside the
    // contribution wrapper. Read the real pane and its ancestor clip budget;
    // never infer native room from the replay's copied width/height props.
    const nativeTab = node.closest(
      'div[data-sidebar-right-tab][data-sidebar-right-occurrence]',
    );
    const nativePanel = nativeTab?.closest('[data-sidebar-right-panel]');
    const chrome = Object.fromEntries(
      [nativeTab, nativePanel].flatMap((element, index) =>
        [
          'box-sizing',
          'font-family',
          'corner-shape',
          '-webkit-font-smoothing',
          'text-autospace',
        ].map((property) => [
          `${index}:${property}`,
          element ? getComputedStyle(element).getPropertyValue(property) : null,
        ]),
      ),
    );
    const available = { x: 0, y: 0, width: innerWidth, height: innerHeight };
    const clips: { rect: typeof available; css: string[] }[] = [];
    for (let parent = nativeTab; parent; parent = parent.parentElement) {
      const s = getComputedStyle(parent);
      if (s.display === 'contents') continue;
      const clipX = s.overflowX !== 'visible';
      const clipY = s.overflowY !== 'visible';
      if (!clipX && !clipY && s.clipPath === 'none' && s.maskImage === 'none')
        continue;
      const bounds = parent.getBoundingClientRect();
      const rect = {
        x: bounds.x + parent.clientLeft,
        y: bounds.y + parent.clientTop,
        width: parent.clientWidth,
        height: parent.clientHeight,
      };
      clips.push({
        rect,
        css: [
          s.overflowX,
          s.overflowY,
          s.clipPath,
          s.maskImage,
          s.borderRadius,
          s.getPropertyValue('corner-shape'),
          s.transform,
        ],
      });
      const right = Math.min(
        available.x + available.width,
        rect.x + rect.width,
      );
      const bottom = Math.min(
        available.y + available.height,
        rect.y + rect.height,
      );
      if (clipX) {
        available.x = Math.max(available.x, rect.x);
        available.width = Math.max(0, right - available.x);
      }
      if (clipY) {
        available.y = Math.max(available.y, rect.y);
        available.height = Math.max(0, bottom - available.y);
      }
    }
    return {
      root: box(node),
      parent: box(node.parentElement!),
      nativeHost: {
        chrome,
        tab: nativeTab ? box(nativeTab) : null,
        panel: nativePanel ? box(nativePanel) : null,
        available,
        clips,
        mode: nativePanel?.getAttribute('data-sidebar-right-panel') ?? null,
        session:
          nativePanel?.getAttribute('data-sidebar-right-session') ?? null,
        open: nativePanel?.hasAttribute('data-sidebar-right-open') ?? false,
      },
      elements: [...node.querySelectorAll('h2,p,input,button,strong')]
        .filter((item) => item.getBoundingClientRect().width > 0)
        .slice(0, 30)
        .map(box),
      viewport: {
        width: innerWidth,
        height: innerHeight,
        dpr: devicePixelRatio,
      },
      rasterControls:
        includePaint && devicePixelRatio === 1
          ? {
              searchIcon: rasterControl(
                node.querySelector('[data-search-field] > svg'),
              ),
              searchField: rasterControl(
                node.querySelector('[data-search-field]'),
              ),
              employeePicker: rasterControl(
                node.querySelector('[data-select-field]'),
              ),
            }
          : null,
      // Full visible leaves include dots/avatars/skeletons omitted by the
      // typography sample above. Evidence only; no style/capture mutation.
      paintEvidence: includePaint
        ? {
            ancestors,
            nodes: [node, ...node.querySelectorAll('*')]
              .filter((element) => {
                const rect = element.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0;
              })
              .map(paintNode),
            activeElement: document.activeElement?.tagName,
            elementAtViewportOrigin: document.elementFromPoint(0, 0)?.tagName,
            referenceSurface: (() => {
              const owner = node.closest('[data-panels-reference-document]');
              const body = node.closest('[data-panels-reference-body]');
              return owner && body
                ? {
                    theme: owner.getAttribute('data-theme'),
                    framework: owner.getAttribute('data-allrice-framework'),
                    dark: body.hasAttribute('data-ds-dark-theme'),
                    rootDisplay: getComputedStyle(owner).display,
                    bodyDisplay: getComputedStyle(body).display,
                  }
                : null;
            })(),
            referenceStyle:
              document
                .querySelector('style[data-panels-reference-carrier]')
                ?.getAttribute('data-panels-reference-carrier') ?? null,
            currentProductStyles: document.querySelectorAll(
              'style[data-allrice-employee-sidebar]',
            ).length,
            framework: document.documentElement.getAttribute(
              'data-allrice-framework',
            ),
            subagentCatalogs: document.querySelectorAll(
              '[role="tree"][aria-label="子智能体会话"]',
            ).length,
          }
        : undefined,
    };
  }, includePaint);

// Real installed product/native renderer, with explicitly synthetic BFF data.
// No authentication, model submission, or 4.0 carrier delivery is asserted.
suite('installed native employee panels with synthetic business owner', () => {
  let browser: Browser, context: BrowserContext, page: Page, artifacts: string;
  let pixelBrowser: Awaited<ReturnType<typeof readPanelPixelBrowser>>;
  let host: Awaited<ReturnType<typeof startInstalledProfile>>;
  let referenceHost: Awaited<ReturnType<typeof startInstalledProfile>>;
  let reference: Awaited<
    ReturnType<typeof writeEmployeePanelsReferenceCarrier>
  >;
  let state: PanelsState = 'list';
  type Observation = Awaited<ReturnType<typeof observePanelsNetwork>>;
  const network = new PanelsNetworkErrors();
  const observations = new Map<Page, Observation>();
  const pending: {
      route: Route;
      fixture: ReturnType<Observation['fixture']>;
    }[] = [],
    requests: { url: string; method: string; state: PanelsState }[] = [];
  const errors = network.diagnostics;
  let currentTest: string | null = null;
  const evidence = () =>
    page.evaluate(() => window.__allricePanelsIntegration!.evidence());
  const command = async <K extends keyof PanelsIntegration>(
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
    ) as Promise<Awaited<ReturnType<PanelsIntegration[K]>>>;
  const businessRoute = async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url()),
      method = request.method();
    const observation = observations.get(request.frame().page());
    if (!observation) throw Error('Missing request observer for fixture page');
    const fixture = observation.fixture(request);
    requests.push({ url: url.pathname + url.search, method, state });
    if (method !== 'GET') {
      await route.fulfill({
        status: 403,
        json: {
          error: {
            code: 'SYNTHETIC_READ_ONLY',
            message: '合成夹具不接受业务写入',
          },
        },
      });
      return;
    }
    if (state === 'loading') {
      fixture.held = true;
      pending.push({ route, fixture });
      return;
    }
    if (state === 'denied') {
      await route.fulfill({
        status: 403,
        headers: network.deny(fixture),
        json: { error: { code: 'FORBIDDEN', message: '无权访问' } },
      });
      fixture.completed = true;
      return;
    }
    const data = createSyntheticPanelsData(state);
    if (url.pathname === '/api/v1/references/publications')
      await route.fulfill({ json: data.catalog });
    else if (url.pathname === '/api/v1/workbench/files')
      await route.fulfill({ json: data.files });
    else if (url.pathname.endsWith('/selection'))
      await route.fulfill({
        json: data.selection(url.pathname.split('/').at(-2)!),
      });
    else {
      await route.fulfill({
        status: 404,
        json: {
          error: {
            code: 'SYNTHETIC_NOT_PROVIDED',
            message: '此业务响应未由测试夹具提供',
          },
        },
      });
    }
  };
  const openStart = async () => {
    const guide = page.getByRole('tab', { name: /^开始/ });
    if (await guide.isVisible()) await guide.click();
    else
      await page.getByRole('button', { name: '新标签页', exact: true }).click();
    await page.getByRole('tab', { name: /^开始/, selected: true }).waitFor();
  };
  const changeState = async (value: PanelsState) => {
    if (pending.length) {
      for (const observation of observations.values())
        await observation.flush();
      const held = pending.splice(0);
      network.abort(held.map(({ fixture }) => fixture));
      for (const { route, fixture } of held) {
        try {
          await route.abort(fixtureAbortCode);
          fixture.completed = true;
        } catch (error) {
          network.issues.push(
            `Loading-exit abort failed for ${fixture.id}: ${String(error)}`,
          );
        }
      }
    }
    // The kept-alive catalog refetches on a new scope if it is still active.
    // Park on Start before publishing the next fixture scope.
    if (state !== value) await openStart();
    state = value;
    await command('setState', value);
  };
  const open = async (kind: Kind) => {
    const entries = page.locator('[aria-label="工作台入口"]');
    const launcher = entries.getByRole('button', {
      name: new RegExp(`^${labels[kind]}(?:，|$)`),
    });
    let entry = launcher;
    if (page.viewportSize()!.width < 768) {
      // On mobile (<768px), the topbar entries are directly clickable while
      // the right sidebar is collapsed; once expanded fullscreen, switch via Start.
      const expand = page.getByRole('button', {
        name: '打开右侧边栏',
        exact: true,
      });
      const collapsed = await expand.isVisible();
      if (!collapsed) {
        entry = page.getByRole('button').filter({
          has: page
            .locator('strong')
            .filter({ hasText: new RegExp(`^${labels[kind]}$`) }),
        });
        if (!(await entry.isVisible())) await openStart();
      }
    }
    await Promise.all([catalogResponse(page, kind, state), entry.click()]);
    await body(page, kind).waitFor({ state: 'visible' });
    await page.waitForFunction(
      (kind) =>
        window.__allricePanelsIntegration!.evidence().activeKind ===
        `allrice-employee-panels.${kind}`,
      kind,
    );
    await contentReady(page, kind, state);
    await settle(page);
  };
  beforeAll(async () => {
    const parent = resolve(
      process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR ??
        join(tmpdir(), 'allrice-composition-evidence'),
    );
    await mkdir(parent, { recursive: true });
    artifacts = await mkdtemp(join(parent, 'employee-panels-'));
    console.info(`Synthetic-owner native panels evidence: ${artifacts}`);
    // Preserve the historical IIFE/metadata separately. Expected now uses a
    // new callable executable with its own source/bundle/CSS/manifest identity.
    await writeEmployeePanelsBaseline(artifacts);
    reference = await writeEmployeePanelsReferenceCarrier(artifacts);
    const fixture = await writeEmployeePanelsFixture(artifacts, reference);
    host = await startInstalledProfile(fixture, { managedDeliveryPaths: true });
    // A separate isolated native profile excludes the current AllRice client:
    // its body-inline token layer would override the original reference globals.
    referenceHost = await startInstalledProfile(fixture, {
      referenceOnly: true,
      historicalInstallation: join(
        process.env.ALLRICE_PANELS_REV2_ARTIFACT_DIR ??
          '.local/dsh-browser-baselines',
        'rc2-host',
      ),
      expectedDshVersion: '0.2.1-rc.2',
    });
    browser = await chromium.launch({
      headless: true,
      // Rasterize whole tiles in both hosts so a previously repainted button
      // edge is compared with the same full-frame antialiasing as a fresh one.
      args: ['--disable-lcd-text', '--disable-gpu', '--disable-partial-raster'],
      ...(process.env.ALLRICE_BROWSER_EXECUTABLE
        ? { executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE }
        : {}),
    });
    pixelBrowser = await readPanelPixelBrowser(browser);
    // Record the rasterization environment used by both independent hosts.
    const rendering = await readPanelsRenderingDiagnostics(
      await browser.newBrowserCDPSession(),
    );
    await writeFile(
      join(artifacts, 'browser-rendering.json'),
      JSON.stringify(rendering, null, 2),
    );
    await writeFile(
      join(artifacts, 'browser-identity.json'),
      JSON.stringify(
        {
          browser: browser.version(),
          node: process.version,
          nativeVersion: host.dshVersion,
          dpr: 1,
          clock: panelsClock,
          reducedMotion: 'reduce',
          businessOwner: 'synthetic only; no authenticated BFF/MCP or model',
          rev2Head: panelsRev2Head,
          referenceCarrier: {
            id: reference.id,
            metadataSha256: reference.metadataSha256,
            metadata: reference.metadata,
            profile: installedFixtureComposition(true),
          },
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
  beforeEach(async (test) => {
    currentTest = test.task.name;
    state = 'list';
    context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      locale: 'zh-CN',
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
      timezoneId: 'UTC',
    });
    await context.addInitScript((clock) => {
      Date.now = () => Date.parse(clock);
    }, panelsClock);
    page = await context.newPage();
    page.setDefaultTimeout(15_000);
    observations.set(
      page,
      await observePanelsNetwork(
        page,
        `native-${observations.size}`,
        currentTest,
        network,
      ),
    );
    await page.route('**/api/v1/**', businessRoute);
    await page.goto(host.authUrl);
    await advanceNativePanelsEntry(page);
    await page.waitForFunction(
      () =>
        window.__allricePanelsIntegration?.evidence().nativeInputReady &&
        !!document.querySelector('[aria-label="工作台入口"]'),
    );
    await command('clearInput');
  });
  afterEach(async (test) => {
    if (test.task.result?.state === 'fail') {
      const name = test.task.id.replace(/\W/g, '-');
      await writeFile(
        join(artifacts, `first-failure-${name}.json`),
        JSON.stringify(
          {
            test: test.task.name,
            state,
            evidence: await evidence().catch(String),
            errors,
            requests,
          },
          null,
          2,
        ),
      );
      await page.screenshot({
        path: join(artifacts, `first-failure-${name}.png`),
        fullPage: true,
      });
    }
    for (const observation of observations.values()) await observation.flush();
    await context?.close();
    pending.length = 0;
    await writeFile(
      join(artifacts, 'runtime-errors.json'),
      JSON.stringify(errors, null, 2),
    );
    await writeFile(
      join(artifacts, 'business-requests.json'),
      JSON.stringify(requests, null, 2),
    );
    await writeFile(
      join(artifacts, 'network-errors.json'),
      JSON.stringify(
        {
          fixtures: network.fixtures,
          requests: network.requests,
          logs: network.logs,
          audit: network.audit(),
          referenceCarrier: {
            id: reference.id,
            metadataSha256: reference.metadataSha256,
          },
        },
        null,
        2,
      ),
    );
    currentTest = null;
  });
  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      try {
        await referenceHost?.close();
      } finally {
        await host?.close();
      }
    }
  });

  it('keeps the folder count badge inside the visible toolbar at both widths and themes', async () => {
    const entry = page
      .getByLabel('工作台入口')
      .getByRole('button', { name: '交付成果，5 项新增', exact: true });
    const badge = entry.getByText('5', { exact: true });
    await badge.waitFor();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      for (const theme of ['light', 'dark']) {
        await command('setTheme', theme);
        await settle(page);
        for (const count of ['38', '99+']) {
          const box = await badge.evaluate((node, label) => {
            // The installed fixture owns the live count of five. Probe the
            // same badge with the two wider labels without changing its owner.
            const original = node.textContent;
            try {
              node.textContent = label;
              const bounds = node.getBoundingClientRect();
              const button = node.closest('button')!.getBoundingClientRect();
              return {
                top: bounds.top - button.top,
                topVisible:
                  document.elementFromPoint(
                    bounds.x + bounds.width / 2,
                    bounds.y + 1,
                  ) === node,
              };
            } finally {
              node.textContent = original;
            }
          }, count);
          expect(box).toEqual({ top: 0, topVisible: true });
        }
      }
    }
  });

  it('uses two workbench entries and native tabs/close without a badge for an unknown unread count', async () => {
    const entries = page.locator('[aria-label="工作台入口"]');
    expect(await entries.getByRole('button').count()).toBe(2);
    expect(
      await entries
        .getByRole('button', { name: '交付成果，5 项新增', exact: true })
        .count(),
    ).toBe(1);
    expect(
      await entries
        .getByRole('button', { name: '展开工作台', exact: true })
        .count(),
    ).toBe(0);
    await command('unknownFiles', true);
    const files = entries.getByRole('button', {
      name: '交付成果',
      exact: true,
    });
    await files.waitFor({ state: 'visible' });
    expect((await evidence()).ownerBound).toBe(true);
    expect(await entries.getByRole('button').count()).toBe(2);
    expect(await files.locator('span[aria-hidden="true"]').count()).toBe(0);
    for (const kind of kinds) {
      await open(kind);
      expect((await evidence()).expanded).toBe(true);
      expect(await body(page, kind).count()).toBe(1);
    }
    await page
      .getByRole('tab', { name: /企业资料/ })
      .getByRole('button', { name: '关闭', exact: true })
      .click();
    await body(page, 'materials').waitFor({ state: 'hidden' });
    await command('unknownFiles', false);
    await entries
      .getByRole('button', { name: '交付成果，5 项新增', exact: true })
      .waitFor({ state: 'visible' });
    expect(
      await entries
        .getByRole('button', { name: '企业资料', exact: true })
        .count(),
    ).toBe(1);
    expect(
      await entries.getByRole('button', { name: '记忆', exact: true }).count(),
    ).toBe(0);
    expect(
      await entries.getByRole('button', { name: '能力', exact: true }).count(),
    ).toBe(0);
  });

  it('keeps both header actions usable when account Workbench hides the session panel', async () => {
    await page.addInitScript(() => {
      const mark = () => {
        if (!document.documentElement) return false;
        document.documentElement.setAttribute(
          'data-allrice-account-workbench',
          '',
        );
        localStorage.setItem('dsh.sessionPanel.pinned', 'true');
        return true;
      };
      if (!mark()) {
        const observer = new MutationObserver(() => {
          if (mark()) observer.disconnect();
        });
        observer.observe(document, { childList: true });
      }
    });
    await page.reload();
    await advanceNativePanelsEntry(page);
    await page.waitForFunction(
      () => window.__allricePanelsIntegration?.evidence().nativeInputReady,
    );
    expect(
      await page
        .locator(
          '[data-session-panel-toggle], [data-session-panel], [data-session-panel-probe]',
        )
        .count(),
    ).toBe(0);
    for (const kind of kinds) {
      await open(kind);
      expect(await body(page, kind).isVisible()).toBe(true);
    }
  });

  it.each([390, 767])(
    'exposes all two workbench entries in the mobile topbar and opens panels at %ipx',
    async (width) => {
      await page.setViewportSize({ width, height: 1000 });
      await settle(page);
      expect(await page.getByLabel('工作台入口').isVisible()).toBe(true);
      for (const kind of kinds) {
        await open(kind);
        expect((await evidence()).expanded).toBe(true);
        expect(await body(page, kind).count()).toBe(1);
      }
      // Also verify collapsing returns both topbar entries and Start guide still opens.
      await page
        .getByRole('button', { name: '收起右侧边栏', exact: true })
        .click();
      await settle(page);
      expect(await page.getByLabel('工作台入口').isVisible()).toBe(true);
      await page
        .getByRole('button', { name: '打开右侧边栏', exact: true })
        .click();
      await page.getByRole('tab', { name: /^开始/ }).waitFor();
      expect(
        await page
          .getByRole('button', { name: /科研评审板.*查看、标注和对比科研图谱/ })
          .count(),
      ).toBe(0);
    },
  );

  it.each(['light', 'dark'] as const)(
    'shows the materials skeleton and settles deliverable category reads in %s mode',
    async (theme) => {
      await command('setTheme', theme);
      await page.waitForFunction(
        (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
        theme === 'dark',
      );
      const shape = async (target: ReturnType<typeof body>, name: string) => {
        const status = target.getByRole('status', { name, exact: true });
        await status.waitFor();
        const cards = await status
          .locator(':scope > div')
          .evaluateAll((nodes) =>
            nodes.map((node) => {
              const style = getComputedStyle(node);
              return [style.height, style.borderRadius, style.backgroundColor];
            }),
          );
        expect(cards).toHaveLength(3);
        expect(await status.textContent()).toBe('');
        return cards;
      };

      const verifyTabPanels = async (
        target: ReturnType<typeof body>,
        tabs: readonly string[],
        selected: string,
      ) => {
        for (const name of tabs) {
          const tab = target.getByRole('tab', { name, exact: true });
          await tab.waitFor();
          const tabId = await tab.getAttribute('id');
          const controls = await tab.getAttribute('aria-controls');
          expect(tabId).toBeTruthy();
          expect(controls).toBeTruthy();
          const panel = target.locator(`[role="tabpanel"][id="${controls}"]`);
          expect(await panel.count()).toBe(1);
          expect(await panel.getAttribute('aria-labelledby')).toBe(tabId);
          await expect
            .poll(() => panel.evaluate((node) => node.hasAttribute('hidden')))
            .toBe(name !== selected);
        }
      };

      await open('materials');
      const materials = body(page, 'materials');
      const materialTabs = ['全部', '全公司', '部门', '我的'] as const;
      await verifyTabPanels(materials, materialTabs, '全部');
      state = 'loading';
      await materials.getByRole('tab', { name: '全公司', exact: true }).click();
      await verifyTabPanels(materials, materialTabs, '全公司');
      const materialCards = await shape(materials, '正在读取企业资料');
      const matchesMaterials = ({ route }: (typeof pending)[number]) =>
        new URL(route.request().url()).pathname ===
        '/api/v1/references/publications';
      await expect.poll(() => pending.some(matchesMaterials)).toBe(true);
      const materialRead = pending.splice(
        pending.findIndex(matchesMaterials),
        1,
      )[0]!;
      const data = createSyntheticPanelsData();
      await materialRead.route.fulfill({ json: data.catalog });
      materialRead.fixture.completed = true;
      await contentReady(page, 'materials', 'list');
      await materials
        .getByRole('status', { name: '正在读取企业资料', exact: true })
        .waitFor({ state: 'detached' });
      state = 'list';

      await open('files');
      const files = body(page, 'files');
      const pendingCatalog = async (
        category: string,
        cursor: string | null = null,
      ) => {
        const index = () =>
          pending.findIndex(({ route }) => {
            const { pathname, searchParams } = new URL(route.request().url());
            return (
              pathname === '/api/v1/workbench/files' &&
              searchParams.get('category') === category &&
              searchParams.get('cursor') === cursor
            );
          });
        await expect.poll(index).toBeGreaterThanOrEqual(0);
        return pending.splice(index(), 1)[0]!;
      };
      for (const [label, category] of [
        ['员工交付', 'artifact'],
        ['我的上传', 'upload'],
        ['我的收藏', 'favorite'],
        ['全部', 'all'],
      ] as const) {
        state = 'loading';
        await files.getByRole('tab', { name: label, exact: true }).click();
        expect(await shape(files, '正在读取交付成果')).toEqual(materialCards);
        expect(
          await files.getByText('正在读取文件…', { exact: true }).count(),
        ).toBe(0);
        const { route, fixture } = await pendingCatalog(category);
        if (category === 'favorite') {
          await Promise.all([
            catalogResponse(page, 'files', 'denied'),
            route.fulfill({
              status: 403,
              headers: network.deny(fixture),
              json: { error: { code: 'FORBIDDEN', message: '无权访问' } },
            }),
          ]);
          fixture.completed = true;
          await contentReady(page, 'files', 'denied');
          await files
            .getByRole('status', { name: '正在读取交付成果', exact: true })
            .waitFor({ state: 'detached' });
          state = 'list';
          await Promise.all([
            catalogResponse(page, 'files', state),
            files
              .getByRole('button', { name: '重新加载', exact: true })
              .click(),
          ]);
        } else {
          await route.fulfill({ json: data.files });
          fixture.completed = true;
        }
        await contentReady(page, 'files', 'list');
        await files
          .getByRole('status', { name: '正在读取交付成果', exact: true })
          .waitFor({ state: 'detached' });
      }

      // A same-filter refresh keeps its existing rows while the catalog is pending.
      if (theme === 'light') {
        const first = data.files.files[0]!;
        const body = files.getByText(first.fileName, { exact: true }).first();
        await body.waitFor();
        state = 'loading';
        await page.evaluate(() =>
          window.dispatchEvent(new Event('allrice:workbench-files-changed')),
        );
        const refresh = await pendingCatalog('all');
        await shape(files, '正在读取交付成果');
        expect(await body.isVisible()).toBe(true);
        await refresh.route.fulfill({
          json: {
            ...data.files,
            files: [{ ...first, fileName: '刷新的交付文件.txt' }],
            quotableFileIds: [first.objectId],
          },
        });
        refresh.fixture.completed = true;
        await files.getByText('刷新的交付文件.txt', { exact: true }).waitFor();
        expect(await body.isVisible()).toBe(false);
      }
    },
    60_000,
  );

  it.each([1440, 390])(
    'uses the installed production reference bridge at %ipx',
    async (width) => {
      const data = createSyntheticPanelsData();
      const selected = data.references[0]!;
      let revoked = false;
      let browserReads = 0;
      page.on('request', (request) => {
        if (
          new URL(request.url()).pathname === '/api/v1/d-entry/sidebar-browser'
        )
          browserReads++;
      });
      await page.route('**/api/v1/d-entry/panels/**', async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        expect(url.searchParams.get('threadId')).toBe(uid(7));
        expect(req.headers()['x-allrice-expected-viewer-id']).toBe(
          panelsViewer,
        );
        if (url.pathname.endsWith('/selection'))
          await route.fulfill({
            json: {
              ...data.selection(url.pathname.split('/').at(-2)!),
              canReference: !revoked,
            },
          });
        else if (url.pathname.endsWith('/reference') && req.method() === 'POST')
          await route.fulfill({ json: { reference: selected } });
        else if (
          url.pathname.endsWith(
            `/materials/revisions/${selected.revisionId}/preview`,
          )
        )
          await route.fulfill({
            json: {
              kind: 'text',
              text: 'KeepAlive',
              mediaType: 'text/plain',
              offset: 1,
              lines: 1,
              eof: true,
            },
          });
        else if (url.pathname.endsWith('/materials/options'))
          await route.fulfill({
            json: { viewerId: panelsViewer, options: data.options },
          });
        else if (url.pathname.endsWith('/materials'))
          await route.fulfill({ json: data.catalog });
        else if (url.pathname.endsWith('/deliverables'))
          await route.fulfill({
            json: {
              ...data.files,
              employees: [{ id: panelsEmployee, name: '虚拟哥' }],
            },
          });
        else await route.fulfill({ status: 404, json: {} });
      });
      await context.addInitScript(
        (identity) => {
          Object.assign(window, {
            __ALLRICE_D_ENTRY_LIFETIME__: new AbortController().signal,
          });
          const bind = () => {
            if (!document.body) return;
            // Standalone rc.2 boots at #root. Add the authenticated document
            // carrier that the real AllRice iframe supplies at #app.
            let app = document.getElementById('app');
            if (!app) {
              app = document.createElement('div');
              app.id = 'app';
              app.hidden = true;
              document.body.prepend(app);
            }
            Object.assign(app.dataset, identity);
            observer.disconnect();
          };
          const observer = new MutationObserver(bind);
          observer.observe(document, { childList: true, subtree: true });
          bind();
        },
        {
          scopeId: uid(11),
          organizationId: uid(4),
          employeeInstanceId: panelsEmployee,
          viewerId: panelsViewer,
          workspaceId: panelsWorkspace,
          threadId: uid(7),
          nativeSessionId: sessions[0]!,
        },
      );
      await page.setViewportSize({ width, height: 1000 });
      await page.reload();
      await page.waitForFunction(
        () => window.__allricePanelsIntegration?.evidence().nativeInputReady,
      );
      const launch = async (kind: 'materials' | 'files') => {
        if (width === 1440) {
          await page
            .getByLabel('工作台入口')
            .getByRole('button', {
              name: new RegExp(`^${labels[kind]}`),
            })
            .click();
        } else {
          await page
            .getByRole('button', { name: '打开右侧边栏', exact: true })
            .click();
          await page
            .getByRole('button')
            .filter({
              has: page
                .locator('strong')
                .filter({ hasText: new RegExp(`^${labels[kind]}$`) }),
            })
            .click();
        }
        await body(page, kind).waitFor({ state: 'visible' });
      };
      const kind = width === 1440 ? 'materials' : 'files';
      await launch(kind);
      await body(page, kind)
        .getByRole('button', { name: /^引用到对话/ })
        .first()
        .click();
      await expect
        .poll(async () => (await command('input')).occurrences.length)
        .toBe(1);
      const inserted = (await command('input')).occurrences[0];
      expect(inserted).toMatchObject({
        source: 'allrice-panel-reference',
        label: selected.fileName,
      });
      expect(await command('serializeReference', 0)).toContain(
        selected.revisionId,
      );
      await page.screenshot({
        path: join(artifacts, `formal-reference-${width}.png`),
      });
      if (width === 1440) {
        // Drive an actual native tab change while a portal owns focus.
        const dialog = page.getByRole('dialog', { name: '上传企业资料' });
        const upload = body(page, 'materials').getByRole('button', {
          name: '上传',
          exact: true,
        });
        const hide = async () => {
          await command('openFilesTab');
          await body(page, 'files').waitFor({ state: 'visible' });
          await dialog.waitFor({ state: 'hidden' });
          await settle(page);
        };
        await upload.click();
        await dialog.getByRole('textbox').fill('保留用途');
        await dialog.getByLabel('选择文件', { exact: true }).setInputFiles({
          name: '切换标签.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('KeepAlive'),
        });
        await hide();
        await launch('materials');
        await dialog.waitFor();
        expect(await dialog.getByRole('textbox').inputValue()).toBe('保留用途');
        await dialog.getByText('已选：切换标签.txt', { exact: true }).waitFor();
        let uploads = 0,
          receipts = 0;
        let release!: () => void;
        const gate = new Promise<void>((done) => {
          release = done;
        });
        await page.route('**/materials/publications?*', async (route) => {
          uploads++;
          await gate;
          await route.fulfill({
            json: {
              sourceId: selected.sourceId,
              revisionId: selected.revisionId,
            },
          });
        });
        page.on('request', (request) => {
          if (new URL(request.url()).pathname.includes('/write-receipts/'))
            receipts++;
        });
        const pending = () =>
          page.evaluate(() =>
            Object.keys(sessionStorage).some((key) =>
              key.startsWith('allrice:publication-receipts:v2:'),
            ),
          );
        try {
          await dialog
            .getByRole('button', { name: '发布', exact: true })
            .click();
          await expect.poll(() => uploads).toBe(1);
          expect(await pending()).toBe(true);
          await hide();
          expect(receipts).toBe(0);
        } finally {
          release();
        }
        await expect.poll(pending).toBe(false);
        await launch('materials');
        await settle(page);
        expect(await dialog.count()).toBe(0);
        expect(uploads).toBe(1);
        expect(receipts).toBe(0);
      }
      if (width === 390) {
        await page
          .getByRole('button', { name: '收起右侧边栏', exact: true })
          .click();
        await page
          .locator('[contenteditable="true"]')
          .getByText(selected.fileName, { exact: true })
          .waitFor({ state: 'visible' });
        await page.screenshot({
          path: join(artifacts, 'formal-reference-390-editor.png'),
        });
      }
      revoked = true;
      await expect(command('serializeReference', 0)).rejects.toThrow(
        '引用已失效',
      );
      revoked = false;
      await command('unload');
      await command('rebind');
      expect((await command('input')).occurrences[0]).toEqual(inserted);
      await expect(command('serializeReference', 0)).rejects.toThrow(
        '引用已失效',
      );
      expect(browserReads).toBe(0);
    },
    35_000,
  );

  it('keeps enterprise ＋ and uses actual native insertion acceptance and stale-span refusal', async () => {
    await open('materials');
    const plus = body(page, 'materials').getByRole('button', {
      name: '引用到对话',
      exact: true,
    });
    expect(await plus.count()).toBe(5);
    await plus.first().click();
    await page.waitForFunction(
      () =>
        window.__allricePanelsIntegration!.evidence().accepted === 1 &&
        window.__allricePanelsIntegration!.input().occurrences.length === 1,
    );
    const inserted = await page.evaluate(() =>
      window.__allricePanelsIntegration!.input(),
    );
    expect(inserted.occurrences).toHaveLength(1);
    expect(inserted.occurrences[0]).toMatchObject({
      source: 'allrice-synthetic-reference',
      ref: createSyntheticPanelsData().references[0]!.revisionId,
    });
    const received = await evidence();
    expect(received.lastReference).toMatchObject({
      sessionId: sessions[0],
      checksum: createSyntheticPanelsData().references[0]!.checksum,
    });
    await command('rejectNextReference');
    await plus.nth(1).click();
    await page.waitForFunction(
      () => window.__allricePanelsIntegration!.evidence().refused === 1,
    );
    const refused = await page.evaluate(() =>
      window.__allricePanelsIntegration!.input(),
    );
    expect(refused.occurrences).toHaveLength(1);
    expect(refused.draftRev).toBeGreaterThan(inserted.draftRev);
    expect((await evidence()).accepted).toBe(1);
    await body(page, 'materials')
      .getByRole('alert')
      .waitFor({ state: 'visible' });
  });

  it('disposes/rebinds the explicit owner without duplicate seats', async () => {
    await command('unload');
    await page
      .locator('[aria-label="工作台入口"]')
      .waitFor({ state: 'hidden' });
    const disposed = await evidence();
    expect(disposed.ownerBound).toBe(false);
    expect(disposed.oldOwnerAborted).toBe(true);
    expect(disposed.listeners).toBe(0);
    expect(disposed.panelEntries).toEqual([]);
    await command('rebind');
    await page
      .locator('[aria-label="工作台入口"]')
      .waitFor({ state: 'visible' });
    expect((await evidence()).panelEntries).toHaveLength(2);
    expect(
      (await evidence()).headerEntries.filter(
        (id) => id === 'allrice-employee-panels.header',
      ),
    ).toHaveLength(1);
    await command('openSession', sessions[1]!);
    await page.waitForFunction(
      (id) => window.__allricePanelsIntegration!.evidence().sessionId === id,
      sessions[1],
    );
    await open('materials');
    expect((await evidence()).scopeKey).toContain(sessions[1]);
    await command('available', false);
    await body(page, 'materials').waitFor({ state: 'hidden' });
    await page
      .locator('[aria-label="工作台入口"]')
      .waitFor({ state: 'hidden' });
  });

  it.each([
    [1440, 'light'],
    [1440, 'dark'],
    [390, 'light'],
    [390, 'dark'],
  ] as const)(
    'renders native version actions and preserves desktop lookup errors at %i/%s',
    async (width, theme) => {
      await page.setViewportSize({ width, height: 1000 });
      await command('setTheme', theme);
      await page.waitForFunction(
        (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
        theme === 'dark',
      );
      let reads = 0;
      await page.route('**/api/present.host', (route) => {
        reads++;
        return reads === 1
          ? route.fulfill({ json: { name: 'missing desktop availability' } })
          : route.fulfill({
              json: {
                name: 'isolated headless host',
                available: false,
                fileManager: null,
              },
            });
      });
      await command('openSession', sessions[1]!);
      const card = page
        .locator('[data-allrice-delivery-groups] [data-presented-file]')
        .first();
      const action = card.getByRole('button', {
        name: /^查看详情 /,
      });
      await action.waitFor();
      const group = page
        .locator('[data-slot="conversation.chat.turnTail"]')
        .filter({ has: card });
      const error = group.getByText('无法读取主机桌面信息', { exact: true });
      await error.waitFor();
      await group.scrollIntoViewIfNeeded();
      const retry = group.getByRole('button', { name: '重试', exact: true });
      expect(await retry.isVisible()).toBe(true);
      expect(
        await action.evaluate((node) => {
          const style = getComputedStyle(node);
          return {
            height: node.getBoundingClientRect().height,
            radius: style.borderRadius,
          };
        }),
      ).toEqual({ height: 28, radius: '8px' });
      await page.screenshot({
        path: join(artifacts, `b-${width}-${theme}-delivery-host-error.png`),
      });

      await retry.click();
      await error.waitFor({ state: 'detached' });
      const hiddenDesktopNotice = group.locator(
        'span:empty:has(+ [data-presented-files-row])',
      );
      await hiddenDesktopNotice.waitFor({ state: 'attached' });
      expect(await hiddenDesktopNotice.isVisible()).toBe(false);
      expect(
        await group.getByText('此主机没有可用的桌面', { exact: false }).count(),
      ).toBe(0);
      expect(reads).toBe(2);
      await page.screenshot({
        path: join(artifacts, `b-${width}-${theme}-delivery-headless.png`),
      });
      await card.evaluate((node) => {
        document.addEventListener(
          'click',
          (event) => {
            if (event.composedPath().includes(node))
              node.setAttribute('data-fixture-bubbled', 'true');
          },
          { once: true },
        );
      });
      await action.click();
      expect(await card.getAttribute('data-fixture-bubbled')).toBeNull();
      // The native history fixture presents its first file at event 14.
      await expect
        .poll(async () => (await evidence()).activeContent)
        .toBe(
          `dsh-resource://allrice-delivery-version/${encodeURIComponent(sessions[1]!)}/14/0`,
        );
    },
  );

  for (const width of [1440, 390])
    for (const theme of ['light', 'dark'] as const) {
      it(`compares original rev2 content at ${width}/${theme} across all applicable states`, async () => {
        await page.setViewportSize({ width, height: 1000 });
        await command('setTheme', theme);
        // The public native token exchange redirects to './' and drops query
        // parameters. Mint its real isolated cookie first (no browser JS), then
        // navigate to a token-free carrier URL with its options intact.
        const authenticated = await context.request.get(referenceHost.authUrl);
        await writeFile(
          join(artifacts, `${width}-${theme}-reference-auth.json`),
          JSON.stringify(
            {
              status: authenticated.status(),
              origin: new URL(authenticated.url()).origin,
              method: 'GET',
              source:
                'real isolated native launch-token cookie exchange; token/cookie values not retained',
            },
            null,
            2,
          ),
        );
        expect(authenticated.status()).toBe(200);
        const baseline = await context.newPage();
        observations.set(
          baseline,
          await observePanelsNetwork(
            baseline,
            `rev2-${observations.size}`,
            currentTest,
            network,
          ),
        );
        await baseline.route('**/api/v1/**', businessRoute);
        await baseline.setViewportSize({ width, height: 1000 });
        const comparisons: unknown[] = [];
        const opened: Kind[] = [];
        for (const value of panelStates)
          for (const kind of kinds) {
            const prefix = `${width}-${theme}-${value}-${kind}`;
            try {
              const start = requests.length;
              await page.bringToFront();
              await changeState(value);
              await open(kind);
              if (value === 'denied' && kind === 'files') {
                // Both concurrent reads must finish once. Aborting the catalog
                // on the options 403 used to restart it or leave it pending.
                const paths = requests
                  .slice(start)
                  .map(({ url }) => url.split('?')[0]);
                expect
                  .soft(paths.sort(), prefix + ' options and catalog')
                  .toEqual([
                    '/api/v1/references/publications',
                    '/api/v1/workbench/files',
                  ]);
              }
              if (!opened.includes(kind)) opened.push(kind);
              const budget = await inspectContent(page, kind);
              const query = new URLSearchParams({
                kind,
                state: value,
                theme,
                paneWidth: String(budget.parent.width),
                paneHeight: String(budget.parent.height),
                allricePanelsReference: reference.id,
              });
              const referenceUrl = new URL(referenceHost.origin);
              for (const [key, value] of query)
                referenceUrl.searchParams.set(key, value);
              // The native click above can leave the reference in a background
              // tab. Put its renderer in front before waiting for native paint.
              await baseline.bringToFront();
              await baseline.goto(referenceUrl.href);
              await advanceNativePanelsEntry(baseline);
              await baseline.waitForFunction(
                () =>
                  window.__allricePanelsReference?.evidence().retainedReady &&
                  window.__allricePanelsReference.evidence().sessionId !== null,
              );
              // Public native Escape clears the transient child catalog.
              // Never delete/hide its DOM or bypass an obstructed click.
              const trigger = baseline.getByRole('button', {
                name: '1 个子智能体',
                exact: true,
              });
              const initial = {
                expanded: await trigger.getAttribute('aria-expanded'),
                trees: await baseline
                  .getByRole('tree', {
                    name: '子智能体会话',
                    includeHidden: true,
                  })
                  .count(),
              };
              await writeFile(
                join(artifacts, `${prefix}-reference-initial-catalog.json`),
                JSON.stringify(initial, null, 2),
              );
              await trigger.press('Escape');
              await baseline
                .getByRole('tree', {
                  name: '子智能体会话',
                  includeHidden: true,
                })
                .waitFor({ state: 'detached' });
              expect(await trigger.getAttribute('aria-expanded')).toBe('false');

              // The reference does not mount the panel body before open().
              await Promise.all([
                catalogResponse(baseline, kind, value),
                baseline.evaluate(
                  (opened) => window.__allricePanelsReference!.open(opened),
                  opened,
                ),
              ]);
              await body(baseline, kind).waitFor({ state: 'visible' });
              await contentReady(baseline, kind, value);
              const pointer = await (async () => {
                for (const point of [
                  { x: Math.floor(width / 2), y: 0 },
                  { x: 0, y: 0 },
                  { x: width - 1, y: 0 },
                ]) {
                  const controls = await Promise.all(
                    [page, baseline].map((view) =>
                      view.evaluate(
                        ({ point, name }) => {
                          const root = [
                            ...document.querySelectorAll('section'),
                          ].find(
                            (node) =>
                              node.getAttribute('aria-label') === name &&
                              node.getBoundingClientRect().width > 0,
                          );
                          const hit = document.elementFromPoint(
                            point.x,
                            point.y,
                          );
                          return {
                            neutral:
                              !!root &&
                              !!hit &&
                              !root.contains(hit) &&
                              !hit.closest(
                                'button,a,input,select,textarea,[role="button"],[aria-haspopup]',
                              ),
                            hit: hit?.tagName,
                            label: hit?.getAttribute('aria-label'),
                          };
                        },
                        { point, name: names[kind] },
                      ),
                    ),
                  );
                  if (controls.every((control) => control.neutral))
                    return { point, controls };
                }
                throw Error(
                  'No shared public neutral pointer point outside both panel contents',
                );
              })();
              await page.mouse.move(pointer.point.x, pointer.point.y);
              await baseline.mouse.move(pointer.point.x, pointer.point.y);
              for (const view of [page, baseline]) {
                await view.bringToFront();
                await view.evaluate(async () => {
                  if (document.activeElement instanceof HTMLElement)
                    document.activeElement.blur();
                  await document.fonts.ready;
                });
                await settle(view);
              }
              const actual = await inspectContent(page, kind, true);
              const actualPng = await body(page, kind).screenshot({
                path: join(artifacts, `${prefix}-native.png`),
                animations: 'disabled',
              });
              const referencePane = body(baseline, kind);
              const archivedPng = await referencePane.screenshot({
                path: join(artifacts, `${prefix}-rev2.png`),
                animations: 'disabled',
              });
              await baseline.screenshot({
                path: join(artifacts, `${prefix}-rev2-frame.png`),
                fullPage: true,
              });
              await baseline.addStyleTag({
                content: approvedPanelToolbarLayout,
              });
              if (kind === 'files' || kind === 'materials') {
                await baseline.addStyleTag({
                  content: workbenchReferenceStyle,
                });
              }
              await settle(baseline);
              const toolbarReferencePng = await referencePane.screenshot({
                path: join(artifacts, `${prefix}-rev2-t6-layout.png`),
                animations: 'disabled',
              });
              let expectedPng = toolbarReferencePng;
              if (value === 'list' || value === 'longname') {
                // All files in these fixed fixtures have 48,200 bytes. Replay
                // only the approved prefix onto the original reference rows.
                const subtitle = '[data-file-row-subtitle]';
                const expectedSubtitles = await referencePane
                  .locator(subtitle)
                  .evaluateAll((rows) =>
                    rows.map((row) => {
                      row.prepend(document.createTextNode('47.1 KB · '));
                      // Shape the native subtitle as one text run, like the
                      // visible delivery metadata, before comparing pixels.
                      row.normalize();
                      return row.textContent;
                    }),
                  );
                expect(expectedSubtitles.length).toBeGreaterThan(0);
                expect(
                  await body(page, kind).locator(subtitle).allTextContents(),
                ).toEqual(expectedSubtitles);
                expectedPng = await referencePane.screenshot({
                  path: join(artifacts, `${prefix}-rev2-hf3-size.png`),
                  animations: 'disabled',
                });
              }
              const negativeCaptures: { reason: string; png: Buffer }[] = [];
              if (
                value === 'list' &&
                (kind === 'files' || kind === 'materials')
              ) {
                negativeCaptures.push({
                  reason: 'rejects a one-pixel shift of the active WB tab',
                  png: await body(page, kind).screenshot({
                    animations: 'disabled',
                    style:
                      '[data-slot="workbench-tabs-trigger"][aria-selected="true"] { translate: 0 1px !important; }',
                  }),
                });
              }
              const nativeReloadReference =
                value === 'denied' &&
                (kind === 'files' || kind === 'materials');
              let reloadAlert:
                | { x: number; y: number; width: number; height: number }
                | undefined;
              const expected = await (async () => {
                if (kind === 'files' && value === 'loading') {
                  // Replay the approved materials skeleton in the pinned
                  // deliverables panel, keeping its old toolbar and scope.
                  const original = await referencePane
                    .getByRole('status')
                    .elementHandle();
                  try {
                    const listRegion = await original.evaluate((status) => {
                      const list = status.parentElement!;
                      const skeleton = document.createElement('div');
                      skeleton.dataset.referenceListLoading = '';
                      skeleton.setAttribute('role', 'status');
                      skeleton.setAttribute('aria-label', '正在读取交付成果');
                      skeleton.style.margin = '0 16px';
                      for (let i = 0; i < 3; i++) {
                        const card = document.createElement('div');
                        card.style.cssText =
                          'height:52px;margin:12px 0;border-radius:8px;background:var(--ar-surface-subtle)';
                        skeleton.append(card);
                      }
                      const pane = list
                        .closest('section')!
                        .getBoundingClientRect();
                      const top = Math.floor(
                        list.getBoundingClientRect().top - pane.top,
                      );
                      status.replaceWith(skeleton);
                      return {
                        x: 0,
                        y: top,
                        width: Math.round(pane.width),
                        height: Math.round(pane.height) - top,
                      };
                    });
                    const updated = await referencePane.screenshot({
                      animations: 'disabled',
                    });
                    expectedPng = projectPanelReferenceRegion(
                      toolbarReferencePng,
                      updated,
                      listRegion,
                    );
                    await writeFile(
                      join(
                        artifacts,
                        `${prefix}-rev2-with-material-skeleton.png`,
                      ),
                      expectedPng,
                    );
                    return await inspectContent(baseline, kind, true);
                  } finally {
                    await original.evaluate((status) => {
                      document
                        .querySelector('[data-reference-list-loading]')
                        ?.replaceWith(status);
                    });
                    await original.dispose();
                  }
                }
                if (!nativeReloadReference)
                  return inspectContent(baseline, kind, true);
                // Keep the pinned panel as the reference outside the alert.
                // Render the WB danger notice and xs outline action from fixed
                // dimensions and theme swatches on the pinned Host's button.
                const alert = referencePane.getByRole('alert');
                const [paneBox, before, original] = await Promise.all([
                  referencePane.boundingBox(),
                  alert.boundingBox(),
                  alert.elementHandle(),
                ]);
                try {
                  await original.evaluate((oldAlert, theme) => {
                    const probes = document.querySelectorAll(
                      '[data-reference-native-reload]',
                    );
                    const native = probes[0];
                    const retry = oldAlert.querySelector('button');
                    if (
                      probes.length !== 1 ||
                      !(native instanceof HTMLButtonElement) ||
                      !retry ||
                      native.textContent !== retry.textContent
                    )
                      throw Error(
                        'Missing independent native reload reference',
                      );
                    const alert = document.createElement('div');
                    alert.setAttribute('role', 'alert');
                    alert.dataset.referenceDangerAlert = 'true';
                    alert.style.cssText = [
                      'flex: none',
                      'margin: 10px var(--ar-space-5, 20px)',
                      'padding: 8px 12px',
                      'font: 400 13px/20px var(--dsw-font-family)',
                      'color: var(--ar-danger-text, var(--dsw-alias-state-error-primary))',
                      theme === 'dark'
                        ? 'background: var(--dsw-static-red-900)'
                        : 'background: var(--dsw-static-red-50)',
                      'border: 1px solid var(--dsw-alias-state-error-primary)',
                      'border-radius: 8px',
                      'overflow-wrap: anywhere',
                    ].join(';');
                    for (const child of oldAlert.childNodes) {
                      alert.append(
                        child === retry
                          ? native.cloneNode(true)
                          : child.cloneNode(true),
                      );
                    }
                    oldAlert.replaceWith(alert);
                  }, theme);
                  const updated = await referencePane.screenshot({
                    path: join(artifacts, `${prefix}-rev2-danger-alert.png`),
                    animations: 'disabled',
                  });
                  const after = await alert.boundingBox();
                  if (!paneBox || !before || !after)
                    throw Error('Missing reference alert geometry');
                  const left = Math.floor(Math.min(before.x, after.x));
                  const top = Math.floor(Math.min(before.y, after.y));
                  reloadAlert = {
                    x: left - paneBox.x,
                    y: top - paneBox.y,
                    width:
                      Math.ceil(
                        Math.max(
                          before.x + before.width,
                          after.x + after.width,
                        ),
                      ) - left,
                    height:
                      Math.ceil(
                        Math.max(
                          before.y + before.height,
                          after.y + after.height,
                        ),
                      ) - top,
                  };
                  // Repainting the old Host's alert can also rerasterize its
                  // untouched toolbar. Compare those areas to the original.
                  expectedPng = projectPanelReferenceRegion(
                    toolbarReferencePng,
                    updated,
                    reloadAlert,
                  );
                  await writeFile(
                    join(artifacts, `${prefix}-rev2-with-native-alert.png`),
                    expectedPng,
                  );
                  const noDangerPaint = await referencePane.screenshot({
                    animations: 'disabled',
                    style:
                      '[data-reference-danger-alert] { background: transparent !important; border-color: transparent !important; }',
                  });
                  negativeCaptures.push({
                    reason: 'missing danger paint',
                    png: projectPanelReferenceRegion(
                      toolbarReferencePng,
                      noDangerPaint,
                      reloadAlert,
                    ),
                  });
                  const nativeButton = await alert
                    .getByRole('button', { name: '重新加载', exact: true })
                    .elementHandle();
                  const oldButton = await nativeButton.evaluateHandle(
                    (button, oldAlert) => {
                      const old = oldAlert
                        .querySelector('button')!
                        .cloneNode(true) as HTMLButtonElement;
                      button.replaceWith(old);
                      return old;
                    },
                    original,
                  );
                  try {
                    const oldReload = await referencePane.screenshot({
                      animations: 'disabled',
                    });
                    negativeCaptures.push({
                      reason: 'legacy reload button',
                      png: projectPanelReferenceRegion(
                        toolbarReferencePng,
                        oldReload,
                        reloadAlert,
                      ),
                    });
                  } finally {
                    await oldButton.evaluate(
                      (old, native) => old.replaceWith(native),
                      nativeButton,
                    );
                    await oldButton.dispose();
                    await nativeButton.dispose();
                  }
                  return await inspectContent(baseline, kind, true);
                } finally {
                  await original.evaluate((old) => {
                    document
                      .querySelector('[data-reference-danger-alert]')
                      ?.replaceWith(old);
                  });
                  await original.dispose();
                }
              })();
              const scope = {
                mode: 'rev2-panel',
                viewport: page.viewportSize(),
                theme,
                state: value,
                panel: kind,
                expectedCapture: 'rev2-element',
                actualCapture: 'native-element',
                toolbarLayout: 't6',
              } as const;
              const rasterControls =
                actual.rasterControls && expected.rasterControls
                  ? {
                      actual: actual.rasterControls,
                      expected: expected.rasterControls,
                    }
                  : undefined;
              const { pixels, ...pixelApproval } = compareApprovedPanelPixels(
                pixelBrowser,
                scope,
                expectedPng,
                actualPng,
                rasterControls,
              );
              const result = {
                prefix,
                state: value,
                kind,
                actual,
                expected,
                pixels,
                pixelApproval,
                historicalSha256: createHash('sha256')
                  .update(archivedPng)
                  .digest('hex'),
                approvedToolbarLayout: 'T6',
                ...(nativeReloadReference && {
                  nativeReloadReference,
                  reloadAlert,
                }),
                toolbarReferenceSha256: createHash('sha256')
                  .update(toolbarReferencePng)
                  .digest('hex'),
                pointer,
                referenceCarrier: reference.metadataSha256,
                referenceEvidence: await baseline.evaluate(() =>
                  window.__allricePanelsReference!.evidence(),
                ),
              };
              comparisons.push(result);
              // Preserve both screenshots, full frames and every detailed geometry
              // before any width/style/pixel guard; subsequent pairs still execute.
              await writeFile(
                join(artifacts, `${prefix}-geometry.json`),
                JSON.stringify(result, null, 2),
              );
              await page.screenshot({
                path: join(artifacts, `${prefix}-native-frame.png`),
                fullPage: true,
              });
              await baseline.screenshot({
                path: join(artifacts, `${prefix}-rev2-t6-layout-frame.png`),
                fullPage: true,
              });
              if (kind === 'files') {
                for (const [view, geometry] of [
                  [page, actual],
                  [baseline, expected],
                ] as const) {
                  const files = body(view, kind);
                  const picker = await files
                    .locator('[data-select-field]')
                    .boundingBox();
                  const search = await files
                    .getByRole('searchbox', { name: '查找文件' })
                    .boundingBox();
                  expect
                    .soft(picker?.width, prefix + ' approved employee picker')
                    .toBe(126);
                  expect
                    .soft(search?.width ?? 0, prefix + ' visible search')
                    .toBeGreaterThan(0);
                  expect
                    .soft(
                      (search?.x ?? 0) + (search?.width ?? 0),
                      prefix + ' search fits in the pane',
                    )
                    .toBeLessThanOrEqual(geometry.root.x + geometry.root.width);
                }
              }
              // Scoped legacy content must leave the real native chrome,
              // independent pane/clip budget and actual placement unchanged.
              expect
                .soft(
                  compareNativePanelsHostBudget(
                    actual.nativeHost,
                    expected.nativeHost,
                  ),
                  prefix + ' independent native pane/clip budget',
                )
                .toEqual([]);
              for (const key of ['x', 'y', 'width', 'height'] as const) {
                expect
                  .soft(
                    Math.abs(actual.parent[key] - expected.parent[key]),
                    prefix + ' native slot budget ' + key,
                  )
                  .toBeLessThanOrEqual(0.5);
                expect
                  .soft(
                    Math.abs(actual.root[key] - budget.root[key]),
                    prefix + ' actual original placement ' + key,
                  )
                  .toBeLessThanOrEqual(0.5);
              }
              expect
                .soft(
                  expected.paintEvidence!.referenceSurface,
                  prefix + ' isolated pinned document/body owners',
                )
                .toEqual({
                  theme,
                  framework: 'v2',
                  dark: theme === 'dark',
                  rootDisplay: 'contents',
                  bodyDisplay: 'contents',
                });
              expect
                .soft(
                  actual.paintEvidence!.referenceSurface,
                  prefix + ' no reference owner on actual',
                )
                .toBeNull();
              expect
                .soft(
                  actual.paintEvidence!.referenceStyle,
                  prefix + ' no reference CSS on actual',
                )
                .toBeNull();
              expect
                .soft(
                  expected.paintEvidence!.referenceStyle,
                  prefix + ' reference CSS identity',
                )
                .toBe(reference.metadataSha256);
              expect
                .soft(
                  actual.paintEvidence!.currentProductStyles,
                  prefix + ' installed actual product',
                )
                .toBe(1);
              expect
                .soft(
                  expected.paintEvidence!.currentProductStyles,
                  prefix + ' independent pinned reference',
                )
                .toBe(0);
              expect
                .soft(actual.parent.referenceCarrier, prefix + ' actual owner')
                .toBeNull();
              expect
                .soft(
                  expected.parent.referenceCarrier,
                  prefix + ' pinned reference owner',
                )
                .toBe(reference.id);
              expect
                .soft(
                  result.referenceEvidence,
                  prefix + ' actual reference registration',
                )
                .toMatchObject({
                  carrier: reference.id,
                  kind,
                  state: value,
                  theme,
                  retainedReady: true,
                  renderEnabled: true,
                  sessionId: sessions[0],
                  activeKind: `allrice-employee-panels.${kind}`,
                  expanded: true,
                });
              for (const side of [actual, expected]) {
                expect
                  .soft(
                    side.paintEvidence!.subagentCatalogs,
                    prefix + ' transient catalog closed',
                  )
                  .toBe(0);
                expect
                  .soft(
                    side.paintEvidence!.nodes.some(
                      (node) => node.hovered || node.focused,
                    ),
                    prefix + ' neutral real pointer/focus',
                  )
                  .toBe(false);
              }
              expect
                .soft(
                  Math.abs(actual.root.width - expected.root.width),
                  prefix + ' content width',
                )
                .toBeLessThanOrEqual(0.5);
              expect
                .soft(
                  Math.abs(actual.root.height - expected.root.height),
                  prefix + ' content height',
                )
                .toBeLessThanOrEqual(0.5);
              expect
                .soft(actual.root.x, prefix + ' viewport left')
                .toBeGreaterThanOrEqual(-0.5);
              expect
                .soft(
                  actual.root.x + actual.root.width,
                  prefix + ' viewport right',
                )
                .toBeLessThanOrEqual(width + 0.5);
              // Only UI-PR1's approved experience/workflow redesign predates this diff.
              // Files and materials still use the pinned rev2 reference and all negative controls.
              expect
                .soft(
                  actual.elements.every(
                    ({ fontFamily, color }) =>
                      !fontFamily.includes(', -apple-system,') &&
                      color !== 'rgba(0, 0, 0, 0)',
                  ),
                  prefix + ' workbench single-stack typography',
                )
                .toBe(true);
              expect
                .soft(pixels.dimensionsMatch, prefix + ' image dimensions')
                .toBe(true);
              if (kind === 'files' || kind === 'materials') {
                const textAndGeometry = ({ elements }: typeof actual) =>
                  elements.map(
                    ({
                      tag,
                      text,
                      x,
                      y,
                      width,
                      height,
                      fontFamily,
                      fontSize,
                      fontWeight,
                      lineHeight,
                      letterSpacing,
                      color,
                    }) => ({
                      tag,
                      text,
                      x,
                      y,
                      width,
                      height,
                      fontFamily,
                      fontSize,
                      fontWeight,
                      lineHeight,
                      letterSpacing,
                      color,
                    }),
                  );
                expect
                  .soft(
                    textAndGeometry(actual),
                    prefix + ' geometry and typography',
                  )
                  .toEqual(textAndGeometry(expected));
                expect
                  .soft(
                    pixelApproval.accepted,
                    `${prefix} visual parity (${pixels.changedPixels} differing pixels)`,
                  )
                  .toBe(true);
              }
              for (const { reason, png } of negativeCaptures) {
                const negative = compareApprovedPanelPixels(
                  pixelBrowser,
                  scope,
                  expectedPng,
                  png,
                  rasterControls,
                );
                expect(negative.accepted, prefix + ' ' + reason).toBe(false);
              }
              if (prefix === '1440-light-denied-materials') {
                const expectedIcon = rasterControls?.expected.searchIcon;
                expect(expectedIcon).toBeTruthy();
                expect(rasterControls?.actual.searchIcon).toMatchObject({
                  x: expectedIcon!.x,
                  y: expectedIcon!.y,
                  width: expectedIcon!.width,
                  height: expectedIcon!.height,
                });
                const searchIcon = '[data-search-field] > svg';
                const nativeUse = body(page, kind).locator(
                  searchIcon +
                    ' > svg[data-icon="dsw-icon-search-outline-regular"] > use',
                );
                expect(await nativeUse.getAttribute('href')).toBe(
                  '#dsw-icon-search-outline-regular',
                );
                expect(
                  await body(baseline, kind)
                    .locator(searchIcon + ' > path')
                    .count(),
                ).toBe(2);
                // Keep the panel and search field geometry fixed while moving
                // the very SVG whose rasterized edge can legitimately vary.
                const shiftedIcon = await body(page, kind).screenshot({
                  path: join(artifacts, prefix + '-shifted-icon-negative.png'),
                  animations: 'disabled',
                  style:
                    'section[aria-label="企业资料"] [data-search-field] > svg { translate: 1px 0 !important; }',
                });
                const negative = compareApprovedPanelPixels(
                  pixelBrowser,
                  scope,
                  expectedPng,
                  shiftedIcon,
                  rasterControls,
                );
                expect(negative.pixels.dimensionsMatch).toBe(true);
                expect(negative.actualSha256).not.toBe(
                  pixelApproval.actualSha256,
                );
                expect(negative.accepted).toBe(false);
              }
            } catch (error) {
              const failure = {
                prefix,
                error: String(error),
                evidence: await evidence().catch(String),
                referenceOpenedInventory: [...opened],
                referenceEvidence: await baseline
                  .evaluate(
                    () => window.__allricePanelsReference?.evidence() ?? null,
                  )
                  .catch(String),
              };
              comparisons.push(failure);
              await writeFile(
                join(artifacts, `${prefix}-failure.json`),
                JSON.stringify(failure, null, 2),
              );
              await page.screenshot({
                path: join(artifacts, `${prefix}-native-failure.png`),
                fullPage: true,
              });
              await baseline.screenshot({
                path: join(artifacts, `${prefix}-rev2-failure.png`),
                fullPage: true,
              });
              expect.soft(false, prefix + ': ' + String(error)).toBe(true);
            }
            await appendFile(
              join(artifacts, `${width}-${theme}-progress.jsonl`),
              JSON.stringify({ prefix, recorded: comparisons.length }) + '\n',
            );
            // Keep completed pairs even if a later preparation step fails.
            await writeFile(
              join(artifacts, `${width}-${theme}-comparisons.json`),
              JSON.stringify(comparisons, null, 2),
            );
          }
        await writeFile(
          join(artifacts, `${width}-${theme}-comparisons.json`),
          JSON.stringify(comparisons, null, 2),
        );
        expect(comparisons).toHaveLength(panelStates.length * kinds.length);
        await baseline.close();
      }, 180_000);
    }

  it('opens exact delivery details in the locked AllRice Chinese locale', async () => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await command('setTheme', 'light');
    await page.route('**/api/present.host', (route) =>
      route.fulfill({
        json: {
          name: 'isolated headless host',
          available: false,
          fileManager: null,
        },
      }),
    );
    expect((await evidence()).sessionId).toBe(sessions[0]);
    // beforeEach assigns the native page ID from the map's insertion index.
    const pageId = `native-${[...observations.keys()].indexOf(page)}`;
    const sessionPages = (start: number) =>
      network.requests.filter(
        (request, index) =>
          index >= start &&
          request.page === pageId &&
          request.method === 'POST' &&
          new URL(request.url).pathname === '/api/session/events',
      );
    await command('openSession', sessions[1]!);
    const card = page
      .locator('[data-allrice-delivery-groups] [data-presented-file]')
      .first();
    expect(await page.locator('html').getAttribute('lang')).toBe(
      'zh-x-allrice',
    );
    const action = card.getByRole('button', {
      name: /^查看详情 /,
    });
    await action.waitFor();
    await page.screenshot({
      path: join(artifacts, 'b-1440-light-delivery-details.png'),
    });
    expect((await evidence()).sessionId).toBe(sessions[1]);
    const detailsStart = network.requests.length;
    await action.click();
    await expect
      .poll(async () => (await evidence()).activeContent)
      .toBe(
        `dsh-resource://allrice-delivery-version/${encodeURIComponent(sessions[1]!)}/14/0`,
      );
    await page
      .getByText('未找到这次交付对应的已归档版本。', { exact: true })
      .waitFor();
    expect(sessionPages(detailsStart)).toEqual([]);
    const prefetchStart = network.requests.length;
    await command('coldFilesPrefetch');
    await settle(page);
    expect(sessionPages(prefetchStart)).toEqual([]);
    await command('denyWorkspace');
    await page
      .getByRole('status')
      .and(page.getByText('无权访问', { exact: true }))
      .waitFor({ state: 'visible' });
  });

  it('cleans private search citations on native assistant text after split DOM updates, preserving code and links', async () => {
    const result = await page.evaluate(async () => {
      const row = document.createElement('div');
      row.dataset.chatFlowKind = 'assistant-step';
      const paragraph = document.createElement('p');
      const first = document.createTextNode('来源\uE200ci');
      paragraph.append(first);
      row.append(paragraph);
      const code = document.createElement('code');
      const marker = '\uE200cite\uE202turn0search0\uE201';
      code.textContent = marker;
      row.append(code);
      const link = document.createElement('a');
      link.href = 'https://example.com/source';
      link.textContent = '来源链接';
      row.append(link);
      document.body.append(row);
      try {
        await new Promise(requestAnimationFrame);
        const partial = paragraph.textContent;
        paragraph.append(
          document.createTextNode('te\uE202turn0search0\uE201 已核对'),
        );
        await new Promise(requestAnimationFrame);
        const display = paragraph.textContent;
        paragraph.replaceChildren(document.createTextNode('重载' + marker));
        await new Promise(requestAnimationFrame);
        return {
          partial,
          display,
          reload: paragraph.textContent,
          code: code.textContent,
          href: link.href,
        };
      } finally {
        row.remove();
      }
    });
    expect(result).toEqual({
      partial: '来源',
      display: '来源 已核对',
      reload: '重载',
      code: '\uE200cite\uE202turn0search0\uE201',
      href: 'https://example.com/source',
    });
  });

  it('keeps visited right-drawer panels mounted while hidden without extra fetches, updates live header badges, and disposes on session switch (CARBON-REVIEW Mandatory Tests #4 & #5)', async () => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await command('setTheme', 'light');
    await command('unknownFiles', false);
    const entries = page.locator('[aria-label="工作台入口"]');
    // Verify live EmployeePanelsHeader useSyncExternalStore updates on the same mounted DOM.
    await entries
      .getByRole('button', { name: '交付成果，5 项新增', exact: true })
      .waitFor({ state: 'visible' });
    await command('unknownFiles', true);
    await entries
      .getByRole('button', { name: '交付成果', exact: true })
      .waitFor({ state: 'visible' });
    await command('unknownFiles', false);
    await entries
      .getByRole('button', { name: '交付成果，5 项新增', exact: true })
      .waitFor({ state: 'visible' });

    // Visit files and mark its kept-alive host DOM node.
    await open('files');
    const filesSection = body(page, 'files');
    await filesSection.waitFor({ state: 'visible' });
    const toolbarRows = (section: Locator) =>
      section.evaluate((panel) => {
        const frame = panel.getBoundingClientRect();
        const search = panel.querySelector('[data-search-field]')!;
        const row = search.parentElement!;
        const first = row.firstElementChild!.getBoundingClientRect();
        const last = row.lastElementChild!.getBoundingClientRect();
        const tabs = panel
          .querySelector('[role="tablist"]')!
          .getBoundingClientRect();
        return {
          first: {
            top: first.top - frame.top,
            left: first.left - frame.left,
            height: first.height,
          },
          right: frame.right - last.right,
          tabs: {
            top: tabs.top - frame.top,
            left: tabs.left - frame.left,
            right: frame.right - tabs.right,
          },
        };
      });
    const filesRows = await toolbarRows(filesSection);
    expect(filesRows).toEqual({
      first: { top: 20, left: 20, height: 38 },
      right: 20,
      tabs: { top: 62, left: 20, right: 20 },
    });
    await filesSection.locator('xpath=..').evaluate((node) => {
      node.setAttribute('data-keep-alive-probe', 'files-s0');
    });

    // Seed a synthetic scrollable height on the files list while visible so we can verify scrollTop survives Keep-Alive hide/show.
    const scrollList = filesSection.locator('[data-file-list-scroll]');
    await scrollList.waitFor();
    const savedScrollTop = await scrollList.evaluate(async (scroller) => {
      const spacer = document.createElement('div');
      spacer.dataset.keepAliveScrollSpacer = '1';
      spacer.style.cssText = 'flex:none;height:1800px;min-height:1800px';
      scroller.appendChild(spacer);
      scroller.scrollTop = 240;
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
      return scroller.scrollTop;
    });
    expect(savedScrollTop).toBe(240);

    const deliverableReadsBefore = requests.filter((entry) =>
      entry.url.includes('view=deliverables'),
    ).length;

    // Switch to materials tab: the files wrapper stays mounted
    // inside [hidden] with ZERO extra deliverable fetches while hidden.
    await open('materials');
    const materialsSection = body(page, 'materials');
    await materialsSection.waitFor({ state: 'visible' });
    expect(await toolbarRows(materialsSection)).toEqual(filesRows);
    await materialsSection.locator('xpath=..').evaluate((node) => {
      node.setAttribute('data-keep-alive-probe', 'materials-s0');
    });
    const hiddenFiles = page.locator('[data-keep-alive-probe="files-s0"]');
    expect(await hiddenFiles.count()).toBe(1);
    expect(
      await hiddenFiles.evaluate((node) => node.hasAttribute('hidden')),
    ).toBe(true);
    // Fire workbench-files-changed & Escape while files is hidden:
    // ZERO background deliverables fetches, Escape does not hijack active tab, and unread badge is NOT cleared while hidden.
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('allrice:workbench-files-changed'));
    });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    expect(await materialsSection.isVisible()).toBe(true);
    expect(
      requests.filter((entry) => entry.url.includes('view=deliverables'))
        .length,
    ).toBe(deliverableReadsBefore);

    // Switch back to files tab: the exact same kept-alive wrapper becomes visible without remount
    // and preserves scrollTop across the hide/show transition.
    await open('files');
    await filesSection.waitFor({ state: 'visible' });
    expect(await hiddenFiles.count()).toBe(1);
    expect(
      await hiddenFiles.evaluate((node) => node.hasAttribute('hidden')),
    ).toBe(false);
    expect(await toolbarRows(filesSection)).toEqual(filesRows);
    await expect
      .poll(() => scrollList.evaluate((node) => node.scrollTop))
      .toBe(savedScrollTop);
    await scrollList
      .locator('[data-keep-alive-scroll-spacer]')
      .evaluate((node) => node.remove());
    const hiddenMaterials = page.locator(
      '[data-keep-alive-probe="materials-s0"]',
    );
    expect(await hiddenMaterials.count()).toBe(1);
    expect(
      await hiddenMaterials.evaluate((node) => node.hasAttribute('hidden')),
    ).toBe(true);

    // Closing the files tab disposes its kept-alive DOM wrapper immediately.
    await page
      .getByRole('tab', { name: /交付成果/ })
      .getByRole('button', { name: '关闭', exact: true })
      .click();
    await expect
      .poll(async () =>
        page.locator('[data-keep-alive-probe="files-s0"]').count(),
      )
      .toBe(0);

    // 80ms pure-HTTP hover prefetch (CARBON-REVIEW Mandatory Test #7):
    // Hovering < 80ms cancels cleanly with 0 requests; hovering >= 80ms issues pure-HTTP prefetch without opening the tab or touching session keepalive.
    const filesEntry = entries.getByRole('button', { name: /^交付成果/ });
    await command('coldFilesPrefetch');
    await settle(page);
    const readsBeforeQuickHover = requests.filter((entry) =>
      entry.url.includes('view=deliverables'),
    ).length;
    await filesEntry.hover();
    await page.waitForTimeout(30);
    await page.mouse.move(10, 10);
    await page.waitForTimeout(120);
    expect(
      requests.filter((entry) => entry.url.includes('view=deliverables'))
        .length,
    ).toBe(readsBeforeQuickHover);
    expect(requests.some((entry) => entry.url.includes('keepalive'))).toBe(
      false,
    );

    await filesEntry.hover();
    await expect
      .poll(
        () =>
          requests.filter((entry) => entry.url.includes('view=deliverables'))
            .length,
      )
      .toBe(readsBeforeQuickHover + 1);
    await page.mouse.move(10, 10);
    expect(await filesSection.count()).toBe(0);
    expect(requests.some((entry) => entry.url.includes('keepalive'))).toBe(
      false,
    );
    await command('finishFilesPrefetch');

    // Switching to another session hides retained background views (zero visible s0 probes).
    await command('openSession', sessions[1]!);
    await expect
      .poll(async () =>
        page
          .locator('[data-keep-alive-probe$="-s0"]')
          .filter({ visible: true })
          .count(),
      )
      .toBe(0);
  }, 60_000);

  it('keeps all native/runtime errors visible for the whole file', async () => {
    for (const observation of observations.values()) await observation.flush();
    const audit = network.audit();
    expect(audit.issues).toEqual([]);
    expect(audit.unexpectedDiagnostics).toEqual([]);
    expect(audit.unexpectedLogs).toEqual([]);
    expect(audit.unexpectedRequests).toEqual([]);
    // The four visual cases must really exercise denied HTTP and loading aborts.
    for (const prefix of ['native-', 'rev2-']) {
      expect(
        network.fixtures.some(
          (request) =>
            request.page.startsWith(prefix) &&
            request.plan === 'denied' &&
            request.status === 403,
        ),
      ).toBe(true);
      expect(
        network.fixtures.some(
          (request) =>
            request.page.startsWith(prefix) &&
            request.plan === 'loading-exit' &&
            request.failure === 'net::ERR_ABORTED',
        ),
      ).toBe(true);
    }
  });
});
