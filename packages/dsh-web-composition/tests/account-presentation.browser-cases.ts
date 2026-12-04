import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import type { Locator, Page, Request, Response, Route } from 'playwright-core';
import { expect } from 'vitest';
import { deferred } from '../../d-entry-principal/test/host-fixture';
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
    expect(reply).toMatchObject({ result: { ok: true } });
    return reply;
  });
}

export function expectAccountSurfaceLight(page: Page) {
  return page.waitForFunction(
    () => !document.body.hasAttribute('data-ds-dark-theme'),
  );
}

export async function chooseAccountLightAppearance(page: Page) {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() =>
    document.body.hasAttribute('data-ds-dark-theme'),
  );
  await page
    .locator('#chat-sidebar')
    .getByRole('button', { name: '设置', exact: true })
    .click();
  const settings = page.locator('[data-shortcut-modal="settings"]');
  await settings.getByRole('button', { name: '通用设置', exact: true }).click();
  const system = settings.getByRole('button', {
    name: '跟随系统',
    exact: true,
  });
  await expect.poll(() => system.getAttribute('aria-pressed')).toBe('true');
  const light = settings.getByRole('button', { name: '浅色', exact: true });
  await accountReply(page, 'settings/mutate', () => light.click());
  await expect.poll(() => light.getAttribute('aria-pressed')).toBe('true');
  await expectAccountSurfaceLight(page);
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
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
    await page.reload({ waitUntil: 'commit', timeout: 10_000 });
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
    expect(new URL(page.url()).pathname).toBe('/chatflow/4.0/account');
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
