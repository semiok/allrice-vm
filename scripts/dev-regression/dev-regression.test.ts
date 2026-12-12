import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { parseArgs, CliArgumentError } from './cli.mjs';
import {
  assertions,
  CaseSkippedError,
  RegressionAssertionError,
} from './core/assertions.mjs';
import { createFeatureGateProber } from './core/feature-gates.mjs';
import { loadRegistry, validateSuite } from './core/registry.mjs';
import { renderHtmlReport, renderMarkdownReport } from './core/reporter.mjs';
import { runRegression } from './core/runner.mjs';
import {
  assertNotProtectedColleague,
  assertSafeOrganizationRecord,
  assertSafePoolConfig,
  assertSafeRegressionIdentifier,
  createSandboxTenant,
  MAX_FIXED_POOL_SLOTS,
  readAdminCredentials,
  redactSecrets,
  SafetyGuardError,
} from './core/sandbox-tenant.mjs';
import { selectSubmodules } from './core/selector.mjs';
import {
  captureVersionSnapshot,
  evaluateVersionLock,
} from './core/version-lock.mjs';
import {
  createWave2TimingCollector,
  parseClientTimingConsoleLine,
  parseServerTimingHeader,
} from './core/wave2-timing.mjs';
import { createSamplePngBuffer } from './core/workbench-helpers.mjs';
import { run as runAutomation } from './modules/base/submodules/automation.mjs';
import { run as runMemory } from './modules/base/submodules/memory.mjs';
import { run as runTeam } from './modules/base/submodules/team.mjs';
import { run as runBrandMediaAssets } from './modules/core/submodules/brandmedia-assets.mjs';
import { run as runAdminInstall } from './modules/materials/submodules/admin-install.mjs';
import { run as runCapabilityToggle } from './modules/materials/submodules/capability-toggle.mjs';
import { run as runCitationL1 } from './modules/materials/submodules/citation-l1.mjs';
import { run as runReviewBoard } from './modules/materials/submodules/review-board.mjs';
import {
  run as runSkillsSmoke,
  verifyMaterialsPhase1Manifest,
} from './modules/materials/submodules/skills-smoke.mjs';
import {
  SEALED_VOLUME_IMAGE_NAMES,
  verifyLocalSciencePacks,
} from './modules/materials/submodules/vm-volumes.mjs';
import { run as runVocationalToggles } from './modules/vocational/submodules/toggles.mjs';

const SUITE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SUITE_ROOT, '../..');
const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer(handler);
  openServers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local mock server');
  }
  return { server, url: `http://127.0.0.1:${addr.port}` };
}

async function readJsonBody(
  req: http.IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('dev-regression registry & static validation', () => {
  it('loads all 5 top-level modules and 23 two-level submodules', () => {
    const registry = loadRegistry({ suiteRoot: SUITE_ROOT });
    expect(registry.modules.map((m) => m.id)).toEqual([
      'core',
      'base',
      'vocational',
      'materials',
      'mobile',
    ]);
    const counts = Object.fromEntries(
      registry.modules.map((m) => [m.id, m.submodules.length]),
    );
    expect(counts).toEqual({
      core: 4,
      base: 5,
      vocational: 3,
      materials: 7,
      mobile: 4,
    });
    expect(registry.submodulesById.size).toBe(23);
    expect(registry.modulesById.get('materials')?.packId).toBe(
      'allrice.materials-science',
    );
    expect(
      registry.submodulesById.get('materials.review-board')?.featureGate,
    ).toBe('science-review-board');
    expect(
      registry.submodulesById.get('materials.citation-l1')?.featureGate,
    ).toBe('science-citation-l1');
  });

  it('passes all 7 static validation checks on the real suite', () => {
    const report = validateSuite({
      suiteRoot: SUITE_ROOT,
      repoRoot: REPO_ROOT,
    });
    expect(report.errors).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.stats.modules).toBe(5);
    expect(report.stats.submodules).toBe(23);
    expect(report.stats.cases).toBeGreaterThanOrEqual(50);
  });

  it('rejects duplicate aliases, missing ctx.case parity, dependency cycles, missing sourceRefs, and security/privacy redlines', () => {
    const tmp = makeTempDir('dev-reg-validate-');
    fs.mkdirSync(path.join(tmp, 'schema'), { recursive: true });
    fs.copyFileSync(
      path.join(SUITE_ROOT, 'schema/module.schema.json'),
      path.join(tmp, 'schema/module.schema.json'),
    );
    fs.mkdirSync(path.join(tmp, 'modules/alpha/submodules'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmp, 'modules/alpha/module.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          id: 'alpha',
          name: 'Alpha',
          description: 'Fixture module',
          order: 1,
          owner: 'qa',
          submodules: [
            {
              id: 'alpha.one',
              name: 'One',
              aliases: ['dup'],
              riskLevel: 'normal',
              tier: 'both',
              tags: ['alpha'],
              dependsOn: ['alpha.two'],
              cleanupPolicy: 'readonly',
              estimatedSeconds: { fast: 5, full: 10 },
              entry: './submodules/one.mjs',
              cases: [
                {
                  id: 'case-missing-in-code',
                  title: 'Missing in code',
                  tier: 'fast',
                  sourceRefs: ['does/not/exist.ts'],
                },
              ],
            },
            {
              id: 'alpha.two',
              name: 'Two',
              aliases: ['dup'],
              riskLevel: 'normal',
              tier: 'both',
              tags: ['alpha'],
              dependsOn: ['alpha.one'],
              cleanupPolicy: 'readonly',
              estimatedSeconds: { fast: 5, full: 10 },
              entry: './submodules/two.mjs',
              cases: [
                {
                  id: 'case-two',
                  title: 'Two',
                  tier: 'fast',
                  sourceRefs: ['package.json'],
                },
              ],
            },
          ],
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(tmp, 'modules/alpha/submodules/one.mjs'),
      `import pg from 'pg';\nimport { execSync } from 'node:child_process';\nexport async function run(ctx) { void pg; execSync('psql -c "SELECT 1"'); const bad = 'snowshen'; void bad; await ctx.case('undeclared-case', async () => {}); }\n`,
    );
    fs.writeFileSync(
      path.join(tmp, 'modules/alpha/submodules/two.mjs'),
      `export async function run(ctx) { await ctx.case('case-two', async () => {}); }\n`,
    );

    const res = validateSuite({ suiteRoot: tmp, repoRoot: REPO_ROOT });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('Alias collision "dup"'))).toBe(
      true,
    );
    expect(res.errors.some((e) => e.includes('missing ctx.case'))).toBe(true);
    expect(
      res.errors.some((e) => e.includes('not declared in module.json')),
    ).toBe(true);
    expect(
      res.errors.some((e) => e.includes('Dependency cycle detected')),
    ).toBe(true);
    expect(res.errors.some((e) => e.includes('missing sourceRef'))).toBe(true);
    expect(res.errors.some((e) => e.includes('direct PostgreSQL driver'))).toBe(
      true,
    );
    expect(res.errors.some((e) => e.includes('direct psql CLI bypass'))).toBe(
      true,
    );
    expect(res.errors.some((e) => e.includes('Privacy redline'))).toBe(true);
  });
});

describe('dev-regression selector, CLI arg validation & dependency planner', () => {
  const registry = loadRegistry({ suiteRoot: SUITE_ROOT });

  it('resolves aliases, exact submodules, top-level modules, packs, tags, exclusions, and setup DAG', () => {
    const teamPlan = selectSubmodules(registry, {
      modules: 'team',
      tier: 'fast',
    });
    expect(teamPlan.selectedIds).toEqual(['base.team']);
    expect(teamPlan.setupIds).toEqual(['core.auth-entry', 'base.employees']);
    expect(teamPlan.executionOrder).toEqual([
      'core.auth-entry',
      'base.employees',
      'base.team',
    ]);

    const packPlan = selectSubmodules(registry, {
      pack: 'allrice.materials-science',
      tier: 'full',
    });
    expect(packPlan.selectedIds).toHaveLength(7);
    expect(
      packPlan.selectedIds.every((id) => id.startsWith('materials.')),
    ).toBe(true);

    const tagPlan = selectSubmodules(registry, {
      tag: 'high-risk',
      tier: 'fast',
    });
    expect(tagPlan.selectedIds).toContain('core.auth-entry');
    expect(tagPlan.selectedIds).toContain('base.team');
    expect(tagPlan.selectedIds).toContain('materials.vm-volumes');
    expect(tagPlan.selectedIds).toContain('mobile.chat-sticky');

    const excludedPlan = selectSubmodules(registry, {
      all: true,
      exclude: 'mobile,materials.vm-volumes',
      tier: 'fast',
    });
    expect(excludedPlan.selectedIds).toHaveLength(18);
    expect(excludedPlan.selectedIds).not.toContain('materials.vm-volumes');
    expect(
      excludedPlan.selectedIds.some((id) => id.startsWith('mobile.')),
    ).toBe(false);
  });

  it('rejects unknown selectors, invalid tiers, unknown CLI flags, and missing flag values', () => {
    expect(() =>
      selectSubmodules(registry, { modules: 'nonexistent.sub' }),
    ).toThrow(/Unknown selector/);
    expect(() => selectSubmodules(registry, { tier: 'turbo' })).toThrow(
      /Invalid tier/,
    );
    expect(() => parseArgs(['run', '--module', 'base.team'])).toThrow(
      CliArgumentError,
    );
    expect(() => parseArgs(['run', '--pool-slots'])).toThrow(CliArgumentError);
  });
});

