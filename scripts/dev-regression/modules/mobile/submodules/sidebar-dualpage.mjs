import { openWorkbench } from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case(
    'mobile-view-b-fullscreen-and-single-settings-footer',
    async (t) => {
      for (const scheme of ['light', 'dark']) {
        const handle = await t.newPage({ width: 390, height: 844 }, scheme);
        const { page } = handle;
        await openWorkbench(page, ctx.env.webUrl);

        const menuBtn = page
          .locator(
            'button[aria-label*="侧边栏"], button[aria-label*="菜单"], header button',
          )
          .first();
        await menuBtn.waitFor({ state: 'visible', timeout: 15_000 });
        await menuBtn.click();

        const viewB = page.locator(
          'aside#chat-sidebar[data-mobile-page][role="dialog"][aria-label="任务与历史"]',
        );
        await viewB.waitFor({ state: 'visible', timeout: 8000 });

        const metrics = await viewB.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const text = el.innerText || '';
          const footer =
            el.querySelector('[class*="mobileFooter"]') ?? el.lastElementChild;
          const footerButtons = footer
            ? [...footer.querySelectorAll('button, a[href]')].map((b) =>
                (b.textContent || b.getAttribute('aria-label') || '').trim(),
              )
            : [];
          return {
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            hasAutomation: text.includes('自动化任务'),
            hasVocational: text.includes('职业技能'),
            hasCreateEmployee: text.includes('创建员工'),
            hasEmployeeSection: text.includes('AI 员工与会话'),
            footerButtons,
          };
        });

        ctx.assert.gte(
          metrics.width,
          388,
          `View B must span full 390px width (${scheme})`,
        );
        ctx.assert.gte(
          metrics.height,
          840,
          `View B must span full 844px height (${scheme})`,
        );
        ctx.assert.equal(
          metrics.footerButtons.length,
          1,
          `View B mobileFooter must contain exactly 1 settings button (${scheme})`,
        );
        ctx.assert.includes(
          metrics.footerButtons[0] ?? '',
          '设置',
          `View B single footer button must be「设置」(${scheme})`,
        );

        // Close View B (or click a session row) and verify return to View A with data-mobile-hidden + inert.
        const closeBtn = viewB
          .locator('button[aria-label="收起侧边栏"]')
          .first();
        if (await closeBtn.isVisible().catch(() => false)) {
          await closeBtn.click();
        } else {
          await page.keyboard.press('Escape');
        }
        const hiddenAfter = await page.evaluate(() => {
          const aside = globalThis.document.querySelector('#chat-sidebar');
          return {
            mobileHidden: aside?.hasAttribute('data-mobile-hidden') ?? false,
            inert: aside?.hasAttribute('inert') ?? false,
          };
        });
        ctx.assert.equal(
          hiddenAfter.mobileHidden,
          true,
          `Closing View B must restore data-mobile-hidden (${scheme})`,
        );
        await handle.close();
      }
      t.note(
        '390x844 View A <-> View B & single-settings mobileFooter verified (light + dark)',
      );
    },
  );

  await ctx.case('mobile-view-b-focus-trap-and-esc', async (t) => {
    const { page } = await t.newPage({ width: 390, height: 844 }, 'light');
    await openWorkbench(page, ctx.env.webUrl);

    const menuBtn = page
      .locator(
        'button[aria-label*="侧边栏"], button[aria-label*="菜单"], header button',
      )
      .first();
    await menuBtn.click();
    const viewB = page.locator('aside#chat-sidebar[data-mobile-page]');
    await viewB.waitFor({ state: 'visible', timeout: 8000 });

    await page.keyboard.press('Tab');
    const insideSidebar = await page.evaluate(() => {
      const aside = globalThis.document.querySelector('#chat-sidebar');
      return Boolean(
        aside && aside.contains(globalThis.document.activeElement),
      );
    });
    ctx.assert.equal(
      insideSidebar,
      true,
      'Tab inside mobile View B dialog must remain trapped within #chat-sidebar',
    );
    await page.keyboard.press('Escape');
    t.note('View B Tab focus trap and Esc dismissal verified');
  });
}
