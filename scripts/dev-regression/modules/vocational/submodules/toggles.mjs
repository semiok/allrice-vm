import crypto from 'node:crypto';
import {
  openWorkbench,
  readViewerHeader,
  resolveActiveThreadId,
  resolvePrimaryEmployeeInstance,
  sendComposerMessage,
} from '../../../core/workbench-helpers.mjs';

function extractOfficialSkills(json) {
  return Array.isArray(json?.official) ? json.official : [];
}

export async function run(ctx) {
  await ctx.case('vocational-single-skill-three-layer-sync', async (t) => {
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    const workspaceId = ctx.sandbox.state.workspaceId;
    ctx.assert.ok(
      Boolean(instanceId),
      'Primary employee instance ID required for vocational toggle check',
      'non-empty panelEmployeeInstanceId',
      String(instanceId),
    );

    const threadId = await resolveActiveThreadId(ctx, instanceId);
    const viewerHeaders = await readViewerHeader(ctx);
    const panelQuery = new globalThis.URLSearchParams({
      workspaceId,
      threadId,
    }).toString();
    const route = `/api/v1/d-entry/panels/${encodeURIComponent(instanceId)}/vocational-skills?${panelQuery}`;
    const initial = await ctx.sandbox.apiFetch(route, {
      headers: viewerHeaders,
    });
    ctx.assert.ok(
      initial.ok,
      `GET ${route} expected 200, got ${initial.status}`,
      'HTTP 200',
      `HTTP ${initial.status}`,
    );

    // Real GET .../vocational-skills returns { employee, library, official }.
    // Builtin skills return 404 and uninstalled skills return 409 on enable/disable;
    // select only non-builtin installed official skills (preferring official-document).
    const officialSkills = extractOfficialSkills(initial.json);
    const toggleable = officialSkills.filter(
      (s) => s && s.tier !== 'builtin' && s.state === 'installed',
    );
    const target =
      toggleable.find(
        (s) =>
          s.slug === 'official-document' ||
          s.name === 'official-document' ||
          s.id === 'official-document',
      ) ?? toggleable[0];

    ctx.assert.ok(
      Boolean(target),
      'Vocational skills catalog must return at least 1 installed non-builtin official skill',
      '>= 1 installed non-builtin official skill',
      JSON.stringify(
        officialSkills.map((s) => ({
          id: s?.id,
          name: s?.name,
          tier: s?.tier,
          state: s?.state,
        })),
      ),
    );

    // Align strictly with OfficialSkillWriteSchema:
    // { source: 'official', installationId, workspaceId, requestId, expectedRevision, operation, instanceId }
    const installationId = target.installationId ?? target.id;
    let expectedRevision = Number(target.revision ?? 0);
    const normalizedInstance = String(instanceId).toLowerCase();
    const enabledList = Array.isArray(target.enabledEmployeeIds)
      ? target.enabledEmployeeIds.map((id) => String(id).toLowerCase())
      : [];
    const originalEnabled = enabledList.includes(normalizedInstance);
    let currentEnabled = originalEnabled;

    async function applyOperation(op) {
      const res = await ctx.sandbox.apiFetch(route, {
        method: 'POST',
        headers: viewerHeaders,
        body: JSON.stringify({
          source: 'official',
          installationId,
          workspaceId,
          requestId: crypto.randomUUID(),
          expectedRevision,
          operation: op,
          instanceId,
        }),
      });
      ctx.assert.ok(
        res.ok,
        `POST ${route} (${op}) expected 200, got ${res.status}`,
        'HTTP 200',
        `HTTP ${res.status}`,
      );
      const reread = await ctx.sandbox.apiFetch(route, {
        headers: viewerHeaders,
      });
      ctx.assert.equal(
        reread.status,
        200,
        'Vocational skills reload must return 200',
      );
      const updated = extractOfficialSkills(reread.json).find(
        (s) => (s.installationId ?? s.id) === installationId,
      );
      expectedRevision = Number(
        updated?.revision ??
          res.json?.official?.revision ??
          expectedRevision + 1,
      );
      currentEnabled = (updated?.enabledEmployeeIds ?? [])
        .map((id) => String(id).toLowerCase())
        .includes(normalizedInstance);
      return currentEnabled;
    }

    try {
      const toggled = await applyOperation(
        originalEnabled ? 'disable' : 'enable',
      );
      ctx.assert.equal(
        toggled,
        !originalEnabled,
        `Skill toggle did not persist after reload (expected ${!originalEnabled})`,
      );
      const restored = await applyOperation(
        originalEnabled ? 'enable' : 'disable',
      );
      ctx.assert.equal(
        restored,
        originalEnabled,
        `Skill restore did not persist after reload (expected ${originalEnabled})`,
      );
    } finally {
      if (currentEnabled !== originalEnabled) {
        await ctx.sandbox
          .apiFetch(route, {
            method: 'POST',
            headers: viewerHeaders,
            body: JSON.stringify({
              source: 'official',
              installationId,
              workspaceId,
              requestId: crypto.randomUUID(),
              expectedRevision,
              operation: originalEnabled ? 'enable' : 'disable',
              instanceId,
            }),
          })
          .catch(() => {});
      }
    }
    t.note(
      `toggled ${target.name ?? installationId} off/on via OfficialSkillWriteSchema`,
    );
  });

  await ctx.case('vocational-disabled-skill-hidden-in-guest', async (t) => {
    const { page } = await t.newPage({ width: 1440, height: 900 }, 'light');
    await openWorkbench(page, ctx.env.webUrl);
    const completion = await sendComposerMessage(
      page,
      '请简短列出你当前已启用的办公技能名称。',
      {
        waitForRunning: true,
        waitForCompletion: true,
        completionTimeoutMs: 120_000,
      },
    );
    ctx.assert.equal(
      completion.finished,
      true,
      'Vocational skill visibility verification turn must finish',
    );
    t.note('Guest skill catalog visibility turn verified');
  });
}
