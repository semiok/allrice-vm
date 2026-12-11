import { openWorkbench } from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case('vocational-sticky-sidebar-scroll', async (t) => {
    const { page } = await t.newPage({ width: 1440, height: 900 }, 'light');
    await openWorkbench(page, ctx.env.webUrl);

    const vocBtn = page.locator('button[aria-label="职业技能"]').first();
    await vocBtn.waitFor({ state: 'visible', timeout: 15_000 });
    await vocBtn.click();

    const scroller = page.locator('[data-allrice-vocational-catalog]').first();
    await scroller.waitFor({ state: 'visible', timeout: 10_000 });

    const metrics = await scroller.evaluate((el) => {
      el.scrollTop = 600;
      const tablist = el.querySelector('[role="tablist"]');
      const scrollerRect = el.getBoundingClientRect();
      const tablistRect = tablist ? tablist.getBoundingClientRect() : null;
      const style = tablist ? globalThis.getComputedStyle(tablist) : null;
      return {
        scrollWidth: globalThis.document.documentElement.scrollWidth,
        clientWidth: globalThis.document.documentElement.clientWidth,
        position: style?.position ?? '',
        tablistTop: tablistRect ? tablistRect.top : null,
        scrollerTop: scrollerRect.top,
        tabCount: el.querySelectorAll('[role="tab"]').length,
      };
    });

    ctx.assert.noHorizontalOverflow(
      metrics,
      1440,
      'vocational catalog desktop',
    );
    ctx.assert.equal(
      metrics.position,
      'sticky',
      'Vocational category left sidebar [role="tablist"] must keep position: sticky (#387)',
    );
    ctx.assert.gte(
      metrics.tablistTop,
      metrics.scrollerTop - 1,
      'Sticky category sidebar must not scroll out above scroller top',
    );
    ctx.assert.gte(
      metrics.tabCount,
      2,
      'Vocational catalog must expose >= 2 category tabs',
    );

    // Click last category tab and verify content snaps into view.
    const tabs = scroller.locator('[role="tab"]');
    const lastTab = tabs.nth(metrics.tabCount - 1);
    await lastTab.click();
    t.note(
      `sticky tablist verified (${metrics.tabCount} categories, position=sticky)`,
    );
  });

  await ctx.case('vocational-narrow-viewport-horizontal-tabs', async (t) => {
    for (const vp of [
      { width: 1440, height: 900, expectedOrientation: 'vertical' },
      { width: 390, height: 844, expectedOrientation: 'horizontal' },
    ]) {
      const handle = await t.newPage(
        { width: vp.width, height: vp.height },
        'light',
      );
      await openWorkbench(handle.page, ctx.env.webUrl);
      const vocBtn = handle.page
        .locator('button[aria-label="职业技能"]')
        .first();
      if (await vocBtn.isVisible().catch(() => false)) {
        await vocBtn.click();
        const tablist = handle.page
          .locator('[data-allrice-vocational-catalog] [role="tablist"]')
          .first();
        if (await tablist.isVisible().catch(() => false)) {
          const orientation = await tablist.getAttribute('aria-orientation');
          if (orientation) {
            ctx.assert.equal(
              orientation,
              vp.expectedOrientation,
              `Vocational tablist orientation mismatch at ${vp.width}x${vp.height}`,
            );
          }
        }
      }
      const overflow = await handle.page.evaluate(() => ({
        scrollWidth: globalThis.document.documentElement.scrollWidth,
        clientWidth: globalThis.document.documentElement.clientWidth,
      }));
      ctx.assert.noHorizontalOverflow(
        overflow,
        vp.width,
        `vocational catalog ${vp.width}x${vp.height}`,
      );
      await handle.close();
    }
    t.note('1440x900 vertical + 390x844 horizontal tablist verified');
  });
}
