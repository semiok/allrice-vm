import type { Context } from '@deepseek-ai/cordis';
import type {
  OpenState,
  SessionReference,
} from '@deepseek-ai/dsh-api-session-controller/client';
import { expect, it, vi } from 'vitest';
import type { AccountWorkbenchDirectory } from '../../../apps/web/lib/d-entry/account-workbench';
import { bindEmployeeSessionKeepalive } from '../src/employee-session-keepalive';

function source<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish(next: T, notify = true) {
      value = next;
      if (notify) for (const listener of listeners) listener();
    },
  };
}

function fixture(count = 7) {
  const principal = { organizationId: 'org', personId: 'viewer', vmId: 'vm' };
  const workspaceId = 'workspace';
  const nativeWorkspaceId = 'native-workspace';
  const ids = Array.from(
    { length: count },
    (_, i) => `native-${i}` as SessionReference['sessionId'],
  );
  const grants = ids.map(() => new AbortController());
  const roots = ids.map((nativeSessionId, i) => ({
    target: {
      ...principal,
      nativeSessionId,
      nativeWorkspaceId,
      workspaceId,
      employeeInstanceId: 'employee',
      threadId: 'thread-' + i,
    },
    signal: grants[i]!.signal,
  }));
  const directory = source<AccountWorkbenchDirectory>({
    roots,
    workspace: {
      organizationId: principal.organizationId,
      viewerId: principal.personId,
      workspaceId,
      employees: [
        {
          id: 'employee',
          employeeId: 'employee',
          isDefault: true,
          currentVersion: { id: 'version', manifest: { name: '员工' } },
          versions: [],
        },
      ],
      sessions: roots.map(({ target }) => ({
        id: target.threadId,
        title: target.threadId,
        archivedAt: null,
        employeeAssignmentId: target.employeeInstanceId,
        employeeVersionId: 'version',
        ownerId: principal.personId,
        visibility: 'private',
        updatedAt: '2026-12-05T00:00:00Z',
      })),
      employeeProfiles: [],
      sessionModels: [],
      canAdminister: false,
    },
  });
  const catalog = source({ ids, phase: 'ready' as 'ready' | 'pending' });
  const workspaces = source({
    state: 'idle' as 'idle' | 'loading' | 'error',
    archivedSessionIds: [] as typeof ids,
    items: [{ workspaceId: nativeWorkspaceId, sessionIds: ids }],
  });
  const states = ids.map(() =>
    source({ openState: 'open' as OpenState, running: false }),
  );
  const bindings = states.map((session, index) => ({
    session,
    sessionId: ids[index]!,
  }));
  const main = new Set<number>();
  const background = new Set<number>();
  const budget = source(count);
  const releases: number[] = [];
  const lifetime = new AbortController();
  const uncovered = new Set<(typeof roots)[number]>();
  let host = new AbortController();
  let hostGeneration = 'host-1';
  const retain = vi.fn((id: (typeof ids)[number]) => {
    const index = ids.indexOf(id);
    const binding = bindings[index];
    expect(main.has(index)).toBe(true);
    background.add(index);
    return {
      binding,
      ready: Promise.resolve(binding),
      release() {
        expect(background.delete(index)).toBe(true);
        releases.push(index);
      },
    };
  });
  const ctx = {
    workspaces: { list: workspaces },
    sessions: {
      list: catalog,
      retain,
      binding: (id: (typeof ids)[number]) => bindings[ids.indexOf(id)],
      retainInfo(id: (typeof ids)[number]) {
        return {
          getSnapshot: () => ({
            retainedBy: { mainView: main.has(ids.indexOf(id)) ? 1 : undefined },
          }),
        };
      },
    },
  } as unknown as Pick<Context, 'sessions' | 'workspaces'>;
  const keepalive = bindEmployeeSessionKeepalive(
    ctx,
    {
      principal,
      sessionMuxBudget: {
        seats: budget.getSnapshot,
        subscribe: budget.subscribe,
      },
      getDirectory: directory.getSnapshot,
      subscribeDirectory: directory.subscribe,
      isDirectoryRootUncovered: (root) =>
        roots.some((entry) => entry === root && uncovered.has(entry)),
      sessionDisplayAuthority: () => ({
        login: 'login-1',
        hostGeneration,
        signal: host.signal,
      }),
    },
    lifetime.signal,
  );
  return {
    ids,
    retain,
    states,
    grants,
    workspaces,
    catalog,
    directory,
    lifetime,
    releases,
    main,
    background,
    omitFromPage(index: number) {
      const root = roots[index]!;
      uncovered.add(root);
      const current = directory.getSnapshot();
      directory.publish({
        roots: current.roots.filter((entry) => entry !== root),
        workspace: {
          ...current.workspace,
          sessions: current.workspace.sessions.filter(
            ({ id }) => id !== root.target.threadId,
          ),
        },
      });
      catalog.publish({
        phase: 'ready',
        ids: ids.filter((id) => id !== ids[index]),
      });
    },
    start: (next: number, previous?: number) =>
      keepalive.beginHandoff(
        roots[next]!,
        previous === undefined ? undefined : roots[previous],
      ),
    finish: (next: number, previous?: number) =>
      keepalive.finishHandoff(
        roots[next]!,
        previous === undefined ? undefined : roots[previous],
      ),
    switch(next: number, previous: number) {
      main.add(previous);
      keepalive.beginHandoff(roots[next]!, roots[previous]);
      main.delete(previous);
      main.add(next);
      keepalive.finishHandoff(roots[next]!, roots[previous]);
    },
    has: (index: number) => keepalive.has(roots[index]!),
    limit: budget.publish,
    reconnect() {
      host.abort();
      hostGeneration = 'host-2';
      host = new AbortController();
    },
  };
}

