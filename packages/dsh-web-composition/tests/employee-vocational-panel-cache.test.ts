import { afterEach, expect, it, vi } from 'vitest';
import {
  MATERIALS_SCIENCE_PACK_ID,
  materialsSciencePackRelease,
} from '@allrice/contracts';
import {
  createWorkbenchQueryDocument,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import type { EmployeeWorkbenchQueryHub } from '../src/employee-account-workbench';
import {
  bindSciencePackQueryHub,
  industryPackChangedEvent,
  invalidateIndustryPackCache,
  peekCachedIndustryPacks,
  readScopedIndustryPacks,
  switchIndustryPackScope,
  updateMeIndustryPackEmployees,
} from '../src/employee-science-pack-http';
import {
  VocationalPanelCache,
  panelReadRetryable,
} from '../src/employee-vocational-panel-cache';
import { VocationalSkillRequestError } from '../src/employee-vocational-skills-http';

const scope = {
  organizationId: 'organization',
  personId: 'person',
  loginSessionId: 'login',
  workspaceId: 'workspace',
  employeeInstanceId: 'employee',
  threadId: 'thread',
};
const signal = new AbortController().signal;

it('retains only projections for the exact login, tenant, workspace, employee, thread and category', async () => {
  const cache = new VocationalPanelCache();
  await cache.load(scope, 'skills', signal, async () => ['skill']);
  expect(cache.get(scope, 'skills')).toEqual(['skill']);
  expect(cache.get(scope, 'workflows')).toBeUndefined();
  for (const field of Object.keys(scope))
    expect(
      cache.get({ ...scope, [field]: 'different' }, 'skills'),
    ).toBeUndefined();
  cache.reset();
  expect(cache.get(scope, 'skills')).toBeUndefined();
});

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

it('coalesces detail requests for the same pin without caching private body text', async () => {
  const cache = new VocationalPanelCache();
  const read = vi.fn(async () => 'private detail');
  const detail = { detail: 'exact workflow pin' };
  await Promise.all([
    cache.load(scope, 'workflows', signal, read, detail),
    cache.load(scope, 'workflows', signal, read, detail),
  ]);
  expect(read).toHaveBeenCalledOnce();
  expect(cache.get(scope, 'workflows')).toBeUndefined();
  await cache.load(scope, 'workflows', signal, read, detail);
  expect(read).toHaveBeenCalledTimes(2);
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

it('purges a denied workflow without carrying its private list on a late GET', async () => {
  const cache = new VocationalPanelCache();
  await cache.load(scope, 'skills', signal, async () => ['allowed skills']);
  await cache.load(scope, 'workflows', signal, async () => [
    'private workflow',
  ]);
  const prior = Promise.withResolvers<string[]>();
  const load = cache.load(scope, 'workflows', signal, () => prior.promise, {
    revalidate: true,
  });
  const forbidden = new VocationalSkillRequestError(403);
  cache.readFailed(scope, 'workflows', forbidden);
  prior.resolve(['stale workflow']);
  await expect(load).rejects.toMatchObject({ name: 'AbortError' });
  expect(cache.get(scope, 'workflows')).toBeUndefined();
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
  cache.readFailed(scope, 'workflows', forbidden);
  expect(cache.get(scope, 'skills')).toBeUndefined();
  expect(cache.get(colleague, 'subagent')).toBeUndefined();
  expect(cache.blocked(colleague)).toBe(true);
  expect(panelReadRetryable(forbidden)).toBe(false);
});

it('evicts a withdrawn workflow across the employee threads without cancelling an authority reply', async () => {
  const cache = new VocationalPanelCache();
  const otherThread = { ...scope, threadId: 'other-thread' };
  const colleague = { ...scope, employeeInstanceId: 'colleague' };
  await cache.load(scope, 'workflows', signal, async () => ['withdrawn']);
  await cache.load(otherThread, 'workflows', signal, async () => ['withdrawn']);
  await cache.load(colleague, 'workflows', signal, async () => ['current']);
  const held = Promise.withResolvers<string[]>();
  const revalidate = cache.load(
    scope,
    'workflows',
    signal,
    () => held.promise,
    {
      revalidate: true,
    },
  );
  cache.forgetEmployeeResource(otherThread, 'workflows');
  expect(cache.get(scope, 'workflows')).toBeUndefined();
  expect(cache.get(otherThread, 'workflows')).toBeUndefined();
  expect(cache.get(colleague, 'workflows')).toEqual(['current']);
  const denied = new VocationalSkillRequestError(403, 'workspace');
  held.reject(denied);
  await expect(revalidate).rejects.toBe(denied);
  expect(cache.get(colleague, 'workflows')).toBeUndefined();
});

it('discards an older successful list after another thread withdraws its detail', async () => {
  const cache = new VocationalPanelCache();
  const earlier = Promise.withResolvers<string[]>();
  const oldRead = cache.load(scope, 'workflows', signal, () => earlier.promise);
  cache.forgetEmployeeResource({ ...scope, threadId: 'next' }, 'workflows');
  const current = cache.load(scope, 'workflows', signal, async () => [
    'current',
  ]);
  await expect(current).resolves.toEqual(['current']);
  earlier.resolve(['withdrawn']);
  await expect(oldRead).rejects.toMatchObject({ name: 'AbortError' });
  expect(cache.get(scope, 'workflows')).toEqual(['current']);
});

it('discards the same workflow detail across threads when another reader sees 404', async () => {
  const cache = new VocationalPanelCache();
  const otherThread = { ...scope, threadId: 'other-thread' };
  const detail = { detail: 'exact workflow pin' };
  const held = Promise.withResolvers<string>();
  const inFlight = cache.load(
    scope,
    'workflows',
    signal,
    () => held.promise,
    detail,
  );
  const discarded = expect(inFlight).rejects.toMatchObject({
    name: 'AbortError',
  });
  const notFound = new VocationalSkillRequestError(404);
  await expect(
    cache.load(
      otherThread,
      'workflows',
      signal,
      async () => {
        throw notFound;
      },
      detail,
    ),
  ).rejects.toBe(notFound);
  held.resolve('withdrawn private body');
  await discarded;
  const read = vi.fn(async () => 'current body');
  await expect(
    cache.load(scope, 'workflows', signal, read, detail),
  ).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(read).not.toHaveBeenCalled();
  await expect(
    cache.load(scope, 'workflows', signal, read, { detail: 'unrelated pin' }),
  ).resolves.toBe('current body');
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
