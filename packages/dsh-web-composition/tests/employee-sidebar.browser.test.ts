import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from './esbuild-browser-fixture';
import { join } from 'node:path';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Frame,
  type Locator,
  type Page,
  type Request,
} from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ICON_SYMBOLS } from '@deepseek-ai/dsh-client-ui-primitives';
import { startInstalledProfile } from './installed-profile';
import { employeeDetailsFixture } from '../../../apps/web/test/employee-details-fixture';
import { documentSession, processSession } from './native-history.mjs';
import { createBrowserArtifacts } from './browser-artifacts';
import { createSidebarFixtureData } from './fixtures/sidebar-data.mjs';
import { compareSidebarPixels } from './sidebar-pixels';
import {
  sidebarBaselineHead,
  writeLegacySidebarBaseline,
} from './legacy-sidebar-baseline';

/** Keep the independent RC.2 layout and use the locked RC.4 artwork for the
 * five glyphs whose renderer changed. The rest of the screenshot stays exact. */
async function useInstalledSidebarArtwork(root: Locator) {
  const glyphs = [
    [
      'button[aria-label="查看归档"] svg',
      'dsw-icon-archive-outline-regular',
      1,
    ],
    [
      'button[aria-label="自动化任务"] svg',
      'dsw-icon-clock-outline-regular',
      1,
    ],
    ['button[aria-label="设置"] svg', 'dsw-icon-settings-outline-medium', 1],
    [
      '[data-row-key^="workspace:"] svg[width="12"][height="12"]',
      'dsw-icon-chevron-down-outline-regular',
      3,
    ],
    [
      'button[aria-label^="查看"][aria-label$="详情"] svg',
      'dsw-icon-chevron-right-outline-regular',
      2,
    ],
  ] as const;
  const original = await root.evaluate(
    (element, definitions) => {
      const namespace = 'http://www.w3.org/2000/svg';
      const sprite = document.createElementNS(namespace, 'svg');
      sprite.setAttribute('aria-hidden', 'true');
      sprite.setAttribute('data-reference-sidebar-artwork', '');
      sprite.style.cssText =
        'position:absolute;width:0;height:0;overflow:hidden';
      document.body.prepend(sprite);
      return definitions.map(({ selector, id, markup }) => {
        const artwork = new DOMParser().parseFromString(
          markup,
          'image/svg+xml',
        ).documentElement;
        const symbol = document.createElementNS(namespace, 'symbol');
        symbol.id = 'reference-' + id;
        for (const { name, value } of artwork.attributes)
          if (
            !['xmlns', 'width', 'height', 'class', 'aria-hidden'].includes(name)
          )
            symbol.setAttribute(name, value);
        symbol.append(
          ...[...artwork.childNodes].map((node) =>
            document.importNode(node, true),
          ),
        );
        sprite.append(symbol);
        return [...element.querySelectorAll<SVGSVGElement>(selector)].map(
          (old) => {
            const html = old.outerHTML;
            const svg = document.createElementNS(namespace, 'svg');
            for (const attr of ['width', 'height', 'class', 'aria-hidden'])
              if (old.hasAttribute(attr))
                svg.setAttribute(attr, old.getAttribute(attr)!);
            svg.setAttribute('data-icon', id);
            const use = document.createElementNS(namespace, 'use');
            use.setAttribute('href', '#' + symbol.id);
            svg.append(use);
            old.replaceWith(svg);
            return html;
          },
        );
      });
    },
    glyphs.map(([selector, id]) => ({
      selector,
      id,
      markup: ICON_SYMBOLS[id],
    })),
  );
  expect(original.map((nodes) => nodes.length)).toEqual(
    glyphs.map(([, , size]) => size),
  );
  return () =>
    root.evaluate(
      (element, groups) => {
        for (const { selector, nodes } of groups)
          for (const [index, node] of [
            ...element.querySelectorAll(selector),
          ].entries())
            node.outerHTML = nodes[index]!;
        document.querySelector('[data-reference-sidebar-artwork]')!.remove();
      },
      glyphs.map(([selector], index) => ({
        selector,
        nodes: original[index]!,
      })),
    );
}

interface OwnerEvent {
  event: string;
  root?: string;
  employee?: string;
}

interface SidebarTest {
  fixtureEmployee: string;
  commands: { name: string; id?: string }[];
  settingsLauncher: () => { ready: boolean; open: boolean };
  openSession: (id: string) => void;
  setTheme: (theme: 'light' | 'dark') => void;
  setPersonalCreation: (scope?: {
    organizationId: string;
    workspaceId: string;
    viewerId: string;
  }) => void;
  setState: (state: string) => void;
  baseline: (shown: boolean, width?: number) => void;
  controlledOwner: {
    events: OwnerEvent[];
    start: () => void;
    holdNextCreation: () => void;
    pendingCreation: () => string | null;
    releaseCreation: () => void;
    changeRevision: () => void;
    denyNext: () => void;
    deliverLate: (root: string) => void;
    stop: () => Promise<void>;
  };
  nativeInput: (
    id?: string,
  ) => Promise<{ draft: string; attachmentCount: number }>;
  retainInput: (id?: string) => Promise<void>;
  releaseInput: (id?: string) => void;
  nativeRetention: (id?: string) => {
    referenceCount: number;
    retainedBy: Record<string, number>;
  };
  nativeReady: (id?: string) => Promise<string>;
  nativeScroll: (id?: string) => {
    anchorKey: string;
    anchorTop: number;
    scrollTop: number;
  } | null;
}
declare global {
  interface Window {
    __allriceSidebarTest?: SidebarTest;
    __allriceFixtureEmployee?: string;
  }
}

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      ),
  );

const readingSnapshot = (node: Element) => ({
  at: performance.now(),
  sessionId: node
    .closest('[data-conversation-session]')
    ?.getAttribute('data-conversation-session'),
  scrollTop: node.scrollTop,
  scrollHeight: node.scrollHeight,
  clientHeight: node.clientHeight,
  saved: window.__allriceSidebarTest!.nativeScroll(),
  retention: window.__allriceSidebarTest!.nativeRetention(),
});

const avatarSelector = '[data-employee-heading] [data-employee-avatar]';
const pixelTolerance =
  'Exact decoded RGBA except up to 29 pixels, at most one RGB level each, on the left corners of matching avatar tiles in 390px previews on locked Linux Chromium at DPR 1.';

const sidebarGeometry = (view: Page, selector = '#chat-sidebar') =>
  view.locator(selector).evaluate((frame, avatarSelector) => {
    const read = (node: Element | null) => {
      if (!node) return null;
      const { x, y, width, height } = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return {
        rect: { x, y, width, height },
        className: node.className,
        display: style.display,
        position: style.position,
        width: style.width,
        minWidth: style.minWidth,
        flex: style.flex,
        gridTemplateColumns: style.gridTemplateColumns,
        boxSizing: style.boxSizing,
        borderLeftWidth: style.borderLeftWidth,
        borderRightWidth: style.borderRightWidth,
        reservedScrollbarWidth:
          width -
          node.clientWidth -
          parseFloat(style.borderLeftWidth) -
          parseFloat(style.borderRightWidth),
        clientWidth: node.clientWidth,
        scrollWidth: node.scrollWidth,
        scrollbarGutter: style.scrollbarGutter,
        scrollbarToken: style.getPropertyValue('--dsh-scrollbar-width').trim(),
        scrollbarPaintWidth: getComputedStyle(node, '::-webkit-scrollbar')
          .width,
        fontFamily: style.fontFamily,
        fontWeight: style.fontWeight,
        fontSize: style.fontSize,
        lineHeight: style.lineHeight,
        letterSpacing: style.letterSpacing,
        fontSmoothing: style.getPropertyValue('-webkit-font-smoothing'),
        textAutospace: style.getPropertyValue('text-autospace'),
        cornerShape: style.getPropertyValue('corner-shape'),
        labelSecondary: style
          .getPropertyValue('--dsw-alias-label-secondary')
          .trim(),
        labelTertiary: style
          .getPropertyValue('--dsw-alias-label-tertiary')
          .trim(),
        leafText: node.childElementCount ? null : node.textContent,
        color: style.color,
        backgroundColor: style.backgroundColor,
        // Retain paint inputs as well as layout when an exact RGBA gate fails.
        // These are diagnostics, never masks/tolerances or replacement styles.
        backgroundImage: style.backgroundImage,
        borderRadius: style.borderRadius,
        opacity: style.opacity,
        filter: style.filter,
        backdropFilter: style.backdropFilter,
        transform: style.transform,
        willChange: style.willChange,
        isolation: style.isolation,
        mixBlendMode: style.mixBlendMode,
        maskImage: style.maskImage,
        clipped: node.hasAttribute('data-clipped'),
        scrolled: node.hasAttribute('data-scrolled'),
        animations: node.getAnimations().map((animation) => ({
          playState: animation.playState,
          currentTime: animation.currentTime,
          timing: animation.effect?.getComputedTiming(),
        })),
        hovered: node.matches(':hover'),
        focused: node === document.activeElement,
      };
    };
    const tree = frame.querySelector('[role="tree"][aria-label="员工与工作"]');
    // The old compact main owns a 57px anchor track; the native slot is inside
    // its own bordered column. Neither hidden anchor is the fixed overlay.
    let column = frame,
      grid = frame.parentElement;
    while (grid && getComputedStyle(grid).display !== 'grid') {
      column = grid;
      grid = grid.parentElement;
    }
    const firstTrack = grid
      ? parseFloat(getComputedStyle(grid).gridTemplateColumns)
      : NaN;
    const columnStyle = getComputedStyle(column);
    const columnInset =
      column === frame
        ? 0
        : parseFloat(columnStyle.borderLeftWidth) +
          parseFloat(columnStyle.borderRightWidth) +
          parseFloat(columnStyle.paddingLeft) +
          parseFloat(columnStyle.paddingRight);
    return {
      viewport: { width: innerWidth, height: innerHeight },
      compact: matchMedia('(max-width: 760px)').matches,
      document: {
        lang: document.documentElement.lang,
        theme: document.documentElement.getAttribute('data-theme'),
        dark: document.body.hasAttribute('data-ds-dark-theme'),
        fonts: document.fonts.status,
        dpr: devicePixelRatio,
      },
      frame: read(frame),
      root: read(frame.lastElementChild),
      parent: read(frame.parentElement),
      layout: read(frame.parentElement?.parentElement ?? null),
      body: read(document.body),
      hostGrid: read(grid),
      hostColumn: read(column),
      anchorBudget: {
        kind: column === frame ? 'grid-track' : 'column-content',
        firstTrack,
        columnInset,
        width: firstTrack - columnInset,
      },
      tree: read(tree),
      groups: [...(tree?.querySelectorAll(':scope > section') ?? [])].map(
        (group) => {
          const label = group.getAttribute('aria-label');
          const row = group.querySelector('[data-row-key^="workspace:"]');
          const title = [...(row?.querySelectorAll('span') ?? [])].find(
            (node) => !node.childElementCount && node.textContent === label,
          );
          const range = document.createRange();
          if (title) range.selectNodeContents(title);
          return {
            label,
            card: read(group.firstElementChild),
            row: read(row),
            avatar: read(group.querySelector(avatarSelector)),
            title: read(title ?? null),
            titleLines: title
              ? [...range.getClientRects()].map(({ x, y, width, height }) => ({
                  x,
                  y,
                  width,
                  height,
                }))
              : [],
            actions: [
              ...group.firstElementChild!.querySelectorAll('button'),
            ].map(read),
            sessions: [
              ...group.querySelectorAll('[data-row-key^="session:"]'),
            ].map((session) => ({
              id: session.getAttribute('data-row-key'),
              row: read(session),
              title: read(session.children[1] ?? null),
              time: read(session.children[2] ?? null),
            })),
          };
        },
      ),
    };
  }, avatarSelector);

type SidebarGeometry = Awaited<ReturnType<typeof sidebarGeometry>>;

