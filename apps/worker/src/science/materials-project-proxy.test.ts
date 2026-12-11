import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable, Writable } from 'node:stream';
import type { RequestContext } from '@allrice/contracts';
import type {
  PersonVmAdmissionBindingPort,
  PersonVmAdmissionBoundary,
  PersonVmBinding,
} from '@allrice/person-vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProductionEgressAuthority } from '../person-vm/model-authorization/egress-authority.js';
import {
  MATERIALS_PROJECT_ORIGIN,
  createHostMaterialsProjectProxy,
  materialsProjectProxyRoute,
  readGuestMaterialsProjectRequest,
  resolveMaterialsProjectApiKey,
  type MaterialsProjectProxyMetricEvent,
} from './materials-project-proxy.js';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
const PERSON_ID = '33333333-3333-4333-8333-333333333333';
const EMPLOYEE_ID = '44444444-4444-4444-8444-444444444444';

function makeContext(): RequestContext {
  return {
    requestId: randomUUID(),
    organizationId: ORG_ID,
    workspaceId: WORKSPACE_ID,
    sessionId: randomUUID(),
    actor: { type: 'user', id: PERSON_ID },
    memberships: [
      {
        id: randomUUID(),
        organizationId: ORG_ID,
        workspaceId: WORKSPACE_ID,
        userId: PERSON_ID,
        role: 'member',
        active: true,
      },
    ],
    authenticatedAt: '2026-12-11T00:00:00.000Z',
  };
}

function makeBinding(): PersonVmBinding {
  return {
    vmId: 'vm-science-1',
    personId: PERSON_ID,
    organizationId: ORG_ID,
    instanceId: 'inst-1',
    leaseEpoch: 1,
  };
}

function makeResponseRecorder() {
  let statusCode = 0;
  const headers: Record<string, string> = {};
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });
  const res = Object.assign(stream, {
    headersSent: false,
    writeHead(status: number, hdrs?: Record<string, string | number>) {
      statusCode = status;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs))
          headers[k.toLowerCase()] = String(v);
      }
      this.headersSent = true;
      return this;
    },
    setHeader(name: string, value: string | number) {
      headers[name.toLowerCase()] = String(value);
    },
  }) as unknown as ServerResponse;

  return {
    res,
    getStatus: () => statusCode,
    getHeaders: () => headers,
    getBodyText: () => Buffer.concat(chunks).toString('utf8'),
    getJson: () =>
      JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
  };
}

