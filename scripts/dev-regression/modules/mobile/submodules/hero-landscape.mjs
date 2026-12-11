import { openWorkbench } from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case('mobile-landscape-hero-zero-clip', async (t) => {
    for (const scheme of ['light', 'dark']) {
      const handle = await t.newPage({ width: 740, height: 360 }, scheme);
      const { page } = handle;
      await openWorkbench(page, ctx.env.webUrl);

      const metrics = await page.evaluate(() => {
        const docEl = globalThis.document.documentElement;
        const header = globalThis.document.querySelector(
          'header[data-window-drag], header',
        );
        const hero = globalThis.document.querySelector(
          '[data-content-phase="hero"] h1, [data-content-phase="hero"] [data-hero-greeting], [data-conversation-scroll] h1',
        );
        const composer = globalThis.document.querySelector(
          'textarea, [contenteditable="true"][role="textbox"]',
        );
        return {
          scrollWidth: docEl.scrollWidth,
          clientWidth: docEl.clientWidth,
          headerBottom: header ? header.getBoundingClientRect().bottom : 0,
          heroTop: hero ? hero.getBoundingClientRect().top : null,
          composerVisible: Boolean(
            composer && composer.getBoundingClientRect().height > 0,
          ),
        };
      });

      ctx.assert.noHorizontalOverflow(
        metrics,
        740,
        `mobile.hero-landscape 740x360 (${scheme})`,
      );
      if (metrics.heroTop !== null) {
        ctx.assert.heroNotClipped(
          metrics.heroTop,
          metrics.headerBottom,
          1,
          `740x360 landscape hero (${scheme})`,
        );
      }
      ctx.assert.equal(
        metrics.composerVisible,
        true,
        `Bottom composer must remain visible & focusable in 740x360 (${scheme})`,
      );
      await handle.close();
    }
    t.note('740x360 light/dark landscape hero zero-clip & 0 overflow verified');
  });

  await ctx.case('mobile-orientation-rotation-stability', async (t) => {
    const { page } = await t.newPage({ width: 390, height: 844 }, 'light');
    await openWorkbench(page, ctx.env.webUrl);

    for (const vp of [
      { width: 740, height: 360 },
      { width: 390, height: 844 },
      { width: 740, height: 360 },
    ]) {
      await page.setViewportSize(vp);
      const metrics = await page.evaluate(() => ({
        scrollWidth: globalThis.document.documentElement.scrollWidth,
        clientWidth: globalThis.document.documentElement.clientWidth,
      }));
      ctx.assert.noHorizontalOverflow(
        metrics,
        vp.width,
        `orientation ${vp.width}x${vp.height}`,
      );
    }
    t.note('390x844 <-> 740x360 dynamic rotation 0 overflow verified');
  });
}
