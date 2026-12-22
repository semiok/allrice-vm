import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import type { Locator, Page, Request, Response, Route } from 'playwright-core';
import { expect } from 'vitest';
import { deferred } from '../../d-entry-principal/test/host-fixture';
import { accountWorkbenchEntryScript } from '../../../apps/web/lib/d-entry/account-workbench-loading';
import { waitForAccountFixture } from './fixtures/account-fixture-wait';

export function accountReply(
  page: Page,
  endpoint: string,
  act: () => Promise<void>,
) {
  return Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v1/d-entry/account/rpc' &&
        response.request().postDataJSON()?.endpoint === endpoint,
    ),
    act(),
  ]).then(async ([response]) => {
    expect(response.status()).toBe(200);
    const reply: unknown = await response.json();
    const result = reply as {
      result?: { error?: { code?: string; message?: string } };
    };
    expect(reply, JSON.stringify(result.result?.error)).toMatchObject({
      result: { ok: true },
    });
    return reply;
  });
}

export function expectAccountSurfaceLight(page: Page) {
  return page.waitForFunction(
    () => !document.body.hasAttribute('data-ds-dark-theme'),
  );
}

export async function expectUncachedAccountSystem(
  page: Page,
  navigate: () => Promise<unknown>,
  editor: Locator,
  viewerId: string,
) {
  const pending = deferred();
  const release = deferred();
  const rpc = '**/api/v1/d-entry/account/rpc';
  const hold = async (route: Route) => {
    if (route.request().postDataJSON()?.endpoint === 'settings/describe') {
      pending.resolve();
      await release.promise;
    }
    await route.fallback();
  };
  const key = 'allrice:account-workbench-appearance:' + viewerId;
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.route(rpc, hold);
  try {
    await openBeforeAccountEntry(page, navigate, 'dark');
    await waitForAccountFixture(
      'initial Host appearance request',
      pending.promise,
      10_000,
    );
    await expectAccountPluginLoading(page, 'dark');
    expect(
      await page.evaluate(
        (key) => ({
          cached: localStorage.getItem(key),
          source: document.documentElement.dataset.dsThemeSource,
          scheme: document.documentElement.style.colorScheme,
        }),
        key,
      ),
    ).toEqual({ cached: null, source: 'system', scheme: 'dark' });
  } finally {
    release.resolve();
    await page.unroute(rpc, hold);
  }
  await editor.waitFor();
  await workbenchLoading(page).waitFor({ state: 'hidden' });
  await page.waitForFunction(
    (key) => localStorage.getItem(key) === 'system',
    key,
  );
  for (const colorScheme of ['dark', 'light', 'dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.waitForFunction(
      (theme) =>
        document.documentElement.style.colorScheme === theme &&
        document.body.hasAttribute('data-ds-dark-theme') === (theme === 'dark'),
      colorScheme,
    );
  }
}

export async function chooseAccountLightAppearance(page: Page) {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() =>
    document.body.hasAttribute('data-ds-dark-theme'),
  );
  await chooseAccountAppearance(page, '浅色', '跟随系统');
}