describe('dev-regression sandbox-tenant safety guardrails & fixed rotating pool', () => {
  it('hard-blocks protected colleague accounts, control plane, non-regression names, oversized pools, and non-0600 creds files', () => {
    for (const forbidden of [
      'snowshen',
      'SnowShen',
      'regression-snowshen',
      'hana',
      'HANA',
      'regression-hana-test',
      'allrice-platform',
      'admin',
      'acme-corp',
      '',
    ]) {
      expect(() =>
        assertSafeRegressionIdentifier(forbidden, 'username'),
      ).toThrow(SafetyGuardError);
    }

    expect(() => assertNotProtectedColleague('snowshen')).toThrow(
      SafetyGuardError,
    );
    expect(() => assertNotProtectedColleague('HANA')).toThrow(SafetyGuardError);
    expect(assertNotProtectedColleague('platform-admin')).toBe(
      'platform-admin',
    );

    expect(() =>
      assertSafeOrganizationRecord({
        id: 'org-1',
        name: 'Real Customer Co',
        slug: 'real-customer',
      }),
    ).toThrow(SafetyGuardError);
    expect(
      assertSafeOrganizationRecord({
        id: 'org-2',
        name: 'regression-fixed-slot-1',
        slug: 'company-abc',
      }),
    ).toBe(true);

    expect(() =>
      assertSafePoolConfig({
        poolPrefix: 'regression-fixed',
        poolSlots: MAX_FIXED_POOL_SLOTS + 1,
      }),
    ).toThrow(SafetyGuardError);

    // Non-0600 credentials file must be rejected on POSIX (P3-1).
    const credDir = makeTempDir('dev-reg-creds-');
    const badCreds = path.join(credDir, 'creds-open.json');
    fs.writeFileSync(
      badCreds,
      JSON.stringify({ username: 'platform-admin', password: 'pw' }),
      { mode: 0o644 },
    );
    fs.chmodSync(badCreds, 0o644);
    expect(() => readAdminCredentials(badCreds)).toThrow(SafetyGuardError);

    const goodCreds = path.join(credDir, 'creds-0600.json');
    fs.writeFileSync(
      goodCreds,
      JSON.stringify({ username: 'platform-admin', password: 'pw' }),
      { mode: 0o600 },
    );
    fs.chmodSync(goodCreds, 0o600);
    expect(readAdminCredentials(goodCreds)?.username).toBe('platform-admin');
  });

  it('paginates fixed slots, blocks UUID/traversal admin mutations, enforces honest HTTP API cleanup, and keeps adminCookie private', async () => {
    const apiLog: Array<{
      method: string;
      path: string;
      query: string;
      headers: http.IncomingHttpHeaders;
      body: Record<string, unknown>;
    }> = [];
    let failDeleteMemory = false;

    const { url } = await startMockServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = req.method ?? 'GET';
      const body = await readJsonBody(req);
      apiLog.push({
        method,
        path: reqUrl.pathname,
        query: reqUrl.search,
        headers: req.headers,
        body,
      });

      if (reqUrl.pathname === '/api/v1/auth/login' && method === 'POST') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': `allrice_session=tok-${String(body.username)}-secretvalue; HttpOnly; Path=/`,
        });
        res.end(
          JSON.stringify({
            user: { id: `u-${String(body.username)}` },
            homePath: '/chatflow/4.0',
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/api/v1/auth/session' && method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            context: {
              actor: { id: 'viewer-u1' },
              sessionId: 'sess-u1',
              organizationId: 'org-slot-1',
              workspaceId: 'ws-slot-1',
            },
          }),
        );
        return;
      }
      if (
        reqUrl.pathname === '/api/v1/admin/organizations' &&
        method === 'GET'
      ) {
        // Test cursor pagination: slot-1 lives on page 2!
        const after = reqUrl.searchParams.get('after');
        res.writeHead(200, { 'content-type': 'application/json' });
        if (!after) {
          res.end(
            JSON.stringify({
              organizations: [
                {
                  id: 'other-customer-org',
                  name: 'Customer Corp',
                  slug: 'customer-corp',
                },
              ],
              nextCursor: 'cursor-page-2',
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              organizations: [
                {
                  id: 'org-slot-1',
                  name: 'regression-fixed-slot-1',
                  slug: 'company-slot-1',
                  defaultWorkspaceId: 'ws-slot-1',
                },
              ],
              nextCursor: null,
            }),
          );
        }
        return;
      }
      if (
        reqUrl.pathname === '/api/v1/admin/organizations/org-slot-1/people' &&
        method === 'GET'
      ) {
        const search = reqUrl.searchParams.get('search') ?? '';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            people: search
              ? [
                  {
                    userId: `uid-${search}`,
                    username: search,
                    displayName: search,
                    status: 'active',
                    version: 'a'.repeat(32),
                  },
                ]
              : [],
            nextCursor: null,
          }),
        );
        return;
      }
      if (
        reqUrl.pathname === '/api/v1/admin/organizations/org-slot-1/people' &&
        method === 'POST'
      ) {
        const people = Array.isArray(body.people) ? body.people : [];
        const first = (people[0] ?? {}) as Record<string, unknown>;
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            created: [
              {
                userId: `uid-${String(first.username)}`,
                username: first.username,
                displayName: first.displayName,
              },
            ],
          }),
        );
        return;
      }
      if (
        reqUrl.pathname.startsWith('/api/v1/memories/') &&
        method === 'DELETE'
      ) {
        if (failDeleteMemory) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'DB_ERROR' } }));
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    const sandbox = createSandboxTenant({
      webUrl: url,
      adminUrl: url,
      poolSlots: 2,
      slotIndex: 1,
    });

    await expect(
      sandbox.loginAccount(url, 'snowshen', 'any-password'),
    ).rejects.toThrow(SafetyGuardError);

    const state = await sandbox.init({
      username: 'platform-admin',
      password: 'SuperSecretAdminPassword!99',
    });
    expect(state.reusedSlot).toBe(true);
    expect(state.organizationId).toBe('org-slot-1');
    expect(state.hasAdminSession).toBe(true);
    // Admin cookie MUST NOT be exposed on public state (P0-1).
    expect('adminCookie' in state).toBe(false);
    expect(
      apiLog.some(
        (e) => e.method === 'POST' && e.path === '/api/v1/admin/organizations',
      ),
    ).toBe(false);

    // P0-1: Mutating UUID-addressed routes outside bound org-slot-1 MUST hard-abort even without init.organization!
    expect(() =>
      sandbox.adminFetch(
        '/api/v1/admin/organizations/other-customer-org/people/victim-uuid/status',
        { method: 'POST', body: JSON.stringify({ active: false }) },
      ),
    ).toThrow(SafetyGuardError);
    expect(() =>
      sandbox.adminFetch(
        '/api/v1/admin/tenants/allrice-platform/industry-packs',
        { method: 'PUT', body: '{}' },
      ),
    ).toThrow(SafetyGuardError);
    expect(() =>
      sandbox.adminFetch(
        '/api/v1/admin/organizations/org-slot-1/../other-customer-org/people',
        { method: 'POST', body: '{}' },
      ),
    ).toThrow(SafetyGuardError);
    expect(() =>
      sandbox.adminFetch('/api/v1/admin/organizations/org-slot-1/people', {
        method: 'POST',
        body: JSON.stringify({ people: [{ username: 'snowshen' }] }),
      }),
    ).toThrow(SafetyGuardError);
    expect(() =>
      sandbox.apiFetch(
        '/api/v1/admin/tenants/other-customer-org/industry-packs',
        {
          method: 'PUT',
          body: '{}',
        },
      ),
    ).toThrow(SafetyGuardError);
    // P3-1: Repeated slashes or ".." traversal on member routes must also hard-abort.
    expect(() =>
      sandbox.apiFetch('//api/v1/admin/organizations/other/people', {
        method: 'POST',
        body: '{}',
      }),
    ).toThrow(SafetyGuardError);
    expect(() =>
      sandbox.apiFetch('/api/v1/memories/../admin/organizations/other/people', {
        method: 'POST',
        body: '{}',
      }),
    ).toThrow(SafetyGuardError);

    const ephemeral = await sandbox.createEphemeralMember('direct42');
    expect(ephemeral.username).toMatch(/^regression-fixed-s1-direct42-/);

    sandbox.trackResource('run', 'run-1');
    sandbox.trackResource('queue', 'q-1');
    sandbox.trackResource('task', { id: 'task-1', expectedRevision: 3 });
    sandbox.trackResource('memory', {
      id: 'mem-1',
      instanceId: 'emp-1',
      expectedRevision: 2,
      pairDigest: 'a'.repeat(64),
    });
    sandbox.trackResource('file', 'file-1');
    sandbox.trackResource('industry-pack', 'allrice.materials-science');

    const receipt = await sandbox.cleanup();
    expect(receipt.mode).toBe('product-http-api');
    expect(receipt.poolRestored).toBe(true);
    expect(receipt.protectedAccountsUntouched).toBe(true);
    expect(receipt.ephemeralMembersDisabled).toBe(1);
    expect(receipt.scopedSlotFilesCount).toBe(1);

    // Verify exact real API contracts used during cleanup (P1-1).
    const cancelRun = apiLog.find(
      (e) => e.path === '/api/v1/runs/run-1/cancel',
    );
    expect(cancelRun?.query).toContain('workspaceId=ws-slot-1');

    const cancelQueue = apiLog.find(
      (e) => e.method === 'DELETE' && e.path === '/api/v1/me/native-task-queue',
    );
    expect(cancelQueue?.headers['x-allrice-expected-viewer-id']).toBe(
      'viewer-u1',
    );
    expect(cancelQueue?.headers['x-allrice-expected-session-id']).toBe(
      'sess-u1',
    );

    const delTask = apiLog.find(
      (e) =>
        e.method === 'PATCH' && e.path === '/api/v1/scheduled-tasks/task-1',
    );
    expect(delTask?.query).toContain('workspaceId=ws-slot-1');
    expect(delTask?.body.action).toBe('delete');
    expect(delTask?.body.expectedRevision).toBe(3);
    expect(typeof delTask?.body.operationId).toBe('string');

    const delMem = apiLog.find(
      (e) => e.method === 'DELETE' && e.path === '/api/v1/memories/mem-1',
    );
    expect(delMem?.query).toContain('workspaceId=ws-slot-1');
    expect(delMem?.body.expectedRevision).toBe(2);
    expect(delMem?.body.pairDigest).toBe('a'.repeat(64));

    // Must NOT call nonexistent DELETE /api/v1/workbench/files/file-1 (HTTP 405).
    expect(
      apiLog.some(
        (e) =>
          e.method === 'DELETE' && e.path.startsWith('/api/v1/workbench/files'),
      ),
    ).toBe(false);

    // Verify honest failure reporting when cleanup HTTP returns 500 (P1-1).
    failDeleteMemory = true;
    sandbox.trackResource('memory', {
      id: 'mem-fail',
      instanceId: 'emp-1',
      expectedRevision: 1,
      pairDigest: 'b'.repeat(64),
    });
    const failedReceipt = await sandbox.cleanup();
    expect(failedReceipt.poolRestored).toBe(false);
    expect(
      failedReceipt.failures.some((f) => f.step === 'delete-memory:mem-fail'),
    ).toBe(true);

    // Standalone cookie token values must also be redacted (P1-3).
    const scrubbed = sandbox.redact(
      'leaked tok-platform-admin-secretvalue and SuperSecretAdminPassword!99',
    ) as string;
    expect(scrubbed).not.toContain('tok-platform-admin-secretvalue');
    expect(scrubbed).not.toContain('SuperSecretAdminPassword!99');

    const redacted = redactSecrets(
      {
        msg: 'cookie allrice_session=abc123456789 password SecretValue99',
        password: 'raw',
      },
      ['SecretValue99'],
    ) as Record<string, string>;
    expect(redacted.password).toBe('[REDACTED]');
    expect(redacted.msg).not.toContain('SecretValue99');
    expect(redacted.msg).not.toContain('abc123456789');
  });
});

