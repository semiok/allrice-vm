import { createAccountFirstPromptTracker } from '../../../apps/web/lib/d-entry/account-first-prompt';
import type { Context } from '@deepseek-ai/cordis';
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client';
import { expect, it, vi } from 'vitest';
import type { Session } from '../../../apps/web/app/chatflow/chatflow-types';
import { employeeGroups } from '../../../apps/web/app/chatflow/employee-navigation';
import type { AccountWorkbenchDirectory } from '../../../apps/web/lib/d-entry/account-workbench';
import {
  createEmployeeSidebarStatus,
  type SidebarNativeSessionId,
} from '../src/employee-sidebar-status';

const org = 'org';
const person = 'person';
const workspaceId = 'workspace';
const principal = { organizationId: org, personId: person, vmId: 'vm' };
const employees = ['a', 'b'].map((id) => ({
  id,
  employeeId: id,
  isDefault: id === 'a',
  currentVersion: { id: 'v-' + id, manifest: { name: id } },
  versions: [],
}));
const makeRow = (id: string, employee: string): Session => ({
  id,
  title: id,
  ownerId: person,
  visibility: 'private',
  employeeAssignmentId: employee,
  employeeVersionId: 'v-' + employee,
  archivedAt: null,
  updatedAt: '2026-12-01T00:00:00.000Z',
});
const nativeId = (id: string) => `native-${id}` as SidebarNativeSessionId;
type Activity = ReturnType<
  Context['uiSession']['sessionStatus']['getSnapshot']
>;

function source<T>(snapshot: T) {
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish(value: T) {
      snapshot = value;
      listeners.forEach((listener) => listener());
    },
  };
}

function fixture(
  refreshCompletion?: () => Promise<void>,
  accountReading = false,
) {
  const a1 = { ...makeRow('a1', 'a'), pinnedAt: '2026-12-02T00:00:00.000Z' };
  const a2 = makeRow('a2', 'a');
  const b1 = makeRow('b1', 'b');
  const sessions = [a1, a2, b1];
  const revoke = new AbortController();
  let directory: AccountWorkbenchDirectory = {
    workspace: {
      organizationId: org,
      workspaceId,
      viewerId: person,
      employees,
      employeeProfiles: [],
      sessionModels: [],
      sessions,
      canAdminister: false,
    },
    roots: sessions.map((thread) => ({
      target: {
        ...principal,
        workspaceId,
        employeeInstanceId: thread.employeeAssignmentId,
        threadId: thread.id,
        nativeSessionId: nativeId(thread.id),
        nativeWorkspaceId: 'native-workspace-' + thread.employeeAssignmentId,
      },
      signal: thread === b1 ? revoke.signal : new AbortController().signal,
    })),
  };
  const list = source<SessionListState>({
    ids: [],
    byId: {},
    projectionsBySession: {},
    phase: 'ready',
  });
  const activity = source<Activity>(new Map());
  const firstPrompt = createAccountFirstPromptTracker(
    'sidebar-test',
    new AbortController().signal,
  );
  let viewed: string | undefined;
  const sidebar = createEmployeeSidebarStatus(
    { list, activity },
    principal,
    () => directory,
    firstPrompt,
    refreshCompletion,
    undefined,
    undefined,
    undefined,
    accountReading
      ? () => directory.roots.find(({ target }) => target.threadId === viewed)
      : undefined,
  );
  return {
    sidebar,
    firstPrompt,
    list,
    activity,
    revoke,
    view(threadId?: string) {
      viewed = threadId;
    },
    getDirectory: () => directory,
    setDirectory: (next: AccountWorkbenchDirectory) => {
      directory = next;
    },
  };
}

