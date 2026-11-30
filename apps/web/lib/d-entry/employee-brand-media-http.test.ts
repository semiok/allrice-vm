import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  brandMediaModule,
  brandMediaRelease,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  BrandMediaError,
  DataAccessError,
  EmployeeModuleError,
  IdentityError,
} from '@allrice/database';
import type * as Database from '@allrice/database';
import {
  GET,
  POST,
} from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/workspace/route';
import { GET as workspaceContext } from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/workspace/context/route';
import { GET as events } from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/workspace/events/route';
import { POST as upload } from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/workspace/files/route';

const ports = vi.hoisted(() => ({
  context: vi.fn(),
  panelAccess: vi.fn(),
  liveAccess: vi.fn(),
  list: vi.fn(),
  read: vi.fn(),
  listBrands: vi.fn<typeof Database.listBrandContentBrands>(),
  command: vi.fn(),
  upload: vi.fn<typeof Database.uploadWorkbenchFile>(),
  qualify: vi.fn(),
  qualifyRead: vi.fn<typeof Database.requireDEntryBrandMediaReadAccess>(),
  platformAdmin: vi.fn<typeof Database.isPlatformAdmin>(),
  observe: vi.fn<typeof Database.watchDEntryNativeAuthority>(),
}));
vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof Database>()),
  requireEmployeePanelsAccess: ports.panelAccess,
  requireDEntryNativeIdentity: ports.liveAccess,
  listEmployeeInstanceModules: ports.list,
  readBrandMedia: ports.read,
  listBrandContentBrands: ports.listBrands,
  commandBrandMediaUser: ports.command,
  uploadWorkbenchFile: ports.upload,
  requireDEntryBrandMediaReadAccess: ports.qualifyRead,
  isPlatformAdmin: ports.platformAdmin,
  requireDEntryBrandMediaWriteAccess: ports.qualify,
  watchDEntryNativeAuthority: ports.observe,
}));
vi.mock('../identity/session', () => ({ getRequestContext: ports.context }));

const selection = {
  workspaceId: randomUUID(),
  employeeInstanceId: randomUUID(),
  threadId: randomUUID(),
};
const identity: DEntryIdentity = {
  ...selection,
  organizationId: randomUUID(),
  personId: randomUUID(),
  employeeRevision: 1,
  employeeVersionId: randomUUID(),
};
const context: RequestContext = {
  requestId: randomUUID(),
  sessionId: randomUUID(),
  actor: { type: 'user', id: identity.personId },
  organizationId: identity.organizationId,
  workspaceId: selection.workspaceId,
  memberships: [],
  authenticatedAt: new Date().toISOString(),
};
const target = {
  workspaceId: selection.workspaceId,
  instanceId: selection.employeeInstanceId,
};
const route = {
  params: Promise.resolve({
    panelEmployeeInstanceId: selection.employeeInstanceId,
  }),
};
const origin = 'https://allrice.test';
const bindingRevision = 3;
const publication = {
  operation: 'article.publication',
  articleId: randomUUID(),
  expectedRevision: 1,
  requestId: randomUUID(),
  change: { action: 'unschedule' },
};
function request(
  area = '',
  body?: object,
  headers: Record<string, string> = {},
) {
  const query = new URLSearchParams({
    workspaceId: selection.workspaceId,
    threadId: selection.threadId,
    ...(area === '' && body === undefined ? { view: 'topics' } : {}),
  });
  return new Request(
    `${origin}/api/v1/d-entry/panels/${selection.employeeInstanceId}/brand-media/workspace${area}?${query}`,
    {
      method: body ? 'POST' : 'GET',
      headers: {
        origin,
        'x-allrice-expected-viewer-id': identity.personId,
        'x-allrice-module-binding-revision': String(bindingRevision),
        'x-allrice-employee-revision': String(identity.employeeRevision),
        'x-allrice-employee-version-id': identity.employeeVersionId,
        ...headers,
      },
      body: body && JSON.stringify(body),
    },
  );
}

