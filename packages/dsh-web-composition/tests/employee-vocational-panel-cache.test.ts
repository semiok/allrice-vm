import { afterEach, expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import {
  MATERIALS_SCIENCE_PACK_ID,
  materialsSciencePackRelease,
} from '@allrice/contracts';
import {
  createWorkbenchQueryDocument,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import type {
  EmployeeAccountWorkbenchPort,
  EmployeeWorkbenchQueryHub,
} from '../src/employee-account-workbench';
import {
  bindSciencePackQueryHub,
  industryPackChangedEvent,
  invalidateIndustryPackCache,
  observeIndustryPackReads,
  peekCachedIndustryPacks,
  readScopedIndustryPacks,
  readVocationalIndustryPacks,
  sciencePackScopeKey,
  subscribeIndustryPackChanges,
  switchIndustryPackScope,
  updateMeIndustryPackEmployees,
} from '../src/employee-science-pack-http';
import {
  VocationalPanelCache,
  panelReadRetryable,
  vocationalPluginVariant,
} from '../src/employee-vocational-panel-cache';
import {
  type VocationalCatalog,
  VocationalSkillRequestError,
} from '../src/employee-vocational-skills-http';

const scope = {
  organizationId: 'organization',
  personId: 'person',
  loginSessionId: 'login',
  workspaceId: 'workspace',
  employeeInstanceId: 'employee',
  threadId: 'thread',
};
const signal = new AbortController().signal;

it('shares MCP receipts across chats and excludes older and later reads while writing', async () => {
  const cache = new VocationalPanelCache();
  const resource = 'mcp-employees';
  const variant = 'notion-1';
  const before = { enabled: true };
  const draft = { enabled: false };
  const receipt = { enabled: true };
  const otherChat = {
    ...scope,
    employeeInstanceId: 'other-employee',
    threadId: 'other-thread',
  };
  await cache.load(scope, resource, signal, async () => before, { variant });
  const started = Promise.withResolvers<void>();
  const stale = Promise.withResolvers<typeof before>();
  const reading = cache.load(
    scope,
    resource,
    signal,
    () => {
      started.resolve();
      return stale.promise;
    },
    { variant, revalidate: true },
  );
  const discarded = expect(reading).rejects.toMatchObject({
    name: 'AbortError',
  });
  await started.promise;

  const settle = cache.beginUpdate(scope, resource, before, draft, variant);
  expect(settle).toBeDefined();
  expect(cache.get(otherChat, resource, variant)).toBe(draft);
  const laterRead = vi.fn(async () => before);
  await expect(
    cache.load(otherChat, resource, signal, laterRead, {
      variant,
      revalidate: true,
    }),
  ).resolves.toBe(draft);
  expect(laterRead).not.toHaveBeenCalled();
  expect(
    cache.beginUpdate(otherChat, resource, draft, before, variant),
  ).toBeUndefined();
  expect(settle!(receipt)).toBe(true);
  stale.resolve(before);
  await discarded;
  expect(cache.get(scope, resource, variant)).toBe(receipt);
  expect(cache.get(otherChat, resource, variant)).toBe(receipt);
  for (const key of [
    'organizationId',
    'personId',
    'loginSessionId',
    'workspaceId',
  ] as const)
    expect(
      cache.get({ ...scope, [key]: 'different' }, resource, variant),
    ).toBeUndefined();

  cache.evict(scope, resource, variant);
  expect(cache.replace(scope, resource, receipt, before, variant)).toBe(false);
  expect(cache.get(scope, resource, variant)).toBeUndefined();
});

it('revalidates aged MCP entries across chats and publishes only to the document cache', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { hub, controller } = createTestQueryHub(scope);
  const openEmployeeScope = vi.spyOn(hub, 'openEmployeeScope');
  const peekEmployeeScope = vi.spyOn(hub, 'peekEmployeeScope');
  const cache = new VocationalPanelCache({ queryHub: hub });
  const otherChat = {
    ...scope,
    employeeInstanceId: 'other-employee',
    threadId: 'other-thread',
  };
  const changed = vi.fn(cache.workspaceRevision);
  const unsubscribe = cache.subscribe(changed);
  const resource = 'mcp-services';
  try {
    const result = await cache.load(
      scope,
      resource,
      signal,
      async () => 'initial',
    );
    expect(cache.get(otherChat, resource)).toBe(result);
    expect(cache.hasReads(otherChat)).toBe(true);
    expect(cache.hasFresh(otherChat, resource)).toBe(true);
    vi.setSystemTime(Date.now() + cache.freshMs + 1);
    expect(cache.hasFresh(otherChat, resource)).toBe(false);
    const receipt = Promise.withResolvers<string>();
    const consumed = cache.load(
      otherChat,
      resource,
      signal,
      () => receipt.promise,
    );
    expect(cache.get(otherChat, resource)).toBe(result);
    receipt.resolve('confirmed');
    await consumed;
    expect(cache.get(scope, resource)).toBe('confirmed');
    cache.evict(scope, resource);
    expect(cache.get(otherChat, resource)).toBeUndefined();
    expect(changed.mock.results.map(({ value }) => value)).toEqual([1, 2, 3]);
    expect(openEmployeeScope).not.toHaveBeenCalled();
    expect(peekEmployeeScope).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
    controller.abort();
  }
});

it.each([401, 403])(
  'purges MCP cache and suppresses late receipts after HTTP %i',
  async (status) => {
    const cache = new VocationalPanelCache();
    const resource = 'mcp-employees';
    const variant = 'notion';
    const before = { enabled: true };
    const otherChat = {
      ...scope,
      employeeInstanceId: 'other',
      threadId: 'different',
    };
    await cache.load(scope, 'mcp-services', signal, async () => 'connected');
    await cache.load(scope, resource, signal, async () => before, { variant });
    const settle = cache.beginUpdate(
      scope,
      resource,
      before,
      { enabled: false },
      variant,
    );
    expect(settle).toBeDefined();
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<string>();
    const reading = cache.load(
      otherChat,
      'mcp-services',
      signal,
      () => {
        started.resolve();
        return late.promise;
      },
      { revalidate: true },
    );
    const discarded = expect(reading).rejects.toMatchObject({
      name: 'AbortError',
    });
    await started.promise;
    cache.readFailed(
      scope,
      'mcp-services',
      new VocationalSkillRequestError(status),
    );
    late.resolve('old login');
    await discarded;
    expect(settle!({ enabled: false })).toBe(false);
    expect(cache.get(otherChat, 'mcp-services')).toBeUndefined();
    expect(cache.get(otherChat, resource, variant)).toBeUndefined();
    expect(
      cache.get(
        { ...otherChat, loginSessionId: 'new-login' },
        resource,
        variant,
      ),
    ).toBeUndefined();
  },
);

it('retires a reduced MCP roster while keeping a sibling write fenced', async () => {
  const cache = new VocationalPanelCache();
  const resource = 'mcp-employees';
  const variant = 'notion';
  const before = ['employee', 'peer'];
  await cache.load(scope, resource, signal, async () => before, {
    variant,
    roster: before,
  });
  const settle = cache.beginUpdate(
    scope,
    resource,
    before,
    [...before],
    variant,
  );
  expect(settle).toBeDefined();
  const reduced = ['employee'];
  await cache.load(scope, resource, signal, async () => reduced, {
    variant: 'feishu',
    project: (value) => ({ value, roster: value }),
  });
  expect(cache.get(scope, resource, variant)).toBeUndefined();
  expect(cache.get(scope, resource, 'feishu')).toBe(reduced);
  const revalidate = vi.fn(async () => reduced);
  await expect(
    cache.load(scope, resource, signal, revalidate, { variant }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(revalidate).not.toHaveBeenCalled();
  expect(settle!(before, before)).toBe(false);
  await expect(
    cache.load(scope, resource, signal, revalidate, { variant }),
  ).resolves.toBe(reduced);
  expect(revalidate).toHaveBeenCalledOnce();
});

it('publishes roster invalidation and prevents a pending MCP read from restoring the old roster', async () => {
  const cache = new VocationalPanelCache();
  const resource = 'mcp-employees';
  const variant = 'notion';
  const started = Promise.withResolvers<void>();
  const oldRoster = Promise.withResolvers<readonly string[]>();
  const oldRead = cache.load(
    scope,
    resource,
    signal,
    () => {
      started.resolve();
      return oldRoster.promise;
    },
    { variant },
  );
  const retired = expect(oldRead).rejects.toMatchObject({ name: 'AbortError' });
  await started.promise;

  const revision = cache.workspaceRevision();
  cache.invalidate('skills', 'industry-packs', resource);
  expect(cache.workspaceRevision()).toBeGreaterThan(revision);
  const current = ['employee', 'new-employee'];
  await cache.load(scope, resource, signal, async () => current, { variant });
  oldRoster.resolve(['employee']);
  await retired;
  expect(cache.get(scope, resource, variant)).toBe(current);
});

it('refreshes only MCP employee names when the workbench reports a rename', async () => {
  const { bindEmployeeVocationalSkills } =
    await import('../src/employee-vocational-skills');
  vi.stubGlobal('window', new EventTarget());
  let name = 'Before';
  let notifyDirectory = () => {};
  const workbench = {
    principal: {
      organizationId: scope.organizationId,
      personId: scope.personId,
      vmId: 'vm',
    },
    initial: scope,
    signal,
    loginSessionId: scope.loginSessionId,
    getDirectory: () => ({
      roots: [],
      workspace: {
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        viewerId: scope.personId,
        loginSessionId: scope.loginSessionId,
        employees: [
          {
            id: 'assignment',
            instanceId: scope.employeeInstanceId,
            employeeId: 'definition',
            isDefault: false,
            currentVersion: { id: 'same-version', manifest: { name } },
            versions: [],
          },
        ],
        sessions: [],
        sessionModels: [],
        employeeProfiles: [],
        canAdminister: false,
      },
    }),
    subscribeDirectory(listener: () => void) {
      notifyDirectory = listener;
      return () => {};
    },
  } satisfies Pick<
    EmployeeAccountWorkbenchPort,
    | 'principal'
    | 'initial'
    | 'signal'
    | 'loginSessionId'
    | 'getDirectory'
    | 'subscribeDirectory'
  >;
  const ctx = { slots: { inject: () => () => {} } } as unknown as Context;
  const invalidation = vi.spyOn(VocationalPanelCache.prototype, 'invalidate');
  const unbind = bindEmployeeVocationalSkills(
    ctx,
    workbench as EmployeeAccountWorkbenchPort,
    {
      getSnapshot: () => null,
      subscribe: () => () => {},
    },
  );
  try {
    name = 'First rename';
    notifyDirectory();
    expect(invalidation).toHaveBeenCalledExactlyOnceWith('mcp-employees');
    const cache = invalidation.mock.contexts[0] as VocationalPanelCache;
    const variant = 'notion';
    const readDirectory = vi.fn(async () => ['notion']);
    const directory = await cache.load(
      scope,
      'mcp-services',
      signal,
      readDirectory,
    );
    const row = (displayName: string) => ({
      employeeInstanceId: scope.employeeInstanceId,
      displayName,
    });
    const staleName = row(name);
    await cache.load(scope, 'mcp-employees', signal, async () => staleName, {
      variant,
    });
    const pending = Promise.withResolvers<typeof staleName>();
    const started = Promise.withResolvers<void>();
    const retired = expect(
      cache.load(
        scope,
        'mcp-employees',
        signal,
        () => {
          started.resolve();
          return pending.promise;
        },
        { variant, revalidate: true },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await started.promise;

    name = 'Second rename';
    notifyDirectory();
    expect(cache.get(scope, 'mcp-employees', variant)).toBeUndefined();
    const current = row(name);
    await cache.load(scope, 'mcp-employees', signal, async () => current, {
      variant,
    });
    pending.resolve(staleName);
    await retired;
    expect(await cache.load(scope, 'mcp-services', signal, readDirectory)).toBe(
      directory,
    );
    expect(readDirectory).toHaveBeenCalledOnce();
    expect(cache.get(scope, 'mcp-employees', variant)).toBe(current);
  } finally {
    unbind();
    invalidation.mockRestore();
  }
});

it('fences a PUT across a same-workspace directory reset until its outcome can be read', async () => {
  const cache = new VocationalPanelCache();
  const resource = 'mcp-employees';
  const variant = 'notion';
  const previous = { enabled: true };
  const confirmed = { enabled: false };
  await cache.load(scope, resource, signal, async () => previous, { variant });
  const settle = cache.beginUpdate(
    scope,
    resource,
    previous,
    confirmed,
    variant,
  );
  expect(settle).toBeDefined();
  cache.reset();

  const sibling = { ...scope, threadId: 'another-thread' };
  const read = vi.fn(async () => confirmed);
  expect(cache.get(sibling, resource, variant)).toBeUndefined();
  await expect(
    cache.load(sibling, resource, signal, read, { variant }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(read).not.toHaveBeenCalled();
  await cache.load(sibling, resource, signal, async () => ['owner', 'peer'], {
    variant: 'feishu',
    project: (roster) => ({ value: roster, roster }),
  });
  expect(settle!(confirmed, ['owner'])).toBe(false);
  expect(cache.get(sibling, resource, 'feishu')).toBeUndefined();
  await expect(
    cache.load(sibling, resource, signal, read, { variant }),
  ).resolves.toBe(confirmed);
  expect(cache.get(scope, resource, variant)).toBe(confirmed);
});

it.each([false, true])(
  'revalidates a conflicting concurrent MCP roster when cache was present (%s)',
  async (warm) => {
    const cache = new VocationalPanelCache();
    const project = (roster: string[]) => ({ value: roster, roster });
    const snapshot = ['owner', 'peer'];
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<string[]>();
    const resource = 'mcp-employees';
    if (warm)
      await cache.load(scope, resource, signal, async () => ['owner'], {
        variant: 'notion',
        project,
      });
    const earlier = cache.load(
      scope,
      resource,
      signal,
      () => {
        started.resolve();
        return late.promise;
      },
      { variant: 'notion', project, revalidate: true },
    );
    const retired = expect(earlier).rejects.toMatchObject({
      name: 'AbortError',
    });
    await started.promise;
    const reduced = await cache.load(
      scope,
      resource,
      signal,
      async () => ['owner'],
      { variant: 'feishu', project },
    );
    late.resolve(snapshot);
    await retired;
    expect(cache.get(scope, resource, 'notion')).toBeUndefined();
    expect(cache.hasFresh(scope, resource, 'notion')).toBe(false);
    expect(cache.get(scope, resource, 'feishu')).toBe(reduced);
    // A new read can confirm a legitimate regrant.
    await expect(
      cache.load(scope, resource, signal, async () => snapshot, {
        variant: 'notion',
        project,
      }),
    ).resolves.toBe(snapshot);
  },
);

it.each(['mcp-services', 'mcp-employees'] as const)(
  'revalidates retained %s after a transient check fails in another chat',
  async (resource) => {
    const cache = new VocationalPanelCache();
    const scopeAfterReopen = { ...scope, threadId: 'other-thread' };
    const previous = await cache.load(
      scope,
      resource,
      signal,
      async () => 'confirmed before error',
    );
    await expect(
      cache.load(
        scope,
        resource,
        signal,
        async () => {
          throw new VocationalSkillRequestError(503);
        },
        { revalidate: true },
      ),
    ).rejects.toMatchObject({ status: 503 });
    expect(cache.get(scopeAfterReopen, resource)).toBe(previous);
    expect(cache.hasFresh(scopeAfterReopen, resource)).toBe(false);
    expect(cache.needsMcpRefresh(scopeAfterReopen, resource)).toBe(true);
    const revalidate = vi.fn(async () => 'checked again');
    await expect(
      cache.load(scopeAfterReopen, resource, signal, revalidate),
    ).resolves.toBe('checked again');
    expect(revalidate).toHaveBeenCalledOnce();
    expect(cache.needsMcpRefresh(scope, resource)).toBe(false);
  },
);

it('does not evict an unresolved MCP update when the document cache reaches capacity', async () => {
  const cache = new VocationalPanelCache();
  const resource = 'mcp-employees';
  const variant = 'notion';
  const before = { enabled: true };
  const draft = { enabled: false };
  await cache.load(scope, resource, signal, async () => before, { variant });
  const settle = cache.beginUpdate(scope, resource, before, draft, variant);
  for (let index = 0; index < 50; index++)
    await cache.load(scope, 'skills', signal, async () => index, {
      variant: String(index),
    });
  expect(cache.get(scope, resource, variant)).toBe(draft);
  expect(settle!(before)).toBe(true);
  expect(cache.get(scope, resource, variant)).toBe(before);
});

it('retires every MCP employee matrix and pending read for the affected workspace only', async () => {
  const cache = new VocationalPanelCache();
  const resource = 'mcp-employees';
  const otherWorkspace = { ...scope, workspaceId: 'other-workspace' };
  const started = Promise.withResolvers<void>();
  const slow = Promise.withResolvers<string>();
  await cache.load(scope, resource, signal, async () => 'notion', {
    variant: 'notion',
  });
  await cache.load(scope, resource, signal, async () => 'feishu', {
    variant: 'feishu',
  });
  await cache.load(otherWorkspace, resource, signal, async () => 'other', {
    variant: 'feishu',
  });
  await cache.load(scope, 'mcp-services', signal, async () => 'directory');
  const reading = cache.load(
    scope,
    resource,
    signal,
    () => {
      started.resolve();
      return slow.promise;
    },
    { variant: 'github' },
  );
  const discarded = expect(reading).rejects.toMatchObject({
    name: 'AbortError',
  });
  await started.promise;
  cache.evictWorkspaceResource(scope, resource);
  slow.resolve('stale');
  await discarded;
  for (const variant of ['notion', 'feishu', 'github'])
    expect(cache.get(scope, resource, variant)).toBeUndefined();
  expect(cache.get(otherWorkspace, resource, 'feishu')).toBe('other');
  expect(cache.get(scope, 'mcp-services')).toBe('directory');
});

it('keeps a confirmed workspace projection when a chat cancels its revalidation', async () => {
  const cache = new VocationalPanelCache();
  const before = { enabled: true };
  const options = { variant: 'notion', revalidate: true as const };
  await cache.load(scope, 'mcp-employees', signal, async () => before, options);
  await expect(
    cache.load(
      scope,
      'mcp-employees',
      signal,
      async () => {
        throw new DOMException('Chat closed', 'AbortError');
      },
      options,
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(
    cache.get(
      { ...scope, threadId: 'other-thread' },
      'mcp-employees',
      options.variant,
    ),
  ).toBe(before);
});

const openingScope = {
  ...scope,
  employeeInstanceId: '00000000-0000-4000-8000-000000000100',
};

function openingCatalog(canInstall: boolean) {
  return Response.json({
    employee: {
      instanceId: openingScope.employeeInstanceId,
      canInstall,
      personalSkills: [],
      platformSkills: [],
    },
    library: [],
    official: [],
  });
}

it('uses HEAD for a fresh reopen and one current-cookie GET for a stale reopen', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const cache = new VocationalPanelCache();
  const revalidate = Promise.withResolvers<Response>();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(openingCatalog(true))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockReturnValueOnce(revalidate.promise);
  vi.stubGlobal('fetch', fetcher);

  try {
    await cache.verifyOpening(openingScope, signal);
    await cache.verifyOpening(openingScope, signal);
    for (const resource of [
      'brand-media',
      'team-task',
      'subagent',
      'industry-packs',
    ] as const)
      await cache.load(
        openingScope,
        resource,
        signal,
        async () => 'old writable projection',
      );

    vi.setSystemTime(Date.now() + cache.freshMs + 1);
    let verified = false;
    const opening = cache.verifyOpening(openingScope, signal).then(() => {
      verified = true;
    });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    expect(verified).toBe(false);
    expect(fetcher.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(
      ['GET', 'HEAD', 'GET'],
    );
    for (const [, init] of fetcher.mock.calls) {
      expect(init).toMatchObject({
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'x-allrice-expected-viewer-id': openingScope.personId,
          'x-allrice-expected-session-id': openingScope.loginSessionId,
        },
      });
    }

    revalidate.resolve(openingCatalog(false));
    await opening;
    expect(cache.get(openingScope, 'skills')).toMatchObject({
      canManage: false,
      canManageModules: false,
    });
    for (const resource of [
      'brand-media',
      'team-task',
      'subagent',
      'industry-packs',
    ] as const)
      expect(cache.get(openingScope, resource)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it('uses an uncached GET when there is no expected login for the opening', async () => {
  const cache = new VocationalPanelCache();
  const withoutLogin = { ...openingScope, loginSessionId: undefined };
  const fetcher = vi.fn<typeof fetch>(async () => openingCatalog(true));
  vi.stubGlobal('fetch', fetcher);
  await cache.verifyOpening(withoutLogin, signal);
  expect(fetcher).not.toHaveBeenCalled();
  await cache.loadCatalog(withoutLogin, signal);
  await cache.loadCatalog(withoutLogin, signal);
  expect(fetcher.mock.calls).toHaveLength(2);
  for (const [, init] of fetcher.mock.calls) {
    expect(init?.method ?? 'GET').toBe('GET');
    expect(
      new Headers(init?.headers).has('x-allrice-expected-session-id'),
    ).toBe(false);
  }
  expect(cache.hasReads(withoutLogin)).toBe(false);
  expect(cache.get(withoutLogin, 'skills')).toBeUndefined();
});

it('requires its own HEAD when a catalog prefetch is already pending and drops it on 401', async () => {
  const cache = new VocationalPanelCache();
  const oldCatalog = Promise.withResolvers<string>();
  const prefetch = cache.load(
    openingScope,
    'skills',
    signal,
    () => oldCatalog.promise,
  );
  const discarded = expect(prefetch).rejects.toMatchObject({
    name: 'AbortError',
  });
  await cache.load(
    openingScope,
    'industry-packs',
    signal,
    async () => 'old industry',
  );
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(null, { status: 401 }));
  vi.stubGlobal('fetch', fetcher);

  await expect(cache.verifyOpening(openingScope, signal)).rejects.toMatchObject(
    { status: 401 },
  );
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    expect.objectContaining({
      method: 'HEAD',
    }),
  );
  oldCatalog.resolve('prefetched under the previous Cookie');
  await discarded;
  expect(cache.blocked(openingScope)).toBe(true);
  expect(cache.get(openingScope, 'skills')).toBeUndefined();
  expect(cache.get(openingScope, 'industry-packs')).toBeUndefined();
});

it('clears the retained login when the expired opening GET is rejected', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const cache = new VocationalPanelCache();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(openingCatalog(true))
    .mockResolvedValueOnce(
      new Response(null, {
        status: 403,
        headers: {
          'x-allrice-panel-access-loss': 'login',
        },
      }),
    );
  vi.stubGlobal('fetch', fetcher);

  try {
    await cache.verifyOpening(openingScope, signal);
    vi.setSystemTime(Date.now() + cache.freshMs + 1);
    await expect(
      cache.verifyOpening(openingScope, signal),
    ).rejects.toMatchObject({
      status: 403,
      panelAccessLoss: 'login',
    });
    expect(fetcher.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(
      ['GET', 'GET'],
    );
    expect(cache.blocked(openingScope)).toBe(true);
    expect(cache.get(openingScope, 'skills')).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it('retains only projections for the exact login, tenant, workspace, employee, thread and category', async () => {
  const cache = new VocationalPanelCache();
  await cache.load(scope, 'skills', signal, async () => ['skill']);
  expect(cache.get(scope, 'skills')).toEqual(['skill']);
  expect(cache.get(scope, 'team-task')).toBeUndefined();
  for (const field of Object.keys(scope))
    expect(
      cache.get({ ...scope, [field]: 'different' }, 'skills'),
    ).toBeUndefined();
  cache.reset();
  expect(cache.get(scope, 'skills')).toBeUndefined();
});

it.each(['brand-media', 'team-task', 'subagent'] as const)(
  'joins a prefetched %s read only for the same scope, roster and access',
  async (resource) => {
    const cache = new VocationalPanelCache();
    const roster = ['colleague', scope.employeeInstanceId];
    const variant = vocationalPluginVariant(roster, true);
    const reply = Promise.withResolvers<string>();
    const read = vi.fn(() => reply.promise);
    const prefetched = cache.load(scope, resource, signal, read, { variant });
    const tab = cache.load(scope, resource, signal, read, { variant });
    const otherRoster = vocationalPluginVariant(
      [scope.employeeInstanceId],
      true,
    );
    const readOnly = vocationalPluginVariant(roster, false);
    for (const limited of [otherRoster, readOnly])
      expect(
        await cache.load(scope, resource, signal, async () => limited, {
          variant: limited,
        }),
      ).toBe(limited);
    reply.resolve('matching projection');
    expect(await Promise.all([prefetched, tab])).toEqual([
      'matching projection',
      'matching projection',
    ]);
    expect(read).toHaveBeenCalledOnce();
    expect(cache.get(scope, resource, variant)).toBe('matching projection');
    for (const field of Object.keys(scope))
      expect(
        cache.get({ ...scope, [field]: 'different' }, resource, variant),
      ).toBeUndefined();
    cache.invalidate(resource);
    for (const key of [variant, otherRoster, readOnly])
      expect(cache.get(scope, resource, key)).toBeUndefined();
  },
);

it('drops responses started before a write invalidation and can refresh afterward', async () => {
  const cache = new VocationalPanelCache();
  await cache.load(scope, 'skills', signal, async () => ['before write']);
  const prior = Promise.withResolvers<string[]>();
  const entered = Promise.withResolvers<void>();
  const load = cache.load(
    scope,
    'skills',
    signal,
    () => {
      entered.resolve();
      return prior.promise;
    },
    { revalidate: true },
  );
  await entered.promise;
  cache.invalidate('skills');
  expect(cache.get(scope, 'skills')).toBeUndefined();
  const aborted = expect(load).rejects.toMatchObject({ name: 'AbortError' });
  await cache.load(scope, 'skills', signal, async () => ['after write']);
  prior.resolve(['stale']);
  await aborted;
  expect(cache.get(scope, 'skills')).toEqual(['after write']);
});

it('coalesces matching reads across tab lifetimes and refreshes once when stale', async () => {
  const cache = new VocationalPanelCache();
  const first = new AbortController();
  const second = new AbortController();
  const reply = Promise.withResolvers<string[]>();
  const load = vi.fn(() => reply.promise);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const departed = cache.load(scope, 'skills', first.signal, load);
    const reopened = cache.load(scope, 'skills', second.signal, load);
    first.abort();
    reply.resolve(['authoritative catalog']);
    await expect(departed).rejects.toMatchObject({ name: 'AbortError' });
    expect(await reopened).toEqual(['authoritative catalog']);
    expect(await cache.load(scope, 'skills', signal, load)).toEqual([
      'authoritative catalog',
    ]);
    expect(load).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 2_001);
    expect(cache.get(scope, 'skills')).toEqual(['authoritative catalog']);
    await Promise.all([
      cache.load(scope, 'skills', signal, load),
      cache.load(scope, 'skills', signal, load),
    ]);
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('isolates a delayed catalog across employee and workspace switches', async () => {
  const cache = new VocationalPanelCache();
  const oldView = new AbortController();
  const held = Promise.withResolvers<string[]>();
  const old = cache.load(scope, 'skills', oldView.signal, () => held.promise);
  const replacement = {
    ...scope,
    workspaceId: 'another-workspace',
    employeeInstanceId: 'another-employee',
  };
  const current = await cache.load(replacement, 'skills', signal, async () => [
    'the selected employee',
  ]);
  const rejected = expect(old).rejects.toMatchObject({ name: 'AbortError' });
  oldView.abort();
  held.resolve(['the previous employee']);
  await rejected;
  expect(current).toEqual(['the selected employee']);
  expect(cache.get(replacement, 'skills')).toEqual(current);
  cache.reset();
  expect(cache.get(scope, 'skills')).toBeUndefined();
  expect(cache.get(replacement, 'skills')).toBeUndefined();
});

it('purges a denied plugin catalog without carrying its private list on a late GET', async () => {
  const cache = new VocationalPanelCache();
  await cache.load(scope, 'skills', signal, async () => ['allowed skills']);
  await cache.load(scope, 'team-task', signal, async () => [
    'private workflow',
  ]);
  const prior = Promise.withResolvers<string[]>();
  const load = cache.load(scope, 'team-task', signal, () => prior.promise, {
    revalidate: true,
  });
  const forbidden = new VocationalSkillRequestError(403);
  cache.readFailed(scope, 'team-task', forbidden);
  prior.resolve(['stale workflow']);
  await expect(load).rejects.toMatchObject({ name: 'AbortError' });
  expect(cache.get(scope, 'team-task')).toBeUndefined();
  expect(cache.get(scope, 'skills')).toBeUndefined();
  expect(panelReadRetryable(forbidden)).toBe(false);
});

it('retires the login and erases every category on 401', async () => {
  const cache = new VocationalPanelCache();
  await cache.load(scope, 'skills', signal, async () => ['private skill']);
  await cache.load(scope, 'subagent', signal, async () => ['private plugin']);
  const unauthorized = new VocationalSkillRequestError(401);
  cache.readFailed(scope, 'subagent', unauthorized);
  expect(cache.get(scope, 'skills')).toBeUndefined();
  expect(cache.get(scope, 'subagent')).toBeUndefined();
  expect(cache.blocked(scope)).toBe(true);
  await expect(
    cache.load(scope, 'skills', signal, async () => []),
  ).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(panelReadRetryable(unauthorized)).toBe(false);
});

it('retires all read categories and employees of a workspace after its 403', async () => {
  const cache = new VocationalPanelCache();
  const colleague = { ...scope, employeeInstanceId: 'colleague' };
  await cache.load(scope, 'skills', signal, async () => ['private skill']);
  await cache.load(colleague, 'subagent', signal, async () => [
    'private plugin',
  ]);
  const forbidden = new VocationalSkillRequestError(403, 'workspace');
  cache.readFailed(scope, 'team-task', forbidden);
  expect(cache.get(scope, 'skills')).toBeUndefined();
  expect(cache.get(colleague, 'subagent')).toBeUndefined();
  expect(cache.blocked(colleague)).toBe(true);
  expect(panelReadRetryable(forbidden)).toBe(false);
});

it('classifies only transient transport failures as retryable', () => {
  expect(panelReadRetryable(new TypeError('network disconnected'))).toBe(true);
  expect(panelReadRetryable(new DOMException('deadline', 'TimeoutError'))).toBe(
    true,
  );
  for (const status of [408, 500, 503])
    expect(panelReadRetryable(new VocationalSkillRequestError(status))).toBe(
      true,
    );
  for (const status of [401, 403, 404, 409, 422])
    expect(panelReadRetryable(new VocationalSkillRequestError(status))).toBe(
      false,
    );
});

afterEach(() => {
  switchIndustryPackScope(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function createTestQueryHub(identity: {
  organizationId: string;
  personId: string;
  loginSessionId: string;
}) {
  const controller = new AbortController();
  const document = createWorkbenchQueryDocument(
    {
      documentGeneration: identity.loginSessionId,
      organizationId: identity.organizationId,
      personId: identity.personId,
    },
    controller.signal,
  );
  const wsScopes = new Map<string, WorkbenchQueryScope>();
  const empScopes = new Map<string, WorkbenchQueryScope>();
  const hub: EmployeeWorkbenchQueryHub = {
    document,
    openWorkspaceScope(workspaceId, moduleId) {
      const key = `${workspaceId}:${moduleId}`;
      const existing = wsScopes.get(key);
      if (existing && !existing.signal.aborted) return existing;
      const scope = document.openWorkspaceScope(
        { workspaceId, moduleId },
        controller.signal,
      );
      wsScopes.set(key, scope);
      return scope;
    },
    peekWorkspaceScope(workspaceId, moduleId) {
      const existing = wsScopes.get(`${workspaceId}:${moduleId}`);
      return existing && !existing.signal.aborted ? existing : undefined;
    },
    openEmployeeScope(workspaceId, employeeInstanceId, moduleId) {
      const key = `${workspaceId}:${employeeInstanceId}:${moduleId}`;
      const existing = empScopes.get(key);
      if (existing && !existing.signal.aborted) return existing;
      const scope = document.openEmployeeScope(
        {
          workspaceId,
          employeeInstanceId,
          moduleId,
        },
        controller.signal,
      );
      empScopes.set(key, scope);
      return scope;
    },
    peekEmployeeScope(workspaceId, employeeInstanceId, moduleId) {
      const existing = empScopes.get(
        `${workspaceId}:${employeeInstanceId}:${moduleId}`,
      );
      return existing && !existing.signal.aborted ? existing : undefined;
    },
  };
  return { hub, controller, document };
}

it('retires a cached and pending plugin shelf when a roster employee loses access', async () => {
  const { hub, controller, document } = createTestQueryHub(scope);
  const cache = new VocationalPanelCache({ queryHub: hub });
  const colleague = {
    workspaceId: scope.workspaceId,
    employeeInstanceId: 'colleague',
  };
  const roster = [colleague.employeeInstanceId, scope.employeeInstanceId];
  const variant = vocationalPluginVariant(roster, true);
  const ownRoster = [scope.employeeInstanceId];
  const ownVariant = vocationalPluginVariant(ownRoster, true);
  const late = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  try {
    await cache.load(scope, 'brand-media', signal, async () => 'colleague', {
      variant,
      roster,
    });
    await cache.load(scope, 'brand-media', signal, async () => 'own', {
      variant: ownVariant,
      roster: ownRoster,
    });
    const pending = cache.load(
      scope,
      'brand-media',
      signal,
      () => {
        started.resolve();
        return late.promise;
      },
      {
        revalidate: true,
        variant,
        roster,
      },
    );
    const rejected = pending.catch((cause: unknown) => cause);
    await started.promise;
    document.denyScope('employee', colleague);
    late.resolve('older colleague projection');
    expect(cache.blocked(scope)).toBe(false);
    expect(cache.get(scope, 'brand-media', variant)).toBeUndefined();
    expect(cache.get(scope, 'brand-media', ownVariant)).toBe('own');
    expect(await rejected).toMatchObject({ name: 'AbortError' });
    await expect(
      cache.load(scope, 'brand-media', signal, async () => 'denied', {
        variant,
        roster,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    document.clearDenied(colleague);
    expect(cache.get(scope, 'brand-media', variant)).toBeUndefined();
  } finally {
    controller.abort();
  }
});

it('evicts projections for an unqualified batch before an anchor check can time out', async () => {
  const cache = new VocationalPanelCache();
  const roster = [scope.employeeInstanceId, 'colleague'];
  const variant = vocationalPluginVariant(roster, true);
  for (const resource of ['brand-media', 'team-task', 'subagent'] as const)
    await cache.load(scope, resource, signal, async () => 'prior projection', {
      variant,
      roster,
    });
  const recheck = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', () => recheck.promise);

  cache.restrictPluginRoster(scope);
  const access = cache.checkAccess(scope, signal);
  const timeout = expect(access).rejects.toMatchObject({
    name: 'TimeoutError',
  });
  for (const resource of ['brand-media', 'team-task', 'subagent'] as const)
    expect(cache.get(scope, resource, variant)).toBeUndefined();
  expect(cache.canReadPluginEmployee(scope, 'colleague')).toBe(false);
  expect(cache.canReadPluginEmployee(scope, scope.employeeInstanceId)).toBe(
    true,
  );
  recheck.reject(new DOMException('timeout', 'TimeoutError'));
  await timeout;
  expect(cache.blocked(scope)).toBe(false);
  expect(cache.get(scope, 'brand-media', variant)).toBeUndefined();
});

it('retires mounted plugin projections on a read-only check and rejects a superseded writable check', async () => {
  const cache = new VocationalPanelCache();
  await cache.load(scope, 'skills', signal, async () => ({
    canManageModules: true,
  }));
  await cache.load(scope, 'subagent', signal, async () => 'private plugin');
  const writable = Promise.withResolvers<Response>();
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockReturnValueOnce(writable.promise)
      .mockResolvedValueOnce(
        new Response(null, {
          status: 204,
          headers: { 'x-allrice-panel-read-only': '1' },
        }),
      ),
  );
  const onAccess = vi.fn();
  cache.subscribe(onAccess);
  const previous = cache.checkAccess(scope, signal);
  const superseded = expect(previous).rejects.toMatchObject({
    name: 'AbortError',
  });
  await cache.checkAccess(scope, signal);
  expect(onAccess).toHaveBeenCalledOnce();
  expect(cache.get(scope, 'subagent')).toBeUndefined();
  expect(cache.blocked(scope)).toBe(false);
  writable.resolve(new Response(null, { status: 204 }));
  await superseded;
  expect(cache.get(scope, 'skills')).toBeUndefined();
  expect(cache.get(scope, 'subagent')).toBeUndefined();
});

function sciencePackPayload(
  s: { organizationId: string; workspaceId: string; personId: string },
  enabledEmployees: string[],
) {
  return {
    organizationId: s.organizationId,
    workspaceId: s.workspaceId,
    viewerId: s.personId,
    packs: [
      {
        packId: MATERIALS_SCIENCE_PACK_ID,
        displayName: materialsSciencePackRelease.displayName,
        shortName: materialsSciencePackRelease.shortName,
        description: materialsSciencePackRelease.description,
        contentVersion: materialsSciencePackRelease.contentVersion,
        contractVersion: materialsSciencePackRelease.contractVersion,
        releaseDigest: materialsSciencePackRelease.releaseDigest,
        memoryTierMiB: materialsSciencePackRelease.defaultMemoryTierMiB,
        revision: 1,
        volumeHealth: 'mounted' as const,
        volumes: [...materialsSciencePackRelease.volumes],
        catalog: materialsSciencePackRelease.catalog,
        employees: enabledEmployees.map((instanceId) => ({
          instanceId,
          enabled: true,
          optedOut: false,
          bindingRevision: 1,
          revokedAt: null,
        })),
        canManage: true,
      },
    ],
  };
}

it('retires skill and industry projections when a different employee is denied', async () => {
  const s = { ...openingScope };
  const colleague = '00000000-0000-4000-8000-000000000102';
  const { hub, controller, document } = createTestQueryHub(s);
  const cache = new VocationalPanelCache({ queryHub: hub });
  const response = await openingCatalog(true).json();
  const membership = {
    id: '00000000-0000-4000-8000-000000000103',
    instanceId: colleague,
    workspaceId: '00000000-0000-4000-8000-000000000104',
    enabled: true,
    epoch: 1,
    label: 'Colleague',
  };
  s.workspaceId = membership.workspaceId;
  const catalogFetch = () =>
    Response.json({
      ...response,
      official: [
        {
          id: '00000000-0000-4000-8000-000000000105',
          name: 'scope-test',
          title: 'Scope test',
          shortDescription: 'An enabled skill',
          details: {
            whatItDoes: 'Test content',
            howToUse: ['One', 'Two', 'Three'],
            exampleTasks: ['One', 'Two', 'Three'],
          },
          tier: 'builtin',
          version: '1.0.0',
          category: 'Test',
          tags: ['Scope'],
          state: 'builtin',
          revision: 0,
          enabledEmployeeIds: [s.employeeInstanceId, colleague],
        },
      ],
    });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => catalogFetch()),
  );
  const packs = sciencePackPayload(s, [s.employeeInstanceId, colleague]).packs;
  try {
    const catalog = await cache.loadCatalog(s, signal);
    expect(catalog.official[0]?.enabledEmployeeIds).toContain(colleague);
    await cache.loadIndustryPacks(s, signal, async () => packs);
    const alternateThread = { ...s, threadId: 'pending-thread' };
    const opened = Promise.withResolvers<void>();
    const old = Promise.withResolvers<VocationalCatalog>();
    const pending = cache.loadCatalog(alternateThread, signal, () => {
      opened.resolve();
      return old.promise;
    });
    await opened.promise;
    const discarded = expect(pending).rejects.toMatchObject({
      name: 'AbortError',
    });
    document.denyScope('employee', {
      workspaceId: s.workspaceId,
      employeeInstanceId: colleague,
    });
    expect(cache.blocked(s)).toBe(false);
    expect(cache.get(s, 'skills')).toBeUndefined();
    expect(cache.get(s, 'industry-packs')).toBeUndefined();
    old.resolve(catalog);
    await discarded;
    expect(cache.get(alternateThread, 'skills')).toBeUndefined();
    expect(
      (await cache.loadCatalog(s, signal)).official[0]?.enabledEmployeeIds,
    ).toEqual([s.employeeInstanceId]);
    expect(
      (
        await cache.loadIndustryPacks(s, signal, async () => packs)
      )[0]?.employees.map(({ instanceId }) => instanceId),
    ).toEqual([s.employeeInstanceId]);
  } finally {
    controller.abort();
  }
});

it.each([403, 404, 200])(
  'retires a retained vocational industry view after a separate read confirms absence (%s)',
  async (status) => {
    const s = {
      ...openingScope,
      organizationId: '00000000-0000-4000-8000-000000000201',
      workspaceId: '00000000-0000-4000-8000-000000000202',
      personId: '00000000-0000-4000-8000-000000000203',
    };
    const cache = new VocationalPanelCache({ freshMs: 300_000 });
    const payload = sciencePackPayload(s, [s.employeeInstanceId]);
    const stop = observeIndustryPackReads((context, packs) =>
      cache.observeIndustryPacks(context, packs),
    );
    const stopView = cache.subscribeIndustry(s, () => {});
    try {
      await cache.loadIndustryPacks(s, signal, async () => payload.packs);
      const revision = cache.industryRevision(s);
      expect(cache.hasFresh(s, 'industry-packs')).toBe(true);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ ...payload, packs: [] }, { status })),
      );
      const observed = readScopedIndustryPacks(s, signal, {
        bypassCache: true,
      });
      if (status === 200)
        await expect(observed).resolves.toHaveProperty('packs', []);
      else await expect(observed).rejects.toMatchObject({ status });
      expect(cache.get(s, 'industry-packs')).toBeUndefined();
      expect(cache.industryRevision(s)).toBeGreaterThan(revision);
    } finally {
      stopView();
      stop();
    }
  },
);

it.each([
  { volumeHealth: 'degraded_missing_disk' as const },
  { releaseDigest: `sha256:${'b'.repeat(64)}` },
])(
  'retires retained industry packs when external metadata changes (%j)',
  async (change) => {
    const cache = new VocationalPanelCache();
    const packs = sciencePackPayload(openingScope, [
      openingScope.employeeInstanceId,
    ]).packs;
    await cache.loadIndustryPacks(openingScope, signal, async () => packs);
    cache.observeIndustryPacks(
      openingScope,
      packs.map((pack) => ({ ...pack, ...change })),
    );
    expect(cache.getIndustryPacks(openingScope)).toBeUndefined();
  },
);

it('keeps an authenticated vocational read when the mention scope changes', async () => {
  const s = {
    ...openingScope,
    organizationId: '00000000-0000-4000-8000-000000000201',
    workspaceId: '00000000-0000-4000-8000-000000000202',
    personId: '00000000-0000-4000-8000-000000000203',
  };
  const payload = sciencePackPayload(s, [s.employeeInstanceId]);
  const pending = Promise.withResolvers<Response>();
  const fetcher = vi.fn(() => pending.promise);
  vi.stubGlobal('fetch', fetcher);
  const read = readVocationalIndustryPacks(s, signal);
  expect(fetcher).toHaveBeenCalledOnce();
  switchIndustryPackScope(null);
  pending.resolve(Response.json(payload));
  await expect(read).resolves.toEqual(payload.packs);
});

it('evicts a withdrawn mention mirror while another employee is still prefetching', async () => {
  const first = {
    ...openingScope,
    organizationId: '00000000-0000-4000-8000-000000000201',
    workspaceId: '00000000-0000-4000-8000-000000000202',
    personId: '00000000-0000-4000-8000-000000000203',
  };
  const second = {
    ...first,
    employeeInstanceId: '00000000-0000-4000-8000-000000000204',
  };
  const { hub, controller } = createTestQueryHub(first);
  const stop = bindSciencePackQueryHub(hub);
  const payload = sciencePackPayload(first, [
    first.employeeInstanceId,
    second.employeeInstanceId,
  ]);
  const current = payload.packs.map((pack) => ({
    ...pack,
    employees: pack.employees.map((employee) =>
      employee.instanceId === first.employeeInstanceId
        ? { ...employee, enabled: false, optedOut: true, bindingRevision: 2 }
        : employee,
    ),
  }));
  const late = Promise.withResolvers<Response>();
  vi.stubGlobal(
    'fetch',
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(payload))
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(Response.json({ ...payload, packs: current })),
  );
  try {
    await readScopedIndustryPacks(first, signal);
    const queryScope = hub.openWorkspaceScope(
      first.workspaceId,
      'industry-packs',
    );
    expect(queryScope?.getData('industry-packs')).toMatchObject({
      scope: sciencePackScopeKey(first),
    });
    const prefetch = readScopedIndustryPacks(second, signal);
    const discarded = expect(prefetch).rejects.toMatchObject({
      name: 'AbortError',
    });
    await expect(readVocationalIndustryPacks(second, signal)).resolves.toEqual(
      current,
    );
    expect(queryScope?.getData('industry-packs')).toBeUndefined();
    switchIndustryPackScope(sciencePackScopeKey(first));
    expect(peekCachedIndustryPacks(first, true)).toBeUndefined();
    late.resolve(Response.json(payload));
    await discarded;
  } finally {
    late.resolve(Response.json(payload));
    stop();
    controller.abort();
  }
});

it('keeps the later employee revocation when an earlier enable receipt is released', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const s = {
    ...openingScope,
    organizationId: '00000000-0000-4000-8000-000000000201',
    workspaceId: '00000000-0000-4000-8000-000000000202',
    personId: '00000000-0000-4000-8000-000000000203',
  };
  const colleague = '00000000-0000-4000-8000-000000000204';
  const { packs, ...identity } = sciencePackPayload(s, [
    s.employeeInstanceId,
    colleague,
  ]);
  const pack = packs[0]!;
  const enabled = { ...pack.employees[0]!, bindingRevision: 2 };
  const revoked = {
    ...enabled,
    enabled: false,
    optedOut: true,
    bindingRevision: 3,
  };
  const receipt = {
    ...identity,
    packId: pack.packId,
    revision: pack.revision,
    employees: [enabled, pack.employees[1]!],
  };
  const late = Promise.withResolvers<Response>();
  vi.stubGlobal(
    'fetch',
    vi.fn(() => late.promise),
  );
  const cache = new VocationalPanelCache();
  await cache.loadIndustryPacks(s, signal, async () => packs);
  const viewRevision = cache.industryRevision(s);
  const written = updateMeIndustryPackEmployees(
    s,
    pack.packId,
    { employeeIds: [s.employeeInstanceId], enabled: true },
    signal,
    {
      source: cache,
      apply: (result) =>
        cache.confirmIndustryEmployees(s, viewRevision, result),
    },
  );
  vi.setSystemTime(Date.now() + cache.freshMs + 1);
  await cache.loadIndustryPacks(s, signal, async () => [
    { ...pack, employees: [revoked] },
  ]);
  expect(cache.industryRevision(s)).toBe(viewRevision);
  late.resolve(Response.json(receipt));
  await written;
  expect(cache.getIndustryPacks(s)?.[0]?.employees).toEqual([revoked]);
});

it('publishes the committed industry receipt in the source thread while evicting older siblings', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const win = new EventTarget();
  vi.stubGlobal('window', win);
  const home = {
    ...openingScope,
    organizationId: '00000000-0000-4000-8000-000000000201',
    workspaceId: '00000000-0000-4000-8000-000000000202',
    personId: '00000000-0000-4000-8000-000000000203',
  };
  const other = { ...home, threadId: 'other-thread' };
  const cache = new VocationalPanelCache();
  const { packs, ...identity } = sciencePackPayload(home, [
    home.employeeInstanceId,
  ]);
  const prior = packs[0]!;
  const receipt = {
    ...identity,
    packId: prior.packId,
    revision: prior.revision,
    employees: prior.employees.map((employee) => ({
      ...employee,
      enabled: false,
      optedOut: true,
      bindingRevision: 2,
    })),
  };
  const reader = async () => packs;
  const pending = Promise.withResolvers<typeof packs>();
  const snapshots: (boolean | undefined)[] = [];
  const stopView = cache.subscribeIndustry(home, () => {
    snapshots.push(cache.getIndustryPacks(home)?.[0]?.employees[0]?.enabled);
  });
  const stop = subscribeIndustryPackChanges((source) => {
    if (source !== cache) cache.invalidate('industry-packs');
  });
  try {
    await cache.loadIndustryPacks(home, signal, reader);
    await cache.loadIndustryPacks(other, signal, reader);
    vi.setSystemTime(Date.now() + cache.freshMs + 1);
    const started = Promise.withResolvers<void>();
    const staleRead = cache.loadIndustryPacks(other, signal, () => {
      started.resolve();
      return pending.promise;
    });
    const discarded = expect(staleRead).rejects.toMatchObject({
      name: 'AbortError',
    });
    await started.promise;
    snapshots.length = 0;
    const revision = cache.industryRevision(home);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(receipt)),
    );
    await updateMeIndustryPackEmployees(
      home,
      receipt.packId,
      { employeeIds: [home.employeeInstanceId], enabled: false },
      signal,
      {
        source: cache,
        apply: (value) => cache.confirmIndustryEmployees(home, revision, value),
      },
    );
    expect(snapshots).toEqual([false]);
    expect(cache.getIndustryPacks(other)).toBeUndefined();
    expect(cache.hasFresh(home, 'industry-packs')).toBe(false);
    pending.resolve(packs);
    await discarded;
    expect(cache.getIndustryPacks(other)).toBeUndefined();

    await expect(
      cache.loadIndustryPacks(home, signal, async () => {
        throw new DOMException('Another read saw the opt-out', 'AbortError');
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(cache.getIndustryPacks(home)?.[0]?.employees).toEqual(
      receipt.employees,
    );
    const checked = vi.fn(async () => [
      { ...prior, employees: receipt.employees },
    ]);
    await cache.loadIndustryPacks(home, signal, checked);
    expect(checked).toHaveBeenCalledOnce();
    expect(snapshots).toEqual([false, false]);
    win.dispatchEvent(
      new CustomEvent(industryPackChangedEvent, { detail: { source: cache } }),
    );
    expect(cache.getIndustryPacks(home)).toBeUndefined();
    expect(cache.confirmIndustryEmployees(home, revision, receipt)).toBe(false);
  } finally {
    pending.resolve(packs);
    stopView();
    stop();
  }
});

it.each(['fresh', 'in flight'])(
  'retires the first thread (%s) when the second thread confirms industry withdrawal',
  async (firstRead) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = {
      ...openingScope,
      organizationId: '00000000-0000-4000-8000-000000000201',
      workspaceId: '00000000-0000-4000-8000-000000000202',
      personId: '00000000-0000-4000-8000-000000000203',
      threadId: 'first-thread',
    };
    const second = { ...first, threadId: 'second-thread' };
    const otherWorkspace = {
      ...first,
      workspaceId: '00000000-0000-4000-8000-000000000204',
    };
    const { hub, controller } = createTestQueryHub(first);
    const cache = new VocationalPanelCache({ queryHub: hub });
    const payload = sciencePackPayload(first, [first.employeeInstanceId]);
    const opened = Promise.withResolvers<AbortSignal>();
    const late = Promise.withResolvers<typeof payload.packs>();
    const stopFirst = cache.subscribeIndustry(first, () => {});
    const stopSecond = cache.subscribeIndustry(second, () => {});
    const reader = vi.fn((active: AbortSignal) =>
      readVocationalIndustryPacks(second, active),
    );
    const fetcher = vi.fn(async () => Response.json({ ...payload, packs: [] }));
    vi.stubGlobal('fetch', fetcher);
    try {
      await cache.loadIndustryPacks(first, signal, async () => payload.packs);
      await cache.loadIndustryPacks(
        otherWorkspace,
        signal,
        async () => payload.packs,
      );
      let discarded: Promise<void> | undefined;
      let slowSignal: AbortSignal | undefined;
      if (firstRead === 'in flight') {
        vi.setSystemTime(Date.now() + cache.freshMs + 1);
        const pending = cache.loadIndustryPacks(first, signal, (active) => {
          opened.resolve(active);
          return late.promise;
        });
        discarded = expect(pending).rejects.toMatchObject({
          name: 'AbortError',
        });
        slowSignal = await opened.promise;
      } else {
        expect(cache.hasFresh(first, 'industry-packs')).toBe(true);
      }
      expect(cache.get(first, 'industry-packs')).toEqual(payload.packs);
      const firstRevision = cache.industryRevision(first);
      const secondRefresh = cache.industryRefreshRevision(second);

      await expect(
        cache.loadIndustryPacks(second, signal, reader),
      ).resolves.toEqual([]);
      if (slowSignal) expect(slowSignal.aborted).toBe(true);
      expect(cache.industryRevision(first)).toBeGreaterThan(firstRevision);
      expect(cache.get(first, 'industry-packs')).toBeUndefined();
      expect(cache.industryRefreshRevision(second)).toBe(secondRefresh);
      expect(cache.get(second, 'industry-packs')).toEqual([]);
      expect(cache.get(otherWorkspace, 'industry-packs')).toEqual(
        payload.packs,
      );

      late.resolve(payload.packs);
      await discarded;
      expect(cache.get(first, 'industry-packs')).toBeUndefined();
      await expect(
        cache.loadIndustryPacks(second, signal, reader),
      ).resolves.toEqual([]);
      expect(fetcher).toHaveBeenCalledOnce();
    } finally {
      late.resolve(payload.packs);
      stopFirst();
      stopSecond();
      controller.abort();
    }
  },
);

it.each(['withdrawal response', 'earlier cache write'])(
  'retires the mounted industry projection when %s evicts it at capacity',
  async (eviction) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = { ...openingScope, threadId: 'first-thread' };
    const second = { ...openingScope, threadId: 'second-thread' };
    const { hub, controller } = createTestQueryHub(first);
    const cache = new VocationalPanelCache({ queryHub: hub });
    const packs = sciencePackPayload(first, [first.employeeInstanceId]).packs;
    const opened = Promise.withResolvers<void>();
    const withdrawal = Promise.withResolvers<readonly []>();
    let stopFirst: (() => void) | undefined;
    try {
      const mountedPacks = await cache.loadIndustryPacks(
        first,
        signal,
        async () => packs,
      );
      for (let index = 0; index < 47; index++) {
        await cache.load(
          { ...first, threadId: 'filler-' + index },
          'skills',
          signal,
          async () => index,
        );
      }
      const confirmation = cache.loadIndustryPacks(second, signal, () => {
        opened.resolve();
        return withdrawal.promise;
      });
      await opened.promise;
      const seen: boolean[] = [];
      stopFirst = cache.subscribeIndustry(first, () => {
        seen.push(cache.retainsIndustryPacks(first, mountedPacks));
      });
      expect(cache.hasFresh(first, 'industry-packs')).toBe(true);
      expect(cache.retainsIndustryPacks(first, mountedPacks)).toBe(true);
      const refresh = cache.industryRefreshRevision(first);
      const secondRefresh = cache.industryRefreshRevision(second);
      if (eviction === 'earlier cache write') {
        await cache.load(
          { ...first, threadId: 'more-skills' },
          'skills',
          signal,
          async () => 'unrelated data',
        );
        expect(cache.retainsIndustryPacks(first, mountedPacks)).toBe(false);
      }
      withdrawal.resolve([]);
      await expect(confirmation).resolves.toEqual([]);
      expect(cache.industryRefreshRevision(first)).toBeGreaterThan(refresh);
      expect(cache.retainsIndustryPacks(first, mountedPacks)).toBe(false);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen).not.toContain(true);
      expect(cache.get(first, 'industry-packs')).toBeUndefined();
      expect(cache.get(second, 'industry-packs')).toEqual([]);
      expect(cache.industryRefreshRevision(second)).toBe(secondRefresh);
    } finally {
      stopFirst?.();
      withdrawal.resolve([]);
      controller.abort();
    }
  },
);

it('purges an industry 404 without triggering another automatic read', async () => {
  const cache = new VocationalPanelCache();
  const revision = cache.industryRevision(openingScope);
  const refresh = cache.industryRefreshRevision(openingScope);
  await expect(
    cache.loadIndustryPacks(openingScope, signal, async () => {
      throw new VocationalSkillRequestError(404);
    }),
  ).rejects.toMatchObject({ status: 404 });
  expect(cache.industryRevision(openingScope)).toBeGreaterThan(revision);
  expect(cache.industryRefreshRevision(openingScope)).toBe(refresh);
  expect(cache.get(openingScope, 'industry-packs')).toBeUndefined();
});

it('shares 5-minute freshMs reuse with live readOnly invalidation and cross-module 403 eviction across VocationalPanelCache and science-pack HTTP (CARBON-REVIEW Mandatory Test #2)', async () => {
  const orgId = '00000000-0000-4000-8000-000000000101';
  const wsId = '00000000-0000-4000-8000-000000000102';
  const personId = '00000000-0000-4000-8000-000000000103';
  const empId = '00000000-0000-4000-8000-000000000104';
  const loginSessionId = '00000000-0000-4000-8000-000000000105';
  const s = {
    organizationId: orgId,
    workspaceId: wsId,
    personId,
    employeeInstanceId: empId,
    loginSessionId,
    threadId: 'thread-1',
  };
  const win = new EventTarget();
  vi.stubGlobal('window', win);
  const { hub, document, controller } = createTestQueryHub({
    organizationId: orgId,
    personId,
    loginSessionId,
  });
  const unbind = bindSciencePackQueryHub(hub);
  try {
    const cache = new VocationalPanelCache({
      queryHub: hub,
      freshMs: 5 * 60_000,
    });
    const skillsRead = vi.fn(async () => ['cached-skill']);
    expect(await cache.load(s, 'skills', signal, skillsRead)).toEqual([
      'cached-skill',
    ]);
    // Within 5 minutes, reuse cached catalog with 0 extra fetches.
    expect(await cache.load(s, 'skills', signal, skillsRead)).toEqual([
      'cached-skill',
    ]);
    expect(skillsRead).toHaveBeenCalledTimes(1);

    // Live privilege downgrade to readOnly calls cache.invalidate() -> evicts immediately.
    cache.invalidate();
    expect(cache.get(s, 'skills')).toBeUndefined();
    expect(await cache.load(s, 'skills', signal, skillsRead)).toEqual([
      'cached-skill',
    ]);
    expect(skillsRead).toHaveBeenCalledTimes(2);

    // Warm science-pack cache on the same QueryHub.
    const fetchMock = vi.fn(async () =>
      Response.json(sciencePackPayload(s, [empId])),
    );
    vi.stubGlobal('fetch', fetchMock);
    const packs = await readScopedIndustryPacks(s, signal);
    expect(packs.packs[0]?.employees.map((e) => e.instanceId)).toEqual([empId]);
    expect(peekCachedIndustryPacks(s)).toBeDefined();

    // External allrice:industry-pack-changed event evicts science-pack cache immediately.
    win.dispatchEvent(new Event(industryPackChangedEvent));
    expect(peekCachedIndustryPacks(s)).toBeUndefined();
    await readScopedIndustryPacks(s, signal);
    expect(peekCachedIndustryPacks(s)).toBeDefined();

    // Cross-module 403 workspace denial in VocationalPanelCache immediately denies
    // QueryDocument and evicts science-pack cache at 0ms.
    cache.readFailed(
      s,
      'skills',
      new VocationalSkillRequestError(403, 'workspace'),
    );
    expect(cache.blocked(s)).toBe(true);
    expect(document.isDenied({ workspaceId: wsId })).toBe(true);
    expect(cache.get(s, 'skills')).toBeUndefined();
    expect(peekCachedIndustryPacks(s)).toBeUndefined();

    // Reverse direction: science-pack 403 workspace denial immediately blocks VocationalPanelCache.
    const second = createTestQueryHub({
      organizationId: orgId,
      personId,
      loginSessionId,
    });
    const unbindSecond = bindSciencePackQueryHub(second.hub);
    try {
      const cache2 = new VocationalPanelCache({
        queryHub: second.hub,
        freshMs: 5 * 60_000,
      });
      await cache2.load(s, 'skills', signal, async () => [
        'visible-before-403',
      ]);
      expect(cache2.get(s, 'skills')).toEqual(['visible-before-403']);
      vi.stubGlobal(
        'fetch',
        async () =>
          new Response(null, {
            status: 403,
            headers: { 'x-allrice-panel-access-loss': 'workspace' },
          }),
      );
      await expect(
        readScopedIndustryPacks(s, signal, { bypassCache: true }),
      ).rejects.toMatchObject({ status: 403, panelAccessLoss: 'workspace' });
      expect(second.document.isDenied({ workspaceId: wsId })).toBe(true);
      expect(cache2.blocked(s)).toBe(true);
      expect(cache2.get(s, 'skills')).toBeUndefined();
    } finally {
      unbindSecond();
      second.controller.abort();
    }
  } finally {
    unbind();
    controller.abort();
  }
});

it('drops a slow pre-write industry-pack GET when an intervening write bumps writeEpoch (CARBON-REVIEW Mandatory Test #3)', async () => {
  const orgId = '00000000-0000-4000-8000-000000000201';
  const wsId = '00000000-0000-4000-8000-000000000202';
  const personId = '00000000-0000-4000-8000-000000000203';
  const empId = '00000000-0000-4000-8000-000000000204';
  const s = {
    organizationId: orgId,
    workspaceId: wsId,
    personId,
    employeeInstanceId: empId,
    loginSessionId: '00000000-0000-4000-8000-000000000205',
  };
  vi.stubGlobal('window', new EventTarget());
  invalidateIndustryPackCache();

  const slowRead = Promise.withResolvers<Response>();
  const readStarted = Promise.withResolvers<void>();
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      return Response.json({
        organizationId: orgId,
        workspaceId: wsId,
        viewerId: personId,
        packId: MATERIALS_SCIENCE_PACK_ID,
        revision: 2,
        employees: [
          {
            instanceId: empId,
            enabled: false,
            optedOut: true,
            bindingRevision: 2,
            revokedAt: '2026-12-12T00:00:00.000Z',
          },
        ],
      });
    }
    readStarted.resolve();
    return slowRead.promise;
  });

  // Start slow GET R1 (returns pre-write enabled=[empId]).
  const r1 = readScopedIndustryPacks(s, signal);
  await readStarted.promise;

  // Execute write W1 before R1 returns -> bumps writeEpoch & invalidates.
  const writeResult = await updateMeIndustryPackEmployees(
    s,
    MATERIALS_SCIENCE_PACK_ID,
    { employeeIds: [empId], enabled: false },
    signal,
  );
  expect(writeResult.employees[0]?.enabled).toBe(false);

  // Release stale R1 -> must be rejected as superseded and NEVER repopulate cache.
  slowRead.resolve(Response.json(sciencePackPayload(s, [empId])));
  await expect(r1).rejects.toMatchObject({ name: 'AbortError' });
  expect(peekCachedIndustryPacks(s)).toBeUndefined();
});

it('propagates scope-level denial to QueryDocument, notifies empty caches on external denial, and keeps hasReads/get TTL in lockstep (P1-3)', async () => {
  vi.useFakeTimers();
  const orgId = '00000000-0000-4000-8000-000000000301';
  const wsId = '00000000-0000-4000-8000-000000000302';
  const personId = '00000000-0000-4000-8000-000000000303';
  const empId = '00000000-0000-4000-8000-000000000304';
  const s = {
    organizationId: orgId,
    workspaceId: wsId,
    personId,
    employeeInstanceId: empId,
    loginSessionId: '00000000-0000-4000-8000-000000000305',
  };
  const {
    hub: queryHub,
    document,
    controller,
  } = createTestQueryHub({
    organizationId: orgId,
    personId,
    loginSessionId: s.loginSessionId,
  });
  const emptyCache = new VocationalPanelCache({ queryHub });
  const listener = vi.fn();
  emptyCache.subscribe(listener);
  try {
    // 1. External employee denial notifies listeners even when #entries is empty.
    const revBefore = emptyCache.revision();
    document.denyScope('employee', {
      workspaceId: wsId,
      employeeInstanceId: empId,
    });
    expect(emptyCache.revision()).toBeGreaterThan(revBefore);
    expect(listener).toHaveBeenCalled();
    expect(emptyCache.blocked(s)).toBe(true);
    document.clearDenied({ workspaceId: wsId, employeeInstanceId: empId });

    // 2. Scope-level denial from VocationalPanelCache aborts the QueryDocument vocational scope.
    const cache = new VocationalPanelCache({
      queryHub,
      freshMs: 5 * 60_000,
      lifetimeMs: 10 * 60_000,
    });
    await cache.load(s, 'skills', signal, async () => ['skill-1']);
    const vocationalScope = queryHub.peekEmployeeScope(
      wsId,
      empId,
      'vocational',
    );
    expect(vocationalScope?.signal.aborted).toBe(false);
    expect(cache.hasReads(s)).toBe(true);

    // 3. TTL expiry keeps hasReads() and get() in lockstep (no HEAD gate bypass).
    vi.advanceTimersByTime(10 * 60_000 + 1);
    expect(cache.hasReads(s)).toBe(false);
    expect(cache.get(s, 'skills')).toBeUndefined();

    // Re-load and test scope-level 403 denial propagating into QueryDocument.
    await cache.load(s, 'skills', signal, async () => ['skill-2']);
    const liveScope = queryHub.peekEmployeeScope(wsId, empId, 'vocational');
    expect(liveScope?.signal.aborted).toBe(false);
    cache.readFailed(
      s,
      'skills',
      Object.assign(Error('Forbidden'), { status: 403 }),
    );
    expect(liveScope?.signal.aborted).toBe(true);
    expect(
      document.isDenied({
        workspaceId: wsId,
        employeeInstanceId: empId,
        moduleId: 'vocational',
      }),
    ).toBe(true);
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});
