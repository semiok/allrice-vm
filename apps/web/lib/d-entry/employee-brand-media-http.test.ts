import type * as Contracts from '@allrice/contracts';
import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  brandMediaModule,
  brandMediaRelease,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  accountInjectedRelayHeader,
  accountPublicationHeader,
  BrandMediaError,
  DataAccessError,
  dEntryAccountPublicationDigest,
  withDEntryAccountHttpPublication,
  EmployeeAccessBusyError,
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
import { POST as exportDeliverable } from '../../app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/brand-media/workspace/export/route';
import { resolvePortal } from '../portal/config';
import {
  createPortalSession,
  portalSessionCookieName,
} from '../portal/session';

const brandPublicationFixture = vi.hoisted(() => ({ published: true }));
vi.mock('@allrice/contracts', async (original) => ({
  ...(await original<typeof Contracts>()),
  get brandMediaPluginPublished() {
    return brandPublicationFixture.published;
  },
}));
const ports = vi.hoisted(() => ({
  context: vi.fn(),
  panelAccess: vi.fn(),
  liveAccess: vi.fn(),
  list: vi.fn(),
  read: vi.fn(),
  listBrands: vi.fn<typeof Database.listBrandContentBrands>(),
  command: vi.fn(),
  exportArticle: vi.fn<typeof Database.exportBrandMediaArticle>(),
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
  exportBrandMediaArticle: ports.exportArticle,
  uploadWorkbenchFile: ports.upload,
  requireDEntryBrandMediaReadAccess: ports.qualifyRead,
  isPlatformAdmin: ports.platformAdmin,
  requireDEntryBrandMediaWriteAccess: ports.qualify,
  watchDEntryNativeAuthority: ports.observe,
}));
vi.mock('../identity/session', () => ({
  getRequestContext: ports.context,
  sessionCookieName: 'allrice_session',
}));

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
  brandPublicationFixture.published = true;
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

it('refuses offline workspace writes even when a retained binding is current', async () => {
  brandPublicationFixture.published = false;
  const writes = await Promise.all([
    POST(request('', publication), route),
    exportDeliverable(request('/export', {}), route),
    upload(request('/files', {}), route),
  ]);
  expect(writes.map(({ status }) => status)).toEqual([403, 403, 403]);
  expect(ports.command).not.toHaveBeenCalled();
  expect(ports.exportArticle).not.toHaveBeenCalled();
  expect(ports.upload).not.toHaveBeenCalled();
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
    exportDeliverable(
      request('/export', {
        articleId: randomUUID(),
        expectedRevision: 1,
        requestId: randomUUID(),
      }),
      route,
    ),
  ]))
    expect(response.status).toBe(403);
  expect(ports.read).not.toHaveBeenCalled();
  expect(ports.command).not.toHaveBeenCalled();
  expect(ports.observe).not.toHaveBeenCalled();
  expect(ports.exportArticle).not.toHaveBeenCalled();
});

it('withholds a snapshot when one of its fixed sources loses access during the read', async () => {
  ports.read.mockRejectedValueOnce(new BrandMediaError('source_unavailable'));
  const response = await GET(request(), route);
  expect(response.status).toBe(409);
  expect(await response.text()).not.toContain('私有资料');
  expect(ports.read).toHaveBeenCalledTimes(1);
});

