import { describe, expect, it, vi } from 'vitest';
import { onlineManager, QueryClient } from '@tanstack/react-query';
import { createWorkbenchQueryDocument, workbenchQueryKey } from './query';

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
});