export async function chooseAccountAppearance(
  page: Page,
  option: '浅色' | '深色',
  previous?: '跟随系统',
) {
  await page
    .locator('#chat-sidebar')
    .getByRole('button', { name: '设置', exact: true })
    .click();
  const settings = page.locator('[data-shortcut-modal="settings"]');
  await settings.getByRole('button', { name: '通用设置', exact: true }).click();
  if (previous) {
    const current = settings.getByRole('button', {
      name: previous,
      exact: true,
    });
    await expect.poll(() => current.getAttribute('aria-pressed')).toBe('true');
  }
  const choice = settings.getByRole('button', { name: option, exact: true });
  await accountReply(page, 'settings/mutate', () => choice.click());
  await expect.poll(() => choice.getAttribute('aria-pressed')).toBe('true');
  await page.waitForFunction(
    (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
    option === '深色',
  );
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
}

function workbenchLoading(page: Page) {
  return page.getByRole('status').filter({ hasText: '正在加载工作台' });
}

export async function expectWaitIllustration(
  page: Page,
  illustration: Locator,
  scene: 'workbench-load' | 'reconnect' | 'workspace-start',
) {
  await illustration.waitFor();
  expect(await illustration.getAttribute('data-entry-scene')).toBe(scene);
  expect(await illustration.getAttribute('aria-hidden')).toBe('true');
  const artwork = illustration.locator('svg[viewBox="40 0 520 200"]');
  expect(await artwork.locator('[data-slot]').count()).toBe(3);
  expect(await artwork.getAttribute('data-moving')).toBe('true');
  const durations = () =>
    artwork.evaluate((element) =>
      element
        .getAnimations({ subtree: true })
        .map(({ effect }) => effect?.getTiming().duration),
    );
  const reduced = await page.evaluate(
    () => matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  if (reduced) {
    expect(await durations()).toEqual([]);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  }
  try {
    expect(await durations()).toContain(2400);
  } finally {
    if (reduced) await page.emulateMedia({ reducedMotion: 'reduce' });
  }
}

async function expectAccountLoading(page: Page, theme: 'light' | 'dark') {
  const loading = workbenchLoading(page);
  await loading.waitFor();
  expect(await page.locator('body').innerText()).not.toMatch(
    /HARNESS|Loading plugins/,
  );
  expect(
    await loading
      .getByRole('heading', { name: '正在加载工作台', exact: true })
      .isVisible(),
  ).toBe(true);
  expect(
    await loading.getByText('准备好后会自动打开', { exact: true }).isVisible(),
  ).toBe(true);
  expect(
    await page.locator('#allrice-workbench-loading').evaluate((element) => ({
      dark: document.body.hasAttribute('data-ds-dark-theme'),
      background: getComputedStyle(element).backgroundColor,
      title: getComputedStyle(element.querySelector('h1')!).color,
      caption: getComputedStyle(element.querySelector('p')!).color,
    })),
  ).toEqual({
    dark: theme === 'dark',
    background: theme === 'dark' ? 'rgb(20, 20, 20)' : 'rgb(255, 255, 255)',
    title: theme === 'dark' ? 'rgb(249, 250, 251)' : 'rgb(15, 17, 21)',
    caption: theme === 'dark' ? 'rgb(207, 211, 214)' : 'rgb(94, 99, 104)',
  });
  const [title, caption] = await loading
    .locator('h1, p')
    .evaluateAll((elements) =>
      elements.map((element) => {
        const style = getComputedStyle(element);
        return {
          size: style.fontSize,
          weight: style.fontWeight,
          line: style.lineHeight,
          family: style.fontFamily,
        };
      }),
    );
  const compact = await page.evaluate(
    () => matchMedia('(max-width: 600px)').matches,
  );
  expect(title).toMatchObject(
    compact
      ? { size: '20px', weight: '600', line: '28px' }
      : { size: '24px', weight: '600', line: '32px' },
  );
  expect(caption).toMatchObject(
    compact
      ? { size: '14px', weight: '400', line: '22px' }
      : { size: '15px', weight: '400', line: '26px' },
  );
  expect(title!.family).toBe(caption!.family);
}

async function openBeforeAccountEntry(
  page: Page,
  navigate: () => Promise<unknown>,
  theme: 'light' | 'dark',
) {
  const release = deferred();
  const module = '**/managed/employee-account-entry.js';
  const hold = async (route: Route) => {
    await release.promise;
    await route.fallback();
  };
  await page.route(module, hold);
  try {
    await navigate();
    await expectAccountLoading(page, theme);
    expect(await page.locator('#app').innerHTML()).toBe('');
    const illustration = workbenchLoading(page).locator('[data-entry-scene]');
    await expectWaitIllustration(page, illustration, 'workbench-load');
    await illustration.evaluate((element) =>
      element.setAttribute('data-first-paint-illustration', ''),
    );
  } finally {
    release.resolve();
    await page.unroute(module, hold);
  }
}

async function expectAccountPluginLoading(
  page: Page,
  theme: 'light' | 'dark',
  artifacts?: string,
) {
  const boot = page.locator('#app > [data-dsh-boot]');
  await boot.waitFor({ state: 'attached' });
  expect(await boot.isVisible()).toBe(false);
  await expectAccountLoading(page, theme);
  const loading = workbenchLoading(page);
  await expectWaitIllustration(
    page,
    loading.locator('[data-first-paint-illustration]'),
    'workbench-load',
  );
  if (!artifacts) return;
  const viewport = page.viewportSize();
  try {
    for (const width of [1440, 390]) {
      const height = 900;
      await page.setViewportSize({ width, height });
      await expectAccountLoading(page, theme);
      expect(
        await loading
          .locator('svg[viewBox]')
          .evaluate((svg) => svg.getBoundingClientRect().width),
      ).toBeLessThanOrEqual(Math.min(width, 520));
      expect(
        await page.locator('#allrice-workbench-loading').boundingBox(),
      ).toEqual({
        x: 0,
        y: 0,
        width,
        height,
      });
      await page.screenshot({
        animations: 'disabled',
        path: join(artifacts, `account-loading-${width}-${theme}.png`),
      });
    }
  } finally {
    if (viewport) await page.setViewportSize(viewport);
  }
}

export async function expectFailedAccountEntryModule(page: Page) {
  const origin = 'http://account-loading.test';
  const entryModule = '/managed/employee-account-entry.js';
  const selection = new URLSearchParams({
    workspaceId: '00000000-0000-4000-8000-000000000001',
    employeeInstanceId: '00000000-0000-4000-8000-000000000002',
    threadId: '00000000-0000-4000-8000-000000000003',
  });
  await page.route(origin + '/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === entryModule) return route.fulfill({ status: 404 });
    return route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body:
        url.pathname === '/' && !url.searchParams.has('openError')
          ? accountWorkbenchEntryScript(entryModule)
          : '<h1>暂时打不开工作台</h1>',
    });
  });
  await page.goto(origin + '/?' + selection, {
    waitUntil: 'commit',
  });
  selection.set('openError', 'failed');
  await page.waitForURL(origin + '/?' + selection);
  await page.getByRole('heading', { name: '暂时打不开工作台' }).waitFor();
}

