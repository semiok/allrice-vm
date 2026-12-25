import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ensureBootstrapPortalPrincipal,
  initializeAccountLogin,
} from '@allrice/database';
import * as client from '../../../../packages/database/src/core/client.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';

const jar = vi.hoisted(
  () => new Map<string, { value: string; secure?: boolean }>(),
);
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (key: string) => jar.get(key),
    set: (key: string, value: string, options: { secure?: boolean }) =>
      jar.set(key, { value, ...options }),
  }),
}));

const host = 'ai.customer.internal';
function request(path: string, input?: { username: string; password: string }) {
  return new Request('https://' + host + path, {
    method: input ? 'POST' : 'GET',
    headers: {
      host,
      origin: 'https://' + host,
      'content-type': 'application/json',
    },
    body: input && JSON.stringify(input),
  });
}

describe.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'installed single portal',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    beforeAll(async () => {
      fixture = await createRuntimeFixtureDatabase();
      vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
      vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'onprem');
      vi.stubEnv('ALLRICE_PORTAL_MODE', 'single');
      vi.stubEnv('ALLRICE_PUBLIC_URL', 'https://' + host);
      vi.stubEnv('ALLRICE_PORTAL_SECURE_COOKIE', '0');
      vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', 'operator@customer.internal');
    }, 120_000);
    afterAll(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      if (fixture) await fixture.close();
    });

    it('issues a secure token only after server-side account-kind verification', async () => {
      const admin = await ensureBootstrapPortalPrincipal({
        organizationSlug: 'allrice-platform',
        organizationName: 'AllRice Platform',
        workspaceSlug: 'control-plane',
        workspaceName: 'Control Plane',
        email: 'operator@customer.internal',
        displayName: 'Operator',
        role: 'member',
      });
      const employee = await ensureBootstrapPortalPrincipal({
        organizationSlug: 'tenant-' + randomUUID(),
        organizationName: 'Example',
        workspaceSlug: 'default',
        workspaceName: 'Default',
        email: 'employee@customer.internal',
        displayName: 'Employee',
        role: 'member',
      });
      for (const [username, user] of [
        ['bootstrap-operator', admin.user.id],
        ['normal-employee', employee.user.id],
      ] as const)
        await initializeAccountLogin({
          userId: user,
          username,
          password: 'local-fixture-password',
        });
      const { POST: login } = await import('../../app/api/v1/auth/login/route');
      const { GET: session } =
        await import('../../app/api/v1/auth/session/route');
      const { GET: modelPool } =
        await import('../../app/api/v1/model-pool/route');
      const { GET: capabilities } =
        await import('../../app/api/v1/saas/capabilities/route');
      const { getRequestContext } = await import('./session');
      const post = (username: string, adminView = false) =>
        login(
          request('/api/v1/auth/login' + (adminView ? '?view=admin' : ''), {
            username,
            password: 'local-fixture-password',
          }),
        );

      expect((await post('normal-employee', true)).status).toBe(403);
      expect((await post('bootstrap-operator')).status).toBe(403);
      expect(jar.size).toBe(0);
      expect((await post('normal-employee')).status).toBe(200);
      expect(
        await getRequestContext(request('/api/v1/admin/organizations')),
      ).toBeNull();
      expect((await modelPool(request('/api/v1/model-pool'))).status).toBe(403);
      expect(
        (await capabilities(request('/api/v1/saas/capabilities'))).status,
      ).toBe(200);

      const accepted = await post('bootstrap-operator', true);
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toMatchObject({
        user: { id: admin.user.id },
        homePath: '/runtime-console',
      });
      expect(jar.get('__Host-allrice_session')).toMatchObject({ secure: true });
      expect(jar.has('allrice_session')).toBe(false);
      const original = jar.get('__Host-allrice_session')?.value;
      for (const [origin, contentType, status] of [
        [undefined, 'application/json', 403],
        ['https://other.example.test', 'application/json', 403],
        ['https://' + host, 'text/plain', 415],
      ] as const) {
        const rejected = await login(
          new Request('https://' + host + '/api/v1/auth/login', {
            method: 'POST',
            headers: {
              host,
              ...(origin && { origin }),
              'content-type': contentType,
            },
            body: JSON.stringify({
              username: 'normal-employee',
              password: 'local-fixture-password',
            }),
          }),
        );
        expect(rejected.status).toBe(status);
        expect(jar.get('__Host-allrice_session')?.value).toBe(original);
      }
      expect(
        await (await session(request('/api/v1/auth/session'))).json(),
      ).toMatchObject({
        context: {
          actor: { id: admin.user.id },
          organizationId: admin.organizationId,
        },
      });
      expect(
        await getRequestContext(request('/api/v1/admin/organizations')),
      ).toMatchObject({
        actor: { id: admin.user.id },
        organizationId: admin.organizationId,
      });
      expect((await modelPool(request('/api/v1/model-pool'))).status).toBe(200);
      expect(
        (await capabilities(request('/api/v1/saas/capabilities'))).status,
      ).toBe(200);
      const { GET: references } =
        await import('../../app/api/v1/references/route');
      const { GET: bridgeClient } =
        await import('../../app/api/v1/bridge/client/macos-arm64/route');
      const { POST: logout } =
        await import('../../app/api/v1/auth/logout/route');
      const catalog = await references(request('/api/v1/references'));
      expect(catalog.status).toBe(200);
      expect(await catalog.json()).toMatchObject({
        references: [],
        options: { platformMaintainer: true },
      });
      expect(
        await getRequestContext(request('/api/v1/references/' + randomUUID())),
      ).toMatchObject({
        actor: { id: admin.user.id },
      });
      expect(
        await getRequestContext(request('/api/v1/references-unrelated')),
      ).toBeNull();
      const bridgeDirectory = await mkdtemp(
        join(tmpdir(), 'ar-portal-bridge-'),
      );
      try {
        const path = join(bridgeDirectory, 'bridge.zip');
        await writeFile(path, 'bridge fixture');
        vi.stubEnv('ALLRICE_BRIDGE_MACOS_ARM64_PATH', path);
        const download = await bridgeClient(
          request('/api/v1/bridge/client/macos-arm64'),
        );
        expect(download.status).toBe(200);
        expect(await download.text()).toBe('bridge fixture');
      } finally {
        await rm(bridgeDirectory, { recursive: true, force: true });
      }
      const { PUT: configure } =
        await import('../../app/api/v1/admin/mcp-apps/route');
      const configureGithub = () =>
        configure(
          new Request('https://' + host + '/api/v1/admin/mcp-apps', {
            method: 'PUT',
            headers: {
              host,
              origin: 'https://' + host,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              expectedRevision: 0,
              clientId: 'fixture-client',
              callbackUrl:
                'https://' + host + '/api/v1/connections/github/callback',
            }),
          }),
        );
      const disabled = await configureGithub();
      expect(disabled.status).toBe(403);
      expect(disabled.headers.get('cache-control')).toBe('private, no-store');
      expect(await disabled.json()).toMatchObject({
        error: { code: 'MCP_DENIED', retryable: false },
      });
      vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', 'github,cloudMcp');
      vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', '1');
      vi.stubEnv('ALLRICE_MCP_CREDENTIAL_KEY', 'ab'.repeat(32));
      const keyMissing = await configureGithub();
      expect(keyMissing.status).toBe(503);
      expect(keyMissing.headers.get('cache-control')).toBe('private, no-store');
      expect(await keyMissing.json()).toMatchObject({
        error: { code: 'MCP_CREDENTIAL_UNAVAILABLE', retryable: false },
      });
      const adminContext = await getRequestContext(
        request('/api/v1/auth/logout'),
      );
      expect(adminContext?.sessionId).toBeTruthy();
      const logOut = (expected: string) =>
        logout(
          new Request('https://' + host + '/api/v1/auth/logout', {
            method: 'POST',
            headers: { host, 'x-allrice-expected-session-id': expected },
          }),
        );
      expect((await logOut(randomUUID())).status).toBe(401);
      expect((await logOut(adminContext!.sessionId!)).status).toBe(204);
      expect(
        await getRequestContext(request('/api/v1/auth/session')),
      ).toBeNull();
    });
  },
);
