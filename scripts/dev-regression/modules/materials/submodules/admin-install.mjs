import { assertSafeOrganizationRecord } from '../../../core/sandbox-tenant.mjs';

const PACK_ID = 'allrice.materials-science';
const MAX_ORG_PAGES = 20;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
      if (ctx.shared) ctx.shared.materialsPackEnabled = true;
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
    if (ctx.shared) ctx.shared.materialsPackEnabled = true;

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

    // 3. Control-plane isolation: paginate /api/v1/admin/organizations completely
    //    (failing if pagination truncates at MAX_ORG_PAGES or cycles) and assert
    //    `allrice-platform` is excluded from managed tenants.
    let afterCursor = null;
    let pagesScanned = 0;
    let lastNextCursor = null;
    const seenCursors = new Set();
    const managedOrgIds = new Set();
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
      for (const org of orgs) {
        if (typeof org?.id === 'string' && org.id) {
          managedOrgIds.add(org.id.trim().toLowerCase());
        }
      }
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
      lastNextCursor =
        typeof nextCursor === 'string' && nextCursor.length > 0
          ? nextCursor
          : null;
      if (!lastNextCursor) {
        break;
      }
      ctx.assert.equal(
        seenCursors.has(lastNextCursor),
        false,
        `Pagination cursor cycle detected on /api/v1/admin/organizations: ${lastNextCursor}`,
      );
      seenCursors.add(lastNextCursor);
      afterCursor = lastNextCursor;
    }
    ctx.assert.equal(
      lastNextCursor,
      null,
      `Admin /api/v1/admin/organizations pagination hit MAX_ORG_PAGES (${MAX_ORG_PAGES}) with non-empty nextCursor; full control-plane exclusion scan incomplete`,
    );

    // 3b. Literal non-UUID slug 'allrice-platform' must be rejected at UUID schema
    //     validation with HTTP 400 (cannot hit DB tenant lookup).
    const controlPlaneSlugRes = await ctx.sandbox.adminFetch(
      '/api/v1/admin/tenants/allrice-platform/industry-packs',
      { method: 'GET' },
    );
    ctx.assert.equal(
      controlPlaneSlugRes.status,
      400,
      'Direct GET with literal non-UUID slug allrice-platform must be rejected by UUID validation with HTTP 400',
    );

    // 3c. If the platform admin's session resolves to a real UUID outside the
    //     managed tenants list (i.e. the allrice-platform control-plane org),
    //     verify DB-level `slug <> 'allrice-platform'` enforcement returns HTTP 404.
    let controlPlaneUuidStatus = null;
    const adminSessionRes = await ctx.sandbox.adminFetch(
      '/api/v1/auth/session',
      { method: 'GET' },
    );
    const adminOrgId =
      adminSessionRes.ok &&
      typeof adminSessionRes.json?.context?.organizationId === 'string'
        ? adminSessionRes.json.context.organizationId.trim().toLowerCase()
        : '';
    if (UUID_PATTERN.test(adminOrgId) && !managedOrgIds.has(adminOrgId)) {
      const controlPlaneUuidRes = await ctx.sandbox.adminFetch(
        `/api/v1/admin/tenants/${encodeURIComponent(adminOrgId)}/industry-packs`,
        { method: 'GET' },
      );
      controlPlaneUuidStatus = controlPlaneUuidRes.status;
      ctx.assert.equal(
        controlPlaneUuidRes.status,
        404,
        `Direct GET for control-plane UUID ${adminOrgId} must be rejected by slug <> 'allrice-platform' with HTTP 404`,
      );
    }
    t.note(
      `materials-science@1.0.0 enabled on regression org (8192 MiB); member 403 & control-plane exclusion (${pagesScanned} org page(s), literal slug HTTP ${controlPlaneSlugRes.status}${controlPlaneUuidStatus !== null ? `, control-plane UUID HTTP ${controlPlaneUuidStatus}` : ''}) verified`,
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
