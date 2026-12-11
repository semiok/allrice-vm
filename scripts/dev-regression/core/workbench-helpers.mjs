import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

// Minimal valid 1x1 PNG bytes (89 50 4E 47 0D 0A 1A 0A ... IHDR 1x1 ... IEND)
export const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

export function createSamplePngBuffer() {
  return Buffer.from(SAMPLE_PNG_BASE64, 'base64');
}

export function createSamplePdfBuffer(title = 'AllRice Regression Report') {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>endobj\n% ${title}\n%%EOF\n`,
    'utf8',
  );
}

export function createSampleCsvBuffer() {
  return Buffer.from(
    '日期,渠道,曝光,点击,下单\n2026-12-01,微信,1200,80,9\n2026-12-02,抖音,1500,95,11\n',
    'utf8',
  );
}

export function employeeDisplayName(item) {
  return String(
    item?.profile?.name ?? item?.name ?? item?.displayName ?? '',
  ).trim();
}

export function isDefaultXiaoA(item) {
  const name = employeeDisplayName(item);
  return (
    name.includes('小 A') ||
    name.includes('小A') ||
    item?.kind === 'general' ||
    Boolean(item?.isDefault)
  );
}

/**
 * Resolves the primary employee instance ID for the active regression user via
 * standard product HTTP API (/api/v1/employee-instances) and caches it in ctx.shared.
 */
export async function resolvePrimaryEmployeeInstance(ctx) {
  if (ctx.shared.panelEmployeeInstanceId) {
    return ctx.shared.panelEmployeeInstanceId;
  }
  const res = await ctx.sandbox.apiFetch('/api/v1/employee-instances');
  ctx.assert.ok(
    res.ok,
    `GET /api/v1/employee-instances failed with HTTP ${res.status}`,
    'HTTP 200',
    `HTTP ${res.status}`,
  );
  const instances = Array.isArray(res.json?.instances)
    ? res.json.instances
    : [];
  ctx.shared.employees = instances;
  const primary = instances.find(isDefaultXiaoA) ?? instances[0] ?? null;
  if (primary?.id) {
    ctx.shared.panelEmployeeInstanceId = primary.id;
  }
  return ctx.shared.panelEmployeeInstanceId;
}

/**
 * Builds standard identity-fenced headers required by /api/v1/me/native-task-queue
 * and panel routes (x-allrice-expected-viewer-id, etc.).
 */
export async function readExpectedIdentityHeaders(ctx) {
  if (ctx.sandbox.state.userA?.identityHeaders) {
    return { ...ctx.sandbox.state.userA.identityHeaders };
  }
  const sessionRes = await ctx.sandbox.apiFetch('/api/v1/auth/session');
  ctx.assert.ok(
    sessionRes.ok && sessionRes.json?.context,
    'GET /api/v1/auth/session must return active user context',
    'HTTP 200 with context',
    `HTTP ${sessionRes.status}`,
  );
  const c = sessionRes.json.context;
  return {
    'x-allrice-expected-viewer-id': String(c.actor?.id ?? ''),
    'x-allrice-expected-session-id': String(c.sessionId ?? ''),
    'x-allrice-expected-organization-id': String(c.organizationId ?? ''),
    'x-allrice-expected-workspace-id': String(c.workspaceId ?? ''),
  };
}

export async function readViewerHeader(ctx) {
  const viewerId =
    ctx.sandbox.state.userA?.identityHeaders?.[
      'x-allrice-expected-viewer-id'
    ] ?? ctx.sandbox.state.userA?.userId;
  if (viewerId) {
    return { 'x-allrice-expected-viewer-id': String(viewerId) };
  }
  const all = await readExpectedIdentityHeaders(ctx);
  return {
    'x-allrice-expected-viewer-id': all['x-allrice-expected-viewer-id'],
  };
}

/**
 * Resolves an active 4.0/4.1 thread ID bound to (workspaceId, employeeInstanceId)
 * as required by D-Entry capability & vocational-skill panel routes.
 */
export async function resolveActiveThreadId(ctx, instanceId) {
  const empId = instanceId ?? (await resolvePrimaryEmployeeInstance(ctx));
  const workspaceId = ctx.sandbox.state.workspaceId;
  ctx.assert.ok(
    Boolean(empId) && Boolean(workspaceId),
    'resolveActiveThreadId requires both workspaceId and employeeInstanceId',
    'non-empty workspaceId & employeeInstanceId',
    `${workspaceId} / ${empId}`,
  );
  ctx.shared.activeThreads ||= {};
  if (ctx.shared.activeThreads[empId]) {
    return ctx.shared.activeThreads[empId];
  }

  const identityHeaders = await readExpectedIdentityHeaders(ctx);
  const query = new globalThis.URLSearchParams({
    workspaceId,
    entry: '4.0',
    employeeInstanceId: empId,
  }).toString();
  const listRes = await ctx.sandbox.apiFetch(`/api/v1/sessions?${query}`, {
    headers: identityHeaders,
  });
  if (listRes.ok && Array.isArray(listRes.json?.sessions)) {
    const active = listRes.json.sessions.find((s) => s?.id && !s.archivedAt);
    if (active?.id) {
      ctx.shared.activeThreads[empId] = active.id;
      return active.id;
    }
  }

  // Open or create an active account thread (4.1 first for 4.2 account-workbench,
  // falling back to 4.0 if cutover lane is legacy).
  const open41 = await ctx.sandbox.apiFetch('/api/v1/sessions?entry=4.1', {
    method: 'POST',
    headers: identityHeaders,
    body: JSON.stringify({
      selection: { workspaceId, employeeInstanceId: empId },
      operationId: crypto.randomUUID(),
    }),
  });
  if (open41.ok && open41.json?.threadId) {
    ctx.shared.activeThreads[empId] = open41.json.threadId;
    return open41.json.threadId;
  }

  const open40 = await ctx.sandbox.apiFetch('/api/v1/sessions?entry=4.0', {
    method: 'POST',
    headers: identityHeaders,
    body: JSON.stringify({
      selection: { workspaceId, employeeInstanceId: empId },
    }),
  });
  if (open40.ok && open40.json?.threadId) {
    ctx.shared.activeThreads[empId] = open40.json.threadId;
    return open40.json.threadId;
  }

  ctx.assert.ok(
    false,
    `Failed to resolve active threadId for employee ${empId} (list=${listRes.status}, open4.1=${open41.status}, open4.0=${open40.status})`,
    'active threadId UUID',
    'none',
  );
  return null;
}

/**
 * Uploads a fixture file via the real JSON WorkbenchFileUploadSchema contract
 * (POST /api/v1/workbench/files) and returns { objectId, fileName, mediaType }.
 */
export async function uploadWorkbenchFixture(
  ctx,
  { fileName, mediaType, bytes },
) {
  const workspaceId = ctx.sandbox.state.workspaceId;
  const payload = {
    workspaceId,
    requestId: crypto.randomUUID(),
    fileName,
    mediaType,
    contentBase64: Buffer.from(bytes).toString('base64'),
  };
  const res = await ctx.sandbox.apiFetch('/api/v1/workbench/files', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  ctx.assert.ok(
    res.status === 201 || res.status === 200,
    `POST /api/v1/workbench/files (${fileName}) failed: HTTP ${res.status}`,
    'HTTP 201',
    `HTTP ${res.status}`,
  );
  const objectId = res.json?.objectId ?? res.json?.file?.id ?? res.json?.id;
  ctx.assert.ok(
    Boolean(objectId),
    `Uploaded fixture ${fileName} must return objectId`,
    'UUID objectId',
    JSON.stringify(res.json),
  );
  ctx.sandbox.trackResource('file', objectId);
  return { objectId, fileName, mediaType, raw: res.json };
}

/**
 * Navigates to the 4.2 employee workbench and waits until initial setup /
 * /chatflow/4.0/account handoff settles on a ready workbench shell.
 */
export async function openWorkbench(page, baseUrl, query = '') {
  const suffix = query ? `?${query.replace(/^\?/, '')}` : '';
  const response = await page.goto(`${baseUrl}/chatflow/4.0${suffix}`, {
    waitUntil: 'domcontentloaded',
    timeout: 30_000,
  });
  // Wait for either /chatflow/4.0/account redirect or workbench shell controls.
  await page
    .waitForFunction(
      () =>
        globalThis.location.pathname.startsWith('/chatflow/4.0/account') ||
        Boolean(
          globalThis.document.querySelector(
            'textarea, [contenteditable="true"][role="textbox"], header[data-window-drag], #chat-sidebar',
          ),
        ),
      { timeout: 25_000 },
    )
    .catch(() => {});
  await page.waitForLoadState?.('networkidle').catch(() => {});
  return response;
}

/**
 * Performs browser UI login through /login form[data-allrice-login-form] and
 * waits for workbench navigation beyond /login.
 */
export async function loginViaUi(page, baseUrl, username, password) {
  await page.goto(`${baseUrl}/login`, {
    waitUntil: 'domcontentloaded',
    timeout: 30_000,
  });
  await page.waitForSelector('form[data-allrice-login-form]', {
    timeout: 15_000,
  });
  const submitBtn = page.locator(
    'form[data-allrice-login-form] button[type="submit"]',
  );
  await submitBtn.waitFor({ state: 'visible', timeout: 15_000 });
  await page
    .waitForFunction(
      () => {
        const btn = globalThis.document.querySelector(
          'form[data-allrice-login-form] button[type="submit"]',
        );
        return Boolean(btn && !btn.disabled);
      },
      { timeout: 10_000 },
    )
    .catch(() => {});

  await page.fill('input[name="username"]', username);
  await page.fill('input[name="password"]', password);
  await Promise.all([
    page.waitForURL((u) => !u.pathname.startsWith('/login'), {
      timeout: 30_000,
    }),
    submitBtn.click(),
  ]);
  await page
    .waitForFunction(
      () =>
        globalThis.location.pathname.startsWith('/chatflow/4.0/account') ||
        Boolean(
          globalThis.document.querySelector(
            'textarea, [contenteditable="true"][role="textbox"], header[data-window-drag], #chat-sidebar',
          ),
        ),
      { timeout: 25_000 },
    )
    .catch(() => {});
  await page.waitForLoadState?.('networkidle').catch(() => {});
  return page.url();
}

/**
 * Sends a prompt in the active conversation composer and optionally waits for
 * the run stop button to appear (active running state) and finish.
 */
export async function sendComposerMessage(page, text, options = {}) {
  const composer = page
    .locator('textarea, [contenteditable="true"][role="textbox"]')
    .first();
  await composer.waitFor({ state: 'visible', timeout: 20_000 });
  await composer.fill(text);
  const sendBtn = page
    .locator('button[aria-label*="发送"], button:has-text("发送")')
    .first();
  await sendBtn.click();

  if (options.waitForRunning) {
    const stopBtn = page.locator(
      'button[aria-label*="停止"], button:has-text("停止")',
    );
    await stopBtn
      .first()
      .waitFor({
        state: 'visible',
        timeout: options.runningTimeoutMs ?? 15_000,
      })
      .catch(() => {});
  }

  if (options.waitForCompletion) {
    const timeoutMs = options.completionTimeoutMs ?? 120_000;
    const stopBtn = page.locator(
      'button[aria-label*="停止"], button:has-text("停止")',
    );
    const deadline = Date.now() + timeoutMs;
    let seenRunning = false;
    let goneSince = 0;
    while (Date.now() < deadline) {
      const visible = await stopBtn
        .first()
        .isVisible()
        .catch(() => false);
      if (visible) {
        seenRunning = true;
        goneSince = 0;
      } else if (seenRunning) {
        goneSince ||= Date.now();
        if (Date.now() - goneSince >= 2500) {
          return { finished: true };
        }
      }
      await sleep(500);
    }
    return { finished: false };
  }

  return { finished: false };
}
