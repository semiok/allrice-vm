import Agents from '@deepseek-ai/dsh-agent';
import { loadFixtureToolRuntime } from '../../test/native-tool-call.fixture.js';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import { Readable, Writable } from 'node:stream';
import type { RequestContext } from '@allrice/contracts';
import { DataAccessError } from '@allrice/database';
import {
  createEgressGateway,
  EgressError,
  type GuestEgressAccess,
} from '@allrice/egress-gateway';
import {
  PersonVmError,
  type PersonVmAdmissionBindingPort,
  type PersonVmAdmissionBoundary,
  type PersonVmBinding,
} from '@allrice/person-vm';
import { Context } from '@deepseek-ai/cordis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAccountEmployeeToolRegistry } from '../native-web/account-capabilities/registry.js';
import { createProductionEgressAuthority } from '../person-vm/model-authorization/egress-authority.js';
// @ts-expect-error The sealed guest plugin is copied as JavaScript.
import { observeScienceProxyCalls } from '../../dsh/allrice-native-web-owner.mjs';
import {
  MATERIALS_PROJECT_ORIGIN,
  createHostMaterialsProjectProxy,
  createTurnMaterialsProjectProxyServices,
  materialsProjectProxyPath,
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
    admit: vi.fn(async (_ctx, binding, participant) => ({
      permitId: randomUUID(),
      binding,
      participant,
      disposition: 'queued' as const,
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
  it('resolves ALLRICE_MP_API_KEY ahead of ALLRICE_MATERIALS_PROJECT_API_KEY and MP_API_KEY in host memory only', () => {
    vi.stubEnv('ALLRICE_MP_API_KEY', '');
    vi.stubEnv('ALLRICE_MATERIALS_PROJECT_API_KEY', '');
    vi.stubEnv('MP_API_KEY', '');
    expect(resolveMaterialsProjectApiKey()).toBeUndefined();

    vi.stubEnv('MP_API_KEY', 'mp-fallback-key');
    expect(resolveMaterialsProjectApiKey()).toBe('mp-fallback-key');

    vi.stubEnv('ALLRICE_MATERIALS_PROJECT_API_KEY', 'mp-full-env-key');
    expect(resolveMaterialsProjectApiKey()).toBe('mp-full-env-key');

    vi.stubEnv('ALLRICE_MP_API_KEY', 'mp-primary-key');
    expect(resolveMaterialsProjectApiKey()).toBe('mp-primary-key');
  });

  it('fails closed with MP_API_KEY_NOT_CONFIGURED and offline COD/OQMD/Alexandria hints when key is absent', async () => {
    vi.stubEnv('ALLRICE_MP_API_KEY', '');
    vi.stubEnv('ALLRICE_MATERIALS_PROJECT_API_KEY', '');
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

    // 2. Revoked mid-flight after upstream returns -> 0 bytes delivered (S1) + denied metric
    let checks = 0;
    const midRevokeMetrics: MaterialsProjectProxyMetricEvent[] = [];
    const midRevokeDispatch = createHostMaterialsProjectProxy({
      vm,
      admission,
      apiKey: hostSecret,
      assertSciencePackEnabled: async () => ++checks === 1,
      onMetric: (event) => midRevokeMetrics.push(event),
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
    expect(midRevokeMetrics).toEqual([
      expect.objectContaining({
        name: 'science.mp_proxy.request',
        organizationId: ORG_ID,
        endpoint: 'materials/summary',
        outcome: 'denied',
        status: 403,
        responseBytes: 0,
      }),
    ]);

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

  it('decouples Guest observeScienceProxyCalls + Host service from web_search, skips quota debit on missing key, and always finishes admission even if closeProof rejects', async () => {
    const adapterId = 'b'.repeat(64);
    const capability = 'cap-secret-token-xyz';
    const mpSecret = 'mp-live-secret-roundtrip';
    const sessionId = 'root-session-science-1';
    const registeredTools: {
      name: string;
      execute: (args: unknown, ctx: unknown) => Promise<unknown>;
    }[] = [];

    // 1. Default non-science session registers ZERO tools (S2 tool stability).
    const defaultTools: unknown[] = [];
    const promptHook = vi.fn();
    const materialsFetch = vi.fn();
    const defaultGuest = observeScienceProxyCalls(
      {
        on: promptHook,
        tools: {
          register: (tool: unknown) => {
            defaultTools.push(tool);
            return () => {};
          },
        },
      },
      adapterId,
      new AbortController().signal,
      () => null,
      {
        origin: 'http://127.0.0.1:43210',
        capability,
        enabled: false,
        fetch: materialsFetch,
      },
    );
    expect(defaultTools).toHaveLength(0);
    await expect(
      defaultGuest.call({
        sessionId,
        callId: 'disabled',
        endpoint: 'materials/summary',
      }),
    ).rejects.toThrow('Materials Project host proxy is unavailable');
    expect(defaultGuest.definition).toBeUndefined();
    expect(promptHook).not.toHaveBeenCalled();
    expect(materialsFetch).not.toHaveBeenCalled();
    defaultGuest.dispose();

    // 2. Materials-science session registers `materials_project_query` and
    // completes a real Guest -> Host round-trip WITHOUT webSearch / DEEPSEEK_API_KEY!
    const ctx = makeContext();
    const binding = makeBinding();
    const bound = vi.fn();
    const guestRef: {
      current?: ReturnType<typeof observeScienceProxyCalls>;
    } = {};

    const e2eFixture = makeAdmissionFixture();
    const services = createTurnMaterialsProjectProxyServices({
      bind: bound,
      vm: e2eFixture.vm,
      admission: e2eFixture.admission,
      scopedApplies: () => true,
      authorizeAccountScienceProxy: async (_b, wanted, caller) => {
        const res = guestRef.current!.observe(wanted, { signal: caller });
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        const firstChunk = await reader.read();
        const line = Buffer.from(firstChunk.value!).toString('utf8').trim();
        const proof = JSON.parse(line) as { sessionId: string };
        expect(proof.sessionId).toBe(sessionId);
        // Replaying the consumed single-use ticket must return 404.
        expect(
          guestRef.current!.observe(wanted, { signal: caller }).status,
        ).toBe(404);
        return {
          context: ctx,
          binding,
          employeeInstanceId: EMPLOYEE_ID,
          signal: caller,
          assertCurrent: async () => {},
          closeProof: async () => {
            await reader.cancel().catch(() => {});
          },
        };
      },
      run: (_sig, fn) => fn(new AbortController().signal),
      selected: new Map(),
      live: new AbortController().signal,
      resolveLiveSession: vi.fn(),
      findPromptContributors: vi.fn(),
      proxyOptions: {
        apiKey: mpSecret,
        requestsPerTenantPerMinute: 1,
        assertSciencePackEnabled: async () => true,
        fetcher: async (url, opts) => {
          expect(url.origin).toBe(MATERIALS_PROJECT_ORIGIN);
          expect(opts.headers['x-api-key']).toBe(mpSecret);
          return {
            kind: 'ok',
            status: 200,
            byteLength: 48,
            data: { data: [{ material_id: 'mp-149', formula_pretty: 'Si' }] },
          };
        },
        onMetric: () => {},
      },
    });
    expect(services).toHaveLength(1);
    const service = services[0]!;
    expect(service.path).toBe(materialsProjectProxyPath);

    const guestFetch = async (target: URL, init: RequestInit) => {
      expect(target.pathname).toBe(materialsProjectProxyPath);
      expect((init.headers as Record<string, string>).authorization).toBe(
        `Bearer ${capability}`,
      );
      const bodyStr = String(init.body);
      const req = Readable.from([Buffer.from(bodyStr)]) as IncomingMessage;
      req.headers = {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(bodyStr)),
      };
      const resolved = await service.resolve!(
        req,
        binding,
        init.signal!,
        (val: string) => {
          if (val.includes(capability)) throw new Error('CAPABILITY_LEAK');
        },
      );
      const rec = makeResponseRecorder();
      await resolved.dispatch!(rec.res, init.signal!);
      await resolved.close?.();
      return new Response(rec.getBodyText(), {
        status: rec.getStatus(),
        headers: { 'content-type': 'application/json' },
      });
    };

    guestRef.current = observeScienceProxyCalls(
      {
        tools: {
          register: (tool: {
            name: string;
            execute: (args: unknown, ctx: unknown) => Promise<unknown>;
          }) => {
            registeredTools.push(tool);
            return () => {};
          },
        },
      },
      adapterId,
      new AbortController().signal,
      (sid: string) =>
        sid === sessionId
          ? {
              signal: new AbortController().signal,
              proof: {
                rootSessionId: sessionId,
                claims: [
                  {
                    sessionId,
                    requestId: randomUUID(),
                    messageId: randomUUID(),
                    turn: 1,
                  },
                ],
                turn: 1,
                cursor: 0,
              },
            }
          : null,
      {
        origin: 'http://127.0.0.1:43210',
        capability,
        enabled: true,
        fetch: guestFetch,
      },
    );

    expect(registeredTools.map((t) => t.name)).toEqual([
      'materials_project_query',
    ]);
    const rawToolResult = (await registeredTools[0]!.execute(
      { endpoint: 'materials/summary', materialIds: ['mp-149'] },
      { session: { id: sessionId }, callId: 'tool-mp-1' },
    )) as string;
    const toolResult = JSON.parse(rawToolResult) as {
      source: string;
      endpoint: string;
      data: { data: { material_id: string }[] };
    };
    expect(toolResult.source).toBe('materials-project');
    expect(toolResult.endpoint).toBe('materials/summary');
    expect(toolResult.data.data[0]?.material_id).toBe('mp-149');
    expect(rawToolResult).not.toContain(mpSecret);
    expect(bound).toHaveBeenCalledTimes(1);
    guestRef.current.dispose();

    // 3. Missing API key MUST NOT debit tenant quota, AND rejecting closeProof MUST still call admission.finish!
    vi.stubEnv('ALLRICE_MP_API_KEY', '');
    vi.stubEnv('MP_API_KEY', '');
    const missingFixture = makeAdmissionFixture();
    const proxy = createHostMaterialsProjectProxy({
      vm: missingFixture.vm,
      admission: missingFixture.admission,
      requestsPerTenantPerMinute: 1,
      assertSciencePackEnabled: async () => true,
      onMetric: () => {},
    });

    // Call twice with requestsPerMinute = 1 -> BOTH return 503 (never 429!),
    // proving missing-key fail-closed does not burn tenant quota.
    for (let i = 0; i < 2; i += 1) {
      const rec = makeResponseRecorder();
      await proxy(
        {
          context: ctx,
          binding,
          employeeInstanceId: EMPLOYEE_ID,
          signal: new AbortController().signal,
          assertCurrent: async () => {},
          closeProof: async () => {},
        },
        { endpoint: 'materials/summary', materialIds: ['mp-149'] },
        rec.res,
        new AbortController().signal,
      );
      expect(rec.getStatus()).toBe(503);
    }

    // Throwing closeProof still invokes admission.finish(permit).
    const rec3 = makeResponseRecorder();
    await expect(
      proxy(
        {
          context: ctx,
          binding,
          employeeInstanceId: EMPLOYEE_ID,
          signal: new AbortController().signal,
          assertCurrent: async () => {},
          closeProof: async () => {
            throw new Error('proof_close_boom');
          },
        },
        { endpoint: 'materials/summary', materialIds: ['mp-149'] },
        rec3.res,
        new AbortController().signal,
      ),
    ).rejects.toThrow('proof_close_boom');
    expect(missingFixture.admission.finish).toHaveBeenCalledTimes(3);
  });

  it('registers materials_project_query on real DSH ToolRuntime + Account registry, cleans up on dispose, and surfaces offline fallback volumes in errors', async () => {
    vi.stubEnv('ALLRICE_MP_API_KEY', '');
    vi.stubEnv('MP_API_KEY', '');

    const dshCtx = new Context();
    await loadFixtureToolRuntime(dshCtx);
    await dshCtx.plugin(Agents).await();
    try {
      const registry = createAccountEmployeeToolRegistry(dshCtx);
      const binding = makeBinding();
      const reqCtx = makeContext();
      const adapterId = randomUUID();
      const sessionId = randomUUID();
      const capability = 'mp-real-dsh-cap-secret';

      const fixture = makeAdmissionFixture();
      const proxy = createHostMaterialsProjectProxy({
        vm: fixture.vm,
        admission: fixture.admission,
        requestsPerTenantPerMinute: 5,
        assertSciencePackEnabled: async () => true,
        onMetric: () => {},
      });

      const guest = observeScienceProxyCalls(
        dshCtx,
        adapterId,
        new AbortController().signal,
        (sid: string) =>
          sid === sessionId
            ? {
                signal: new AbortController().signal,
                proof: {
                  rootSessionId: sessionId,
                  claims: [
                    {
                      sessionId,
                      requestId: randomUUID(),
                      messageId: randomUUID(),
                      turn: 1,
                    },
                  ],
                  turn: 1,
                  cursor: 0,
                },
              }
            : null,
        {
          origin: 'http://127.0.0.1:43210',
          capability,
          enabled: true,
          fetch: async (_target: URL, init: RequestInit) => {
            const parsed = JSON.parse(String(init.body)) as {
              endpoint: 'materials/summary';
              materialIds?: string[];
            };
            const rec = makeResponseRecorder();
            await proxy(
              {
                context: reqCtx,
                binding,
                employeeInstanceId: EMPLOYEE_ID,
                signal: init.signal!,
                assertCurrent: async () => {},
                closeProof: async () => {},
              },
              {
                endpoint: parsed.endpoint,
                materialIds: parsed.materialIds,
              },
              rec.res,
              init.signal!,
            );
            return new Response(rec.getBodyText(), {
              status: rec.getStatus(),
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      );

      // 1. Real DSH ToolRuntime accepted registration (valid output schema + render)
      expect(guest.definition).toBeDefined();
      expect(dshCtx.tools.get('materials_project_query')).toBe(
        guest.definition,
      );

      // 2. Real Account registry admits exact registered definition and rejects duplicates
      registry.admitScienceProxyTool(guest.definition as never);
      expect(registry.admitted.get('materials_project_query')).toBe(
        guest.definition,
      );
      expect(() =>
        registry.admitScienceProxyTool(guest.definition as never),
      ).toThrow();

      // 3. Executing when MP_API_KEY is missing surfaces code + offline mount paths in Error.message
      let thrownMessage = '';
      try {
        await (
          guest.definition as {
            execute: (args: unknown, ctx: unknown) => Promise<unknown>;
          }
        ).execute(
          { endpoint: 'materials/summary', materialIds: ['mp-149'] },
          { session: { id: sessionId }, callId: 'tool-mp-offline-1' },
        );
      } catch (error) {
        thrownMessage = error instanceof Error ? error.message : String(error);
      }
      expect(thrownMessage).toContain('[MP_API_KEY_NOT_CONFIGURED]');
      expect(thrownMessage).toContain('/opt/refdata/materials-cod');
      expect(thrownMessage).toContain('/opt/refdata/materials-oqmd');
      expect(thrownMessage).toContain('/opt/refdata/materials-alexandria');

      // 4. Disposing releases both ToolRuntime registration and Account registry admission
      guest.dispose();
      expect(dshCtx.tools.get('materials_project_query')).toBeUndefined();
      expect(registry.admitted.has('materials_project_query')).toBe(false);
    } finally {
      await dshCtx.fiber.dispose();
    }
  });

  it('normalizes empty optional arrays/null/blank formula on both Guest and Host while enforcing strict security bounds', async () => {
    const adapterId = 'c'.repeat(64);
    const makeReq = (payload: unknown) => {
      const body = JSON.stringify(payload);
      const stream = Readable.from([Buffer.from(body)]) as IncomingMessage;
      stream.headers = {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
      };
      return stream;
    };

    // 1. Exact real-machine payload from gpt-6.2-sol (elements: []) must be accepted!
    const livePayload = {
      adapterId,
      sessionId: 'sess-live-mp',
      ticket: randomUUID(),
      endpoint: 'materials/summary',
      materialIds: ['mp-149'],
      formula: 'Si',
      elements: [],
      fields: ['material_id', 'formula_pretty', 'band_gap'],
      limit: 1,
    };
    const parsedLive = await readGuestMaterialsProjectRequest(
      makeReq(livePayload),
      new AbortController().signal,
    );
    expect(parsedLive).toMatchObject({
      endpoint: 'materials/summary',
      materialIds: ['mp-149'],
      formula: 'Si',
      fields: ['material_id', 'formula_pretty', 'band_gap'],
      limit: 1,
    });
    expect(parsedLive.elements).toBeUndefined();

    // 2. Empty materialIds/fields, blank formula, and null limit normalize cleanly when another selector exists.
    const parsedMixed = await readGuestMaterialsProjectRequest(
      makeReq({
        adapterId,
        sessionId: 'sess-mixed',
        ticket: randomUUID(),
        endpoint: 'materials/thermo',
        materialIds: [],
        formula: '   ',
        elements: ['Si', 'O'],
        fields: [],
        limit: null,
      }),
      new AbortController().signal,
    );
    expect(parsedMixed.elements).toEqual(['Si', 'O']);
    expect(parsedMixed.materialIds).toBeUndefined();
    expect(parsedMixed.formula).toBeUndefined();
    expect(parsedMixed.fields).toBeUndefined();
    expect(parsedMixed.limit).toBeUndefined();

    // 3. Security bounds: ALL invalid/missing/unknown/oversized payloads must STILL throw EgressError('DENIED')!
    const invalidPayloads: unknown[] = [
      // All selectors empty after normalization -> rejected by hasSelector
      {
        adapterId,
        sessionId: 'sess-empty',
        ticket: randomUUID(),
        endpoint: 'materials/summary',
        materialIds: [],
        elements: [],
        formula: '   ',
      },
      // Unknown property even if empty array or null -> rejected by .strict()
      {
        adapterId,
        sessionId: 'sess-unknown-arr',
        ticket: randomUUID(),
        endpoint: 'materials/summary',
        materialIds: ['mp-149'],
        extraField: [],
      },
      {
        adapterId,
        sessionId: 'sess-unknown-null',
        ticket: randomUUID(),
        endpoint: 'materials/summary',
        materialIds: ['mp-149'],
        extraNull: null,
      },
      // Non-empty array with invalid element -> rejected
      {
        adapterId,
        sessionId: 'sess-bad-elem',
        ticket: randomUUID(),
        endpoint: 'materials/summary',
        materialIds: ['mp-149'],
        elements: [''],
      },
      // Wrong type for limit (empty string) -> rejected
      {
        adapterId,
        sessionId: 'sess-bad-limit',
        ticket: randomUUID(),
        endpoint: 'materials/summary',
        materialIds: ['mp-149'],
        limit: '',
      },
      // Out-of-bounds limit -> rejected
      {
        adapterId,
        sessionId: 'sess-huge-limit',
        ticket: randomUUID(),
        endpoint: 'materials/summary',
        materialIds: ['mp-149'],
        limit: 51,
      },
      // Oversized elements array (> 8) -> rejected
      {
        adapterId,
        sessionId: 'sess-too-many-elements',
        ticket: randomUUID(),
        endpoint: 'materials/summary',
        elements: ['H', 'He', 'Li', 'Be', 'B', 'C', 'N', 'O', 'F'],
      },
      // Oversized payload (> 8 KiB) -> rejected
      {
        adapterId,
        sessionId: 'sess-oversized',
        ticket: randomUUID(),
        endpoint: 'materials/summary',
        formula: 'Si'.repeat(5000),
      },
    ];
    for (const bad of invalidPayloads) {
      await expect(
        readGuestMaterialsProjectRequest(
          makeReq(bad),
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'DENIED' });
    }

    // Own "__proto__" key in raw JSON wire payload must be rejected by Host (not silently dropped).
    const protoRawJson = `{"__proto__":{"polluted":true},"adapterId":"${adapterId}","sessionId":"sess-proto","ticket":"${randomUUID()}","endpoint":"materials/summary","formula":"Si"}`;
    const protoReq = Object.assign(Readable.from([Buffer.from(protoRawJson)]), {
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(protoRawJson)),
      },
    }) as unknown as IncomingMessage;
    await expect(
      readGuestMaterialsProjectRequest(protoReq, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'DENIED' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // 4. Guest observeScienceProxyCalls strips empty optional arrays/blank formula before wire send,
    //    rejects unknown/spoofed/__proto__ keys and empty selectors with actionable S3 hints (0 Host calls).
    const capturedBodies: Record<string, unknown>[] = [];
    const registered: {
      name: string;
      execute: (args: unknown, ctx: unknown) => Promise<unknown>;
    }[] = [];
    const sessionId = 'root-session-mp-norm';
    const guest = observeScienceProxyCalls(
      {
        tools: {
          register: (tool: {
            name: string;
            execute: (args: unknown, ctx: unknown) => Promise<unknown>;
          }) => {
            registered.push(tool);
            return () => {};
          },
        },
      },
      adapterId,
      new AbortController().signal,
      (sid: string) =>
        sid === sessionId
          ? {
              signal: new AbortController().signal,
              proof: {
                rootSessionId: sessionId,
                claims: [
                  {
                    sessionId,
                    requestId: randomUUID(),
                    messageId: randomUUID(),
                    turn: 1,
                  },
                ],
                turn: 1,
                cursor: 0,
              },
            }
          : null,
      {
        origin: 'http://127.0.0.1:43210',
        capability: 'cap-norm-secret',
        enabled: true,
        fetch: async (_target: URL, init: RequestInit) => {
          const parsedBody = JSON.parse(String(init.body)) as Record<
            string,
            unknown
          >;
          capturedBodies.push(parsedBody);
          // Validate the wire body through the real Host parser!
          await readGuestMaterialsProjectRequest(
            makeReq(parsedBody),
            init.signal!,
          );
          return new Response(
            JSON.stringify({
              ok: true,
              source: 'materials-project',
              endpoint: 'materials/summary',
              data: { data: [{ material_id: 'mp-149' }] },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    );
    try {
      // Valid real-world payload with empty elements / blank formula passes cleanly.
      await registered[0]!.execute(
        {
          endpoint: 'materials/summary',
          materialIds: ['mp-149'],
          formula: '   ',
          elements: [],
          fields: ['material_id'],
          limit: 1,
        },
        { session: { id: sessionId }, callId: 'tool-mp-norm-1' },
      );
      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]).toMatchObject({
        adapterId,
        sessionId,
        endpoint: 'materials/summary',
        materialIds: ['mp-149'],
        fields: ['material_id'],
        limit: 1,
      });
      expect(Object.hasOwn(capturedBodies[0]!, 'elements')).toBe(false);
      expect(Object.hasOwn(capturedBodies[0]!, 'formula')).toBe(false);

      // Metadata spoof keys, own "__proto__", empty selectors, and invalid limit are rejected
      // on Guest with actionable S3 hints and ZERO extra Host requests.
      await expect(
        registered[0]!.execute(
          {
            endpoint: 'materials/summary',
            materialIds: ['mp-149'],
            adapterId: 'f'.repeat(64),
          },
          { session: { id: sessionId }, callId: 'tool-mp-spoof' },
        ),
      ).rejects.toThrow(
        /Invalid Materials Project query parameter "adapterId"/,
      );

      const protoArgs = JSON.parse(
        '{"endpoint":"materials/summary","formula":"Si","__proto__":{"polluted":true}}',
      ) as Record<string, unknown>;
      await expect(
        registered[0]!.execute(protoArgs, {
          session: { id: sessionId },
          callId: 'tool-mp-proto',
        }),
      ).rejects.toThrow(
        /Invalid Materials Project query parameter "__proto__"/,
      );

      await expect(
        registered[0]!.execute(
          {
            endpoint: 'materials/summary',
            formula: '   ',
            elements: [],
            materialIds: [],
          },
          { session: { id: sessionId }, callId: 'tool-mp-empty-selectors' },
        ),
      ).rejects.toThrow(/at least one non-empty selector/);

      await expect(
        registered[0]!.execute(
          {
            endpoint: 'materials/summary',
            formula: 'Si',
            limit: 500,
          },
          { session: { id: sessionId }, callId: 'tool-mp-bad-limit' },
        ),
      ).rejects.toThrow(/parameter "limit"/);

      // Common LLM format errors fail locally on Guest with actionable S3 regex hints (0 Host calls).
      await expect(
        registered[0]!.execute(
          {
            endpoint: 'materials/summary',
            elements: ['silicon'],
          },
          { session: { id: sessionId }, callId: 'tool-mp-bad-element' },
        ),
      ).rejects.toThrow(/parameter "elements".*element symbols/);

      await expect(
        registered[0]!.execute(
          {
            endpoint: 'materials/summary',
            materialIds: ['149'],
          },
          { session: { id: sessionId }, callId: 'tool-mp-bad-id' },
        ),
      ).rejects.toThrow(/parameter "materialIds".*mp-/);

      await expect(
        registered[0]!.execute(
          {
            endpoint: 'materials/summary',
            formula: 'Si',
            fields: ['bandGap'],
          },
          { session: { id: sessionId }, callId: 'tool-mp-bad-field' },
        ),
      ).rejects.toThrow(/parameter "fields".*snake_case/);

      await expect(
        registered[0]!.execute(
          {
            endpoint: 'materials/summary',
            formula: 'SiO₂',
          },
          { session: { id: sessionId }, callId: 'tool-mp-bad-formula' },
        ),
      ).rejects.toThrow(/parameter "formula".*ASCII/);

      expect(capturedBodies).toHaveLength(1);
    } finally {
      guest.dispose();
    }
  });

  it('completes a real loopback EgressGateway HTTP round-trip using ALLRICE_MATERIALS_PROJECT_API_KEY and emits denied metric on upstream DNS denial', async () => {
    const mpSecret = 'mp-allrice-full-env-secret-999';
    vi.stubEnv('ALLRICE_MP_API_KEY', '');
    vi.stubEnv('ALLRICE_MATERIALS_PROJECT_API_KEY', mpSecret);
    vi.stubEnv('MP_API_KEY', '');

    const probeServer = createServer();
    await new Promise<void>((resolve) =>
      probeServer.listen(0, '127.0.0.1', resolve),
    );
    const addr = probeServer.address();
    if (!addr || typeof addr === 'string') throw new Error('expected port');
    const port = addr.port;
    await new Promise<void>((resolve, reject) =>
      probeServer.close((err) => (err ? reject(err) : resolve())),
    );

    const adapterId = 'c'.repeat(64);
    const sessionId = 'root-session-egress-gw-1';
    const ctx = makeContext();
    const binding = makeBinding();
    const lifetime = new AbortController();
    const { vm, admission } = makeAdmissionFixture();
    const egressAuth = createProductionEgressAuthority({
      startup: { catalog: vi.fn() },
      modelAuthority: { assertCall: vi.fn() },
      modelRoute: () => true,
      accountHost: true,
      lifetime: lifetime.signal,
    });
    const metrics: MaterialsProjectProxyMetricEvent[] = [];
    let denyNextUpstream = false;
    const guestRef: {
      current?: ReturnType<typeof observeScienceProxyCalls>;
    } = {};

    const services = createTurnMaterialsProjectProxyServices({
      bind: egressAuth.bindMaterialsProjectProxy,
      vm,
      admission,
      authorizeAccountScienceProxy: async (_b, wanted, caller) => {
        const res = guestRef.current!.observe(wanted, { signal: caller });
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        const first = await reader.read();
        const proof = JSON.parse(
          Buffer.from(first.value!).toString('utf8').trim(),
        ) as { sessionId: string };
        expect(proof.sessionId).toBe(sessionId);
        return {
          context: ctx,
          binding,
          employeeInstanceId: EMPLOYEE_ID,
          signal: caller,
          assertCurrent: async () => {},
          closeProof: async () => {
            await reader.cancel().catch(() => {});
          },
        };
      },
      run: (_sig, fn) => fn(new AbortController().signal),
      selected: new Map(),
      live: lifetime.signal,
      resolveLiveSession: vi.fn(),
      findPromptContributors: vi.fn(),
      proxyOptions: {
        assertSciencePackEnabled: async () => true,
        onMetric: (event) => metrics.push(event),
        fetcher: async (url, opts) => {
          expect(url.origin).toBe(MATERIALS_PROJECT_ORIGIN);
          expect(opts.headers['x-api-key']).toBe(mpSecret);
          if (denyNextUpstream) {
            throw new EgressError('DENIED');
          }
          return {
            kind: 'ok',
            status: 200,
            byteLength: 56,
            data: {
              data: [{ material_id: 'mp-149', formula_pretty: 'Si' }],
            },
          };
        },
      },
    });

    let access: GuestEgressAccess | undefined;
    const gateway = createEgressGateway({
      policy: { routes: [] },
      services,
      admission,
      vm,
      authority: egressAuth.authority,
      transport: {
        read: vi.fn(),
      },
      provisioner: {
        endpoint: async () => ({
          host: '127.0.0.1',
          port,
          guestOrigin: `http://127.0.0.1:${port}`,
        }),
        install: async (_b, _m, installed) => {
          access = installed;
        },
        remove: async () => {},
      },
      revokeModel: async () => {},
      lifetime: lifetime.signal,
    });

    const receipt = await gateway.prepare(
      binding,
      { gatewayPorts: [port], mount: '/synthetic/mp-gw' },
      lifetime.signal,
    );
    expect(access).toBeDefined();

    const registeredTools: {
      name: string;
      execute: (args: unknown, ctx: unknown) => Promise<unknown>;
    }[] = [];
    guestRef.current = observeScienceProxyCalls(
      {
        tools: {
          register: (tool: {
            name: string;
            execute: (args: unknown, ctx: unknown) => Promise<unknown>;
          }) => {
            registeredTools.push(tool);
            return () => {};
          },
        },
      },
      adapterId,
      lifetime.signal,
      (sid: string) =>
        sid === sessionId
          ? {
              signal: lifetime.signal,
              proof: {
                rootSessionId: sessionId,
                claims: [
                  {
                    sessionId,
                    requestId: randomUUID(),
                    messageId: randomUUID(),
                    turn: 1,
                  },
                ],
                turn: 1,
                cursor: 0,
              },
            }
          : null,
      {
        origin: access!.origin,
        capability: access!.capability,
        enabled: true,
      },
    );

    try {
      const okRaw = (await registeredTools[0]!.execute(
        { endpoint: 'materials/summary', materialIds: ['mp-149'] },
        { session: { id: sessionId }, callId: 'gw-mp-ok' },
      )) as string;
      expect(okRaw).not.toContain(mpSecret);
      expect(JSON.parse(okRaw)).toMatchObject({
        ok: true,
        source: 'materials-project',
        endpoint: 'materials/summary',
        data: { data: [{ material_id: 'mp-149', formula_pretty: 'Si' }] },
      });

      denyNextUpstream = true;
      await expect(
        registeredTools[0]!.execute(
          { endpoint: 'materials/summary', materialIds: ['mp-149'] },
          { session: { id: sessionId }, callId: 'gw-mp-denied' },
        ),
      ).rejects.toThrow(/\[DENIED\]/);

      expect(metrics).toEqual([
        expect.objectContaining({
          name: 'science.mp_proxy.request',
          organizationId: ORG_ID,
          endpoint: 'materials/summary',
          outcome: 'ok',
          status: 200,
        }),
        expect.objectContaining({
          name: 'science.mp_proxy.request',
          organizationId: ORG_ID,
          endpoint: 'materials/summary',
          outcome: 'denied',
          status: 403,
          responseBytes: 0,
        }),
      ]);
      expect(JSON.stringify(metrics)).not.toContain(mpSecret);
    } finally {
      guestRef.current.dispose();
      await gateway.revoke(receipt, 'stop', new AbortController().signal);
      lifetime.abort();
    }
  });

  it('emits a single sanitized denied metric for non-EgressError mid-flight authorization denials', async () => {
    const mpSecret = 'mp-midflight-denial-secret-777';
    const denialCases: readonly {
      readonly label: string;
      readonly error: Error;
      readonly where: 'assertCurrent' | 'assertAdmissionBinding';
    }[] = [
      {
        label: 'PersonVmError(AUTHORIZATION_DENIED)',
        error: new PersonVmError('AUTHORIZATION_DENIED'),
        where: 'assertCurrent',
      },
      {
        label: 'DataAccessError(authorization_denied)',
        error: new DataAccessError('authorization_denied'),
        where: 'assertCurrent',
      },
      {
        label: 'DataAccessError(authentication_required)',
        error: new DataAccessError('authentication_required'),
        where: 'assertCurrent',
      },
      {
        label: 'DataAccessError(not_found)',
        error: new DataAccessError('not_found'),
        where: 'assertCurrent',
      },
      {
        label: 'PRINCIPAL_EMPLOYEE_SESSION_DENIED',
        error: new Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED'),
        where: 'assertCurrent',
      },
      {
        label: 'EgressError(STALE_BINDING)',
        error: new EgressError('STALE_BINDING'),
        where: 'assertAdmissionBinding',
      },
    ];

    for (const testCase of denialCases) {
      const metrics: MaterialsProjectProxyMetricEvent[] = [];
      const fetcher = vi.fn();
      const { vm, admission } = makeAdmissionFixture();
      if (testCase.where === 'assertAdmissionBinding') {
        vi.spyOn(vm, 'assertAdmissionBinding').mockRejectedValueOnce(
          testCase.error,
        );
      }
      const dispatch = createHostMaterialsProjectProxy({
        vm,
        admission,
        apiKey: mpSecret,
        assertSciencePackEnabled: async () => true,
        onMetric: (event) => metrics.push(event),
        fetcher,
      });

      const rec = makeResponseRecorder();
      await expect(
        dispatch(
          {
            context: makeContext(),
            binding: makeBinding(),
            employeeInstanceId: EMPLOYEE_ID,
            signal: new AbortController().signal,
            assertCurrent: async () => {
              if (testCase.where === 'assertCurrent') throw testCase.error;
            },
            closeProof: async () => {},
          },
          { endpoint: 'materials/summary', materialIds: ['mp-149'] },
          rec.res,
          new AbortController().signal,
        ),
      ).rejects.toBe(testCase.error);

      expect(fetcher).not.toHaveBeenCalled();
      expect(rec.getBodyText()).toBe('');
      expect(metrics, testCase.label).toEqual([
        expect.objectContaining({
          name: 'science.mp_proxy.request',
          organizationId: ORG_ID,
          endpoint: 'materials/summary',
          outcome: 'denied',
          status: 403,
          responseBytes: 0,
        }),
      ]);
      expect(JSON.stringify(metrics)).not.toContain(mpSecret);
    }

    // Mid-fetch 1s authority renewal denial under renewWhileRunning also emits a single denied metric.
    const renewalMetrics: MaterialsProjectProxyMetricEvent[] = [];
    const { vm: renewVm, admission: renewAdmission } = makeAdmissionFixture();
    let assertCount = 0;
    const renewDispatch = createHostMaterialsProjectProxy({
      vm: renewVm,
      admission: renewAdmission,
      apiKey: mpSecret,
      assertSciencePackEnabled: async () => true,
      onMetric: (event) => renewalMetrics.push(event),
      fetcher: async (_url, opts) =>
        await new Promise((_, reject) => {
          opts.signal.addEventListener(
            'abort',
            () => reject(new DOMException('aborted', 'AbortError')),
            { once: true },
          );
        }),
    });
    const renewRec = makeResponseRecorder();
    await expect(
      renewDispatch(
        {
          context: makeContext(),
          binding: makeBinding(),
          employeeInstanceId: EMPLOYEE_ID,
          signal: new AbortController().signal,
          renewWhileRunning: true,
          assertCurrent: async () => {
            assertCount += 1;
            if (assertCount >= 2) {
              throw new PersonVmError('AUTHORIZATION_DENIED');
            }
          },
          closeProof: async () => {},
        },
        { endpoint: 'materials/summary', materialIds: ['mp-149'] },
        renewRec.res,
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    expect(renewRec.getBodyText()).toBe('');
    expect(renewalMetrics).toEqual([
      expect.objectContaining({
        name: 'science.mp_proxy.request',
        organizationId: ORG_ID,
        endpoint: 'materials/summary',
        outcome: 'denied',
        status: 403,
        responseBytes: 0,
      }),
    ]);
    expect(JSON.stringify(renewalMetrics)).not.toContain(mpSecret);
  });
});