export async function expectAccountBootLoading(
  page: Page,
  navigate: () => Promise<unknown>,
  editor: Locator,
  theme: 'light' | 'dark',
  artifacts?: string,
) {
  const pending = deferred();
  const release = deferred();
  const rpc = '**/api/v1/d-entry/account/rpc';
  const hold = async (route: Route) => {
    if (route.request().postDataJSON()?.endpoint === 'settings/describe') {
      pending.resolve();
      await release.promise;
    }
    await route.fallback();
  };
  await page.route(rpc, hold);
  try {
    await openBeforeAccountEntry(page, navigate, theme);
    await waitForAccountFixture(
      'native settings boot',
      pending.promise,
      10_000,
    );
    await expectAccountPluginLoading(page, theme, artifacts);
    expect(await editor.isVisible()).toBe(false);
    release.resolve();
    await editor.waitFor();
    await workbenchLoading(page).waitFor({ state: 'hidden' });
  } finally {
    release.resolve();
    await page.unroute(rpc, hold);
  }
}

export async function expectStableLightReload(
  page: Page,
  editor: Locator,
  artifacts?: string,
) {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addInitScript(() => {
    const dark: number[] = [];
    Object.assign(window, {
      accountThemeDarkMarks: dark,
      accountThemeDocumentId: crypto.randomUUID(),
    });
    const attribute = 'data-ds-dark-theme';
    new MutationObserver((records) => {
      for (const record of records) {
        if (
          (record.target === document.body &&
            record.type === 'attributes' &&
            record.oldValue !== null) ||
          document.body?.hasAttribute(attribute)
        ) {
          dark.push(performance.now());
          break;
        }
      }
    }).observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: [attribute],
    });
  });
  const pending = deferred();
  const release = deferred();
  const rpc = '**/api/v1/d-entry/account/rpc';
  const requests = new Set<Request>();
  const hold = async (route: Route) => {
    const request = route.request();
    if (request.postDataJSON()?.endpoint === 'settings/describe') {
      requests.add(request);
      const attempt = requests.size;
      if (attempt === 1) {
        pending.resolve();
        await release.promise;
      }
      if (attempt <= 4) {
        await route.fulfill({
          status: 503,
          json: { error: 'temporary fixture failure' },
        });
        return;
      }
    }
    await route.fallback();
  };
  const statuses: number[] = [];
  // The retiring document can still deliver a settings response that was
  // already on the wire when this reload fixture began.
  const isSettings = (response: Response) => requests.has(response.request());
  const record = (response: Response) => {
    if (isSettings(response)) statuses.push(response.status());
  };
  const probe = () =>
    page.evaluate(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      return {
        documentId: (window as Window & { accountThemeDocumentId: string })
          .accountThemeDocumentId,
        source: document.documentElement.dataset.dsThemeSource,
        scheme: document
          .querySelector('meta[name="color-scheme"]')
          ?.getAttribute('content'),
        systemDark: matchMedia('(prefers-color-scheme: dark)').matches,
        darkMarks: (window as Window & { accountThemeDarkMarks: number[] })
          .accountThemeDarkMarks,
      };
    });
  let before: Awaited<ReturnType<typeof probe>> | undefined;
  await page.route(rpc, hold);
  page.on('response', record);
  try {
    await openBeforeAccountEntry(
      page,
      () => page.reload({ waitUntil: 'commit', timeout: 10_000 }),
      'light',
    );
    await waitForAccountFixture(
      'browser theme settings request',
      pending.promise,
      10_000,
    );
    const first = await probe();
    expect(first).toEqual({
      documentId: expect.any(String),
      source: 'light',
      scheme: 'light',
      systemDark: true,
      darkMarks: [],
    });
    // Keep the native mirror unresolved past the former 10-second startup
    // deadline. This document must remain open and recover when it answers.
    await page.evaluate(
      () => new Promise((resolve) => setTimeout(resolve, 11_000)),
    );
    before = await probe();
    expect(before).toEqual(first);
    expect(new URL(page.url()).pathname).toBe('/');
    await expectAccountPluginLoading(page, 'light', artifacts);
    if (artifacts)
      await page.screenshot({
        path: join(artifacts, 'light-reload-settings-pending.png'),
      });
    const recovered = page.waitForResponse(
      (response) => isSettings(response) && response.status() === 200,
    );
    release.resolve();
    const reply = await (await recovered).json();
    expect(reply).toMatchObject({
      result: {
        value: {
          namespaces: expect.arrayContaining([
            expect.objectContaining({
              ns: 'ui-theme',
              value: expect.objectContaining({ preference: 'light' }),
            }),
          ]),
        },
      },
    });
    await editor.waitFor();
    await workbenchLoading(page).waitFor({ state: 'hidden' });
    const after = await probe();
    expect(after).toEqual(before);
    expect(statuses.slice(0, 5)).toEqual([503, 503, 503, 503, 200]);
    expect(statuses.filter((status) => status >= 400)).toEqual([
      503, 503, 503, 503,
    ]);
    if (artifacts)
      await page.screenshot({
        path: join(artifacts, 'light-reload-editor-ready.png'),
      });
    if (artifacts)
      await writeFile(
        join(artifacts, 'light-reload-observation.json'),
        JSON.stringify({ before, after, statuses }, null, 2),
      );
  } finally {
    release.resolve();
    page.off('response', record);
    await page.unroute(rpc, hold);
  }
}

export function expectRenamedAccountSession(page: Page, title: string) {
  return Promise.all([
    page
      .getByRole('navigation', { name: '会话层级', exact: true })
      .getByText(title, { exact: true })
      .waitFor(),
    page
      .getByRole('treeitem')
      .filter({ has: page.getByText(title, { exact: true }) })
      .waitFor(),
  ]);
}

export async function renameAccountSessionFromConversation(
  page: Page,
  title: string,
) {
  await page.keyboard.press('Control+Alt+G');
  const dialog = page.getByRole('dialog', { name: '重命名会话', exact: true });
  await dialog
    .getByRole('textbox', { name: '会话名称', exact: true })
    .fill(title);
  expect(
    await accountReply(page, 'session/rename', () =>
      dialog.getByRole('button', { name: '重命名', exact: true }).click(),
    ),
  ).toMatchObject({ result: { value: { title, seq: expect.any(Number) } } });
  await dialog.waitFor({ state: 'hidden' });
  await expectRenamedAccountSession(page, title);
}
