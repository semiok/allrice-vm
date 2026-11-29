import { randomUUID } from 'node:crypto';
import { DataAccessError } from '@allrice/database';
import { expect, it, vi } from 'vitest';
import { nativeEntryFixture } from './native-entry.fixture.js';
import {
  DEntryNativeUnavailable,
  type ResolvedDEntryNativeOwner,
} from './native-owner.js';
import { createDEntryScheduleReader } from './schedules.js';
import {
  notifyScheduleChange,
  subscribeScheduleChanges,
} from './schedule-changes.js';

function setup() {
  const f = nativeEntryFixture();
  const targetId = randomUUID();
  const targetWorkspace = randomUUID();
  const targetThread = randomUUID();
  const task = {
    id: randomUUID(),
    title: '同名任务',
    prompt: '保留原始提示词',
    kind: 'every',
    everySeconds: 60,
    scheduledAt: '2028-01-01T00:00:00.000Z',
  };
  const nativeSession = 'shared-native-root';
  const record = { ...task, sessionId: nativeSession, status: 'active' };
  const runLocal = vi.fn<NonNullable<ResolvedDEntryNativeOwner['runSchedule']>>(
    async () => ({ ok: true, value: [record] }),
  );
  const runTarget = vi.fn<
    NonNullable<ResolvedDEntryNativeOwner['runSchedule']>
  >(async (endpoint) =>
    endpoint === 'schedule/catalog'
      ? { ok: true, value: [record] }
      : endpoint === 'schedule/update'
        ? { ok: true, value: { id: task.id, updated: true, record: task } }
        : { ok: true, value: { id: task.id, deleted: true } },
  );
  let allowed = true;
  const target = {
    ...f.identity,
    workspaceId: targetWorkspace,
    employeeInstanceId: targetId,
    threadId: null,
  };
  const targetEndpoint = {
    ...f.owner.endpoint,
    workspaceId: targetWorkspace,
    employeeInstanceId: targetId,
  };
  const assertCurrent = vi.fn(async () => {});
  const assertTarget = vi.fn(async () => {
    if (!allowed) throw new DataAccessError('authorization_denied');
  });
  const deps = {
    identity: vi.fn(async (_context, selection) =>
      selection.employeeInstanceId === targetId
        ? target
        : { ...f.identity, threadId: null },
    ),
    owners: {
      resolve: vi.fn(async (_context, identity) => {
        if (identity.employeeInstanceId !== targetId)
          return { ...f.owner, runSchedule: runLocal };
        return {
          ...f.owner,
          receipt: { ...f.owner.receipt, endpoints: [targetEndpoint] },
          endpoint: targetEndpoint,
          assertCurrent: assertTarget,
          runSchedule: runTarget,
        };
      }),
    },
  } satisfies Parameters<typeof createDEntryScheduleReader>[0];
  const roster = [
    {
      id: f.identity.employeeInstanceId,
      name: '小夯哥',
      workspaceId: f.identity.workspaceId,
    },
    { id: targetId, name: '大航哥', workspaceId: targetWorkspace },
  ];
  const read = vi.fn<
    NonNullable<Parameters<typeof createDEntryScheduleReader>[2]>
  >(async () => (allowed ? roster : [roster[0]!]));
  const findRoot = vi.fn<
    NonNullable<Parameters<typeof createDEntryScheduleReader>[3]>
  >(async (_context, identity) => ({
    ...(await f.root()),
    identity: {
      ...identity,
      threadId:
        identity.employeeInstanceId === targetId
          ? targetThread
          : f.identity.threadId,
    },
    rootNativeSessionId: nativeSession,
  }));
  const invoke = createDEntryScheduleReader(
    deps,
    {
      context: f.context,
      identity: f.identity,
      binding: f.binding,
      assertCurrent,
    },
    read,
    findRoot,
  );
  const signal = new AbortController().signal;
  return {
    f,
    invoke,
    signal,
    record,
    task,
    nativeSession,
    target,
    targetThread,
    runTarget,
    runLocal,
    deps,
    read,
    findRoot,
    archive() {
      allowed = false;
    },
  };
}

