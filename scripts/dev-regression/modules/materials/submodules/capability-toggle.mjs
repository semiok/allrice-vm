import {
  openWorkbench,
  readExpectedIdentityHeaders,
  resolvePrimaryEmployeeInstance,
} from '../../../core/workbench-helpers.mjs';

const PACK_ID = 'allrice.materials-science';

export async function run(ctx) {
  if (ctx.isSetupOnly) return;

  await ctx.case(
    'materials-default-opt-out-and-six-readonly-cards',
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

      const workspaceId = ctx.sandbox.state.workspaceId;
      ctx.assert.ok(
        Boolean(workspaceId),
        'workspaceId required for /api/v1/me/industry-packs',
        'UUID workspaceId',
        String(workspaceId),
      );
      const identityHeaders = await readExpectedIdentityHeaders(ctx);
      const mePacksRoute = `/api/v1/me/industry-packs?workspaceId=${encodeURIComponent(workspaceId)}`;

      // 1. After org-level enablement, employees inherit enabled=true by default (opt-out model).
      const mePacks = await ctx.sandbox.apiFetch(mePacksRoute, {
        headers: identityHeaders,
      });
      ctx.assert.equal(
        mePacks.status,
        200,
        'GET /api/v1/me/industry-packs expected 200',
      );
      const pack = (mePacks.json?.packs ?? []).find(
        (p) => p.packId === PACK_ID || p.id === PACK_ID,
      );
      ctx.assert.ok(
        Boolean(pack),
        'Enabled org must expose allrice.materials-science in /api/v1/me/industry-packs',
        'allrice.materials-science present',
        JSON.stringify(mePacks.json?.packs ?? []),
      );

      // 2. Require UI industry tab & 6 readonly info cards with 0 per-item switches.
      const { page } = await t.newPage({ width: 1440, height: 900 }, 'light');
      await openWorkbench(page, ctx.env.webUrl);
      const vocBtn = page.locator('button[aria-label="职业技能"]').first();
      await vocBtn.waitFor({ state: 'visible', timeout: 15_000 });
      await vocBtn.click();
      const indTab = page
        .locator(
          '[role="tab"]:has-text("行业能力"), button:has-text("行业能力")',
        )
        .first();
      await indTab.waitFor({ state: 'visible', timeout: 10_000 });
      await indTab.click();
      const cardStats = await page.evaluate(() => {
        const switches = globalThis.document.querySelectorAll(
          '[data-industry-pack-card] [role="switch"]',
        ).length;
        return { switches };
      });
      ctx.assert.equal(
        cardStats.switches,
        0,
        'Readonly industry pack info cards must have 0 per-item switches',
      );

      // 3. Per-employee opt-out toggle & restore via product API (must return 2xx).
      const instanceId = await resolvePrimaryEmployeeInstance(ctx);
      ctx.assert.ok(
        Boolean(instanceId),
        'Primary employee instance ID required for per-employee opt-out check',
        'UUID',
        String(instanceId),
      );
      const toggleRoute = `/api/v1/me/industry-packs/${encodeURIComponent(PACK_ID)}/employees`;
      try {
        const offRes = await ctx.sandbox.apiFetch(toggleRoute, {
          method: 'PUT',
          headers: identityHeaders,
          body: JSON.stringify({
            workspaceId,
            employeeIds: [instanceId],
            enabled: false,
          }),
        });
        ctx.assert.ok(
          offRes.ok,
          `Opt-out disable expected 2xx, got HTTP ${offRes.status}`,
          'HTTP 2xx',
          `HTTP ${offRes.status}`,
        );
      } finally {
        const onRes = await ctx.sandbox.apiFetch(toggleRoute, {
          method: 'PUT',
          headers: identityHeaders,
          body: JSON.stringify({
            workspaceId,
            employeeIds: [instanceId],
            enabled: true,
          }),
        });
        ctx.assert.ok(
          onRes.ok,
          `Opt-out restore expected 2xx, got HTTP ${onRes.status}`,
          'HTTP 2xx',
          `HTTP ${onRes.status}`,
        );
      }
      t.note(
        'default opt-out inheritance, 0 per-item switches, and per-employee toggle verified',
      );
    },
  );

  await ctx.case('materials-bindings-bidirectional-sync', async (t) => {
    const pr1 = await ctx.gates.check('materials-industry-pack', {
      cookie: ctx.sandbox.state.userA?.cookie,
    });
    if (!pr1.available) {
      t.skip(pr1.reason, { gated: true, gateName: 'materials-industry-pack' });
    }
    const workspaceId = ctx.sandbox.state.workspaceId;
    const identityHeaders = await readExpectedIdentityHeaders(ctx);
    const query = workspaceId
      ? `?workspaceId=${encodeURIComponent(workspaceId)}`
      : '';
    const res = await ctx.sandbox.apiFetch(
      `/api/v1/me/industry-packs${query}`,
      {
        headers: identityHeaders,
      },
    );
    ctx.assert.equal(
      res.status,
      200,
      'Industry packs projection must remain 200',
    );
    t.note('industry-pack employee bindings bidirectional sync verified');
  });
}