describe('dev-regression feature-gates, version-lock, wave2-timing & assertions', () => {
  it('gracefully marks PR-2 gates as SKIP when routes return 404 and activates when deployed', async () => {
    const gatedServer = await startMockServer((req, res) => {
      if (req.url === '/api/v1/saas/capabilities') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ capabilities: {} }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'NOT_FOUND' }));
    });
    const gatedProber = createFeatureGateProber({ webUrl: gatedServer.url });
    const rb = await gatedProber.check('science-review-board');
    const cit = await gatedProber.check('science-citation-l1');
    expect(rb.available).toBe(false);
    expect(rb.reason).toContain('SKIP (gated: PR-2)');
    expect(cit.available).toBe(false);
    expect(cit.reason).toContain('SKIP (gated: PR-2)');

    const liveServer = await startMockServer((req, res) => {
      if (req.url === '/api/v1/saas/capabilities') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            capabilities: { scienceReviewBoard: true, scienceCitationL1: true },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const liveProber = createFeatureGateProber({ webUrl: liveServer.url });
    expect((await liveProber.check('science-review-board')).available).toBe(
      true,
    );
    expect((await liveProber.check('science-citation-l1')).available).toBe(
      true,
    );
  });

  it('validates Web/Worker SHA consistency and detects VERSION_DRIFT', async () => {
    const shaA = '34865d9295df20a3f03d74f176a944035115fc63';
    const shaB = 'b8abe3a680000000000000000000000000000000';
    let currentSha = shaA;
    const { url } = await startMockServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ready',
          identity: { sourceSha: currentSha, bootId: 'boot-1' },
        }),
      );
    });

    const s1 = await captureVersionSnapshot({ webUrl: url, workerUrl: url });
    const s2 = await captureVersionSnapshot({ webUrl: url, workerUrl: url });
    const okLock = evaluateVersionLock(s1, s2, '34865d929');
    expect(okLock.ok).toBe(true);
    expect(okLock.code).toBe('SHA_LOCKED');

    currentSha = shaB;
    const s3 = await captureVersionSnapshot({ webUrl: url, workerUrl: url });
    const driftLock = evaluateVersionLock(s1, s3, '34865d929');
    expect(driftLock.ok).toBe(false);
    expect(driftLock.code).toBe('VERSION_DRIFT');
  });

  it('parses zero-PII Server-Timing, client-timing, first-paint HTML, PNG bytes, and geometry assertions', () => {
    const st = parseServerTimingHeader(
      'auth;dur=12.4, prepare;dur=5.1, bootstrap;dur=18.2, assets;dur=3.0, appearance;dur=1.2, ssr;dur=41.5',
    );
    expect(st.hasPii).toBe(false);
    expect(st.metrics.ssr?.durMs).toBe(41.5);

    const piiSt = parseServerTimingHeader('auth;desc="user@example.com";dur=1');
    expect(piiSt.hasPii).toBe(true);

    const collector = createWave2TimingCollector();
    collector.recordConsoleLine(
      '[d-entry.client-timing] {"postNavToEditableMs":3420,"cacheReceipt":"hit"}',
    );
    expect(
      parseClientTimingConsoleLine(
        '[d-entry.client-timing] stage=ws-admitted ms=420',
      ),
    ).toEqual({
      stage: 'ws-admitted',
      ms: 420,
    });
    expect(collector.summarize().cacheReceipts.hit).toBe(1);

    assertions.noHorizontalOverflow(
      { scrollWidth: 390, clientWidth: 390 },
      390,
    );
    expect(() =>
      assertions.noHorizontalOverflow(
        { scrollWidth: 412, clientWidth: 390 },
        390,
      ),
    ).toThrow(RegressionAssertionError);

    assertions.stickyTopZero({ top: 0.4 }, 1);
    expect(() => assertions.stickyTopZero({ top: -48 }, 1)).toThrow(
      RegressionAssertionError,
    );

    assertions.heroNotClipped(72, 54);
    expect(() => assertions.heroNotClipped(30, 54)).toThrow(
      RegressionAssertionError,
    );

    assertions.noTransformHeader({
      'Cache-Control': 'private, no-store, no-transform',
    });
    expect(() =>
      assertions.noTransformHeader({ 'Cache-Control': 'private, no-store' }),
    ).toThrow(RegressionAssertionError);

    assertions.zeroRunSubmitted({ submitCount: 0, runCount: 0 });
    expect(() =>
      assertions.zeroRunSubmitted({ submitCount: 1, runCount: 0 }),
    ).toThrow(RegressionAssertionError);

    const html =
      '<html><body><script>(fn)(doc,null)</script><script>(fn)(doc,{"choice":"dark"})</script><main>ok</main></body></html>';
    const fp = assertions.parseFirstPaintScripts(html);
    expect(fp.defaultFirst).toBe(true);
    expect(fp.workspace?.choice).toBe('dark');

    const pngInfo = assertions.validatePngBytes(createSamplePngBuffer());
    expect(pngInfo.width).toBe(1);
    expect(pngInfo.height).toBe(1);
    expect(() => assertions.validatePngBytes(Buffer.from('not-a-png'))).toThrow(
      RegressionAssertionError,
    );
    expect(() =>
      assertions.noHostPathOrSecretLeak('/Users/alice/secret'),
    ).toThrow(RegressionAssertionError);
  });
});

describe('materials.vm-volumes & materials.skills-smoke manifest verification', () => {
  it('validates synthetic 26 .ext4 + 1180 manifests + M5-COPY-MANIFEST + env/data policy and catches tampering', () => {
    const dir = makeTempDir('dev-reg-science-packs-');
    fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'manifests'), { recursive: true });

    const sealedImages = Object.entries(SEALED_VOLUME_IMAGE_NAMES).map(
      ([artifactId, name]) => ({
        name,
        kind: name.startsWith('materials-env-') ? 'env' : 'data',
        artifactId,
      }),
    );
    const extraImages = [
      ...Array.from({ length: 5 }, (_, i) => ({
        name: `materials-env-extra-${String(i).padStart(2, '0')}.ext4`,
        kind: 'env',
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        name: `materials-data-extra-${String(i).padStart(2, '0')}.ext4`,
        kind: 'data',
      })),
    ];
    const allSpecs = [...sealedImages, ...extraImages];
    expect(allSpecs).toHaveLength(26);

    const images: Array<{ name: string; bytes: number; sha256: string }> = [];
    const fsckRows: Array<{
      name: string;
      bytes: number;
      size_match_m5: boolean;
    }> = [];
    for (let i = 0; i < allSpecs.length; i += 1) {
      const spec = allSpecs[i]!;
      const payload = Buffer.from(`ext4-fixture-${i}-${spec.name}`);
      const sha256 = String(i).padStart(64, 'a');
      fs.writeFileSync(path.join(dir, 'images', spec.name), payload);
      fs.writeFileSync(
        path.join(dir, 'manifests', `${spec.name}.json`),
        JSON.stringify({
          name: spec.name,
          kind: spec.kind,
          bytes: payload.length,
          sha256,
        }),
      );
      images.push({ name: spec.name, bytes: payload.length, sha256 });
      fsckRows.push({
        name: spec.name,
        bytes: payload.length,
        size_match_m5: true,
      });
    }
    for (let j = 0; j < 1154; j += 1) {
      fs.writeFileSync(
        path.join(dir, 'manifests', `download-extra-${j}.json`),
        '{}',
      );
    }
    fs.writeFileSync(
      path.join(dir, 'M5-COPY-MANIFEST.json'),
      JSON.stringify({ copied_at: '2026-12-11T04:57:03Z', count: 26, images }),
    );
    fs.writeFileSync(
      path.join(dir, 'M1-E2FSCK.json'),
      JSON.stringify({ count: 26, total_gb: 90.37, rows: fsckRows }),
    );

    const packManifestPath = path.join(
      REPO_ROOT,
      'skills/industry/materials-phase1/pack-manifest.json',
    );
    const ok = verifyLocalSciencePacks(dir, { packManifestPath });
    expect(ok.errors).toEqual([]);
    expect(ok.ok).toBe(true);
    expect(ok.summary?.imageCount).toBe(26);
    expect(ok.summary?.manifestCount).toBe(1180);
    expect(ok.summary?.envCount).toBe(11);
    expect(ok.summary?.dataCount).toBe(15);
    expect(ok.summary?.fsckVerified).toBe(true);
    expect(ok.summary?.policyChecked).toBe(20);
    expect(ok.summary?.sealedArtifactsVerified).toBe(16);
    expect([...(ok.summary?.pendingArtifacts ?? [])].sort()).toEqual([
      'chem-eam',
      'chem-lammps',
      'chem-mlip-cpu',
      'chem-qe',
    ]);

    // Missing explicit packManifestPath -> must fail closed (never silently skipped).
    const missingManifest = verifyLocalSciencePacks(dir, {
      packManifestPath: path.join(dir, 'nonexistent-pack-manifest.json'),
    });
    expect(missingManifest.ok).toBe(false);
    expect(
      missingManifest.errors.some((e) => e.includes('Pack manifest not found')),
    ).toBe(true);

    // Replace one sealed image with an unmapped dummy image (still 26 total) -> must fail closed!
    const missingSealedDir = makeTempDir('dev-reg-missing-sealed-');
    fs.cpSync(dir, missingSealedDir, { recursive: true });
    const dummyName = 'materials-env-dummy-replacement.ext4';
    const replacedName = SEALED_VOLUME_IMAGE_NAMES['materials-crystal'];
    fs.renameSync(
      path.join(missingSealedDir, 'images', replacedName),
      path.join(missingSealedDir, 'images', dummyName),
    );
    const oldManifest = JSON.parse(
      fs.readFileSync(
        path.join(missingSealedDir, 'manifests', `${replacedName}.json`),
        'utf8',
      ),
    );
    fs.writeFileSync(
      path.join(missingSealedDir, 'manifests', `${dummyName}.json`),
      JSON.stringify({ ...oldManifest, name: dummyName }),
    );
    fs.writeFileSync(
      path.join(missingSealedDir, 'M5-COPY-MANIFEST.json'),
      JSON.stringify({
        copied_at: '2026-12-11T04:57:03Z',
        count: 26,
        images: images.map((img) =>
          img.name === replacedName ? { ...img, name: dummyName } : img,
        ),
      }),
    );
    fs.writeFileSync(
      path.join(missingSealedDir, 'M1-E2FSCK.json'),
      JSON.stringify({
        count: 26,
        total_gb: 90.37,
        rows: fsckRows.map((row) =>
          row.name === replacedName ? { ...row, name: dummyName } : row,
        ),
      }),
    );
    const missingSealed = verifyLocalSciencePacks(missingSealedDir, {
      packManifestPath,
    });
    expect(missingSealed.ok).toBe(false);
    expect(
      missingSealed.errors.some((e) =>
        e.includes(
          'Sealed readOnlyVolume "materials-crystal" requires missing',
        ),
      ),
    ).toBe(true);

    // Tamper 1 image size -> must fail-closed.
    fs.appendFileSync(path.join(dir, 'images', images[0]!.name), 'extra');
    const tampered = verifyLocalSciencePacks(dir, { packManifestPath });
    expect(tampered.ok).toBe(false);
    expect(tampered.errors.some((e) => e.includes('byte size mismatch'))).toBe(
      true,
    );

    // Missing packs dir -> fail-closed diagnostic.
    const missing = verifyLocalSciencePacks(path.join(dir, 'does-not-exist'));
    expect(missing.ok).toBe(false);
    expect(missing.present).toBe(false);

    // Real 10 phase-1 materials skills manifest parity.
    const phase1 = verifyMaterialsPhase1Manifest(REPO_ROOT);
    expect(phase1.errors).toEqual([]);
    expect(phase1.ok).toBe(true);
    expect(phase1.skills).toHaveLength(10);
  });
});

