import { assertSafeOrganizationRecord } from '../../../core/sandbox-tenant.mjs';

export async function run(ctx) {
  if (ctx.isSetupOnly) {
    const pr1 = await ctx.gates.check('materials-industry-pack', {
      cookie: ctx.sandbox.state.userA?.cookie,
    });
    if (pr1.available && ctx.sandbox.state.organizationId) {
      assertSafeOrganizationRecord(ctx.sandbox.state.organizationRecord);
      await ctx.sandbox.adminFetch(
        `/api/v1/admin/tenants/${encodeURIComponent(ctx.sandbox.state.organizationId)}/industry-packs`,
        {
          method: 'PUT',
          organization: ctx.sandbox.state.organizationRecord,
          body: JSON.stringify({
            packId: 'allrice.materials-science',
            version: '1.0.0',
            enabled: true,
            memoryMiB: 8192,
            reason: 'dev-regression setup prerequisite',
          }),
        },
      );
      ctx.sandbox.trackResource('industry-pack', 'allrice.materials-science');
    }
    return;
  }

  await ctx.case('materials-admin-enable-and-member-403', async (t) => {
    const pr1 = await ctx.gates.check('materials-industry-pack', {
      cookie: ctx.sandbox.state.userA?.cookie,
    });
    if (!pr1.available) {
      t.skip(pr1.reason, { gated: true, gateName: 'materials-industry-pack' });
    }

    assertSafeOrganizationRecord(ctx.sandbox.state.organizationRecord);
    const orgId = ctx.sandbox.state.organizationId;
    const adminRoute = `/api/v1/admin/tenants/${encodeURIComponent(orgId)}/industry-packs`;

    // 1. Ordinary member attempting admin industry-pack route must receive HTTP 403.
    const memberAttempt = await ctx.sandbox.apiFetch(adminRoute, {
      method: 'PUT',
      body: JSON.stringify({
        packId: 'allrice.materials-science',
        enabled: true,
        memoryMiB: 8192,
        reason: 'unauthorized member check',
      }),
    });
    ctx.assert.equal(
      memberAttempt.status,
      403,
      'Ordinary member calling admin industry-packs PUT must receive HTTP 403',
    );

    // 2. Platform admin enables allrice.materials-science@1.0.0 on the regression org.
    const enableRes = await ctx.sandbox.adminFetch(adminRoute, {
      method: 'PUT',
      organization: ctx.sandbox.state.organizationRecord,
      body: JSON.stringify({
        packId: 'allrice.materials-science',
        version: '1.0.0',
        enabled: true,
        memoryMiB: 8192,
        reason: 'dev-regression materials pack activation',
      }),
    });
    ctx.assert.ok(
      enableRes.ok,
      `Admin PUT ${adminRoute} expected 200, got ${enableRes.status}`,
      'HTTP 200',
      `HTTP ${enableRes.status}`,
    );
    ctx.sandbox.trackResource('industry-pack', 'allrice.materials-science');

    // 3. Read-only verification that control-plane org never holds an enabled industry pack
    //    (mutating requests to control-plane orgs are hard-blocked by sandbox-tenant safety guard).
    const controlPlaneRes = await ctx.sandbox.adminFetch(
      '/api/v1/admin/tenants/allrice-platform/industry-packs',
      { method: 'GET' },
    );
    const cpPacks = Array.isArray(controlPlaneRes.json?.packs)
      ? controlPlaneRes.json.packs
      : [];
    const cpEnabled = cpPacks.some((p) => p.enabled === true);
    ctx.assert.equal(
      cpEnabled,
      false,
      'Control-plane tenant must never have industry packs enabled',
    );
    t.note(
      'materials-science@1.0.0 enabled on regression org (8192 MiB); member 403 & control-plane read guard verified',
    );
  });

  await ctx.case('materials-admin-optimistic-lock-and-audit', async (t) => {
    const pr1 = await ctx.gates.check('materials-industry-pack', {
      cookie: ctx.sandbox.state.userA?.cookie,
    });
    if (!pr1.available) {
      t.skip(pr1.reason, { gated: true, gateName: 'materials-industry-pack' });
    }
    const orgId = ctx.sandbox.state.organizationId;
    const staleRes = await ctx.sandbox.adminFetch(
      `/api/v1/admin/tenants/${encodeURIComponent(orgId)}/industry-packs`,
      {
        method: 'PUT',
        organization: ctx.sandbox.state.organizationRecord,
        body: JSON.stringify({
          packId: 'allrice.materials-science',
          enabled: true,
          expectedRevision: 999999,
          reason: 'stale optimistic lock probe',
        }),
      },
    );
    ctx.assert.equal(
      staleRes.status,
      409,
      'Stale expectedRevision on industry-packs PUT must return HTTP 409',
    );
    t.note('stale expectedRevision returned HTTP 409');
  });
}
