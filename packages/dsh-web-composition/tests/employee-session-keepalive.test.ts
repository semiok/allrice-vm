import type { Context } from '@deepseek-ai/cordis';
import type {
  OpenState,
  SessionReference,
} from '@deepseek-ai/dsh-api-session-controller/client';
import { expect, it, vi } from 'vitest';
import type { AccountWorkbenchDirectory } from '../../../apps/web/lib/d-entry/account-workbench';
import {
  bindEmployeeSessionKeepalive,
  DEFAULT_SESSION_KEEPALIVE_CAPACITY,
} from '../src/employee-session-keepalive';

function source<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish(next: T) {
      value = next;
      for (const listener of listeners) listener();
    },
  };
}

function fixture(sessionKeepaliveCapacity?: number, count = 9) {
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
  const states = ids.map(() => source({ openState: 'open' as OpenState }));
  const bindings = states.map((session) => ({ session }));
  const held = new Set<string>();
  const released: string[] = [];
  let active: number | undefined;
  const lifetime = new AbortController();
  let read = new AbortController();
  const retain = vi.fn((id: string) => {
    if (held.has(id)) throw Error('duplicate keepalive');
    held.add(id);
    return {
      release() {
        if (!held.delete(id)) throw Error('duplicate release');
        released.push(id);
      },
    };
  });
  const ctx = {
    workspaces: { list: workspaces },
    sessions: {
      list: catalog,
      retain,
      binding: (id: (typeof ids)[number]) => bindings[ids.indexOf(id)],
      retainInfo: (id: (typeof ids)[number]) => ({
        getSnapshot: () => ({
          retainedBy: active === ids.indexOf(id) ? { mainView: 1 } : {},
        }),
      }),
    },
  } as unknown as Pick<Context, 'sessions' | 'workspaces'>;
  const keepalive = bindEmployeeSessionKeepalive(
    ctx,
    {
      principal,
      ...(sessionKeepaliveCapacity !== undefined && {
        sessionKeepaliveCapacity,
      }),
      getDirectory: directory.getSnapshot,
      subscribeDirectory: directory.subscribe,
      queryReadAuthority: () => read.signal,
    },
    lifetime.signal,
  );
  return {
    ids,
    retain,
    held,
    released,
    states,
    grants,
    workspaces,
    catalog,
    warmSession(index: number) {
      const root = directory
        .getSnapshot()
        .roots.find(({ target }) => target.nativeSessionId === ids[index]);
      return root && keepalive.warmSession(root);
    },
    directory,
    lifetime,
    setCapacity: keepalive.setCapacity,
    clear: keepalive.clear,
    reconnect() {
      read.abort();
      read = new AbortController();
    },
    open(index: number, beforeOpen?: () => void, deferMainView = false) {
      keepalive.open(
        active === undefined ? undefined : roots[active],
        ids[index]!,
        () => {
          beforeOpen?.();
          if (!deferMainView) active = index;
        },
      );
    },
  };
}

it('keeps eight recent sessions including the native main view and hands a hit back before release', () => {
  expect(DEFAULT_SESSION_KEEPALIVE_CAPACITY).toBe(8);
  const f = fixture();
  for (let i = 0; i < 8; i++) f.open(i);
  expect([...f.held]).toEqual(f.ids.slice(0, 7));
  f.open(1, () => expect(f.held.has(f.ids[1]!)).toBe(true));
  expect([...f.held]).toEqual([f.ids[0], ...f.ids.slice(2, 8)]);
  f.open(8);
  expect([...f.held]).toEqual([...f.ids.slice(2, 8), f.ids[1]]);
  expect(f.released).toEqual([f.ids[1], f.ids[0]]);
});

it('initializes capacity and shrinks synchronously with a nonnegative integer', () => {
  const f = fixture(3);
  for (let i = 0; i < 6; i++) f.open(i);
  expect([...f.held]).toEqual(f.ids.slice(3, 5));
  f.setCapacity(1.9);
  expect(f.held.size).toBe(0);
  f.setCapacity(8);
  f.open(6);
  expect([...f.held]).toEqual([f.ids[5]]);
  f.setCapacity(-1);
  f.open(7);
  f.setCapacity(Infinity);
  f.open(8);
  expect(f.held.size).toBe(0);
  expect(f.released).toEqual(f.ids.slice(0, 6));
});