describe('dev-regression reporter security (symlink & XSS hardening)', () => {
  it('blocks symlink screenshot escape and non-PNG files from being embedded in report.html', () => {
    const outDir = makeTempDir('dev-reg-symlink-');
    const secretFile = path.join(outDir, 'secret-admin.json');
    fs.writeFileSync(secretFile, '{"password":"TOP_SECRET_SHOULD_NOT_EMBED"}');
    fs.mkdirSync(path.join(outDir, 'screenshots'), { recursive: true });
    fs.symlinkSync(secretFile, path.join(outDir, 'screenshots', 'escape.png'));
    fs.writeFileSync(
      path.join(outDir, 'screenshots', 'not-png.png'),
      'plain text pretending to be png',
    );
    fs.writeFileSync(
      path.join(outDir, 'screenshots', 'valid.png'),
      createSamplePngBuffer(),
    );

    const summary = {
      runId: "run'1",
      ok: false,
      tier: 'fast',
      targetMode: 'dev',
      durationMs: 100,
      finishedAt: '2026-12-11T00:00:00Z',
      counts: {
        totalSubmodules: 1,
        passedSubmodules: 0,
        failedSubmodules: 1,
        skippedSubmodules: 0,
        executedSubmodules: 1,
        totalCases: 3,
        passedCases: 0,
        failedCases: 3,
        skippedCases: 0,
        consoleErrorCount: 0,
        http5xxCount: 0,
      },
      versionLock: { ok: true, code: 'SHA_LOCKED', shortSha: '34865d929' },
      cleanupReceipt: {
        orgName: 'regression-fixed-slot-1',
        poolRestored: true,
        stepsSucceeded: 1,
        stepsAttempted: 1,
      },
      wave2Timing: {
        serverTimingCount: 0,
        latestServerTiming: { ssr: { durMs: '<img src=x onerror=alert(1)>' } },
        cacheReceipts: { hit: 0, fallbackFull: 0 },
      },
      modules: [
        {
          id: 'base',
          name: 'Base',
          submodules: [
            {
              id: 'base.team',
              name: 'Team',
              status: 'fail',
              note: 'failed',
              durationMs: 10,
              cases: [
                {
                  id: 'c1',
                  title: 'symlink escape',
                  status: 'fail',
                  screenshot: 'screenshots/escape.png',
                },
                {
                  id: 'c2',
                  title: 'non-png',
                  status: 'fail',
                  screenshot: 'screenshots/not-png.png',
                },
                {
                  id: 'c3',
                  title: 'valid png',
                  status: 'fail',
                  screenshot: 'screenshots/valid.png',
                },
              ],
            },
          ],
        },
      ],
    };

    const html = renderHtmlReport(summary, outDir);
    const leakedB64 = Buffer.from(
      '{"password":"TOP_SECRET_SHOULD_NOT_EMBED"}',
    ).toString('base64');
    expect(html).not.toContain(leakedB64);
    expect(html).not.toContain(
      Buffer.from('plain text pretending to be png').toString('base64'),
    );
    expect(html).toContain(createSamplePngBuffer().toString('base64'));
    // Escaped title single-quote & safeNum handling in template
    expect(html).toContain('run&#39;1');
    expect(html).toContain('function safeNum');
  });
});

describe('dev-regression end-to-end runner, continue-on-error, HTML/MD reports & CLI', () => {
  it('aborts on SafetyGuardError BEFORE any network calls or creating outDir (P2-4)', async () => {
    const outDir = path.join(
      makeTempDir('dev-reg-prefail-'),
      'should-not-exist',
    );
    let fetchCalls = 0;
    await expect(
      runRegression({
        webUrl: 'http://127.0.0.1:1',
        poolPrefix: 'snowshen',
        outDir,
        skipMemoryCheck: true,
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error('should not fetch');
        },
      }),
    ).rejects.toThrow(SafetyGuardError);
    expect(fetchCalls).toBe(0);
    expect(fs.existsSync(outDir)).toBe(false);
  });

  it('runs multiple submodules with continue-on-error, case isolation, auto-fail on pageerror, PR-2 gated skip, screenshot capture, and CLI subcommands', async () => {
    const sha = '34865d9295df20a3f03d74f176a944035115fc63';
    const { url } = await startMockServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (
        reqUrl.pathname === '/api/health/ready' ||
        reqUrl.pathname === '/health/ready'
      ) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ready',
            identity: { sourceSha: sha, bootId: 'boot-e2e' },
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/api/v1/saas/capabilities') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ capabilities: {} }));
        return;
      }
      if (reqUrl.pathname === '/api/v1/auth/login') {
        const body = await readJsonBody(req);
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': `allrice_session=mock-${String(body.username)}; Path=/`,
        });
        res.end(
          JSON.stringify({
            user: { id: 'u-1' },
            homePath: '/chatflow/4.0',
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/api/v1/auth/session') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            context: {
              actor: { id: 'u-1' },
              sessionId: 'sess-e2e',
              organizationId: 'org-e2e',
              workspaceId: 'ws-e2e',
            },
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/api/v1/admin/organizations') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            organizations: [
              {
                id: 'org-e2e',
                name: 'regression-fixed-slot-1',
                slug: 'regression-e2e',
                defaultWorkspaceId: 'ws-e2e',
              },
            ],
            nextCursor: null,
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/api/v1/admin/organizations/org-e2e/people') {
        const search =
          reqUrl.searchParams.get('search') ?? 'regression-fixed-s1-u1';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            people: [
              {
                userId: `uid-${search}`,
                username: search,
                displayName: search,
                status: 'active',
                version: 'c'.repeat(32),
              },
            ],
            nextCursor: null,
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/api/v1/employee-instances') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            instances: [
              {
                id: 'emp-xiao-a',
                kind: 'general',
                profile: { name: '小 A' },
              },
            ],
          }),
        );
        return;
      }
      if (reqUrl.pathname.includes('/science/')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'NOT_FOUND' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    const outDir = makeTempDir('dev-reg-e2e-out-');
    const executedOrder: string[] = [];

    const fakeBrowserFactory = async () => ({
      newContext: async () => ({
        addCookies: async () => {},
        newPage: async () => ({
          on: () => {},
          screenshot: async ({ path: target }: { path: string }) => {
            fs.writeFileSync(target, createSamplePngBuffer());
          },
        }),
        close: async () => {},
      }),
      close: async () => {},
    });

    const { summary, artifacts } = await runRegression({
      targetMode: 'dev',
      webUrl: url,
      adminUrl: url,
      workerUrl: url,
      tier: 'fast',
      modules: 'base.team,materials.review-board,mobile.chat-sticky',
      slotIndex: 1,
      poolSlots: 2,
      outDir,
      skipMemoryCheck: true,
      adminCredentials: {
        username: 'platform-admin',
        password: 'HiddenSecretForE2E!42',
      },
      browserFactory: fakeBrowserFactory,
      moduleLoader: async (_entryPath: string, sub: { id: string }) => {
        executedOrder.push(sub.id);
        if (sub.id === 'base.team') {
          return {
            async run(ctx: {
              case: (
                id: string,
                fn: (t: {
                  newPage: () => Promise<unknown>;
                  attachMetric: (k: string, v: unknown) => void;
                }) => Promise<void>,
              ) => Promise<void>;
              assert: typeof assertions;
            }) {
              await ctx.case('team-toggle-sync', async (t) => {
                await t.newPage();
                t.attachMetric('debug', 'HiddenSecretForE2E!42');
                ctx.assert.fail(
                  'Silent tool regression </script><img onerror=alert(1)>',
                  'toolSetDelta === 0',
                  'toolSetDelta === -3',
                );
              });
              // Pure API second case that fails must NOT inherit screenshot from Case 1 (P2-1).
              await ctx.case(
                'team-member-directory-and-readonly-sidebar',
                async () => {
                  ctx.assert.fail('pure API fail', '200', '500');
                },
              );
            },
          };
        }
        return {
          async run(ctx: {
            isSetupOnly: boolean;
            case: (id: string, fn: () => Promise<void>) => Promise<void>;
          }) {
            if (ctx.isSetupOnly) return;
            await ctx.case(
              'mobile-view-a-zero-overflow-and-sticky-header',
              async () => {},
            );
          },
        };
      },
    });

    expect(executedOrder).toContain('base.team');
    expect(executedOrder).toContain('mobile.chat-sticky');
    expect(executedOrder).not.toContain('materials.review-board');

    expect(summary.ok).toBe(false);
    expect(summary.versionLock.ok).toBe(true);
    expect(summary.cleanupReceipt.poolRestored).toBe(true);
    expect(summary.counts.failedSubmodules).toBe(1);
    expect(summary.counts.passedSubmodules).toBe(1);
    expect(summary.counts.skippedSubmodules).toBe(1);

    // P2-1: Case 2 (pure API) must NOT inherit Case 1's screenshot!
    const teamCases = summary.modules
      .flatMap(
        (m: {
          submodules: Array<{
            id: string;
            cases: Array<{ id: string; screenshot: string | null }>;
          }>;
        }) => m.submodules,
      )
      .find((s: { id: string }) => s.id === 'base.team')?.cases;
    expect(teamCases?.[0]?.screenshot).toBe(
      'screenshots/base.team__team-toggle-sync__fail.png',
    );
    expect(teamCases?.[1]?.screenshot).toBeNull();

    // P1-3: Secret in attachMetric must be scrubbed across JSON, MD, and HTML!
    const html = fs.readFileSync(artifacts.reportHtmlPath, 'utf8');
    const md = fs.readFileSync(artifacts.reportMdPath, 'utf8');
    const jsonText = fs.readFileSync(artifacts.resultJsonPath, 'utf8');
    expect(html).toContain('data:image/png;base64,');
    expect(html).not.toContain('</script><img onerror=alert(1)>');
    expect(html).not.toContain('HiddenSecretForE2E!42');
    expect(md).not.toContain('HiddenSecretForE2E!42');
    expect(jsonText).not.toContain('HiddenSecretForE2E!42');

    // P2-3: `cli.mjs report --input dirA/result.json --out dirB` must preserve embedded PNG!
    const cliPath = path.join(SUITE_ROOT, 'cli.mjs');
    const reReportDir = makeTempDir('dev-reg-rereport-');
    execFileSync(
      process.execPath,
      [
        cliPath,
        'report',
        '--input',
        artifacts.resultJsonPath,
        '--out',
        reReportDir,
      ],
      { encoding: 'utf8' },
    );
    const rerenderedHtml = fs.readFileSync(
      path.join(reReportDir, 'report.html'),
      'utf8',
    );
    expect(rerenderedHtml).toContain(
      createSamplePngBuffer().toString('base64'),
    );

    // P3-3: Unknown CLI flag must exit with code 2 (not silently run --all!).
    const badCli = spawnSync(
      process.execPath,
      [cliPath, 'run', '--module', 'base.team'],
      { encoding: 'utf8' },
    );
    expect(badCli.status).toBe(2);
    expect(badCli.stderr).toContain('Unknown flag "--module"');

    // Standalone CLI list & validate.
    const listOut = execFileSync(
      process.execPath,
      [cliPath, 'list', '--json'],
      {
        encoding: 'utf8',
      },
    );
    expect(JSON.parse(listOut).totalSubmodules).toBe(23);
    const validateOut = execFileSync(
      process.execPath,
      [cliPath, 'validate', '--json'],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(validateOut).ok).toBe(true);
    expect(renderMarkdownReport(summary)).toContain(
      'base.team#team-toggle-sync',
    );
  });
});