function bootstrapReceipt(
  input: {
    accountId: string;
    navigation: { connectionId: string; sequence: number };
    calendar: { month: string; timezone: string };
  },
  portalExpiresAt?: number,
) {
  const body = {
    identity,
    bindingRevision,
    context: {
      brands: [{ id: randomUUID(), name: '当前员工的品牌' }],
      publicationPlatforms: ['wechat', 'xiaohongshu'],
      truncated: false,
    },
    calendar: { view: 'calendar', items: [], complete: true },
    root: {
      ...selection,
      organizationId: identity.organizationId,
      personId: identity.personId,
      vmId: randomUUID(),
      nativeWorkspaceId: 'native-workspace',
      nativeSessionId: 'native-session',
    },
  };
  const { root } = body;
  const proof = {
    organizationId: identity.organizationId,
    personId: identity.personId,
    workspaceId: selection.workspaceId,
    loginSessionId: context.sessionId,
    ...(portalExpiresAt === undefined ? {} : { portalExpiresAt }),
    owner: {
      accountId: input.accountId,
      vmId: root.vmId,
      instanceId: randomUUID(),
      generation: randomUUID(),
      leaseEpoch: 1,
      jobId: randomUUID(),
    },
    sources: [
      {
        employeeInstanceId: selection.employeeInstanceId,
        threadId: selection.threadId,
      },
    ],
    navigation: {
      ...input.navigation,
      accountId: input.accountId,
      peer: randomUUID(),
    },
    brandMedia: {
      root,
      calendar: input.calendar,
      authenticatedAt: context.authenticatedAt,
      digest: dEntryAccountPublicationDigest(JSON.stringify(body)),
    },
  };
  return {
    body,
    proof,
    response: Response.json(body, {
      headers: {
        [accountPublicationHeader]: Buffer.from(JSON.stringify(proof)).toString(
          'base64url',
        ),
      },
    }),
  };
}

it('opens BrandMedia using a Worker receipt bound to its final publication scope', async () => {
  const input = {
    accountId: randomUUID(),
    navigation: { connectionId: randomUUID(), sequence: 1 },
    calendar: { month: '2026-11', timezone: 'UTC' },
  };
  const { body, proof, response: upstream } = bootstrapReceipt(input);
  const relay = vi.spyOn(globalThis, 'fetch');
  relay.mockResolvedValueOnce(upstream);
  const command = request('', input, {
    cookie: 'allrice_session=fixture-login',
    'x-allrice-expected-session-id': context.sessionId!,
  });
  const url = new URL(command.url);
  url.searchParams.set('operation', 'bootstrap');
  const open = () =>
    new Request(url, {
      method: 'POST',
      headers: command.headers,
      body: JSON.stringify(input),
    });
  try {
    await withDEntryAccountHttpPublication(async (scope) => {
      const response = await POST(open(), route);
      expect(response.status).toBe(200);
      expect(response.headers.has(accountPublicationHeader)).toBe(false);
      expect(scope()).toMatchObject(proof);
      expect(await response.json()).toEqual(body);
    });
    expect(ports.context).toHaveBeenCalledOnce();
    expect(ports.panelAccess).not.toHaveBeenCalled();
    expect(ports.list).not.toHaveBeenCalled();
    expect(ports.observe).not.toHaveBeenCalled();
    expect(relay).toHaveBeenCalledOnce();
    const [workerUrl, forwarded] = relay.mock.calls[0]!;
    expect(String(workerUrl)).toMatch(
      /\/internal\/d-entry\/account\/brand-media-bootstrap$/,
    );
    expect(forwarded?.headers).toMatchObject({
      authorization: 'Bearer fixture-login',
    });
    expect(JSON.parse(String(forwarded?.body))).toEqual({
      ...input,
      organizationId: context.organizationId,
      selection,
    });

    const wrongLogin = open();
    wrongLogin.headers.set('x-allrice-expected-session-id', randomUUID());
    expect((await POST(wrongLogin, route)).status).toBe(403);
    expect(relay).toHaveBeenCalledOnce();

    relay.mockResolvedValueOnce(
      Response.json(
        { state: 'renew' },
        {
          status: 409,
          headers: {
            'x-allrice-account-renew': '1',
            [accountPublicationHeader]: Buffer.from(
              JSON.stringify({
                organizationId: proof.organizationId,
                personId: proof.personId,
                workspaceId: proof.workspaceId,
                loginSessionId: proof.loginSessionId,
                renewedAccountId: input.accountId,
                sources: [],
              }),
            ).toString('base64url'),
          },
        },
      ),
    );
    const renew = await POST(open(), route);
    expect(renew.status).toBe(409);
    expect(renew.headers.get('x-allrice-account-renew')).toBe('1');
    expect(await renew.json()).toEqual({ state: 'renew' });
    relay.mockResolvedValueOnce(Response.json(body));
    expect((await POST(open(), route)).status).toBe(403);
    const injected = () =>
      Response.json(body, { headers: { [accountInjectedRelayHeader]: '1' } });
    relay.mockResolvedValueOnce(injected());
    await withDEntryAccountHttpPublication(async (scope) => {
      expect((await POST(open(), route)).status).toBe(403);
      expect(scope()).toBeUndefined();
    });
    relay.mockResolvedValueOnce(injected());
    const direct = await POST(open(), route);
    expect(direct.status).toBe(200);
    expect(await direct.json()).toEqual(body);
    expect(direct.headers.has(accountInjectedRelayHeader)).toBe(false);
  } finally {
    relay.mockRestore();
  }
});

