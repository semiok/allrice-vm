import {
  readExpectedIdentityHeaders,
  resolvePrimaryEmployeeInstance,
} from '../../../core/workbench-helpers.mjs';

function extractWarningIds(receipt) {
  const items = Array.isArray(receipt?.citationSummary?.items)
    ? receipt.citationSummary.items
    : [];
  const unique = new Set();
  for (const item of items) {
    if (
      typeof item?.warningId === 'string' &&
      item.warningId.trim().length > 0
    ) {
      unique.add(item.warningId.trim());
    }
  }
  return [...unique];
}

export async function run(ctx) {
  await ctx.case('citation-l1-pass-blocked-warn-gates', async (t) => {
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    const workspaceId = ctx.sandbox.state.workspaceId;
    ctx.assert.ok(
      Boolean(workspaceId),
      'workspaceId required for science bundles/citation-l1 check',
      'UUID workspaceId',
      String(workspaceId),
    );
    const identityHeaders = await readExpectedIdentityHeaders(ctx);
    const employeeHeaders = {
      ...identityHeaders,
      'x-allrice-expected-employee-id': instanceId,
    };

    const bundlesRoute = `/api/v1/d-entry/employees/${encodeURIComponent(instanceId)}/science/bundles?workspaceId=${encodeURIComponent(workspaceId)}`;
    const res = await ctx.sandbox.apiFetch(bundlesRoute, {
      headers: identityHeaders,
    });
    ctx.assert.ok(
      res.ok,
      `GET ${bundlesRoute} expected 200, got ${res.status}`,
      'HTTP 200',
      `HTTP ${res.status}`,
    );

    ctx.assert.ok(
      Array.isArray(res.json?.bundles) &&
        Array.isArray(res.json?.draftReceipts),
      'GET science bundles must return bundles[] and draftReceipts[] arrays',
      '{ bundles: [], draftReceipts: [] }',
      JSON.stringify(res.json),
    );
    const draftReceipts = res.json.draftReceipts;
    const bundles = res.json.bundles;
    const overrideBase = `/api/v1/d-entry/employees/${encodeURIComponent(instanceId)}/science/receipts`;
    let blockedChecked = 0;
    let warnChecked = 0;

    const blocked = draftReceipts.find((r) => r.citationVerdict === 'blocked');
    if (blocked) {
      ctx.assert.ok(
        Boolean(blocked.receiptId && blocked.candidateDigest),
        'Blocked draft receipt must include receiptId and candidateDigest',
        '{ receiptId, candidateDigest }',
        JSON.stringify(blocked),
      );
      const blockedWarningIds = extractWarningIds(blocked);
      const overrideBlocked = await ctx.sandbox.apiFetch(
        `${overrideBase}/${encodeURIComponent(blocked.receiptId)}/override`,
        {
          method: 'POST',
          headers: employeeHeaders,
          body: JSON.stringify({
            workspaceId,
            candidateDigest: blocked.candidateDigest,
            // ScienceGateOverrideInputSchema requires min(1) warningId before hitting
            // receipt_blocked_unoverridable (403); pure blocked receipts may have no warn items.
            warningIds:
              blockedWarningIds.length > 0
                ? blockedWarningIds
                : ['blocked-override-attempt'],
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
      blockedChecked += 1;
    }

    const warn = draftReceipts.find((r) => r.citationVerdict === 'warn');
    if (warn) {
      ctx.assert.ok(
        Boolean(warn.receiptId && warn.candidateDigest),
        'Warn draft receipt must include receiptId and candidateDigest',
        '{ receiptId, candidateDigest }',
        JSON.stringify(warn),
      );
      const warnIds = extractWarningIds(warn);
      ctx.assert.ok(
        warnIds.length > 0,
        'Warn draft receipt must carry warningId values in citationSummary.items',
        'non-empty warningIds from citationSummary.items',
        JSON.stringify(warn.citationSummary ?? null),
      );
      const shortReason = await ctx.sandbox.apiFetch(
        `${overrideBase}/${encodeURIComponent(warn.receiptId)}/override`,
        {
          method: 'POST',
          headers: employeeHeaders,
          body: JSON.stringify({
            workspaceId,
            candidateDigest: warn.candidateDigest,
            warningIds: warnIds,
            reason: '短',
          }),
        },
      );
      ctx.assert.equal(
        shortReason.status,
        400,
        'Warn override with < 5 chars reason must be rejected with HTTP 400',
      );
      warnChecked += 1;
    }
    if (blockedChecked === 0 && warnChecked === 0) {
      t.skip(
        `No blocked or warn draft receipts seeded (${bundles.length} bundle(s), ${draftReceipts.length} draft receipt(s)); skipping L1 citation override gate checks instead of vacuous pass`,
      );
    }
    t.note(
      `PR-2 L1 citation gate verified (${bundles.length} bundle(s), ${draftReceipts.length} draft receipt(s), blockedChecked=${blockedChecked}, warnChecked=${warnChecked})`,
    );
  });

  await ctx.case('citation-l1-offline-retraction-watch-closure', async (t) => {
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    const workspaceId = ctx.sandbox.state.workspaceId;
    const identityHeaders = await readExpectedIdentityHeaders(ctx);
    const query = workspaceId
      ? `?workspaceId=${encodeURIComponent(workspaceId)}`
      : '';
    const res = await ctx.sandbox.apiFetch(
      `/api/v1/d-entry/employees/${encodeURIComponent(instanceId)}/science/bundles${query}`,
      { headers: identityHeaders },
    );
    ctx.assert.ok(
      res.ok,
      `GET science bundles expected 200, got ${res.status}`,
      'HTTP 200',
      `HTTP ${res.status}`,
    );
    ctx.assert.noHostPathOrSecretLeak(res.text, 'citation-l1 bundles payload');
    t.note('PR-2 L1 citation closure & zero-secret-leak verified');
  });
}
