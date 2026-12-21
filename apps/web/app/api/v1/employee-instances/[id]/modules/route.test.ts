import { randomUUID } from 'node:crypto';
import { setImmediate as turn } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  brandMediaModule,
  brandMediaRelease,
  type RequestContext,
} from '@allrice/contracts';
import type * as Database from '@allrice/database';
import { DataAccessError } from '@allrice/database';

const ports = vi.hoisted(() => ({
  context: vi.fn(),
  admit: vi.fn(),
  list: vi.fn(),
  principal: vi.fn(),
  application: vi.fn(),
  add: vi.fn(),
}));
vi.mock('../../../../../../lib/identity/session', () => ({
  getRequestContext: ports.context,
  requireRequestContext: ports.context,
}));
vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  assertEmployeeInstanceModuleReadAccess: ports.admit,
  addEmployeeInstanceModule: ports.add,
  listEmployeeInstanceModules: ports.list,
  readContentPrincipal: ports.principal,
  readApplicationBuiltinModules: ports.application,
}));
import { GET, POST } from './route';

const context: RequestContext = {
  requestId: randomUUID(),
  sessionId: randomUUID(),
  actor: { type: 'user', id: randomUUID() },
  organizationId: randomUUID(),
  workspaceId: randomUUID(),
  memberships: [],
  authenticatedAt: '2026-11-22T00:00:00Z',
};
const instanceId = randomUUID();
const currentBindings = {
  modules: [
    {
      descriptor: brandMediaModule,
      binding: null,
      available: true,
      enabled: false,
    },
  ],
};
const application = {
  schemaVersion: 1,
  policy: 'all-enabled',
  applicationBuild: null,
  builtinModules: {
    deliverables: true,
    'enterprise-materials': true,
    'employee-memory': true,
    capabilities: true,
  },
};
const request = (signal?: AbortSignal) =>
  new Request(
    `https://allrice.test/api/v1/employee-instances/${instanceId}/modules?workspaceId=${context.workspaceId}&enabled=false&sourceSha=browser-claim`,
    { signal },
  );
const route = () => ({ params: Promise.resolve({ id: instanceId }) });

beforeEach(() => {
  vi.resetAllMocks();
  ports.context.mockResolvedValue(context);
  ports.admit.mockResolvedValue(undefined);
  ports.list.mockResolvedValue(currentBindings);
  ports.principal.mockResolvedValue({
    userId: context.actor.id,
    organizationId: context.organizationId,
    departmentId: null,
    maintenanceLevel: 'personal',
    writable: true,
  });
  ports.application.mockResolvedValue(application);
});
afterEach(() => vi.restoreAllMocks());