it('projects live native status by account root and retains it through the native sidebar tree', () => {
  const f = fixture();
  const off = f.sidebar.subscribe(vi.fn());
  const childId = nativeId('child');
  const a1 = nativeId('a1');
  const b1 = nativeId('b1');
  f.list.publish({
    ...f.list.getSnapshot(),
    ids: [childId],
    byId: {
      [childId]: {
        id: childId,
        parentId: b1,
        displayTitle: '子智能体',
        blank: false,
        running: true,
        retainedBy: {},
        updatedAt: 1,
      },
    },
    projectionsBySession: {
      [b1]: {
        state: 'ready',
        error: null,
        values: {
          subagentCatalog: [{ id: childId, createdAt: 1, mode: 'one-shot' }],
        },
      },
    },
  });
  f.activity.publish(
    new Map([
      [
        a1,
        {
          running: true,
          pendingInteraction: undefined,
          completionUnread: false,
        },
      ],
      [
        b1,
        {
          running: false,
          pendingInteraction: undefined,
          completionUnread: true,
        },
      ],
      [
        childId,
        {
          running: true,
          pendingInteraction: undefined,
          completionUnread: false,
        },
      ],
    ]),
  );
  const derived = () =>
    employeeGroups(
      f.getDirectory().workspace,
      f.sidebar.getSnapshot().sessions,
      'a2',
      { a: true, b: true },
    ).flatMap(({ sessions }) => sessions);
  expect(derived()).toMatchObject([
    {
      id: 'a1',
      running: true,
      pinned: true,
      completed: false,
      runningSubagentCount: 0,
    },
    {
      id: 'a2',
      running: false,
      pinned: false,
      completed: false,
      runningSubagentCount: 0,
    },
    {
      id: 'b1',
      running: false,
      pinned: false,
      completed: true,
      runningSubagentCount: 1,
    },
  ]);
  expect(
    f.sidebar.getSnapshot().sessions.find(({ id }) => id === 'b1'),
  ).toMatchObject({
    completionOutcome: 'unknown',
    completed: true,
  });
  f.activity.publish(
    new Map([
      [
        a1,
        {
          running: false,
          pendingInteraction: undefined,
          completionUnread: true,
        },
      ],
      [
        b1,
        {
          running: false,
          pendingInteraction: undefined,
          completionUnread: false,
        },
      ],
      [
        childId,
        {
          // A scope may miss the stop event while reconnecting.
          running: true,
          pendingInteraction: undefined,
          completionUnread: true,
        },
      ],
    ]),
  );
  f.list.publish({ ...f.list.getSnapshot(), ids: [], byId: {} });
  expect(derived()).toMatchObject([
    { id: 'a1', completed: true, running: false, pinned: true },
    { id: 'a2', completed: false },
    { id: 'b1', completed: false, runningSubagentCount: 0 },
  ]);
  off();
});

it.each([
  ['open', 'question', []],
  ['continued', 'question', []],
  ['open', 'plan-review', ['批准']],
  ['open', 'question', ['批准', '拒绝', '编辑']],
] as const)(
  'shows an %s native %s in an unopened Session with options %j',
  (state, kind, options) => {
    const f = fixture();
    const b1 = nativeId('b1');
    const display = () =>
      f.sidebar.getSnapshot().sessions.find(({ id }) => id === 'b1')
        ?.pendingInteraction;
    const publish = (replied = false) =>
      f.list.publish({
        ...f.list.getSnapshot(),
        projectionsBySession: {
          [b1]: {
            state: 'ready',
            error: null,
            values: {
              userQuestions: {
                active:
                  replied && state === 'open'
                    ? []
                    : [
                        {
                          callId: 'question-call',
                          state,
                          questions: [
                            {
                              id: 'request',
                              question: '请确认',
                              ...(options.length > 0 && {
                                detail: '# 计划',
                                options: options.map((label) => ({ label })),
                                intent: {
                                  kind: 'plan-review' as const,
                                  approve: '批准',
                                },
                              }),
                            },
                          ],
                        },
                      ],
                settled: [],
              },
              ...(replied &&
                state === 'continued' && {
                  inbox: {
                    'next-turn': [
                      {
                        source: {
                          kind: 'user-question-reply',
                          callId: 'question-call',
                        },
                      },
                    ],
                  },
                }),
            },
          },
        },
      });
    publish();
    expect(display()).toBe(kind);
    publish(true);
    expect(display()).toBeUndefined();
  },
);

it('does not republish unchanged list projections or use a stale native root', () => {
  const f = fixture();
  const previous = f.sidebar.getSnapshot();
  const notify = vi.fn();
  const off = f.sidebar.subscribe(notify);
  f.list.publish({ ...f.list.getSnapshot() });
  expect(notify).not.toHaveBeenCalled();
  expect(f.sidebar.getSnapshot()).toBe(previous);

  f.revoke.abort();
  f.activity.publish(
    new Map([
      [
        nativeId('b1'),
        {
          running: true,
          pendingInteraction: undefined,
          completionUnread: false,
        },
      ],
    ]),
  );
  expect(notify).toHaveBeenCalledOnce();
  expect(f.sidebar.getSnapshot().nativeSessionIds.has('b1')).toBe(false);
  expect(
    f.sidebar.getSnapshot().sessions.find(({ id }) => id === 'b1')?.running,
  ).toBeUndefined();

  f.setDirectory({
    ...f.getDirectory(),
    workspace: { ...f.getDirectory().workspace, viewerId: 'another-person' },
  });
  expect(f.sidebar.getSnapshot().sessions).toEqual([]);
  expect(f.sidebar.getSnapshot().nativeSessionIds.size).toBe(0);
  off();
  f.list.publish({ ...f.list.getSnapshot() });
  expect(notify).toHaveBeenCalledOnce();
});

