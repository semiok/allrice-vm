import { randomUUID } from 'node:crypto';
import { brandMediaRelease } from '@allrice/contracts';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { expect } from 'vitest';
import { createBrowserArtifacts } from './browser-artifacts';

export function blankSessionGuide(page: Page) {
  return page.getByRole('region', { name: '新建对话引导' });
}

export async function clearGuideDraft(editor: Locator) {
  // Cleanup uses the test fixture's public input facade so it is independent
  // of the simulated OS shortcuts and the modal's final focus restoration.
  await editor.evaluate(() => window.__a6Observed!.clearDraft());
  await expect.poll(async () => (await editor.innerText()).trim()).toBe('');
}

export async function exerciseGuideDraft(page: Page, editor: Locator) {
  const guide = blankSessionGuide(page);
  const card = guide.getByRole('button', { name: /^使用指南/ });
  await card.waitFor();
  await guide
    .getByRole('heading', { name: '你好，我是产品策划', exact: true })
    .waitFor();
  await guide
    .getByText('可以直接写下任务，或先了解工作台的入口。', { exact: true })
    .waitFor();
  expect(await page.locator('[data-allrice-hero-name]').count()).toBe(0);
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
        .getByRole('button', { name: '返回新会话', exact: true })
        .evaluate((element) => element === document.activeElement),
    )
    .toBe(true);
  for (const item of ['交付资料', '企业资料', '记忆', '职业能力', '定时任务'])
    await guide.getByRole('button', { name: new RegExp('^' + item) }).waitFor();

  // Moving the caret without editing after opening the guide must win.
  await editor.focus();
  await editor.press('End');
  await editor.press('ArrowLeft');
  await guide.getByRole('button', { name: /^定时任务/ }).click();
  const modal = page.getByRole('dialog', { name: '定时任务' });
  await modal.getByRole('button', { name: '用这个示例' }).click();
  await modal.waitFor({ state: 'hidden' });
  await expect
    .poll(() => editor.innerText())
    .toBe('前文后请每个工作日早上九点提醒我检查当天的日程。文');
  await expect
    .poll(() =>
      editor.evaluate((element) => element === document.activeElement),
    )
    .toBe(true);
  await clearGuideDraft(editor);

  await guide.getByRole('button', { name: /^交付资料/ }).click();
  await page
    .getByRole('dialog', { name: '交付资料' })
    .getByRole('button', { name: '打开交付成果' })
    .click();
  await page
    .getByRole('dialog', { name: '交付资料' })
    .waitFor({ state: 'hidden' });
  await guide.getByRole('button', { name: '返回新会话', exact: true }).click();
  const delivery = page.getByRole('tab', { name: /^交付成果/ });
  await delivery.getByRole('button', { name: '关闭', exact: true }).click();
  await delivery.waitFor({ state: 'hidden' });
  const collapse = page.getByRole('button', {
    name: '收起右侧边栏',
    exact: true,
  });
  if (await collapse.isVisible()) await collapse.click();
  await card.waitFor();
}

export async function installGuideBrandMedia(
  page: Page,
  scope: {
    organizationId: string;
    workspaceId: string;
    viewerId: string;
    employeeInstanceId: string;
    threadId: string;
  },
) {
  const {
    organizationId,
    workspaceId,
    viewerId,
    employeeInstanceId,
    threadId,
  } = scope;
  const target = new URL(
    '/api/v1/d-entry/panels/' + employeeInstanceId + '/modules',
    page.url(),
  );
  target.search = new URLSearchParams({ workspaceId, threadId }).toString();
  const installed = await page.request.post(target.toString(), {
    headers: {
      origin: target.origin,
      'x-allrice-organization-id': organizationId,
      'x-allrice-expected-viewer-id': viewerId,
      'x-allrice-workspace-id': workspaceId,
    },
    data: {
      workspaceId,
      instanceId: employeeInstanceId,
      release: brandMediaRelease,
      requestId: randomUUID(),
    },
  });
  expect(installed.status(), await installed.text()).toBe(200);
  // Reenter the workbench foreground after installation in another surface.
  await page.evaluate(() =>
    document.dispatchEvent(new Event('visibilitychange')),
  );
}