describe('dev-regression real-API module contract parity (Round 2 fixes)', () => {
  it('enforces real contracts for vocational.toggles, base.team (uninstalled start), base.memory (<=40 chars + CAS tracking), brandmedia-assets (?threadId&view=topics), and automation nested revision', async () => {
    const empId = '11111111-1111-4111-8111-111111111111';
    const wsId = '22222222-2222-4222-8222-222222222222';
    const threadId = '33333333-3333-4333-8333-333333333333';
    const viewerId = '44444444-4444-4444-8444-444444444444';

    // Mutable server state mirroring real production routes.
    const teamState = {
      installed: false,
      revision: 0,
      enabledEmployeeIds: [] as string[],
    };
    const teamOps: string[] = [];

    const officialSkill = {
      id: '55555555-5555-4555-8555-555555555555',
      name: 'official-document',
      tier: 'preinstalled',
      state: 'installed',
      revision: 0,
      enabledEmployeeIds: [empId],
    };

    const memories = new Map<
      string,
      { id: string; summary: string; revision: number; pairDigest: string }
    >();

    const automationRevs: number[] = [];
    let taskStatus = 'enabled';
    let taskRev = 1;

    const { url } = await startMockServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = req.method ?? 'GET';
      const body = await readJsonBody(req);
      const viewer = req.headers['x-allrice-expected-viewer-id'];

      if (
        reqUrl.pathname === '/api/v1/employee-instances' &&
        method === 'GET'
      ) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            instances: [
              { id: empId, kind: 'general', profile: { name: '小 A' } },
            ],
          }),
        );
        return;
      }

      if (reqUrl.pathname === '/api/v1/sessions' && method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            sessions: [{ id: threadId, archivedAt: null }],
            nextCursor: null,
          }),
        );
        return;
      }

      // 1. vocational-skills: real GET returns { employee, library, official }, POST requires ?threadId & skips builtin/uninstalled.
      if (
        reqUrl.pathname === `/api/v1/d-entry/panels/${empId}/vocational-skills`
      ) {
        if (!viewer) {
          res.writeHead(403);
          res.end();
          return;
        }
        if (method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              employee: {
                instanceId: empId,
                platformSkills: [],
                personalSkills: [],
              },
              library: [],
              official: [
                {
                  id: '66666666-6666-4666-8666-666666666666',
                  name: 'builtin-core',
                  tier: 'builtin',
                  state: 'builtin',
                  revision: 0,
                  enabledEmployeeIds: [empId],
                },
                {
                  id: '77777777-7777-4777-8777-777777777777',
                  name: 'uninstalled-market',
                  tier: 'market',
                  state: 'uninstalled',
                  revision: 0,
                  enabledEmployeeIds: [],
                },
                officialSkill,
              ],
            }),
          );
          return;
        }
        if (method === 'POST') {
          if (reqUrl.searchParams.get('threadId') !== threadId) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 'AUTHORIZATION_DENIED' }));
            return;
          }
          if (body.installationId === '66666666-6666-4666-8666-666666666666') {
            res.writeHead(404);
            res.end();
            return;
          }
          if (
            body.installationId !== officialSkill.id ||
            body.expectedRevision !== officialSkill.revision
          ) {
            res.writeHead(409);
            res.end();
            return;
          }
          officialSkill.revision += 1;
          officialSkill.enabledEmployeeIds =
            body.operation === 'enable' ? [empId] : [];
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ official: officialSkill }));
          return;
        }
      }

      // 2. team-task-plugin: starts uninstalled, enforces team-task-plugin.ts:396-400 conflict rule.
      if (
        reqUrl.pathname === `/api/v1/d-entry/panels/${empId}/team-task-plugin`
      ) {
        if (!viewer) {
          res.writeHead(403);
          res.end();
          return;
        }
        if (method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(teamState));
          return;
        }
        if (method === 'POST') {
          const op = String(body.operation ?? '');
          teamOps.push(op);
          if (
            body.revision !== teamState.revision ||
            teamState.installed === (op === 'install')
          ) {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 'CONFLICT' }));
            return;
          }
          teamState.revision += 1;
          if (op === 'install') {
            teamState.installed = true;
            teamState.enabledEmployeeIds = Array.isArray(body.employeeIds)
              ? (body.employeeIds as string[])
              : [];
          } else if (op === 'configure') {
            const changes = Array.isArray(body.employeeChanges)
              ? (body.employeeChanges as Array<{
                  employeeId: string;
                  enabled: boolean;
                }>)
              : [];
            for (const c of changes) {
              teamState.enabledEmployeeIds = c.enabled
                ? [c.employeeId]
                : teamState.enabledEmployeeIds.filter(
                    (id) => id !== c.employeeId,
                  );
            }
          } else if (op === 'uninstall') {
            teamState.installed = false;
            teamState.enabledEmployeeIds = [];
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(teamState));
          return;
        }
      }

      // 3. brand-media: strictly requires ?workspaceId=&threadId=&view=topics + viewer header.
      if (reqUrl.pathname === `/api/v1/d-entry/panels/${empId}/brand-media`) {
        if (!viewer || reqUrl.searchParams.get('threadId') !== threadId) {
          res.writeHead(403);
          res.end();
          return;
        }
        if (reqUrl.searchParams.get('view') !== 'topics') {
          res.writeHead(422);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ view: 'topics', items: [], nextCursor: null }),
        );
        return;
      }

      // 4. memories: strictly enforces PersonalMemorySummarySchema <= 40 code points + CAS revision/digest.
      if (reqUrl.pathname === '/api/v1/memories' && method === 'POST') {
        if ('sourceType' in body) {
          res.writeHead(400);
          res.end(JSON.stringify({ code: 'VALIDATION_FAILED' }));
          return;
        }
        const summary = String(body.summary ?? '').trim();
        if (Array.from(summary).length < 1 || Array.from(summary).length > 40) {
          res.writeHead(400);
          res.end(JSON.stringify({ code: 'VALIDATION_FAILED' }));
          return;
        }
        const id = `88888888-8888-4888-8888-${String(memories.size + 1).padStart(12, '0')}`;
        const rec = {
          id,
          summary,
          revision: 1,
          pairDigest: '1'.repeat(64),
        };
        memories.set(id, rec);
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ schemaVersion: 2, memory: rec }));
        return;
      }
      if (reqUrl.pathname === '/api/v1/memories' && method === 'GET') {
        const isUserB = req.headers.cookie === 'userB';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            memories: isUserB ? [] : [...memories.values()],
          }),
        );
        return;
      }
      if (reqUrl.pathname.startsWith('/api/v1/memories/')) {
        const id = reqUrl.pathname.split('/').pop() ?? '';
        const rec = memories.get(id);
        if (req.headers.cookie === 'userB') {
          res.writeHead(403);
          res.end();
          return;
        }
        if (!rec) {
          res.writeHead(404);
          res.end();
          return;
        }
        if (method === 'PATCH') {
          const summary = String(body.summary ?? '').trim();
          if (
            Array.from(summary).length > 40 ||
            body.expectedRevision !== rec.revision ||
            body.pairDigest !== rec.pairDigest
          ) {
            res.writeHead(400);
            res.end();
            return;
          }
          rec.summary = summary;
          rec.revision += 1;
          rec.pairDigest = '2'.repeat(64);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ schemaVersion: 2, memory: rec }));
          return;
        }
        if (method === 'DELETE') {
          if (
            body.expectedRevision !== rec.revision ||
            body.pairDigest !== rec.pairDigest
          ) {
            res.writeHead(409);
            res.end();
            return;
          }
          memories.delete(id);
          res.writeHead(204);
          res.end();
          return;
        }
      }

      // 5. scheduled-tasks: returns nested { operation: { task: { revision } } } on PATCH.
      if (reqUrl.pathname === '/api/v1/scheduled-tasks' && method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            tasks: [
              {
                id: '99999999-9999-4999-8999-999999999999',
                canManage: true,
                status: taskStatus,
                revision: taskRev,
              },
            ],
          }),
        );
        return;
      }
      if (
        reqUrl.pathname ===
          '/api/v1/scheduled-tasks/99999999-9999-4999-8999-999999999999' &&
        method === 'PATCH'
      ) {
        automationRevs.push(Number(body.expectedRevision));
        if (Number(body.expectedRevision) !== taskRev) {
          res.writeHead(409);
          res.end();
          return;
        }
        // Jump revision by +9 to prove module reads res1.json.operation.task.revision rather than rev + 1!
        taskRev += 9;
        taskStatus = body.action === 'pause' ? 'paused' : 'enabled';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            operation: {
              status: 'applied',
              task: {
                id: '99999999-9999-4999-8999-999999999999',
                revision: taskRev,
              },
            },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const trackedMemories: Array<Record<string, unknown>> = [];
    async function apiFetchWithCookie(
      cookie: string,
      routePath: string,
      init: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      } = {},
    ) {
      const response = await fetch(`${url}${routePath}`, {
        method: init.method ?? 'GET',
        headers: {
          accept: 'application/json',
          cookie,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(init.headers ?? {}),
        },
        body: init.body,
      });
      const text = await response.text();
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
        text,
        json,
        buffer: Buffer.from(text, 'utf8'),
      };
    }

    const fakePage = {
      goto: async () => ({ status: () => 200 }),
      waitForFunction: async () => {},
      waitForLoadState: async () => {},
      locator: () => ({
        first: () => ({
          waitFor: async () => {},
          click: async () => {},
        }),
      }),
    };

    const allowedCases = new Set([
      'vocational-single-skill-three-layer-sync',
      'team-toggle-sync',
      'memory-v2-crud-and-promote',
      'memory-forged-source-and-cross-user-isolation',
      'brandmedia-export-deliverable-entry',
      'automation-panel-and-crud',
    ]);
    const ranCases: string[] = [];

    const ctx = {
      env: { webUrl: url },
      assert: assertions,
      shared: {},
      sandbox: {
        state: {
          workspaceId: wsId,
          userA: {
            userId: viewerId,
            identityHeaders: {
              'x-allrice-expected-viewer-id': viewerId,
              'x-allrice-expected-session-id': 'sess-contract',
              'x-allrice-expected-organization-id': 'org-contract',
              'x-allrice-expected-workspace-id': wsId,
            },
          },
        },
        apiFetch: (routePath: string, init?: Record<string, unknown>) =>
          apiFetchWithCookie('userA', routePath, init),
        userBFetch: (routePath: string, init?: Record<string, unknown>) =>
          apiFetchWithCookie('userB', routePath, init),
        trackResource: (kind: string, payload: Record<string, unknown>) => {
          if (kind === 'memory') trackedMemories.push(payload);
        },
      },
      case: async (
        id: string,
        fn: (t: {
          note: (msg: string) => void;
          newPage: () => Promise<{
            page: typeof fakePage;
            telemetry: { httpErrors: unknown[]; consoleErrors: unknown[] };
          }>;
        }) => Promise<void>,
      ) => {
        if (!allowedCases.has(id)) return;
        ranCases.push(id);
        await fn({
          note: () => {},
          newPage: async () => ({
            page: fakePage,
            telemetry: { httpErrors: [], consoleErrors: [] },
          }),
        });
      },
    };

    await runVocationalToggles(ctx);
    await runTeam(ctx);
    await runMemory(ctx);
    await runBrandMediaAssets(ctx);
    await runAutomation(ctx);

    expect(ranCases).toEqual([
      'vocational-single-skill-three-layer-sync',
      'team-toggle-sync',
      'memory-v2-crud-and-promote',
      'memory-forged-source-and-cross-user-isolation',
      'brandmedia-export-deliverable-entry',
      'automation-panel-and-crud',
    ]);
    // Vocational official-document toggled off & restored cleanly (revision 0 -> 1 -> 2, still enabled).
    expect(officialSkill.revision).toBe(2);
    expect(officialSkill.enabledEmployeeIds).toEqual([empId]);
    // Team started uninstalled -> install -> configure -> uninstall (0 HTTP 409, clean uninstalled state!).
    expect(teamOps).toEqual(['install', 'configure', 'uninstall']);
    expect(teamState.installed).toBe(false);
    // Memory tracked object updated its expectedRevision & pairDigest after PATCH!
    expect(trackedMemories[0]?.expectedRevision).toBe(2);
    expect(trackedMemories[0]?.pairDigest).toBe('2'.repeat(64));
    // Automation revert PATCH read nested operation.task.revision (1 -> 10) instead of rev + 1 (2)!
    expect(automationRevs).toEqual([1, 10]);
  });

  it('aligns materials submodules (admin-install, capability-toggle, citation-l1, review-board, skills-smoke) with strict Dev API contracts', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    const platformOrgId = '00000000-0000-4000-8000-000000000001';
    const wsId = '22222222-2222-4222-8222-222222222222';
    const viewerId = '33333333-3333-4333-8333-333333333333';
    const empId = '44444444-4444-4444-8444-444444444444';
    const peerEmpId = '88888888-8888-4888-8888-888888888888';
    const seriesId = '55555555-5555-4555-8555-555555555555';
    const blockedReceiptId = '66666666-6666-4666-8666-666666666666';
    const warnReceiptId = '77777777-7777-4777-8777-777777777777';
    const digest = `sha256:${'a'.repeat(64)}`;

    let packRevision = 0;
    let packEnabled = false;
    let primaryOptedOut = false;
    let orgPagesFetched = 0;
    let controlPlaneSlugProbed = false;
    let controlPlaneUuidProbed = false;
    const empToggleBodies: Record<string, unknown>[] = [];
    const overrideCalls: Array<{
      receiptId: string;
      empHeader: string | undefined;
      body: Record<string, unknown>;
    }> = [];

    const { url } = await startMockServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = req.method ?? 'GET';
      const body = await readJsonBody(req);
      const isAdmin = req.headers.cookie === 'admin';
      const expectedWs = req.headers['x-allrice-expected-workspace-id'];
      const expectedViewer = req.headers['x-allrice-expected-viewer-id'];

      if (reqUrl.pathname === '/api/v1/employee-instances') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            instances: [
              { id: empId, kind: 'general', profile: { name: '小 A' } },
              { id: peerEmpId, kind: 'general', profile: { name: '小 B' } },
            ],
          }),
        );
        return;
      }
      if (
        reqUrl.pathname === '/api/v1/admin/organizations' &&
        method === 'GET'
      ) {
        // Mirror real listManagedOrganizations: excludes slug='allrice-platform', paginates via ?after=
        orgPagesFetched += 1;
        const after = reqUrl.searchParams.get('after');
        res.writeHead(200, { 'content-type': 'application/json' });
        if (!after) {
          res.end(
            JSON.stringify({
              organizations: [
                {
                  id: orgId,
                  name: 'regression-fixed-slot-1',
                  slug: 'regression-slot-1',
                },
              ],
              nextCursor: 'cursor-page-2',
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              organizations: [],
              nextCursor: null,
            }),
          );
        }
        return;
      }
      if (reqUrl.pathname === '/api/v1/auth/session' && method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            context: {
              organizationId: isAdmin ? platformOrgId : orgId,
              workspaceId: isAdmin ? null : wsId,
              actor: { type: 'user', id: viewerId },
            },
          }),
        );
        return;
      }
      if (
        reqUrl.pathname ===
        '/api/v1/admin/tenants/allrice-platform/industry-packs'
      ) {
        // Mirror real UuidSchema.parse(organizationId) -> HTTP 400 VALIDATION_FAILED
        controlPlaneSlugProbed = true;
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'VALIDATION_FAILED' }));
        return;
      }
      if (
        reqUrl.pathname ===
        `/api/v1/admin/tenants/${platformOrgId}/industry-packs`
      ) {
        // Mirror real requireTenantAdministrationTarget slug <> 'allrice-platform' -> HTTP 404
        controlPlaneUuidProbed = true;
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'NOT_FOUND' }));
        return;
      }
      if (reqUrl.pathname === `/api/v1/admin/tenants/${orgId}/industry-packs`) {
        if (!isAdmin) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'AUTHORIZATION_DENIED' }));
          return;
        }
        if (method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              organizationId: orgId,
              packs: [
                {
                  packId: 'allrice.materials-science',
                  enabled: packEnabled,
                  revision: packRevision,
                  memoryTierMiB: 8192,
                },
              ],
            }),
          );
          return;
        }
        if (method === 'PUT') {
          // Enforce exact strict AdminUpdateIndustryPackInputSchema fields!
          if (
            'version' in body ||
            'memoryMiB' in body ||
            typeof body.expectedRevision !== 'number' ||
            (body.memoryTierMiB !== undefined &&
              ![2048, 4096, 8192].includes(Number(body.memoryTierMiB)))
          ) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 'VALIDATION_FAILED' }));
            return;
          }
          if (body.expectedRevision !== packRevision) {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 'CONFLICT' }));
            return;
          }
          packRevision += 1;
          packEnabled = Boolean(body.enabled);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              organizationId: orgId,
              packId: 'allrice.materials-science',
              enabled: packEnabled,
              revision: packRevision,
            }),
          );
          return;
        }
      }
      if (reqUrl.pathname === '/api/v1/me/industry-packs' && method === 'GET') {
        if (
          reqUrl.searchParams.get('workspaceId') !== wsId ||
          expectedWs !== wsId ||
          expectedViewer !== viewerId
        ) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'AUTHORIZATION_DENIED' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            packs: [
              {
                packId: 'allrice.materials-science',
                revision: packRevision,
                employees: [
                  {
                    instanceId: empId,
                    enabled: !primaryOptedOut,
                    optedOut: primaryOptedOut,
                    bindingRevision: primaryOptedOut ? 1 : null,
                    revokedAt: primaryOptedOut
                      ? '2026-12-12T00:00:00.000Z'
                      : null,
                  },
                  {
                    instanceId: peerEmpId,
                    enabled: true,
                    optedOut: false,
                    bindingRevision: null,
                    revokedAt: null,
                  },
                ],
                catalog: {
                  skills: [
                    'mat-ase-structures',
                    'mat-pymatgen-analysis',
                    'mat-qe-dft-convergence',
                    'mat-lammps-elastic-md',
                    'mat-mlip-mace-chgnet',
                    'mat-xrd-phase-rietveld',
                    'mat-pycalphad-phase-diagram',
                    'mat-offline-refdb-verify',
                    'mat-raman-spectroscopy',
                    'mat-eis-impedance-fit',
                  ].map((name) => ({ name })),
                },
              },
            ],
          }),
        );
        return;
      }
      if (
        reqUrl.pathname ===
          '/api/v1/me/industry-packs/allrice.materials-science/employees' &&
        method === 'PUT'
      ) {
        if (
          body.workspaceId !== wsId ||
          !Array.isArray(body.employeeIds) ||
          body.employeeIds[0] !== empId ||
          'employeeInstanceId' in body ||
          expectedWs !== wsId
        ) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'VALIDATION_FAILED' }));
          return;
        }
        primaryOptedOut = body.enabled === false;
        empToggleBodies.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (
        reqUrl.pathname ===
          `/api/v1/d-entry/employees/${empId}/science/bundles` &&
        method === 'GET'
      ) {
        if (
          reqUrl.searchParams.get('workspaceId') !== wsId ||
          expectedWs !== wsId
        ) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'AUTHORIZATION_DENIED' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            bundles: [{ seriesId, latestVersion: 2 }],
            draftReceipts: [
              {
                receiptId: blockedReceiptId,
                candidateDigest: digest,
                citationVerdict: 'blocked',
                // Exact ScienceCitationSummaryViewSchema shape (items[], NOT warnings[])!
                citationSummary: {
                  total: 1,
                  verified: 0,
                  warn: 0,
                  blocked: 1,
                  items: [
                    {
                      doi: '10.1000/retracted-probe',
                      verdict: 'blocked_retracted',
                      source: 'retraction-watch',
                    },
                  ],
                },
              },
              {
                receiptId: warnReceiptId,
                candidateDigest: digest,
                citationVerdict: 'warn',
                citationSummary: {
                  total: 1,
                  verified: 0,
                  warn: 1,
                  blocked: 0,
                  items: [
                    {
                      doi: '10.1000/unverified-probe',
                      verdict: 'warn_unverified',
                      source: 'crossref-offline',
                      warningId: 'warn-item-real-1',
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      if (
        reqUrl.pathname ===
          `/api/v1/d-entry/employees/${empId}/science/bundles/${seriesId}` &&
        method === 'GET'
      ) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            versions: [
              { version: 1, parentVersionId: null },
              {
                version: 2,
                parentVersionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              },
            ],
          }),
        );
        return;
      }
      const overrideMatch = reqUrl.pathname.match(
        new RegExp(
          `^/api/v1/d-entry/employees/${empId}/science/receipts/([^/]+)/override$`,
        ),
      );
      if (overrideMatch && method === 'POST') {
        const receiptId = overrideMatch[1]!;
        overrideCalls.push({
          receiptId,
          empHeader: req.headers['x-allrice-expected-employee-id'] as
            string | undefined,
          body,
        });
        if (
          body.workspaceId !== wsId ||
          body.candidateDigest !== digest ||
          !Array.isArray(body.warningIds) ||
          body.warningIds.length === 0 ||
          typeof body.reason !== 'string' ||
          body.reason.trim().length < 5
        ) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'VALIDATION_FAILED' }));
          return;
        }
        if (receiptId === blockedReceiptId) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'AUTHORIZATION_DENIED' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    async function fetchAs(
      cookie: string,
      routePath: string,
      init: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      } = {},
    ) {
      const response = await fetch(`${url}${routePath}`, {
        method: init.method ?? 'GET',
        headers: {
          accept: 'application/json',
          cookie,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(init.headers ?? {}),
        },
        body: init.body,
      });
      const text = await response.text();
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
        text,
        json,
      };
    }

    let composerDraft = '';
    let reviewTabClicked = false;
    let reviewBoardReady = false;
    let annotationChecked = false;
    let backfillClicked = false;
    let draftNoticeAwaited = false;
    const fakePage = {
      on: () => {},
      goto: async () => ({ status: () => 200 }),
      waitForFunction: async () => {},
      waitForLoadState: async () => {},
      evaluate: async () => ({
        summaryFound: true,
        pickerFound: true,
        switchesOutsidePicker: 0,
        missingGroups: [],
        groupSwitches: 0,
      }),
      locator: (selector: string) => ({
        first: () => ({
          waitFor: async () => {
            if (
              selector.includes('填入对话草稿（零误发）') &&
              reviewTabClicked
            ) {
              // Simulate async readSeries completing only after waitFor is awaited.
              reviewBoardReady = true;
            } else if (
              selector.includes('已填入对话草稿（不会自动发送）') &&
              backfillClicked
            ) {
              // Simulate async POST .../revision-draft populating draft only after notice waitFor.
              draftNoticeAwaited = true;
              composerDraft = '请根据评审板批注修订图 1 的纵轴单位';
            }
          },
          click: async () => {
            if (selector.includes('button[aria-label="打开科研评审板"]')) {
              reviewTabClicked = true;
            } else if (selector.includes('选入修订草稿') && reviewBoardReady) {
              annotationChecked = true;
            } else if (
              selector.includes('填入对话草稿（零误发）') &&
              reviewBoardReady &&
              annotationChecked
            ) {
              backfillClicked = true;
            }
          },
          isVisible: async () => {
            if (selector.includes('button[aria-label="打开科研评审板"]')) {
              return true;
            }
            if (selector.includes('选入修订草稿')) {
              return reviewBoardReady;
            }
            if (selector.includes('填入对话草稿（零误发）')) {
              return reviewBoardReady;
            }
            return false;
          },
          isChecked: async () => annotationChecked,
          isDisabled: async () => !annotationChecked,
          inputValue: async () => composerDraft,
          innerText: async () => composerDraft,
        }),
      }),
    };

    const ran: string[] = [];
    const skipped: string[] = [];
    const ctx = {
      env: { webUrl: url, repoRoot: REPO_ROOT },
      assert: assertions,
      shared: {},
      gates: {
        check: async () => ({ available: true, reason: null }),
      },
      sandbox: {
        state: {
          organizationId: orgId,
          workspaceId: wsId,
          organizationRecord: {
            id: orgId,
            name: 'regression-fixed-slot-1',
            slug: 'regression-slot-1',
          },
          userA: {
            userId: viewerId,
            cookie: 'member',
            identityHeaders: {
              'x-allrice-expected-viewer-id': viewerId,
              'x-allrice-expected-session-id': 'sess-mat-contract',
              'x-allrice-expected-organization-id': orgId,
              'x-allrice-expected-workspace-id': wsId,
            },
          },
        },
        apiFetch: (routePath: string, init?: Record<string, unknown>) =>
          fetchAs('member', routePath, init),
        adminFetch: (routePath: string, init?: Record<string, unknown>) =>
          fetchAs('admin', routePath, init),
        trackResource: () => {},
      },
      case: async (
        id: string,
        fn: (t: {
          note: (msg: string) => void;
          skip: (msg: string) => never;
          attachMetric: () => void;
          newPage: () => Promise<{ page: typeof fakePage }>;
        }) => Promise<void>,
      ) => {
        ran.push(id);
        try {
          await fn({
            note: () => {},
            skip: (reason: string) => {
              throw new CaseSkippedError(reason);
            },
            attachMetric: () => {},
            newPage: async () => ({ page: fakePage }),
          });
        } catch (error) {
          if (error instanceof CaseSkippedError) {
            skipped.push(id);
            return;
          }
          throw error;
        }
      },
    };

    await runAdminInstall(ctx);
    await runCapabilityToggle(ctx);
    await runCitationL1(ctx);
    await runReviewBoard(ctx);
    await runSkillsSmoke(ctx);

    expect(packEnabled).toBe(true);
    expect(packRevision).toBe(1);
    expect(orgPagesFetched).toBe(2);
    expect(controlPlaneSlugProbed).toBe(true);
    expect(controlPlaneUuidProbed).toBe(true);
    expect(primaryOptedOut).toBe(false);
    expect(reviewTabClicked).toBe(true);
    expect(reviewBoardReady).toBe(true);
    expect(annotationChecked).toBe(true);
    expect(backfillClicked).toBe(true);
    expect(draftNoticeAwaited).toBe(true);
    expect(empToggleBodies.map((b) => b.enabled)).toEqual([false, true]);
    expect(overrideCalls).toHaveLength(2);
    expect(overrideCalls[0]).toMatchObject({
      receiptId: blockedReceiptId,
      empHeader: empId,
    });
    expect(overrideCalls[1]).toMatchObject({
      receiptId: warnReceiptId,
      empHeader: empId,
      body: expect.objectContaining({
        warningIds: ['warn-item-real-1'],
      }),
    });
    expect(ran).toContain('materials-admin-enable-and-member-403');
    expect(ran).toContain('materials-default-opt-out-and-six-readonly-cards');
    expect(ran).toContain('citation-l1-pass-blocked-warn-gates');
    expect(ran).toContain('review-board-v1-to-v2-revision-loop');
    expect(ran).toContain('materials-phase1-ten-skills-manifest-parity');
    // Only the live-ARM64-guest benchmark case should skip when seeded fixtures are present.
    expect(skipped).toEqual(['materials-phase1-arm64-guest-benchmark']);
  });

  it('prevents vacuous passes and pagination truncation across review-board, citation-l1, skills-smoke, and admin-install (P2-1)', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    const platformOrgId = '00000000-0000-4000-8000-000000000001';
    const wsId = '22222222-2222-4222-8222-222222222222';
    const viewerId = '33333333-3333-4333-8333-333333333333';
    const empId = '44444444-4444-4444-8444-444444444444';

    let bundlesPayload: { bundles: unknown[]; draftReceipts: unknown[] } = {
      bundles: [
        { seriesId: '55555555-5555-4555-8555-555555555555', latestVersion: 1 },
      ],
      draftReceipts: [],
    };
    let mePacksPayload: { packs: unknown[] } = { packs: [] };
    let truncateOrgPages = false;
    let controlPlaneUuidStatus = 404;

    const { url } = await startMockServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = req.method ?? 'GET';
      const body = await readJsonBody(req);
      const isAdmin = req.headers.cookie === 'admin';

      if (reqUrl.pathname === '/api/v1/employee-instances') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            instances: [
              { id: empId, kind: 'general', profile: { name: '小 A' } },
            ],
          }),
        );
        return;
      }
      if (
        reqUrl.pathname ===
          `/api/v1/d-entry/employees/${empId}/science/bundles` &&
        method === 'GET'
      ) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(bundlesPayload));
        return;
      }
      if (reqUrl.pathname === '/api/v1/me/industry-packs' && method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(mePacksPayload));
        return;
      }
      if (
        reqUrl.pathname === '/api/v1/admin/organizations' &&
        method === 'GET'
      ) {
        const pageNo = Number(reqUrl.searchParams.get('after') ?? '0') + 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            organizations:
              pageNo === 1
                ? [
                    {
                      id: orgId,
                      name: 'regression-fixed-slot-1',
                      slug: 'regression-slot-1',
                    },
                  ]
                : [],
            nextCursor: truncateOrgPages ? String(pageNo) : null,
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/api/v1/auth/session' && method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            context: {
              organizationId: isAdmin ? platformOrgId : orgId,
              workspaceId: isAdmin ? null : wsId,
              actor: { type: 'user', id: viewerId },
            },
          }),
        );
        return;
      }
      if (
        reqUrl.pathname ===
        '/api/v1/admin/tenants/allrice-platform/industry-packs'
      ) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'VALIDATION_FAILED' }));
        return;
      }
      if (
        reqUrl.pathname ===
        `/api/v1/admin/tenants/${platformOrgId}/industry-packs`
      ) {
        res.writeHead(controlPlaneUuidStatus, {
          'content-type': 'application/json',
        });
        res.end(
          JSON.stringify(
            controlPlaneUuidStatus === 404
              ? { code: 'NOT_FOUND' }
              : { packs: [] },
          ),
        );
        return;
      }
      if (reqUrl.pathname === `/api/v1/admin/tenants/${orgId}/industry-packs`) {
        if (!isAdmin) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'AUTHORIZATION_DENIED' }));
          return;
        }
        if (method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              organizationId: orgId,
              packs: [
                {
                  packId: 'allrice.materials-science',
                  enabled: true,
                  revision: 1,
                  memoryTierMiB: 8192,
                },
              ],
            }),
          );
          return;
        }
        if (method === 'PUT') {
          if (body.expectedRevision === 999999) {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 'CONFLICT' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    async function fetchAs(
      cookie: string,
      routePath: string,
      init: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      } = {},
    ) {
      const response = await fetch(`${url}${routePath}`, {
        method: init.method ?? 'GET',
        headers: {
          accept: 'application/json',
          cookie,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(init.headers ?? {}),
        },
        body: init.body,
      });
      const text = await response.text();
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
        text,
        json,
      };
    }

    function createHarness(
      options: {
        shared?: Record<string, unknown>;
        onlyCase?: string;
      } = {},
    ) {
      const outcomes = new Map<
        string,
        { status: 'pass' | 'skip' | 'fail'; reason?: string }
      >();
      const ctx = {
        env: { webUrl: url, repoRoot: REPO_ROOT },
        assert: assertions,
        shared: options.shared ?? {},
        gates: {
          check: async () => ({ available: true, reason: null }),
        },
        sandbox: {
          state: {
            organizationId: orgId,
            workspaceId: wsId,
            organizationRecord: {
              id: orgId,
              name: 'regression-fixed-slot-1',
              slug: 'regression-slot-1',
            },
            userA: {
              userId: viewerId,
              cookie: 'member',
              identityHeaders: {
                'x-allrice-expected-viewer-id': viewerId,
                'x-allrice-expected-session-id': 'sess-mat-p21',
                'x-allrice-expected-organization-id': orgId,
                'x-allrice-expected-workspace-id': wsId,
              },
            },
          },
          apiFetch: (routePath: string, init?: Record<string, unknown>) =>
            fetchAs('member', routePath, init),
          adminFetch: (routePath: string, init?: Record<string, unknown>) =>
            fetchAs('admin', routePath, init),
          trackResource: () => {},
        },
        case: async (
          id: string,
          fn: (t: {
            note: (msg: string) => void;
            skip: (msg: string) => never;
            attachMetric: () => void;
            newPage: () => Promise<never>;
          }) => Promise<void>,
        ) => {
          if (options.onlyCase && id !== options.onlyCase) return;
          try {
            await fn({
              note: () => {},
              skip: (reason: string) => {
                throw new CaseSkippedError(reason);
              },
              attachMetric: () => {},
              newPage: async () => {
                throw new Error('newPage not expected');
              },
            });
            outcomes.set(id, { status: 'pass' });
          } catch (error) {
            if (error instanceof CaseSkippedError) {
              outcomes.set(id, { status: 'skip', reason: error.message });
              return;
            }
            if (error instanceof RegressionAssertionError) {
              outcomes.set(id, { status: 'fail', reason: error.message });
              return;
            }
            throw error;
          }
        },
      };
      return { ctx, outcomes };
    }

    // 1. review-board-v1-to-v2-revision-loop skips instead of vacuous pass when no v2+ series exist.
    const rbOnlyV1 = createHarness({
      onlyCase: 'review-board-v1-to-v2-revision-loop',
    });
    await runReviewBoard(rbOnlyV1.ctx);
    expect(
      rbOnlyV1.outcomes.get('review-board-v1-to-v2-revision-loop'),
    ).toEqual({
      status: 'skip',
      reason: expect.stringContaining('No multi-version (v2+)'),
    });

    bundlesPayload = { bundles: [], draftReceipts: [] };
    const rbEmpty = createHarness({
      onlyCase: 'review-board-v1-to-v2-revision-loop',
    });
    await runReviewBoard(rbEmpty.ctx);
    expect(rbEmpty.outcomes.get('review-board-v1-to-v2-revision-loop')).toEqual(
      {
        status: 'skip',
        reason: expect.stringContaining('No multi-version (v2+)'),
      },
    );

    // 2. citation-l1-pass-blocked-warn-gates skips instead of vacuous pass when neither blocked nor warn receipts exist.
    const citEmpty = createHarness({
      onlyCase: 'citation-l1-pass-blocked-warn-gates',
    });
    await runCitationL1(citEmpty.ctx);
    expect(
      citEmpty.outcomes.get('citation-l1-pass-blocked-warn-gates'),
    ).toEqual({
      status: 'skip',
      reason: expect.stringContaining('No blocked or warn draft receipts'),
    });

    // 3a. skills-smoke standalone without pack enabled skips instead of silently skipping 10 catalog assertions.
    mePacksPayload = { packs: [] };
    const skillsStandalone = createHarness({
      onlyCase: 'materials-phase1-ten-skills-manifest-parity',
    });
    await runSkillsSmoke(skillsStandalone.ctx);
    expect(
      skillsStandalone.outcomes.get(
        'materials-phase1-ten-skills-manifest-parity',
      ),
    ).toEqual({
      status: 'skip',
      reason: expect.stringContaining('not enabled on regression org'),
    });

    // 3b. skills-smoke FAILS when pack was enabled by admin-install yet missing from /api/v1/me/industry-packs.
    const skillsMissingAfterEnable = createHarness({
      shared: { materialsPackEnabled: true },
      onlyCase: 'materials-phase1-ten-skills-manifest-parity',
    });
    await runSkillsSmoke(skillsMissingAfterEnable.ctx);
    expect(
      skillsMissingAfterEnable.outcomes.get(
        'materials-phase1-ten-skills-manifest-parity',
      ),
    ).toEqual({
      status: 'fail',
      reason: expect.stringContaining('missing allrice.materials-science'),
    });

    // 3c. skills-smoke FAILS when sciencePack exists but catalog.skills is missing instead of vacuous pass.
    mePacksPayload = {
      packs: [{ packId: 'allrice.materials-science', catalog: {} }],
    };
    const skillsMissingCatalog = createHarness({
      onlyCase: 'materials-phase1-ten-skills-manifest-parity',
    });
    await runSkillsSmoke(skillsMissingCatalog.ctx);
    expect(
      skillsMissingCatalog.outcomes.get(
        'materials-phase1-ten-skills-manifest-parity',
      ),
    ).toEqual({
      status: 'fail',
      reason: expect.stringContaining('must expose catalog.skills[]'),
    });

    // 4a. admin-install FAILS when /api/v1/admin/organizations hits MAX_ORG_PAGES with non-empty nextCursor.
    truncateOrgPages = true;
    const adminTruncated = createHarness({
      onlyCase: 'materials-admin-enable-and-member-403',
    });
    await runAdminInstall(adminTruncated.ctx);
    expect(
      adminTruncated.outcomes.get('materials-admin-enable-and-member-403'),
    ).toEqual({
      status: 'fail',
      reason: expect.stringContaining('MAX_ORG_PAGES'),
    });

    // 4b. admin-install FAILS if real control-plane UUID returns 200 instead of 404.
    truncateOrgPages = false;
    controlPlaneUuidStatus = 200;
    const adminLeakedControlPlane = createHarness({
      onlyCase: 'materials-admin-enable-and-member-403',
    });
    await runAdminInstall(adminLeakedControlPlane.ctx);
    expect(
      adminLeakedControlPlane.outcomes.get(
        'materials-admin-enable-and-member-403',
      ),
    ).toEqual({
      status: 'fail',
      reason: expect.stringContaining('HTTP 404'),
    });
  });
});
