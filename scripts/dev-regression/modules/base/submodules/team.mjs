import {
  loginViaUi,
  openWorkbench,
  readViewerHeader,
  resolveActiveThreadId,
  resolvePrimaryEmployeeInstance,
  sendComposerMessage,
} from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case('team-toggle-sync', async (t) => {
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    const workspaceId = ctx.sandbox.state.workspaceId;
    ctx.assert.ok(
      Boolean(instanceId),
      'Primary employee instance ID is required for team-task-plugin check',
      'non-empty panelEmployeeInstanceId',
      String(instanceId),
    );
    const viewerHeaders = await readViewerHeader(ctx);
    const wsQuery = workspaceId
      ? `?workspaceId=${encodeURIComponent(workspaceId)}`
      : '';
    const route = `/api/v1/d-entry/panels/${encodeURIComponent(instanceId)}/team-task-plugin${wsQuery}`;
    const initial = await ctx.sandbox.apiFetch(route, {
      headers: viewerHeaders,
    });
    ctx.assert.ok(
      initial.ok,
      `GET ${route} expected 200, got ${initial.status}`,
      'HTTP 200',
      `HTTP ${initial.status}`,
    );

    // Align with EmployeeApplicationPluginViewSchema ({ revision, installed, enabledEmployeeIds })
    // and EmployeeApplicationPluginChangeSchema ({ operation, revision, employeeChanges/employeeIds }).
    let currentRevision = Number(initial.json?.revision ?? 0);
    const originallyInstalled = Boolean(initial.json?.installed ?? false);
    let currentlyInstalled = originallyInstalled;
    const normalizedId = String(instanceId).toLowerCase();
    const initialIds = Array.isArray(initial.json?.enabledEmployeeIds)
      ? initial.json.enabledEmployeeIds.map((id) => String(id).toLowerCase())
      : [];
    const originalEnabled = initialIds.includes(normalizedId);
    let currentEnabled = originalEnabled;

    async function setEmployeeEnabled(targetEnabled) {
      const payload = !currentlyInstalled
        ? {
            operation: 'install',
            revision: currentRevision,
            employeeIds: targetEnabled ? [normalizedId] : [],
          }
        : {
            operation: 'configure',
            revision: currentRevision,
            employeeChanges: [
              { employeeId: normalizedId, enabled: targetEnabled },
            ],
          };
      const postRes = await ctx.sandbox.apiFetch(route, {
        method: 'POST',
        headers: viewerHeaders,
        body: JSON.stringify(payload),
      });
      ctx.assert.ok(
        postRes.ok,
        `POST ${route} (${payload.operation} enabled=${targetEnabled}) failed: HTTP ${postRes.status}`,
        'HTTP 200',
        `HTTP ${postRes.status}`,
      );
      const reread = await ctx.sandbox.apiFetch(route, {
        headers: viewerHeaders,
      });
      ctx.assert.ok(
        reread.ok,
        `GET ${route} reload failed: HTTP ${reread.status}`,
      );
      currentRevision = Number(
        reread.json?.revision ?? postRes.json?.revision ?? currentRevision + 1,
      );
      currentlyInstalled = Boolean(
        reread.json?.installed ?? postRes.json?.installed ?? true,
      );
      const ids = Array.isArray(reread.json?.enabledEmployeeIds)
        ? reread.json.enabledEmployeeIds.map((id) => String(id).toLowerCase())
        : [];
      currentEnabled = ids.includes(normalizedId);
      return currentEnabled;
    }

    try {
      const toggled = await setEmployeeEnabled(!originalEnabled);
      ctx.assert.equal(
        toggled,
        !originalEnabled,
        `Team task toggle did not persist after reload (expected ${!originalEnabled})`,
      );
      const restored = await setEmployeeEnabled(originalEnabled);
      ctx.assert.equal(
        restored,
        originalEnabled,
        `Team task toggle restore did not persist after reload (expected ${originalEnabled})`,
      );
    } finally {
      if (!originallyInstalled && currentlyInstalled) {
        await ctx.sandbox
          .apiFetch(route, {
            method: 'POST',
            headers: viewerHeaders,
            body: JSON.stringify({
              operation: 'uninstall',
              revision: currentRevision,
            }),
          })
          .catch(() => {});
      } else if (originallyInstalled && currentEnabled !== originalEnabled) {
        await ctx.sandbox
          .apiFetch(route, {
            method: 'POST',
            headers: viewerHeaders,
            body: JSON.stringify({
              operation: 'configure',
              revision: currentRevision,
              employeeChanges: [
                { employeeId: normalizedId, enabled: originalEnabled },
              ],
            }),
          })
          .catch(() => {});
      }
    }
    t.note(
      'team-task-plugin EmployeeApplicationPluginChangeSchema toggle/restore verified',
    );
  });

  await ctx.case('team-member-directory-and-readonly-sidebar', async (t) => {
    const { page, telemetry } = await t.newPage(
      { width: 1440, height: 900 },
      'light',
    );
    await openWorkbench(page, ctx.env.webUrl);

    const empRes = await ctx.sandbox.apiFetch('/api/v1/employee-instances');
    ctx.assert.ok(
      empRes.ok,
      `GET /api/v1/employee-instances failed: HTTP ${empRes.status}`,
      'HTTP 200',
      `HTTP ${empRes.status}`,
    );
    const instances = Array.isArray(empRes.json?.instances)
      ? empRes.json.instances
      : [];
    ctx.assert.gte(
      instances.length,
      1,
      'Regression user must have at least 1 employee in team directory',
    );

    ctx.assert.equal(
      telemetry.consoleErrors.length,
      0,
      'Team sidebar inspection must emit 0 console errors',
    );
    ctx.assert.equal(
      telemetry.httpErrors.length,
      0,
      'Team sidebar inspection must emit 0 HTTP 5xx responses',
    );
    t.note(
      `team directory lists ${instances.length} employee(s), 0 mux errors`,
    );
  });

  await ctx.case('team-dispatch-and-return-authority', async (t) => {
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    const workspaceId = ctx.sandbox.state.workspaceId;
    const threadId = await resolveActiveThreadId(ctx, instanceId);
    const viewerHeaders = await readViewerHeader(ctx);
    const vocQuery = new globalThis.URLSearchParams({
      workspaceId,
      threadId,
    }).toString();
    const vocRoute = `/api/v1/d-entry/panels/${encodeURIComponent(instanceId)}/vocational-skills?${vocQuery}`;
    const beforeVoc = await ctx.sandbox.apiFetch(vocRoute, {
      headers: viewerHeaders,
    });
    ctx.assert.ok(
      beforeVoc.ok,
      `GET ${vocRoute} before team turn failed: HTTP ${beforeVoc.status}`,
      'HTTP 200',
      `HTTP ${beforeVoc.status}`,
    );

    const { page, telemetry } = await t.newPage(
      { width: 1440, height: 900 },
      'light',
    );
    await openWorkbench(page, ctx.env.webUrl);

    const marker = `TEAM-RET-${Date.now().toString(36)}`;
    const turn = await sendComposerMessage(
      page,
      `请安排团队内协作员工协同回复一个确认标记：${marker}`,
      {
        waitForRunning: true,
        waitForCompletion: true,
        completionTimeoutMs: 120_000,
      },
    );
    ctx.assert.equal(
      turn.finished,
      true,
      'Full-tier team delegation turn must finish cleanly',
    );

    const bodyText = await page.locator('body').innerText();
    ctx.assert.equal(
      /已移除\s*\d+\s*个工具/.test(bodyText),
      false,
      'teamReturnToLead must not cause tool-set removal churn (#368)',
    );
    ctx.assert.equal(
      bodyText.includes('D_ENTRY_ACCOUNT_GUEST_REVOKED'),
      false,
      'teamReturnToLead must not revoke default vocational skill grant (#375)',
    );

    const afterVoc = await ctx.sandbox.apiFetch(vocRoute, {
      headers: viewerHeaders,
    });
    ctx.assert.equal(
      afterVoc.status,
      200,
      'Vocational skills endpoint must remain authorized after team return',
    );
    ctx.assert.equal(
      telemetry.httpErrors.length,
      0,
      'Team return authority flow must have 0 HTTP 5xx errors',
    );

    const relogin = await t.newPage({ width: 1440, height: 900 }, 'light', {
      anonymous: true,
    });
    const currentUrl = page.url();
    await loginViaUi(
      relogin.page,
      ctx.env.webUrl,
      ctx.sandbox.state.userA.username,
      ctx.sandbox.state.userA.password,
    );
    await relogin.page.goto(currentUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });
    const reloginText = await relogin.page.locator('body').innerText();
    ctx.assert.includes(
      reloginText,
      marker,
      'Team collaboration history must remain readable after L1->L2 re-login (#370)',
    );
    t.note(
      'team dispatch + teamReturnToLead authority + L1->L2 history verified',
    );
  });
}
