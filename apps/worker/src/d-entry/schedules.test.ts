import { randomUUID } from 'node:crypto';
import { DataAccessError } from '@allrice/database';
import { PersonVmError } from '@allrice/person-vm';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-schedule/remote';
import { expect, it, vi } from 'vitest';
import { nativeEntryFixture } from './native-entry.fixture.js';
import {
  DEntryNativeUnavailable,
  DEntryScheduleSnapshotTooLarge,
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
  const record = {
    ...task,
    target: { kind: 'session', sessionId: nativeSession },
    involvedSessionIds: [nativeSession],
    status: 'active',
    updatedAt: '2027-12-31T12:00:00.000Z',
  };
  const runLocal = vi.fn<NonNullable<ResolvedDEntryNativeOwner['runSchedule']>>(
    async () => ({ ok: true, value: [record] }),
  );
  const runTarget = vi.fn<
    NonNullable<ResolvedDEntryNativeOwner['runSchedule']>
  >(async (endpoint, args) => {
    if (endpoint === 'schedule/catalog') return { ok: true, value: [record] };
    if (endpoint === 'schedule/edit') {
      const { request } = TYPERT_REMOTE.methods['schedule/edit']
        .input()
        .create()
        .parse({ request: args.request });
      return {
        ok: true,
        value:
          request.action === 'update'
            ? { ...record, ...request.patch }
            : { id: task.id, deleted: true },
      };
    }
    throw Error('Unexpected Schedule endpoint ' + endpoint);
  });
  let allowed = true;
  const readTask = vi.fn<
    NonNullable<ResolvedDEntryNativeOwner['readScheduleTask']>
  >(async (id) =>
    id === record.id
      ? TYPERT_REMOTE.methods['schedule/catalog'].result
          .create()
          .parse([record])[0]
      : undefined,
  );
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
          return {
            ...f.owner,
            runSchedule: runLocal,
            readScheduleTask: readTask,
          };
        return {
          ...f.owner,
          receipt: { ...f.owner.receipt, endpoints: [targetEndpoint] },
          endpoint: targetEndpoint,
          assertCurrent: assertTarget,
          runSchedule: runTarget,
          readScheduleTask: readTask,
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
  const prepareOwner = vi.fn<
    NonNullable<
      Parameters<typeof createDEntryScheduleReader>[1]['prepareOwner']
    >
  >(async () => {});
  const readSnapshot = vi.fn<
    NonNullable<ResolvedDEntryNativeOwner['readScheduleSnapshot']>
  >(async () =>
    TYPERT_REMOTE.methods['schedule/catalog'].result.create().parse([record]),
  );
  const invoke = createDEntryScheduleReader(
    deps,
    {
      context: f.context,
      identity: f.identity,
      binding: f.binding,
      assertCurrent,
      prepareOwner,
      readSnapshot,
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
    readTask,
    runLocal,
    deps,
    read,
    findRoot,
    prepareOwner,
    readSnapshot,
    archive() {
      allowed = false;
    },
  };
}

it('distinguishes equal native IDs and keeps the native revision and exact Session binding for writes', async () => {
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
    action: 'update',
    expectedUpdatedAt: f.record.updatedAt,
    patch: { title: '修改后的任务' },
  };
  const updated = await f.invoke('schedule/edit', { request }, f.signal);
  await updated.authorize(f.signal);
  expect(f.runTarget).toHaveBeenLastCalledWith(
    'schedule/edit',
    {
      request: { ...request, id: f.task.id },
      boundSessionId: f.nativeSession,
    },
    expect.any(AbortSignal),
  );
  expect(f.runLocal).toHaveBeenCalledOnce();
  expect(f.readTask).toHaveBeenCalledExactlyOnceWith(
    f.task.id,
    expect.any(AbortSignal),
  );
  expect(
    f.runTarget.mock.calls.filter(([method]) => method === 'schedule/catalog'),
  ).toHaveLength(1);
  expect(updated.result).toMatchObject({
    ok: true,
    value: { id: foreign!.id },
  });

  const readRoot = f.findRoot.getMockImplementation()!;
  f.findRoot.mockImplementationOnce(async (...args) => ({
    ...(await readRoot(...args))!,
    rootNativeSessionId: 'foreign-native-root',
  }));
  await expect(
    f.invoke(
      'schedule/edit',
      {
        request: { id: foreign!.id, action: 'delete' },
      },
      f.signal,
    ),
  ).rejects.toMatchObject({ code: 'authorization_denied' });
  f.archive();
  await expect(
    f.invoke(
      'schedule/edit',
      {
        request: { id: foreign!.id, action: 'delete' },
      },
      f.signal,
    ),
  ).rejects.toMatchObject({ code: 'authorization_denied' });
  await expect(catalog.authorize(f.signal)).rejects.toMatchObject({
    code: 'authorization_denied',
  });
  expect(
    f.runTarget.mock.calls.filter(([endpoint]) => endpoint === 'schedule/edit'),
  ).toHaveLength(1);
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
  expect(f.prepareOwner).not.toHaveBeenCalled();

  const identity = f.deps.identity.getMockImplementation()!;
  f.deps.identity.mockImplementation(async (context, selection) => {
    const current = await identity(context, selection);
    return current.employeeInstanceId === f.target.employeeInstanceId
      ? { ...current, personId: randomUUID() }
      : current;
  });
  f.deps.owners.resolve.mockClear();
  await f.invoke('schedule/catalog', { includeUnopened: true }, f.signal);
  expect(f.deps.owners.resolve).toHaveBeenCalledOnce();
  expect(f.readSnapshot).not.toHaveBeenCalled();
  expect(f.prepareOwner).not.toHaveBeenCalled();
});

it('reads a cold target without occupying a slot, retries, and hot-starts only on a native write', async () => {
  const f = setup();
  const resolve = f.deps.owners.resolve.getMockImplementation()!;
  let running = false;
  f.deps.owners.resolve.mockImplementation(async (context, identity) => {
    if (identity.employeeInstanceId === f.target.employeeInstanceId && !running)
      throw new PersonVmError('RUNTIME_NOT_READY');
    return resolve(context, identity);
  });
  f.readSnapshot
    .mockRejectedValueOnce(new DEntryScheduleSnapshotTooLarge())
    .mockRejectedValueOnce(new PersonVmError('PROVIDER_FAILED'));
  const load = () =>
    f.invoke('schedule/catalog', { includeUnopened: true }, f.signal);
  expect((await load()).directory?.employees[1]).toMatchObject({
    available: false,
    snapshotTooLarge: true,
  });
  expect((await load()).directory?.employees[1]).not.toHaveProperty(
    'snapshotTooLarge',
  );
  const retry = await load();
  await retry.authorize(f.signal);
  expect(retry.directory?.employees.every(({ available }) => available)).toBe(
    true,
  );
  expect(retry.directory?.tasks[1]?.threadId).toBe(f.targetThread);
  expect(f.readSnapshot).toHaveBeenCalledTimes(3);
  expect(f.prepareOwner).not.toHaveBeenCalled();

  const foreign = retry.directory!.tasks[1]!;
  const remove = () =>
    f.invoke(
      'schedule/edit',
      {
        request: { id: foreign.id, action: 'delete' },
      },
      f.signal,
    );
  f.prepareOwner.mockRejectedValueOnce(new PersonVmError('RUNTIME_NOT_READY'));
  const history = await f.invoke(
    'schedule/history',
    {
      request: { id: foreign.id, limit: 10 },
    },
    f.signal,
  );
  expect(history.result).toMatchObject({
    ok: false,
    error: { code: 'schedule/unavailable' },
  });
  expect(f.prepareOwner).not.toHaveBeenCalled();

  const unavailable = await remove();
  await unavailable.authorize(f.signal);
  expect(unavailable.result).toMatchObject({
    ok: false,
    error: {
      code: 'schedule/unavailable',
      message: 'ENTRY_ACTION_UNAVAILABLE',
    },
  });
  expect(f.runTarget).not.toHaveBeenCalled();

  f.prepareOwner.mockImplementation(async (input, signal) => {
    expect(input.context.workspaceId).toBe(f.target.workspaceId);
    expect(input.identity).toEqual(f.target);
    expect(input.binding).toEqual(f.f.binding);
    await input.assertSource(signal);
    running = true;
  });
  const removed = await remove();
  expect(removed.result).toMatchObject({ ok: true, value: { deleted: true } });
  expect(f.prepareOwner).toHaveBeenCalledTimes(2);
  expect(f.runTarget).toHaveBeenLastCalledWith(
    'schedule/edit',
    {
      request: { id: f.record.id, action: 'delete' },
      boundSessionId: f.nativeSession,
    },
    expect.any(AbortSignal),
  );
  expect(f.readTask).toHaveBeenCalledExactlyOnceWith(
    f.task.id,
    expect.any(AbortSignal),
  );
  expect(f.runTarget.mock.calls.map(([endpoint]) => endpoint)).toEqual([
    'schedule/edit',
  ]);
});

it('never starts a foreign VM generation or dispatches a malformed schedule write', async () => {
  const f = setup();
  const resolve = f.deps.owners.resolve.getMockImplementation()!;
  f.deps.owners.resolve.mockImplementation(async (context, identity) => {
    const owner = await resolve(context, identity);
    if (identity.employeeInstanceId !== f.target.employeeInstanceId)
      return owner;
    return {
      ...owner,
      receipt: {
        ...owner.receipt,
        binding: { ...f.f.binding, leaseEpoch: f.f.binding.leaseEpoch + 1 },
      },
    };
  });
  const result = await f.invoke(
    'schedule/catalog',
    { includeUnopened: true },
    f.signal,
  );
  expect(result.directory?.employees[1]?.available).toBe(false);
  expect(f.readSnapshot).not.toHaveBeenCalled();
  expect(f.prepareOwner).not.toHaveBeenCalled();
  expect(f.runTarget).not.toHaveBeenCalled();

  const prefix = 'allrice-schedule:' + f.target.employeeInstanceId + ':';
  const rejected = await f.invoke(
    'schedule/edit',
    {
      request: {
        id: prefix + f.task.id,
        action: 'update',
        patch: { title: '无效请求' },
      },
    },
    f.signal,
  );
  expect(rejected.result).toMatchObject({ ok: false });
  expect(f.runTarget).not.toHaveBeenCalled();
  expect(f.prepareOwner).not.toHaveBeenCalled();
});

it('fans out only inside the exact physical lease and releases listeners', () => {
  const { f } = setup();
  const notify = vi.fn();
  const release = subscribeScheduleChanges(f.binding, notify);
  notifyScheduleChange({ ...f.binding, personId: randomUUID() }, 'foreign');
  notifyScheduleChange({ ...f.binding, leaseEpoch: 2 }, 'retired');
  notifyScheduleChange(f.binding, 'current');
  expect(notify.mock.calls).toEqual([['current']]);
  release();
  notifyScheduleChange(f.binding, 'after-close');
  expect(notify).toHaveBeenCalledOnce();
});
