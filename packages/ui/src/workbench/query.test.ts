import { act, createElement, Fragment, StrictMode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  onlineManager,
  QueryClient,
  QueryObserver,
  InfiniteQueryObserver,
} from '@tanstack/react-query';
import {
  createDeniedWorkbenchQueryScope,
  createWorkbenchQueryDocument,
  useLocalWorkbenchQueryScope,
  useWorkbenchInfiniteQuery,
  useWorkbenchQuery,
  workbenchQueryKey,
} from './query';

const identity = {
  documentGeneration: 'document-1',
  organizationId: 'tenant-1',
  personId: 'person-1',
};
const address = {
  workspaceId: 'workspace-1',
  employeeInstanceId: 'employee-1',
  rootId: 'root-1',
  moduleId: 'brand-media',
  moduleRevision: 1,
};
const readFor = (value: string) => ({
  resource: 'draft-list',
  staleTime: Infinity,
  read: async () => value,
});

function deferredRead() {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe('workbench query authority', () => {
  it('keys every authorized identity dimension and denies invalid inputs', () => {
    const key = workbenchQueryKey(
      identity,
      address,
      'draft-list',
      'January',
      2,
    );
    for (const field of Object.keys(identity) as (keyof typeof identity)[])
      expect(
        workbenchQueryKey(
          { ...identity, [field]: 'different' },
          address,
          'draft-list',
          'January',
          2,
        ),
      ).not.toEqual(key);
    for (const field of Object.keys(address) as (keyof typeof address)[])
      expect(
        workbenchQueryKey(
          identity,
          { ...address, [field]: field === 'moduleRevision' ? 2 : 'different' },
          'draft-list',
          'January',
          2,
        ),
      ).not.toEqual(key);
    expect(
      workbenchQueryKey(identity, address, 'draft-list', 'January', 3),
    ).not.toEqual(key);
    expect(() =>
      workbenchQueryKey(identity, { ...address, rootId: '' }, 'draft-list'),
    ).toThrow();
    expect(() =>
      workbenchQueryKey(
        identity,
        { ...address, moduleRevision: NaN },
        'draft-list',
      ),
    ).toThrow();
    expect(() =>
      workbenchQueryKey(identity, address, 'draft-list', Infinity),
    ).toThrow();
    expect(Object.isFrozen(key)).toBe(true);
  });

  it('shares reads within a document and keeps even identical keys in another document separate', async () => {
    const authority = new AbortController();
    const a = createWorkbenchQueryDocument(identity, authority.signal);
    const b = createWorkbenchQueryDocument(identity, authority.signal);
    try {
      const scope = a.openScope(address, authority.signal);
      const pending = deferredRead();
      const read = vi.fn(() => pending.promise);
      const request = { ...readFor('unused'), read };
      const reads = [
        scope.fetch(request),
        a.openScope(address, authority.signal).fetch(request),
      ];
      expect(read).toHaveBeenCalledTimes(1);
      const other = b.openScope(address, authority.signal);
      await expect(other.fetch(readFor('other'))).resolves.toBe('other');
      pending.resolve('first');
      await expect(Promise.all(reads)).resolves.toEqual(['first', 'first']);
      await expect(other.fetch(readFor('wrong'))).resolves.toBe('other');
    } finally {
      a.dispose();
      b.dispose();
    }
  });

  it('retires an old revision and discards a loader that ignores abort', async () => {
    const document = createWorkbenchQueryDocument(
      identity,
      new AbortController().signal,
    );
    const oldAuthority = new AbortController();
    const upcomingAuthority = new AbortController();
    const pending = deferredRead();
    let transport: AbortSignal | undefined;
    try {
      const old = document.openScope(address, oldAuthority.signal);
      const call = old.fetch({
        ...readFor('unused'),
        read(signal) {
          transport = signal;
          return pending.promise;
        },
      });
      const rejected = expect(call).rejects.toBeInstanceOf(Error);
      const updated = document.openScope(
        { ...address, moduleRevision: 2 },
        upcomingAuthority.signal,
      );
      expect(transport?.aborted).toBe(true);
      pending.resolve('stale');
      await rejected;
      await expect(updated.fetch(readFor('current'))).resolves.toBe('current');
      upcomingAuthority.abort();
      await expect(updated.fetch(readFor('discarded'))).rejects.toBeInstanceOf(
        Error,
      );
      expect(() => document.openScope(address, oldAuthority.signal)).toThrow(
        'Stale',
      );
    } finally {
      document.dispose();
    }
  });

  it('revokes the affected root and clears old document reads on account replacement', async () => {
    const login = new AbortController();
    const root = new AbortController();
    const old = createWorkbenchQueryDocument(identity, login.signal);
    const scope = old.openScope(address, root.signal);
    const peer = old.openScope(
      { ...address, rootId: 'another-root' },
      login.signal,
    );
    await scope.prefetch(readFor('old root'));
    await peer.prefetch(readFor('peer root'));
    root.abort();
    await expect(scope.fetch(readFor('not admitted'))).rejects.toBeInstanceOf(
      Error,
    );
    await expect(peer.fetch(readFor('another request'))).resolves.toBe(
      'peer root',
    );
    const replacement = old.openScope(address, login.signal);
    await expect(
      replacement.fetch(readFor('readmitted fresh data')),
    ).resolves.toBe('readmitted fresh data');
    login.abort();
    await expect(peer.fetch(readFor('not admitted'))).rejects.toBeInstanceOf(
      Error,
    );
    expect(() =>
      old.openScope(address, new AbortController().signal),
    ).toThrow();
  });

  it('preserves a newer admission that arrives during retirement notification', async () => {
    const login = new AbortController();
    const document = createWorkbenchQueryDocument(identity, login.signal);
    const old = document.openScope(address, login.signal);
    const final = { ...address, moduleRevision: 3 };
    old.signal.addEventListener('abort', () =>
      document.openScope(final, login.signal),
    );
    try {
      expect(() =>
        document.openScope({ ...address, moduleRevision: 2 }, login.signal),
      ).toThrow();
      await expect(
        document.openScope(final, login.signal).fetch(readFor('newest')),
      ).resolves.toBe('newest');
    } finally {
      document.dispose();
    }
  });

  it('reserves a newer revision before retiring the previous scope', async () => {
    const login = new AbortController();
    const document = createWorkbenchQueryDocument(identity, login.signal);
    const old = document.openScope(address, login.signal);
    const reopen = vi.fn();
    old.signal.addEventListener('abort', () => {
      try {
        document.openScope(address, new AbortController().signal);
      } catch (cause) {
        reopen(cause);
      }
    });
    try {
      const updated = document.openScope(
        { ...address, moduleRevision: 2 },
        login.signal,
      );
      expect(reopen).toHaveBeenCalledExactlyOnceWith(expect.any(RangeError));
      await expect(updated.fetch(readFor('current'))).resolves.toBe('current');
    } finally {
      document.dispose();
    }
  });

  it('cancels an in-flight first read before invalidating the same resource', async () => {
    const login = new AbortController();
    const document = createWorkbenchQueryDocument(identity, login.signal);
    try {
      const scope = document.openScope(address, login.signal);
      const pending = deferredRead();
      let transport: AbortSignal | undefined;
      const first = scope.fetch({
        ...readFor('unused'),
        read(signal) {
          transport = signal;
          return pending.promise;
        },
      });
      const rejected = expect(first).rejects.toBeInstanceOf(Error);
      await scope.invalidate('draft-list');
      expect(transport?.aborted).toBe(true);
      pending.resolve('pre-write data');
      await rejected;
      await expect(scope.fetch(readFor('post-write data'))).resolves.toBe(
        'post-write data',
      );
    } finally {
      document.dispose();
    }
  });

  it('does not let a settled reader commit into the resource after a write receipt', async () => {
    const document = createWorkbenchQueryDocument(
      identity,
      new AbortController().signal,
    );
    try {
      const scope = document.openScope(address, document.signal);
      const pending = deferredRead();
      const first = scope.fetch({
        ...readFor('unused'),
        read: () => pending.promise,
      });
      const rejected = expect(first).rejects.toBeInstanceOf(Error);
      pending.resolve('old');
      await Promise.resolve();
      await Promise.resolve();
      await scope.invalidate('draft-list');
      await rejected;
      const current = vi.fn(async () => 'new');
      await expect(
        scope.fetch({ ...readFor('unused'), read: current }),
      ).resolves.toBe('new');
      expect(current).toHaveBeenCalledOnce();
    } finally {
      document.dispose();
    }
  });

  it('rejects a cancelled refresh instead of returning the previously cached value', async () => {
    const document = createWorkbenchQueryDocument(
      identity,
      new AbortController().signal,
    );
    try {
      const scope = document.openScope(address, document.signal);
      await scope.fetch(readFor('pre-write'));
      const pending = deferredRead();
      const refresh = scope.fetch({
        resource: 'draft-list',
        staleTime: 0,
        read: () => pending.promise,
      });
      const rejected = expect(refresh).rejects.toBeInstanceOf(Error);
      await scope.invalidate('draft-list');
      pending.resolve('late');
      await rejected;
      await expect(scope.fetch(readFor('post-write'))).resolves.toBe(
        'post-write',
      );
    } finally {
      document.dispose();
    }
  });

  it('lets the admitted transport own readiness without an attached observer', async () => {
    const online = onlineManager.isOnline();
    onlineManager.setOnline(false);
    const document = createWorkbenchQueryDocument(
      identity,
      new AbortController().signal,
    );
    try {
      const scope = document.openScope(address, document.signal);
      await expect(scope.fetch(readFor('isolated transport'))).resolves.toBe(
        'isolated transport',
      );
    } finally {
      document.dispose();
      onlineManager.setOnline(online);
    }
  });

  it('releases unused resource registration when TanStack collects the cache entry', async () => {
    vi.useFakeTimers();
    const mounted = vi.spyOn(QueryClient.prototype, 'mount');
    const document = createWorkbenchQueryDocument(
      identity,
      new AbortController().signal,
    );
    try {
      const client = mounted.mock.contexts[0] as QueryClient;
      const defaults = client.getDefaultOptions();
      client.setDefaultOptions({
        ...defaults,
        queries: { ...defaults.queries, gcTime: 10 },
      });
      const scope = document.openScope(address, document.signal);
      const request = { ...readFor('first'), params: ['isolated-page'] };
      await scope.fetch(request);
      const cache = client.getQueryCache();
      const retired = cache.getAll()[0]!.queryKey;
      await vi.advanceTimersByTimeAsync(20);
      expect(cache.getAll()).toHaveLength(0);
      await scope.fetch(request);
      expect(cache.getAll()[0]!.queryKey).not.toEqual(retired);
    } finally {
      document.dispose();
      mounted.mockRestore();
      vi.useRealTimers();
    }
  });

  it('blocks a slow in-flight read from overwriting a newer optimistic setData via writeEpoch', async () => {
    const document = createWorkbenchQueryDocument(
      identity,
      new AbortController().signal,
    );
    try {
      const scope = document.openScope(address, document.signal);
      await scope.fetch({
        resource: 'favorite-list',
        staleTime: 60_000,
        read: async () => ({ starred: false, label: 'initial' }),
      });

      // Deterministic interleaving: hold slow read R1, apply optimistic write W1,
      // then release R1 with pre-write data even though R1 ignores AbortSignal.
      const slowRead = deferredRead();
      let readSignal: AbortSignal | undefined;
      const inFlight = scope.fetch({
        resource: 'favorite-list',
        staleTime: 0,
        read(signal) {
          readSignal = signal;
          return slowRead.promise.then(() => ({
            starred: false,
            label: 'stale-r1',
          }));
        },
      });
      const rejected = expect(inFlight).rejects.toBeInstanceOf(Error);

      const write = await scope.setData(
        'favorite-list',
        (previous?: { starred: boolean; label: string }) => ({
          starred: true,
          label: previous?.label ?? 'optimistic',
        }),
      );
      expect(readSignal?.aborted).toBe(true);
      expect(scope.getData('favorite-list')).toEqual({
        starred: true,
        label: 'initial',
      });

      // Release slow read R1 after W1 committed: writeEpoch must reject stale overwrite.
      slowRead.resolve('done');
      await rejected;
      expect(scope.getData('favorite-list')).toEqual({
        starred: true,
        label: 'initial',
      });

      // Simulating 500/409 failure rollback restores previous state cleanly.
      await write.rollback();
      expect(scope.getData('favorite-list')).toEqual({
        starred: false,
        label: 'initial',
      });

      // Stale rollback W1 after a newer write W2 must NOT clobber W2 (P2-1).
      const w1 = await scope.setData('favorite-list', {
        starred: true,
        label: 'w1',
      });
      expect(scope.getDataUpdatedAt('favorite-list')).toBeTypeOf('number');
      await scope.setData('favorite-list', {
        starred: false,
        label: 'w2-newer',
      });
      await w1.rollback();
      expect(scope.getData('favorite-list')).toEqual({
        starred: false,
        label: 'w2-newer',
      });
    } finally {
      document.dispose();
    }
  });

  it('denies module-scoped targets via denyScope(scope, { workspaceId, employeeInstanceId, moduleId }) without touching sibling modules', async () => {
    const document = createWorkbenchQueryDocument(
      identity,
      new AbortController().signal,
    );
    try {
      const vocational = document.openEmployeeScope(
        {
          workspaceId: address.workspaceId,
          employeeInstanceId: address.employeeInstanceId,
          moduleId: 'vocational',
        },
        document.signal,
      );
      const memory = document.openEmployeeScope(
        {
          workspaceId: address.workspaceId,
          employeeInstanceId: address.employeeInstanceId,
          moduleId: 'employee',
        },
        document.signal,
      );
      await vocational.setData('skills', ['s1']);
      await memory.setData('memory-list', ['m1']);

      document.denyScope('scope', {
        workspaceId: address.workspaceId,
        employeeInstanceId: address.employeeInstanceId,
        moduleId: 'vocational',
      });
      expect(vocational.signal.aborted).toBe(true);
      expect(vocational.getData('skills')).toBeUndefined();
      expect(vocational.getDataUpdatedAt('skills')).toBeUndefined();
      expect(
        document.isDenied({
          workspaceId: address.workspaceId,
          employeeInstanceId: address.employeeInstanceId,
          moduleId: 'vocational',
        }),
      ).toBe(true);
      expect(() =>
        document.openEmployeeScope(
          {
            workspaceId: address.workspaceId,
            employeeInstanceId: address.employeeInstanceId,
            moduleId: 'vocational',
          },
          document.signal,
        ),
      ).toThrow();
      // Sibling module scope remains healthy.
      expect(memory.signal.aborted).toBe(false);
      expect(memory.getData('memory-list')).toEqual(['m1']);
    } finally {
      document.dispose();
    }
  });

  it('keeps cached data visible during SWR revalidate while superseding older slow reads', async () => {
    const document = createWorkbenchQueryDocument(
      identity,
      new AbortController().signal,
    );
    try {
      const scope = document.openScope(address, document.signal);
      await scope.fetch({
        resource: 'memory-list',
        staleTime: 60_000,
        read: async () => 'v1',
      });
      expect(scope.getData('memory-list')).toBe('v1');

      const slow = deferredRead();
      const staleRead = scope.fetch({
        resource: 'memory-list',
        staleTime: 0,
        read: () => slow.promise,
      });
      const rejected = expect(staleRead).rejects.toBeInstanceOf(Error);

      await scope.revalidate('memory-list');
      // Soft SWR keeps v1 visible instead of wiping to undefined.
      expect(scope.getData('memory-list')).toBe('v1');

      slow.resolve('stale-v0');
      await rejected;
      expect(scope.getData('memory-list')).toBe('v1');

      // Hard evict removes cached value immediately and rotates the key.
      await scope.evict('memory-list');
      expect(scope.getData('memory-list')).toBeUndefined();
    } finally {
      document.dispose();
    }
  });

  it('enforces sticky deniedScopes and 404 withdrawn tombstones across scopes', async () => {
    const authority = new AbortController();
    const document = createWorkbenchQueryDocument(identity, authority.signal);
    try {
      const empA = document.openEmployeeScope(
        {
          workspaceId: 'workspace-1',
          employeeInstanceId: 'employee-a',
          moduleId: 'vocational',
        },
        authority.signal,
      );
      const empB = document.openEmployeeScope(
        {
          workspaceId: 'workspace-1',
          employeeInstanceId: 'employee-b',
          moduleId: 'vocational',
        },
        authority.signal,
      );
      await empA.fetch(readFor('a-data'));
      await empB.fetch(readFor('b-data'));

      // 404 withdrawn tombstone tracking
      expect(document.isWithdrawn('workflows', 'wf-1')).toBe(false);
      document.markWithdrawn('workflows', 'wf-1');
      expect(document.isWithdrawn('workflows', 'wf-1')).toBe(true);
      document.clearWithdrawn('workflows');
      expect(document.isWithdrawn('workflows', 'wf-1')).toBe(false);

      // Employee-level denial only revokes empA, preserving empB
      document.denyScope('employee', {
        workspaceId: 'workspace-1',
        employeeInstanceId: 'employee-a',
      });
      expect(empA.signal.aborted).toBe(true);
      expect(empA.getData('draft-list')).toBeUndefined();
      expect(
        document.isDenied({
          workspaceId: 'workspace-1',
          employeeInstanceId: 'employee-a',
        }),
      ).toBe(true);
      expect(() =>
        document.openEmployeeScope(
          {
            workspaceId: 'workspace-1',
            employeeInstanceId: 'employee-a',
            moduleId: 'vocational',
          },
          authority.signal,
        ),
      ).toThrow();
      expect(empB.getData('draft-list')).toBe('b-data');

      // Workspace-level denial revokes remaining employee scopes in that workspace
      document.denyScope('workspace', { workspaceId: 'workspace-1' });
      expect(empB.signal.aborted).toBe(true);
      expect(document.isDenied({ workspaceId: 'workspace-1' })).toBe(true);

      // Authoritative recovery clears workspace denial
      document.clearDenied({ workspaceId: 'workspace-1' });
      expect(document.isDenied({ workspaceId: 'workspace-1' })).toBe(false);
      const reopened = document.openWorkspaceScope(
        { workspaceId: 'workspace-1', moduleId: 'vocational' },
        authority.signal,
      );
      await expect(reopened.fetch(readFor('recovered'))).resolves.toBe(
        'recovered',
      );

      // Login denial is terminal and aborts the entire document
      document.denyScope('login');
      expect(document.signal.aborted).toBe(true);
      expect(reopened.signal.aborted).toBe(true);
      expect(document.isDenied()).toBe(true);
    } finally {
      document.dispose();
    }
  });

  it('evicts oldest immutable preview entries beyond the bounded 16-entry LRU limit', async () => {
    const mounted = vi.spyOn(QueryClient.prototype, 'mount');
    const document = createWorkbenchQueryDocument(
      identity,
      new AbortController().signal,
    );
    try {
      const client = mounted.mock.contexts[0] as QueryClient;
      const scope = document.openWorkspaceScope(
        { workspaceId: 'workspace-1', moduleId: 'preview' },
        document.signal,
      );
      const lru = scope.createLru(16);

      for (let i = 1; i <= 20; i += 1) {
        await lru.fetch({
          resource: 'document-preview',
          params: [`rev-${i}`],
          staleTime: 5 * 60_000,
          read: async () => `content-${i}`,
        });
      }

      expect(lru.size()).toBe(16);
      expect(client.getQueryCache().getAll().length).toBeLessThanOrEqual(16);
      // Oldest 4 entries must be physically evicted from QueryClient.
      for (let i = 1; i <= 4; i += 1) {
        expect(scope.getData('document-preview', `rev-${i}`)).toBeUndefined();
      }
      // Newest 16 entries remain cached.
      for (let i = 5; i <= 20; i += 1) {
        expect(scope.getData('document-preview', `rev-${i}`)).toBe(
          `content-${i}`,
        );
      }

      // Touching rev-5 promotes it to MRU so rev-6 is evicted next.
      lru.touch('document-preview', 'rev-5');
      await lru.fetch({
        resource: 'document-preview',
        params: ['rev-21'],
        staleTime: 5 * 60_000,
        read: async () => 'content-21',
      });
      expect(lru.size()).toBe(16);
      expect(scope.getData('document-preview', 'rev-5')).toBe('content-5');
      expect(scope.getData('document-preview', 'rev-6')).toBeUndefined();
      expect(scope.getData('document-preview', 'rev-21')).toBe('content-21');

      expect(lru.has('document-preview', 'rev-21')).toBe(true);
      lru.delete('document-preview', 'rev-21');
      expect(lru.has('document-preview', 'rev-21')).toBe(false);
      expect(scope.getData('document-preview', 'rev-21')).toBeUndefined();
      expect(lru.size()).toBe(15);
    } finally {
      document.dispose();
      mounted.mockRestore();
    }
  });

  it('supports prefetchInfinite, cross-param setResourceData with atomic rollback, and revalidateResource', async () => {
    const document = createWorkbenchQueryDocument(
      identity,
      new AbortController().signal,
    );
    try {
      const scope = document.openWorkspaceScope(
        { workspaceId: 'workspace-1', moduleId: 'workbench-files' },
        document.signal,
      );
      type Page = {
        items: Array<{ id: string; favorite: boolean }>;
        nextCursor: string | null;
      };
      const allPage1: Page = {
        items: [{ id: 'obj-1', favorite: false }],
        nextCursor: 'c-2',
      };
      const favPage1: Page = { items: [], nextCursor: null };

      await scope.prefetchInfinite<Page, string | null>({
        resource: 'deliverables',
        params: ['all', '', 'updated_desc'],
        initialPageParam: null,
        getNextPageParam: (page) => page.nextCursor ?? undefined,
        staleTime: 30_000,
        read: async () => allPage1,
      });
      await scope.prefetchInfinite<Page, string | null>({
        resource: 'deliverables',
        params: ['favorite', '', 'updated_desc'],
        initialPageParam: null,
        getNextPageParam: (page) => page.nextCursor ?? undefined,
        staleTime: 30_000,
        read: async () => favPage1,
      });

      const batch = await scope.setResourceData<{
        pages: Page[];
        pageParams: Array<string | null>;
      }>('deliverables', (previous, params) => {
        const filter = params[0];
        if (filter === 'favorite') {
          return {
            ...previous,
            pages: [
              {
                items: [{ id: 'obj-1', favorite: true }],
                nextCursor: previous.pages[0]?.nextCursor ?? null,
              },
              ...previous.pages.slice(1),
            ],
          };
        }
        return {
          ...previous,
          pages: previous.pages.map((page) => ({
            ...page,
            items: page.items.map((item) =>
              item.id === 'obj-1' ? { ...item, favorite: true } : item,
            ),
          })),
        };
      });

      const allAfter = scope.getData<{ pages: Page[] }>(
        'deliverables',
        'all',
        '',
        'updated_desc',
      );
      const favAfter = scope.getData<{ pages: Page[] }>(
        'deliverables',
        'favorite',
        '',
        'updated_desc',
      );
      expect(allAfter?.pages[0]?.items[0]?.favorite).toBe(true);
      expect(favAfter?.pages[0]?.items).toEqual([
        { id: 'obj-1', favorite: true },
      ]);

      await batch.rollback();
      const allRolledBack = scope.getData<{ pages: Page[] }>(
        'deliverables',
        'all',
        '',
        'updated_desc',
      );
      const favRolledBack = scope.getData<{ pages: Page[] }>(
        'deliverables',
        'favorite',
        '',
        'updated_desc',
      );
      expect(allRolledBack?.pages[0]?.items[0]?.favorite).toBe(false);
      expect(favRolledBack?.pages[0]?.items).toEqual([]);

      await scope.revalidateResource('deliverables', { refetchType: 'active' });
      // Data remains visible (not evicted) until active refetch completes.
      expect(
        scope.getData('deliverables', 'all', '', 'updated_desc'),
      ).toBeDefined();

      scope.evictResource('deliverables');
      expect(
        scope.getData('deliverables', 'all', '', 'updated_desc'),
      ).toBeUndefined();
      expect(
        scope.getData('deliverables', 'favorite', '', 'updated_desc'),
      ).toBeUndefined();
    } finally {
      document.dispose();
    }
  });

  it('supports in-flight cancel, in-place clearData/clearResourceData, predicate eviction, and LRU deleteMatching', async () => {
    const mounted = vi.spyOn(QueryClient.prototype, 'mount');
    const document = createWorkbenchQueryDocument(
      identity,
      new AbortController().signal,
    );
    try {
      const client = mounted.mock.contexts[0] as QueryClient;
      const scope = document.openWorkspaceScope(
        { workspaceId: 'workspace-1', moduleId: 'preview-revocation' },
        document.signal,
      );
      const lru = scope.createLru(16);

      // Seed two previews for obj-1 and one for obj-2.
      await lru.fetch({
        resource: 'deliverable-preview',
        params: ['obj-1', 'a.md', 'workbench'],
        staleTime: 60_000,
        read: async () => 'p1-a',
      });
      await lru.fetch({
        resource: 'deliverable-preview',
        params: ['obj-1', 'a.md', 'files'],
        staleTime: 60_000,
        read: async () => 'p1-b',
      });
      await lru.fetch({
        resource: 'deliverable-preview',
        params: ['obj-2', 'b.md', 'workbench'],
        staleTime: 60_000,
        read: async () => 'p2',
      });

      // deleteMatching + predicate eviction remove all obj-1 previews while preserving obj-2.
      lru.deleteMatching(
        'deliverable-preview',
        (params) => params[0] === 'obj-1',
      );
      scope.evictResource('deliverable-preview', {
        predicate: (params) => params[0] === 'obj-1',
      });
      expect(
        scope.getData('deliverable-preview', 'obj-1', 'a.md', 'workbench'),
      ).toBeUndefined();
      expect(
        scope.getData('deliverable-preview', 'obj-1', 'a.md', 'files'),
      ).toBeUndefined();
      expect(
        scope.getData('deliverable-preview', 'obj-2', 'b.md', 'workbench'),
      ).toBe('p2');
      expect(lru.size()).toBe(1);

      // clearData and clearResourceData physically clear cached data in-place
      // and reset status to 'pending' (never leaving status: 'success' with data: undefined).
      await scope.fetch({
        resource: 'deliverables',
        params: ['all'],
        staleTime: 60_000,
        read: async () => 'list-all',
      });
      await scope.fetch({
        resource: 'deliverables',
        params: ['favorite'],
        staleTime: 60_000,
        read: async () => 'list-fav',
      });
      scope.clearData('deliverables', 'all');
      expect(scope.getData('deliverables', 'all')).toBeUndefined();
      expect(scope.getData('deliverables', 'favorite')).toBe('list-fav');
      const clearedAll = client
        .getQueryCache()
        .getAll()
        .find((q) => q.queryKey.includes('all'));
      expect(clearedAll?.state.status).toBe('pending');
      expect(clearedAll?.state.data).toBeUndefined();
      scope.clearResourceData('deliverables');
      expect(scope.getData('deliverables', 'favorite')).toBeUndefined();

      // cancel() aborts an in-flight readSignal immediately and reverts state
      // cleanly without poisoning query.state.error with CancelledError.
      await scope.fetch({
        resource: 'deliverable-detail',
        params: ['obj-9'],
        staleTime: 0,
        read: async () => 'initial-detail',
      });
      let observedSignal: AbortSignal | undefined;
      const pending = scope
        .fetch({
          resource: 'deliverable-detail',
          params: ['obj-9'],
          staleTime: 0,
          read: (signal) =>
            new Promise<string>((_resolve, reject) => {
              observedSignal = signal;
              signal.addEventListener(
                'abort',
                () => reject(new DOMException('Aborted', 'AbortError')),
                { once: true },
              );
            }),
        })
        .catch(() => 'cancelled');
      await Promise.resolve();
      expect(observedSignal?.aborted).toBe(false);
      await scope.cancel('deliverable-detail', 'obj-9');
      expect(observedSignal?.aborted).toBe(true);
      await expect(pending).resolves.toBe('initial-detail');
      const detailState = client
        .getQueryCache()
        .getAll()
        .find((q) => q.queryKey.includes('obj-9'))?.state;
      expect(detailState?.error).toBeNull();
      expect(detailState?.data).toBe('initial-detail');
    } finally {
      document.dispose();
      mounted.mockRestore();
    }
  });

  it('provides an explicit already-aborted denied scope that rejects reads and writes without creating a live client', async () => {
    const denied = createDeniedWorkbenchQueryScope();
    expect(denied.signal.aborted).toBe(true);
    expect(denied.getData('deliverables', 'all')).toBeUndefined();
    expect(denied.getDataUpdatedAt('deliverables', 'all')).toBeUndefined();
    const read = vi.fn(async () => 'should-never-run');
    await expect(
      denied.fetch({ resource: 'deliverables', read }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      denied.prefetch({ resource: 'deliverables', read }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      denied.prefetchInfinite({
        resource: 'deliverables',
        initialPageParam: null,
        getNextPageParam: () => undefined,
        read,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(denied.setData('deliverables', 'x')).rejects.toMatchObject({
      name: 'AbortError',
    });
    await expect(
      denied.revalidateResource('deliverables'),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(denied.evict('deliverables')).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(read).not.toHaveBeenCalled();

    const lru = denied.createLru(4);
    expect(lru.size()).toBe(0);
    expect(lru.has('preview', '1')).toBe(false);
    expect(() => lru.touch('preview', '1')).toThrow();
    await expect(
      lru.fetch({ resource: 'preview', read }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(read).not.toHaveBeenCalled();
  });

  async function mountQueryRoot() {
    const view = {
      HTMLElement: class {},
      HTMLIFrameElement: class {},
      document: null as unknown,
    };
    const docStub = {
      nodeType: 9,
      defaultView: view,
      activeElement: null,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    view.document = docStub;
    const container = {
      nodeType: 1,
      nodeName: 'DIV',
      tagName: 'DIV',
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      ownerDocument: docStub,
      textContent: '',
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    vi.stubGlobal('window', view);
    vi.stubGlobal('document', docStub);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container as unknown as Element);

    return root;
  }

  it('mounts only committed local clients and retires the previous owner after render under StrictMode', async () => {
    const root = await mountQueryRoot();
    const mount = vi.spyOn(QueryClient.prototype, 'mount');
    const unmount = vi.spyOn(QueryClient.prototype, 'unmount');
    let current!: AbortSignal;
    const duringRender: boolean[] = [];
    function Probe({ owner }: { owner: string }) {
      const scope = useLocalWorkbenchQueryScope(
        undefined,
        owner,
        address.workspaceId,
        identity.personId,
        address.moduleId,
        undefined,
      );
      if (current && current !== scope.signal)
        duringRender.push(current.aborted);
      current = scope.signal;
      return null;
    }
    const render = (owner: string) =>
      act(async () =>
        root.render(
          createElement(StrictMode, null, createElement(Probe, { owner })),
        ),
      );
    try {
      await render('a');
      const previous = current;
      expect(previous.aborted).toBe(false);
      expect(mount).toHaveBeenCalledTimes(1);
      expect(unmount).not.toHaveBeenCalled();
      await render('b');
      expect(duringRender).toEqual([false]);
      expect(previous.aborted).toBe(true);
      expect(current.aborted).toBe(false);
      expect(mount).toHaveBeenCalledTimes(2);
      expect(unmount).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      mount.mockRestore();
      unmount.mockRestore();
      vi.unstubAllGlobals();
    }
    expect(current.aborted).toBe(true);
  });

  it('binds both mounted observers to the live client on denied → live → another document', async () => {
    const root = await mountQueryRoot();
    const auth = new AbortController();
    const documents = [1, 2].map(() =>
      createWorkbenchQueryDocument(identity, auth.signal),
    );
    const scopes = documents.map((doc) => doc.openScope(address, auth.signal));
    const denied = createDeniedWorkbenchQueryScope();
    let latest: unknown;
    const refetch = vi.spyOn(QueryObserver.prototype, 'refetch');
    const nextPage = vi.spyOn(InfiniteQueryObserver.prototype, 'fetchNextPage');
    let actions!: () => Promise<unknown>;
    const firstLoad = new Map<number, boolean[]>();
    const reads = vi.fn(async (id: number) => String(id));
    function Probe({ id }: { id: number }) {
      const scope = scopes[id] ?? denied;
      const options = {
        read: () => reads(id),
        staleTime: Infinity,
        keepPreviousData: true,
      };
      const detail = useWorkbenchQuery(
        { ...options, resource: 'detail' },
        undefined,
        scope,
      );
      const list = useWorkbenchInfiniteQuery(
        {
          ...options,
          resource: 'list',
          initialPageParam: null,
          getNextPageParam: () => undefined,
        },
        scope,
      );
      if (!firstLoad.has(id))
        firstLoad.set(id, [detail.isFetching, list.isFetching]);
      actions = () =>
        Promise.all([detail.refetch(), list.refetch(), list.fetchNextPage()]);
      latest = [detail.data, list.data?.pages[0]];
      return null;
    }
    try {
      await act(async () => root.render(createElement(Probe, { id: -1 })));
      await actions();
      expect(firstLoad.get(-1)).toEqual([false, false]);
      expect(refetch).not.toHaveBeenCalled();
      expect(nextPage).not.toHaveBeenCalled();
      expect(reads).not.toHaveBeenCalled();
      for (const [id, scope] of scopes.entries()) {
        await act(async () => root.render(createElement(Probe, { id })));
        expect(firstLoad.get(id)).toEqual([true, true]);
        expect(scope.getData('detail')).toBe(String(id));
        expect(scope.getData('list')).toEqual({
          pages: [String(id)],
          pageParams: [null],
        });
        await act(async () => {
          await scope.setData('detail', 'new' + id);
          await scope.setData('list', {
            pages: ['new' + id],
            pageParams: [null],
          });
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        expect(latest).toEqual(['new' + id, 'new' + id]);
        await act(async () => {
          scope.clearData('detail');
          scope.clearData('list');
        });
        expect(latest).toEqual([undefined, undefined]);
      }
      expect(reads).toHaveBeenCalledTimes(4);
      const beforeDenial = actions;
      await act(async () => scopes[1]!.denyLogin());
      expect(latest).toEqual([undefined, undefined]);
      await beforeDenial();
      await actions();
      expect(refetch).not.toHaveBeenCalled();
      expect(nextPage).not.toHaveBeenCalled();
      expect(reads).toHaveBeenCalledTimes(4);
    } finally {
      refetch.mockRestore();
      nextPage.mockRestore();
      await act(async () => root.unmount());
      auth.abort();
      vi.unstubAllGlobals();
    }
  });

  it('increments monotonic denialRevision on revocation ops, supports denyLogin(), and drops keepPreviousData & initialData across revocations', async () => {
    const root = await mountQueryRoot();
    const authority = new AbortController();
    const document = createWorkbenchQueryDocument(identity, authority.signal);
    try {
      const filesScope = document.openWorkspaceScope(
        { workspaceId: 'workspace-1', moduleId: 'workbench-files' },
        authority.signal,
      );
      const siblingScope = document.openWorkspaceScope(
        { workspaceId: 'workspace-1', moduleId: 'enterprise-materials' },
        authority.signal,
      );
      await siblingScope.setData('materials', ['mat-1'], 'all');

      expect(filesScope.denialRevision).toBe(0);
      // Single-key non-denial evict must NOT bump denialRevision.
      await filesScope.evict('deliverables', 'temp');
      expect(filesScope.denialRevision).toBe(0);

      // Mount an infinite observer on 'artifact' with keepPreviousData: true.
      let resolveArtifact!: (page: { rows: string[] }) => void;
      let latestRows: string[] | undefined;
      let artifactCalls = 0;
      let currentTab = 'artifact';
      function ListProbe({ tab }: { tab: string }) {
        const q = useWorkbenchInfiniteQuery<{ rows: string[] }, string | null>(
          {
            resource: 'deliverables',
            params: [tab],
            initialPageParam: null,
            getNextPageParam: () => undefined,
            staleTime: 30_000,
            keepPreviousData: true,
            read: () => {
              artifactCalls += 1;
              return new Promise((resolve) => {
                resolveArtifact = resolve;
              });
            },
          },
          filesScope,
        );
        latestRows = q.data?.pages.flatMap((p) => p.rows);
        return null;
      }

      // Mount a detail observer with persistent initialData and enabled: false.
      let latestDetail: { name: string } | undefined;
      const staleSeed = { name: 'secret-doc.md' };
      function DetailProbe({ enabled }: { enabled: boolean }) {
        const q = useWorkbenchQuery<{ name: string }>(
          {
            resource: 'deliverable-detail',
            params: ['obj-1'],
            staleTime: 30_000,
            initialData: staleSeed,
            initialDataUpdatedAt: 0,
            enabled,
            read: async () => ({ name: 'authoritative.md' }),
          },
          undefined,
          filesScope,
        );
        latestDetail = q.data;
        return null;
      }

      await act(async () => {
        root.render(
          createElement(
            Fragment,
            null,
            createElement(ListProbe, { tab: currentTab }),
            createElement(DetailProbe, { enabled: false }),
          ),
        );
      });
      await act(async () => {
        resolveArtifact({ rows: ['secret-file.md'] });
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(latestRows).toEqual(['secret-file.md']);
      expect(latestDetail).toEqual(staleSeed);
      expect(artifactCalls).toBe(1);

      // Normal non-revoked tab switch preserves previous rows via keepPreviousData.
      currentTab = 'upload';
      await act(async () => {
        root.render(
          createElement(
            Fragment,
            null,
            createElement(ListProbe, { tab: currentTab }),
            createElement(DetailProbe, { enabled: false }),
          ),
        );
      });
      expect(latestRows).toEqual(['secret-file.md']);

      // Simulate hover-prefetch 403 on 'all': clearData('all') + evictResource(excludeParams:['all']) + evictResource(detail).
      await act(async () => {
        filesScope.clearData('deliverables', 'all');
        filesScope.evictResource('deliverables', { excludeParams: ['all'] });
        filesScope.evictResource('deliverable-detail');
      });
      expect(filesScope.denialRevision).toBe(3);
      // Both mounted observers MUST drop old rows & NOT re-seed initialData immediately!
      expect(latestRows).toBeUndefined();
      expect(latestDetail).toBeUndefined();
      expect(filesScope.getData('deliverable-detail', 'obj-1')).toBeUndefined();

      // After access recovers at denialRevision=3, fresh data restores keepPreviousData for subsequent transitions.
      await act(async () => {
        resolveArtifact({ rows: ['recovered-file.md'] });
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(latestRows).toEqual(['recovered-file.md']);
      currentTab = 'artifact';
      await act(async () => {
        root.render(
          createElement(
            Fragment,
            null,
            createElement(ListProbe, { tab: currentTab }),
            createElement(DetailProbe, { enabled: false }),
          ),
        );
      });
      expect(latestRows).toEqual(['recovered-file.md']);

      // scope.denyLogin() terminates the entire owning document, including sibling scopes.
      await act(async () => {
        filesScope.denyLogin();
      });
      expect(document.signal.aborted).toBe(true);
      expect(filesScope.signal.aborted).toBe(true);
      expect(siblingScope.signal.aborted).toBe(true);
      expect(siblingScope.getData('materials', 'all')).toBeUndefined();
      expect(latestRows).toBeUndefined();
      expect(latestDetail).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      document.dispose();
      vi.unstubAllGlobals();
    }
  });
});
