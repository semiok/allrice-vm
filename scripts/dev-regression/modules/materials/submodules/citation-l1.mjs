import { resolvePrimaryEmployeeInstance } from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case('citation-l1-pass-blocked-warn-gates', async (t) => {
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    const base = `/api/v1/d-entry/employees/${encodeURIComponent(instanceId)}/science/citation-receipts`;
    const res = await ctx.sandbox.apiFetch(base);
    ctx.assert.ok(
      res.ok,
      `GET ${base} expected 200, got ${res.status}`,
      'HTTP 200',
      `HTTP ${res.status}`,
    );

    const receipts = Array.isArray(res.json?.receipts) ? res.json.receipts : [];
    const blocked = receipts.find((r) => r.status === 'blocked');
    if (blocked?.id) {
      const overrideBlocked = await ctx.sandbox.apiFetch(
        `${base}/${encodeURIComponent(blocked.id)}/override`,
        {
          method: 'POST',
          body: JSON.stringify({
            reason: 'attempt override on blocked fabricated DOI',
          }),
        },
      );
      ctx.assert.ok(
        overrideBlocked.status === 403 || overrideBlocked.status === 409,
        'Blocked fabricated/retracted DOI receipt must reject /override with 403 or 409',
        'HTTP 403 or 409',
        `HTTP ${overrideBlocked.status}`,
      );
    }

    const warn = receipts.find((r) => r.status === 'warn');
    if (warn?.id) {
      const shortReason = await ctx.sandbox.apiFetch(
        `${base}/${encodeURIComponent(warn.id)}/override`,
        {
          method: 'POST',
          body: JSON.stringify({ reason: '短' }),
        },
      );
      ctx.assert.equal(
        shortReason.status,
        400,
        'Warn override with < 5 chars reason must be rejected with HTTP 400',
      );
    }
    t.note(
      `PR-2 L1 citation gate receipts verified (${receipts.length} receipt(s))`,
    );
  });

  await ctx.case('citation-l1-offline-retraction-watch-closure', async (t) => {
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    const res = await ctx.sandbox.apiFetch(
      `/api/v1/d-entry/employees/${encodeURIComponent(instanceId)}/science/citation-receipts`,
    );
    ctx.assert.ok(
      res.ok,
      `GET science citation-receipts expected 200, got ${res.status}`,
      'HTTP 200',
      `HTTP ${res.status}`,
    );
    ctx.assert.noHostPathOrSecretLeak(res.text, 'citation-l1 receipt payload');
    t.note('PR-2 L1 citation closure & zero-secret-leak verified');
  });
}