beforeEach(() => {
  for (const port of Object.values(ports)) port.mockReset();
  ports.context.mockResolvedValue(context);
  ports.panelAccess.mockResolvedValue(identity);
  ports.liveAccess.mockResolvedValue(identity);
  ports.list.mockResolvedValue({
    modules: [
      {
        descriptor: brandMediaModule,
        enabled: true,
        binding: { revision: bindingRevision, release: brandMediaRelease },
      },
    ],
  });
});

it('uses the authenticated employee, active thread and exact module revision for reads and commands', async () => {
  ports.read.mockResolvedValue({ view: 'topics', items: [], nextCursor: null });
  ports.command.mockResolvedValue({
    kind: 'article',
    article: { id: publication.articleId },
  });
  const read = request();
  expect((await GET(read, route)).status).toBe(200);
  expect(ports.read).toHaveBeenCalledWith(
    context,
    { view: 'topics', ...target },
    undefined,
    {
      identity,
      bindingRevision,
      signal: read.signal,
    },
  );
  const write = request('', publication);
  expect((await POST(write, route)).status).toBe(200);
  expect(ports.command).toHaveBeenCalledWith(
    context,
    { ...publication, ...target },
    undefined,
    {
      identity,
      bindingRevision,
      signal: write.signal,
    },
  );
});

it('rejects a stale viewer, archived thread, and a cross-origin write', async () => {
  expect(
    (
      await GET(
        request('', undefined, {
          'x-allrice-expected-viewer-id': randomUUID(),
        }),
        route,
      )
    ).ok,
  ).toBe(false);
  expect(
    (
      await POST(
        request('', publication, { origin: 'https://other.test' }),
        route,
      )
    ).status,
  ).toBe(403);
  ports.liveAccess.mockRejectedValue(
    new DataAccessError('authorization_denied'),
  );
  expect((await POST(request('', publication), route)).status).toBe(403);
  expect(ports.read).not.toHaveBeenCalled();
  expect(ports.command).not.toHaveBeenCalled();
});

it('rejects a panel from a previous employee publication on every workspace endpoint', async () => {
  const next = {
    ...identity,
    employeeVersionId: randomUUID(),
    employeeRevision: 2,
  };
  ports.panelAccess.mockResolvedValue(next);
  ports.liveAccess.mockResolvedValue(next);
  for (const response of await Promise.all([
    GET(request(), route),
    POST(request('', publication), route),
    workspaceContext(request('/context'), route),
    events(request('/events'), route),
  ]))
    expect(response.status).toBe(403);
  expect(ports.read).not.toHaveBeenCalled();
  expect(ports.command).not.toHaveBeenCalled();
  expect(ports.observe).not.toHaveBeenCalled();
});

it('withholds a snapshot when one of its fixed sources loses access during the read', async () => {
  ports.read.mockRejectedValueOnce(new BrandMediaError('source_unavailable'));
  const response = await GET(request(), route);
  expect(response.status).toBe(409);
  expect(await response.text()).not.toContain('私有资料');
  expect(ports.read).toHaveBeenCalledTimes(1);
});

it('withholds the response if the caller has been cancelled during the PG read', async () => {
  const stop = new AbortController();
  const data = {
    view: 'topics',
    items: [{ title: '仅限当前对话' }],
    nextCursor: null,
  };
  ports.read.mockImplementationOnce(async () => {
    stop.abort();
    return data;
  });
  const response = await GET(
    new Request(request(), { signal: stop.signal }),
    route,
  );
  expect(response.ok).toBe(false);
  expect(await response.text()).not.toContain('仅限当前对话');
});

it('rejects browser authority fields and generation before calling the PG port', async () => {
  for (const body of [
    { ...publication, nativeSessionId: 'pretended' },
    { ...publication, filePath: '/private/document.md' },
    { ...publication, instanceId: selection.employeeInstanceId },
    { operation: 'article' },
  ])
    expect((await POST(request('', body), route)).ok).toBe(false);
  expect(ports.command).not.toHaveBeenCalled();
});

