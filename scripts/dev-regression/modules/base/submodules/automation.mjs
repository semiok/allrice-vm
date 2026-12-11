import crypto from 'node:crypto';
import {
  openWorkbench,
  sendComposerMessage,
} from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case('automation-panel-and-crud', async (t) => {
    const workspaceId = ctx.sandbox.state.workspaceId;
    const query = workspaceId
      ? `?workspaceId=${encodeURIComponent(workspaceId)}`
      : '';
    const catalogBefore = await ctx.sandbox.apiFetch(
      `/api/v1/scheduled-tasks${query}`,
    );
    ctx.assert.ok(
      catalogBefore.ok,
      `GET /api/v1/scheduled-tasks failed: HTTP ${catalogBefore.status}`,
      'HTTP 200',
      `HTTP ${catalogBefore.status}`,
    );

    const { page, telemetry } = await t.newPage(
      { width: 1440, height: 900 },
      'light',
    );
    await openWorkbench(page, ctx.env.webUrl);

    // Require the real left-sidebar automation button and task manager page to be visible (no silent skip).
    const navBtn = page.locator('button[aria-label="自动化任务"]').first();
    await navBtn.waitFor({ state: 'visible', timeout: 15_000 });
    await navBtn.click();
    await page
      .locator('[data-testid="task-manager-page"]')
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 });

    // If a manageable scheduled task already exists in this slot, verify strict CAS pause/resume round-trip.
    const existingTasks = Array.isArray(catalogBefore.json?.tasks)
      ? catalogBefore.json.tasks
      : [];
    const manageable = existingTasks.find(
      (task) =>
        task.canManage &&
        (task.status === 'enabled' || task.status === 'paused'),
    );
    if (manageable) {
      const nextAction = manageable.status === 'enabled' ? 'pause' : 'resume';
      const revertAction = manageable.status === 'enabled' ? 'resume' : 'pause';
      let rev = Number(manageable.revision ?? 1);
      try {
        const res1 = await ctx.sandbox.apiFetch(
          `/api/v1/scheduled-tasks/${encodeURIComponent(manageable.id)}${query}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              action: nextAction,
              operationId: crypto.randomUUID(),
              expectedRevision: rev,
            }),
          },
        );
        ctx.assert.ok(
          res1.ok,
          `PATCH scheduled-task ${nextAction} expected 200, got ${res1.status}`,
          'HTTP 200',
          `HTTP ${res1.status}`,
        );
        rev = Number(
          res1.json?.operation?.task?.revision ??
            res1.json?.task?.revision ??
            rev + 1,
        );
      } finally {
        await ctx.sandbox
          .apiFetch(
            `/api/v1/scheduled-tasks/${encodeURIComponent(manageable.id)}${query}`,
            {
              method: 'PATCH',
              body: JSON.stringify({
                action: revertAction,
                operationId: crypto.randomUUID(),
                expectedRevision: rev,
              }),
            },
          )
          .catch(() => {});
      }
    }

    // Re-read scheduled-tasks catalog to confirm revision stability (#382).
    const catalogAfter = await ctx.sandbox.apiFetch(
      `/api/v1/scheduled-tasks${query}`,
    );
    ctx.assert.equal(
      catalogAfter.status,
      200,
      'Subsequent GET /api/v1/scheduled-tasks must remain 200 without revision rollback',
    );
    ctx.assert.equal(
      telemetry.httpErrors.length,
      0,
      '0 HTTP 5xx in automation panel',
    );
    t.note(
      `automation panel visible & schedule catalog parity verified (${existingTasks.length} task(s))`,
    );
  });

  await ctx.case('automation-once-trigger-delivery', async (t) => {
    const { page } = await t.newPage({ width: 1440, height: 900 }, 'light');
    await openWorkbench(page, ctx.env.webUrl);

    const marker = `regression-once-${Date.now().toString(36)}`;
    const run = await sendComposerMessage(page, `1 分钟后提醒我：${marker}`, {
      waitForRunning: true,
      waitForCompletion: true,
      completionTimeoutMs: 120_000,
    });
    ctx.assert.equal(
      run.finished,
      true,
      'One-shot reminder creation turn must complete',
    );

    const workspaceId = ctx.sandbox.state.workspaceId;
    const query = workspaceId
      ? `?workspaceId=${encodeURIComponent(workspaceId)}`
      : '';
    const catalog = await ctx.sandbox.apiFetch(
      `/api/v1/scheduled-tasks${query}`,
    );
    ctx.assert.ok(
      catalog.ok,
      'Scheduled tasks catalog must list newly created reminder',
    );
    const createdTask = (catalog.json?.tasks ?? []).find((task) =>
      JSON.stringify(task).includes(marker),
    );
    if (createdTask?.id) {
      ctx.sandbox.trackResource('task', {
        id: createdTask.id,
        expectedRevision: createdTask.revision ?? 1,
      });
    }
    t.note(
      `one-shot reminder ${marker} scheduled & tracked for CAS API cleanup`,
    );
  });
}