export async function captureNewSessionGuide(
  page: Page,
  browserVersion: string,
  variant: 'single' | 'double' | 'guide' | 'apps' | 'team',
) {
  const guide = blankSessionGuide(page);
  const detail = variant !== 'single' && variant !== 'double';
  if (detail) {
    const detailPage = variant === 'team' ? 'apps' : variant;
    await guide.locator(`[data-guide-detail="${detailPage}"]`).waitFor();
    expect(await guide.locator('img').count()).toBe(0);
    expect(
      await guide
        .locator('svg[data-guide-illustration]')
        .evaluateAll((nodes) =>
          nodes.map((node) => node.getAttribute('data-guide-illustration')),
        ),
    ).toEqual(
      variant === 'guide'
        ? ['files', 'materials', 'experience', 'skills', 'schedules']
        : [variant === 'apps' ? 'brand' : 'team'],
    );
  }
  const enabled = process.env.ALLRICE_RUN_GUIDE_ARTIFACTS;
  const parent = process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR;
  if (!enabled && !parent) return;
  const artifacts = await createBrowserArtifacts(
    enabled ? join(process.env.HOME!, '..', 'evidence', enabled) : parent,
  );
  const viewport = page.viewportSize()!;
  const media = await page.evaluate(() => ({
    colorScheme: matchMedia('(prefers-color-scheme: dark)').matches
      ? ('dark' as const)
      : ('light' as const),
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches
      ? ('reduce' as const)
      : ('no-preference' as const),
  }));
  try {
    if (!detail)
      await guide
        .getByText(
          variant === 'single'
            ? '可以直接写下任务，或先了解工作台的入口。'
            : '看一个接近手头工作的例子，或直接写下任务。',
          { exact: true },
        )
        .waitFor();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
      for (const mode of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: mode });
        await page.waitForFunction(
          (dark) => document.body.hasAttribute('data-ds-dark-theme') === dark,
          mode === 'dark',
        );
        await page.evaluate(() => document.fonts.ready);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBe(width);
        if (detail) {
          const opacity = await guide
            .locator('svg[data-guide-illustration]')
            .evaluateAll((drawings) => {
              const canvas = document.createElement('canvas');
              const painter = canvas.getContext('2d')!;
              return drawings.flatMap((drawing) =>
                Array.from(
                  drawing.querySelectorAll('path, rect, circle'),
                ).flatMap((shape) => {
                  const fill = getComputedStyle(shape).fill;
                  if (fill === 'none') return [];
                  painter.clearRect(0, 0, 1, 1);
                  painter.fillStyle = fill;
                  painter.fillRect(0, 0, 1, 1);
                  return [painter.getImageData(0, 0, 1, 1).data[3]];
                }),
              );
            });
          expect(opacity.length).toBeGreaterThan(0);
          expect(new Set(opacity)).toEqual(new Set([255]));
        }
        if (!detail) {
          const card = await guide
            .locator('[data-guide-page="guide"]')
            .boundingBox();
          const composer = await page
            .locator('[data-composer-card]')
            .boundingBox();
          expect(card && composer).toBeTruthy();
          if (width === 390) {
            expect(card!.x).toBeCloseTo(composer!.x, 0);
            expect(card!.width).toBeCloseTo(composer!.width, 0);
          } else if (variant === 'single') {
            expect(card!.width).toBeCloseTo((composer!.width - 13) / 2, 0);
            expect(card!.x + card!.width / 2).toBeCloseTo(
              composer!.x + composer!.width / 2,
              0,
            );
          }
          if (variant === 'double') {
            const apps = await guide
              .locator('[data-guide-page="apps"]')
              .boundingBox();
            const instructions = await guide
              .locator('[data-guide-page="guide"]')
              .boundingBox();
            expect(apps && instructions).toBeTruthy();
            if (width === 1440) {
              expect(apps!.y).toBeCloseTo(instructions!.y, 0);
              expect(apps!.x).toBeCloseTo(composer!.x, 0);
              expect(instructions!.x + instructions!.width).toBeCloseTo(
                composer!.x + composer!.width,
                0,
              );
            } else expect(apps!.y + apps!.height).toBeLessThan(instructions!.y);
          }
        }
        await page.screenshot({
          path: join(artifacts, variant + '-' + width + '-' + mode + '.png'),
          animations: 'disabled',
        });
      }
    }
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const drawings = guide
      .getByRole('button')
      .filter({ has: page.locator('[data-guide-illustration]') });
    if (detail) {
      for (const drawing of await drawings.all()) {
        await page.mouse.move(0, 0);
        const moving = drawing.locator('[data-guide-part]');
        const field = drawing.locator('[data-guide-art-field]');
        const background = () =>
          field.evaluate((node) => getComputedStyle(node).backgroundColor);
        const transforms = () =>
          moving.evaluateAll((nodes) =>
            nodes.map((node) => getComputedStyle(node).transform),
          );
        const resting = await transforms();
        const restingBackground = await background();
        expect(resting.length).toBeGreaterThan(1);
        await drawing.hover();
        await expect.poll(transforms).not.toEqual(resting);
        await expect.poll(background).not.toBe(restingBackground);
      }
    }
    const card = detail
      ? drawings.first()
      : guide.locator('[data-guide-page="guide"]');
    const parts = card.locator(detail ? '[data-guide-part]' : 'svg[viewBox] g');
    await card.hover();
    expect(
      await parts.evaluateAll(
        (groups, duration) =>
          groups.some((group) =>
            getComputedStyle(group)
              .transitionDuration.split(', ')
              .includes(duration),
          ),
        detail ? '0.62s' : '0.8s',
      ),
    ).toBe(true);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    if (detail)
      expect(
        await card
          .locator('[data-guide-art-field]')
          .evaluate((node) => getComputedStyle(node).transitionDuration),
      ).toBe('0s');
    expect(
      await parts.evaluateAll(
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
    await page.mouse.move(0, 0);
    await page.emulateMedia(media);
    await page.setViewportSize(viewport);
    await page.waitForFunction(
      () =>
        document.body.hasAttribute('data-ds-dark-theme') ===
        matchMedia('(prefers-color-scheme: dark)').matches,
    );
  }
}
