import { describe, expect, it, vi } from 'vitest';
import {
  MATERIALS_SCIENCE_PACK_ID,
  materialsSciencePackRelease,
  type RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  IdentityError,
  SciencePackError,
} from '@allrice/database';
import {
  createSciencePackHandlers,
  mapSciencePackError,
  type SciencePackHttpDependencies,
} from './science-pack-http';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const SESSION_ID = '44444444-4444-4444-8444-444444444444';
const EMPLOYEE_ID = '55555555-5555-4555-8555-555555555555';

function makeContext(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    requestId: '66666666-6666-4666-8666-666666666666',
    organizationId: ORG_ID,
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    actor: {
      type: 'user',
      id: USER_ID,
    },
    memberships: [
      {
        id: '77777777-7777-4777-8777-777777777777',
        organizationId: ORG_ID,
        workspaceId: WORKSPACE_ID,
        userId: USER_ID,
        role: 'member',
        active: true,
      },
    ],
    authenticatedAt: '2026-12-11T00:00:00.000Z',
    ...overrides,
  };
}

function makeDependencies(
  overrides: Partial<SciencePackHttpDependencies> = {},
): SciencePackHttpDependencies {
  return {
    adminContext: vi.fn(async () => makeContext()),
    memberContext: vi.fn(async () => makeContext()),
    listAdminPacks: vi.fn(async () => ({
      organizationId: ORG_ID,
      packs: [],
    })),
    setAdminPack: vi.fn(async () => ({
      pack: {
        organizationId: ORG_ID,
        packId: MATERIALS_SCIENCE_PACK_ID,
        displayName: materialsSciencePackRelease.displayName,
        shortName: materialsSciencePackRelease.shortName,
        description: materialsSciencePackRelease.description,
        contentVersion: materialsSciencePackRelease.contentVersion,
        releaseDigest: materialsSciencePackRelease.releaseDigest,
        enabled: true,
        memoryTierMiB: 4096 as const,
        supportedMemoryTiersMiB: [2048, 4096, 8192] as (2048 | 4096 | 8192)[],
        revision: 1,
        updatedBy: USER_ID,
        reason: '启用材料科研包',
        updatedAt: '2026-12-11T00:00:00.000Z',
        volumeHealth: 'pending_host_probe' as const,
        volumeCount: materialsSciencePackRelease.volumes.length,
        employeeSummary: {
          totalEmployees: 2,
          enabledEmployees: 2,
          optedOutEmployees: 0,
        },
      },
      changed: true,
    })),
    listMePacks: vi.fn(async () => ({
      organizationId: ORG_ID,
      workspaceId: WORKSPACE_ID,
      viewerId: USER_ID,
      packs: [],
    })),
    setMePackEmployees: vi.fn(async () => ({
      organizationId: ORG_ID,
      workspaceId: WORKSPACE_ID,
      viewerId: USER_ID,
      packId: MATERIALS_SCIENCE_PACK_ID,
      revision: 1,
      employees: [],
    })),
    ...overrides,
  };
}

function sameOriginHeaders(extra: Record<string, string> = {}) {
  return {
    origin: 'http://localhost:3000',
    host: 'localhost:3000',
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
    'x-allrice-organization-id': ORG_ID,
    'x-allrice-workspace-id': WORKSPACE_ID,
    'x-allrice-expected-organization-id': ORG_ID,
    'x-allrice-expected-workspace-id': WORKSPACE_ID,
    'x-allrice-expected-viewer-id': USER_ID,
    'x-allrice-expected-session-id': SESSION_ID,
    ...extra,
  };
}

