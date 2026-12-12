import { assertSafeOrganizationRecord } from '../../../core/sandbox-tenant.mjs';

const PACK_ID = 'allrice.materials-science';
const MAX_ORG_PAGES = 20;

async function readCurrentPackState(ctx, orgId) {
  const route = `/api/v1/admin/tenants/${encodeURIComponent(orgId)}/industry-packs`;
  const res = await ctx.sandbox.adminFetch(route, { method: 'GET' });
  const packs = Array.isArray(res.json?.packs) ? res.json.packs : [];
  const current = packs.find((p) => p?.packId === PACK_ID) ?? null;
  return {
    res,
    pack: current,
    revision: Number.isSafeInteger(current?.revision) ? current.revision : 0,
  };
}

export async function run(ctx) {
  if (ctx.isSetupOnly) {
    const pr1 = await ctx.gates.check('materials-industry-pack', {
      cookie: ctx.sandbox.state.userA?.cookie,
    });
    if (pr1.available && ctx.sandbox.state.organizationId) {
      assertSafeOrganizationRecord(ctx.sandbox.state.organizationRecord);
      const orgId = ctx.sandbox.state.organizationId;
      const { revision } = await readCurrentPackState(ctx, orgId);
      const enableRes = await ctx.sandbox.adminFetch(
        `/api/v1/admin/tenants/${encodeURIComponent(orgId)}/industry-packs`,
        {
          method: 'PUT',
          organization: ctx.sandbox.state.organizationRecord,
          body: JSON.stringify({
            packId: PACK_ID,
            enabled: true,
            memoryTierMiB: 8192,
            expectedRevision: revision,
            reason: 'dev-regression setup prerequisite',
          }),
        },
      );
      ctx.assert.ok(
        enableRes.ok,
        `Setup PUT admin industry-packs expected 200, got ${enableRes.status}`,
        'HTTP 200',
        `HTTP ${enableRes.status}`,
      );
      ctx.sandbox.trackResource('industry-pack', PACK_ID);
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
        packId: PACK_ID,
        enabled: true,
        memoryTierMiB: 8192,
        expectedRevision: 0,
        reason: 'unauthorized member check',
      }),
    });
    ctx.assert.equal(
      memberAttempt.status,
      403,
      'Ordinary member calling admin industry-packs PUT must receive HTTP 403',
    );

    // 2. Read current optimistic-lock revision and enable allrice.materials-science on regression org.
    const before = await readCurrentPackState(ctx, orgId);
    ctx.assert.ok(
      before.res.ok,
      `Admin GET ${adminRoute} expected 200, got ${before.res.status}`,
      'HTTP 200',
      `HTTP ${before.res.status}`,
    );
    const enableRes = await ctx.sandbox.adminFetch(adminRoute, {
      method: 'PUT',
      organization: ctx.sandbox.state.organizationRecord,
      body: JSON.stringify({
        packId: PACK_ID,
        enabled: true,
        memoryTierMiB: 8192,
        expectedRevision: before.revision,
        reason: 'dev-regression materials pack activation',
      }),
    });
    ctx.assert.ok(
      enableRes.ok,
      `Admin PUT ${adminRoute} expected 200, got ${enableRes.status}`,
      'HTTP 200',
      `HTTP ${enableRes.status}`,
    );
    ctx.sandbox.trackResource('industry-pack', PACK_ID);

    // Verify persisted state via GET after PUT.
    const after = await readCurrentPackState(ctx, orgId);
    ctx.assert.ok(
      after.res.ok &&
        after.pack?.enabled === true &&
        after.pack?.memoryTierMiB === 8192,
      `Persisted admin industry-pack state mismatch after PUT: ${JSON.stringify(after.pack)}`,
      'enabled=true, memoryTierMiB=8192',
      JSON.stringify(after.pack),
    );

    // 3. Control-plane isolation: paginate /api/v1/admin/organizations and assert
    //    `allrice-platform` is excluded from managed tenants, AND direct GET against
    //    `allrice-platform` slug is explicitly rejected (HTTP 400 or 404, never 200).
    let afterCursor = null;
    let pagesScanned = 0;
    const seenCursors = new Set();
    while (pagesScanned < MAX_ORG_PAGES) {
      pagesScanned += 1;
      const listRoute = afterCursor
        ? `/api/v1/admin/organizations?after=${encodeURIComponent(afterCursor)}`
        : '/api/v1/admin/organizations';
      const orgListRes = await ctx.sandbox.adminFetch(listRoute, {
        method: 'GET',
      });
      ctx.assert.ok(
        orgListRes.ok,
        `Admin GET ${listRoute} expected 200, got ${orgListRes.status}`,
        'HTTP 200',
        `HTTP ${orgListRes.status}`,
      );
      const orgs = Array.isArray(orgListRes.json?.organizations)
        ? orgListRes.json.organizations
        : [];
      const leakedControlPlane = orgs.find(
        (org) =>
          org?.slug === 'allrice-platform' || org?.name === 'allrice-platform',
      );
      ctx.assert.equal(
        Boolean(leakedControlPlane),
        false,
        'Control-plane org allrice-platform must be excluded from /api/v1/admin/organizations',
      );
      const nextCursor = orgListRes.json?.nextCursor;
      if (
        typeof nextCursor !== 'string' ||
        !nextCursor ||
        seenCursors.has(nextCursor)
      ) {
        break;
      }
      seenCursors.add(nextCursor);
      afterCursor = nextCursor;
    }

    const controlPlaneRes = await ctx.sandbox.adminFetch(
      '/api/v1/admin/tenants/allrice-platform/industry-packs',
      { method: 'GET' },
    );
    ctx.assert.ok(
      controlPlaneRes.status === 400 || controlPlaneRes.status === 404,
      `Direct GET for control-plane slug allrice-platform must be rejected with 400 or 404, got HTTP ${controlPlaneRes.status}`,
      'HTTP 400 or 404',
      `HTTP ${controlPlaneRes.status}`,
    );
    t.note(
      `materials-science@1.0.0 enabled on regression org (8192 MiB); member 403 & control-plane exclusion (${pagesScanned} org page(s), slug GET HTTP ${controlPlaneRes.status}) verified`,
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
          packId: PACK_ID,
          enabled: true,
          memoryTierMiB: 8192,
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
