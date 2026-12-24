import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestContext } from '@allrice/contracts';
import { McpServiceError } from '@allrice/database/mcp-services';
import type * as McpDatabase from '@allrice/database/mcp-services';
import type * as WorkerClient from './mcp-services-worker';
import { getRequestContext } from '../identity/session';
import {
  getMcpOAuthCallback,
  getMcpServices,
  putMcpEmployees,
} from './mcp-services-http';
import { requestMcpServicesWorker } from './mcp-services-worker';

const mocks = vi.hoisted(() => ({
  directory: vi.fn(),
  employees: vi.fn(),
  oauthReturn: vi.fn(),
}));
vi.mock('../identity/session', () => ({
  getRequestContext: vi.fn(),
  sessionCookieName: 'allrice_session',
}));
vi.mock('./mcp-services-worker', async (importOriginal) => ({
  ...(await importOriginal<typeof WorkerClient>()),
  requestMcpServicesWorker: vi.fn(),
}));
vi.mock('@allrice/database/mcp-services', async (importOriginal) => ({
  ...(await importOriginal<typeof McpDatabase>()),
  readMcpServiceDirectory: mocks.directory,
  setMcpServiceEmployees: mocks.employees,
  readMcpOAuthReturn: mocks.oauthReturn,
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

describe('MCP service HTTP resources', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getRequestContext).mockResolvedValue(context);
  });

  it('lists four services directly and asks Worker for only an eligible company binding', async () => {
    const request = new Request(origin + '/api/v1/me/mcp-services');
    mocks.directory.mockResolvedValue({ probeFeishu: false, connections: [] });
    const four = await getMcpServices(request);
    expect(four.status).toBe(200);
    expect(four.headers.get('cache-control')).toBe('private, no-store');
    const body = await four.json();
    expect(
      body.services.map(({ appKey }: { appKey: string }) => appKey),
    ).toEqual(['notion', 'github', 'linear', 'gmail']);
    expect(JSON.stringify(body)).not.toMatch(/Composio|1\.0\.0/);
    expect(requestMcpServicesWorker).not.toHaveBeenCalled();
    mocks.directory.mockResolvedValue({ probeFeishu: true, connections: [] });
    vi.mocked(requestMcpServicesWorker).mockResolvedValue({
      binding: { appId: 'test-app', revision: 0 },
    });
    expect(
      (await (await getMcpServices(request)).json()).services,
    ).toHaveLength(5);
    expect(requestMcpServicesWorker).toHaveBeenCalledOnce();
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
    mocks.employees.mockResolvedValue({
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
      app_key: 'feishu',
      callback_origin: origin,
      redirect_origin: origin,
    });
    const url =
      origin + callbackPath + `?state=${state}&code=virtual-authorization-code`;
    vi.mocked(getRequestContext).mockResolvedValueOnce(null);
    const denied = await getMcpOAuthCallback(new Request(url), callbackRoute);
    expect(denied.status).toBe(401);
    expect(requestMcpServicesWorker).not.toHaveBeenCalled();

    vi.mocked(requestMcpServicesWorker).mockResolvedValue({
      result: 'completed',
    });
    const done = await getMcpOAuthCallback(new Request(url), callbackRoute);
    expect(getRequestContext).toHaveBeenLastCalledWith(
      expect.any(Request),
      { organizationId, workspaceId },
      expect.any(AbortSignal),
    );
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
});
