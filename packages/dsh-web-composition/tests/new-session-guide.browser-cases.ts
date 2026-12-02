import { join } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { expect } from 'vitest';
import { createBrowserArtifacts } from './browser-artifacts';

export function blankSessionGuide(page: Page) {
  return page.getByRole('region', { name: '新建对话引导' });
}

export async function exerciseGuideDraft(page: Page, editor: Locator) {
  const guide = blankSessionGuide(page);
  const card = guide.getByRole('button', { name: /^使用指南/ });
  await card.waitFor();
  expect(
    await guide.locator('[data-guide-pages]').getAttribute('data-guide-pages'),
  ).toBe('1');

  await editor.fill('前文后文');
  await editor.press('End');
  await editor.press('ArrowLeft');
  await editor.press('ArrowLeft');
  await card.click();
  await expect
    .poll(() =>
      guide
        .getByRole('button', { name: '返回', exact: true })
        .evaluate((element) => element === document.activeElement),
    )
    .toBe(true);
  for (const item of ['交付资料', '企业资料', '记忆', '职业能力', '定时任务'])
    await guide.getByRole('button', { name: new RegExp('^' + item) }).waitFor();

  await guide.getByRole('button', { name: /^定时任务/ }).click();
  const modal = page.getByRole('dialog', { name: '定时任务' });
  await modal.getByRole('button', { name: '用这个示例' }).click();
  await modal.waitFor({ state: 'hidden' });
  await expect
    .poll(() => editor.innerText())
    .toBe('前文请每个工作日早上九点提醒我检查当天的日程。后文');
  await expect
    .poll(() =>
      editor.evaluate((element) => element === document.activeElement),
    )
    .toBe(true);
  await editor.fill('');

  await guide.getByRole('button', { name: /^交付资料/ }).click();
  await page
    .getByRole('dialog', { name: '交付资料' })
    .getByRole('button', { name: '打开交付成果' })
    .click();
  await page
    .getByRole('dialog', { name: '交付资料' })
    .waitFor({ state: 'hidden' });
  await guide.getByRole('button', { name: '返回', exact: true }).click();
  await page.getByRole('tab', { name: /^交付成果/ }).waitFor();
  await page.getByRole('button', { name: '收起右侧边栏', exact: true }).click();
  await card.waitFor();
}

export async function installGuideBrandMedia(page: Page, instanceId: string) {
  const dock = page.locator('[data-employee-capabilities]');
  const trigger = page.getByRole('button', { name: /^能力/ });
  await trigger.click();
  const picker = dock.getByRole('region', { name: '选择插件' });
  await dock.getByRole('button', { name: '添加插件' }).click();
  await picker.getByRole('checkbox', { name: '品牌自媒体' }).check();
  const installed = page.waitForResponse(
    (reply) =>
      reply.request().method() === 'POST' &&
      new URL(reply.url()).pathname ===
        '/api/v1/d-entry/panels/' + instanceId + '/modules',
  );
  await picker.getByRole('button', { name: '添加', exact: true }).click();
  expect((await installed).status()).toBe(200);
  await dock.getByRole('button', { name: '打开 品牌自媒体' }).waitFor();
  await page.getByRole('button', { name: '收起右侧边栏', exact: true }).click();
  await dock.waitFor({ state: 'hidden' });
}

export async function captureBlankGuide(
  page: Page,
  browserVersion: string,
  variant: 'single' | 'double',
) {
  const enabled = process.env.ALLRICE_RUN_GUIDE_ARTIFACTS;
  const parent = process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR;
  if (!enabled && !parent) return;
  const artifacts = await createBrowserArtifacts(
    enabled ? join(process.env.HOME!, '..', 'evidence', enabled) : parent,
  );
  const viewport = page.viewportSize()!;
  const theme = await page.evaluate(() =>
    document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light',
  );
  const guide = blankSessionGuide(page);
  try {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
      for (const mode of ['light', 'dark'] as const) {
        await page.evaluate(
          (mode) => window.__a6Observed!.setTheme(mode),
          mode,
        );
        await page.waitForFunction(
          (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
          mode === 'dark',
        );
        await page.evaluate(() => document.fonts.ready);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBe(width);
        if (variant === 'double') {
          const apps = await guide
            .locator('[data-guide-page="apps"]')
            .boundingBox();
          const instructions = await guide
            .locator('[data-guide-page="guide"]')
            .boundingBox();
          expect(apps && instructions).toBeTruthy();
          if (width === 1440) expect(apps!.y).toBeCloseTo(instructions!.y, 0);
          else expect(apps!.y + apps!.height).toBeLessThan(instructions!.y);
        }
        await page.screenshot({
          path: join(artifacts, variant + '-' + width + '-' + mode + '.png'),
          animations: 'disabled',
        });
      }
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const card = guide.locator('[data-guide-page="guide"]');
    await card.focus();
    expect(
      await card
        .locator('svg[viewBox]')
        .last()
        .locator('g')
        .evaluateAll(
          (groups) =>
            groups.length > 0 &&
            groups.every(
              (group) => getComputedStyle(group).transitionDuration === '0s',
            ),
        ),
    ).toBe(true);
    await page.screenshot({
      path: join(artifacts, variant + '-390-dark-reduced-motion.png'),
      animations: 'disabled',
    });
    console.info(
      'New-session guide Chromium evidence:',
      variant,
      browserVersion,
      artifacts,
    );
  } finally {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.setViewportSize(viewport);
    await page.evaluate((mode) => window.__a6Observed!.setTheme(mode), theme);
    await page.waitForFunction(
      (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
      theme === 'dark',
    );
  }
}
