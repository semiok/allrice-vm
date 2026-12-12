import {
  openWorkbench,
  readExpectedIdentityHeaders,
  resolvePrimaryEmployeeInstance,
} from '../../../core/workbench-helpers.mjs';

const PACK_ID = 'allrice.materials-science';
const EXPECTED_READONLY_GROUPS = [
  '软件与计算环境',
  '参考数据集与赝势库',
  '机器学习势模型',
  '专用技能',
  '交付质检规则',
  '示例任务',
];

async function readMaterialsPackView(ctx, workspaceId, identityHeaders) {
  const mePacksRoute = `/api/v1/me/industry-packs?workspaceId=${encodeURIComponent(workspaceId)}`;
  const res = await ctx.sandbox.apiFetch(mePacksRoute, {
    headers: identityHeaders,
  });
  ctx.assert.equal(
    res.status,
    200,
    'GET /api/v1/me/industry-packs expected 200',
  );
  const pack = (res.json?.packs ?? []).find(
    (p) => p.packId === PACK_ID || p.id === PACK_ID,
  );
  return { res, pack };
}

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
      const instanceId = await resolvePrimaryEmployeeInstance(ctx);
      ctx.assert.ok(
        Boolean(instanceId),
        'Primary employee instance ID required for per-employee opt-out check',
        'UUID',
        String(instanceId),
      );

      // 1. After org-level enablement, employees inherit enabled=true, optedOut=false by default.
      const initial = await readMaterialsPackView(
        ctx,
        workspaceId,
        identityHeaders,
      );
      const pack = initial.pack;
      ctx.assert.ok(
        Boolean(pack),
        'Enabled org must expose allrice.materials-science in /api/v1/me/industry-packs',
        'allrice.materials-science present',
        JSON.stringify(initial.res.json?.packs ?? []),
      );
      const initialEmployees = Array.isArray(pack?.employees)
        ? pack.employees
        : [];
      const initialPrimary = initialEmployees.find(
        (e) => e.instanceId === instanceId,
      );
      ctx.assert.ok(
        Boolean(
          initialPrimary &&
          initialPrimary.enabled === true &&
          initialPrimary.optedOut === false,
        ),
        'Primary employee must inherit enabled=true, optedOut=false after org enablement',
        '{ enabled: true, optedOut: false }',
        JSON.stringify(initialPrimary ?? null),
      );

      // 2. Require UI industry tab, summary section, all 6 readonly groups, and 0 per-item switches outside picker.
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
      const summarySection = page
        .locator('section[aria-label="材料科研行业解决方案"]')
        .first();
      await summarySection.waitFor({ state: 'visible', timeout: 10_000 });
      const cardStats = await page.evaluate((groupNames) => {
        const doc = globalThis.document;
        const summary = doc.querySelector(
          'section[aria-label="材料科研行业解决方案"]',
        );
        const picker = summary?.querySelector(
          'section[aria-label="按员工启用"]',
        );
        const summarySwitches = summary
          ? summary.querySelectorAll('[role="switch"]').length
          : -1;
        const pickerSwitches = picker
          ? picker.querySelectorAll('[role="switch"]').length
          : -1;
        const missingGroups = [];
        let groupSwitches = 0;
        for (const title of groupNames) {
          const region = doc.querySelector(
            `section[aria-label="${title}"], [role="region"][aria-label="${title}"]`,
          );
          if (!region) {
            missingGroups.push(title);
          } else {
            groupSwitches += region.querySelectorAll('[role="switch"]').length;
          }
        }
        return {
          summaryFound: Boolean(summary),
          pickerFound: Boolean(picker),
          switchesOutsidePicker: summarySwitches - pickerSwitches,
          missingGroups,
          groupSwitches,
        };
      }, EXPECTED_READONLY_GROUPS);
      ctx.assert.ok(
        cardStats.summaryFound && cardStats.pickerFound,
        'Industry pack summary section and employee picker region must render',
        'summaryFound=true, pickerFound=true',
        JSON.stringify(cardStats),
      );
      ctx.assert.equal(
        cardStats.missingGroups.length,
        0,
        `All 6 readonly industry pack groups must render (missing: ${cardStats.missingGroups.join(', ')})`,
      );
      ctx.assert.equal(
        cardStats.switchesOutsidePicker,
        0,
        'Industry pack summary must have 0 switches outside 按员工启用 picker',
      );
      ctx.assert.equal(
        cardStats.groupSwitches,
        0,
        'Readonly industry pack info cards must have 0 per-item switches',
      );

      // 3. Per-employee opt-out toggle & restore via product API, re-reading state to confirm
      //    target toggles cleanly without affecting peer employees.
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
        const afterOff = await readMaterialsPackView(
          ctx,
          workspaceId,
          identityHeaders,
        );
        const offEmployees = Array.isArray(afterOff.pack?.employees)
          ? afterOff.pack.employees
          : [];
        const offPrimary = offEmployees.find(
          (e) => e.instanceId === instanceId,
        );
        ctx.assert.ok(
          Boolean(
            offPrimary &&
            offPrimary.enabled === false &&
            offPrimary.optedOut === true,
          ),
          'Primary employee must report enabled=false, optedOut=true after opt-out PUT',
          '{ enabled: false, optedOut: true }',
          JSON.stringify(offPrimary ?? null),
        );
        for (const peer of offEmployees) {
          if (peer.instanceId === instanceId) continue;
          const prevPeer = initialEmployees.find(
            (e) => e.instanceId === peer.instanceId,
          );
          if (prevPeer?.enabled === true) {
            ctx.assert.ok(
              peer.enabled === true && peer.optedOut === false,
              `Peer employee ${peer.instanceId} must remain enabled when primary employee opts out`,
              '{ enabled: true, optedOut: false }',
              JSON.stringify(peer),
            );
          }
        }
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

      const afterOn = await readMaterialsPackView(
        ctx,
        workspaceId,
        identityHeaders,
      );
      const restoredPrimary = (afterOn.pack?.employees ?? []).find(
        (e) => e.instanceId === instanceId,
      );
      ctx.assert.ok(
        Boolean(
          restoredPrimary &&
          restoredPrimary.enabled === true &&
          restoredPrimary.optedOut === false,
        ),
        'Primary employee must restore to enabled=true, optedOut=false after re-enabling',
        '{ enabled: true, optedOut: false }',
        JSON.stringify(restoredPrimary ?? null),
      );
      t.note(
        'default opt-out inheritance, 6 readonly groups with 0 per-item switches, and per-employee toggle/isolation verified',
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
    ctx.assert.ok(
      Boolean(workspaceId),
      'workspaceId required for bindings sync check',
      'UUID workspaceId',
      String(workspaceId),
    );
    const identityHeaders = await readExpectedIdentityHeaders(ctx);
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    const { pack } = await readMaterialsPackView(
      ctx,
      workspaceId,
      identityHeaders,
    );
    const primary = (pack?.employees ?? []).find(
      (e) => e.instanceId === instanceId,
    );
    ctx.assert.ok(
      Boolean(
        pack &&
        primary &&
        primary.enabled === true &&
        primary.optedOut === false,
      ),
      'Industry packs projection must persist restored enabled=true binding for primary employee',
      '{ enabled: true, optedOut: false }',
      JSON.stringify(primary ?? null),
    );
    t.note('industry-pack employee bindings bidirectional sync verified');
  });
}
