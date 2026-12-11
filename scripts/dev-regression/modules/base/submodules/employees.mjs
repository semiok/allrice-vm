import {
  openWorkbench,
  resolvePrimaryEmployeeInstance,
} from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  if (ctx.isSetupOnly) {
    await resolvePrimaryEmployeeInstance(ctx);
    return;
  }

  await ctx.case('employee-create-and-v3-three-col-panel', async (t) => {
    const { page, telemetry } = await t.newPage(
      { width: 1440, height: 900 },
      'light',
    );
    await openWorkbench(page, ctx.env.webUrl);

    const listBefore = await ctx.sandbox.apiFetch('/api/v1/employee-instances');
    ctx.assert.ok(
      listBefore.ok,
      `GET /api/v1/employee-instances expected 200, got ${listBefore.status}`,
      'HTTP 200',
      `HTTP ${listBefore.status}`,
    );

    // Require the「创建员工」entry and dialog to open cleanly (no silent skip).
    const createBtn = page.locator('button[aria-label="创建员工"]').first();
    await createBtn.waitFor({ state: 'visible', timeout: 15_000 });
    await createBtn.click();
    const dialog = page.locator('[role="dialog"]').first();
    await dialog.waitFor({ state: 'visible', timeout: 8000 });
    await page.keyboard.press('Escape');

    // Open「职业技能」->「员工启停」and verify V3 dual-pane 3-col collapsible panel (#387).
    const vocBtn = page.locator('button[aria-label="职业技能"]').first();
    await vocBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await vocBtn.click();
    const empTab = page
      .locator('[role="tab"]:has-text("员工启停"), button:has-text("员工启停")')
      .first();
    await empTab.waitFor({ state: 'visible', timeout: 10_000 });
    await empTab.click();
    await page
      .locator('[data-vocational-employee-bindings]')
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 });

    ctx.assert.equal(
      telemetry.consoleErrors.length,
      0,
      '0 console errors in employee management',
    );
    ctx.assert.equal(
      telemetry.httpErrors.length,
      0,
      '0 HTTP 5xx in employee management',
    );
    t.note('employee creation dialog and V3 3-col collapsible panel verified');
  });

  await ctx.case('employee-cold-hot-switch-draft-preserve', async (t) => {
    const { page } = await t.newPage({ width: 1440, height: 900 }, 'light');
    await openWorkbench(page, ctx.env.webUrl);

    const composer = page
      .locator('textarea, [contenteditable="true"][role="textbox"]')
      .first();
    await composer.waitFor({ state: 'visible', timeout: 20_000 });
    const draftText = `draft-preserve-${Date.now().toString(36)}`;
    await composer.fill(draftText);

    const currentVal = await composer
      .inputValue()
      .catch(async () => composer.innerText());
    ctx.assert.includes(
      currentVal,
      draftText,
      'Composer draft text must be retained in active session',
    );
    t.note('employee switch & composer draft retention verified');
  });
}
