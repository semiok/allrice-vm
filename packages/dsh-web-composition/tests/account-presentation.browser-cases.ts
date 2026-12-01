import type { Page } from 'playwright-core';
import { expect } from 'vitest';

function accountReply(page: Page, endpoint: string, act: () => Promise<void>) {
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
  await accountReply(page, 'settings/update', () => light.click());
  await expect.poll(() => light.getAttribute('aria-pressed')).toBe('true');
  await expectAccountSurfaceLight(page);
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
}

export function renamedAccountSessionRow(page: Page, title: string) {
  return page
    .getByRole('treeitem')
    .filter({ has: page.getByText(title, { exact: true }) });
}

export function expectRenamedAccountSession(page: Page, title: string) {
  return Promise.all([
    page
      .getByRole('navigation', { name: '会话层级', exact: true })
      .getByText(title, { exact: true })
      .waitFor(),
    renamedAccountSessionRow(page, title).waitFor(),
  ]);
}

export async function renameAccountSessionFromConversation(
  page: Page,
  title: string,
) {
  const mac = await page.evaluate(() => navigator.platform.includes('Mac'));
  await page.keyboard.press((mac ? 'Meta' : 'Control') + '+Alt+G');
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