it('transfers the same binding to the main view before releasing its lease', () => {
  const f = fixture();
  f.main.add(0);
  f.start(1, 0);
  expect(f.background.has(0)).toBe(true);
  f.main.delete(0);
  f.main.add(1);
  f.finish(1, 0);
  expect(f.has(0)).toBe(true);
  f.start(0, 1);
  expect(f.background.has(0)).toBe(true);
  f.main.add(0);
  f.main.delete(1);
  f.finish(0, 1);
  expect(f.background.has(0)).toBe(false);
  expect(f.main.has(0)).toBe(true);
  expect(f.releases).toEqual([0]);
  expect(f.has(1)).toBe(true);
});

it('yields the earliest idle leases before running work as mux pressure changes', () => {
  const f = fixture();
  f.states[0]!.publish({ openState: 'open', running: true });
  for (let i = 0; i < 5; i++) f.switch(i + 1, i);
  f.limit(2);
  expect(f.releases).toEqual([1, 2, 3]);
  expect([...f.background]).toEqual([0, 4]);
  f.limit(1);
  expect([...f.background]).toEqual([0]);
  f.states[0]!.publish({ openState: 'open', running: false });
  f.limit(0);
  expect([...f.background]).toEqual([]);
});

it('rechecks mux capacity when a background run settles before the budget notification', () => {
  const f = fixture();
  f.states[0]!.publish({ openState: 'open', running: true });
  f.states[1]!.publish({ openState: 'open', running: true });
  f.switch(1, 0);
  f.switch(2, 1);

  f.limit(1, false);
  f.states[1]!.publish({ openState: 'open', running: false });

  expect(f.releases).toEqual([1]);
  expect(f.has(0)).toBe(true);
  expect(f.main.has(2)).toBe(true);
  expect(f.retain).toHaveBeenCalledWith(f.ids[0], {
    source: 'allriceAccountBackground',
    connection: true,
  });
  f.lifetime.abort();
});

it('keeps metadata refreshes and releases on archive, read withdrawal, Host change and logout', () => {
  const f = fixture();
  for (let i = 0; i < 5; i++) f.switch(i + 1, i);
  f.directory.publish({ ...f.directory.getSnapshot() });
  expect(f.background.size).toBe(5);
  f.grants[0]!.abort();
  f.workspaces.publish({
    ...f.workspaces.getSnapshot(),
    archivedSessionIds: [f.ids[1]!],
  });
  f.catalog.publish({ phase: 'pending', ids: [] });
  expect(f.has(2)).toBe(true);
  f.catalog.publish({
    phase: 'ready',
    ids: f.ids.filter((id) => id !== f.ids[2]),
  });
  expect([0, 1, 2].map(f.has)).toEqual([false, false, false]);
  f.reconnect();
  expect(f.background.size).toBe(0);
  f.switch(5, 4);
  expect(f.has(4)).toBe(true);
  f.lifetime.abort();
  expect(f.background.size).toBe(0);
});

it('releases a changed employee version and skips incomplete native histories', () => {
  const f = fixture();
  f.switch(1, 0);
  f.states[1]!.publish({ openState: 'loading', running: false });
  f.switch(2, 1);
  expect(f.has(1)).toBe(false);
  const directory = f.directory.getSnapshot();
  f.directory.publish({
    ...directory,
    workspace: {
      ...directory.workspace,
      employees: directory.workspace.employees.map((employee) => ({
        ...employee,
        currentVersion: { ...employee.currentVersion, id: 'updated' },
      })),
    },
  });
  expect(f.has(0)).toBe(false);
});

it('keeps an uncovered live binding until its grant is actually withdrawn', async () => {
  const f = fixture();
  const diagnostics = vi.spyOn(console, 'debug').mockImplementation(() => {});
  try {
    f.switch(1, 0);
    f.omitFromPage(0);
    expect(f.has(0)).toBe(true);
    expect(f.releases).toEqual([]);
    f.grants[0]!.abort();
    expect(f.releases).toEqual([0]);
    expect(f.has(0)).toBe(false);
    await vi.waitFor(() =>
      expect(diagnostics).toHaveBeenCalledWith(
        '[d-entry] account keepalive lease released',
        expect.objectContaining({
          reason: 'authority-revoked',
          sessionRef: expect.stringMatching(/^[a-f0-9]{16}$/),
        }),
      ),
    );
  } finally {
    f.lifetime.abort();
    diagnostics.mockRestore();
  }
});