describe('science-pack-http security & error mapping', () => {
  it('enforces same-origin on admin and member PUT writes', async () => {
    const handlers = createSciencePackHandlers(makeDependencies());
    const crossOriginAdmin = new Request(
      `http://localhost:3000/api/v1/admin/tenants/${ORG_ID}/industry-packs`,
      {
        method: 'PUT',
        headers: {
          origin: 'https://evil.example',
          host: 'localhost:3000',
          'sec-fetch-site': 'cross-site',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          packId: MATERIALS_SCIENCE_PACK_ID,
          enabled: true,
          expectedRevision: 0,
          reason: 'cross-origin attempt',
        }),
      },
    );
    const adminRes = await handlers.adminPutIndustryPacks(crossOriginAdmin, {
      params: Promise.resolve({ organizationId: ORG_ID }),
    });
    expect(adminRes.status).toBe(403);

    const crossOriginMe = new Request(
      `http://localhost:3000/api/v1/me/industry-packs/${MATERIALS_SCIENCE_PACK_ID}/employees`,
      {
        method: 'PUT',
        headers: {
          origin: 'https://evil.example',
          host: 'localhost:3000',
          'sec-fetch-site': 'cross-site',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          workspaceId: WORKSPACE_ID,
          employeeIds: [EMPLOYEE_ID],
          enabled: false,
        }),
      },
    );
    const meRes = await handlers.mePutIndustryPackEmployees(crossOriginMe, {
      params: Promise.resolve({ packId: MATERIALS_SCIENCE_PACK_ID }),
    });
    expect(meRes.status).toBe(403);
  });

  it('rejects mismatched expected-* identity headers with x-allrice-panel-access-loss', async () => {
    const handlers = createSciencePackHandlers(makeDependencies());
    const cases = [
      {
        header: 'x-allrice-expected-session-id',
        value: '99999999-9999-4999-8999-999999999999',
        loss: 'login',
      },
      {
        header: 'x-allrice-expected-viewer-id',
        value: '99999999-9999-4999-8999-999999999999',
        loss: 'login',
      },
      {
        header: 'x-allrice-expected-organization-id',
        value: '99999999-9999-4999-8999-999999999999',
        loss: 'workspace',
      },
      {
        header: 'x-allrice-expected-workspace-id',
        value: '99999999-9999-4999-8999-999999999999',
        loss: 'workspace',
      },
    ] as const;

    for (const item of cases) {
      const req = new Request(
        `http://localhost:3000/api/v1/me/industry-packs?workspaceId=${WORKSPACE_ID}`,
        { headers: sameOriginHeaders({ [item.header]: item.value }) },
      );
      const res = await handlers.meGetIndustryPacks(req);
      expect(res.status).toBe(403);
      expect(res.headers.get('x-allrice-panel-access-loss')).toBe(item.loss);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
  });

  it('prioritizes 401/403/404 domain & auth errors ahead of wrapped PG SQLSTATE causes', async () => {
    const wrapped403 = Object.assign(
      new DataAccessError('authorization_denied'),
      {
        cause: { code: '55P03' },
      },
    );
    const wrapped401 = Object.assign(
      new DataAccessError('authentication_required'),
      { cause: { code: '40P01' } },
    );
    const wrapped404 = Object.assign(new DataAccessError('not_found'), {
      cause: { code: '23505' },
    });
    const wrappedIdentity = Object.assign(
      new IdentityError('authentication_failed'),
      { cause: { code: '40001' } },
    );

    expect(mapSciencePackError(wrapped403, 'me').status).toBe(403);
    expect(mapSciencePackError(wrapped401, 'me').status).toBe(401);
    expect(mapSciencePackError(wrapped404, 'admin').status).toBe(404);
    expect(mapSciencePackError(wrappedIdentity, 'me').status).toBe(401);
  });

  it('maps ALL four PG concurrency SQLSTATEs to 503 Retry-After on member routes (anti-kickout 503 vs 409)', async () => {
    for (const code of ['40P01', '55P03', '40001', '23505'] as const) {
      const wrapped = new Error('db failure', { cause: { code } });
      const meRes = mapSciencePackError(wrapped, 'me');
      expect(meRes.status).toBe(503);
      expect(meRes.headers.get('retry-after')).toBe('1');
      expect(meRes.headers.get('x-allrice-panel-access-loss')).toBeNull();
      const body = (await meRes.json()) as {
        error: { retryable: boolean; message: string };
      };
      expect(body.error.retryable).toBe(true);
      expect(body.error.message).not.toContain('SQL');
      expect(body.error.message).not.toContain(code);
    }

    // Admin route follows D4.8: 40P01/55P03/40001 -> 503, 23505 -> 409.
    expect(mapSciencePackError({ code: '55P03' }, 'admin').status).toBe(503);
    expect(mapSciencePackError({ code: '40P01' }, 'admin').status).toBe(503);
    expect(mapSciencePackError({ code: '40001' }, 'admin').status).toBe(503);
    expect(mapSciencePackError({ code: '23505' }, 'admin').status).toBe(409);
  });

  it('authenticates before validating path/body parameters and maps SciencePackError cleanly', async () => {
    const unauthHandlers = createSciencePackHandlers(
      makeDependencies({
        adminContext: vi.fn(async () => {
          throw new DataAccessError('authentication_required');
        }),
        memberContext: vi.fn(async () => null),
      }),
    );

    const adminRes = await unauthHandlers.adminGetIndustryPacks(
      new Request(
        'http://localhost:3000/api/v1/admin/tenants/not-a-uuid/industry-packs',
      ),
      { params: Promise.resolve({ organizationId: 'not-a-uuid' }) },
    );
    expect(adminRes.status).toBe(401);

    const meRes = await unauthHandlers.mePutIndustryPackEmployees(
      new Request(
        'http://localhost:3000/api/v1/me/industry-packs/unknown/employees',
        {
          method: 'PUT',
          headers: sameOriginHeaders(),
          body: '{}',
        },
      ),
      { params: Promise.resolve({ packId: 'unknown' }) },
    );
    expect(meRes.status).toBe(401);

    const packNotEnabledRes = mapSciencePackError(
      new SciencePackError('pack_not_enabled'),
      'me',
    );
    expect(packNotEnabledRes.status).toBe(409);
    expect(
      packNotEnabledRes.headers.get('x-allrice-panel-access-loss'),
    ).toBeNull();
    expect(
      ((await packNotEnabledRes.json()) as { error: { code: string } }).error
        .code,
    ).toBe('CONFLICT');
    expect(
      mapSciencePackError(new SciencePackError('employee_not_found'), 'me')
        .status,
    ).toBe(404);
    expect(
      mapSciencePackError(new SciencePackError('revision_conflict'), 'admin')
        .status,
    ).toBe(409);

    // PG statement_timeout (57014) and connection saturation (53300) map to retryable 503.
    for (const code of ['57014', '53300'] as const) {
      const res = mapSciencePackError({ cause: { code } }, 'me');
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('1');
    }

    // Invalid UTF-8 JSON body maps to 400 VALIDATION_FAILED (not 500 Storage request failed).
    const validHandlers = createSciencePackHandlers(makeDependencies());
    const badUtf8Res = await validHandlers.mePutIndustryPackEmployees(
      new Request(
        `http://localhost:3000/api/v1/me/industry-packs/${MATERIALS_SCIENCE_PACK_ID}/employees`,
        {
          method: 'PUT',
          headers: sameOriginHeaders(),
          body: new Uint8Array([0xff, 0xfe, 0xfd]),
        },
      ),
      { params: Promise.resolve({ packId: MATERIALS_SCIENCE_PACK_ID }) },
    );
    expect(badUtf8Res.status).toBe(400);

    // Conflicting x-allrice-workspace-id is NOT shadowed by a matching x-allrice-expected-workspace-id.
    const conflictingHeaderRes = await validHandlers.meGetIndustryPacks(
      new Request(
        `http://localhost:3000/api/v1/me/industry-packs?workspaceId=${WORKSPACE_ID}`,
        {
          headers: sameOriginHeaders({
            'x-allrice-expected-workspace-id': WORKSPACE_ID,
            'x-allrice-workspace-id': '99999999-9999-4999-8999-999999999999',
          }),
        },
      ),
    );
    expect(conflictingHeaderRes.status).toBe(403);
    expect(
      conflictingHeaderRes.headers.get('x-allrice-panel-access-loss'),
    ).toBe('workspace');
  });

  it('forwards degraded volume health probe results outside DB transactions', async () => {
    const listMePacks = vi.fn(async (_ctx, _ws, options) => ({
      organizationId: ORG_ID,
      workspaceId: WORKSPACE_ID,
      viewerId: USER_ID,
      packs: [],
      probed: options?.volumeHealthByPack,
    }));
    const handlers = createSciencePackHandlers(
      makeDependencies({
        listMePacks:
          listMePacks as unknown as SciencePackHttpDependencies['listMePacks'],
        probeVolumeHealth: vi.fn(async () => 'degraded_missing_disk' as const),
      }),
    );
    const res = await handlers.meGetIndustryPacks(
      new Request(
        `http://localhost:3000/api/v1/me/industry-packs?workspaceId=${WORKSPACE_ID}`,
        { headers: sameOriginHeaders() },
      ),
    );
    expect(res.status).toBe(200);
    expect(listMePacks).toHaveBeenCalledWith(expect.anything(), WORKSPACE_ID, {
      volumeHealthByPack: {
        [MATERIALS_SCIENCE_PACK_ID]: 'degraded_missing_disk',
      },
    });
  });
});