it.each([true, false])(
  'refreshes a restored root after explicit New (previously admitted: %s)',
  async (alreadyVisible) => {
    const f = fixture();
    const directory = f.getDirectory();
    const missing = {
      ...directory,
      roots: directory.roots.filter(({ target }) => target.threadId !== 'b1'),
    };
    if (!alreadyVisible) f.setDirectory(missing);
    const b = nativeId('b1');
    const child = nativeId('child');
    const stale: SessionListState = {
      ids: [child],
      phase: 'ready',
      byId: {
        [child]: {
          id: child,
          parentId: b,
          displayTitle: '子智能体',
          running: true,
          blank: false,
          retainedBy: {},
          updatedAt: 1,
        },
      },
      projectionsBySession: {
        [b]: {
          state: 'ready',
          error: null,
          values: {
            subagentCatalog: [{ id: child, createdAt: 1, mode: 'one-shot' }],
          },
        },
      },
    };
    f.list.publish(stale);
    const count = () =>
      f.sidebar.getSnapshot().sessions.find(({ id }) => id === 'b1')
        ?.runningSubagentCount;
    expect(count()).toBe(alreadyVisible ? 1 : 0);
    let rejectStaleRead!: (error: Error) => void;
    const staleRead = new Promise<void>((_resolve, reject) => {
      rejectStaleRead = reject;
    });
    let reopenedReads = 0;
    const refresh = vi.fn(async () => {
      if (++reopenedReads === 1) return staleRead;
      f.list.publish({ ...stale, ids: [], byId: {} });
    });
    const changed = f.sidebar.refreshOnDirectoryChange(
      refresh,
      new AbortController().signal,
    );
    f.setDirectory(missing);
    changed();
    expect(count()).toBe(0);
    const newThread = makeRow('a-new', 'a');
    const a = directory.roots[0]!;
    let completeCreation!: (threadId: string) => void;
    const creationReceipt = new Promise<string>((resolve) => {
      completeCreation = resolve;
    });
    const withNew = {
      workspace: {
        ...directory.workspace,
        sessions: [...directory.workspace.sessions, newThread],
      },
      roots: [
        ...missing.roots,
        {
          ...a,
          target: {
            ...a.target,
            threadId: newThread.id,
            nativeSessionId: nativeId(newThread.id),
          },
        },
      ],
    };
    f.setDirectory(withNew);
    changed(creationReceipt);
    await Promise.resolve();
    expect(refresh).not.toHaveBeenCalled();
    const restoredRoot = directory.roots.find(
      ({ target }) => target.threadId === 'b1',
    )!;
    f.setDirectory({ ...withNew, roots: [...withNew.roots, restoredRoot] });
    changed(creationReceipt);
    await Promise.resolve();
    expect(refresh).not.toHaveBeenCalled();
    // B can refresh as soon as the Host identifies A's new thread.
    expect(f.list.getSnapshot().byId[nativeId(newThread.id)]).toBeUndefined();
    completeCreation(newThread.id);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    rejectStaleRead(Error('The prior native catalog read was interrupted'));
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    expect(count()).toBe(0);
  },
);

it.each([
  ['completed', 'succeeded', true],
  ['error', 'failed', false],
  ['aborted', 'cancelled', false],
])(
  'requires a durable %s terminal event for a confirmed sidebar outcome',
  (kind, completionOutcome, completed) => {
    const f = fixture();
    const root = f.getDirectory().roots[0]!;
    const controller = new AbortController();
    f.activity.publish(
      new Map([[nativeId('a1'), { running: false, completionUnread: true }]]),
    );
    f.sidebar.observeOutcome(
      root,
      {
        sessionId: nativeId('a1'),
        eventSource: source({
          entries: [
            {
              type: 'event',
              event: { type: 'turn/end', data: { turn: 1, reason: { kind } } },
            },
          ],
        }),
      } as unknown as Parameters<typeof f.sidebar.observeOutcome>[1],
      controller.signal,
      () => {},
    );
    expect(f.sidebar.getSnapshot().sessions[0]).toMatchObject({
      completionOutcome,
      completed,
    });
    controller.abort();
  },
);

