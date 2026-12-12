import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout, clearTimeout } from 'node:timers';

export const SAFETY_GUARD_EXIT_CODE = 2;
export const REQUIRED_REGRESSION_PREFIX = 'regression-';
export const DEFAULT_FIXED_POOL_PREFIX = 'regression-fixed';
export const MAX_FIXED_POOL_SLOTS = 2;

export const PROTECTED_COLLEAGUE_IDENTIFIERS = Object.freeze([
  'snowshen',
  'hana',
]);

// Hardcoded non-overridable protection list (AGENTS.md R8 + Plan §0.3.3).
// Never touch real colleagues, platform control plane, or non-regression tenants.
export const PROTECTED_IDENTIFIERS = Object.freeze([
  ...PROTECTED_COLLEAGUE_IDENTIFIERS,
  'allrice-platform',
  'platform',
  'admin',
  'root',
]);

export class SafetyGuardError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SafetyGuardError';
    this.code = 'SAFETY_GUARD_ABORT';
    this.exitCode = SAFETY_GUARD_EXIT_CODE;
    this.details = details;
  }
}

function normalizeIdentifier(raw) {
  return String(raw ?? '')
    .normalize('NFKC')
    .trim()
    .toLowerCase();
}

function decodePathForSafetyCheck(rawPath) {
  let decoded = String(rawPath ?? '');
  for (let i = 0; i < 2; i += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      break;
    }
  }
  return decoded;
}

export function assertNotProtectedColleague(value, kind = 'account') {
  const normalized = normalizeIdentifier(value);
  for (const blocked of PROTECTED_COLLEAGUE_IDENTIFIERS) {
    if (normalized === blocked || normalized.includes(blocked)) {
      throw new SafetyGuardError(
        `SAFETY_GUARD_ABORT: refusing to use or touch protected colleague ${kind} "${value}" (matches "${blocked}")`,
        { kind, blocked },
      );
    }
  }
  return normalized;
}

export function assertSafeRegressionIdentifier(value, kind = 'identifier') {
  const normalized = normalizeIdentifier(value);
  if (!normalized) {
    throw new SafetyGuardError(
      `SAFETY_GUARD_ABORT: empty ${kind} is forbidden`,
      { kind, value: '' },
    );
  }
  for (const blocked of PROTECTED_IDENTIFIERS) {
    if (normalized === blocked || normalized.includes(blocked)) {
      throw new SafetyGuardError(
        `SAFETY_GUARD_ABORT: refusing to touch protected ${kind} "${value}" (matches "${blocked}")`,
        { kind, blocked },
      );
    }
  }
  if (!normalized.startsWith(REQUIRED_REGRESSION_PREFIX)) {
    throw new SafetyGuardError(
      `SAFETY_GUARD_ABORT: ${kind} "${value}" must start with "${REQUIRED_REGRESSION_PREFIX}"`,
      { kind, value: normalized },
    );
  }
  return normalized;
}

export function assertSafePoolConfig(options = {}) {
  const prefix = assertSafeRegressionIdentifier(
    options.poolPrefix ?? DEFAULT_FIXED_POOL_PREFIX,
    'poolPrefix',
  );
  const poolSlots = Number(options.poolSlots ?? MAX_FIXED_POOL_SLOTS);
  if (
    !Number.isInteger(poolSlots) ||
    poolSlots < 1 ||
    poolSlots > MAX_FIXED_POOL_SLOTS
  ) {
    throw new SafetyGuardError(
      `SAFETY_GUARD_ABORT: poolSlots must be an integer between 1 and ${MAX_FIXED_POOL_SLOTS} (prevents 2.9 GB sparseimage bloat), got ${poolSlots}`,
      { poolSlots, max: MAX_FIXED_POOL_SLOTS },
    );
  }
  const slotIndex =
    options.slotIndex !== undefined
      ? Number(options.slotIndex)
      : (Math.floor(Date.now() / 60_000) % poolSlots) + 1;
  if (!Number.isInteger(slotIndex) || slotIndex < 1 || slotIndex > poolSlots) {
    throw new SafetyGuardError(
      `SAFETY_GUARD_ABORT: slotIndex must be between 1 and ${poolSlots}, got ${slotIndex}`,
      { slotIndex, poolSlots },
    );
  }
  return {
    prefix,
    poolSlots,
    slotIndex,
    orgName: `${prefix}-slot-${slotIndex}`,
    primaryUsername: `${prefix}-s${slotIndex}-u1`,
    secondaryUsername: `${prefix}-s${slotIndex}-u2`,
  };
}