const sidebarVisualDifferences = (
  before: SidebarGeometry,
  after: SidebarGeometry,
  compareEmployeeRows = true,
) => {
  const differences: string[] = [];
  const box = (
    path: string,
    a: SidebarGeometry['root'],
    b: SidebarGeometry['root'],
    verticalOffset = 0,
  ) => {
    if (!a || !b) {
      differences.push(`${path}: missing measured element`);
      return;
    }
    for (const key of ['x', 'y', 'width', 'height'] as const)
      if (
        Math.abs(
          a.rect[key] - b.rect[key] - (key === 'y' ? verticalOffset : 0),
        ) > 0.5
      )
        differences.push(`${path}.${key}: ${a.rect[key]} / ${b.rect[key]}`);
    for (const key of [
      'clientWidth',
      'scrollWidth',
      'reservedScrollbarWidth',
    ] as const)
      if (Math.abs(a[key] - b[key]) > 0.5)
        differences.push(`${path}.${key}: ${a[key]} / ${b[key]}`);
    for (const key of [
      'fontFamily',
      'fontWeight',
      'fontSize',
      'lineHeight',
      'letterSpacing',
      'fontSmoothing',
      'textAutospace',
      'cornerShape',
      'leafText',
      'color',
      'backgroundColor',
      'hovered',
      'focused',
    ] as const)
      if (a[key] !== b[key])
        differences.push(`${path}.${key}: ${a[key]} / ${b[key]}`);
  };
  box('root', before.root, after.root);
  box('tree', before.tree, after.tree);
  if (before.tree?.scrollbarPaintWidth !== after.tree?.scrollbarPaintWidth)
    differences.push(
      `tree.scrollbarPaintWidth: ${before.tree?.scrollbarPaintWidth} / ${after.tree?.scrollbarPaintWidth}`,
    );
  if (before.groups.length !== after.groups.length)
    differences.push('group count differs');
  before.groups.forEach((group, index) => {
    const current = after.groups[index];
    if (!current || group.label !== current.label) {
      differences.push(`group ${index}: identity differs`);
      return;
    }
    if (compareEmployeeRows) {
      for (const key of ['card', 'row', 'avatar', 'title'] as const)
        box(`${group.label}.${key}`, group[key], current[key]);
      if (group.titleLines.length !== current.titleLines.length)
        differences.push(`${group.label}: title line count differs`);
      group.titleLines.forEach((line, index) => {
        const other = current.titleLines[index];
        for (const key of ['x', 'y', 'width', 'height'] as const)
          if (!other || Math.abs(line[key] - other[key]) > 0.5)
            differences.push(`${group.label}.line${index}.${key} differs`);
      });
      if (group.actions.length !== current.actions.length)
        differences.push(`${group.label}: action count differs`);
      group.actions.forEach((action, index) =>
        box(
          `${group.label}.action${index}`,
          action,
          current.actions[index] ?? null,
        ),
      );
    }
    if (group.sessions.length !== current.sessions.length)
      differences.push(`${group.label}: session count differs`);
    // The new employee row moves the whole session list. Keep relative
    // placement and all other session geometry checked against the baseline.
    const verticalOffset = compareEmployeeRows
      ? 0
      : (group.sessions[0]?.row?.rect.y ?? 0) -
        (current.sessions[0]?.row?.rect.y ?? 0);
    group.sessions.forEach((session, index) => {
      const other = current.sessions[index];
      if (!other || other.id !== session.id)
        differences.push(`${session.id}: identity differs`);
      else
        for (const key of ['row', 'title', 'time'] as const)
          box(`${session.id}.${key}`, session[key], other[key], verticalOffset);
    });
  });
  return differences;
};

const prepareSidebarCapture = async (view: Page) => {
  const viewport = view.viewportSize()!;
  // Actual pointer/focus events, not a CSS :hover override. The last viewport
  // pixel is outside both desktop and compact sidebar content.
  await view.mouse.move(viewport.width - 1, viewport.height - 1);
  await view.evaluate(async () => {
    if (document.activeElement instanceof HTMLElement)
      document.activeElement.blur();
    await document.fonts.ready;
  });
  await view.waitForFunction(() => {
    const root = document.querySelector('#chat-sidebar')!.lastElementChild!;
    return !root.matches(':hover') && !root.querySelector(':hover');
  });
  await settle(view);
};