it('distinguishes equal native IDs and restores raw title and compare record for writes', async () => {
  const f = setup();
  const catalog = await f.invoke('schedule/catalog', {}, f.signal);
  const [local, foreign] = catalog.directory!.tasks;
  expect(local?.id).toBe(f.task.id);
  expect(foreign).toMatchObject({
    employeeId: f.target.employeeInstanceId,
    threadId: f.targetThread,
  });
  expect(foreign?.id).not.toBe(local?.id);
  expect(foreign?.sessionId).not.toBe(local?.sessionId);
  expect(catalog.result).toMatchObject({
    ok: true,
    value: [{ title: f.task.title }, { title: f.task.title }],
  });
  await catalog.authorize(f.signal);
  const request = {
    id: foreign!.id,
    sessionId: foreign!.sessionId,
    expected: { ...f.task, id: foreign!.id },
    title: '修改后的任务',
  };
  const updated = await f.invoke('schedule/update', { request }, f.signal);
  await updated.authorize(f.signal);
  expect(f.runTarget).toHaveBeenLastCalledWith(
    'schedule/update',
    {
      request: {
        id: f.task.id,
        sessionId: f.nativeSession,
        expected: f.task,
        title: '修改后的任务',
      },
    },
    expect.any(AbortSignal),
  );
  expect(f.runLocal).toHaveBeenCalledOnce();
  expect(updated.result).toMatchObject({
    ok: true,
    value: { id: foreign!.id },
  });

  await expect(
    f.invoke(
      'schedule/delete',
      {
        request: { id: foreign!.id, sessionId: f.nativeSession },
      },
      f.signal,
    ),
  ).rejects.toMatchObject({ code: 'authorization_denied' });
  f.archive();
  await expect(
    f.invoke(
      'schedule/delete',
      {
        request: { id: foreign!.id, sessionId: foreign!.sessionId },
      },
      f.signal,
    ),
  ).rejects.toMatchObject({ code: 'authorization_denied' });
  await expect(catalog.authorize(f.signal)).rejects.toMatchObject({
    code: 'authorization_denied',
  });
  expect(f.runTarget).toHaveBeenCalledTimes(2);
});

it('marks a missing owner explicitly and does not dispatch to a different user', async () => {
  const f = setup();
  const resolve = f.deps.owners.resolve.getMockImplementation()!;
  f.deps.owners.resolve.mockImplementation(async (context, identity) => {
    if (identity.employeeInstanceId === f.target.employeeInstanceId)
      throw new DEntryNativeUnavailable();
    return resolve(context, identity);
  });
  const result = await f.invoke('schedule/catalog', {}, f.signal);
  expect(result.directory?.employees[1]).toMatchObject({ available: false });
  expect(result.directory?.tasks).toHaveLength(1);
  expect(f.runTarget).not.toHaveBeenCalled();

  const identity = f.deps.identity.getMockImplementation()!;
  f.deps.identity.mockImplementation(async (context, selection) => {
    const current = await identity(context, selection);
    return current.employeeInstanceId === f.target.employeeInstanceId
      ? { ...current, personId: randomUUID() }
      : current;
  });
  f.deps.owners.resolve.mockClear();
  await f.invoke('schedule/catalog', {}, f.signal);
  expect(f.deps.owners.resolve).toHaveBeenCalledOnce();
});

it('fans out only inside the exact physical lease and releases listeners', () => {
  const { f } = setup();
  const notify = vi.fn();
  const release = subscribeScheduleChanges(
    f.binding,
    f.identity.workspaceId,
    notify,
  );
  notifyScheduleChange(
    { ...f.binding, personId: randomUUID() },
    f.identity.workspaceId,
    'foreign',
  );
  notifyScheduleChange(
    { ...f.binding, leaseEpoch: 2 },
    f.identity.workspaceId,
    'retired',
  );
  notifyScheduleChange(f.binding, f.identity.workspaceId, 'current');
  expect(notify.mock.calls).toEqual([['current']]);
  release();
  notifyScheduleChange(f.binding, f.identity.workspaceId, 'after-close');
  expect(notify).toHaveBeenCalledOnce();
});
