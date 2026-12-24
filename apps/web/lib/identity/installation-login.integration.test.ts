import { randomUUID } from 'node:crypto';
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
    });
  },
);
