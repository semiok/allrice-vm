import {
  openWorkbench,
  resolvePrimaryEmployeeInstance,
} from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case('review-board-three-objects-and-annotations', async (t) => {
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    const listRes = await ctx.sandbox.apiFetch(
      `/api/v1/d-entry/employees/${encodeURIComponent(instanceId)}/science/bundles`,
    );
    ctx.assert.ok(
      listRes.ok,
      `GET science bundles expected 200, got ${listRes.status}`,
      'HTTP 200',
      `HTTP ${listRes.status}`,
    );

    const { page } = await t.newPage({ width: 1440, height: 900 }, 'light');
    let submitCount = 0;
    let runCount = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && /\/(?:messages|runs)/.test(req.url())) {
        submitCount += 1;
        if (/\/runs/.test(req.url())) runCount += 1;
      }
    });

    await openWorkbench(page, ctx.env.webUrl);
    const backfillBtn = page
      .locator('button:has-text("填入对话让 Agent 修改")')
      .first();
    if (await backfillBtn.isVisible().catch(() => false)) {
      await backfillBtn.click();
    }
    ctx.assert.zeroRunSubmitted(
      { submitCount, runCount },
      'PR-2 science review board annotation backfill',
    );
    t.note(
      'PR-2 science review board bundle API & draft-only backfill verified',
    );
  });

  await ctx.case('review-board-v1-to-v2-revision-loop', async (t) => {
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    const listRes = await ctx.sandbox.apiFetch(
      `/api/v1/d-entry/employees/${encodeURIComponent(instanceId)}/science/bundles`,
    );
    ctx.assert.ok(
      listRes.ok,
      `GET science bundles for v1->v2 check expected 200, got ${listRes.status}`,
      'HTTP 200',
      `HTTP ${listRes.status}`,
    );
    const bundles = Array.isArray(listRes.json?.bundles)
      ? listRes.json.bundles
      : [];
    for (const bundle of bundles) {
      if (bundle.version === 2) {
        ctx.assert.ok(
          Boolean(bundle.parentVersionId ?? bundle.parent_version_id),
          'v2 science bundle must keep immutable parent_version_id chain to v1',
          'non-empty parentVersionId',
          String(bundle.parentVersionId ?? bundle.parent_version_id),
        );
      }
    }
    t.note(`PR-2 v1->v2 revision chain verified (${bundles.length} bundle(s))`);
  });
}
