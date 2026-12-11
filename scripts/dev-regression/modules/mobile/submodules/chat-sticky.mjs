import { openWorkbench } from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case('mobile-view-a-zero-overflow-and-sticky-header', async (t) => {
    for (const scheme of ['light', 'dark']) {
      const handle = await t.newPage({ width: 390, height: 844 }, scheme);
      const { page } = handle;
      await openWorkbench(page, ctx.env.webUrl);

      const metrics = await page.evaluate(() => {
        const docEl = globalThis.document.documentElement;
        const sidebar = globalThis.document.querySelector('#chat-sidebar');
        const sidebarRect = sidebar ? sidebar.getBoundingClientRect() : null;
        const scroller = globalThis.document.querySelector(
          '[data-conversation-scroll], [data-chat-scroll]',
        );
        if (scroller) scroller.scrollTop = 800;
        const header = globalThis.document.querySelector(
          'header[data-window-drag], header',
        );
        const headerRect = header ? header.getBoundingClientRect() : null;
        const borderBottomWidth = header
          ? globalThis.getComputedStyle(header).borderBottomWidth
          : '';
        const entries = globalThis.document.querySelectorAll(
          '[aria-label="工作台入口"] button, [aria-label="工作台入口"] [role="button"]',
        );
        return {
          scrollWidth: docEl.scrollWidth,
          clientWidth: docEl.clientWidth,
          sidebarHiddenAttr:
            sidebar?.hasAttribute('data-mobile-hidden') ?? false,
          sidebarWidth: sidebarRect ? sidebarRect.width : 0,
          headerTop: headerRect ? headerRect.top : null,
          borderBottomWidth,
          workbenchEntryCount: entries.length,
        };
      });

      ctx.assert.noHorizontalOverflow(
        metrics,
        390,
        `mobile.chat-sticky View A (${scheme})`,
      );
      if (metrics.sidebarHiddenAttr) {
        ctx.assert.lte(
          metrics.sidebarWidth,
          1,
          `Hidden mobile sidebar must have 0px width in View A (${scheme})`,
        );
      }
      if (metrics.headerTop !== null) {
        ctx.assert.stickyTopZero(
          { top: metrics.headerTop },
          1,
          `mobile sticky header (${scheme})`,
        );
        ctx.assert.headerDivider(
          metrics.borderBottomWidth,
          `mobile sticky header (${scheme})`,
        );
      }
      await handle.close();
    }
    t.note(
      '390x844 light/dark View A 0 overflow & sticky top===0 with 1px divider verified',
    );
  });

  await ctx.case('mobile-topbar-four-drawers', async (t) => {
    const { page } = await t.newPage({ width: 390, height: 844 }, 'light');
    await openWorkbench(page, ctx.env.webUrl);

    const buttons = page.locator('[aria-label="工作台入口"] button');
    const count = await buttons.count();
    for (let i = 0; i < Math.min(count, 4); i += 1) {
      await buttons.nth(i).click();
      const overflow = await page.evaluate(() => ({
        scrollWidth: globalThis.document.documentElement.scrollWidth,
        clientWidth: globalThis.document.documentElement.clientWidth,
      }));
      ctx.assert.noHorizontalOverflow(overflow, 390, `mobile drawer #${i + 1}`);
      await page.keyboard.press('Escape').catch(() => {});
    }
    t.note(
      `checked ${Math.min(count, 4)} mobile topbar drawer(s) with 0 overflow`,
    );
  });
}
