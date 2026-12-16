import { describe, expect, it } from 'vitest';
import { createAccountDirectory } from './account-workbench-directory';
import type {
  AccountBootstrap,
  AccountDirectory,
} from './account-workbench-wire';
import { findAccountWorkbenchRoot } from './account-workbench';

const organizationId = '78a9c52e-6fec-4f15-9c0d-f28fb0dfaaa9';
const viewerId = 'ecd77f28-9ae7-42fd-bbe3-9dc99177183d';
const workspaceId = 'b2869bec-8b40-434c-b022-e77826b14464';
const vmId = '42a9b6e8-da07-4c21-87e3-d6e8ae624e6a';
const employeeInstanceId = 'b929e8c9-c367-4717-badf-ebbbef79cd9b';
const threadId = '51d41001-3a3e-4542-bd05-66b8cf603023';
const initial = { workspaceId, employeeInstanceId, threadId };
const version = { id: viewerId, manifest: { name: '资料整理' } };
const projection: AccountDirectory = {
  revision: 1,
  workspace: {
    organizationId,
    viewerId,
    workspaceId,
    employees: [
      {
        id: employeeInstanceId,
        instanceId: employeeInstanceId,
        employeeId: employeeInstanceId,
        isDefault: true,
        currentVersion: version,
        versions: [version],
      },
    ],
    sessions: [
      {
        id: threadId,
        ownerId: viewerId,
        title: '整理已有材料',
        employeeAssignmentId: employeeInstanceId,
        employeeInstanceId,
        employeeVersionId: version.id,
        visibility: 'private',
        updatedAt: '2026-11-30T06:00:00Z',
        archivedAt: null,
      },
    ],
  },
  roots: [
    {
      organizationId,
      personId: viewerId,
      vmId,
      ...initial,
      nativeSessionId: 'native-session',
      nativeWorkspaceId: 'native-workspace',
    },
  ],
};

function fixture() {
  const owner = new AbortController();
  const state = createAccountDirectory(
    {
      vmId,
      initial,
      directory: projection,
    } as AccountBootstrap,
    owner.signal,
  );
  const root = () =>
    findAccountWorkbenchRoot(state.principal, state.getDirectory(), initial);
  return { owner, state, root };
}