it('does not reuse an earlier execution receipt when an evicted session starts and stops again', () => {
  const f = fixture();
  const initial = f.getDirectory();
  const root = initial.roots[0]!;
  const id = nativeId('a1');
  const outcome = () => f.sidebar.getSnapshot().sessions[0]?.completionOutcome;
  const activity = (running: boolean) =>
    f.activity.publish(
      new Map([[id, { running, completionUnread: !running }]]),
    );
  const end = (turn: number) => ({
    type: 'event',
    event: {
      seq: turn * 5,
      type: 'turn/end',
      data: { turn, reason: { kind: 'completed' } },
    },
  });
  const entries = source<{ entries: unknown[] }>({ entries: [end(1)] });
  const binding = { eventSource: entries } as unknown as Parameters<
    typeof f.sidebar.observeOutcome
  >[1];
  const observer = new AbortController();
  activity(false);
  f.sidebar.observeOutcome(root, binding, observer.signal, vi.fn());
  expect(outcome()).toBe('succeeded');
  observer.abort();
  activity(true);
  expect(outcome()).toBeUndefined();
  activity(false);
  expect(outcome()).toBe('unknown');
  f.setDirectory({
    ...initial,
    workspace: {
      ...initial.workspace,
      sessions: [
        {
          ...initial.workspace.sessions[0]!,
          nativeTask: { state: 'failed', terminalTurn: 1 },
        },
        ...initial.workspace.sessions.slice(1),
      ],
    },
  });
  entries.publish({ entries: [end(2)] });
  f.sidebar.observeOutcome(
    root,
    binding,
    new AbortController().signal,
    vi.fn(),
  );
  expect(outcome()).toBe('succeeded');
});

it('projects a background terminal receipt and native unread independently of an open binding', () => {
  const f = fixture();
  const id = nativeId('b1');
  const directory = f.getDirectory();
  const background = directory.workspace.sessions.find(
    (row) => row.id === 'b1',
  )!;
  const row = () =>
    f.sidebar.getSnapshot().sessions.find((row) => row.id === 'b1');
  const withTask = {
    ...directory,
    workspace: {
      ...directory.workspace,
      sessions: directory.workspace.sessions.map((row) =>
        row === background
          ? {
              ...row,
              nativeTask: { state: 'succeeded' as const, terminalTurn: 3 },
            }
          : row,
      ),
    },
  };
  const publishReadState = (
    completionUnread: boolean,
    completionFailed = false,
  ) =>
    f.activity.publish(
      new Map([
        [
          id,
          {
            running: false,
            pendingInteraction: undefined,
            completionUnread,
            completionFailed,
          },
        ],
      ]),
    );
  f.setDirectory(withTask);
  publishReadState(true);
  expect(row()).toMatchObject({
    completed: true,
    completionOutcome: 'succeeded',
  });
  publishReadState(false);
  expect(row()).toMatchObject({
    completed: false,
    completionOutcome: undefined,
  });
  f.setDirectory(directory);
  publishReadState(true, true);
  expect(row()).toMatchObject({
    completed: false,
    completionOutcome: 'failed',
  });

  f.setDirectory({
    ...withTask,
    roots: withTask.roots.filter(({ target }) => target.threadId !== 'b1'),
  });
  expect(row()).toMatchObject({
    completed: false,
    completionOutcome: undefined,
  });
  expect(f.sidebar.markReading('b1', true)).toBe(false);
});

it('reads and marks only locally authorized account turns without a Host reading feed', () => {
  const f = fixture(undefined, true);
  const row = () =>
    f.sidebar.getSnapshot().sessions.find(({ id }) => id === 'b1');
  const initial = f.getDirectory();
  const root = initial.roots.find(({ target }) => target.threadId === 'b1')!;
  expect(row()?.completed).toBe(false);
  f.setDirectory({
    ...initial,
    workspace: {
      ...initial.workspace,
      sessions: initial.workspace.sessions.map((thread) =>
        thread.id === 'b1'
          ? { ...thread, nativeTask: { state: 'succeeded', terminalTurn: 3 } }
          : thread,
      ),
    },
  });
  expect(row()?.completed).toBe(true);
  f.view('b1');
  const binding = {
    session: source({ openState: 'open' }),
    eventSource: source({
      entries: [
        {
          type: 'event',
          event: {
            type: 'turn/end',
            seq: 10,
            data: { turn: 3, reason: { kind: 'completed' } },
          },
        },
      ],
    }),
  } as unknown as Parameters<typeof f.sidebar.observeOutcome>[1];
  f.sidebar.observeOutcome(root, binding, new AbortController().signal, row);
  expect(row()?.completed).toBe(false);
  f.view();
  expect(row()?.completed).toBe(false);
  expect(f.sidebar.markReading('b1', true)).toBe(true);
  expect(row()?.completed).toBe(true);
  f.revoke.abort();
  expect(row()?.readingUnread).toBeUndefined();
  expect(f.sidebar.markReading('b1', true)).toBe(false);
});