it('forwards only the verified tenant portal deadline in a BrandMedia bootstrap', async () => {
  vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', '1');
  vi.stubEnv('ALLRICE_LOCAL_PORTAL', 'snow');
  vi.stubEnv('ALLRICE_PORTAL_SESSION_SECRET', 'isolated-fixture-'.repeat(3));
  const relay = vi.spyOn(globalThis, 'fetch');
  try {
    const portal = resolvePortal('localhost')!;
    const { value: token, expiresAt } = createPortalSession({
      portal,
      subject: identity.personId,
      organizationId: identity.organizationId,
      workspaceId: identity.workspaceId,
    });
    const deadline = expiresAt.getTime();
    const input = {
      accountId: randomUUID(),
      navigation: { connectionId: randomUUID(), sequence: 1 },
      calendar: { month: '2026-11', timezone: 'UTC' },
    };
    const url = new URL(request('', input).url);
    url.host = 'localhost';
    url.searchParams.set('operation', 'bootstrap');
    const open = (body: object, signed: string) =>
      new Request(url, {
        method: 'POST',
        headers: {
          host: url.host,
          origin: url.origin,
          cookie: `allrice_session=fixture-login; ${portalSessionCookieName}=${signed}`,
          'x-allrice-expected-session-id': context.sessionId!,
          'x-allrice-expected-viewer-id': identity.personId,
        },
        body: JSON.stringify(body),
      });
    relay.mockResolvedValueOnce(bootstrapReceipt(input, deadline).response);
    await withDEntryAccountHttpPublication(async (scope) => {
      expect((await POST(open(input, token), route)).status).toBe(200);
      expect(scope()?.portalExpiresAt).toBe(deadline);
    });
    expect(JSON.parse(String(relay.mock.calls[0]?.[1]?.body))).toEqual({
      ...input,
      selection,
      organizationId: identity.organizationId,
      portalExpiresAt: deadline,
    });
    expect((await POST(open(input, 'invalid-signature'), route)).status).toBe(
      401,
    );
    expect(
      (
        await POST(
          open({ ...input, portalExpiresAt: deadline + 1000 }, token),
          route,
        )
      ).status,
    ).toBe(422);
    expect(relay).toHaveBeenCalledOnce();
  } finally {
    relay.mockRestore();
    vi.unstubAllEnvs();
  }
});

