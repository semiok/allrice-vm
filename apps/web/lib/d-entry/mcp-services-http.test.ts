import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  accountEntrySessionHeader,
  sessionRevocationReasonHeader,
  type RequestContext,
} from '@allrice/contracts';
import { IdentityError } from '@allrice/database';
import {
  McpServiceError,
  withMcpServicesHttpPublication,
} from '@allrice/database/mcp-services';
import type * as Database from '@allrice/database';
import type * as McpDatabase from '@allrice/database/mcp-services';
import type * as WorkerClient from './mcp-services-worker';
import {
  acknowledgeMcpServiceReceipt,
  connectMcpService,
  getMcpOAuthCallback,
  getMcpServices,
  putMcpEmployees,
} from './mcp-services-http';
import { requestMcpServicesWorker } from './mcp-services-worker';

const mocks = vi.hoisted(() => ({
  authority: vi.fn(),
  platformAdmin: vi.fn(),
  directory: vi.fn(),
  directoryForPublication: vi.fn(),
  employees: vi.fn(),
  matrix: vi.fn(),
  oauthPublication: vi.fn(),
  oauthReturn: vi.fn(),
  portalDeadline: vi.fn(),
  readReceipt: vi.fn(),
  acknowledgeReceipt: vi.fn(),
}));
vi.mock('../identity/session', () => ({
  bindRequestContext: () => mocks.authority,
  sessionCookieName: () => 'allrice_session',
}));
vi.mock('./brand-media-portal', () => ({
  brandMediaPortalDeadline: mocks.portalDeadline,
}));
vi.mock('./mcp-services-worker', async (importOriginal) => ({
  ...(await importOriginal<typeof WorkerClient>()),
  requestMcpServicesWorker: vi.fn(),
  mcpBrowserSessionToken: () => 'virtual-browser-session',
}));
vi.mock('@allrice/database', async (importOriginal) => ({
  ...(await importOriginal<typeof Database>()),
  isPlatformAdmin: mocks.platformAdmin,
}));
vi.mock('@allrice/database/mcp-services', async (importOriginal) => ({
  ...(await importOriginal<typeof McpDatabase>()),
  publishMcpServicesReply: async (
    context: RequestContext,
    _token: string,
    _signal: AbortSignal,
    read: (tx: unknown) => Promise<string>,
    send: (reply: { status: number; body: string }) => void,
    options?: { portalExpiresAt?: number },
  ) => {
    const active = await mocks.authority({
      organizationId: context.organizationId,
      workspaceId: context.workspaceId,
    });
    if (
      !active ||
      (options?.portalExpiresAt !== undefined &&
        Date.now() >= options.portalExpiresAt)
    ) {
      const { McpServiceError } = await importOriginal<typeof McpDatabase>();
      throw new McpServiceError('MCP_AUTHENTICATION_REQUIRED');
    }
    send({ status: 200, body: await read({}) });
  },
  readMcpServiceDirectory: mocks.directory,
  readMcpServiceDirectoryForPublication: mocks.directoryForPublication,
  setMcpServiceEmployees: mocks.employees,
  readMcpServiceEmployeesForPublication: mocks.matrix,
  readMcpOAuthPublication: mocks.oauthPublication,
  readMcpOAuthReturn: mocks.oauthReturn,
  readMcpRuntimeReceipt: mocks.readReceipt,
  acknowledgeMcpRuntimeReceipt: mocks.acknowledgeReceipt,
}));

const organizationId = '222daab2-ad2e-4629-ae24-07c2d5b5f743';
const workspaceId = '546edd30-499a-4676-9504-6dcdcaa77e66';
const context = {
  actor: { type: 'user', id: 'b6dba72b-5672-4fe4-8140-85f894703910' },
  organizationId,
  workspaceId,
  sessionId: 'b6dba72b-5672-4fe4-8140-85f894703911',
  requestId: 'b6dba72b-5672-4fe4-8140-85f894703912',
  authenticatedAt: '2026-01-01T00:00:00.000Z',
  memberships: [],
} satisfies RequestContext;

