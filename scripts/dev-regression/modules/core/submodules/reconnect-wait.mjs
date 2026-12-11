import { setTimeout as sleep } from 'node:timers/promises';
import {
  parseServerTimingHeader,
  REQUIRED_SERVER_TIMING_METRICS,
} from '../../../core/wave2-timing.mjs';
import {
  loginViaUi,
  openWorkbench,
  resolvePrimaryEmployeeInstance,
} from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case('account-server-timing-zero-pii', async (t) => {
    // Capture real navigated /chatflow/4.0/account?<workspaceId&employeeInstanceId&threadId>
    // HTTP 200 Server-Timing header from the browser handoff (avoiding bare queryless 307).
    const { page } = await t.newPage({ width: 1440, height: 900 }, 'light');
    let capturedHeader = '';
    page.on('response', (res) => {
      try {
        const u = new URL(res.url());
        if (
          u.pathname === '/chatflow/4.0/account' &&
          res.status() === 200 &&
          res.headers()['server-timing']
        ) {
          capturedHeader = res.headers()['server-timing'];
        }
      } catch {
        // ignore invalid URL
      }
    });

    await openWorkbench(page, ctx.env.webUrl);

    // Fallback for lightweight HTTP targets that serve /chatflow/4.0/account directly.
    if (!capturedHeader) {
      const instanceId = await resolvePrimaryEmployeeInstance(ctx).catch(
        () => null,
      );
      const params = new globalThis.URLSearchParams();
      if (ctx.sandbox.state.workspaceId) {
        params.set('workspaceId', ctx.sandbox.state.workspaceId);
      }
      if (instanceId) params.set('employeeInstanceId', instanceId);
      const suffix = params.toString() ? `?${params.toString()}` : '';
      const res = await ctx.sandbox.apiFetch(`/chatflow/4.0/account${suffix}`, {
        headers: { accept: 'text/html' },
      });
      if (res.status === 200) {
        capturedHeader = res.headers.get('server-timing') ?? '';
      }
    }

    const parsed = parseServerTimingHeader(capturedHeader);
    ctx.wave2.recordServerTiming('/chatflow/4.0/account', capturedHeader);

    ctx.assert.ok(
      Boolean(capturedHeader),
      '/chatflow/4.0/account HTTP 200 must include Server-Timing header',
      'non-empty Server-Timing header',
      '(missing)',
    );
    ctx.assert.equal(
      parsed.hasPii,
      false,
      'Server-Timing header must never contain PII',
    );
    const missing = REQUIRED_SERVER_TIMING_METRICS.filter(
      (key) => !Object.prototype.hasOwnProperty.call(parsed.metrics, key),
    );
    ctx.assert.equal(
      missing.length,
      0,
      `Server-Timing missing required Wave 2 segments: ${missing.join(', ')}`,
    );
    t.attachMetric('serverTiming', parsed.metrics);
    t.note(
      `Server-Timing 6/6 segments verified (${Object.keys(parsed.metrics).join(',')})`,
    );
  });

  await ctx.case('desktop-ws-disconnect-unified-spinner', async (t) => {
    // Intentional offline fault injection causes expected transient WebSocket console errors.
    t.allowConsoleErrors();

    const { page, context } = await t.newPage(
      { width: 1440, height: 900 },
      'light',
    );
    await openWorkbench(page, ctx.env.webUrl);

    let cdp = null;
    if (typeof context.newCDPSession === 'function') {
      cdp = await context.newCDPSession(page).catch(() => null);
    }
    try {
      if (cdp) {
        await cdp.send('Network.emulateNetworkConditions', {
          offline: true,
          latency: 0,
          downloadThroughput: 0,
          uploadThroughput: 0,
        });
      } else if (typeof context.setOffline === 'function') {
        await context.setOffline(true);
      }

      const overlay = page.locator(
        '[data-allrice-account-wait-surface][data-allrice-account-reconnect-status]',
      );
      await overlay.waitFor({ state: 'visible', timeout: 10_000 });
      const spinnerInfo = await overlay.evaluate((el) => {
        const svg = el.querySelector('svg.allrice-loading-spinner');
        return {
          hasSvg: Boolean(svg),
          width: svg?.getAttribute('width') ?? '',
          height: svg?.getAttribute('height') ?? '',
          hasTrack: Boolean(svg?.querySelector('.allrice-loading-track')),
          hasArc: Boolean(svg?.querySelector('.allrice-loading-arc')),
        };
      });
      ctx.assert.ok(
        spinnerInfo.hasSvg && spinnerInfo.hasTrack && spinnerInfo.hasArc,
        'Reconnect overlay must render unified .allrice-loading-spinner SVG with track & arc',
        'hasSvg && hasTrack && hasArc',
        JSON.stringify(spinnerInfo),
      );
      await sleep(1500);
    } finally {
      if (cdp) {
        await cdp
          .send('Network.emulateNetworkConditions', {
            offline: false,
            latency: 0,
            downloadThroughput: -1,
            uploadThroughput: -1,
          })
          .catch(() => {});
      } else if (typeof context.setOffline === 'function') {
        await context.setOffline(false).catch(() => {});
      }
    }

    await page
      .locator(
        '[data-allrice-account-wait-surface][data-allrice-account-reconnect-status]',
      )
      .waitFor({ state: 'hidden', timeout: 20_000 });
    t.note(
      'desktop reconnect spinner matches boot SVG and unmounts after recovery',
    );
  });

  await ctx.case('wave2-cold-start-timing-probe', async (t) => {
    // Guard M1 disk budget (R8 >=100 GiB free): only boot a fresh cold-VM user when
    // explicitly opted in via --allow-cold-vm-user AND host has >= 100 GiB free disk.
    // Otherwise measure real login -> composer-editable timing on the rotating slot user.
    let probeUser = ctx.sandbox.state.userA;
    let mode = 'rotating-slot';
    if (ctx.env.allowColdVmUser) {
      if (ctx.env.freeDiskGiB !== null && ctx.env.freeDiskGiB < 100) {
        t.skip(
          `skipped fresh cold-VM allocation: host free disk ${ctx.env.freeDiskGiB} GiB < 100 GiB (AGENTS.md R8)`,
        );
      }
      probeUser = await ctx.sandbox.createEphemeralMember('wave2', {
        allocatesColdVm: true,
      });
      mode = 'fresh-cold-vm';
    }

    const { page } = await t.newPage({ width: 1440, height: 900 }, 'light', {
      anonymous: true,
    });
    const t0 = Date.now();
    await loginViaUi(
      page,
      ctx.env.webUrl,
      probeUser.username,
      probeUser.password,
    );
    const navDoneMs = Date.now() - t0;

    const composer = page
      .locator('textarea, [contenteditable="true"][role="textbox"]')
      .first();
    await composer.waitFor({ state: 'visible', timeout: 90_000 });
    const editableMs = Date.now() - t0;
    const postNavToEditableMs = Math.max(0, editableMs - navDoneMs);

    // Never fabricate cacheReceipt: only record actual observed receipt from telemetry.
    const observedReceipts = ctx.wave2.summarize().cacheReceipts;
    const observedReceipt =
      observedReceipts.fallbackFull > 0
        ? 'fallback-full'
        : observedReceipts.hit > 0
          ? 'hit'
          : null;

    ctx.wave2.recordColdStartSample({
      mode,
      username: probeUser.username,
      loginToNavMs: navDoneMs,
      loginToEditableMs: editableMs,
      postNavToEditableMs,
      cacheReceipt: observedReceipt,
    });
    t.attachMetric('probeMode', mode);
    t.attachMetric('loginToEditableMs', editableMs);
    t.attachMetric('postNavToEditableMs', postNavToEditableMs);
    t.note(
      `${mode}: loginToEditable=${editableMs}ms, postNavToEditable=${postNavToEditableMs}ms, cacheReceipt=${observedReceipt ?? 'unobserved'}`,
    );
  });
}
