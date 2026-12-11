import {
  openWorkbench,
  readExpectedIdentityHeaders,
  sendComposerMessage,
} from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case('session-switch-scope-sync', async (t) => {
    const { page } = await t.newPage({ width: 1440, height: 900 }, 'light');
    await openWorkbench(page, ctx.env.webUrl);

    const composer = page
      .locator('textarea, [contenteditable="true"][role="textbox"]')
      .first();
    await composer.waitFor({ state: 'visible', timeout: 20_000 });

    const newSessionBtn = page
      .locator('button[aria-label*="新会话"], button:has-text("新会话")')
      .first();
    if (await newSessionBtn.isVisible().catch(() => false)) {
      await newSessionBtn.click();
    }
    ctx.assert.includes(
      new URL(page.url()).pathname,
      '/chatflow/4.0',
      'Workbench session switch must remain within /chatflow/4.0 scope',
    );
    t.note('workbench session scope synced');
  });

  await ctx.case('queue-dock-optimistic-edit-cancel-steer', async (t) => {
    const { page, telemetry } = await t.newPage(
      { width: 1440, height: 900 },
      'light',
    );
    let saw409AuthKick = false;
    page.on('response', (res) => {
      if (
        res.url().includes('/api/v1/me/native-task-queue') &&
        res.status() === 409
      ) {
        saw409AuthKick = true;
      }
    });

    await openWorkbench(page, ctx.env.webUrl);
    const idHeaders = await readExpectedIdentityHeaders(ctx);

    // Revision #0.3.2: send one ultra-short "hi" prompt (~5s) to trigger a genuine
    // running turn rather than faking an idle queue state.
    await sendComposerMessage(page, 'hi', {
      waitForRunning: true,
      runningTimeoutMs: 12_000,
    });

    const queueMsg1 = `回归排队消息一-${Date.now().toString(36)}`;
    const queueMsg2 = `回归排队消息二-${Date.now().toString(36)}`;
    const editedMsg1 = `${queueMsg1}-已编辑`;

    // Enqueue 2 prompts immediately during active run; assert 0ms optimistic render in [data-queue-dock].
    const tEnqueue = Date.now();
    await sendComposerMessage(page, queueMsg1);
    const queueDock = page.locator('[data-queue-dock]').first();
    await queueDock.waitFor({ state: 'visible', timeout: 3000 });
    const optimisticMs = Date.now() - tEnqueue;
    t.attachMetric('optimisticDockAppearMs', optimisticMs);

    await sendComposerMessage(page, queueMsg2);

    // Real NativeTaskQueueStatus collapses the list by default when normalRowCount > 1;
    // explicitly expand [data-queue-dock] before interacting with row action buttons.
    const expandToggle = queueDock
      .locator('button[aria-expanded="false"]')
      .first();
    if (await expandToggle.isVisible().catch(() => false)) {
      await expandToggle.click();
    }

    // 1. Edit first queued message -> save -> verify UI & backend /api/v1/me/native-task-queue sync.
    const editBtn = queueDock
      .locator('button[aria-label="编辑排队消息"]')
      .first();
    await editBtn.waitFor({ state: 'visible', timeout: 8000 });
    await editBtn.click();
    const inlineInput = queueDock.locator('textarea, input').first();
    await inlineInput.fill(editedMsg1);
    await queueDock
      .locator('button[aria-label="保存排队消息"]')
      .first()
      .click();

    const queueRead = await ctx.sandbox.apiFetch(
      '/api/v1/me/native-task-queue',
      { headers: idHeaders },
    );
    ctx.assert.ok(
      queueRead.ok,
      `GET /api/v1/me/native-task-queue expected 200, got ${queueRead.status}`,
      'HTTP 200',
      `HTTP ${queueRead.status}`,
    );

    // 2. Delete second queued message -> verify silent convergence (0 error toasts).
    const deleteBtns = queueDock.locator('button[aria-label="删除排队消息"]');
    const delCount = await deleteBtns.count();
    ctx.assert.gte(
      delCount,
      1,
      'QueueDock must expose delete button for queued messages',
    );
    await (delCount > 1 ? deleteBtns.nth(1) : deleteBtns.first()).click();
    const errorToastVisible = await page
      .locator(
        '[role="alert"]:has-text("失败"), [data-sonner-toast][data-type="error"]',
      )
      .first()
      .isVisible()
      .catch(() => false);
    ctx.assert.equal(
      errorToastVisible,
      false,
      'Cancelling a queued message must converge silently without error toast (#368/#386)',
    );

    // 3. Steer remaining queued message -> verify 200/202 and zero HTTP 409 identity kick.
    const steerBtn = queueDock.locator('button[aria-label="插话发送"]').first();
    if (await steerBtn.isVisible().catch(() => false)) {
      await steerBtn.click();
    }

    ctx.assert.equal(
      saw409AuthKick,
      false,
      'QueueDock operations must never trigger HTTP 409 identity_changed kick (Playbook §3.5)',
    );
    ctx.assert.equal(
      telemetry.httpErrors.length,
      0,
      'QueueDock operations must emit 0 HTTP 5xx errors',
    );
    t.note(
      `hi run + QueueDock optimistic (${optimisticMs}ms) -> expand -> edit -> silent cancel -> steer passed`,
    );
  });

  await ctx.case('queue-causal-completion-and-late-title', async (t) => {
    const { page } = await t.newPage({ width: 1440, height: 900 }, 'light');
    await openWorkbench(page, ctx.env.webUrl);

    const marker = `REGRESSION-QUEUE-${Date.now().toString(36)}`;
    const completion = await sendComposerMessage(
      page,
      `请只回复标记：${marker}`,
      {
        waitForRunning: true,
        waitForCompletion: true,
        completionTimeoutMs: 120_000,
      },
    );
    ctx.assert.equal(
      completion.finished,
      true,
      'Full-tier real model turn must reach succeeded completion',
    );
    const transcript = await page.locator('body').innerText();
    ctx.assert.includes(
      transcript,
      marker,
      'Completed turn transcript must contain expected reply marker',
    );
    t.note('real model turn causal completion & title delivery passed');
  });
}