const origin = 'https://allrice.example.test';
const state = 'V'.repeat(43);
const callbackPath = '/api/v1/mcp/oauth/feishu/callback';
const callbackRoute = { params: Promise.resolve({ provider: 'feishu' }) };
const receiptId = '6c2c4270-0655-495a-a440-6db8ac8e2770';
const receiptRoute = { params: Promise.resolve({ app: 'feishu', receiptId }) };

describe('MCP service HTTP resources', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.authority.mockResolvedValue(context);
    mocks.platformAdmin.mockResolvedValue(false);
    vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'dev');
    vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', undefined);
    return () => vi.unstubAllEnvs();
  });

  it('lists four services directly and asks Worker for only an eligible company binding', async () => {
    const request = new Request(origin + '/api/v1/me/mcp-services');
    const noFeishu = { probeFeishu: false, connections: [] };
    mocks.directory.mockResolvedValue(noFeishu);
    mocks.directoryForPublication.mockResolvedValue(noFeishu);
    const four = await getMcpServices(request);
    expect(four.status).toBe(200);
    expect(four.headers.get('cache-control')).toBe('private, no-store');
    const body = await four.json();
    expect(
      body.services.map(({ appKey }: { appKey: string }) => appKey),
    ).toEqual(['notion', 'github', 'linear', 'gmail']);
    expect(JSON.stringify(body)).not.toMatch(/Composio|1\.0\.0/);
    expect(requestMcpServicesWorker).not.toHaveBeenCalled();
    const feishuAvailable = { probeFeishu: true, connections: [] };
    mocks.directory.mockResolvedValue(feishuAvailable);
    mocks.directoryForPublication.mockResolvedValue(feishuAvailable);
    vi.mocked(requestMcpServicesWorker).mockResolvedValue({
      binding: { appId: 'test-app', revision: 0 },
    });
    expect(
      (await (await getMcpServices(request)).json()).services,
    ).toHaveLength(5);
    expect(requestMcpServicesWorker).toHaveBeenCalledOnce();
  });

  it('keeps a freeze at directory publication and OAuth return distinct from dependency failure', async () => {
    const frozen = new IdentityError('account_disabled', context.sessionId);
    mocks.directory.mockResolvedValue({ probeFeishu: false, connections: [] });
    mocks.authority
      .mockResolvedValueOnce(context)
      .mockRejectedValueOnce(frozen);
    const response = await getMcpServices(
      new Request(origin + '/api/v1/me/mcp-services'),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get(accountEntrySessionHeader)).toBe(
      context.sessionId,
    );
    expect(response.headers.get(sessionRevocationReasonHeader)).toBe(
      'ACCOUNT_DISABLED',
    );
    expect(await response.json()).toMatchObject({
      error: { code: 'ACCOUNT_DISABLED' },
    });
    expect(mocks.directoryForPublication).not.toHaveBeenCalled();
    mocks.oauthReturn.mockResolvedValue({
      organization_id: organizationId,
      workspace_id: workspaceId,
      person_id: context.actor.id,
      login_session_id: context.sessionId,
      app_key: 'feishu',
      callback_origin: origin,
      redirect_origin: origin,
      remaining_ms: 10_000,
    });
    mocks.authority.mockRejectedValueOnce(frozen);
    const popup = await getMcpOAuthCallback(
      new Request(origin + callbackPath + '?state=' + state),
      callbackRoute,
    );
    expect(popup.status).toBe(403);
    expect(popup.headers.get('X-AllRice-MCP-Error-Code')).toBe(
      'ACCOUNT_DISABLED',
    );
    expect(popup.headers.get(accountEntrySessionHeader)).toBe(
      context.sessionId,
    );
    expect(await popup.text()).toContain('授权未完成');
  });

  it('publishes an empty private directory and blocks connect when hosted MCP is unconfigured', async () => {
    vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'onprem');
    vi.stubEnv('ALLRICE_PORTAL_MODE', 'single');
    vi.stubEnv('ALLRICE_PUBLIC_URL', origin);
    vi.stubEnv('ALLRICE_ADMIN_PUBLIC_URL', origin);
    vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', 'cloudMcp,composio,github');
    vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', '1');
    vi.stubEnv('ALLRICE_COMPOSIO_API_KEY', ' ');
    vi.stubEnv('ALLRICE_COMPOSIO_ENTITY_SECRET', 'fixture-entity');
    vi.stubEnv('ALLRICE_COMPOSIO_AUTH_CONFIG_GITHUB', 'ac_github');
    const url = origin + '/api/v1/me/mcp-services';
    const request = new Request(url, {
      headers: { host: new URL(origin).host },
    });
    const reply = await getMcpServices(request);
    expect(reply.status).toBe(200);
    expect(reply.headers.get('cache-control')).toBe('private, no-store');
    expect(await reply.json()).toEqual({ services: [] });
    expect(mocks.directory).not.toHaveBeenCalled();
    expect(mocks.directoryForPublication).not.toHaveBeenCalled();

    const connect = await connectMcpService(
      new Request(url + '/github/connect', {
        method: 'POST',
        headers: { origin, host: new URL(origin).host },
      }),
      { params: Promise.resolve({ app: 'github' }) },
    );
    expect(connect.status).toBe(403);
    expect(await connect.json()).toEqual({
      code: 'MCP_PROVIDER_NOT_CONFIGURED',
    });
    expect(requestMcpServicesWorker).not.toHaveBeenCalled();
  });

  it('honors an explicit QA shutdown even with inherited hosted credentials', async () => {
    vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', '0');
    vi.stubEnv('ALLRICE_COMPOSIO_API_KEY', 'fixture-api-key');
    vi.stubEnv('ALLRICE_COMPOSIO_ENTITY_SECRET', 'fixture-entity');
    vi.stubEnv('ALLRICE_COMPOSIO_AUTH_CONFIG_GITHUB', 'ac_github');
    const url = origin + '/api/v1/me/mcp-services';
    const directory = await getMcpServices(new Request(url));
    expect(directory.status).toBe(200);
    expect(await directory.json()).toEqual({ services: [] });
    const route = { params: Promise.resolve({ app: 'github' }) };
    const connect = await connectMcpService(
      new Request(url + '/github/connect', {
        method: 'POST',
        headers: { origin },
      }),
      route,
    );
    expect(connect.status).toBe(403);
    expect(await connect.json()).toEqual({
      code: 'MCP_PROVIDER_NOT_CONFIGURED',
    });
    const matrix = await putMcpEmployees(
      new Request(url + '/github/employees', {
        method: 'PUT',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'all', enabled: true }),
      }),
      route,
    );
    expect(matrix.status).toBe(403);
    expect(await matrix.json()).toEqual({
      code: 'MCP_PROVIDER_NOT_CONFIGURED',
    });
    expect(mocks.directory).not.toHaveBeenCalled();
    expect(mocks.directoryForPublication).not.toHaveBeenCalled();
    expect(mocks.employees).not.toHaveBeenCalled();
    expect(requestMcpServicesWorker).not.toHaveBeenCalled();
  });

  it('lists only installed and configured apps, with Feishu restricted to authorized companies', async () => {
    vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'cloud');
    vi.stubEnv('ALLRICE_PORTAL_MODE', 'single');
    vi.stubEnv('ALLRICE_PUBLIC_URL', origin);
    vi.stubEnv('ALLRICE_ADMIN_PUBLIC_URL', origin);
    vi.stubEnv(
      'ALLRICE_INSTALLATION_CAPABILITIES',
      'cloudMcp,composio,github,feishu',
    );
    vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', '1');
    vi.stubEnv('ALLRICE_COMPOSIO_API_KEY', 'fixture-api-key');
    vi.stubEnv('ALLRICE_COMPOSIO_ENTITY_SECRET', 'fixture-entity');
    vi.stubEnv('ALLRICE_COMPOSIO_AUTH_CONFIG_GITHUB', 'ac_github');
    vi.stubEnv('ALLRICE_COMPOSIO_AUTH_CONFIG_LINEAR', 'ac_linear');
    vi.stubEnv('ALLRICE_COMPOSIO_AUTH_CONFIG_NOTION', ' ');
    vi.stubEnv('ALLRICE_COMPOSIO_AUTH_CONFIG_GMAIL', undefined);
    vi.stubEnv('ALLRICE_MCP_CREDENTIALS_KEY', 'a'.repeat(64));
    const request = new Request(origin + '/api/v1/me/mcp-services', {
      headers: { host: new URL(origin).host },
    });
    vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', '0');
    const unavailable = await getMcpServices(request);
    expect(unavailable.status).toBe(200);
    expect(await unavailable.json()).toEqual({ services: [] });
    vi.stubEnv('ALLRICE_CLOUD_MCP_ENABLED', '1');

    const noFeishu = { probeFeishu: false, connections: [] };
    mocks.directory.mockResolvedValue(noFeishu);
    mocks.directoryForPublication.mockResolvedValue(noFeishu);
    const { services: hosted } = await (await getMcpServices(request)).json();
    expect(hosted.map(({ appKey }: { appKey: string }) => appKey)).toEqual([
      'github',
    ]);
    expect(requestMcpServicesWorker).not.toHaveBeenCalled();

    const withFeishu = { probeFeishu: true, connections: [] };
    mocks.directory.mockResolvedValue(withFeishu);
    mocks.directoryForPublication.mockResolvedValue(withFeishu);
    vi.mocked(requestMcpServicesWorker).mockResolvedValue({
      binding: { appId: 'test-app', revision: 0 },
    });
    const { services } = await (await getMcpServices(request)).json();
    expect(services.map(({ appKey }: { appKey: string }) => appKey)).toEqual([
      'feishu',
      'github',
    ]);
    expect(requestMcpServicesWorker).toHaveBeenCalledOnce();
  });

  it('reports a live dispatch conflict, keeps hidden receipts hidden and accepts an already checked receipt', async () => {
    const post = () =>
      acknowledgeMcpServiceReceipt(
        new Request(
          origin + '/api/v1/me/mcp-services/feishu/receipts/' + receiptId,
          {
            method: 'POST',
            headers: { origin, 'content-type': 'application/json' },
            body: JSON.stringify({ checkedProvider: true }),
          },
        ),
        receiptRoute,
      );
    const row = {
      id: receiptId,
      tool: 'mcp__feishu__send_message',
      provider_reference: null,
    };
    mocks.readReceipt.mockResolvedValueOnce({
      ...row,
      outcome: 'dispatching',
      acknowledged_at: null,
    });
    const busy = await post();
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ code: 'MCP_RECEIPT_NOT_READY' });

    mocks.readReceipt.mockResolvedValueOnce(null);
    const hidden = await post();
    expect(hidden.status).toBe(200);
    expect(await hidden.json()).toEqual({ receipt: null });

    mocks.readReceipt.mockResolvedValue({
      ...row,
      outcome: 'user_checked',
      acknowledged_at: new Date(),
    });
    for (const response of [await post(), await post()]) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        receipt: {
          id: receiptId,
          tool: row.tool,
          outcome: 'user_checked',
          providerReference: null,
        },
      });
    }
  });

  it('rejects cross-origin and wrong-login writes before touching employee exclusions', async () => {
    const url = origin + '/api/v1/me/mcp-services/gmail/employees';
    const route = { params: Promise.resolve({ app: 'gmail' }) };
    const request = (writeOrigin: string, expectedSession: string) =>
      new Request(url, {
        method: 'PUT',
        headers: {
          origin: writeOrigin,
          'x-allrice-expected-session-id': expectedSession,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ scope: 'all', enabled: false }),
      });
    expect(
      (
        await putMcpEmployees(
          request('https://elsewhere.test', context.sessionId),
          route,
        )
      ).status,
    ).toBe(403);
    expect(
      (await putMcpEmployees(request(origin, 'another-login'), route)).status,
    ).toBe(403);
    expect(mocks.employees).not.toHaveBeenCalled();
    mocks.matrix.mockResolvedValue({
      appKey: 'gmail',
      status: 'active',
      employees: [],
    });
    expect(
      (await putMcpEmployees(request(origin, context.sessionId), route)).status,
    ).toBe(200);
    expect(mocks.employees).toHaveBeenCalledWith(
      context,
      'gmail',
      { scope: 'all', enabled: false },
      null,
    );
  });

  it('requires the saved callback origin and original session, and sends a secret-free popup notification', async () => {
    mocks.oauthReturn.mockResolvedValue({
      organization_id: organizationId,
      workspace_id: workspaceId,
      person_id: context.actor.id,
      login_session_id: context.sessionId,
      app_key: 'feishu',
      callback_origin: origin,
      redirect_origin: origin,
      remaining_ms: 10_000,
      expires_at: new Date(Date.now() + 10_000),
    });
    const url =
      origin + callbackPath + `?state=${state}&code=virtual-authorization-code`;
    mocks.authority.mockResolvedValueOnce(null);
    const denied = await getMcpOAuthCallback(new Request(url), callbackRoute);
    expect(denied.status).toBe(401);
    expect(requestMcpServicesWorker).not.toHaveBeenCalled();

    vi.mocked(requestMcpServicesWorker).mockResolvedValue({
      result: 'completed',
    });
    const done = await getMcpOAuthCallback(new Request(url), callbackRoute);
    expect(mocks.authority).toHaveBeenLastCalledWith({
      organizationId,
      workspaceId,
    });
    expect(done.headers.get('referrer-policy')).toBe('no-referrer');
    expect(done.headers.get('cache-control')).toBe('private, no-store');
    expect(done.headers.get('content-security-policy')).toContain(
      "default-src 'none'",
    );
    const html = await done.text();
    expect(html).toContain('allrice:mcp-services:oauth-completed');
    expect(html).not.toContain('virtual-authorization-code');
    expect(html).not.toContain(state);

    vi.mocked(requestMcpServicesWorker).mockRejectedValue(
      new McpServiceError('MCP_PROVIDER_NOT_CONFIGURED'),
    );
    const hidden = await getMcpOAuthCallback(new Request(url), callbackRoute);
    expect(hidden.status).toBe(403);
    expect(hidden.headers.get('x-allrice-mcp-error-code')).toBe(
      'MCP_PROVIDER_NOT_CONFIGURED',
    );
  });
  it('forwards the signed portal deadline and withholds a completed popup after expiry', async () => {
    mocks.oauthReturn.mockResolvedValue({
      organization_id: organizationId,
      workspace_id: workspaceId,
      person_id: context.actor.id,
      login_session_id: context.sessionId,
      app_key: 'feishu',
      callback_origin: origin,
      redirect_origin: origin,
      remaining_ms: 10_000,
      expires_at: new Date(Date.now() + 10_000),
    });
    const portalExpiresAt = Date.now() + 60_000;
    mocks.portalDeadline.mockReturnValue(portalExpiresAt);
    const actualNow = Date.now;
    vi.mocked(requestMcpServicesWorker).mockImplementation(async () => {
      vi.spyOn(Date, 'now').mockReturnValue(portalExpiresAt);
      return { result: 'completed' } as never;
    });
    const url =
      origin + callbackPath + `?state=${state}&code=virtual-authorization-code`;
    try {
      const reply = await getMcpOAuthCallback(new Request(url), callbackRoute);
      expect(requestMcpServicesWorker).toHaveBeenCalledWith(
        expect.any(Request),
        context,
        expect.objectContaining({ portalExpiresAt }),
        expect.anything(),
      );
      expect(reply.status).toBe(401);
      expect(await reply.text()).toContain('"result":"failed"');
    } finally {
      vi.mocked(Date.now).mockRestore();
      expect(Date.now).toBe(actualNow);
    }
  });

  it('checks the current login and reloads the directory after the Feishu binding lookup', async () => {
    const oldLabel = {
      app_key: 'gmail',
      status: 'active',
      external_account_label: 'Old mailbox',
      connection_generation: 1,
      remote_cleanup_pending: false,
    };
    mocks.directory.mockResolvedValue({
      probeFeishu: true,
      connections: [oldLabel],
    });
    vi.mocked(requestMcpServicesWorker).mockImplementation(async () => {
      mocks.authority.mockResolvedValue(null);
      return { binding: { appId: 'test-app', revision: 0 } } as never;
    });
    await withMcpServicesHttpPublication(async (current) => {
      const response = await getMcpServices(
        new Request(origin + '/api/v1/me/mcp-services'),
      );
      expect(response.body).toBeNull();
      expect(mocks.authority).not.toHaveBeenCalled();
      const send = vi.fn();
      await current()?.(send);
      expect(send).toHaveBeenCalledExactlyOnceWith({
        status: 401,
        body: '{"code":"MCP_AUTHENTICATION_REQUIRED"}',
      });
    });

    mocks.authority.mockResolvedValue(context);
    expect(mocks.directoryForPublication).not.toHaveBeenCalled();
    mocks.directory.mockClear();
    mocks.directoryForPublication.mockResolvedValue({
      probeFeishu: true,
      connections: [
        {
          ...oldLabel,
          connection_generation: 2,
          status: 'revoked',
          external_account_label: null,
        },
      ],
    });
    vi.mocked(requestMcpServicesWorker).mockResolvedValue({
      binding: { appId: 'test-app', revision: 0 },
    });
    const response = await getMcpServices(
      new Request(origin + '/api/v1/me/mcp-services'),
    );
    const snapshot = await response.json();
    expect(mocks.directory).toHaveBeenCalledExactlyOnceWith(context);
    expect(mocks.directoryForPublication).toHaveBeenCalledExactlyOnceWith(
      context,
      {},
    );
    expect(
      snapshot.services.find(
        ({ appKey }: { appKey: string }) => appKey === 'gmail',
      ),
    ).toMatchObject({
      status: 'revoked',
      connectionGeneration: 2,
      externalAccountLabel: null,
    });
  });

  it('recovers the exact OAuth receipt after a Worker response is lost', async () => {
    mocks.oauthReturn.mockResolvedValue({
      organization_id: organizationId,
      workspace_id: workspaceId,
      person_id: context.actor.id,
      login_session_id: context.sessionId,
      app_key: 'feishu',
      callback_origin: origin,
      redirect_origin: origin,
      remaining_ms: 10_000,
      expires_at: new Date(Date.now() + 10_000),
    });
    vi.mocked(requestMcpServicesWorker).mockRejectedValue(
      new McpServiceError('MCP_TEMPORARILY_UNAVAILABLE'),
    );
    mocks.oauthPublication
      .mockResolvedValueOnce('completed')
      .mockResolvedValueOnce('pending');
    const url =
      origin + callbackPath + `?state=${state}&code=virtual-authorization-code`;
    expect(
      await (await getMcpOAuthCallback(new Request(url), callbackRoute)).text(),
    ).toContain('"result":"completed"');
    expect(
      await (await getMcpOAuthCallback(new Request(url), callbackRoute)).text(),
    ).toContain('"result":"pending"');
  });
  it('keeps an outcome pending when the original attempt expires before handoff', async () => {
    mocks.oauthReturn.mockResolvedValue({
      organization_id: organizationId,
      workspace_id: workspaceId,
      person_id: context.actor.id,
      login_session_id: context.sessionId,
      app_key: 'feishu',
      callback_origin: origin,
      redirect_origin: origin,
      remaining_ms: 0,
      expires_at: new Date(Date.now() - 1),
    });
    const url =
      origin + callbackPath + `?state=${state}&code=virtual-authorization-code`;
    vi.mocked(requestMcpServicesWorker)
      .mockResolvedValueOnce({ result: 'completed' })
      .mockRejectedValueOnce(
        new McpServiceError('MCP_TEMPORARILY_UNAVAILABLE'),
      );
    for (const workerOutcome of ['completed', 'lost'] as const) {
      const reply = await getMcpOAuthCallback(new Request(url), callbackRoute);
      expect(reply.status, workerOutcome).toBe(503);
      expect(await reply.text()).toContain('"result":"pending"');
    }
    expect(mocks.oauthReturn).toHaveBeenCalledTimes(2);
  });
  it('keeps a lost Worker receipt pending if the PostgreSQL confirmation is unavailable', async () => {
    mocks.oauthReturn.mockResolvedValue({
      organization_id: organizationId,
      workspace_id: workspaceId,
      person_id: context.actor.id,
      login_session_id: context.sessionId,
      app_key: 'feishu',
      callback_origin: origin,
      redirect_origin: origin,
      remaining_ms: 10_000,
      expires_at: new Date(Date.now() + 10_000),
    });
    vi.mocked(requestMcpServicesWorker).mockRejectedValue(
      new McpServiceError('MCP_TEMPORARILY_UNAVAILABLE'),
    );
    mocks.oauthPublication.mockRejectedValue(
      new Error('Fixture PostgreSQL connection closed'),
    );
    const reply = await getMcpOAuthCallback(
      new Request(
        origin +
          callbackPath +
          `?state=${state}&code=virtual-authorization-code`,
      ),
      callbackRoute,
    );
    expect(reply.status).toBe(503);
    expect(await reply.text()).toContain('"result":"pending"');
  });
  it('withholds an expired receipt from a different login when Worker is unavailable', async () => {
    mocks.oauthReturn.mockResolvedValue({
      organization_id: organizationId,
      workspace_id: workspaceId,
      person_id: context.actor.id,
      login_session_id: context.sessionId,
      app_key: 'feishu',
      callback_origin: origin,
      redirect_origin: origin,
      expires_at: new Date(Date.now() - 1),
      remaining_ms: -1,
    });
    mocks.authority.mockResolvedValue({
      ...context,
      sessionId: 'b6dba72b-5672-4fe4-8140-85f894703913',
    });
    vi.mocked(requestMcpServicesWorker).mockRejectedValue(
      new McpServiceError('MCP_TEMPORARILY_UNAVAILABLE'),
    );
    const reply = await getMcpOAuthCallback(
      new Request(
        origin +
          callbackPath +
          `?state=${state}&code=virtual-authorization-code`,
      ),
      callbackRoute,
    );
    expect(reply.status).toBe(400);
    expect(await reply.text()).not.toContain('"result":"pending"');
    expect(requestMcpServicesWorker).not.toHaveBeenCalled();
    expect(mocks.oauthPublication).not.toHaveBeenCalled();
  });
  it('denies platform admin and inconsistent scope header selections', async () => {
    const path = origin + '/api/v1/me/mcp-services';
    expect(
      (
        await getMcpServices(
          new Request(path, {
            headers: { 'x-allrice-organization-id': 'other-organization' },
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await getMcpServices(
          new Request(path, {
            headers: { 'x-allrice-workspace-id': 'other-workspace' },
          }),
        )
      ).status,
    ).toBe(403);
    mocks.platformAdmin.mockResolvedValue(true);
    expect((await getMcpServices(new Request(path))).status).toBe(403);
    expect(mocks.directory).not.toHaveBeenCalled();
  });
});