it.each(['failed', 'cancelled'] as const)(
  'holds the latest unnumbered %s after a previous successful end arrives late',
  (state) => {
    const f = fixture();
    const directory = f.getDirectory();
    const root = directory.roots[0]!;
    const id = nativeId('a1');
    const entries = source<{ entries: unknown[] }>({ entries: [] });
    const view = new AbortController();
    const outcome = () =>
      f.sidebar.getSnapshot().sessions[0]?.completionOutcome;
    const activity = (running: boolean) =>
      f.activity.publish(
        new Map([[id, { running, completionUnread: !running }]]),
      );
    const task = (nativeTask: Session['nativeTask']) =>
      f.setDirectory({
        ...directory,
        workspace: {
          ...directory.workspace,
          sessions: [
            { ...directory.workspace.sessions[0]!, nativeTask },
            ...directory.workspace.sessions.slice(1),
          ],
        },
      });
    f.sidebar.observeOutcome(
      root,
      { eventSource: entries } as unknown as Parameters<
        typeof f.sidebar.observeOutcome
      >[1],
      view.signal,
      outcome,
    );
    activity(true);
    entries.publish({
      entries: [
        {
          type: 'event',
          event: { seq: 1, type: 'turn/start', data: { turn: 1 } },
        },
      ],
    });
    activity(false);
    task({ state: 'succeeded', terminalTurn: 1 });
    task({ state });
    expect(outcome()).toBe(state);
    entries.publish({
      entries: [
        {
          type: 'event',
          event: {
            seq: 2,
            type: 'turn/end',
            data: { turn: 1, reason: { kind: 'completed' } },
          },
        },
      ],
    });
    expect(outcome()).toBe(state);
    view.abort();
  },
);

it('rejects a late end event for the outline already present before a new run', () => {
  const f = fixture();
  const root = f.getDirectory().roots[0]!;
  const id = nativeId('a1');
  f.list.publish({
    ...f.list.getSnapshot(),
    projectionsBySession: {
      [id]: {
        values: {
          turnOutline: [{ turn: 1, seq: 1, prompt: '', response: '' }],
        },
      },
    },
  } as SessionListState);
  const activity = (running: boolean, completionUnread = !running) =>
    f.activity.publish(new Map([[id, { running, completionUnread }]]));
  const row = () => f.sidebar.getSnapshot().sessions[0];
  activity(false);
  expect(row()?.completionOutcome).toBe('unknown');
  activity(true);
  expect(row()?.completionOutcome).toBeUndefined();
  activity(false, false);
  expect(row()?.completed).toBe(false);
  const end = (turn: number) => ({
    type: 'event',
    event: {
      seq: turn * 5,
      type: 'turn/end',
      data: { turn, reason: { kind: 'completed' } },
    },
  });
  const entries = source<{ entries: unknown[] }>({ entries: [end(1)] });
  const view = new AbortController();
  f.sidebar.observeOutcome(
    root,
    { eventSource: entries } as unknown as Parameters<
      typeof f.sidebar.observeOutcome
    >[1],
    view.signal,
    () => f.sidebar.getSnapshot(),
  );
  expect(row()?.completionOutcome).toBeUndefined();
  activity(false);
  expect(row()?.completionOutcome).toBe('unknown');
  entries.publish({ entries: [end(2)] });
  expect(row()?.completionOutcome).toBe('succeeded');
  view.abort();
});