function makeAdmissionFixture() {
  const vm: PersonVmAdmissionBindingPort = {
    assertAdmissionBinding: vi.fn(async () => {}),
  };
  const permitSignal = new AbortController().signal;
  const admission: PersonVmAdmissionBoundary = {
    admit: vi.fn(async () => ({
      disposition: 'queued' as const,
      id: randomUUID(),
      signal: permitSignal,
    })),
    queued: vi.fn(async (_permit, fn) => fn(new AbortController().signal)),
    activate: vi.fn(async (_permit, fn) => fn(new AbortController().signal)),
    waitUntilReady: vi.fn(),
    finish: vi.fn(async () => {}),
  };
  return { vm, admission };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('materials-project-proxy', () => {
  it('resolves ALLRICE_MP_API_KEY ahead of MP_API_KEY in host memory only', () => {
    vi.stubEnv('ALLRICE_MP_API_KEY', '');
    vi.stubEnv('MP_API_KEY', '');
    expect(resolveMaterialsProjectApiKey()).toBeUndefined();

    vi.stubEnv('MP_API_KEY', 'mp-fallback-key');
    expect(resolveMaterialsProjectApiKey()).toBe('mp-fallback-key');

    vi.stubEnv('ALLRICE_MP_API_KEY', 'mp-primary-key');
    expect(resolveMaterialsProjectApiKey()).toBe('mp-primary-key');
  });

  it('fails closed with MP_API_KEY_NOT_CONFIGURED and offline COD/OQMD/Alexandria hints when key is absent', async () => {
    vi.stubEnv('ALLRICE_MP_API_KEY', '');
    vi.stubEnv('MP_API_KEY', '');
    const { vm, admission } = makeAdmissionFixture();
    const metrics: MaterialsProjectProxyMetricEvent[] = [];
    const fetcher = vi.fn();

    const dispatch = createHostMaterialsProjectProxy({
      vm,
      admission,
      fetcher,
      assertSciencePackEnabled: async () => true,
      onMetric: (event) => metrics.push(event),
    });

    const rec = makeResponseRecorder();
    await dispatch(
      {
        context: makeContext(),
        binding: makeBinding(),
        employeeInstanceId: EMPLOYEE_ID,
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        closeProof: async () => {},
      },
      { endpoint: 'materials/summary', formula: 'Si' },
      rec.res,
      new AbortController().signal,
    );

    expect(fetcher).not.toHaveBeenCalled();
    expect(rec.getStatus()).toBe(503);
    const body = rec.getJson() as {
      ok: boolean;
      error: {
        code: string;
        fallback: { volumes: { guestMount: string }[] };
      };
    };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe('MP_API_KEY_NOT_CONFIGURED');
    expect(body.error.fallback.volumes.map((v) => v.guestMount)).toEqual([
      '/opt/refdata/materials-cod',
      '/opt/refdata/materials-oqmd',
      '/opt/refdata/materials-alexandria',
    ]);
    expect(metrics).toEqual([
      expect.objectContaining({
        name: 'science.mp_proxy.request',
        organizationId: ORG_ID,
        endpoint: 'materials/summary',
        outcome: 'key_not_configured',
        status: 503,
      }),
    ]);
  });

  it('proxies bounded Materials Project queries with host-held key and zero secret leakage', async () => {
    const hostSecret = 'mp-host-only-secret-xyz987';
    const { vm, admission } = makeAdmissionFixture();
    const metrics: MaterialsProjectProxyMetricEvent[] = [];
    let observedUrl: URL | undefined;
    let observedHeaders: Record<string, string> | undefined;

    const dispatch = createHostMaterialsProjectProxy({
      vm,
      admission,
      apiKey: hostSecret,
      assertSciencePackEnabled: async () => true,
      onMetric: (event) => metrics.push(event),
      fetcher: async (url, opts) => {
        observedUrl = url;
        observedHeaders = opts.headers;
        return {
          kind: 'ok',
          status: 200,
          byteLength: 96,
          data: {
            data: [
              { material_id: 'mp-149', formula_pretty: 'Si', band_gap: 0.61 },
            ],
          },
        };
      },
    });

    const rec = makeResponseRecorder();
    await dispatch(
      {
        context: makeContext(),
        binding: makeBinding(),
        employeeInstanceId: EMPLOYEE_ID,
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        closeProof: async () => {},
      },
      {
        endpoint: 'materials/summary',
        materialIds: ['mp-149'],
        fields: ['material_id', 'formula_pretty', 'band_gap'],
        limit: 5,
      },
      rec.res,
      new AbortController().signal,
    );

    expect(observedUrl?.origin).toBe(MATERIALS_PROJECT_ORIGIN);
    expect(observedUrl?.pathname).toBe('/materials/summary/');
    expect(observedUrl?.searchParams.get('material_ids')).toBe('mp-149');
    expect(observedUrl?.searchParams.get('_limit')).toBe('5');
    expect(observedHeaders?.['x-api-key']).toBe(hostSecret);

    expect(rec.getStatus()).toBe(200);
    expect(rec.getBodyText()).not.toContain(hostSecret);
    expect(JSON.stringify(metrics)).not.toContain(hostSecret);
    expect(metrics[0]).toMatchObject({
      name: 'science.mp_proxy.request',
      outcome: 'ok',
      status: 200,
    });
  });

  it('enforces tenant rate limits, pack revocation (0 bytes delivered), timeout, and 256 KiB cap', async () => {
    const { vm, admission } = makeAdmissionFixture();
    const hostSecret = 'mp-secret-never-echoed';

    // 1. Pack disabled -> DENIED before upstream fetch
    const disabledDispatch = createHostMaterialsProjectProxy({
      vm,
      admission,
      apiKey: hostSecret,
      assertSciencePackEnabled: async () => false,
      fetcher: vi.fn(),
    });
    await expect(
      disabledDispatch(
        {
          context: makeContext(),
          binding: makeBinding(),
          employeeInstanceId: EMPLOYEE_ID,
          signal: new AbortController().signal,
          assertCurrent: async () => {},
          closeProof: async () => {},
        },
        { endpoint: 'materials/core', elements: ['Si'] },
        makeResponseRecorder().res,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'DENIED' });

    // 2. Revoked mid-flight after upstream returns -> 0 bytes delivered (S1)
    let checks = 0;
    const midRevokeDispatch = createHostMaterialsProjectProxy({
      vm,
      admission,
      apiKey: hostSecret,
      assertSciencePackEnabled: async () => ++checks === 1,
      fetcher: async () => ({
        kind: 'ok',
        status: 200,
        byteLength: 40,
        data: { data: [{ material_id: 'mp-149' }] },
      }),
    });
    const revokedRec = makeResponseRecorder();
    await expect(
      midRevokeDispatch(
        {
          context: makeContext(),
          binding: makeBinding(),
          employeeInstanceId: EMPLOYEE_ID,
          signal: new AbortController().signal,
          assertCurrent: async () => {},
          closeProof: async () => {},
        },
        { endpoint: 'materials/summary', materialIds: ['mp-149'] },
        revokedRec.res,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'DENIED' });
    expect(revokedRec.getBodyText()).toBe('');

    // 3. Tenant rate limit (1 req/min)
    const rateLimitedDispatch = createHostMaterialsProjectProxy({
      vm,
      admission,
      apiKey: hostSecret,
      requestsPerTenantPerMinute: 1,
      assertSciencePackEnabled: async () => true,
      fetcher: async () => ({ kind: 'timeout' }),
      now: () => 10_000,
    });
    const timeoutRec = makeResponseRecorder();
    await rateLimitedDispatch(
      {
        context: makeContext(),
        binding: makeBinding(),
        employeeInstanceId: EMPLOYEE_ID,
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        closeProof: async () => {},
      },
      { endpoint: 'materials/thermo', formula: 'LiFePO4' },
      timeoutRec.res,
      new AbortController().signal,
    );
    expect(timeoutRec.getStatus()).toBe(504);
    expect(timeoutRec.getBodyText()).not.toContain(hostSecret);

    await expect(
      rateLimitedDispatch(
        {
          context: makeContext(),
          binding: makeBinding(),
          employeeInstanceId: EMPLOYEE_ID,
          signal: new AbortController().signal,
          assertCurrent: async () => {},
          closeProof: async () => {},
        },
        { endpoint: 'materials/thermo', formula: 'LiFePO4' },
        makeResponseRecorder().res,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });

    // 4. Oversized body (> 256 KiB) fails closed safely
    const hugeDispatch = createHostMaterialsProjectProxy({
      vm,
      admission,
      apiKey: hostSecret,
      assertSciencePackEnabled: async () => true,
      fetcher: async () => ({ kind: 'body_too_large' }),
    });
    const hugeRec = makeResponseRecorder();
    await hugeDispatch(
      {
        context: makeContext(),
        binding: makeBinding(),
        employeeInstanceId: EMPLOYEE_ID,
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        closeProof: async () => {},
      },
      { endpoint: 'materials/summary', formula: 'Si' },
      hugeRec.res,
      new AbortController().signal,
    );
    expect(hugeRec.getStatus()).toBe(502);
    expect((hugeRec.getJson() as { error: { code: string } }).error.code).toBe(
      'MP_RESPONSE_TOO_LARGE',
    );
  });

  it('parses bounded Guest requests strictly and authorizes single-use egress binding', async () => {
    const validPayload = JSON.stringify({
      adapterId: 'a'.repeat(64),
      sessionId: 'sess-1',
      ticket: randomUUID(),
      endpoint: 'materials/summary',
      materialIds: ['mp-149'],
    });
    const makeReq = (
      body: string,
      extraHeaders: Record<string, string> = {},
    ) => {
      const stream = Readable.from([Buffer.from(body)]) as IncomingMessage;
      stream.headers = {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
        ...extraHeaders,
      };
      return stream;
    };

    const parsed = await readGuestMaterialsProjectRequest(
      makeReq(validPayload),
      new AbortController().signal,
    );
    expect(parsed.materialIds).toEqual(['mp-149']);

    // Invalid materialId / path traversal rejected
    const badPayload = JSON.stringify({
      adapterId: 'a'.repeat(64),
      sessionId: 'sess-1',
      ticket: randomUUID(),
      endpoint: '../admin',
      materialIds: ['mp-149'],
    });
    await expect(
      readGuestMaterialsProjectRequest(
        makeReq(badPayload),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'DENIED' });

    // Single-use bindMaterialsProjectProxy in createProductionEgressAuthority
    const lifetime = new AbortController().signal;
    const egress = createProductionEgressAuthority({
      startup: { catalog: vi.fn() },
      modelAuthority: { assertCall: vi.fn() },
      modelRoute: () => true,
      lifetime,
    });
    const ctx = makeContext();
    const binding = makeBinding();
    const signal = new AbortController().signal;
    const verify = vi.fn(async () => {});

    egress.bindMaterialsProjectProxy(ctx, binding, signal, verify);
    await egress.authority.allow(
      ctx,
      binding,
      materialsProjectProxyRoute,
      signal,
    );
    expect(verify).toHaveBeenCalledTimes(1);
    // Replay of consumed single-use binding must be denied!
    await expect(
      egress.authority.allow(ctx, binding, materialsProjectProxyRoute, signal),
    ).rejects.toMatchObject({ code: 'DENIED' });
  });
});
