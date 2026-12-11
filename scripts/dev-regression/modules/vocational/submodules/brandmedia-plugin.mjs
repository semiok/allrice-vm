import {
  openWorkbench,
  readViewerHeader,
  resolveActiveThreadId,
  resolvePrimaryEmployeeInstance,
  sendComposerMessage,
} from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case('brandmedia-workspace-and-official-catalog', async (t) => {
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    const workspaceId = ctx.sandbox.state.workspaceId;
    ctx.assert.ok(
      Boolean(instanceId),
      'Primary employee instance ID required for BrandMedia plugin check',
      'non-empty panelEmployeeInstanceId',
      String(instanceId),
    );

    const threadId = await resolveActiveThreadId(ctx, instanceId);
    const viewerHeaders = await readViewerHeader(ctx);
    const bmQuery = new globalThis.URLSearchParams({
      workspaceId,
      threadId,
      view: 'topics',
    }).toString();
    const ctxRes = await ctx.sandbox.apiFetch(
      `/api/v1/d-entry/panels/${encodeURIComponent(instanceId)}/brand-media?${bmQuery}`,
      { headers: viewerHeaders },
    );
    ctx.assert.ok(
      ctxRes.ok || ctxRes.status === 403,
      `BrandMedia panel route returned unexpected HTTP ${ctxRes.status}`,
      'HTTP 200 or 403',
      `HTTP ${ctxRes.status}`,
    );

    const vocQuery = new globalThis.URLSearchParams({
      workspaceId,
      threadId,
    }).toString();
    const skillsRes = await ctx.sandbox.apiFetch(
      `/api/v1/d-entry/panels/${encodeURIComponent(instanceId)}/vocational-skills?${vocQuery}`,
      { headers: viewerHeaders },
    );
    ctx.assert.equal(
      skillsRes.status,
      200,
      'GET vocational-skills catalog must return 200',
    );

    const { page, telemetry } = await t.newPage(
      { width: 1440, height: 900 },
      'light',
    );
    let brokenIcons = 0;
    page.on('response', (res) => {
      if (
        res.status() === 404 &&
        /\.(?:svg|png|webp|ico)(?:\?|$)/i.test(res.url())
      ) {
        brokenIcons += 1;
      }
    });
    await openWorkbench(page, ctx.env.webUrl);
    const vocBtn = page.locator('button[aria-label="职业技能"]').first();
    await vocBtn.waitFor({ state: 'visible', timeout: 15_000 });
    await vocBtn.click();
    await page
      .locator('[data-allrice-vocational-catalog]')
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 });

    ctx.assert.equal(
      brokenIcons,
      0,
      'Official vocational skill catalog must have 0 broken/404 icon assets',
    );
    ctx.assert.equal(
      telemetry.httpErrors.length,
      0,
      'BrandMedia & official catalog must produce 0 HTTP 5xx errors',
    );
    t.note(
      'BrandMedia workspace & official skills catalog verified (0 broken icons)',
    );
  });

  await ctx.case('official-skill-end-to-end-deliverable', async (t) => {
    const { page } = await t.newPage({ width: 1440, height: 900 }, 'light');
    await openWorkbench(page, ctx.env.webUrl);
    const marker = `DOCX-REG-${Date.now().toString(36)}`;
    const turn = await sendComposerMessage(
      page,
      `请生成一份 Word 文档，标题《${marker}》，正文一句回归测试确认语，提供下载。`,
      {
        waitForRunning: true,
        waitForCompletion: true,
        completionTimeoutMs: 240_000,
      },
    );
    ctx.assert.equal(
      turn.finished,
      true,
      'Official skill deliverable turn must complete',
    );
    const bodyText = await page.locator('body').innerText();
    ctx.assert.match(
      bodyText,
      /\.docx/i,
      'Official skill deliverable reply must include a .docx download artifact',
    );
    t.note(`official skill .docx deliverable verified (${marker})`);
  });
}