describe('current employee module management application source', () => {
  it('returns the published plugin and trusted application policy for the scoped employee', async () => {
    const incoming = request(),
      response = await GET(incoming, route());
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({
      modules: currentBindings.modules,
      applicationModules: application,
    });
    expect(ports.context).toHaveBeenCalledExactlyOnceWith(incoming);
    expect(ports.application).toHaveBeenCalledExactlyOnceWith('web');
    const scope = { workspaceId: context.workspaceId, instanceId };
    expect(ports.admit).toHaveBeenCalledExactlyOnceWith(context, scope);
    expect(ports.list).toHaveBeenCalledExactlyOnceWith(context, scope);
    // A qualified admission precedes policy loading. The binding is projected
    // only after verifying current access again.
    expect(ports.admit.mock.invocationCallOrder[0]).toBeLessThan(
      ports.application.mock.invocationCallOrder[0]!,
    );
    expect(ports.application.mock.invocationCallOrder[0]).toBeLessThan(
      ports.list.mock.invocationCallOrder[0]!,
    );
  });

  it.each([
    'authentication_required',
    'authorization_denied',
    'not_found',
  ] as const)(
    'keeps the original %s denial before reading application metadata',
    async (code) => {
      if (code === 'authentication_required')
        ports.context.mockRejectedValueOnce(new DataAccessError(code));
      else ports.admit.mockRejectedValueOnce(new DataAccessError(code));
      const response = await GET(request(), route());
      expect(response.status).toBe(
        code === 'authentication_required'
          ? 401
          : code === 'not_found'
            ? 404
            : 403,
      );
      expect(response.headers.get('x-allrice-panel-access-loss')).toBe(
        code === 'authentication_required' ? 'login' : 'employee',
      );
      expect(ports.application).not.toHaveBeenCalled();
      expect(ports.list).not.toHaveBeenCalled();
    },
  );

  it('qualifies the selected workspace of a tenant-wide login on a member denial', async () => {
    ports.context.mockResolvedValueOnce({ ...context, workspaceId: null });
    ports.admit.mockRejectedValueOnce(
      new DataAccessError('authorization_denied'),
    );
    ports.principal.mockResolvedValueOnce(null);
    const response = await GET(request(), route());
    expect(response.status).toBe(403);
    expect(response.headers.get('x-allrice-panel-access-loss')).toBe(
      'workspace',
    );
    expect(ports.principal).toHaveBeenCalledExactlyOnceWith(context, undefined);
    expect(ports.application).not.toHaveBeenCalled();
  });

  it.each(['x-allrice-expected-session-id', 'x-allrice-expected-viewer-id'])(
    'rejects a directory request pinned to a different %s before reading modules',
    async (header) => {
      const incoming = request();
      incoming.headers.set(header, randomUUID());
      const response = await GET(incoming, route());
      expect(response.status).toBe(403);
      expect(response.headers.get('x-allrice-panel-access-loss')).toBe('login');
      expect(ports.admit).not.toHaveBeenCalled();
      expect(ports.list).not.toHaveBeenCalled();
    },
  );

  it('refuses authority withdrawn during the application read instead of returning an earlier module list', async () => {
    ports.application.mockImplementationOnce(async () => {
      // The published list owner checks current employee access again.
      ports.list.mockRejectedValueOnce(
        new DataAccessError('authorization_denied'),
      );
      return application;
    });
    const response = await GET(request(), route());
    expect(response.status).toBe(403);
    expect(response.headers.get('x-allrice-panel-access-loss')).toBe(
      'employee',
    );
    const body = await response.json();
    expect(body).not.toHaveProperty('applicationModules');
    expect(body).not.toHaveProperty('modules');
    expect(ports.admit).toHaveBeenCalledOnce();
    expect(ports.list).toHaveBeenCalledOnce();
    expect(ports.application.mock.invocationCallOrder[0]).toBeLessThan(
      ports.list.mock.invocationCallOrder[0]!,
    );
  });

  it('rejects an install targeting another employee before entering the binding writer', async () => {
    const incoming = new Request(request().url, {
      method: 'POST',
      headers: {
        origin: 'https://allrice.test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        instanceId: randomUUID(),
        workspaceId: context.workspaceId,
        requestId: randomUUID(),
        release: brandMediaRelease,
      }),
    });
    expect((await POST(incoming, route())).status).toBe(403);
    expect(ports.add).not.toHaveBeenCalled();
  });

  it('passes a scoped install for the published plugin to the binding owner', async () => {
    const input = {
      instanceId,
      workspaceId: context.workspaceId,
      requestId: randomUUID(),
      release: brandMediaRelease,
    };
    const result = { binding: { id: randomUUID(), enabled: true } };
    ports.add.mockResolvedValueOnce(result);
    const incoming = new Request(request().url, {
      method: 'POST',
      headers: {
        origin: 'https://allrice.test',
        'content-type': 'application/json',
      },
      body: JSON.stringify(input),
    });
    const response = await POST(incoming, route());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
    expect(ports.add).toHaveBeenCalledExactlyOnceWith(context, input);
  });

  it('propagates invalid build metadata without falling back to legacy bindings or a forged browser release', async () => {
    ports.application.mockRejectedValueOnce(
      Error('invalid application build seal'),
    );
    const response = await GET(request(), route());
    expect(response.status).toBe(500);
    expect(await response.json()).not.toHaveProperty('applicationModules');
    expect(ports.admit).toHaveBeenCalledTimes(1);
    expect(ports.list).not.toHaveBeenCalled();
  });

  it('joins actual pending policy work after cancellation and discards the result before another owner read', async () => {
    let entered!: () => void, finish!: (value: typeof application) => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    ports.application.mockImplementationOnce(() => {
      entered();
      return new Promise<typeof application>((resolve) => {
        finish = resolve;
      });
    });
    const stop = new AbortController();
    let settled = false;
    const outcome = GET(request(stop.signal), route()).finally(() => {
      settled = true;
    });
    try {
      await started;
      stop.abort(Error('management reader cancelled'));
      await turn();
      expect(settled).toBe(false);
      finish(application);
      const response = await outcome;
      expect(response.status).not.toBe(200);
      expect(await response.json()).not.toHaveProperty('applicationModules');
      expect(ports.admit).toHaveBeenCalledTimes(1);
      expect(ports.list).not.toHaveBeenCalled();
    } finally {
      finish(application);
      await outcome;
    }
  });
});