it('leaves stream capacity for the other mux consumers', () => {
  const f = fixture(Number.MAX_SAFE_INTEGER, 18);
  for (let i = 0; i < 18; i++) f.open(i);
  expect([...f.held]).toEqual(f.ids.slice(2, 17));
  expect(f.released).toEqual(f.ids.slice(0, 2));
});

it('evicts revoked, archived and missing sessions before another navigation', () => {
  const f = fixture();
  for (let i = 0; i < 7; i++) f.open(i);
  f.grants[0]!.abort();
  f.workspaces.publish({
    ...f.workspaces.getSnapshot(),
    archivedSessionIds: [f.ids[1]!],
  });
  f.catalog.publish({
    ...f.catalog.getSnapshot(),
    ids: f.ids.filter((id) => id !== f.ids[2]),
  });
  const projection = f.directory.getSnapshot();
  f.directory.publish({
    ...projection,
    workspace: {
      ...projection.workspace,
      sessions: projection.workspace.sessions.filter(
        ({ id }) => id !== 'thread-3',
      ),
    },
  });
  f.states[4]!.publish({ openState: 'error' });
  expect(f.released).toEqual(f.ids.slice(0, 5));
  expect([...f.held]).toEqual([f.ids[5]]);
});

it('hands an authorized completed session back during catalog loading and drops it on an authoritative removal', () => {
  const f = fixture();
  f.open(0);
  f.open(1);
  f.workspaces.publish({
    ...f.workspaces.getSnapshot(),
    state: 'loading',
    items: [],
  });
  f.catalog.publish({ phase: 'pending', ids: [] });
  expect(f.warmSession(0)).toBe(f.ids[0]);
  f.open(0, () => expect(f.held.has(f.ids[0]!)).toBe(true));
  expect(f.held.size).toBe(0);

  f.workspaces.publish({
    ...f.workspaces.getSnapshot(),
    state: 'idle',
    items: [{ workspaceId: 'native-workspace', sessionIds: f.ids }],
  });
  f.catalog.publish({ phase: 'ready', ids: f.ids });
  f.open(1);
  f.catalog.publish({ phase: 'ready', ids: f.ids.slice(1) });
  expect(f.warmSession(0)).toBeUndefined();
  expect(f.held.size).toBe(0);
});

it('keeps an incoming warm window when the native main view is still mounting at capacity', () => {
  const f = fixture(2);
  f.open(0);
  f.open(1);
  f.open(0, undefined, true);
  expect(f.warmSession(0)).toBe(f.ids[0]);
  expect([...f.held]).toEqual([f.ids[0]]);
});

it('keeps a warm session across same-authority directory deep copies and releases it on revocation', () => {
  const f = fixture();
  f.open(0);
  f.open(1);
  const directory = f.directory.getSnapshot();
  f.directory.publish({
    ...directory,
    roots: directory.roots.map((root) => ({
      ...root,
      target: structuredClone(root.target),
    })),
  });
  expect(f.warmSession(0)).toBe(f.ids[0]);
  expect(f.retain).toHaveBeenCalledOnce();
  f.grants[0]!.abort();
  expect(f.warmSession(0)).toBeUndefined();
  expect(f.released).toEqual([f.ids[0]]);
});

it('ends all held references on withdrawal, read revalidation and disposal', () => {
  const f = fixture();
  f.open(0);
  f.open(1);
  f.clear();
  expect(f.held.size).toBe(0);
  f.open(2);
  f.reconnect();
  expect(f.held.size).toBe(0);
  f.open(3);
  f.lifetime.abort();
  expect(() => f.open(4)).toThrow();
  expect(f.held.size).toBe(0);
  expect(f.released).toEqual(f.ids.slice(0, 3));
});

it('never starts a cold background read and releases a failed handoff', () => {
  const f = fixture();
  f.open(0);
  f.states[0]!.publish({ openState: 'loading' });
  f.open(1);
  expect(f.retain).not.toHaveBeenCalled();
  expect(() =>
    f.open(2, () => {
      throw Error('navigation failed');
    }),
  ).toThrow('navigation failed');
  expect(f.held.size).toBe(0);
  expect(f.released).toEqual([f.ids[1]]);
});

it('cannot repopulate the cache or open a target during synchronous withdrawal', () => {
  const f = fixture();
  const release = vi.fn();
  const navigate = vi.fn();
  f.open(0);
  f.retain.mockImplementationOnce(() => {
    f.clear();
    return { release };
  });
  expect(() => f.open(1, navigate)).toThrow('Session unavailable');
  expect(navigate).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
  expect(f.held.size).toBe(0);
});
