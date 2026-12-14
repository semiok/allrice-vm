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

function fixture(sessionKeepaliveCapacity?: number, count = 17) {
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
  const journals = ids.map((id, index) =>
    source({
      entries: [
        {
          type: 'event',
          event: {
            type: 'user/message',
            seq: index + 1,
            data: {
              role: 'user',
              source: { kind: 'user' },
              content: [{ type: 'text', text: 'question ' + id }],
            },
          },
        },
      ],
    }),
  );
  const bindings = states.map((session, index) => ({
    session,
    eventSource: journals[index],
  }));
  const lifetime = new AbortController();
  let host = new AbortController();
  let hostGeneration = 'host-1';
  const retain = vi.fn();
  const ctx = {
    workspaces: { list: workspaces },
    sessions: {
      list: catalog,
      retain,
      binding: (id: (typeof ids)[number]) => bindings[ids.indexOf(id)],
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
    journals,
    capture: (index: number, position?: number) =>
      keepalive.capture(roots[index]!, position),
    get: (index: number) => keepalive.get(roots[index]!),
    touch: (index: number) => keepalive.touch(roots[index]!),
    setCapacity: keepalive.setCapacity,
    reconnect() {
      host.abort();
      hostGeneration = 'host-2';
      host = new AbortController();
    },
  };
}

it('holds a 13-session working set without retaining any native session', () => {
  expect(DEFAULT_SESSION_KEEPALIVE_CAPACITY).toBe(13);
  const f = fixture();
  for (let i = 0; i < 13; i++) f.capture(i, i * 10);
  for (let i = 0; i < 13; i++) {
    expect(f.get(i)).toEqual({
      cursor: i + 1,
      scrollFromEnd: i * 10,
      messages: [{ role: 'user', text: 'question native-' + i, seq: i + 1 }],
    });
  }
  f.touch(0);
  f.capture(13);
  expect(f.get(1)).toBeUndefined();
  expect(f.get(0)?.cursor).toBe(1);
  expect(f.retain).not.toHaveBeenCalled();
});

it('bounds large messages and entries while covering the full working set', () => {
  const f = fixture(16);
  for (let i = 0; i < 16; i++) {
    f.journals[i]!.publish({
      entries: Array.from({ length: 40 }, (_, j) => ({
        type: 'event',
        event: {
          seq: j + 1,
          type: 'user/message',
          data: {
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: '测'.repeat(100_000) }],
          },
        },
      })),
    });
    f.capture(i);
  }
  let bytes = 0;
  for (let i = 0; i < 16; i++) {
    const snapshot = f.get(i);
    expect(snapshot?.messages).toHaveLength(10);
    bytes += new TextEncoder().encode(JSON.stringify(snapshot)).length;
  }
  expect(bytes).toBeLessThan(1024 * 1024);
  f.setCapacity(2);
  expect(f.get(13)).toBeUndefined();
  expect(f.get(15)).toBeDefined();
});

it('purges on grant withdrawal, archive, authoritative catalog removal and Host change', () => {
  const f = fixture();
  for (let i = 0; i < 5; i++) f.capture(i);
  f.grants[0]!.abort();
  f.workspaces.publish({
    ...f.workspaces.getSnapshot(),
    archivedSessionIds: [f.ids[1]!],
  });
  f.catalog.publish({ phase: 'pending', ids: [] });
  expect(f.get(2)).toBeDefined();
  f.catalog.publish({
    phase: 'ready',
    ids: f.ids.filter((id) => id !== f.ids[2]),
  });
  expect([0, 1, 2].map(f.get)).toEqual([undefined, undefined, undefined]);
  f.reconnect();
  expect([3, 4].map(f.get)).toEqual([undefined, undefined]);
  f.capture(4);
  expect(f.get(4)).toBeDefined();
  f.lifetime.abort();
  expect(f.get(4)).toBeUndefined();
});

it('drops a snapshot when the employee version changes and skips incomplete native histories', () => {
  const f = fixture();
  f.capture(0);
  f.states[1]!.publish({ openState: 'loading' });
  f.capture(1);
  expect(f.get(1)).toBeUndefined();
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
  expect(f.get(0)).toBeUndefined();
});
