import {
  createSamplePdfBuffer,
  createSamplePngBuffer,
  openWorkbench,
  readViewerHeader,
  resolveActiveThreadId,
  resolvePrimaryEmployeeInstance,
  sendComposerMessage,
  uploadWorkbenchFixture,
} from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case('upload-image-and-doc-quotable', async (t) => {
    const workspaceId = ctx.sandbox.state.workspaceId;
    const tag = Date.now().toString(36);
    const uploaded = [];

    for (const item of [
      {
        fileName: `regression-brand-${tag}.png`,
        mediaType: 'image/png',
        bytes: createSamplePngBuffer(),
      },
      {
        fileName: `regression-guide-${tag}.pdf`,
        mediaType: 'application/pdf',
        bytes: createSamplePdfBuffer('BrandMedia Regression Material'),
      },
    ]) {
      const result = await uploadWorkbenchFixture(ctx, item);
      uploaded.push(result);
    }

    // Verify both uploaded PNG image and PDF document appear in quotableFileIds (#384).
    const catalogRes = await ctx.sandbox.apiFetch(
      `/api/v1/workbench/files?workspaceId=${encodeURIComponent(workspaceId)}`,
    );
    ctx.assert.equal(
      catalogRes.status,
      200,
      'GET /api/v1/workbench/files catalog must return 200',
    );
    const quotableIds = Array.isArray(catalogRes.json?.quotableFileIds)
      ? catalogRes.json.quotableFileIds
      : [];
    for (const item of uploaded) {
      ctx.assert.ok(
        quotableIds.includes(item.objectId),
        `${item.fileName} (${item.objectId}) must be included in quotableFileIds (#384)`,
        `quotableFileIds includes ${item.objectId}`,
        JSON.stringify(quotableIds),
      );
    }

    ctx.shared.uploadedFiles = uploaded;
    t.note(
      `uploaded ${uploaded.length} quotable assets (PNG + PDF) verified in quotableFileIds`,
    );
  });

  await ctx.case('mention-enterprise-materials-chips', async (t) => {
    const { page } = await t.newPage({ width: 1440, height: 900 }, 'light');
    await openWorkbench(page, ctx.env.webUrl);

    const composer = page
      .locator('textarea, [contenteditable="true"][role="textbox"]')
      .first();
    await composer.waitFor({ state: 'visible', timeout: 20_000 });
    await composer.click();
    await page.keyboard.type('@');

    const menu = page
      .locator('[role="listbox"], [role="menu"], [data-mention-menu]')
      .first();
    await menu.waitFor({ state: 'visible', timeout: 8000 });
    const menuText = await menu.innerText();
    ctx.assert.includes(
      menuText,
      '企业资料',
      '@ mention menu must expose「企业资料」entry',
    );
    t.note('@企业资料 mention directory opened cleanly');
  });

  await ctx.case('brandmedia-export-deliverable-entry', async (t) => {
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    const workspaceId = ctx.sandbox.state.workspaceId;
    ctx.assert.ok(
      Boolean(instanceId),
      'Primary employee instance ID is required for BrandMedia workspace check',
      'non-empty panelEmployeeInstanceId',
      String(instanceId),
    );
    const threadId = await resolveActiveThreadId(ctx, instanceId);
    const viewerHeaders = await readViewerHeader(ctx);
    const query = new globalThis.URLSearchParams({
      workspaceId,
      threadId,
      view: 'topics',
    }).toString();
    const ctxRes = await ctx.sandbox.apiFetch(
      `/api/v1/d-entry/panels/${encodeURIComponent(instanceId)}/brand-media?${query}`,
      { headers: viewerHeaders },
    );
    ctx.assert.ok(
      ctxRes.ok || ctxRes.status === 403,
      `BrandMedia panel route expected 200 or 403 (if module unassigned), got HTTP ${ctxRes.status}`,
      'HTTP 200 or 403',
      `HTTP ${ctxRes.status}`,
    );
    t.note(`BrandMedia panel endpoint HTTP ${ctxRes.status}`);
  });

  await ctx.case('guest-read-quoted-assets-turn', async (t) => {
    const { page } = await t.newPage({ width: 1440, height: 900 }, 'light');
    await openWorkbench(page, ctx.env.webUrl);
    const completion = await sendComposerMessage(
      page,
      '请确认当前工作区已上传的测试资料文件名并用一句话回复。',
      {
        waitForRunning: true,
        waitForCompletion: true,
        completionTimeoutMs: 120_000,
      },
    );
    ctx.assert.equal(
      completion.finished,
      true,
      'Full-tier quoted asset turn must complete',
    );
    t.note('Guest asset-reference turn completed');
  });
}