suite('real AllRice sidebar in installed native profiles', () => {
  const hosts: Awaited<ReturnType<typeof startInstalledProfile>>[] = [];
  const errors: string[] = [],
    legacyRequests: string[] = [];
  let browser: Browser,
    context: BrowserContext,
    page: Page,
    other: Page,
    legacy: Page,
    artifacts: string,
    legacyUrl: string;
  let readingAttempt: Record<string, unknown> | undefined;
  let personalCreationPage: Page | undefined;
  let createdEmployeeDetailsUrl: string | undefined;

  const open = async (
    view: Page,
    host: (typeof hosts)[number],
    marketReads?: string[],
  ) => {
    view.setDefaultTimeout(15_000);
    view.on('pageerror', (error) => errors.push(error.message));
    view.on('request', (request) => {
      const { pathname: path, search } = new URL(request.url());
      if (
        marketReads &&
        path === '/api/v1/employee-market' &&
        request.method() === 'GET'
      ) {
        marketReads.push(path + search);
        return;
      }
      if (
        view === personalCreationPage &&
        ((path === '/api/v1/employee-instances' &&
          request.method() === 'POST') ||
          (request.url() === createdEmployeeDetailsUrl &&
            request.method() === 'GET'))
      )
        return;
      if (path.startsWith('/api/v1/')) legacyRequests.push(path);
    });
    // Use the public launch-token exchange with the BrowserContext's Cookie
    // jar, then load the native application once with that established Cookie.
    const authenticated = await view.context().request.get(host.authUrl, {
      timeout: 15_000,
    });
    try {
      expect(authenticated.status()).toBe(200);
      expect(new URL(authenticated.url()).origin).toBe(host.origin);
    } finally {
      await authenticated.dispose();
    }
    await view.goto(host.origin, { waitUntil: 'commit' });
    const proceed = view.getByRole('button', { name: /^(Continue|继续)$/ });
    await proceed
      .waitFor({ state: 'visible', timeout: 5000 })
      .catch(() => undefined);
    if (await proceed.isVisible()) await proceed.click();
    try {
      await view.waitForFunction(() => !!window.__allriceSidebarTest);
    } catch (error) {
      console.info('Native sidebar startup did not activate', {
        document: new URL(view.url()).pathname,
        bootStatus: await view
          .locator('body')
          .innerText({ timeout: 1000 })
          .then((value) =>
            value.replace(/token=[^\s]+/g, 'token=[redacted]').slice(0, 900),
          )
          .catch(() => ''),
        pageErrors: errors.map((value) =>
          value.replace(/token=[^\s]+/g, 'token=[redacted]'),
        ),
      });
      throw error;
    }
    await view
      .getByText('请核对三条销售记录，计算合计，并简要说明结果。', {
        exact: true,
      })
      .waitFor();
  };

  beforeAll(async () => {
    artifacts = await createBrowserArtifacts();
    console.info(`Employee sidebar browser evidence: ${artifacts}`);
    legacyUrl = await writeLegacySidebarBaseline(artifacts);
    const options = {
      fixtureGlobals: {
        __allriceSidebarFixtureData: createSidebarFixtureData(),
        __allriceSidebarNativeSessions: {
          first: processSession,
          second: documentSession,
        },
      },
    };
    hosts.push(
      await startInstalledProfile(
        new URL('./fixtures/sidebar-client.js', import.meta.url),
        options,
      ),
    );
    hosts.push(
      await startInstalledProfile(
        new URL('./fixtures/sidebar-client.js', import.meta.url),
        options,
      ),
    );
    browser = await chromium.launch({
      headless: true,
      // Compare the same text and shape rasterization across the two hosts.
      // Rasterize whole tiles in both hosts so a previously repainted button
      // edge is compared with the same full-frame antialiasing as a fresh one.
      args: ['--disable-lcd-text', '--disable-gpu', '--disable-partial-raster'],
      ...(process.env.ALLRICE_BROWSER_EXECUTABLE
        ? { executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE }
        : {}),
    });
    // Both Hosts share one browser context; distinct origins, not two incognito
    // contexts, supply native localStorage isolation in this experiment.
    context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
      timezoneId: 'UTC',
    });
    await context.addInitScript(() => {
      Date.now = () => Date.parse('2026-11-21T12:00:00.000Z');
    });
    page = await context.newPage();
    other = await context.newPage();
    legacy = await context.newPage();
    legacy.on('pageerror', (error) =>
      errors.push(`pinned base: ${error.message}`),
    );
    await other.addInitScript(() => {
      window.__allriceFixtureEmployee = 'writer';
    });
    await open(page, hosts[0]!);
    await open(other, hosts[1]!);
  }, 90_000);

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      for (const host of hosts.reverse()) await host.close();
    }
  });

  afterEach(async ({ task }) => {
    const reading = readingAttempt;
    readingAttempt = undefined;
    if (task.result?.state !== 'fail' || !artifacts || !page || page.isClosed())
      return;
    await page.screenshot({
      animations: 'disabled',
      path: join(artifacts, `first-failure-${task.id}.png`),
      fullPage: true,
    });
    await writeFile(
      join(artifacts, `first-failure-${task.id}.json`),
      JSON.stringify(
        {
          name: task.name,
          errors: task.result.errors,
          pageErrors: errors,
          legacyRequests,
          navigation: await page.evaluate(() => ({
            commands: window.__allriceSidebarTest?.commands,
            events: window.__allriceSidebarTest?.controlledOwner.events,
          })),
          layout: await page
            .evaluate(() => {
              const describe = (node: Element) => {
                const rect = node.getBoundingClientRect(),
                  style = getComputedStyle(node);
                return {
                  tag: node.tagName,
                  className: node.getAttribute('class'),
                  label: node.getAttribute('aria-label'),
                  rect: rect.toJSON(),
                  display: style.display,
                  position: style.position,
                  zIndex: style.zIndex,
                  padding: style.padding,
                  margin: style.margin,
                  font: style.font,
                  color: style.color,
                  pointerEvents: style.pointerEvents,
                };
              };
              const sidebar = document.querySelector('#chat-sidebar');
              const targets = [
                sidebar,
                sidebar?.firstElementChild,
                document.querySelector('[data-row-key="session:thread-0"]'),
                document.querySelector('[aria-label="自动化任务"]'),
                document.querySelector(
                  '[role="dialog"][aria-label="创建 AI 员工"]',
                ),
                [...(sidebar?.querySelectorAll('button') ?? [])].find(
                  (button) => button.textContent?.startsWith('展开其余'),
                ),
              ].filter((node): node is Element => !!node);
              return targets.map((node) => {
                const rect = node.getBoundingClientRect();
                return {
                  ...describe(node),
                  centerHitStack: document
                    .elementsFromPoint(
                      rect.x + rect.width / 2,
                      rect.y + rect.height / 2,
                    )
                    .slice(0, 6)
                    .map(describe),
                };
              });
            })
            .catch((error) => ({ diagnosticError: String(error) })),
          reading: reading && {
            ...reading,
            last: await page
              .locator('[data-conversation-scroll]')
              .first()
              .evaluate(readingSnapshot)
              .catch((error) => ({ error: String(error) })),
          },
        },
        null,
        2,
      ),
    );
  });

  it('aligns the collapsed avatars and gives expanded sidebar actions distinct feedback', async () => {
    const view = await browser.newPage({
      viewport: { width: 1440, height: 1000 },
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
    });
    const centerX = (box: { x: number; width: number }) =>
      box.x + box.width / 2;
    try {
      await view.addInitScript(() => {
        Object.assign(window, { __allriceSidebarChromeFixture: true });
      });
      await open(view, hosts[0]!);
      const sidebar = view.locator('#chat-sidebar');
      const card = sidebar.locator('[data-employee-heading="rice"]');
      const toggle = card.getByRole('treeitem', { name: 'Rice', exact: true });
      const plus = card.getByRole('button', {
        name: '和 Rice 开新会话',
        exact: true,
      });
      const menu = card.getByRole('button', {
        name: 'Rice的员工操作',
        exact: true,
      });
      const togglePaint = (row = toggle) =>
        row.evaluate((button) => {
          const card = button.closest('[data-employee-heading]')!;
          const paint = getComputedStyle(button);
          const before = getComputedStyle(button, '::before');
          const transparent = 'rgba(0, 0, 0, 0)';
          return {
            height: button.getBoundingClientRect().height,
            cardHeight: card.getBoundingClientRect().height,
            cardFill: getComputedStyle(card).backgroundColor,
            painted:
              paint.backgroundColor !== transparent ||
              (before.content !== 'none' &&
                before.display !== 'none' &&
                Number(before.opacity) > 0 &&
                (before.backgroundColor !== transparent ||
                  before.backgroundImage !== 'none')),
          };
        });
      const actionPaint = (action: Locator) =>
        action.evaluate((button) => {
          const card = button.closest('[data-employee-heading]')!;
          const rail = button.closest('#chat-sidebar')!.lastElementChild!;
          const context = document.createElement('canvas').getContext('2d')!;
          function fill(color: string) {
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
          }
          fill(getComputedStyle(rail).backgroundColor);
          fill(getComputedStyle(card).backgroundColor);
          const base = Array.from(context.getImageData(0, 0, 1, 1).data);
          const style = getComputedStyle(button);
          const bounds = button.getBoundingClientRect();
          const icon = button.querySelector('svg')!;
          const glyph = icon.getBoundingClientRect();
          const cardBounds = card.getBoundingClientRect();
          fill(style.backgroundColor);
          const highlight = Array.from(context.getImageData(0, 0, 1, 1).data);
          return {
            delta: Math.abs(
              (highlight[0]! +
                highlight[1]! +
                highlight[2]! -
                base[0]! -
                base[1]! -
                base[2]!) /
                3,
            ),
            width: bounds.width,
            height: bounds.height,
            radii: [
              style.borderTopLeftRadius,
              style.borderTopRightRadius,
              style.borderBottomRightRadius,
              style.borderBottomLeftRadius,
            ],
            icon: getComputedStyle(icon).color,
            primary: getComputedStyle(card).color,
            glyphOffsetX: Math.abs(
              glyph.x + glyph.width / 2 - (bounds.x + bounds.width / 2),
            ),
            glyphOffsetY: Math.abs(
              glyph.y + glyph.height / 2 - (bounds.y + bounds.height / 2),
            ),
            glyphContained:
              glyph.left >= bounds.left &&
              glyph.right <= bounds.right &&
              glyph.top >= bounds.top &&
              glyph.bottom <= bounds.bottom,
            cardInset: cardBounds.right - bounds.right,
          };
        });
      const assertFeedback = async (action: Locator) => {
        const style = await actionPaint(action);
        expect.soft(style.width).toBe(24);
        expect.soft(style.height).toBe(24);
        expect.soft(style.radii).toEqual(['6px', '6px', '6px', '6px']);
        expect.soft(style.icon).toBe(style.primary);
        expect.soft(style.delta).toBeGreaterThanOrEqual(12);
        expect.soft(style.glyphOffsetX).toBeLessThanOrEqual(0.5);
        expect.soft(style.glyphOffsetY).toBeLessThanOrEqual(0.5);
        expect.soft(style.glyphContained).toBe(true);
        expect.soft(style.cardInset).toBeGreaterThanOrEqual(2);
      };
      for (const theme of ['light', 'dark'] as const) {
        await view.evaluate(
          (theme) => window.__allriceSidebarTest!.setTheme(theme),
          theme,
        );
        await toggle.hover();
        const hovered = await togglePaint();
        expect.soft(hovered.height).toBeGreaterThanOrEqual(48);
        expect.soft(hovered.height).toBe(hovered.cardHeight);
        expect.soft(hovered.cardFill).not.toBe('rgba(0, 0, 0, 0)');
        expect.soft(hovered.painted).toBe(false);
        await view.mouse.down();
        expect.soft((await togglePaint()).painted).toBe(false);
        await view.mouse.up();
        await view.keyboard.press('Tab');
        await toggle.focus();
        expect(
          await toggle.evaluate((button) => button.matches(':focus-visible')),
        ).toBe(true);
        expect.soft((await togglePaint()).painted).toBe(false);
        await card.screenshot({
          path: join(artifacts, `expanded-card-${theme}.png`),
          animations: 'disabled',
        });
        for (const action of [plus, menu]) {
          await action.hover();
          await assertFeedback(action);
        }
        await card.screenshot({
          path: join(artifacts, `expanded-action-${theme}.png`),
          animations: 'disabled',
        });
        await view.keyboard.press('Tab');
        await plus.focus();
        await view.mouse.move(900, 900);
        expect(
          await plus.evaluate((button) => button.matches(':focus-visible')),
        ).toBe(true);
        await assertFeedback(plus);
        await menu.press('Enter');
        await expect
          .poll(() => menu.getAttribute('aria-expanded'))
          .toBe('true');
        await assertFeedback(menu);
        await view.keyboard.press('Escape');
        const empty = sidebar.getByRole('region', {
          name: '空员工',
          exact: true,
        });
        const emptyRow = empty.getByRole('treeitem', {
          name: '空员工',
          exact: true,
        });
        await view.mouse.move(900, 900);
        await emptyRow.evaluate((button) => (button as HTMLElement).blur());
        const idleFill = (await togglePaint(emptyRow)).cardFill;
        await emptyRow.hover();
        const inactiveHover = await togglePaint(emptyRow);
        expect.soft(inactiveHover.cardFill).not.toBe(idleFill);
        expect.soft(inactiveHover.painted).toBe(false);
        expect.soft(inactiveHover.height).toBe(inactiveHover.cardHeight);
        await emptyRow.click();
        await emptyRow.press('ArrowRight');
        expect.soft(await emptyRow.getAttribute('aria-expanded')).toBeNull();
        expect.soft(await empty.getByRole('group').count()).toBe(0);
        const emptyPlus = empty.getByRole('button', {
          name: '和 空员工 开新会话',
          exact: true,
        });
        expect.soft(await emptyPlus.isEnabled()).toBe(true);

        await sidebar
          .getByRole('button', { name: '收起侧边栏', exact: true })
          .click();
        const tree = sidebar.locator('[role="tree"][data-collapsed]');
        await tree.waitFor();
        await prepareSidebarCapture(view);
        const rail = (await sidebar.boundingBox())!;
        const nav = await Promise.all(
          ['自动化任务', '职业技能', '员工市场'].map((name) =>
            sidebar
              .getByRole('button', { name, exact: true })
              .locator('svg')
              .boundingBox(),
          ),
        );
        const avatars = await tree
          .locator('button > svg[data-employee-avatar]')
          .evaluateAll((images) =>
            images.map((image) => {
              const rect = image.getBoundingClientRect();
              const button = image.closest('button')!.getBoundingClientRect();
              const tree = image
                .closest('[role="tree"]')!
                .getBoundingClientRect();
              return {
                rect: rect.toJSON(),
                contained: [button, tree].every(
                  (outer) =>
                    rect.left >= outer.left - 0.5 &&
                    rect.right <= outer.right + 0.5 &&
                    rect.top >= outer.top - 0.5 &&
                    rect.bottom <= outer.bottom + 0.5,
                ),
              };
            }),
          );
        expect(avatars.length).toBeGreaterThan(0);
        for (const { rect, contained } of avatars) {
          expect.soft(rect.width).toBe(28);
          expect.soft(rect.height).toBe(28);
          expect.soft(contained).toBe(true);
          expect
            .soft(Math.abs(centerX(rect) - centerX(rail)))
            .toBeLessThanOrEqual(0.5);
          for (const icon of nav)
            expect
              .soft(Math.abs(centerX(rect) - centerX(icon!)))
              .toBeLessThanOrEqual(0.5);
        }
        await sidebar.screenshot({
          path: join(artifacts, `collapsed-avatars-${theme}.png`),
          animations: 'disabled',
        });
        await sidebar
          .getByRole('button', { name: '展开侧边栏', exact: true })
          .click();
        await toggle.waitFor();
      }
    } finally {
      await view.close();
    }
  }, 60_000);

  it('opens the personal creation dialog and keeps the sidebar usable after server rejections', async ({
    onTestFinished,
  }) => {
    personalCreationPage = page;
    const workspace = {
      organizationId: randomUUID(),
      workspaceId: randomUUID(),
      viewerId: randomUUID(),
    };
    const createRequests: Request[] = [];
    const failures = [
      {
        code: 'VERSION_CONFLICT',
        message:
          '员工配置已变化，或请求标识被用于不同修改。请读取最新版本后重试。',
      },
      { code: 'QUOTA_EXCEEDED', message: '每人最多 13 个员工' },
      {
        code: 'QUOTA_EXCEEDED',
        message: '当前工作台还没确认停机，停机后可以创建更多员工。',
      },
    ];
    const instanceId = randomUUID();
    const detailUrl = new URL(
      `/api/v1/employee-instances/${instanceId}/content`,
      page.url(),
    );
    detailUrl.searchParams.set('workspaceId', workspace.workspaceId);
    const detailsEndpoint = (url: URL) => url.href === detailUrl.href;
    createdEmployeeDetailsUrl = detailUrl.href;
    const detailRequests: Request[] = [];
    await page.route(detailsEndpoint, (route) => {
      detailRequests.push(route.request());
      const sample = employeeDetailsFixture();
      return route.fulfill({
        json: {
          ...sample,
          profile: {
            ...sample.profile,
            instanceId,
            name: '资料助手',
            kind: 'custom',
          },
          content: { ...sample.content, instanceId },
        },
      });
    });
    const createEndpoint = '**/api/v1/employee-instances';
    onTestFinished(async () => {
      personalCreationPage = undefined;
      createdEmployeeDetailsUrl = undefined;
      await page.unroute(createEndpoint);
      await page.unroute(detailsEndpoint);
      await page.evaluate(() =>
        window.__allriceSidebarTest!.setPersonalCreation(),
      );
    });
    await page.route(createEndpoint, async (route) => {
      const request = route.request();
      const index = createRequests.push(request) - 1;
      if (index < failures.length)
        return route.fulfill({ status: 409, json: { error: failures[index] } });
      const { profile } = request.postDataJSON();
      const version = {
        kind: 'tenant_version',
        employeeVersionId: randomUUID(),
      };
      const now = new Date().toISOString();
      return route.fulfill({
        status: 201,
        json: {
          instance: {
            id: instanceId,
            assignmentId: randomUUID(),
            organizationId: workspace.organizationId,
            workspaceId: workspace.workspaceId,
            ownerId: workspace.viewerId,
            kind: 'custom',
            revision: 1,
            profile,
            source: version,
            creationSource: version,
            createdAt: now,
            updatedAt: now,
          },
        },
      });
    });
    await page.evaluate(
      (scope) => window.__allriceSidebarTest!.setPersonalCreation(scope),
      workspace,
    );
    const sidebar = page.locator('#chat-sidebar');
    const create = sidebar.getByRole('button', {
      name: '创建员工',
      exact: true,
    });
    const dialog = page.getByRole('dialog', { name: '创建 AI 员工' });
    await create.click();
    expect(createRequests).toHaveLength(0);
    await dialog.locator('[data-employee-name]').fill('资料助手');
    const submit = dialog.getByRole('button', {
      name: '确认创建',
      exact: true,
    });
    for (const message of [
      failures[0]!.message,
      '员工名额已满，最多可以有 13 个员工。可以关闭此窗口，继续使用已有员工。',
      failures[2]!.message,
    ]) {
      await submit.click();
      await dialog
        .getByRole('alert')
        .getByText(message, { exact: true })
        .waitFor();
    }
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await sidebar.getByRole('treeitem', { name: 'Rice', exact: true }).hover();
    const details = sidebar.getByRole('button', {
      name: 'Rice的员工操作',
      exact: true,
    });
    const beforeDetails = await page.evaluate(
      () => window.__allriceSidebarTest!.commands.length,
    );
    await details.click();
    await page
      .getByRole('menuitem', { name: '员工详情', exact: true })
      .press('Enter');
    await expect
      .poll(() =>
        page.evaluate(
          (before) => window.__allriceSidebarTest!.commands.slice(before),
          beforeDetails,
        ),
      )
      .toContainEqual({ name: 'details', id: 'rice' });
    await sidebar
      .getByRole('button', { name: '收起侧边栏', exact: true })
      .click();
    await create.click();
    await dialog.waitFor();
    // The modal leaves the expanded sidebar visible behind its backdrop
    // while keeping it out of the accessibility tree.
    await sidebar
      .getByRole('button', {
        name: '收起侧边栏',
        exact: true,
        includeHidden: true,
      })
      .waitFor();
    expect(
      await sidebar
        .getByRole('button', { name: '收起侧边栏', exact: true })
        .count(),
    ).toBe(0);
    await dialog.locator('[data-employee-name]').fill('资料助手');
    await submit.click();
    await dialog.waitFor({ state: 'detached' });
    expect(
      await page.evaluate(
        () => window.__allriceSidebarTest!.commands.at(-1)?.name,
      ),
    ).toBe('created-employee');
    expect(createRequests).toHaveLength(4);
    const [first, ...retries] = createRequests.map((request) =>
      request.postDataJSON(),
    );
    expect(first).toMatchObject({
      workspaceId: workspace.workspaceId,
      expectedOwnerId: workspace.viewerId,
      profile: { name: '资料助手' },
    });
    expect(first).not.toHaveProperty('assignmentId');
    expect(retries.slice(0, 2)).toEqual([first, first]);
    const card = sidebar.getByRole('region', { name: '资料助手', exact: true });
    await card.getByText('空闲待命', { exact: true }).waitFor();
    await card.screenshot({
      path: join(artifacts, 'created-employee-card.png'),
    });
    const employeeDetails = page.getByRole('dialog', {
      name: '资料助手员工详情',
    });
    await card.getByRole('treeitem', { name: '资料助手', exact: true }).hover();
    await card
      .getByRole('button', { name: '资料助手的员工操作', exact: true })
      .click();
    await page.getByRole('menuitem', { name: '员工详情', exact: true }).click();
    await employeeDetails.waitFor();
    await employeeDetails.screenshot({
      path: join(artifacts, 'created-employee-details.png'),
    });
    await employeeDetails
      .getByRole('button', { name: '关闭', exact: true })
      .click();

    await sidebar
      .getByRole('button', { name: '收起侧边栏', exact: true })
      .click();
    await sidebar
      .getByRole('button', { name: '资料助手', exact: true })
      .focus();
    await sidebar
      .getByRole('button', { name: '查看员工详情', exact: true })
      .click();
    await employeeDetails.waitFor();
    await employeeDetails
      .getByRole('button', { name: '关闭', exact: true })
      .click();
    await sidebar
      .getByRole('button', { name: '展开侧边栏', exact: true })
      .click();
    expect(
      detailRequests.map((request) =>
        new URL(request.url()).searchParams.get('workspaceId'),
      ),
    ).toEqual([workspace.workspaceId, workspace.workspaceId]);
  });

  it('paints the full mobile directory from its first visible frame with motion enabled', async () => {
    const view = await browser.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      reducedMotion: 'no-preference',
    });
    try {
      await view.addInitScript(() => {
        Object.assign(window, { __allriceSidebarChromeFixture: true });
      });
      const marketReads: string[] = [];
      await view.route('**/api/v1/employee-market?*', (route) =>
        route.fulfill({
          json: { materialsScienceEnabled: false, canHire: false, teams: [] },
        }),
      );
      await open(view, hosts[0]!, marketReads);
      await view
        .locator('[data-sidebar-drawer][data-sidebar-collapsed]')
        .waitFor();
      const opener = view.getByRole('button', {
        name: '展开侧边栏',
        exact: true,
      });
      for (const theme of ['light', 'dark'] as const) {
        await view.evaluate(
          (value) => window.__allriceSidebarTest!.setTheme(value),
          theme,
        );
        const recording = await opener.evaluateHandle((button) => ({
          frames: new Promise<
            Array<{
              width: number;
              x: number;
              opacity: number;
              rightEdgeHit: boolean;
              maskVisible: boolean;
            }>
          >((resolve) => {
            const frames: Parameters<typeof resolve>[0] = [];
            button.addEventListener(
              'click',
              () => {
                const started = performance.now();
                function sample(at: number) {
                  const content = document.querySelector(
                    '#chat-sidebar[data-mobile-page] > div',
                  );
                  if (content && content.getClientRects().length) {
                    const bounds = content.getBoundingClientRect();
                    const mask = document.querySelector('[data-sidebar-mask]');
                    const maskStyle = mask && getComputedStyle(mask);
                    frames.push({
                      width: bounds.width,
                      x: bounds.x,
                      opacity: Number(getComputedStyle(content).opacity),
                      rightEdgeHit: content.contains(
                        document.elementFromPoint(window.innerWidth - 2, 24),
                      ),
                      maskVisible: Boolean(
                        maskStyle &&
                        maskStyle.display !== 'none' &&
                        Number(maskStyle.opacity) > 0,
                      ),
                    });
                  }
                  if (at - started < 350) requestAnimationFrame(sample);
                  else resolve(frames);
                }
                requestAnimationFrame(sample);
              },
              { capture: true, once: true },
            );
          }),
        }));
        try {
          await opener.tap();
          const frames = await recording.evaluate(({ frames }) => frames);
          await writeFile(
            join(artifacts, `mobile-directory-frames-${theme}.json`),
            JSON.stringify(frames, null, 2),
          );
          expect(await view.evaluate(() => window.innerWidth)).toBe(390);
          expect(frames.length).toBeGreaterThan(1);
          for (const [index, frame] of frames.entries()) {
            expect(frame, `${theme}, visible frame ${index + 1}`).toEqual({
              width: 390,
              x: 0,
              opacity: 1,
              rightEdgeHit: true,
              maskVisible: false,
            });
          }
        } finally {
          await recording.dispose();
        }
        await view
          .getByRole('dialog', { name: '任务与历史', exact: true })
          .getByRole('button', { name: '收起侧边栏', exact: true })
          .tap();
        await opener.waitFor();
      }
      await opener.tap();
      await view
        .getByRole('dialog', { name: '任务与历史', exact: true })
        .getByRole('button', { name: '员工市场', exact: true })
        .tap();
      const market = view.locator('[data-allrice-employee-market]');
      const back = market.getByRole('button', {
        name: '返回聊天',
        exact: true,
      });
      await back.waitFor();
      await market
        .getByRole('tab', { name: '团队招聘 0', exact: true })
        .waitFor();
      expect(marketReads).toEqual([
        '/api/v1/employee-market?workspaceId=workspace',
      ]);
      expect(
        await back.evaluate((node) => {
          const panel = node.closest('[data-global-panel]')!;
          return {
            padding: getComputedStyle(panel).paddingBlockStart,
            y: node.parentElement!.getBoundingClientRect().top,
            x: node.getBoundingClientRect().x,
          };
        }),
      ).toEqual({ padding: '0px', x: 16, y: 0 });
      expect(await opener.count()).toBe(0);
      await back.tap();
      await opener.waitFor();
    } finally {
      await view.close();
    }
  }, 30_000);

  it('keeps the mobile create dialog focused when opened from the View B sidebar page', async () => {
    personalCreationPage = page;
    const workspace = {
      organizationId: randomUUID(),
      workspaceId: randomUUID(),
      viewerId: randomUUID(),
    };
    await page.evaluate(
      (scope) => window.__allriceSidebarTest!.setPersonalCreation(scope),
      workspace,
    );
    const sidebar = page.locator('#chat-sidebar');
    const dialog = page.getByRole('dialog', { name: '创建 AI 员工' });
    await page.setViewportSize({ width: 390, height: 900 });
    try {
      // View A hides the narrow rail; the header leading `=` button opens View B.
      const menuTrigger = page.getByRole('button', {
        name: '展开侧边栏',
        exact: true,
      });
      await menuTrigger.waitFor({ state: 'visible', timeout: 3000 });
      expect(await sidebar.getAttribute('aria-modal')).toBeNull();
      expect(await sidebar.getAttribute('data-mobile-hidden')).toBe('');
      await menuTrigger.click({ timeout: 3000 });
      await expect.poll(() => sidebar.getAttribute('aria-modal')).toBe('true');
      await sidebar
        .getByRole('button', { name: '创建员工', exact: true })
        .click({ timeout: 3000 });
      const name = dialog.locator('[data-employee-name]');
      await expect
        .poll(() => name.evaluate((field) => field === document.activeElement))
        .toBe(true);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      await expect.poll(() => sidebar.getAttribute('aria-modal')).toBe('true');
    } finally {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.evaluate(() =>
        window.__allriceSidebarTest!.setPersonalCreation(),
      );
      personalCreationPage = undefined;
    }
  }, 10_000);
  it('preserves the real brand, employee cards, pagination and command entrypoints without any 3.x reader', async () => {
    const sidebar = page.locator('#chat-sidebar');
    expect(
      await sidebar.getByRole('img', { name: 'Allrice Workspace' }).isVisible(),
    ).toBe(true);
    expect(await sidebar.locator('[data-row-key^="session:"]').count()).toBe(
      10,
    );
    const writerHeader = sidebar.locator('[data-row-key="workspace:writer"]');
    const writerThread = sidebar.locator('[data-row-key="session:thread-32"]');
    const currentThread = sidebar.locator('[data-row-key="session:thread-0"]');
    const commandCount = () =>
      page.evaluate(() => window.__allriceSidebarTest!.commands.length);
    const beforeToggle = await commandCount();
    const address = page.url();
    for (const state of ['hidden', 'visible'] as const) {
      await writerHeader.click();
      await writerThread.waitFor({ state });
      expect(await currentThread.isVisible()).toBe(true);
      expect(await commandCount()).toBe(beforeToggle);
      expect(page.url()).toBe(address);
    }
    await sidebar
      .getByRole('button', { name: /^展开其余/ })
      .first()
      .click();
    expect(
      await sidebar.locator('[data-row-key^="session:"]').count(),
    ).toBeGreaterThan(30);
    await sidebar
      .getByRole('button', { name: '收起更多会话', exact: true })
      .click();
    await sidebar
      .getByRole('button', { name: '创建员工', exact: true })
      .click();
    await sidebar.getByRole('treeitem', { name: 'Rice', exact: true }).hover();
    await sidebar
      .getByRole('button', { name: 'Rice的员工操作', exact: true })
      .click();
    await page.getByRole('menuitem', { name: '员工详情', exact: true }).click();
    await sidebar.getByRole('treeitem', { name: 'Rice', exact: true }).hover();
    await sidebar
      .getByRole('button', { name: '和 Rice 开新会话', exact: true })
      .click();
    await page.waitForFunction(
      () => window.__allriceSidebarTest!.settingsLauncher().ready,
    );
    const settingsTrigger = sidebar.getByRole('button', {
      name: '设置',
      exact: true,
    });
    await settingsTrigger.click();
    const settings = page.locator('[data-shortcut-modal="settings"]');
    await settings.waitFor({ state: 'visible' });
    expect(await settings.count()).toBe(1);
    await settings
      .getByRole('button', { name: 'AllRice 账号', exact: true })
      .waitFor();
    await page.waitForFunction(
      () => window.__allriceSidebarTest!.settingsLauncher().open,
    );
    expect(await settingsTrigger.getAttribute('aria-expanded')).toBe('true');
    await settings.getByRole('button', { name: '关闭', exact: true }).click();
    await settings.waitFor({ state: 'detached' });
    await page.waitForFunction(
      () => !window.__allriceSidebarTest!.settingsLauncher().open,
    );
    expect(await settingsTrigger.getAttribute('aria-expanded')).toBe('false');
    await sidebar
      .getByRole('button', { name: '查看归档', exact: true })
      .click();
    await sidebar
      .getByRole('button', { name: '返回当前工作', exact: true })
      .click();
    expect(
      await page.evaluate(() =>
        window.__allriceSidebarTest!.commands.map((row) => row.name),
      ),
    ).toEqual(
      expect.arrayContaining([
        'create-employee',
        'details',
        'new-thread',
        'open-archive',
      ]),
    );
    const automations = sidebar.getByRole('button', {
      name: '自动化任务',
      exact: true,
    });
    const emptySchedules = page.getByText('没有已开启的自动化任务', {
      exact: true,
    });
    await automations.click();
    await emptySchedules.waitFor();
    await sidebar.getByRole('treeitem', { name: 'Rice', exact: true }).hover();
    await sidebar
      .getByRole('button', { name: '和 Rice 开新会话', exact: true })
      .click();
    await emptySchedules.waitFor({ state: 'hidden' });
    expect(await automations.getAttribute('aria-current')).toBeNull();
    expect(
      await page.evaluate(() => window.__allriceSidebarTest!.commands.at(-1)),
    ).toEqual({ name: 'new-thread', id: 'rice' });

    await automations.click();
    await emptySchedules.waitFor();
    await sidebar
      .getByRole('button', { name: '查看归档', exact: true })
      .click();
    expect(await automations.getAttribute('aria-current')).toBe('page');
    await sidebar
      .getByRole('button', { name: '返回当前工作', exact: true })
      .click();
    await sidebar.locator('[data-row-key="session:thread-0"]').click();
    await emptySchedules.waitFor({ state: 'hidden' });
    expect(await automations.getAttribute('aria-current')).toBeNull();
    for (const state of ['loading', 'error', 'denied', 'empty', 'ready']) {
      await page.evaluate(
        (kind) => window.__allriceSidebarTest!.setState(kind),
        state,
      );
      if (state === 'error')
        await sidebar.getByText('会话暂未更新', { exact: true }).waitFor();
      if (state === 'loading')
        await sidebar.getByText('正在更新会话…', { exact: true }).waitFor();
      if (state === 'denied')
        await sidebar
          .getByRole('alert')
          .filter({ hasText: '当前员工暂不可用' })
          .waitFor();
      if (state === 'empty')
        expect(
          await sidebar.locator('[data-row-key^="session:"]').count(),
        ).toBe(0);
    }
    expect(legacyRequests).toEqual(['/api/v1/employee-market']);
  }, 60_000);

  it('drives controlled Cordis/reference lifetimes from real sidebar clicks and ignores superseded UI results', async () => {
    const click = (id: string) =>
      page.locator(`[data-row-key="session:${id}"]`).click();
    const owner = () =>
      page.evaluate(() => window.__allriceSidebarTest!.controlledOwner.events);
    await page.evaluate(() =>
      window.__allriceSidebarTest!.controlledOwner.start(),
    );
    try {
      await click('thread-0');
      await page.waitForFunction(
        () =>
          window.__allriceSidebarTest!.controlledOwner.events.filter(
            (row) => row.event === 'ui:opened',
          ).length === 1,
      );
      const firstRoot = (await owner()).find(
        (row) => row.event === 'create:start',
      )!.root!;
      await click('thread-1');
      await page.waitForFunction(
        () =>
          window.__allriceSidebarTest!.controlledOwner.events.filter(
            (row) => row.event === 'ui:opened',
          ).length === 2,
      );
      expect(
        (await owner()).filter((row) => row.event === 'create:start'),
      ).toHaveLength(1);
      await click('thread-32');
      await page.waitForFunction(
        () =>
          window.__allriceSidebarTest!.controlledOwner.events.filter(
            (row) => row.event === 'ui:opened',
          ).length === 3,
      );
      const events = await owner();
      const closed = events.findIndex(
        (row) => row.root === firstRoot && row.event === 'destroy:done',
      );
      const secondCreate = events.findIndex(
        (row) => row.root !== firstRoot && row.event === 'create:start',
      );
      expect(closed).toBeGreaterThan(-1);
      expect(secondCreate).toBeGreaterThan(closed);
      expect(
        events.filter(
          (row) =>
            row.root === firstRoot && row.event === 'native-reference:release',
        ),
      ).toHaveLength(2);
      expect(
        events.filter((row) => row.root === firstRoot).map((row) => row.event),
      ).toEqual(
        expect.arrayContaining([
          'lifetime:abort',
          'resource:cancel',
          'resource:settled',
          'references:released',
          'cordis:disposed',
        ]),
      );

      await page.evaluate(() =>
        window.__allriceSidebarTest!.controlledOwner.holdNextCreation(),
      );
      await click('thread-0');
      await page.waitForFunction(
        () =>
          window.__allriceSidebarTest!.controlledOwner.pendingCreation() !==
          null,
      );
      const lateRoot = await page.evaluate(() =>
        window.__allriceSidebarTest!.controlledOwner.pendingCreation(),
      );
      await click('thread-32');
      await page.evaluate(() =>
        window.__allriceSidebarTest!.controlledOwner.releaseCreation(),
      );
      await page.waitForFunction(
        () =>
          window.__allriceSidebarTest!.controlledOwner.events.filter(
            (row) => row.event === 'ui:opened',
          ).length === 4,
      );
      await page.evaluate(
        ([first, late]) => {
          window.__allriceSidebarTest!.controlledOwner.deliverLate(first!);
          window.__allriceSidebarTest!.controlledOwner.deliverLate(late!);
        },
        [firstRoot, lateRoot],
      );
      expect(
        await page
          .getByLabel('受控员工导航')
          .getAttribute('data-owner-current'),
      ).toBe('writer');
      const superseded = await owner();
      expect(
        superseded.filter(
          (row) => row.event === 'ui:opened' && row.employee === 'rice',
        ),
      ).toHaveLength(2);
      expect(
        superseded.filter((row) => row.event === 'late-ui:ignored'),
      ).toHaveLength(2);
      expect(
        superseded.some(
          (row) =>
            row.root === lateRoot && row.event === 'native-reference:ready',
        ),
      ).toBe(false);
      expect(
        superseded.some(
          (row) => row.root === lateRoot && row.event === 'cordis:disposed',
        ),
      ).toBe(true);

      await page.evaluate(() =>
        window.__allriceSidebarTest!.controlledOwner.changeRevision(),
      );
      await click('thread-33');
      await page.waitForFunction(
        () =>
          window.__allriceSidebarTest!.controlledOwner.events.filter(
            (row) => row.event === 'ui:opened',
          ).length === 5,
      );
      expect(
        (await owner()).filter((row) => row.event === 'create:start').at(-1)!
          .root,
      ).toContain('writer/2');
      await page.evaluate(() =>
        window.__allriceSidebarTest!.controlledOwner.denyNext(),
      );
      await click('thread-0');
      await page
        .getByRole('alert')
        .filter({ hasText: 'controlled admission denied' })
        .waitFor();
      expect(
        await page
          .getByLabel('受控员工导航')
          .getAttribute('data-owner-current'),
      ).toBe('');
      await writeFile(
        join(artifacts, 'sidebar-navigation-owner.json'),
        JSON.stringify(
          {
            events: await owner(),
            exercised:
              'real sidebar click -> exported EmployeeClientNavigation -> real isolated Cordis Context + native SessionReference retain/release + ReadableStream cancellation; late creation/UI and revision/denial',
            unavailable:
              'Native Web Client/HTTP/WS/Host mount adapter and authenticated DEntry remain unbound; controlled mode does not call uiWorkspace.openSession and does not claim cross-Host native recovery.',
          },
          null,
          2,
        ),
      );
    } finally {
      await page.evaluate(() =>
        window.__allriceSidebarTest!.controlledOwner.stop(),
      );
    }
  }, 60_000);

  it('keeps attachments only while a native Session reference is retained and records scope-release/cross-root boundaries', async () => {
    await page.evaluate(
      (id) => window.__allriceSidebarTest!.openSession(id),
      processSession,
    );
    const editor = page
      .locator('textarea:visible,[contenteditable=true]:visible')
      .first();
    await editor.fill('员工 A 的未发送草稿');
    await page
      .locator('input[type=file]')
      .first()
      .setInputFiles({
        name: '合成草稿附件.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('fixture attachment only'),
      });
    await page.waitForFunction(
      async () =>
        (await window.__allriceSidebarTest!.nativeInput()).attachmentCount ===
        1,
    );
    // This is an explicit native reference owned by the fixture, not the
    // production navigation owner (which is still unbound). Keep the original
    // positive attachment assertion and also prove what happens after release.
    await page.evaluate(() => window.__allriceSidebarTest!.retainInput());
    let retainedOwnership, retainedInput;
    try {
      await page.evaluate(
        (id) => window.__allriceSidebarTest!.openSession(id),
        documentSession,
      );
      await page
        .getByText('已按你选择的 Markdown 格式交付核对说明。', { exact: true })
        .waitFor();
      expect(
        await page.evaluate(
          (id) => window.__allriceSidebarTest!.nativeInput(id),
          documentSession,
        ),
      ).toEqual({ draft: '', attachmentCount: 0 });
      retainedOwnership = await page.evaluate(() =>
        window.__allriceSidebarTest!.nativeRetention(),
      );
      expect(retainedOwnership.retainedBy.workspaceOperation).toBe(1);
      await page.evaluate(
        (id) => window.__allriceSidebarTest!.openSession(id),
        processSession,
      );
      await editor.waitFor();
      retainedInput = await page.evaluate(() =>
        window.__allriceSidebarTest!.nativeInput(),
      );
      expect(retainedInput).toEqual({
        draft: '员工 A 的未发送草稿',
        attachmentCount: 1,
      });
    } finally {
      await page.evaluate(() => window.__allriceSidebarTest!.releaseInput());
    }
    await page.evaluate(
      (id) => window.__allriceSidebarTest!.openSession(id),
      documentSession,
    );
    await page
      .getByText('已按你选择的 Markdown 格式交付核对说明。', { exact: true })
      .waitFor();
    const afterRelease = await page.evaluate(() =>
      window.__allriceSidebarTest!.nativeRetention(),
    );
    expect(afterRelease.retainedBy.workspaceOperation).toBeUndefined();
    expect(afterRelease.retainedBy.draft).toBe(1);
    expect(afterRelease.retainedBy.recentViews).toBe(1);
    await page.evaluate(
      (id) => window.__allriceSidebarTest!.openSession(id),
      processSession,
    );
    await editor.waitFor();
    const reopened = await page.evaluate(() =>
      window.__allriceSidebarTest!.nativeInput(),
    );
    expect(reopened).toEqual({
      draft: '员工 A 的未发送草稿',
      attachmentCount: 1,
    });
    await page
      .getByRole('button', { name: '移除文件 合成草稿附件.txt', exact: true })
      .click();
    await expect
      .poll(() =>
        page.evaluate(
          () => window.__allriceSidebarTest!.nativeRetention().retainedBy.draft,
        ),
      )
      .toBeUndefined();
    expect(
      await page.evaluate(() => window.__allriceSidebarTest!.nativeInput()),
    ).toEqual({ draft: '员工 A 的未发送草稿', attachmentCount: 0 });
    expect(
      await other.evaluate(() => window.__allriceSidebarTest!.nativeInput()),
    ).toEqual({ draft: '', attachmentCount: 0 });
    await other
      .locator('textarea:visible,[contenteditable=true]:visible')
      .first()
      .fill('员工 B 的独立草稿');
    expect(
      (await page.evaluate(() => window.__allriceSidebarTest!.nativeInput()))
        .draft,
    ).toBe('员工 A 的未发送草稿');

    // A second native root at the SAME origin observes the same persisted draft
    // for the same native ID. This is retained limitation evidence, not product
    // employee authorization or a passed same-origin isolation claim.
    const sameOrigin = await context.newPage();
    try {
      await sameOrigin.addInitScript(() => {
        window.__allriceFixtureEmployee = 'writer';
      });
      await open(sameOrigin, hosts[0]!);
      const same = await sameOrigin.evaluate(() =>
        window.__allriceSidebarTest!.nativeInput(),
      );
      expect(same).toEqual({
        draft: '员工 A 的未发送草稿',
        attachmentCount: 0,
      });
      await writeFile(
        join(artifacts, 'native-storage-boundary.json'),
        JSON.stringify(
          {
            nativeSessionId: processSession,
            syntheticBusinessEmployees: ['rice', 'writer'],
            retainedSession: {
              retentionWhileAway: retainedOwnership,
              reopened: retainedInput,
              owner: 'explicit test-only native SessionReference',
            },
            releasedSession: { retention: afterRelease, reopened },
            sameOriginSecondRoot: same,
            otherOrigin: await other.evaluate(() =>
              window.__allriceSidebarTest!.nativeInput(),
            ),
            conclusion:
              'Draft text follows the native origin and Session. RC.4 retains attachments in their live draft scope after the explicit view reference releases. The other Host and the second browser root receive only their own attachments.',
          },
          null,
          2,
        ),
      );
    } finally {
      await sameOrigin.close();
    }
    await editor.fill('');
  }, 60_000);

  it('isolates the real native draft and view across same-origin roots and restores each on new documents', async () => {
    const topic = {
      scopeId: randomUUID(),
      organizationId: randomUUID(),
      viewerId: randomUUID(),
      selection: {
        workspaceId: randomUUID(),
        employeeInstanceId: randomUUID(),
        threadId: randomUUID(),
      },
      nativeSessionId: processSession,
    };
    const scopes = {
      a: topic,
      reopened: { ...topic, scopeId: randomUUID() },
      employee: {
        ...topic,
        selection: { ...topic.selection, employeeInstanceId: randomUUID() },
      },
      organization: { ...topic, organizationId: randomUUID() },
      viewer: { ...topic, viewerId: randomUUID() },
      workspace: {
        ...topic,
        selection: { ...topic.selection, workspaceId: randomUUID() },
      },
      thread: {
        ...topic,
        selection: { ...topic.selection, threadId: randomUUID() },
      },
    };
    const compiled = await build({
      stdin: {
        contents: `
          import { installEmployeeDraftStorage } from '../src/employee-draft-storage';
          if (window !== parent) {
            const name = new URL(location.href).searchParams.get('draft-case');
            const owner = ${JSON.stringify(scopes)}[name];
            if (owner) installEmployeeDraftStorage(owner);
          }
        `,
        resolveDir: fileURLToPath(new URL('.', import.meta.url)),
        loader: 'ts',
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      write: false,
    });
    const isolated = await browser.newContext({
      viewport: { width: 1440, height: 740 },
    });
    try {
      const carrier = await isolated.newPage();
      const host = hosts[0]!;
      await open(carrier, host);
      const key = 'dsh.conversation.' + processSession;
      const old = JSON.stringify({
        draft: '未归属的旧草稿',
        view: 'legacy-view',
      });
      await carrier.evaluate(
        ({ key, old }) => {
          localStorage.setItem(key, old);
          localStorage.setItem('dsh.conversation.contentWidth', '740');
        },
        { key, old },
      );
      await isolated.addInitScript({ content: compiled.outputFiles[0]!.text });
      const root = (name: keyof typeof scopes) =>
        host.origin + '/?draft-case=' + name;
      const wrapper = host.origin + '/allrice-draft-test';
      await carrier.route(wrapper, (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><style>iframe { display: block; width: 100%; height: 300px; border: 0; }</style><iframe name="a" src="${root('a')}"></iframe><iframe name="b" src="${root('employee')}"></iframe>`,
        }),
      );
      await carrier.goto(wrapper, { waitUntil: 'commit' });
      for (const name of ['a', 'b']) {
        await carrier
          .frameLocator('iframe[name=' + name + ']')
          .locator('textarea:visible,[contenteditable=true]:visible')
          .first()
          .waitFor();
      }
      const a = carrier.frame({ name: 'a' })!,
        b = carrier.frame({ name: 'b' })!;
      expect(new URL(a.url()).origin).toBe(new URL(b.url()).origin);
      const scrollport = (frame: Frame) =>
        frame.locator('[data-conversation-scroll]:visible').filter({
          hasText: '请核对三条销售记录，计算合计，并简要说明结果。',
        });
      const readTop = (frame: Frame) =>
        scrollport(frame).evaluate((node) => node.scrollTop);
      for (const frame of [a, b])
        await expect.poll(() => readTop(frame)).toBeGreaterThan(20);
      await settle(carrier);
      const aTop = await readTop(a);
      const bTop = await readTop(b);
      await scrollport(a).hover();
      await carrier.mouse.wheel(0, -80);
      await expect.poll(() => readTop(a)).toBeLessThan(aTop);
      await expect
        .poll(() =>
          a.evaluate(
            () => window.__allriceSidebarTest!.nativeScroll()?.scrollTop,
          ),
        )
        .toBeLessThan(aTop);
      expect(await readTop(b)).toBe(bTop);
      const editor = (frame: Frame) =>
        frame
          .locator('textarea:visible,[contenteditable=true]:visible')
          .first();
      const input = async (frame: Frame) => {
        await frame.waitForFunction(() => !!window.__allriceSidebarTest);
        return frame.evaluate(() => window.__allriceSidebarTest!.nativeInput());
      };
      const storedConversation = (frame: Frame) =>
        frame.evaluate((key) => {
          const saved = JSON.parse(localStorage.getItem(key) ?? 'null') as {
            draft?: string | { text: string };
            view?: string | null;
          } | null;
          return {
            draft:
              typeof saved?.draft === 'string'
                ? saved.draft
                : (saved?.draft?.text ?? ''),
            view: saved?.view ?? null,
          };
        }, key);
      expect((await input(a)).draft).toBe('');
      expect((await input(b)).draft).toBe('');
      const observed: {
        key: string | null;
        value: string | null;
        area: string;
        real: boolean;
      }[] = [];
      await carrier.exposeFunction(
        'observeDraftStorageEvent',
        (event: (typeof observed)[number]) => observed.push(event),
      );
      await b.evaluate(() =>
        window.addEventListener('storage', (event) => {
          void (
            window as unknown as {
              observeDraftStorageEvent(value: unknown): Promise<void>;
            }
          ).observeDraftStorageEvent({
            key: event.key,
            value: event.newValue,
            area:
              event.storageArea === localStorage
                ? 'local'
                : event.storageArea === sessionStorage
                  ? 'session'
                  : 'other',
            real: event.isTrusted,
          });
        }),
      );

      await editor(a).fill('员工 A 新草稿');
      await a.waitForFunction(
        (key) => localStorage.getItem(key)?.includes('员工 A 新草稿'),
        key,
      );
      await a.evaluate((key) => {
        const stored = JSON.parse(localStorage.getItem(key)!);
        localStorage.setItem(key, JSON.stringify({ ...stored, view: 'chat' }));
        sessionStorage.setItem(key, 'session storage stays native');
        localStorage.setItem(
          'dsh.conversation.contentWidth',
          'legacy-width-value',
        );
        localStorage.setItem('unrelated-native-storage', 'same-origin-event');
      }, key);
      await expect
        .poll(() => observed)
        .toEqual([
          {
            key,
            value: 'session storage stays native',
            area: 'session',
            real: true,
          },
          {
            key: 'dsh.conversation.contentWidth',
            value: 'legacy-width-value',
            area: 'local',
            real: true,
          },
          {
            key: 'unrelated-native-storage',
            value: 'same-origin-event',
            area: 'local',
            real: true,
          },
        ]);
      expect(await storedConversation(b)).toEqual({ draft: '', view: null });
      expect(
        await b.evaluate(() =>
          localStorage.getItem('dsh.conversation.contentWidth'),
        ),
      ).toBe('legacy-width-value');
      expect(
        await carrier.evaluate(
          (key) => ({
            bare: localStorage.getItem(key),
            width: localStorage.getItem('dsh.conversation.contentWidth'),
            unrelated: localStorage.getItem('unrelated-native-storage'),
            session: sessionStorage.getItem(key),
          }),
          key,
        ),
      ).toEqual({
        bare: old,
        width: 'legacy-width-value',
        unrelated: 'same-origin-event',
        session: 'session storage stays native',
      });

      await editor(b).fill('员工 B 独立草稿');
      await b.waitForFunction(
        (key) => localStorage.getItem(key)?.includes('员工 B 独立草稿'),
        key,
      );
      for (const name of [
        'organization',
        'viewer',
        'workspace',
        'thread',
      ] as const) {
        await b.goto(root(name));
        expect((await input(b)).draft).toBe('');
        expect(await storedConversation(b)).toEqual({ draft: '', view: null });
      }
      await a.goto(root('reopened'));
      expect((await input(a)).draft).toBe('员工 A 新草稿');
      expect(await storedConversation(a)).toEqual({
        draft: '员工 A 新草稿',
        view: 'chat',
      });
      await b.goto(root('employee'));
      expect((await input(b)).draft).toBe('员工 B 独立草稿');
      await a.evaluate((key) => localStorage.removeItem(key), key);
      await a.goto(root('reopened'));
      expect((await input(a)).draft).toBe('');
      expect((await input(b)).draft).toBe('员工 B 独立草稿');
      expect(
        await carrier.evaluate((key) => localStorage.getItem(key), key),
      ).toBe(old);
      await writeFile(
        join(artifacts, 'managed-native-drafts.json'),
        JSON.stringify(
          {
            origin: new URL(a.url()).origin,
            nativeSessionId: processSession,
            unaffiliatedBareValueRetained: true,
            sameIdentityReopened: true,
            isolated: [
              'employee',
              'organization',
              'viewer',
              'workspace',
              'thread',
            ],
            ordinaryStorageEvents: observed,
          },
          null,
          2,
        ),
      );
    } finally {
      await isolated.close();
    }
  }, 60_000);

  it('uses the native reading anchor for same-Host session switches', async () => {
    readingAttempt = { phase: 'open' };
    // This history fits at 600px. Use an actually overflowing native viewport,
    // so wheel movement (rather than a synthetic saved value) owns the anchor.
    // Keep the native default disclosure state on both sides of the switch;
    // expanded local details are not a persisted reading-position contract.
    await page.setViewportSize({ width: 1040, height: 220 });
    await page.evaluate(
      (id) => window.__allriceSidebarTest!.openSession(id),
      processSession,
    );
    readingAttempt.openState = await page.evaluate(() =>
      window.__allriceSidebarTest!.nativeReady(),
    );
    expect(readingAttempt.openState).toBe('open');
    const scrollport = async () => {
      const text = await page
        .getByText('请核对三条销售记录，计算合计，并简要说明结果。', {
          exact: true,
        })
        .elementHandle();
      const handle = await text!.evaluateHandle((node) => {
        // ChatViewport binds this same public shell marker before falling back
        // to its own list; do not guess which ancestor happens to overflow.
        return node.closest('[data-conversation-scroll]');
      });
      return handle.asElement();
    };
    const port = await scrollport();
    expect(port).not.toBeNull();
    await page.waitForFunction(
      (node) =>
        node!.scrollHeight > node!.clientHeight + 20 && node!.scrollTop > 0,
      port,
    );
    await settle(page);
    const before = await port!.evaluate(readingSnapshot);
    readingAttempt.beforeWheel = before;
    expect(before.scrollHeight - before.clientHeight).toBeGreaterThan(20);
    expect(before.scrollTop).toBeGreaterThan(0);
    const box = await port!.boundingBox();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.wheel(0, -80);
    readingAttempt.phase = 'native-save';
    readingAttempt.afterWheelDispatch = await port!.evaluate(readingSnapshot);
    // wheel() only dispatches input. Native ChatReading saves after its scroll
    // sampling/scrollend; an async predicate would itself be a truthy Promise.
    const savedHandle = await page.waitForFunction(
      ({ node, previous }) => {
        const position = window.__allriceSidebarTest!.nativeScroll();
        return position !== null &&
          node!.scrollTop < previous &&
          Math.abs(node!.scrollTop - position.scrollTop) <= 0.5
          ? position
          : null;
      },
      { node: port, previous: before.scrollTop },
    );
    const saved = await savedHandle.jsonValue();
    await savedHandle.dispose();
    readingAttempt.saved = saved;
    expect(saved).not.toBeNull();
    expect(saved!.scrollTop).toBeLessThan(before.scrollTop);
    await page.evaluate(
      (id) => window.__allriceSidebarTest!.openSession(id),
      documentSession,
    );
    await page
      .getByText('已按你选择的 Markdown 格式交付核对说明。', { exact: true })
      .waitFor();
    await page.evaluate(
      (id) => window.__allriceSidebarTest!.openSession(id),
      processSession,
    );
    readingAttempt.phase = 'native-restore';
    readingAttempt.reopenedState = await page.evaluate(() =>
      window.__allriceSidebarTest!.nativeReady(),
    );
    expect(readingAttempt.reopenedState).toBe('open');
    await settle(page);
    const restoredPort = await scrollport();
    expect(restoredPort).not.toBeNull();
    await page.waitForFunction(
      ({ node, position }) =>
        Math.abs(node!.scrollTop - position!.scrollTop) <= 0.5,
      { node: restoredPort, position: saved },
    );
    readingAttempt.restored = await restoredPort!.evaluate(readingSnapshot);
    expect(
      Math.abs(
        (await restoredPort!.evaluate((node) => node.scrollTop)) -
          saved!.scrollTop,
      ),
    ).toBeLessThanOrEqual(0.5);
    await writeFile(
      join(artifacts, 'native-reading-anchor.json'),
      JSON.stringify(
        {
          saved,
          beforeWheel: before,
          attempt: readingAttempt,
          restored: await page.evaluate(() =>
            window.__allriceSidebarTest!.nativeScroll(),
          ),
          scope:
            'same native root only; public ChatViewSlotProps owner may wrap chatScroll, but no cross-root owner adapter is bound/tested here',
        },
        null,
        2,
      ),
    );
  }, 60_000);

  it('replays identical Frame/View data in light/dark at 1440 and enforces the 390px two-page contract with bounded focus', async () => {
    await mkdir(artifacts, { recursive: true });
    const comparisons: {
      width: number;
      theme: string;
      state: string;
      geometryDifferences: string[];
      pixels: ReturnType<typeof compareSidebarPixels>;
      referenceAvatarRasterization: boolean;
    }[] = [];
    for (const theme of ['light', 'dark'] as const) {
      const width = 1440;
      await page.setViewportSize({ width, height: 1000 });
      await page.evaluate(
        (mode) => window.__allriceSidebarTest!.setTheme(mode),
        theme,
      );
      await prepareSidebarCapture(page);
      expect
        .soft(
          await page.evaluate(
            () => document.documentElement.scrollWidth > innerWidth,
          ),
        )
        .toBe(false);
      // Desktop keeps the leading slot clean (no mobile `=` menu button).
      expect
        .soft(
          await page
            .locator('[data-conversation-header-leading]')
            .getByRole('button', { name: '展开侧边栏', exact: true })
            .count(),
        )
        .toBe(0);
      const nativeFrame = page.locator('#chat-sidebar');
      const frameBox = await nativeFrame.boundingBox();
      const native = nativeFrame.locator(':scope > div').last();
      const box = await native.boundingBox();
      const baseUrl = new URL(legacyUrl);
      baseUrl.searchParams.set('theme', theme);
      // sidebarWidth is the containing column's border-box budget. Passing
      // the inner width would subtract the Frame's 1px border a second time.
      baseUrl.searchParams.set('sidebarWidth', String(frameBox!.width));
      await legacy.setViewportSize({ width, height: 1000 });
      await legacy.goto(baseUrl.href);
      await legacy.locator('#chat-sidebar').waitFor();
      await settle(legacy);
      const old = legacy.locator('#chat-sidebar > div').last();
      const expectedDshSidebarFill =
        theme === 'dark' ? 'rgb(27, 27, 28)' : 'rgb(249, 250, 251)';
      const createEmployeeButton = nativeFrame.getByRole('button', {
        name: '创建员工',
        exact: true,
      });
      const createEmployeeContract = await createEmployeeButton.evaluate(
        (button) => ({
          hasSvgIcon: Boolean(button.querySelector('svg')),
          text: button.textContent?.trim() ?? '',
        }),
      );
      expect.soft(createEmployeeContract).toEqual({
        hasSvgIcon: true,
        text: '创建员工',
      });
      const capturePair = async (state: 'preview' | 'expanded') => {
        await prepareSidebarCapture(page);
        await prepareSidebarCapture(legacy);
        const current = await sidebarGeometry(page),
          previous = await sidebarGeometry(legacy);
        await appendFile(
          join(artifacts, 'sidebar-geometry.jsonl'),
          `${JSON.stringify({
            width,
            theme,
            phase: state === 'preview' ? 'pinned-base' : 'pinned-base-expanded',
            measuredNative: { frame: frameBox, root: box },
            native: current,
            legacy: previous,
          })}\n`,
        );
        const suffix = `${state === 'expanded' ? 'expanded-' : ''}${width}-${theme}`;
        const actual = await native.screenshot({
          animations: 'disabled',
          path: join(artifacts, `native-${suffix}.png`),
        });
        await old.screenshot({
          animations: 'disabled',
          path: join(artifacts, `base3x-${suffix}.png`),
        });
        // R2 replaces the employee tree. Keep the independent pinned 3.x
        // comparison for the frame and use the R2 row geometry plus full
        // native/shared-frame pixel parity for the new tree.
        expect.soft(current.root?.backgroundColor).toBe(expectedDshSidebarFill);
        const legacyGeometryDifferences = sidebarVisualDifferences(
          previous,
          current,
          false,
        ).filter(
          (diff) =>
            !diff.startsWith('root.backgroundColor:') &&
            !diff.startsWith('tree.'),
        );
        expect(current.groups.map(({ label }) => label)).toEqual(
          previous.groups.map(({ label }) => label),
        );
        for (const group of current.groups) {
          expect.soft(group.row?.rect.height, group.label).toBe(48);
          expect.soft(group.avatar?.rect.width, group.label).toBe(28);
          expect.soft(group.avatar?.rect.height, group.label).toBe(28);
          expect.soft(group.avatar?.leafText, group.label).toBeNull();
        }

        // Keep the raw pinned capture. Compare its layout with the installed
        // artwork, and suppress only the new create-employee plus ink.
        const oldGlyph = old
          .getByRole('button', { name: '创建员工', exact: true })
          .locator('span[aria-hidden=true]');
        const newGlyph = createEmployeeButton.locator('svg');
        await expect.poll(() => oldGlyph.count()).toBe(1);
        expect(await oldGlyph.textContent()).toBe('＋');
        expect(await newGlyph.count()).toBe(1);
        const glyphSize = await newGlyph.boundingBox();
        expect(glyphSize?.width).toBe(16);
        expect(glyphSize?.height).toBe(16);
        await oldGlyph.evaluate((node) =>
          node.setAttribute('data-legacy-plus', ''),
        );
        const pinnedStyle = await legacy.addStyleTag({
          content: `
            #chat-sidebar, #chat-sidebar > div:last-child { background-color: ${expectedDshSidebarFill} !important; }
            [data-legacy-plus] { visibility:hidden !important; display:block !important; flex:none !important; width:16px !important; height:16px !important; }
            #chat-sidebar [role="tree"][aria-label="员工与工作"] { visibility:hidden !important; }
          `,
        });
        const restoreArtwork = await useInstalledSidebarArtwork(old);
        let pinned: Buffer;
        try {
          expect(await oldGlyph.boundingBox()).toEqual(glyphSize);
          pinned = await old.screenshot({
            path: join(artifacts, `pinned-adjusted-${suffix}.png`),
            animations: 'disabled',
          });
        } finally {
          await restoreArtwork();
          await pinnedStyle.evaluate((node) => node.remove());
          await oldGlyph.evaluate((node) =>
            node.removeAttribute('data-legacy-plus'),
          );
        }
        const hidePlus = `
          #chat-sidebar button[aria-label="创建员工"] svg { visibility:hidden!important; }
          #chat-sidebar [role="tree"][aria-label="员工与工作"] { visibility:hidden!important; }
        `;
        const withoutPlus = await native.screenshot({
          path: join(artifacts, `native-without-plus-${suffix}.png`),
          animations: 'disabled',
          style: hidePlus,
        });
        const pinnedPixels = compareSidebarPixels(pinned, withoutPlus);
        expect.soft(pinnedPixels.dimensionsMatch).toBe(true);
        expect.soft(pinnedPixels.changedPixels).toBe(0);
        await page.evaluate(
          (size) => window.__allriceSidebarTest!.baseline(true, size),
          frameBox!.width,
        );
        const baselineFrame = page.locator(
          '[data-sidebar-baseline] #chat-sidebar',
        );
        await baselineFrame.waitFor();
        if (state === 'expanded') {
          await baselineFrame
            .getByRole('button', { name: /^展开其余/ })
            .first()
            .click();
          await settle(page);
        }
        await prepareSidebarCapture(page);
        const sharedFrame = baselineFrame.locator(':scope > div').last();
        const sharedGeometry = await sidebarGeometry(
          page,
          '[data-sidebar-baseline] #chat-sidebar',
        );
        const expected = await sharedFrame.screenshot({
          animations: 'disabled',
          path: join(artifacts, `shared-frame-${suffix}.png`),
        });
        await page.evaluate(() => window.__allriceSidebarTest!.baseline(false));

        const geometryDifferences = [
          ...legacyGeometryDifferences,
          ...sidebarVisualDifferences(sharedGeometry, current).map(
            (diff) => `shared-frame.${diff}`,
          ),
        ];
        const pixels = compareSidebarPixels(expected, actual);
        const comparison = {
          width,
          theme,
          state,
          geometryDifferences,
          pixels,
          pinnedPixels,
          referenceAvatarRasterization: false,
        };
        comparisons.push(comparison);
        // Preserve all four screens before the final zero-pixel assertion.
        await appendFile(
          join(artifacts, 'sidebar-visual-comparison.jsonl'),
          `${JSON.stringify(comparison)}\n`,
        );
        if (state === 'preview' && theme === 'light') {
          // Verify each pixel gate detects a mutation in its measured region.
          const hiddenAvatars = await native.screenshot({
            animations: 'disabled',
            style: `#chat-sidebar ${avatarSelector} { opacity: 0 !important; }`,
          });
          const negativePinned = await native.screenshot({
            animations: 'disabled',
            style:
              hidePlus +
              '#chat-sidebar button[aria-label="创建员工"] { opacity: 0 !important; }',
          });
          expect
            .soft(compareSidebarPixels(pinned, negativePinned).changedPixels)
            .toBeGreaterThan(0);
          const negativeDiff = compareSidebarPixels(actual, hiddenAvatars);
          expect.soft(negativeDiff.dimensionsMatch).toBe(true);
          expect.soft(negativeDiff.changedPixels).toBeGreaterThan(0);
        }
        return { current, previous };
      };
      const { current, previous } = await capturePair('preview');
      await page.screenshot({
        animations: 'disabled',
        path: join(artifacts, `native-page-${width}-${theme}.png`),
        fullPage: true,
      });
      await legacy.screenshot({
        animations: 'disabled',
        path: join(artifacts, `base3x-page-${width}-${theme}.png`),
        fullPage: true,
      });
      const guards = {
        width,
        theme,
        nativeAnchor: {
          actual: current.frame!.rect.width,
          budget: current.anchorBudget,
        },
        legacyAnchor: {
          actual: previous.frame!.rect.width,
          budget: previous.anchorBudget,
        },
        desktopAnchorDifference: Math.abs(
          previous.frame!.rect.width - frameBox!.width,
        ),
        visibleRootDifference: Math.abs(previous.root!.rect.width - box!.width),
      };
      // Capture both pages and their CSS budgets before any geometry guard.
      // Soft assertions still fail this test, but preserve all four desktop pairs.
      await appendFile(
        join(artifacts, 'sidebar-width-guards.jsonl'),
        `${JSON.stringify(guards)}\n`,
      );
      expect
        .soft(
          Math.abs(
            guards.nativeAnchor.actual - guards.nativeAnchor.budget.width,
          ),
        )
        .toBeLessThanOrEqual(0.5);
      expect
        .soft(
          Math.abs(
            guards.legacyAnchor.actual - guards.legacyAnchor.budget.width,
          ),
        )
        .toBeLessThanOrEqual(0.5);
      expect.soft(guards.desktopAnchorDifference).toBeLessThanOrEqual(0.5);
      expect.soft(guards.visibleRootDifference).toBeLessThanOrEqual(0.5);
      await page.evaluate(
        (size) => window.__allriceSidebarTest!.baseline(true, size),
        frameBox!.width,
      );
      const baseline = page.locator('[data-sidebar-baseline] #chat-sidebar');
      await baseline.waitFor();
      await appendFile(
        join(artifacts, 'sidebar-geometry.jsonl'),
        `${JSON.stringify({
          width,
          theme,
          phase: 'shared-frame',
          measuredNative: { frame: frameBox, root: box },
          supplementary: await sidebarGeometry(
            page,
            '[data-sidebar-baseline] #chat-sidebar',
          ),
        })}\n`,
      );
      expect
        .soft(Math.abs((await baseline.boundingBox())!.width - frameBox!.width))
        .toBeLessThanOrEqual(0.5);
      expect
        .soft(
          Math.abs(
            (await baseline.locator(':scope > div').last().boundingBox())!
              .width - box!.width,
          ),
        )
        .toBeLessThanOrEqual(0.5);
      await baseline.screenshot({
        animations: 'disabled',
        path: join(artifacts, `shared-frame-baseline-${width}-${theme}.png`),
      });
      await page.evaluate(() => window.__allriceSidebarTest!.baseline(false));
      await page
        .locator('#chat-sidebar')
        .getByRole('button', { name: /^展开其余/ })
        .first()
        .click();
      await legacy
        .locator('#chat-sidebar')
        .getByRole('button', { name: /^展开其余/ })
        .first()
        .click();
      await settle(page);
      await settle(legacy);
      expect
        .soft(await page.locator('[data-row-key^="session:"]').count())
        .toBeGreaterThan(30);
      expect
        .soft(await legacy.locator('[data-row-key^="session:"]').count())
        .toBeGreaterThan(30);
      await capturePair('expanded');
      await page
        .getByRole('button', { name: '收起更多会话', exact: true })
        .first()
        .click();
    }

    // 390px mobile two-page contract (View A <-> View B, light & dark).
    for (const theme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(
        (mode) => window.__allriceSidebarTest!.setTheme(mode),
        theme,
      );
      await settle(page);

      // View A: 0px left rail, zero .railItem/.flyout, 0 horizontal overflow, sticky header + `=` trigger.
      const menuTrigger = page.getByRole('button', {
        name: '展开侧边栏',
        exact: true,
      });
      await menuTrigger.waitFor({ state: 'visible' });
      const viewA = await page.evaluate(() => {
        const sidebar = document.querySelector('#chat-sidebar');
        const railCol = sidebar?.parentElement;
        const header = document.querySelector('header[data-window-drag]');
        const headerRect = header?.getBoundingClientRect();
        const headerStyle = header ? getComputedStyle(header) : null;
        return {
          railColWidth: railCol?.getBoundingClientRect().width ?? -1,
          mobileHidden: sidebar?.hasAttribute('data-mobile-hidden') ?? false,
          railItems: document.querySelectorAll('#chat-sidebar [role="tree"]')
            .length,
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          headerTop: headerRect?.top ?? -1,
          headerWidth: headerRect?.width ?? -1,
          headerBorderBottom: headerStyle?.borderBottomWidth ?? '',
        };
      });
      expect.soft(viewA).toEqual({
        railColWidth: 0,
        mobileHidden: true,
        railItems: 0,
        overflowX: false,
        headerTop: 0,
        headerWidth: 390,
        headerBorderBottom: '1px',
      });
      await page.screenshot({
        animations: 'disabled',
        path: join(artifacts, `native-mobile-viewA-390-${theme}.png`),
      });

      // Open View B via `=`.
      await menuTrigger.focus();
      await menuTrigger.press('Enter');
      const dialog = page.getByRole('dialog', {
        name: '任务与历史',
        exact: true,
      });
      await dialog.waitFor();
      await settle(page);
      const viewB = await dialog.evaluate((node) => {
        const panel = node.querySelector(':scope > div');
        const rect = panel?.getBoundingClientRect();
        const style = panel ? getComputedStyle(panel) : null;
        return {
          mobilePage: node.hasAttribute('data-mobile-page'),
          width: Math.round(rect?.width ?? 0),
          height: Math.round(rect?.height ?? 0),
          viewportHeight: window.innerHeight,
          boxShadow: style?.boxShadow ?? '',
        };
      });
      expect.soft(viewB.mobilePage).toBe(true);
      expect.soft(viewB.width).toBe(390);
      expect.soft(viewB.height).toBe(viewB.viewportHeight);
      expect.soft(viewB.boxShadow).toBe('none');

      // View B footer has ONLY the single `设置` button — NO `新建对话` or `返回聊天` capsules.
      expect
        .soft(
          await dialog
            .getByRole('button', { name: '设置', exact: true })
            .isVisible(),
        )
        .toBe(true);
      expect
        .soft(await dialog.getByRole('button', { name: /新建对话/ }).count())
        .toBe(0);
      expect
        .soft(await dialog.getByRole('button', { name: /返回聊天/ }).count())
        .toBe(0);
      expect
        .soft(await dialog.locator('[data-row-key^="session:"]').count())
        .toBeGreaterThan(0);

      await page.screenshot({
        animations: 'disabled',
        path: join(artifacts, `native-mobile-viewB-390-${theme}.png`),
      });

      // Expand & collapse extra sessions inside View B.
      await dialog
        .getByRole('button', { name: /^展开其余/ })
        .first()
        .click();
      await settle(page);
      expect
        .soft(await dialog.locator('[data-row-key^="session:"]').count())
        .toBeGreaterThan(30);
      await dialog
        .getByRole('button', { name: '收起更多会话', exact: true })
        .first()
        .click();

      // Tab from the footer `设置` button wraps to the first View B header button, and Shift+Tab wraps back.
      const firstHeaderButton = dialog.getByRole('button', {
        name: '查看归档',
        exact: true,
      });
      const settingsButton = dialog.getByRole('button', {
        name: '设置',
        exact: true,
      });
      await settingsButton.focus();
      await page.keyboard.press('Tab');
      expect
        .soft(
          await firstHeaderButton.evaluate(
            (node) => node === document.activeElement,
          ),
        )
        .toBe(true);
      await page.keyboard.press('Shift+Tab');
      expect
        .soft(
          await settingsButton.evaluate(
            (node) => node === document.activeElement,
          ),
        )
        .toBe(true);

      // Escape closes View B and restores focus to View A's `=` trigger.
      await page.keyboard.press('Escape');
      expect.soft(await dialog.count()).toBe(0);
      await expect
        .poll(() =>
          menuTrigger.evaluate((node) => node === document.activeElement),
        )
        .toBe(true);

      // Clicking View B's `×` button also closes back to View A.
      await menuTrigger.click();
      await dialog.waitFor();
      await dialog
        .getByRole('button', { name: '收起侧边栏', exact: true })
        .click();
      expect.soft(await dialog.count()).toBe(0);

      // Clicking a session row inside View B automatically closes back to View A.
      await menuTrigger.click();
      await dialog.waitFor();
      await dialog.locator('[data-row-key^="session:"]').first().click();
      expect.soft(await dialog.count()).toBe(0);
    }

    await page.setViewportSize({ width: 1440, height: 1000 });
    await writeFile(
      join(artifacts, 'sidebar-visual-comparison.json'),
      JSON.stringify(
        {
          geometryToleranceCssPx: 0.5,
          pixelTolerance,
          excludedPixels: 0,
          comparisons,
        },
        null,
        2,
      ),
    );
    await writeFile(
      join(artifacts, 'capture-context.json'),
      JSON.stringify(
        {
          candidate: execFileSync('git', ['rev-parse', 'HEAD'], {
            encoding: 'utf8',
          }).trim(),
          browser: browser.version(),
          platform: process.platform,
          dpr: 1,
          fixedTime: '2026-11-21T12:00:00.000Z',
          reducedMotion: 'reduce',
          timezone: 'UTC',
          animationSampling:
            'Fonts ready; actual pointer moved outside both sidebars and active elements blurred; two animation frames settle; screenshot animations disabled',
          pixelComparison: pixelTolerance,
          widths: [1440, 390],
          themes: ['light', 'dark'],
          baseline: `Actual pre-extraction ChatSidebar/EmployeeSidebar/SidebarSettings sources and layout CSS from ${sidebarBaselineHead}; same deterministic sidebar-data.mjs and measured width. Desktop 1440px compares the pinned layout with the DSH sidebar fill, the 16px create-employee plus box and five installed DSH glyphs, excluding the redesigned employee tree from the old-layout comparison, and independently compares the native host against the same HEAD standalone ChatSidebarFrame with zero differing pixels; 390px asserts the V2 Codex two-page contract.`,
          errors,
          legacyRequests,
        },
        null,
        2,
      ),
    );
    await writeFile(
      join(artifacts, 'comparison.html'),
      `<!doctype html><meta charset="utf-8"><title>MET-276 真实侧栏对照</title>
<style>body{font:16px system-ui;margin:24px;background:#f3f4f6;color:#111}main{display:flex;gap:24px;align-items:flex-start}img{max-width:100%;border:1px solid #bbb}section{min-width:0}p{max-width:900px}select{font:inherit;margin:12px}</style>
<h1>MET-276 真实 AllRice Frame/View → 原生 sidebar</h1>
<p>桌面 1440px 下图展示固定 base ${sidebarBaselineHead} 和当前实现的原始截图。独立像素检查对齐 DSH 背景、16px 创建员工加号占位与五种已安装版本的 DSH 图标，员工树按新版几何单独验收。另验同一 HEAD 的独立 ChatSidebarFrame 与原生宿主零像素差。390px 验证 V2 Codex 双页切换（View A 全宽聊天 + View B 全屏侧边栏，底部仅保留单一「设置」入口）。</p>
<label>主题<select id="theme"><option>light</option><option>dark</option></select></label>
<label>列表<select id="expanded"><option value="">预览</option><option value="expanded-">展开其余</option></select></label>
<main><section><h2>固定 base 的真实 3.x 入口 (1440px)</h2><img id="before"></section><section><h2>原生 sidebar 内实现 (1440px)</h2><img id="after"></section></main>
<script>const t=document.getElementById('theme'),e=document.getElementById('expanded');function show(){document.getElementById('before').src='base3x-'+e.value+'1440-'+t.value+'.png';document.getElementById('after').src='native-'+e.value+'1440-'+t.value+'.png'}t.onchange=e.onchange=show;show();</script>`,
    );
    expect(errors).toEqual([]);
    expect(legacyRequests).toEqual(['/api/v1/employee-market']);
    expect(comparisons).toHaveLength(4);
    expect(
      comparisons.filter(
        ({ geometryDifferences, pixels, referenceAvatarRasterization }) =>
          geometryDifferences.length ||
          !pixels.dimensionsMatch ||
          (pixels.changedPixels !== 0 && !referenceAvatarRasterization),
      ),
    ).toEqual([]);
  }, 60_000);
});