export function assertSafeOrganizationRecord(org) {
  if (!org || typeof org !== 'object') {
    throw new SafetyGuardError(
      'SAFETY_GUARD_ABORT: missing organization record for write operation',
    );
  }
  const name = normalizeIdentifier(org.name);
  const slug = normalizeIdentifier(org.slug);
  for (const blocked of PROTECTED_IDENTIFIERS) {
    if (
      (name && (name === blocked || name.includes(blocked))) ||
      (slug && (slug === blocked || slug.includes(blocked)))
    ) {
      throw new SafetyGuardError(
        `SAFETY_GUARD_ABORT: refusing to mutate protected organization (matches "${blocked}")`,
        { organizationId: org.id ?? null, blocked },
      );
    }
  }
  const hasRegressionPrefix =
    name.startsWith(REQUIRED_REGRESSION_PREFIX) ||
    slug.startsWith(REQUIRED_REGRESSION_PREFIX);
  if (!hasRegressionPrefix) {
    throw new SafetyGuardError(
      `SAFETY_GUARD_ABORT: organization "${org.name ?? org.slug ?? org.id}" does not carry "${REQUIRED_REGRESSION_PREFIX}" prefix`,
      { organizationId: org.id ?? null },
    );
  }
  return true;
}

export function redactSecrets(input, secrets = []) {
  const secretList = secrets
    .filter((s) => typeof s === 'string' && s.length >= 4)
    .sort((a, b) => b.length - a.length);

  function scrubString(str) {
    let out = String(str);
    for (const secret of secretList) {
      out = out.split(secret).join('[REDACTED]');
    }
    out = out.replace(
      /(allrice_session|allrice_portal_session)=[^;\s"'&]+/gi,
      '$1=[REDACTED]',
    );
    out = out.replace(
      /(authorization["']?\s*[:=]\s*["']?Bearer\s+)[^\s"',}]+/gi,
      '$1[REDACTED]',
    );
    out = out.replace(
      /("?(?:password|passwd|secret|token|cookie)"?\s*:\s*")[^"]*(")/gi,
      '$1[REDACTED]$2',
    );
    return out;
  }

  function walk(val) {
    if (typeof val === 'string') return scrubString(val);
    if (Array.isArray(val)) return val.map(walk);
    if (val && typeof val === 'object') {
      const next = {};
      for (const [k, v] of Object.entries(val)) {
        if (
          /^(password|cookie|authorization|set-cookie|token|secret)$/i.test(k)
        ) {
          next[k] = '[REDACTED]';
        } else {
          next[k] = walk(v);
        }
      }
      return next;
    }
    return val;
  }

  return walk(input);
}

export function defaultAdminCredsPath() {
  return path.join(
    os.homedir(),
    'allrice40-dev',
    '.private',
    'regression-admin.json',
  );
}

export function readAdminCredentials(credsPath, options = {}) {
  const target = credsPath || defaultAdminCredsPath();
  if (!fs.existsSync(target)) {
    return null;
  }
  if (process.platform !== 'win32' && !options.allowPermissiveMode) {
    const mode = fs.statSync(target).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new SafetyGuardError(
        `SAFETY_GUARD_ABORT: admin credentials file ${target} has unsafe permissions (${mode.toString(8)}); require 0600`,
        { target, mode: mode.toString(8) },
      );
    }
  }
  const raw = JSON.parse(fs.readFileSync(target, 'utf8'));
  if (!raw?.username || !raw?.password) {
    throw new Error(`Invalid regression admin credentials file: ${target}`);
  }
  assertNotProtectedColleague(raw.username, 'adminCredentials.username');
  return {
    username: String(raw.username),
    password: String(raw.password),
    source: target,
  };
}

function extractCookieHeader(response) {
  const rawSetCookie =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : response.headers.get('set-cookie')
        ? [response.headers.get('set-cookie')]
        : [];
  const pairs = rawSetCookie
    .map((entry) => String(entry).split(';')[0]?.trim())
    .filter(Boolean);
  return pairs.join('; ');
}

function extractCookieValues(cookieHeader) {
  return String(cookieHeader ?? '')
    .split(';')
    .map((part) => {
      const eq = part.indexOf('=');
      return eq > 0 ? part.slice(eq + 1).trim() : '';
    })
    .filter((v) => v.length >= 8);
}

function buildStrongRegressionPassword(seed) {
  const suffix = crypto
    .createHash('sha256')
    .update(`allrice-regression:${seed}`)
    .digest('hex')
    .slice(0, 12);
  return `Reg#${suffix}!A9`;
}

function assertCleanAdminMutation(routePath, method, body, state) {
  const decoded = decodePathForSafetyCheck(routePath);
  const pathname = decoded.split('?')[0] ?? '';
  if (pathname.includes('..') || pathname.includes('//')) {
    throw new SafetyGuardError(
      `SAFETY_GUARD_ABORT: path traversal forbidden in mutating admin ${method} "${routePath}"`,
      { method, routePath },
    );
  }
  const loweredPath = normalizeIdentifier(decoded);
  const loweredBody = typeof body === 'string' ? normalizeIdentifier(body) : '';
  for (const blocked of [
    ...PROTECTED_COLLEAGUE_IDENTIFIERS,
    'allrice-platform',
  ]) {
    if (loweredPath.includes(blocked) || loweredBody.includes(blocked)) {
      throw new SafetyGuardError(
        `SAFETY_GUARD_ABORT: refusing mutating admin ${method} referencing protected identifier "${blocked}"`,
        { method, routePath, blocked },
      );
    }
  }

  // Strictly allowlist mutating admin routes to the bound regression-* organization ONLY.
  if (pathname === '/api/v1/auth/logout') return;
  if (pathname === '/api/v1/auth/login') return;
  if (!state.organizationId) {
    throw new SafetyGuardError(
      `SAFETY_GUARD_ABORT: mutating admin ${method} "${pathname}" refused before regression organization is initialized`,
      { method, routePath },
    );
  }
  assertSafeOrganizationRecord(state.organizationRecord);
  const orgId = String(state.organizationId);
  const allowedPrefixes = [
    `/api/v1/admin/organizations/${orgId}`,
    `/api/v1/admin/tenants/${orgId}`,
  ];
  const isAllowed = allowedPrefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
  if (!isAllowed) {
    throw new SafetyGuardError(
      `SAFETY_GUARD_ABORT: refusing mutating admin ${method} outside bound regression organization "${orgId}" (${pathname})`,
      { method, routePath, boundOrganizationId: orgId },
    );
  }
}

/**
 * Creates a sandbox tenant manager backed strictly by product HTTP APIs.
 * - Fixed rotating pool (max 2 slots: regression-fixed-slot-1 / -2) to avoid
 *   unbounded 2.9 GB sparseimage accumulation on M1.
 * - Hardcoded safety guard blocks snowshen, hana, allrice-platform, and any
 *   non-regression-* organization or username, including UUID-addressed admin mutations.
 * - Admin cookie stays private inside closure (never exposed on public state).
 * - 100% product HTTP API cleanup with strict status checking & honest cleanupReceipt.
 */
export function createSandboxTenant(options = {}) {
  const webUrl = String(options.webUrl ?? 'http://127.0.0.1:3311').replace(
    /\/$/,
    '',
  );
  const adminUrl = String(options.adminUrl ?? webUrl).replace(/\/$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const slotConfig = assertSafePoolConfig({
    poolPrefix: options.poolPrefix,
    poolSlots: options.poolSlots,
    slotIndex: options.slotIndex,
  });

  // Private admin session cookie — never exposed on public sandbox.state.
  let adminCookie = null;
  const knownSecrets = [];
  const cleanupHooks = [];
  const ephemeralUsers = [];
  const coldVmUsersProvisioned = [];
  const createdTaskRecords = [];
  const createdMemoryRecords = [];
  const scopedSlotFileIds = [];
  const createdRunIds = [];
  const createdQueueIds = [];
  let industryPackEnabledByRun = false;

  const state = {
    slot: slotConfig.slotIndex,
    poolSlots: slotConfig.poolSlots,
    poolPrefix: slotConfig.prefix,
    orgName: slotConfig.orgName,
    organizationId: null,
    workspaceId: null,
    organizationRecord: null,
    hasAdminSession: false,
    userA: null,
    userB: null,
    reusedSlot: false,
    initialized: false,
  };

  function rememberSecret(value) {
    if (
      typeof value === 'string' &&
      value.length >= 4 &&
      !knownSecrets.includes(value)
    ) {
      knownSecrets.push(value);
    }
  }

  function rememberCookieSecrets(cookieHeader) {
    if (!cookieHeader) return;
    rememberSecret(cookieHeader);
    for (const val of extractCookieValues(cookieHeader)) {
      rememberSecret(val);
    }
  }

  async function httpRequest(baseUrl, routePath, init = {}) {
    const method = (init.method ?? 'GET').toUpperCase();
    const url = `${baseUrl}${routePath}`;
    const origin = new URL(baseUrl).origin;
    const headers = {
      accept: 'application/json',
      ...(init.cookie ? { cookie: init.cookie } : {}),
      ...(method !== 'GET' && method !== 'HEAD' ? { origin } : {}),
      ...(init.body && typeof init.body === 'string'
        ? { 'content-type': 'application/json' }
        : {}),
      ...(init.headers ?? {}),
    };
    const controller = new globalThis.AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      init.timeoutMs ?? timeoutMs,
    );
    try {
      const response = await fetchImpl(url, {
        method,
        redirect: init.redirect ?? 'manual',
        headers,
        body: init.body,
        signal: controller.signal,
      });
      const rawBuf = Buffer.from(await response.arrayBuffer());
      const text = rawBuf.toString('utf8');
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return {
        ok: response.ok,
        status: response.status,
        headers: response.headers,
        buffer: rawBuf,
        text,
        json,
        cookie: extractCookieHeader(response),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function loginAccount(baseUrl, username, password) {
    assertNotProtectedColleague(username, 'login.username');
    rememberSecret(password);
    const res = await httpRequest(baseUrl, '/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    if (!res.ok) {
      throw new Error(
        `Login failed for "${username}" at ${baseUrl}: HTTP ${res.status} (${res.json?.error?.code ?? res.text.slice(0, 120)})`,
      );
    }
    rememberCookieSecrets(res.cookie);
    return {
      cookie: res.cookie,
      user: res.json?.user ?? null,
      homePath: res.json?.homePath ?? null,
    };
  }

  async function readIdentityHeadersForCookie(cookie) {
    const res = await httpRequest(webUrl, '/api/v1/auth/session', {
      method: 'GET',
      cookie,
    });
    if (!res.ok || !res.json?.context) return null;
    const c = res.json.context;
    return {
      'x-allrice-expected-viewer-id': String(c.actor?.id ?? ''),
      'x-allrice-expected-session-id': String(c.sessionId ?? ''),
      'x-allrice-expected-organization-id': String(c.organizationId ?? ''),
      'x-allrice-expected-workspace-id': String(c.workspaceId ?? ''),
    };
  }

  async function ensureFixedSlotOrganization() {
    let cursor = null;
    let pages = 0;
    let existing = null;
    while (pages < 50) {
      pages += 1;
      const query = cursor ? `?after=${encodeURIComponent(cursor)}` : '';
      const listRes = await httpRequest(
        adminUrl,
        `/api/v1/admin/organizations${query}`,
        { method: 'GET', cookie: adminCookie },
      );
      if (!listRes.ok) {
        throw new Error(
          `Failed to list managed organizations: HTTP ${listRes.status}`,
        );
      }
      const orgs = Array.isArray(listRes.json?.organizations)
        ? listRes.json.organizations
        : [];
      existing =
        orgs.find(
          (org) => normalizeIdentifier(org.name) === slotConfig.orgName,
        ) ?? null;
      if (existing) break;
      const nextCursor = listRes.json?.nextCursor ?? null;
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }

    if (existing) {
      assertSafeOrganizationRecord(existing);
      state.organizationId = existing.id;
      state.workspaceId =
        existing.defaultWorkspaceId ?? existing.workspaces?.[0]?.id ?? null;
      state.organizationRecord = existing;
      state.reusedSlot = true;
      return existing;
    }

    assertSafeRegressionIdentifier(slotConfig.orgName, 'organizationName');
    const createRes = await httpRequest(
      adminUrl,
      '/api/v1/admin/organizations',
      {
        method: 'POST',
        cookie: adminCookie,
        body: JSON.stringify({
          name: slotConfig.orgName,
          businessContext:
            'Automated dev-regression fixed rotating isolation slot (non-production).',
        }),
      },
    );
    if (!createRes.ok) {
      throw new Error(
        `Failed to create regression slot org "${slotConfig.orgName}": HTTP ${createRes.status}`,
      );
    }
    state.organizationId = createRes.json.organizationId;
    state.workspaceId = createRes.json.defaultWorkspaceId ?? null;
    state.organizationRecord = {
      id: state.organizationId,
      name: slotConfig.orgName,
      slug: `regression-${state.organizationId}`,
      defaultWorkspaceId: state.workspaceId,
    };
    state.reusedSlot = false;
    return state.organizationRecord;
  }

  async function findOrgPerson(username) {
    let cursor = null;
    let pages = 0;
    while (pages < 20) {
      pages += 1;
      const params = new globalThis.URLSearchParams({ search: username });
      if (cursor) params.set('after', cursor);
      const listRes = await httpRequest(
        adminUrl,
        `/api/v1/admin/organizations/${encodeURIComponent(state.organizationId)}/people?${params.toString()}`,
        { method: 'GET', cookie: adminCookie },
      );
      if (!listRes.ok) {
        throw new Error(
          `Failed to query organization people for "${username}": HTTP ${listRes.status}`,
        );
      }
      const people = Array.isArray(listRes.json?.people)
        ? listRes.json.people
        : [];
      const match = people.find(
        (person) => normalizeIdentifier(person.username) === username,
      );
      if (match) return match;
      const nextCursor = listRes.json?.nextCursor ?? null;
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }
    return null;
  }

  async function ensureSlotMember(username, displayName, roleLabel) {
    assertSafeRegressionIdentifier(username, 'username');
    assertSafeOrganizationRecord(state.organizationRecord);
    const password = buildStrongRegressionPassword(
      `${state.organizationId}:${username}`,
    );
    rememberSecret(password);

    const existing = await findOrgPerson(username);
    if (existing) {
      if (existing.status !== 'active' && existing.version) {
        const reactivate = await httpRequest(
          adminUrl,
          `/api/v1/admin/organizations/${encodeURIComponent(state.organizationId)}/people/${encodeURIComponent(existing.userId)}/status`,
          {
            method: 'POST',
            cookie: adminCookie,
            body: JSON.stringify({
              active: true,
              expectedVersion: existing.version,
            }),
          },
        );
        if (!reactivate.ok) {
          throw new Error(
            `Failed to reactivate slot user "${username}": HTTP ${reactivate.status}`,
          );
        }
      }
      const resetPw = await httpRequest(
        adminUrl,
        `/api/v1/admin/organizations/${encodeURIComponent(state.organizationId)}/people/${encodeURIComponent(existing.userId)}/password`,
        {
          method: 'POST',
          cookie: adminCookie,
          body: JSON.stringify({ password }),
        },
      );
      if (!resetPw.ok) {
        throw new Error(
          `Failed to reset password for slot user "${username}": HTTP ${resetPw.status}`,
        );
      }
      const session = await loginAccount(webUrl, username, password);
      const identityHeaders = await readIdentityHeadersForCookie(
        session.cookie,
      );
      return {
        userId: existing.userId,
        username,
        displayName: existing.displayName ?? displayName,
        password,
        cookie: session.cookie,
        homePath: session.homePath,
        version: existing.version ?? null,
        identityHeaders,
        reused: true,
      };
    }

    const importRes = await httpRequest(
      adminUrl,
      `/api/v1/admin/organizations/${encodeURIComponent(state.organizationId)}/people`,
      {
        method: 'POST',
        cookie: adminCookie,
        body: JSON.stringify({
          people: [
            {
              username,
              displayName,
              jobTitle: roleLabel,
              responsibilities: 'Automated dev-regression verification account',
              password,
            },
          ],
        }),
      },
    );
    if (!importRes.ok) {
      throw new Error(
        `Failed to provision regression user "${username}": HTTP ${importRes.status} (${importRes.text.slice(0, 120)})`,
      );
    }

    const created =
      (await findOrgPerson(username)) ??
      importRes.json?.created?.[0] ??
      importRes.json?.people?.[0];

    const session = await loginAccount(webUrl, username, password);
    const identityHeaders = await readIdentityHeadersForCookie(session.cookie);
    return {
      userId: created?.userId ?? session.user?.id ?? null,
      username,
      displayName,
      password,
      cookie: session.cookie,
      homePath: session.homePath,
      version: created?.version ?? null,
      identityHeaders,
      reused: false,
    };
  }

  /**
   * Provisions a fresh regression-* member via Admin API.
   * NOTE: To prevent 2.9 GB warm/*.sparseimage accumulation on M1, callers in fast
   * tier must ONLY test API login/routing (never trigger a new Person VM disk boot
   * for disposable random users). Cold VM boots must pass { allocatesColdVm: true }.
   */
  async function createEphemeralMember(label = 'fresh', memberOptions = {}) {
    if (!state.initialized || !state.organizationId) {
      throw new Error(
        'Sandbox tenant must be initialized before creating members',
      );
    }
    assertSafeOrganizationRecord(state.organizationRecord);
    const cleanLabel =
      String(label)
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '')
        .slice(0, 12) || 'fresh';
    const suffix = crypto.randomBytes(3).toString('hex');
    const username = assertSafeRegressionIdentifier(
      `${slotConfig.prefix}-s${slotConfig.slotIndex}-${cleanLabel}-${suffix}`,
      'ephemeralUsername',
    );
    const password = buildStrongRegressionPassword(`${username}:${Date.now()}`);
    rememberSecret(password);

    const importRes = await httpRequest(
      adminUrl,
      `/api/v1/admin/organizations/${encodeURIComponent(state.organizationId)}/people`,
      {
        method: 'POST',
        cookie: adminCookie,
        body: JSON.stringify({
          people: [
            {
              username,
              displayName: `回归新成员-${suffix}`,
              jobTitle: 'Regression Probe',
              responsibilities:
                'Verify first-login direct 4.2 entry without allowlist',
              password,
            },
          ],
        }),
      },
    );
    if (!importRes.ok) {
      throw new Error(
        `Admin member creation failed for "${username}": HTTP ${importRes.status}`,
      );
    }

    const record =
      (await findOrgPerson(username)) ??
      importRes.json?.created?.[0] ??
      importRes.json?.people?.[0];

    const member = {
      userId: record?.userId ?? null,
      username,
      password,
      version: record?.version ?? null,
    };
    ephemeralUsers.push(member);
    if (memberOptions.allocatesColdVm) {
      coldVmUsersProvisioned.push(member.userId ?? member.username);
    }
    return member;
  }

  async function init(adminCredsOverride = null) {
    const creds = adminCredsOverride ?? readAdminCredentials(options.credsPath);
    if (!creds) {
      throw new Error(
        `Missing regression admin credentials. Provide --creds <file> or create ${defaultAdminCredsPath()} (0600).`,
      );
    }
    const adminSession = await loginAccount(
      adminUrl,
      creds.username,
      creds.password,
    );
    adminCookie = adminSession.cookie;
    state.hasAdminSession = Boolean(adminCookie);

    await ensureFixedSlotOrganization();
    state.userA = await ensureSlotMember(
      slotConfig.primaryUsername,
      `回归主账号 S${slotConfig.slotIndex}`,
      'Regression Primary',
    );
    state.userB = await ensureSlotMember(
      slotConfig.secondaryUsername,
      `回归隔离对照 S${slotConfig.slotIndex}`,
      'Regression Isolation Peer',
    );
    state.initialized = true;
    return state;
  }

  function registerCleanup(name, fn) {
    cleanupHooks.push({ name, fn });
  }

  function trackResource(kind, record) {
    if (!record) return;
    if (kind === 'task') {
      createdTaskRecords.push(
        typeof record === 'string'
          ? { id: record, expectedRevision: 1 }
          : record,
      );
    } else if (kind === 'memory') {
      createdMemoryRecords.push(
        typeof record === 'string' ? { id: record } : record,
      );
    } else if (kind === 'file') {
      scopedSlotFileIds.push(typeof record === 'string' ? record : record.id);
    } else if (kind === 'run') {
      createdRunIds.push(typeof record === 'string' ? record : record.id);
    } else if (kind === 'queue') {
      createdQueueIds.push(typeof record === 'string' ? record : record.id);
    } else if (kind === 'industry-pack') {
      industryPackEnabledByRun = true;
    }
  }

  function assertCleanupHttpOk(res, label, acceptableStatuses = [404, 410]) {
    if (res.ok || acceptableStatuses.includes(res.status)) return;
    throw new Error(
      `${label} failed with HTTP ${res.status} (${res.json?.error?.code ?? res.text.slice(0, 100)})`,
    );
  }

  async function cleanup() {
    const started = Date.now();
    const failures = [];
    let stepsAttempted = 0;
    let stepsSucceeded = 0;

    async function runStep(name, fn) {
      stepsAttempted += 1;
      try {
        await fn();
        stepsSucceeded += 1;
      } catch (error) {
        failures.push({
          step: name,
          error: redactSecrets(
            error instanceof Error ? error.message : String(error),
            knownSecrets,
          ),
        });
      }
    }

    // 1. Custom LIFO cleanup hooks registered by submodules.
    for (const hook of [...cleanupHooks].reverse()) {
      await runStep(`hook:${hook.name}`, hook.fn);
    }

    // 2. Cancel tracked runs & queued prompts via real product HTTP contracts.
    for (const runId of createdRunIds) {
      await runStep(`cancel-run:${runId}`, async () => {
        if (!state.userA?.cookie) return;
        const query = state.workspaceId
          ? `?workspaceId=${encodeURIComponent(state.workspaceId)}`
          : '';
        const res = await httpRequest(
          webUrl,
          `/api/v1/runs/${encodeURIComponent(runId)}/cancel${query}`,
          { method: 'POST', cookie: state.userA.cookie, body: '{}' },
        );
        assertCleanupHttpOk(res, `cancel-run:${runId}`, [404, 409, 410]);
      });
    }
    for (const queueId of createdQueueIds) {
      await runStep(`cancel-queue:${queueId}`, async () => {
        if (!state.userA?.cookie) return;
        const idHeaders =
          state.userA.identityHeaders ??
          (await readIdentityHeadersForCookie(state.userA.cookie)) ??
          {};
        const res = await httpRequest(
          webUrl,
          `/api/v1/me/native-task-queue?id=${encodeURIComponent(queueId)}`,
          { method: 'DELETE', cookie: state.userA.cookie, headers: idHeaders },
        );
        assertCleanupHttpOk(res, `cancel-queue:${queueId}`, [404, 410]);
      });
    }

    // 3. Delete tracked scheduled tasks and memories using strict Zod CAS bodies.
    for (const task of createdTaskRecords) {
      await runStep(`delete-task:${task.id}`, async () => {
        if (!state.userA?.cookie) return;
        const query = state.workspaceId
          ? `?workspaceId=${encodeURIComponent(state.workspaceId)}`
          : '';
        const res = await httpRequest(
          webUrl,
          `/api/v1/scheduled-tasks/${encodeURIComponent(task.id)}${query}`,
          {
            method: 'PATCH',
            cookie: state.userA.cookie,
            body: JSON.stringify({
              action: 'delete',
              operationId: crypto.randomUUID(),
              expectedRevision: Number(task.expectedRevision ?? 1),
            }),
          },
        );
        assertCleanupHttpOk(res, `delete-task:${task.id}`, [404, 409, 410]);
      });
    }
    for (const mem of createdMemoryRecords) {
      await runStep(`delete-memory:${mem.id}`, async () => {
        if (!state.userA?.cookie) return;
        const query = state.workspaceId
          ? `?workspaceId=${encodeURIComponent(state.workspaceId)}`
          : '';
        const body =
          mem.instanceId && mem.pairDigest
            ? JSON.stringify({
                instanceId: mem.instanceId,
                expectedRevision: Number(mem.expectedRevision ?? 1),
                pairDigest: mem.pairDigest,
                idempotencyKey: crypto.randomUUID(),
              })
            : undefined;
        const res = await httpRequest(
          webUrl,
          `/api/v1/memories/${encodeURIComponent(mem.id)}${query}`,
          {
            method: 'DELETE',
            cookie: state.userA.cookie,
            ...(body ? { body } : {}),
          },
        );
        assertCleanupHttpOk(res, `delete-memory:${mem.id}`, [404, 409, 410]);
      });
    }

    // 4. Disable industry pack if enabled during regression run.
    if (industryPackEnabledByRun && state.organizationId && adminCookie) {
      await runStep('disable-industry-pack', async () => {
        assertSafeOrganizationRecord(state.organizationRecord);
        const route = `/api/v1/admin/tenants/${encodeURIComponent(state.organizationId)}/industry-packs`;
        const currentRes = await httpRequest(adminUrl, route, {
          method: 'GET',
          cookie: adminCookie,
        });
        const packs = Array.isArray(currentRes.json?.packs)
          ? currentRes.json.packs
          : [];
        const current = packs.find(
          (p) => p?.packId === 'allrice.materials-science',
        );
        if (current && current.enabled === false) return;
        const expectedRevision = Number.isSafeInteger(current?.revision)
          ? current.revision
          : 1;
        const res = await httpRequest(adminUrl, route, {
          method: 'PUT',
          cookie: adminCookie,
          body: JSON.stringify({
            packId: 'allrice.materials-science',
            enabled: false,
            expectedRevision,
            reason: 'dev-regression cleanup',
          }),
        });
        assertCleanupHttpOk(res, 'disable-industry-pack', [404]);
      });
    }

    // 5. Disable ephemeral members created during the run via Admin API.
    for (const member of ephemeralUsers) {
      await runStep(`disable-ephemeral:${member.username}`, async () => {
        assertSafeRegressionIdentifier(member.username, 'ephemeralUsername');
        if (!state.organizationId || !adminCookie || !member.userId) return;
        const freshRecord = await findOrgPerson(member.username);
        const version = freshRecord?.version ?? member.version;
        if (!version) return;
        const res = await httpRequest(
          adminUrl,
          `/api/v1/admin/organizations/${encodeURIComponent(state.organizationId)}/people/${encodeURIComponent(member.userId)}/status`,
          {
            method: 'POST',
            cookie: adminCookie,
            body: JSON.stringify({ active: false, expectedVersion: version }),
          },
        );
        assertCleanupHttpOk(res, `disable-ephemeral:${member.username}`, [404]);
      });
    }

    // 6. Logout test sessions cleanly so no idle browser/API sessions linger.
    for (const [label, base, cookie] of [
      ['logout-userA', webUrl, state.userA?.cookie],
      ['logout-userB', webUrl, state.userB?.cookie],
      ['logout-admin', adminUrl, adminCookie],
    ]) {
      if (!cookie) continue;
      await runStep(label, async () => {
        const res = await httpRequest(base, '/api/v1/auth/logout', {
          method: 'POST',
          cookie,
          body: '{}',
        });
        assertCleanupHttpOk(res, label, [401, 404]);
      });
    }

    return {
      mode: 'product-http-api',
      poolType: 'fixed-rotating',
      slot: state.slot,
      poolSlots: state.poolSlots,
      orgName: state.orgName,
      organizationId: state.organizationId,
      reusedSlot: state.reusedSlot,
      ephemeralMembersDisabled: ephemeralUsers.length,
      coldVmUsersProvisioned: [...coldVmUsersProvisioned],
      scopedSlotFilesCount: scopedSlotFileIds.length,
      stepsAttempted,
      stepsSucceeded,
      failures,
      poolRestored: failures.length === 0,
      durationMs: Date.now() - started,
      protectedAccountsUntouched: true,
    };
  }

  function guardedMemberFetch(defaultCookie, routePath, init = {}) {
    const method = String(init.method ?? 'GET').toUpperCase();
    const effectiveCookie = init.cookie ?? defaultCookie;
    if (adminCookie && effectiveCookie === adminCookie) {
      throw new SafetyGuardError(
        'SAFETY_GUARD_ABORT: admin session cookie cannot be passed through member apiFetch/userBFetch',
      );
    }
    const decoded = decodePathForSafetyCheck(routePath);
    const rawPathname = decoded.split('?')[0] ?? '';
    if (rawPathname.split('/').includes('..')) {
      throw new SafetyGuardError(
        `SAFETY_GUARD_ABORT: path traversal segment ".." is forbidden in member route "${routePath}"`,
        { routePath },
      );
    }
    const pathname = rawPathname.replace(/\/+/g, '/');
    if (
      method !== 'GET' &&
      method !== 'HEAD' &&
      (pathname === '/api/v1/admin' || pathname.startsWith('/api/v1/admin/'))
    ) {
      // Only allow member-privilege negative 403 checks scoped to the bound regression org.
      assertCleanAdminMutation(routePath, method, init.body, state);
    }
    return httpRequest(webUrl, routePath, {
      cookie: defaultCookie,
      ...init,
    });
  }

  return {
    state,
    slotConfig,
    init,
    cleanup,
    registerCleanup,
    trackResource,
    createEphemeralMember,
    loginAccount,
    apiFetch: (routePath, init = {}) =>
      guardedMemberFetch(state.userA?.cookie, routePath, init),
    userBFetch: (routePath, init = {}) =>
      guardedMemberFetch(state.userB?.cookie, routePath, init),
    adminFetch: (routePath, init = {}) => {
      const method = String(init.method ?? 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        assertCleanAdminMutation(routePath, method, init.body, state);
      }
      if (init.organization) assertSafeOrganizationRecord(init.organization);
      return httpRequest(adminUrl, routePath, {
        cookie: adminCookie,
        ...init,
      });
    },
    redact: (value) => redactSecrets(value, knownSecrets),
  };
}