describe('account workbench directory', () => {
  it('keeps the grant identity for metadata changes and fences stale open receipts after revoke', () => {
    const { state, root } = fixture();
    const before = root()!;
    expect(before.signal.aborted).toBe(false);
    state.publish({ ...projection, revision: 2 });
    expect(root()).toBe(before);
    state.publish({ ...projection, revision: 3, roots: [] });
    expect(before.signal.aborted).toBe(true);
    expect(root()).toBeUndefined();
    state.publish({ ...projection, revision: 2 });
    expect(root()).toBeUndefined();
  });

  it('merges pages once, keeps the selected anchor and rejects continuations overtaken by revocation', () => {
    const { state, root } = fixture();
    const anchor = root();
    state.publish({ ...projection, revision: 2, nextCursor: 'page2' });
    const extra = {
      ...projection.roots[0]!,
      threadId: crypto.randomUUID(),
      nativeSessionId: 'other',
    };
    const page = {
      ...projection,
      revision: 2,
      roots: [...projection.roots, extra],
      workspace: {
        ...projection.workspace,
        sessions: [
          ...projection.workspace.sessions,
          { ...projection.workspace.sessions[0]!, id: extra.threadId },
        ],
      },
    };
    expect(state.publish(page, 'page2')).toBe(true);
    expect(state.getDirectory()?.workspace.sessions).toHaveLength(2);
    expect(state.getDirectory()?.roots).toHaveLength(2);
    expect(root()).toBe(anchor);
    expect(state.publish(page, 'page2')).toBe(false);
    state.publish({
      ...projection,
      revision: 3,
      roots: [],
      nextCursor: 'page2',
    });
    expect(state.publish(page, 'page2')).toBe(false);
    expect(anchor?.signal.aborted).toBe(true);
    expect(state.getDirectory()?.roots).toHaveLength(0);
  });

  it('holds only an already retained root across partial coverage and reuses it on the next page', () => {
    const { state, root } = fixture();
    const original = root()!;
    const hold = new AbortController();
    state.holdRoot(original, hold.signal);
    const firstPage: AccountDirectory = {
      ...projection,
      revision: 2,
      nextCursor: 'page2',
      roots: [],
      workspace: { ...projection.workspace, sessions: [] },
    };
    expect(state.publish(firstPage)).toBe(true);
    expect(original.signal.aborted).toBe(false);
    expect(state.isUncovered(original)).toBe(true);
    expect(root()).toBeUndefined();
    expect(
      state.publish({ ...projection, revision: 2, nextCursor: null }, 'page2'),
    ).toBe(true);
    expect(root()).toBe(original);
    expect(state.isUncovered(original)).toBe(false);
    hold.abort();
    expect(original.signal.aborted).toBe(false);
  });

  it.each(['explicit withdrawal', 'complete coverage', 'release last hold'])(
    'retires an uncovered grant on %s',
    (reason) => {
      const { state, root } = fixture();
      const original = root()!;
      const hold = new AbortController();
      state.holdRoot(original, hold.signal);
      const firstPage: AccountDirectory = {
        ...projection,
        revision: 2,
        nextCursor: 'page2',
        roots: [],
        workspace: { ...projection.workspace, sessions: [] },
      };
      state.publish(firstPage);
      expect(state.isUncovered(original)).toBe(true);
      if (reason === 'explicit withdrawal')
        state.publish({
          ...firstPage,
          taskStatusFor: [original.target.nativeSessionId],
        });
      else if (reason === 'complete coverage')
        state.publish({ ...firstPage, nextCursor: null }, 'page2');
      else hold.abort();
      expect(original.signal.aborted).toBe(true);
      expect(state.isUncovered(original)).toBe(false);
      expect(root()).toBeUndefined();
    },
  );

  it('applies task status delivered before the matching directory without exposing a retired grant', () => {
    const { state, root } = fixture();
    const original = root();
    const delta = {
      ...projection,
      revision: 2,
      taskStatusFor: [projection.roots[0]!.nativeSessionId],
      workspace: {
        ...projection.workspace,
        sessions: [
          {
            ...projection.workspace.sessions[0]!,
            nativeTask: { state: 'succeeded' as const, terminalTurn: 2 },
          },
        ],
      },
    };
    const task = () => state.getDirectory()?.workspace.sessions[0]?.nativeTask;
    expect(state.publish(delta)).toBe(false);
    expect(task()).toBeUndefined();
    const statusOnPublish: ReturnType<typeof task>[] = [];
    const stop = state.subscribeDirectory(() => statusOnPublish.push(task()));
    state.publish({ ...projection, revision: 2 });
    expect(statusOnPublish).toEqual([{ state: 'succeeded', terminalTurn: 2 }]);
    expect(root()).toBe(original);
    state.publish({ ...delta, revision: 3 });
    state.publish({
      ...projection,
      revision: 4,
      roots: [],
      workspace: { ...projection.workspace, sessions: [] },
    });
    expect(original?.signal.aborted).toBe(true);
    expect(state.publish({ ...projection, revision: 3 })).toBe(false);
    expect(task()).toBeUndefined();
    stop();
  });

  it('rotates the grant when the employee version changes at the same native address', () => {
    const { state, root } = fixture();
    const original = root();
    state.publish({
      ...projection,
      revision: 2,
      workspace: {
        ...projection.workspace,
        employees: [
          {
            ...projection.workspace.employees[0]!,
            currentVersion: { ...version, id: crypto.randomUUID() },
          },
        ],
      },
    });
    expect(original?.signal.aborted).toBe(true);
    expect(root()).toBeDefined();
    expect(root()?.target).toEqual(original?.target);
    expect(root()?.signal.aborted).toBe(false);
  });

  it('withdraws an older grant when only the task delta has the new employee version', () => {
    const { state, root } = fixture();
    const original = root();
    const changed = {
      ...projection,
      revision: 3,
      workspace: {
        ...projection.workspace,
        employees: [
          {
            ...projection.workspace.employees[0]!,
            currentVersion: { ...version, id: crypto.randomUUID() },
          },
        ],
      },
    };
    state.publish({
      ...changed,
      taskStatusFor: [projection.roots[0]!.nativeSessionId],
    });
    expect(original?.signal.aborted).toBe(true);
    expect(root()).toBeUndefined();
    state.publish({ ...projection, revision: 2 });
    expect(root()).toBeUndefined();
    state.publish(changed);
    const current = root();
    expect(current?.signal.aborted).toBe(false);
    expect(current).not.toBe(original);
    expect(
      state.publish({
        ...projection,
        taskStatusFor: [projection.roots[0]!.nativeSessionId],
      }),
    ).toBe(false);
    expect(root()).toBe(current);
  });

  it('updates authorized task outcomes on later pages without replacing roots or advancing pagination', () => {
    const { state } = fixture();
    const rows = Array.from({ length: 201 }, (_, index) => ({
      root: {
        ...projection.roots[0]!,
        threadId: crypto.randomUUID(),
        nativeSessionId: `native-${index}`,
      },
    })).map(({ root }) => ({
      root,
      row: { ...projection.workspace.sessions[0]!, id: root.threadId },
    }));
    function page(
      selection: typeof rows,
      nextCursor: string | null,
    ): AccountDirectory {
      return {
        ...projection,
        revision: 2,
        nextCursor,
        roots: selection.map(({ root }) => root),
        workspace: {
          ...projection.workspace,
          sessions: selection.map(({ row }) => row),
        },
      };
    }
    const later = rows[200]!;
    state.publish(page(rows.slice(0, 200), 'page2'));
    expect(state.publish(page([later], 'page3'), 'page2')).toBe(true);
    const roots = state.getDirectory()!.roots;
    const taskStatus = page([later], null);
    taskStatus.taskStatusFor = [later.root.nativeSessionId];
    taskStatus.workspace.sessions[0] = {
      ...later.row,
      nativeTask: { state: 'succeeded', terminalTurn: 3 },
    };
    expect(state.publish({ ...taskStatus, revision: 1 })).toBe(false);
    expect(state.getDirectory()!.roots).toBe(roots);
    expect(state.publish(taskStatus)).toBe(true);
    expect(state.getDirectory()!.workspace.sessions[200]?.nativeTask).toEqual({
      state: 'succeeded',
      terminalTurn: 3,
    });
    expect(state.getDirectory()!.roots[200]).toBe(roots[200]);
    expect(state.getDirectory()!.roots[0]).toBe(roots[0]);
    expect(state.getCursor()).toBe('page3');

    expect(
      state.publish({
        ...page([], null),
        taskStatusFor: [later.root.nativeSessionId],
      }),
    ).toBe(true);
    expect(roots[200]?.signal.aborted).toBe(true);
    expect(roots[0]?.signal.aborted).toBe(false);
    expect(state.getDirectory()!.roots).toHaveLength(200);
    expect(state.getCursor()).toBe('page3');
  });

  it('withdraws every root of a changed employee from the first task batch and fences older titles', () => {
    const { state } = fixture();
    const rows = Array.from({ length: 201 }, (_, index) => {
      const root = {
        ...projection.roots[0]!,
        threadId: crypto.randomUUID(),
        nativeSessionId: `version-root-${index}`,
      };
      return {
        root,
        row: { ...projection.workspace.sessions[0]!, id: root.threadId },
      };
    });
    function page(selection: typeof rows, revision: number): AccountDirectory {
      return {
        ...projection,
        revision,
        roots: selection.map(({ root }) => root),
        workspace: {
          ...projection.workspace,
          sessions: selection.map(({ row }) => row),
        },
      };
    }
    state.publish({ ...page(rows.slice(0, 200), 2), nextCursor: 'page2' });
    expect(state.publish(page(rows.slice(200), 2), 'page2')).toBe(true);
    const original = state.getDirectory()!.roots;
    expect(original).toHaveLength(201);
    const changed = page(rows.slice(0, 200), 4);
    const employee = changed.workspace.employees[0]!;
    changed.workspace.employees = [
      { ...employee, currentVersion: { ...version, id: crypto.randomUUID() } },
    ];
    state.publish({
      ...changed,
      taskStatusFor: changed.roots.map(
        ({ nativeSessionId }) => nativeSessionId,
      ),
    });
    expect(original.every((root) => root.signal.aborted)).toBe(true);
    expect(state.getDirectory()?.workspace.employees).toEqual([]);
    state.publish(page(rows, 3));
    expect(state.getDirectory()?.workspace.sessions).toEqual([]);
    expect(state.getDirectory()?.roots).toEqual([]);
    state.publish(changed);
    expect(state.getDirectory()?.roots).toHaveLength(200);
  });

  it('does not publish an unrelated VM root and invalidates grants on account abort', () => {
    const { owner, state, root } = fixture();
    const before = root()!;
    expect(() =>
      state.publish({
        ...projection,
        revision: 2,
        roots: [{ ...projection.roots[0]!, vmId: viewerId }],
      }),
    ).toThrow('Account directory authority changed');
    expect(root()).toBe(before);
    owner.abort();
    expect(before.signal.aborted).toBe(true);
    expect(state.getDirectory()).toBeNull();
    expect(() => state.publish({ ...projection, revision: 3 })).toThrow();
  });
});
