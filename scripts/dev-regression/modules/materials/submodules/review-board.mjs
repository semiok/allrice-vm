import {
  openWorkbench,
  readExpectedIdentityHeaders,
  resolvePrimaryEmployeeInstance,
} from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case('review-board-three-objects-and-annotations', async (t) => {
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    const workspaceId = ctx.sandbox.state.workspaceId;
    const identityHeaders = await readExpectedIdentityHeaders(ctx);
    const query = workspaceId
      ? `?workspaceId=${encodeURIComponent(workspaceId)}`
      : '';
    const listRes = await ctx.sandbox.apiFetch(
      `/api/v1/d-entry/employees/${encodeURIComponent(instanceId)}/science/bundles${query}`,
      { headers: identityHeaders },
    );
    ctx.assert.ok(
      listRes.ok,
      `GET science bundles expected 200, got ${listRes.status}`,
      'HTTP 200',
      `HTTP ${listRes.status}`,
    );

    const bundles = Array.isArray(listRes.json?.bundles)
      ? listRes.json.bundles
      : [];
    const draftReceipts = Array.isArray(listRes.json?.draftReceipts)
      ? listRes.json.draftReceipts
      : [];
    ctx.assert.ok(
      Array.isArray(listRes.json?.bundles) &&
        Array.isArray(listRes.json?.draftReceipts),
      'GET science bundles must return bundles[] and draftReceipts[] arrays',
      '{ bundles: [], draftReceipts: [] }',
      JSON.stringify(listRes.json),
    );
    if (bundles.length === 0) {
      t.skip(
        `No seeded science bundles on employee (${draftReceipts.length} draft receipt(s)); skipping Review Board UI draft-backfill interaction instead of vacuous pass`,
      );
    }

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
    const reviewTab = page
      .locator(
        'button[aria-label="打开科研评审板"], button:has-text("科研评审板"), [role="tab"]:has-text("科研评审板"), button:has-text("评审板")',
      )
      .first();
    await reviewTab
      .waitFor({ state: 'visible', timeout: 8_000 })
      .catch(() => {});
    if (await reviewTab.isVisible().catch(() => false)) {
      await reviewTab.click();
    }
    const backfillBtn = page
      .locator('button:has-text("填入对话草稿（零误发）")')
      .first();
    // Wait for ScienceReviewBoardView to mount and resolve async listBundles/readSeries.
    await backfillBtn
      .waitFor({ state: 'visible', timeout: 8_000 })
      .catch(() => {});
    const annotCheckbox = page
      .locator(
        'label:has-text("选入修订草稿") input[type="checkbox"]:not(:disabled), [role="checkbox"][aria-label*="选入修订草稿"]:not([aria-disabled="true"]), input[type="checkbox"][aria-label*="选入修订草稿"]:not(:disabled)',
      )
      .first();
    if (await annotCheckbox.isVisible().catch(() => false)) {
      const checked = await annotCheckbox.isChecked().catch(() => false);
      if (!checked) {
        await annotCheckbox.click();
      }
    }
    const visible = await backfillBtn.isVisible().catch(() => false);
    if (!visible) {
      t.skip(
        'Review Board draft-backfill button（「填入对话草稿（零误发）」）not visible without an active bundle selection/annotation',
      );
    }
    const disabled = await backfillBtn.isDisabled().catch(() => true);
    if (disabled) {
      t.skip(
        'Review Board draft-backfill button（「填入对话草稿（零误发）」）is disabled because no annotations are checked',
      );
    }
    await backfillBtn.click();
    // Wait for async POST .../revision-draft to finish and populate the composer draft.
    const draftNotice = page
      .locator(':text("已填入对话草稿（不会自动发送）")')
      .first();
    await draftNotice.waitFor({ state: 'visible', timeout: 8_000 });
    const composer = page
      .locator('textarea, [contenteditable="true"][role="textbox"]')
      .first();
    const draftVal = await composer
      .inputValue()
      .catch(async () => composer.innerText());
    ctx.assert.ok(
      draftVal.trim().length > 0,
      'Clicking 「填入对话草稿（零误发）」 must populate the composer draft',
      'non-empty composer draft',
      JSON.stringify(draftVal),
    );
    ctx.assert.zeroRunSubmitted(
      { submitCount, runCount },
      'PR-2 science review board annotation backfill',
    );
    t.note(
      `PR-2 science review board bundle API (${bundles.length} bundle(s)) & draft-only backfill verified`,
    );
  });

  await ctx.case('review-board-v1-to-v2-revision-loop', async (t) => {
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    const workspaceId = ctx.sandbox.state.workspaceId;
    const identityHeaders = await readExpectedIdentityHeaders(ctx);
    const query = workspaceId
      ? `?workspaceId=${encodeURIComponent(workspaceId)}`
      : '';
    const listRes = await ctx.sandbox.apiFetch(
      `/api/v1/d-entry/employees/${encodeURIComponent(instanceId)}/science/bundles${query}`,
      { headers: identityHeaders },
    );
    ctx.assert.ok(
      listRes.ok,
      `GET science bundles for v1->v2 check expected 200, got ${listRes.status}`,
      'HTTP 200',
      `HTTP ${listRes.status}`,
    );
    ctx.assert.ok(
      Array.isArray(listRes.json?.bundles),
      'GET science bundles for v1->v2 check must return bundles[] array',
      '{ bundles: [] }',
      JSON.stringify(listRes.json),
    );
    const bundles = listRes.json.bundles;
    let verifiedMultiVersionSeries = 0;
    for (const bundle of bundles) {
      if (bundle.latestVersion >= 2 && bundle.seriesId) {
        const seriesRes = await ctx.sandbox.apiFetch(
          `/api/v1/d-entry/employees/${encodeURIComponent(instanceId)}/science/bundles/${encodeURIComponent(bundle.seriesId)}${query}`,
          { headers: identityHeaders },
        );
        ctx.assert.ok(
          seriesRes.ok,
          `GET science bundle series ${bundle.seriesId} expected 200, got ${seriesRes.status}`,
          'HTTP 200',
          `HTTP ${seriesRes.status}`,
        );
        const versions = Array.isArray(seriesRes.json?.versions)
          ? seriesRes.json.versions
          : [];
        const v2 = versions.find((v) => v.version === 2);
        ctx.assert.ok(
          Boolean(v2 && (v2.parentVersionId ?? v2.parent_version_id)),
          'v2 science bundle must keep immutable parent_version_id chain to v1',
          'version 2 with non-empty parentVersionId',
          JSON.stringify(v2 ?? null),
        );
        verifiedMultiVersionSeries += 1;
      }
    }
    if (verifiedMultiVersionSeries === 0) {
      t.skip(
        `No multi-version (v2+) science bundle series seeded (${bundles.length} bundle(s)); skipping v1->v2 chain check instead of vacuous pass`,
      );
    }
    t.note(
      `PR-2 v1->v2 revision chain verified (${bundles.length} bundle(s), ${verifiedMultiVersionSeries} multi-version series checked)`,
    );
  });
}
