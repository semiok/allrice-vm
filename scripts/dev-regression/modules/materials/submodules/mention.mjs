import { performance } from 'node:perf_hooks';
import { openWorkbench } from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case(
    'materials-mention-top-level-search-and-zero-submit',
    async (t) => {
      const pr1 = await ctx.gates.check('materials-industry-pack', {
        cookie: ctx.sandbox.state.userA?.cookie,
      });
      if (!pr1.available) {
        t.skip(pr1.reason, {
          gated: true,
          gateName: 'materials-industry-pack',
        });
      }

      const { page } = await t.newPage({ width: 1440, height: 900 }, 'light');
      let submitCount = 0;
      let runCount = 0;
      page.on('request', (req) => {
        if (
          req.method() === 'POST' &&
          /\/(?:messages|runs|native-rpc)/.test(req.url())
        ) {
          submitCount += 1;
          if (/\/runs/.test(req.url())) runCount += 1;
        }
      });

      await openWorkbench(page, ctx.env.webUrl);
      const composer = page
        .locator('textarea, [contenteditable="true"][role="textbox"]')
        .first();
      await composer.waitFor({ state: 'visible', timeout: 20_000 });
      await composer.click();
      await page.keyboard.type('@');

      const menu = page.locator('[role="listbox"]').first();
      await menu.waitFor({ state: 'visible', timeout: 8000 });
      const topText = await menu.innerText();
      ctx.assert.includes(
        topText,
        '材料科研',
        '@ top-level menu must expose「材料科研」alongside「企业资料」',
      );

      // Search @LAMMPS, @pymatgen, @MACE and assert responsive search hits inside the mention listbox.
      const searchTimings = {};
      for (const term of ['LAMMPS', 'pymatgen', 'MACE']) {
        await composer.fill('');
        await composer.click();
        const t0 = performance.now();
        await page.keyboard.type(`@${term}`);
        const hit = menu.locator(`[role="option"]:has-text("${term}")`).first();
        await hit.waitFor({ state: 'visible', timeout: 1500 });
        searchTimings[term] = Math.round(performance.now() - t0);
      }
      t.attachMetric('mentionSearchMs', searchTimings);

      // Click the matched @MACE option inside the opened listbox and assert composer content
      // actually mutated from raw "@MACE" (inserted mention chip or example draft) with ZERO auto-submit.
      const beforeDraft = await composer
        .inputValue()
        .catch(async () => composer.innerText());
      const firstHit = menu.locator('[role="option"]:has-text("MACE")').first();
      await firstHit.click();
      const draftState = await composer.evaluate((el) => {
        const isInput = 'value' in el && typeof el.value === 'string';
        const text = isInput ? el.value : (el.innerText ?? '');
        const hasMentionChip = Boolean(
          el.querySelector?.('[contenteditable="false"], [data-mention-ref]'),
        );
        return { text, hasMentionChip };
      });
      ctx.assert.ok(
        draftState.text.trim().length > 0 &&
          (draftState.hasMentionChip ||
            draftState.text.trim() !== beforeDraft.trim()),
        'Clicking @材料科研 option must insert a mention chip or example draft (changing composer beyond raw "@MACE")',
        'changed composer draft or inserted mention chip',
        JSON.stringify({ beforeDraft, draftState }),
      );
      ctx.assert.noHostPathOrSecretLeak(
        draftState.text,
        '@材料科研 composer draft',
      );
      ctx.assert.zeroRunSubmitted(
        { submitCount, runCount },
        '@材料科研 example task backfill',
      );
      t.note(
        `@材料科研 visible, search timings=${JSON.stringify(searchTimings)}, backfill submitCount=0`,
      );
    },
  );

  await ctx.case('materials-mention-missing-volume-fail-closed', async (t) => {
    const pr1 = await ctx.gates.check('materials-industry-pack', {
      cookie: ctx.sandbox.state.userA?.cookie,
    });
    if (!pr1.available) {
      t.skip(pr1.reason, { gated: true, gateName: 'materials-industry-pack' });
    }
    t.skip(
      'requires isolated unmounted-volume host profile to verify missing-volume fail-closed UI banner',
    );
  });
}
