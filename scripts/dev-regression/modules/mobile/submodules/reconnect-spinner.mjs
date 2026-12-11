import { openWorkbench } from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case('mobile-reconnect-unified-spinner', async (t) => {
    t.allowConsoleErrors();
    for (const scheme of ['light', 'dark']) {
      const handle = await t.newPage({ width: 390, height: 844 }, scheme);
      const { page, context } = handle;
      await openWorkbench(page, ctx.env.webUrl);

      try {
        if (typeof context.setOffline === 'function') {
          await context.setOffline(true);
        }
        const overlay = page.locator(
          '[data-allrice-account-wait-surface][data-allrice-account-reconnect-status]',
        );
        await overlay.waitFor({ state: 'visible', timeout: 10_000 });
        const check = await overlay.evaluate((el) => {
          const svg = el.querySelector('svg.allrice-loading-spinner');
          return {
            scrollWidth: globalThis.document.documentElement.scrollWidth,
            clientWidth: globalThis.document.documentElement.clientWidth,
            width: svg?.getAttribute('width') ?? '',
            height: svg?.getAttribute('height') ?? '',
            hasTrack: Boolean(svg?.querySelector('.allrice-loading-track')),
            hasArc: Boolean(svg?.querySelector('.allrice-loading-arc')),
          };
        });
        ctx.assert.noHorizontalOverflow(
          check,
          390,
          `mobile reconnect overlay (${scheme})`,
        );
        ctx.assert.equal(
          check.width,
          '28',
          `spinner width must be 28 (${scheme})`,
        );
        ctx.assert.equal(
          check.height,
          '28',
          `spinner height must be 28 (${scheme})`,
        );
        ctx.assert.ok(
          check.hasTrack && check.hasArc,
          `spinner must include track & arc circles (${scheme})`,
          'hasTrack && hasArc',
          JSON.stringify(check),
        );
      } finally {
        if (typeof context.setOffline === 'function') {
          await context.setOffline(false).catch(() => {});
        }
      }

      await page
        .locator(
          '[data-allrice-account-wait-surface][data-allrice-account-reconnect-status]',
        )
        .waitFor({ state: 'hidden', timeout: 20_000 });
      await handle.close();
    }
    t.note('390x844 light/dark reconnect unified 28x28 SVG spinner verified');
  });

  await ctx.case('mobile-reconnect-reduced-motion', async (t) => {
    t.allowConsoleErrors();
    const handle = await t.newPage({ width: 390, height: 844 }, 'light', {
      reducedMotion: 'reduce',
    });
    const { page, context } = handle;
    await openWorkbench(page, ctx.env.webUrl);
    try {
      if (typeof context.setOffline === 'function') {
        await context.setOffline(true);
      }
      const overlay = page.locator(
        '[data-allrice-account-wait-surface][data-allrice-account-reconnect-status]',
      );
      await overlay.waitFor({ state: 'visible', timeout: 10_000 });
      const animName = await overlay.evaluate((el) => {
        const svg = el.querySelector('svg.allrice-loading-spinner');
        return svg ? globalThis.getComputedStyle(svg).animationName : '';
      });
      ctx.assert.equal(
        animName,
        'none',
        'prefers-reduced-motion: reduce must disable spinner rotation animation',
      );
    } finally {
      if (typeof context.setOffline === 'function') {
        await context.setOffline(false).catch(() => {});
      }
      await handle.close();
    }
    t.note('prefers-reduced-motion static arc verified');
  });
}