it('discards confirmed completion when queue access is withdrawn before the directory changes', () => {
  const f = fixture();
  const directory = f.getDirectory();
  const root = directory.roots[0]!;
  const id = nativeId('a1');
  const row = () => f.sidebar.getSnapshot().sessions[0];
  f.activity.publish(
    new Map([[id, { running: false, completionUnread: true }]]),
  );
  f.list.publish({
    ...f.list.getSnapshot(),
    projectionsBySession: {
      [id]: {
        state: 'ready',
        error: null,
        values: { turnOutline: [{ turn: 2 }] },
      },
    },
  } as SessionListState);
  const entries = source<{ entries: unknown[] }>({ entries: [] });
  const notify = vi.fn();
  f.sidebar.observeOutcome(
    root,
    { sessionId: id, eventSource: entries } as unknown as Parameters<
      typeof f.sidebar.observeOutcome
    >[1],
    new AbortController().signal,
    notify,
  );
  const end = (turn: number) => ({
    type: 'event',
    event: { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
  });
  entries.publish({ entries: [end(1)] });
  expect(row()?.completionOutcome).toBe('unknown');
  entries.publish({ entries: [end(2)] });
  expect(row()?.completionOutcome).toBe('succeeded');
  const withQueue = {
    ...directory,
    workspace: {
      ...directory.workspace,
      sessions: [
        {
          ...directory.workspace.sessions[0]!,
          nativeTask: { state: 'succeeded' as const, terminalTurn: 2 },
        },
        ...directory.workspace.sessions.slice(1),
      ],
    },
  };
  f.setDirectory(withQueue);
  expect(row()?.completed).toBe(true);
  f.firstPrompt.withdraw(root);
  expect(notify).toHaveBeenCalled();
  expect(f.getDirectory()).toBe(withQueue);
  expect(root.signal.aborted).toBe(false);
  expect(row()).toMatchObject({
    completed: false,
    completionOutcome: undefined,
  });
  entries.publish({ entries: [end(2)] });
  f.setDirectory({ ...withQueue });
  expect(row()).toMatchObject({
    completed: false,
    completionOutcome: undefined,
  });
});

it('joins an out-of-order task receipt with hot native completion and expires proof on the next turn', async () => {
  const refresh = vi.fn(async () => {});
  const f = fixture(refresh);
  const root = f.getDirectory().roots[0]!;
  const id = nativeId('a1');
  const entries = source<{ entries: unknown[] }>({ entries: [] });
  const view = new AbortController();
  const row = () => f.sidebar.getSnapshot().sessions[0];
  const activity = (running: boolean) =>
    f.activity.publish(
      new Map([[id, { running, completionUnread: !running }]]),
    );
  function task(nativeTask: Session['nativeTask']) {
    const directory = f.getDirectory();
    f.setDirectory({
      ...directory,
      workspace: {
        ...directory.workspace,
        sessions: [
          { ...directory.workspace.sessions[0]!, nativeTask },
          ...directory.workspace.sessions.slice(1),
        ],
      },
    });
  }
  const off = f.sidebar.subscribe(() => {});
  f.sidebar.observeOutcome(
    root,
    { sessionId: id, eventSource: entries } as unknown as Parameters<
      typeof f.sidebar.observeOutcome
    >[1],
    view.signal,
    () => f.sidebar.getSnapshot(),
  );
  const start = (turn: number, seq: number) => ({
    type: 'event',
    event: { seq, type: 'turn/start', data: { turn } },
  });
  const end = (turn: number, seq: number) => ({
    type: 'event',
    event: {
      seq,
      type: 'turn/end',
      data: { turn, reason: { kind: 'completed' } },
    },
  });
  activity(true);
  entries.publish({ entries: [start(2, 20)] });
  task({ state: 'running' });
  entries.publish({ entries: [start(2, 20), end(2, 21)] });
  activity(false);
  expect(row()?.completionOutcome).toBeUndefined();
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  task({ state: 'succeeded', terminalTurn: 2 });
  expect(row()?.completionOutcome).toBe('succeeded');
  task({ state: 'failed' });
  expect(row()?.completionOutcome).toBe('failed');
  task({ state: 'queued' });
  expect(row()?.completionOutcome).toBeUndefined();
  task({ state: 'cancelled' });
  expect(row()?.completionOutcome).toBe('cancelled');
  task({ state: 'queued' });
  expect(row()?.completionOutcome).toBeUndefined();
  task({ state: 'failed' });
  expect(row()?.completionOutcome).toBe('failed');
  entries.publish({ entries: [start(3, 22)] });
  expect(row()?.completed).toBe(false);
  // A late earlier event cannot republish the previous turn as green.
  entries.publish({ entries: [end(2, 21)] });
  expect(row()?.completed).toBe(false);
  view.abort();
  off();
});