it('projects only scoped PG brand names and the supported publication platforms', async () => {
  const id = randomUUID();
  const brandList = {
    brands: [
      {
        id,
        name: '当前员工的品牌',
        revision: 1,
        contextRevisionId: randomUUID(),
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      },
    ],
    truncated: false,
  };
  const tx = {} as Parameters<
    typeof Database.requireDEntryBrandMediaReadAccess
  >[3];
  ports.listBrands.mockImplementation(async (_ctx, _input, options) => {
    await options!.requireSnapshotAccess!(tx);
    return brandList;
  });
  const selected = request('/context');
  const response = await workspaceContext(selected, route);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    brands: [{ id, name: '当前员工的品牌' }],
    truncated: false,
    publicationPlatforms: ['wechat', 'xiaohongshu'],
  });
  expect(ports.listBrands).toHaveBeenCalledWith(context, target, {
    requireSnapshotAccess: expect.any(Function),
  });
  expect(ports.qualifyRead).toHaveBeenCalledWith(
    context,
    target,
    {
      identity,
      bindingRevision,
      signal: selected.signal,
    },
    tx,
  );
  expect(ports.qualify).not.toHaveBeenCalled();

  ports.qualifyRead.mockRejectedValueOnce(
    new EmployeeModuleError('module_unavailable'),
  );
  const revoked = await workspaceContext(request('/context'), route);
  expect(revoked.status).toBe(403);
  expect(await revoked.json()).not.toHaveProperty('brands');
});

it('qualifies upload reservation and finalization and rejects a lost binding', async () => {
  const uploadBody = {
    requestId: randomUUID(),
    fileName: 'source.md',
    mediaType: 'text/markdown',
    contentBase64: 'dGVzdA==',
  };
  ports.upload.mockImplementation(
    async (_context, data, _storage, qualification) => {
      expect(data).toEqual({
        ...uploadBody,
        workspaceId: selection.workspaceId,
      });
      expect(
        await qualification?.discardInterrupted?.(
          new IdentityError('authorization_denied'),
        ),
      ).toBe(true);
      expect(
        await qualification?.discardInterrupted?.(
          new IdentityError('tenant_context_invalid'),
        ),
      ).toBe(true);
      expect(
        await qualification?.discardInterrupted?.(new Error('storage offline')),
      ).toBe(false);
      const transaction = {} as Parameters<
        typeof Database.requireDEntryBrandMediaWriteAccess
      >[2];
      await qualification!.current(transaction);
      ports.qualify.mockRejectedValueOnce(
        new EmployeeModuleError('module_unavailable'),
      );
      await qualification!.current(transaction);
      throw Error('revoked upload must not finalize');
    },
  );
  expect((await upload(request('/files', uploadBody), route)).status).toBe(403);
  expect(ports.qualify).toHaveBeenCalledTimes(2);
});

it('closes the ready stream and its observer when the binding is revoked', async () => {
  const revoke = new AbortController();
  const close = vi.fn(async () => {});
  ports.observe.mockImplementation(
    async (_context, _selected, _identity, _signal, _feed, verify) => {
      await verify?.(revoke.signal);
      return {
        revoked: revoke.signal,
        expiresAt: '2026-12-01T00:00:00.000Z',
        close,
      };
    },
  );
  const response = await events(request('/events'), route);
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(
    'event: ready',
  );
  revoke.abort();
  expect(await reader.read()).toEqual({ done: true, value: undefined });
  expect(close).toHaveBeenCalledOnce();
});

it('rejects stream readiness for an account that has become a platform administrator', async () => {
  ports.platformAdmin.mockResolvedValue(true);
  ports.observe.mockImplementation(
    async (_ctx, _scope, _identity, signal, _feed, verify) => {
      await verify!(signal);
      throw Error('must not observe a platform administrator as an employee');
    },
  );
  expect((await events(request('/events'), route)).status).toBe(403);
});
