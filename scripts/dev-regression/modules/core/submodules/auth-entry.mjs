import { setTimeout as sleep } from 'node:timers/promises';
import {
  employeeDisplayName,
  isDefaultXiaoA,
  loginViaUi,
  resolvePrimaryEmployeeInstance,
} from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  if (ctx.isSetupOnly) {
    await resolvePrimaryEmployeeInstance(ctx);
    return;
  }

  await ctx.case('admin-new-member-direct-42', async (t) => {
    // 1. Admin creates a brand-new regression member via standard Admin API.
    //    Verify first-time POST /api/v1/auth/login returns homePath === '/chatflow/4.0'
    //    with 0 allowlist entry — WITHOUT booting a new 2.9 GB sparseimage VM disk for
    //    disposable random users on every fast run (guards Plan §0.3 Revision #3).
    const fresh = await ctx.sandbox.createEphemeralMember('direct42');
    t.attachMetric('ephemeralUsername', fresh.username);

    const apiLogin = await ctx.sandbox.loginAccount(
      ctx.env.webUrl,
      fresh.username,
      fresh.password,
    );
    ctx.assert.equal(
      apiLogin.homePath,
      '/chatflow/4.0',
      'New member first login must land directly on 4.2 (/chatflow/4.0) with 0 allowlist',
    );
    // Cleanly log out the ephemeral API session right after verifying homePath.
    await ctx.sandbox.apiFetch('/api/v1/auth/logout', {
      method: 'POST',
      cookie: apiLogin.cookie,
      body: '{}',
    });

    // 2. Verify full browser login -> /chatflow/4.0 (handoff to /chatflow/4.0/account)
    //    and default AI employee「小 A」visibility on the fixed rotating slot account (userA),
    //    reusing the slot's single disk with zero 2.9 GB sparseimage bloat.
    const { page } = await t.newPage({ width: 1440, height: 900 }, 'light', {
      anonymous: true,
    });
    const landedUrl = await loginViaUi(
      page,
      ctx.env.webUrl,
      ctx.sandbox.state.userA.username,
      ctx.sandbox.state.userA.password,
    );
    ctx.assert.includes(
      new URL(landedUrl).pathname,
      '/chatflow/4.0',
      'Browser login must land directly on /chatflow/4.0 (or /chatflow/4.0/account)',
    );

    const bodyText = await page.locator('body').innerText();
    ctx.assert.ok(
      bodyText.includes('小 A') || bodyText.includes('小A'),
      'Workbench UI must render default AI employee「小 A」',
      'visible text contains 小 A',
      bodyText.slice(0, 180),
    );

    // 3. After workbench handoff, GET /api/v1/employee-instances must contain「小 A」
    //    (EmployeeInstanceSnapshotSchema: profile.name / kind === "general").
    const empRes = await ctx.sandbox.apiFetch('/api/v1/employee-instances');
    ctx.assert.ok(
      empRes.ok,
      `GET /api/v1/employee-instances expected 200, got ${empRes.status}`,
      'HTTP 200',
      `HTTP ${empRes.status}`,
    );
    const instances = Array.isArray(empRes.json?.instances)
      ? empRes.json.instances
      : [];
    const hasXiaoA = instances.some(isDefaultXiaoA);
    ctx.assert.ok(
      hasXiaoA,
      'Employee instances projection must include default AI employee「小 A」',
      'instances includes 小 A (profile.name or kind=general)',
      JSON.stringify(instances.map(employeeDisplayName)),
    );
    t.note(
      `fresh member ${fresh.username} -> /chatflow/4.0 (0 allowlist); rotating slot UI renders 小 A`,
    );
  });

  await ctx.case('legacy-chatflow-307-redirect', async (t) => {
    const res = await ctx.sandbox.apiFetch('/chatflow', {
      redirect: 'manual',
    });
    ctx.assert.equal(
      res.status,
      307,
      'Retired /chatflow route must return 307 redirect to /chatflow/4.0',
    );
    const location = res.headers.get('location') ?? '';
    ctx.assert.includes(
      location,
      '/chatflow/4.0',
      'Retired /chatflow 307 Location header must target /chatflow/4.0',
    );
    t.note(`GET /chatflow -> 307 ${location}`);
  });

  await ctx.case('login-fallback-slow-and-chunk-error', async (t) => {
    // Intentional 404 ChunkLoadError injection produces expected browser console error.
    t.allowConsoleErrors();

    // Sub-check A: Slow static chunks (>2.6s) trigger data-allrice-login-fallback="slow".
    const slowHandle = await t.newPage({ width: 1280, height: 800 }, 'light', {
      anonymous: true,
    });
    await slowHandle.page.route('**/_next/static/**', async (route) => {
      await sleep(3100);
      await route.continue().catch(() => {});
    });
    await slowHandle.page.goto(`${ctx.env.webUrl}/login`, {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });
    await slowHandle.page.waitForSelector(
      'form[data-allrice-login-form][data-allrice-login-fallback="slow"]',
      { timeout: 6000 },
    );
    const slowDisabled = await slowHandle.page
      .locator('form[data-allrice-login-form] button[type="submit"]')
      .isDisabled();
    ctx.assert.equal(
      slowDisabled,
      false,
      'Slow fallback must unlock submit button after 2.5s',
    );
    await slowHandle.close();

    // Sub-check B: 404 ChunkLoadError triggers "degraded" and still submits login cleanly.
    const degHandle = await t.newPage({ width: 1280, height: 800 }, 'light', {
      anonymous: true,
    });
    await degHandle.page.route('**/_next/static/**/*.js', async (route) => {
      await route.fulfill({ status: 404, body: 'Chunk not found' });
    });
    await degHandle.page.goto(`${ctx.env.webUrl}/login`, {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });
    await degHandle.page.waitForSelector(
      'form[data-allrice-login-form][data-allrice-login-fallback="degraded"]',
      { timeout: 6000 },
    );
    await degHandle.page.fill(
      'input[name="username"]',
      ctx.sandbox.state.userA.username,
    );
    await degHandle.page.fill(
      'input[name="password"]',
      ctx.sandbox.state.userA.password,
    );
    await Promise.all([
      degHandle.page.waitForURL((u) => u.pathname.startsWith('/chatflow/4.0'), {
        timeout: 20_000,
      }),
      degHandle.page.click(
        'form[data-allrice-login-form] button[type="submit"]',
      ),
    ]);
    t.note(
      'slow (2.5s) and degraded (404 ChunkLoadError) fallbacks both verified',
    );
  });

  await ctx.case('appearance-first-paint-no-flash', async (t) => {
    const readPref = await ctx.sandbox.apiFetch('/api/v1/me/preferences');
    ctx.assert.ok(
      readPref.ok,
      `GET /api/v1/me/preferences expected 200, got ${readPref.status}`,
      'HTTP 200',
      `HTTP ${readPref.status}`,
    );
    const originalAppearance =
      readPref.json?.preferences?.appearance ?? 'system';

    try {
      for (const mode of ['dark', 'system', 'light']) {
        const patch = await ctx.sandbox.apiFetch('/api/v1/me/preferences', {
          method: 'PATCH',
          body: JSON.stringify({ appearance: mode }),
        });
        ctx.assert.equal(
          patch.json?.preferences?.appearance,
          mode,
          `Saved appearance preference must equal ${mode}`,
        );
        const pageRes = await ctx.sandbox.apiFetch('/chatflow/4.0', {
          headers: { accept: 'text/html' },
        });
        ctx.assert.equal(
          pageRes.status,
          200,
          '/chatflow/4.0 HTML must return 200',
        );
        const fp = ctx.assert.parseFirstPaintScripts(pageRes.text);
        ctx.assert.ok(
          fp.defaultFirst && fp.workspace?.choice === mode,
          `/chatflow/4.0 first-paint script mismatch for appearance=${mode}`,
          `defaultFirst=true && workspace.choice==="${mode}"`,
          JSON.stringify(fp),
        );
      }

      const loginHtmlRes = await ctx.sandbox.apiFetch('/login', {
        cookie: '',
        headers: { accept: 'text/html' },
      });
      const loginFp = ctx.assert.parseFirstPaintScripts(loginHtmlRes.text);
      ctx.assert.ok(
        loginFp.defaultFirst && !loginFp.hasWorkspaceScript,
        'Signed-out /login HTML must not leak saved employee appearance',
        'defaultFirst=true && hasWorkspaceScript=false',
        JSON.stringify(loginFp),
      );
    } finally {
      await ctx.sandbox.apiFetch('/api/v1/me/preferences', {
        method: 'PATCH',
        body: JSON.stringify({ appearance: originalAppearance }),
      });
    }
    t.note('dark/system/light first-paint verified and restored');
  });

  await ctx.case('auth-negative-and-logout-revoke', async (t) => {
    const badRes = await ctx.sandbox.apiFetch('/api/v1/auth/login', {
      method: 'POST',
      cookie: '',
      body: JSON.stringify({
        username: ctx.sandbox.state.userA.username,
        password: 'wrong-password-for-regression-check',
      }),
    });
    ctx.assert.equal(
      badRes.status,
      401,
      'Invalid password login must return HTTP 401',
    );

    if (ctx.env.adminUrl !== ctx.env.webUrl) {
      const crossRes = await ctx.sandbox.adminFetch('/api/v1/auth/login', {
        method: 'POST',
        cookie: '',
        body: JSON.stringify({
          username: ctx.sandbox.state.userA.username,
          password: ctx.sandbox.state.userA.password,
        }),
      });
      ctx.assert.equal(
        crossRes.status,
        403,
        'Employee login on admin host must return HTTP 403',
      );
    }

    const tempMember = await ctx.sandbox.createEphemeralMember('logout');
    const tempLogin = await ctx.sandbox.loginAccount(
      ctx.env.webUrl,
      tempMember.username,
      tempMember.password,
    );
    const logoutRes = await ctx.sandbox.apiFetch('/api/v1/auth/logout', {
      method: 'POST',
      cookie: tempLogin.cookie,
      body: '{}',
    });
    ctx.assert.ok(
      logoutRes.ok,
      `POST /api/v1/auth/logout expected 2xx, got ${logoutRes.status}`,
      'HTTP 2xx',
      `HTTP ${logoutRes.status}`,
    );
    const afterLogout = await ctx.sandbox.apiFetch('/api/v1/auth/session', {
      cookie: tempLogin.cookie,
    });
    ctx.assert.equal(
      afterLogout.status,
      401,
      'Revoked session must return HTTP 401 on /api/v1/auth/session',
    );
    t.note('negative auth (401/403) and logout revocation passed');
  });
}