it('ends a BrandMedia bootstrap observation when its original login check is still waiting', async () => {
  const stop = new AbortController();
  let finishLogin!: (context: RequestContext) => void;
  const login = new Promise<RequestContext>((resolve) => {
    finishLogin = resolve;
  });
  ports.context.mockReturnValueOnce(login);
  const input = {
    accountId: randomUUID(),
    navigation: { connectionId: randomUUID(), sequence: 1 },
    calendar: { month: '2026-11', timezone: 'UTC' },
  };
  const original = request('', input);
  const url = new URL(original.url);
  url.searchParams.set('operation', 'bootstrap');
  const relay = vi.spyOn(globalThis, 'fetch');
  try {
    const response = POST(
      new Request(url, {
        method: 'POST',
        headers: original.headers,
        signal: stop.signal,
        body: JSON.stringify(input),
      }),
      route,
    );
    await vi.waitFor(() => expect(ports.context).toHaveBeenCalledOnce());
    stop.abort(new DOMException('Test observation deadline', 'TimeoutError'));
    expect((await response).status).toBe(503);
    expect(relay).not.toHaveBeenCalled();
  } finally {
    finishLogin(context);
    relay.mockRestore();
  }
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

it('exports an article via /workspace/export with live binding rechecks and maps export errors cleanly', async () => {
  const input = {
    articleId: randomUUID(),
    expectedRevision: 2,
    requestId: randomUUID(),
  };
  const receipt = {
    articleId: input.articleId,
    articleRevision: 2,
    sessionId: selection.threadId,
    deliverable: {
      objectId: randomUUID(),
      versionId: randomUUID(),
      seriesId: randomUUID(),
      fileName: '测试稿件.md',
      format: 'markdown' as const,
      mediaType: 'text/markdown' as const,
      sizeBytes: 120,
      checksum: `sha256:${'a'.repeat(64)}` as const,
      role: 'article' as const,
    },
    images: [],
    replayed: false,
  };
  ports.exportArticle.mockResolvedValueOnce(receipt);
  const req = request('/export', input);
  const res = await exportDeliverable(req, route);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(receipt);
  expect(ports.exportArticle).toHaveBeenCalledWith(
    context,
    { ...input, ...target },
    expect.anything(),
    {
      identity,
      bindingRevision,
      signal: req.signal,
      assertLive: expect.any(Function),
    },
  );

  // Forged workspaceId in body is rejected
  expect(
    (
      await exportDeliverable(
        request('/export', { ...input, workspaceId: selection.workspaceId }),
        route,
      )
    ).status,
  ).toBe(403);

  // Missing body maps to 409 with clear Chinese error
  ports.exportArticle.mockRejectedValueOnce(
    new BrandMediaError('body_required'),
  );
  const noBody = await exportDeliverable(request('/export', input), route);
  expect(noBody.status).toBe(409);
  expect((await noBody.json()).error.message).toContain('暂无正文');

  // Draft article maps to 409 with clear Chinese error
  ports.exportArticle.mockRejectedValueOnce(
    new BrandMediaError('export_requires_scheduled_or_published'),
  );
  const draftErr = await exportDeliverable(request('/export', input), route);
  expect(draftErr.status).toBe(409);
  expect((await draftErr.json()).error.message).toContain('排期');

  // Storage quota exceeded maps to 413 with clear Chinese message
  ports.exportArticle.mockRejectedValueOnce(
    new DataAccessError('quota_exceeded'),
  );
  const quotaErr = await exportDeliverable(request('/export', input), route);
  expect(quotaErr.status).toBe(413);
  const quotaBody = await quotaErr.json();
  expect(quotaBody.error.code).toBe('QUOTA_EXCEEDED');
  expect(quotaBody.error.message).toContain('存储空间配额不足');

  // File size over limit maps to 413 with export-specific Chinese message
  ports.exportArticle.mockRejectedValueOnce(
    new BrandMediaError('export_file_too_large'),
  );
  const tooLargeErr = await exportDeliverable(request('/export', input), route);
  expect(tooLargeErr.status).toBe(413);
  expect((await tooLargeErr.json()).error.message).toContain('文件大小上限');

  // Unreadable article body maps to 409 with body-specific Chinese message & reason header
  ports.exportArticle.mockRejectedValueOnce(
    new BrandMediaError('body_text_unavailable'),
  );
  const badBodyErr = await exportDeliverable(request('/export', input), route);
  expect(badBodyErr.status).toBe(409);
  expect(badBodyErr.headers.get('x-allrice-brand-media-reason')).toBe(
    'body_text_unavailable',
  );
  expect((await badBodyErr.json()).error.message).toContain('文章正文暂不可读');

  // Request conflict exposes structured reason header so UI rotates requestId only when needed
  ports.exportArticle.mockRejectedValueOnce(
    new BrandMediaError('request_conflict'),
  );
  const reqConflictErr = await exportDeliverable(
    request('/export', input),
    route,
  );
  expect(reqConflictErr.status).toBe(409);
  expect(reqConflictErr.headers.get('x-allrice-brand-media-reason')).toBe(
    'request_conflict',
  );

  // Concurrency busy / lock contention maps to retryable 409 CONFLICT (never 413)
  ports.exportArticle.mockRejectedValueOnce(new EmployeeAccessBusyError());
  const busyErr = await exportDeliverable(request('/export', input), route);
  expect(busyErr.status).toBe(409);
  const busyBody = await busyErr.json();
  expect(busyBody.error.code).toBe('CONFLICT');
  expect(busyBody.error.retryable).toBe(true);
  expect(busyBody.error.message).toContain('正在处理中');
});
