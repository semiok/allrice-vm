import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  DEntryAccountHostKey,
  DEntryAccountDirectory,
  DEntryAccountWorkbenchRoot,
  DEntryIdentity,
  DEntrySelectionInput,
  RequestContext,
} from '@allrice/contracts';
import * as database from '@allrice/database';
import type { DEntryAccountDocument } from './account-workbench-http.js';
import { EgressError } from '@allrice/egress-gateway';
import {
  PersonVmAccountAttestationFailed,
  PersonVmError,
  PersonVmHostCapacityUnavailable,
} from '@allrice/person-vm';
import { expect, it, vi } from 'vitest';
import {
  createMemoryGate,
  memoryGateSettings,
  waitForVmStartupMemory,
  type VmStartupMemoryWait,
} from '../memory-gate.js';
import { createStageAAccountWorkbenchOwner } from './account-workbench-owner.js';
import { dEntryHttpProblem, sendDEntryHttpProblem } from './http.js';
import { DEntryNativeUnavailable } from './native-owner.js';
import { deferred } from './native-entry.fixture.js';
import * as sessionAuthority from '../native-web/employee-session-authority.js';

vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof database>()),
  assertDEntryAccountHostReader: vi.fn(),
  assertDEntryBrandMediaCutoverAdmission: vi.fn(),
  authorizeSessionHistoryOwner: vi.fn(),
  createDEntryFirstEmployee: vi.fn(),
  findExistingDEntryAccountThread: vi.fn(),
  prepareDEntryAccountThread: vi.fn(),
  isDEntryFirstEmployee: vi.fn(),
  publishDEntryBrandMediaBootstrap: vi.fn(),
  requireDEntryAccountStartupIdentity: vi.fn(),
  readDEntryAccountDirectory: vi.fn(),
  readDEntrySessionPublicationSource: vi.fn(),
  subscribeDEntryEmployeeArchive: vi.fn(),
  subscribeDEntryTaskWakeups: vi.fn(),
  writeDEntryAccountSessionMetadata: vi.fn(),
}));

type WorkbenchOwnerRuntime = Parameters<
  typeof createStageAAccountWorkbenchOwner
>[0]['runtime'];
type WorkbenchControl = Awaited<
  ReturnType<WorkbenchOwnerRuntime['runningControl']>
>;
type FixtureControl = Pick<WorkbenchControl, 'host' | 'jobId'> &
  Partial<Omit<WorkbenchControl, 'host' | 'jobId' | 'history'>> & {
    history?: Partial<NonNullable<WorkbenchControl['history']>>;
  };

async function fixture(
  waitForStartupMemory?: VmStartupMemoryWait,
  resumeRunningVm?: Parameters<
    typeof createStageAAccountWorkbenchOwner
  >[0]['resumeRunningVm'],
  options?: {
    reconnectGraceMs?: number;
    nextCarrierRevoked?: () => AbortSignal;
    admitAttempt?: Parameters<
      typeof createStageAAccountWorkbenchOwner
    >[0]['admitAttempt'];
    startVm?: Parameters<
      typeof createStageAAccountWorkbenchOwner
    >[0]['startVm'];
    mux?: DEntryAccountDocument['mux'];
    publishedDirectoryRootIds?: () => string[];
    checkWorkbenchRoute?: WorkbenchOwnerRuntime['checkWorkbenchRoute'];
    control?: Partial<FixtureControl>;
  },
) {
  const root: DEntryAccountWorkbenchRoot = {
    threadId: randomUUID(),
    employeeInstanceId: randomUUID(),
    workspaceId: randomUUID(),
    organizationId: randomUUID(),
    personId: randomUUID(),
    vmId: randomUUID(),
    nativeWorkspaceId: 'native-workspace',
    nativeSessionId: 'native-root',
  };
  const identity: DEntryIdentity = {
    organizationId: root.organizationId,
    personId: root.personId,
    workspaceId: root.workspaceId,
    employeeInstanceId: root.employeeInstanceId,
    threadId: root.threadId,
    employeeRevision: 1,
    employeeVersionId: randomUUID(),
  };
  const host: DEntryAccountHostKey = {
    organizationId: root.organizationId,
    personId: root.personId,
    vmId: root.vmId,
    instanceId: randomUUID(),
    generation: randomUUID(),
    leaseEpoch: 1,
  };
  const context: RequestContext = {
    requestId: randomUUID(),
    organizationId: root.organizationId,
    workspaceId: root.workspaceId,
    actor: { type: 'user', id: root.personId },
    sessionId: randomUUID(),
    authenticatedAt: new Date().toISOString(),
    memberships: [],
  };
  vi.mocked(database.prepareDEntryAccountThread).mockResolvedValueOnce({
    chosen: root,
    identity,
  });
  const directory = {
    roots: [root],
    workspace: {
      organizationId: root.organizationId,
      workspaceId: root.workspaceId,
      viewerId: root.personId,
      employees: [],
      employeeOrderRevision: 0,
      sessions: [],
    },
  };
  vi.mocked(database.readDEntryAccountDirectory).mockResolvedValueOnce(
    directory,
  );
  const jobId = randomUUID();
  const start = vi.fn<
    (
      context: RequestContext,
      signal: AbortSignal,
      attempt?: object,
    ) => Promise<void>
  >(async () => {});
  const resolve = vi.fn(async () => host);
  const read = vi.fn<() => Promise<{ phase: string } | null>>(async () => ({
    phase: 'running',
  }));
  const runningControl = vi.fn<() => Promise<FixtureControl>>(async () => ({
    host,
    jobId,
    ...options?.control,
  }));
  const openWorkbenchRoot = vi.fn<WorkbenchOwnerRuntime['openWorkbenchRoot']>(
    async () => root,
  );
  const setSelection =
    vi.fn<
      (root: DEntryAccountWorkbenchRoot, directoryRevision?: number) => void
    >();
  const didPublishDirectory =
    vi.fn<(snapshot: DEntryAccountDirectory) => void>();
  const runtime = {
    service: {
      start,
      resolve,
      read,
      async assertCurrentBinding() {},
      async assertCurrentBindingInTransaction() {},
    },
    runningControl,
    openWorkbenchRoot,
    checkWorkbenchRoute: options?.checkWorkbenchRoute,
  } as unknown as WorkbenchOwnerRuntime;
  const reply = deferred<Response>();
  const rpc = vi.fn(() => reply.promise);
  const close = vi.fn(async () => {});
  const ownerLifetime = new AbortController();
  const lifetime = ownerLifetime.signal;
  const unexpected = async () => {
    throw Error('Unexpected native operation during account retirement');
  };
  const owner = createStageAAccountWorkbenchOwner({
    runtime,
    lifetime,
    ...(options?.reconnectGraceMs !== undefined && {
      reconnectGraceMs: options.reconnectGraceMs,
    }),
    startFirstVm: start,
    waitForStartupMemory,
    ...(resumeRunningVm && { resumeRunningVm }),
    ...(options?.admitAttempt && { admitAttempt: options.admitAttempt }),
    ...(options?.startVm && { startVm: options.startVm }),
    openCarrier: async () => ({
      host,
      jobId,
      profile: {
        manifestSha256: 'a'.repeat(64),
        graph: {
          rev: 'fixture',
          release: { version: '0.2.1-rc.2' },
          entries: [],
          batches: [],
        },
        injections: [],
      },
      revoked: options?.nextCarrierRevoked?.() ?? lifetime,
      assertCurrent: async () => {},
      setSelection,
      didPublishDirectory,
      rpc,
      close,
      bundle: unexpected,
      mux: options?.mux ?? unexpected,
      publishedDirectoryRootIds: options?.publishedDirectoryRootIds,
      task: { prompt: unexpected },
    }),
  });
  const { accountId } = await owner.bootstrap(context, root, lifetime);
  const document = (await owner.lookup(accountId))!;
  return {
    owner,
    accountId,
    document,
    context,
    lifetime,
    root,
    reply,
    rpc,
    close,
    directory,
    identity,
    start,
    resolve,
    read,
    host,
    jobId,
    runningControl,
    openWorkbenchRoot,
    setSelection,
    didPublishDirectory,
    ownerLifetime,
  };
}

it('opens an authorized draft using the existing Host without allocating a native Session', async () => {
  const f = await fixture();
  const { workspaceId, employeeInstanceId } = f.root;
  const draft = { mode: 'draft' as const, workspaceId, employeeInstanceId };
  const nativeOpens = f.openWorkbenchRoot.mock.calls.length;
  vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValueOnce(
    { ...f.identity, threadId: null },
  );
  vi.mocked(database.readDEntryAccountDirectory).mockResolvedValueOnce({
    ...f.directory,
    roots: [],
  });
  try {
    const bootstrap = await f.owner.bootstrap(f.context, draft, f.lifetime);
    expect(bootstrap.initial).toEqual(draft);
    expect(bootstrap.directory.roots).toEqual([]);
    expect(f.openWorkbenchRoot).toHaveBeenCalledTimes(nativeOpens);
    expect(database.readDEntryAccountDirectory).toHaveBeenLastCalledWith(
      f.context,
      { workspaceId, employeeInstanceId },
      f.root.vmId,
      expect.any(AbortSignal),
      expect.objectContaining({ draftStartup: true }),
    );
  } finally {
    await f.owner.close();
  }
});

it('sends the native archive shortcut through the same owned session writer', async () => {
  const f = await fixture();
  const archivedAt = new Date().toISOString();
  const session = vi.mocked(database.authorizeSessionHistoryOwner);
  const write = vi.mocked(database.writeDEntryAccountSessionMetadata);
  const source = vi.mocked(database.readDEntrySessionPublicationSource);
  const activity = [{ kind: 'turn' }];
  let archived = false;
  const history = {
    readArchived: vi.fn(async () => archived),
    archive: vi.fn(
      async (
        _id: string,
        next: boolean,
        stopActivity: boolean,
        _signal: AbortSignal,
        assertAuthority: () => Promise<void>,
      ) => {
        await assertAuthority();
        if (!stopActivity)
          throw Object.assign(Error('Turn running'), {
            code: 'workspace/session-active',
            details: { activity },
          });
        archived = next;
        return { archived };
      },
    ),
  };
  f.runningControl.mockImplementation(async () => ({
    host: f.host,
    jobId: f.jobId,
    history,
  }));
  source.mockImplementation(async () => ({
    employeeInstanceId: f.root.employeeInstanceId,
    threadId: f.root.threadId,
    nativeSessionId: f.root.nativeSessionId,
    nativeWorkspaceId: f.root.nativeWorkspaceId,
    threadArchivedAt: archived ? archivedAt : null,
  }));
  const assignmentId = randomUUID();
  session.mockImplementation(async () => ({
    id: f.root.threadId,
    organizationId: f.root.organizationId,
    workspaceId: f.root.workspaceId,
    ownerId: f.root.personId,
    employeeInstanceId: f.root.employeeInstanceId,
    employeeAssignmentId: assignmentId,
    employeeVersionId: f.identity.employeeVersionId,
    title: 'Session to archive',
    visibility: 'private',
    createdAt: archivedAt,
    updatedAt: archivedAt,
    archivedAt: archived ? archivedAt : null,
  }));
  const beforeNativeWrite = vi.fn(async () => {});
  write.mockImplementation(
    async (_next, _target, _host, _change, signal, invoke) => {
      const result = await invoke(
        f.root.nativeSessionId,
        signal,
        beforeNativeWrite,
      );
      return 'activity' in result ? result : null;
    },
  );
  const shortcut = (id: string, stopActivity = false, context = f.context) =>
    f.document.rpc(
      context,
      {
        accountId: f.accountId,
        endpoint: 'workspace/archiveSession',
        envelope: JSON.stringify({
          rpcId: 'archive-shortcut',
          type: 'client-request',
          method: 'workspace/archiveSession',
          payload: { args: { request: { sessionId: id, stopActivity } } },
        }),
      },
      f.lifetime,
    );
  try {
    await expect(shortcut('foreign-root')).rejects.toThrow();
    await expect(
      shortcut(f.root.nativeSessionId, false, {
        ...f.context,
        organizationId: randomUUID(),
      }),
    ).rejects.toThrow();
    expect(write).not.toHaveBeenCalled();
    const active = await shortcut(f.root.nativeSessionId);
    expect(await active.json()).toMatchObject({
      result: {
        ok: false,
        error: { code: 'workspace/session-active', details: { activity } },
      },
    });
    const completed = await shortcut(f.root.nativeSessionId, true);
    expect(await completed.json()).toMatchObject({
      result: {
        ok: true,
        value: { archivedSessionIds: [f.root.nativeSessionId] },
      },
    });
    expect(history.archive).toHaveBeenLastCalledWith(
      f.root.nativeSessionId,
      true,
      true,
      expect.any(AbortSignal),
      beforeNativeWrite,
    );
    expect(write).toHaveBeenCalledTimes(2);
    expect(beforeNativeWrite).toHaveBeenCalledTimes(2);
    expect(f.rpc).not.toHaveBeenCalled();
  } finally {
    write.mockReset();
    session.mockReset();
    source.mockReset();
    f.ownerLifetime.abort();
    await f.owner.close();
  }
});

it.each(['replacement', 'shutdown'] as const)(
  'withdraws the old document after Host %s as unavailable',
  async (reason) => {
    const f = await fixture();
    try {
      if (reason === 'replacement') {
        f.runningControl.mockResolvedValue({
          host: { ...f.host, generation: randomUUID() },
          jobId: f.jobId,
        });
        await expect(
          f.document.assertCurrent(f.context, f.lifetime),
        ).rejects.toBeInstanceOf(DEntryNativeUnavailable);
        expect(await f.owner.lookup(f.accountId)).toBeUndefined();
        expect(f.owner.expired?.(f.accountId)).toMatchObject({
          personId: f.context.actor.id,
          loginSessionId: f.context.sessionId,
          scope: f.document.scope,
        });
      } else {
        f.ownerLifetime.abort();
        expect(() => f.owner.lookup(f.accountId)).toThrow(
          DEntryNativeUnavailable,
        );
      }
      expect(f.document.revoked.reason).toBeInstanceOf(DEntryNativeUnavailable);
      await vi.waitFor(() => expect(f.close).toHaveBeenCalledOnce());
    } finally {
      await f.owner.close();
    }
  },
);

it(
  'joins one admitted cold start across requests after the initiating browser disconnects',
  { timeout: 15_000 },
  async () => {
    const f = await fixture();
    if (!f.owner.prepare) throw Error('Missing account preparation');
    const selection = {
      workspaceId: f.root.workspaceId,
      employeeInstanceId: f.root.employeeInstanceId,
      threadId: f.root.threadId,
    };
    const request = new AbortController();
    const boot = deferred<void>();
    f.start.mockReturnValueOnce(boot.promise);
    f.resolve.mockRejectedValue(new PersonVmError('LEASE_CONFLICT'));
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
      f.identity,
    );
    try {
      await expect(
        f.owner.prepare(f.context, { selection }, request.signal),
      ).resolves.toEqual({ state: 'preparing' });
      expect(f.start).toHaveBeenCalledTimes(1);
      request.abort();
      const [, startupSignal] = f.start.mock.calls[0]!;
      expect(startupSignal.aborted).toBe(false);
      const refreshedLogin = { ...f.context, sessionId: randomUUID() };
      await expect(
        f.owner.prepare(refreshedLogin, { selection }, f.lifetime),
      ).resolves.toEqual({ state: 'preparing' });
      expect(f.start).toHaveBeenCalledTimes(1);
      expect(database.requireDEntryAccountStartupIdentity).toHaveBeenCalledWith(
        refreshedLogin,
        selection,
      );
      vi.mocked(
        database.requireDEntryAccountStartupIdentity,
      ).mockRejectedValueOnce(
        new database.DataAccessError('authorization_denied'),
      );
      await expect(
        f.owner.prepare(refreshedLogin, { selection }, f.lifetime),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      f.resolve.mockResolvedValue(f.host);
      boot.resolve();
      await expect(
        f.owner.prepare(refreshedLogin, { selection }, f.lifetime),
      ).resolves.toEqual({ state: 'ready' });
      expect(f.start).toHaveBeenCalledTimes(1);
    } finally {
      boot.resolve();
      vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
      await f.owner.close();
    }
  },
);

it('keeps the wake demand after idle stop owns the VM lease and the page disconnects', async () => {
  const f = await fixture();
  if (!f.owner.prepare) throw Error('Missing account preparation');
  const selection = {
    workspaceId: f.root.workspaceId,
    employeeInstanceId: f.root.employeeInstanceId,
    threadId: f.root.threadId,
  };
  const request = new AbortController();
  const restarted = deferred<void>();
  f.resolve.mockRejectedValue(new PersonVmError('LEASE_CONFLICT'));
  f.start.mockRejectedValueOnce(new PersonVmError('LEASE_CONFLICT'));
  f.start.mockImplementationOnce(async (context, signal) => {
    expect(context.sessionId).toBe(f.context.sessionId);
    expect(signal.aborted).toBe(false);
    restarted.resolve();
  });
  vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
    f.identity,
  );
  try {
    await expect(
      f.owner.prepare(f.context, { selection }, request.signal),
    ).resolves.toEqual({ state: 'preparing' });
    request.abort();
    await restarted.promise;
    expect(f.start).toHaveBeenCalledTimes(2);
  } finally {
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
    await f.owner.close();
  }
});

it('keeps a first-entry wake through an idle lease without waiting for a second request', async () => {
  const f = await fixture();
  if (!f.owner.firstEntry) throw Error('Missing first entry');
  const request = new AbortController();
  const resumed = deferred<void>();
  f.resolve.mockRejectedValue(new PersonVmError('NOT_FOUND'));
  f.start
    .mockRejectedValueOnce(new PersonVmError('LEASE_CONFLICT'))
    .mockImplementationOnce(async (context, signal) => {
      expect(context.sessionId).toBe(f.context.sessionId);
      expect(signal.aborted).toBe(false);
      f.resolve.mockResolvedValue(f.host);
      resumed.resolve();
    });
  vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);
  try {
    await expect(
      f.owner.firstEntry(
        f.context,
        {
          workspaceId: f.root.workspaceId,
          phase: 'prepare',
        },
        request.signal,
      ),
    ).resolves.toEqual({ state: 'preparing' });
    request.abort();
    await resumed.promise;
    expect(f.start).toHaveBeenCalledTimes(2);
  } finally {
    vi.mocked(database.isDEntryFirstEmployee).mockReset();
    await f.owner.close();
  }
});

it.each(['first account', 'retained employee account'] as const)(
  'keeps a %s queued under host memory pressure and a full resident budget',
  { timeout: 20_000 },
  async (mode) => {
    let pressure: 'critical' | 'warn' = 'critical';
    const gate = createMemoryGate({
      sampleMs: 0,
      settings: memoryGateSettings({}),
      read: async () => ({
        availableBytes: 1967 * 1024 * 1024,
        source: 'memorystatus',
        pressure,
      }),
      log() {},
    });
    const f = await fixture((signal, ready) =>
      waitForVmStartupMemory(gate, signal, ready),
    );
    const selection = {
      workspaceId: f.root.workspaceId,
      employeeInstanceId: f.root.employeeInstanceId,
      threadId: f.root.threadId,
    };
    const prepare = (signal: AbortSignal) =>
      mode === 'first account'
        ? f.owner.firstEntry!(
            f.context,
            { phase: 'prepare', workspaceId: selection.workspaceId },
            signal,
          )
        : f.owner.prepare!(f.context, { selection }, signal);
    const original = new AbortController();
    f.resolve.mockRejectedValue(new PersonVmError('RUNTIME_NOT_READY'));
    f.start
      .mockRejectedValueOnce(new PersonVmHostCapacityUnavailable())
      .mockImplementation(async (_, signal) => {
        signal.throwIfAborted();
        f.resolve.mockResolvedValue(f.host);
      });
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
      f.identity,
    );
    vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    try {
      await expect(prepare(original.signal)).resolves.toEqual({
        state: 'preparing',
      });
      original.abort();
      await expect(prepare(f.lifetime)).resolves.toEqual({
        state: 'preparing',
      });
      expect(f.start).not.toHaveBeenCalled();
      expect(timeout.mock.calls.some(([, ms]) => ms === 300_000)).toBe(false);
      pressure = 'warn';
      await expect
        .poll(() => f.start.mock.calls.length, { timeout: 5_000 })
        .toBe(1);
      await expect(prepare(f.lifetime)).resolves.toMatchObject({
        state: 'ready',
      });
      expect(f.start).toHaveBeenCalledTimes(2);
    } finally {
      await f.owner.close();
      timeout.mockRestore();
      vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
      vi.mocked(database.isDEntryFirstEmployee).mockReset();
    }
  },
);

it('reuses a ready empty-account Host while memory admission is paused', async () => {
  const wait = vi.fn(() => Promise.reject(Error('still queued')));
  const f = await fixture(wait);
  vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);
  try {
    const prepare = () =>
      f.owner.firstEntry!(
        f.context,
        { workspaceId: f.root.workspaceId, phase: 'prepare' },
        f.lifetime,
      );
    await expect.poll(prepare).toMatchObject({ state: 'ready' });
    expect(wait).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
  } finally {
    vi.mocked(database.isDEntryFirstEmployee).mockReset();
    await f.owner.close();
  }
});

it.each(['ready', 'failed'] as const)(
  'resolves a retained running Host as %s while new VM admission is paused',
  async (state) => {
    const wait = vi.fn(() => Promise.reject(Error('cold path used')));
    const resume =
      vi.fn<
        NonNullable<
          Parameters<
            typeof createStageAAccountWorkbenchOwner
          >[0]['resumeRunningVm']
        >
      >();
    const f = await fixture(wait, resume);
    f.resolve.mockRejectedValue(new EgressError('STALE_BINDING'));
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
      f.identity,
    );
    if (state === 'ready') {
      resume.mockImplementation(async () => {
        f.resolve.mockResolvedValue(f.host);
        return true;
      });
    } else resume.mockRejectedValue(new PersonVmAccountAttestationFailed());
    const prepare = () =>
      f.owner.prepare!(
        f.context,
        {
          selection: {
            workspaceId: f.root.workspaceId,
            employeeInstanceId: f.root.employeeInstanceId,
            threadId: f.root.threadId,
          },
        },
        f.lifetime,
      );
    try {
      await expect(prepare()).resolves.toEqual({ state: 'preparing' });
      await expect.poll(prepare).toEqual({ state });
      expect(resume).toHaveBeenCalledExactlyOnceWith(
        f.context,
        expect.any(AbortSignal),
        f.identity,
        expect.any(Object),
      );
      expect(wait).not.toHaveBeenCalled();
      expect(f.start).not.toHaveBeenCalled();
    } finally {
      vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
      await f.owner.close();
    }
  },
);

it.each(['native inspection', 'gateway fence'] as const)(
  'bounds the retained %s without waiting for cold admission',
  async (source) => {
    const wait = vi.fn(async () => {});
    const entered = deferred<AbortSignal>();
    const joined = deferred<void>();
    const f = await fixture(wait, async (_, signal) => {
      entered.resolve(signal);
      if (source === 'gateway fence') {
        await joined.promise;
        throw new PersonVmError('LEASE_CONFLICT');
      }
      return delay(3_600_000, false, { signal, ref: false });
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    f.resolve.mockRejectedValue(new EgressError('STALE_BINDING'));
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
      f.identity,
    );
    const prepare = () =>
      f.owner.prepare!(
        f.context,
        {
          selection: {
            workspaceId: f.root.workspaceId,
            employeeInstanceId: f.root.employeeInstanceId,
            threadId: f.root.threadId,
          },
        },
        f.lifetime,
      );
    try {
      await expect(prepare()).resolves.toEqual({ state: 'preparing' });
      const attempt = await entered.promise;
      await vi.advanceTimersByTimeAsync(299_999);
      expect(attempt.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempt.reason).toMatchObject({ name: 'TimeoutError' });
      joined.resolve();
      vi.useRealTimers();
      await expect.poll(prepare).toEqual({ state: 'failed' });
      expect(wait).not.toHaveBeenCalled();
      expect(f.start).not.toHaveBeenCalled();
    } finally {
      joined.resolve();
      vi.useRealTimers();
      vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
      await f.owner.close();
    }
  },
);

it(
  'observes a recovered Host while the account is still queued for memory',
  { timeout: 10_000 },
  async () => {
    const observedPressure = deferred<void>();
    const gate = createMemoryGate({
      settings: memoryGateSettings({}),
      read: async () => {
        observedPressure.resolve();
        return {
          availableBytes: 1967 * 1024 * 1024,
          source: 'memorystatus',
          pressure: 'critical',
        };
      },
      log() {},
    });
    const f = await fixture((signal, ready) =>
      waitForVmStartupMemory(gate, signal, ready),
    );
    const selection = {
      workspaceId: f.root.workspaceId,
      employeeInstanceId: f.root.employeeInstanceId,
      threadId: f.root.threadId,
    };
    const prepare = () =>
      f.owner.prepare!(f.context, { selection }, f.lifetime);
    f.resolve.mockRejectedValue(new PersonVmError('RUNTIME_NOT_READY'));
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
      f.identity,
    );
    try {
      await expect(prepare()).resolves.toEqual({ state: 'preparing' });
      await observedPressure.promise;
      f.resolve.mockResolvedValue(f.host);
      await expect
        .poll(prepare, { timeout: 5_000 })
        .toEqual({ state: 'ready' });
      expect(f.start).not.toHaveBeenCalled();
    } finally {
      vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
      await f.owner.close();
    }
  },
);

it.each([
  {
    endpoint: 'session/rename',
    args: { request: { sessionId: 'native-root', title: 'Renamed' } },
  },
  {
    endpoint: 'settings/mutate',
    args: {
      ns: 'ui-theme',
      ops: [{ op: 'set', path: ['preference'], value: 'light' }],
    },
  },
  {
    endpoint: 'settings/mutate',
    args: {
      ns: 'ui-chat',
      ops: [{ op: 'set', path: ['performanceUsage'], value: 'detailed' }],
    },
  },
])(
  'retires the account document only after its admitted $endpoint settles',
  async ({ endpoint, args }) => {
    const { owner, accountId, document, context, lifetime, reply, rpc, close } =
      await fixture();
    try {
      const request = {
        accountId,
        endpoint,
        envelope: JSON.stringify({
          type: 'client-request',
          rpcId: 'fixture-write',
          method: endpoint,
          payload: { args },
        }),
      };
      const written = document.rpc(context, request, document.revoked);
      const retiring = document.retire!();
      await Promise.resolve();
      expect(await owner.lookup(accountId)).toBeUndefined();
      expect(document.revoked.aborted).toBe(false);
      expect(close).not.toHaveBeenCalled();
      expect(() => document.rpc(context, request, lifetime)).toThrow();
      expect(rpc).toHaveBeenCalledOnce();
      const accepted = Response.json({ title: 'Renamed', seq: 7 });
      reply.resolve(accepted);
      await expect(written).resolves.toBe(accepted);
      await retiring;
      expect(document.revoked.aborted).toBe(true);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      reply.resolve(Response.json(null));
      await owner.close();
    }
  },
);

it('does not give a delayed selection snapshot a newer revision than a later directory read', async () => {
  const { owner, document, context, lifetime, root, directory } =
    await fixture();
  const started = deferred<void>();
  const release = deferred<void>();
  vi.mocked(database.prepareDEntryAccountThread).mockResolvedValueOnce({
    chosen: root,
    identity: { ...root, employeeRevision: 1, employeeVersionId: randomUUID() },
  });
  vi.mocked(database.readDEntryAccountDirectory)
    .mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return directory;
    })
    .mockResolvedValueOnce(directory);
  const selecting = document.select(
    context,
    { accountId: document.scope.accountId, selection: root },
    lifetime,
  );
  try {
    await started.promise;
    const updated = await document.directory(context, lifetime);
    release.resolve();
    expect((await selecting).directory.revision).toBeLessThan(updated.revision);
  } finally {
    release.resolve();
    await Promise.allSettled([selecting]);
    await owner.close();
  }
});

it('updates the carrier for a committed selection and a current status directory', async () => {
  const f = await fixture();
  const selected = {
    ...f.root,
    threadId: randomUUID(),
    nativeSessionId: 'new',
  };
  const directory = { ...f.directory, roots: [f.root, selected] };
  const select = () =>
    f.document.select(
      f.context,
      { accountId: f.accountId, selection: selected },
      f.lifetime,
      publish,
    );
  const publish = vi.fn<NonNullable<Parameters<typeof f.document.select>[3]>>();
  function prepare() {
    vi.mocked(database.prepareDEntryAccountThread).mockResolvedValueOnce({
      chosen: selected,
      identity: { ...f.identity, threadId: selected.threadId },
    });
    f.openWorkbenchRoot.mockResolvedValueOnce(selected);
    vi.mocked(database.readDEntryAccountDirectory).mockResolvedValueOnce(
      directory,
    );
  }
  try {
    const denied = new database.DataAccessError('authorization_denied');
    prepare();
    publish.mockRejectedValueOnce(denied);
    await expect(select()).rejects.toBe(denied);
    expect(f.didPublishDirectory).not.toHaveBeenCalled();
    expect(f.setSelection).not.toHaveBeenCalled();
    prepare();
    publish.mockImplementationOnce(async (_result, commit) => {
      expect(f.didPublishDirectory).not.toHaveBeenCalled();
      commit();
      expect(f.didPublishDirectory).not.toHaveBeenCalled();
    });
    const { directory: selectedDirectory } = await select();
    expect(f.didPublishDirectory).toHaveBeenCalledExactlyOnceWith(
      selectedDirectory,
    );
    expect(f.setSelection).toHaveBeenCalledExactlyOnceWith(
      selected,
      selectedDirectory.revision,
    );
    vi.mocked(database.readDEntryAccountDirectory).mockResolvedValueOnce({
      ...directory,
      roots: [selected],
    });
    const status = await f.document.directory(f.context, f.lifetime);
    expect(status.revision).toBeGreaterThan(selectedDirectory.revision);
    expect(f.didPublishDirectory.mock.calls.map(([value]) => value)).toEqual([
      selectedDirectory,
      status,
    ]);
  } finally {
    await f.owner.close();
  }
});

it('reuses the authenticated Guest enrollment for creation and selection until the employee revision changes', async () => {
  const enrollEmployee = vi.fn(async () => 'native-workspace');
  const control = {
    revoked: new AbortController().signal,
    sessions: {} as WorkbenchControl['sessions'],
    enrollEmployee,
  };
  const open = vi.fn();
  const create = vi
    .spyOn(sessionAuthority, 'createEmployeeSessionAuthority')
    .mockReturnValue({ open } as unknown as ReturnType<
      typeof sessionAuthority.createEmployeeSessionAuthority
    >);
  const f = await fixture(undefined, undefined, {
    control,
    checkWorkbenchRoute: async (
      { host, jobId },
      _binding,
      active,
      check,
      _observe,
      read,
    ) => {
      await check(
        { ...control, host, jobId } as unknown as WorkbenchControl,
        active,
      );
      if (read) await read({} as Parameters<typeof read>[0], active);
    },
  });
  try {
    const selections = [
      [1, true],
      [1, false],
      [2, true],
    ] as const;
    for (const [index, [employeeRevision, create]] of selections.entries()) {
      const created = {
        ...f.root,
        threadId: randomUUID(),
        nativeSessionId: 'blank-' + index,
      };
      vi.mocked(database.prepareDEntryAccountThread).mockResolvedValueOnce({
        chosen: created,
        identity: {
          ...f.identity,
          threadId: created.threadId,
          employeeRevision,
        },
      });
      vi.mocked(database.readDEntryAccountDirectory).mockResolvedValueOnce({
        ...f.directory,
        roots: [f.root, created],
      });
      open.mockResolvedValueOnce({ nativeSessionId: created.nativeSessionId });
      await expect(
        f.document.select(
          f.context,
          {
            accountId: f.accountId,
            selection: {
              workspaceId: f.root.workspaceId,
              employeeInstanceId: f.root.employeeInstanceId,
              ...(!create && { threadId: created.threadId }),
            },
            ...(create && { operationId: created.threadId }),
          },
          f.lifetime,
        ),
      ).resolves.toMatchObject({ threadId: created.threadId });
      expect(enrollEmployee).toHaveBeenCalledTimes(
        employeeRevision === 2 ? 1 : 0,
      );
      expect(open.mock.calls[index]?.[2]).toMatchObject({
        threadId: created.threadId,
        nativeWorkspaceId: f.root.nativeWorkspaceId,
      });
    }
    expect(create).toHaveBeenLastCalledWith(control.sessions, f.host, true);
    expect(f.openWorkbenchRoot).toHaveBeenCalledOnce();
    expect(f.runningControl).toHaveBeenCalledOnce();
  } finally {
    create.mockRestore();
    await f.owner.close();
  }
});

it.each([false, true])(
  'checks the creation source on every full refresh during native handoff (reused draft: %s)',
  async (reuse) => {
    const f = await fixture();
    const created = {
      ...f.root,
      threadId: randomUUID(),
      nativeSessionId: 'created',
    };
    const { workspaceId, employeeInstanceId } = f.root;
    const selection = { workspaceId, employeeInstanceId };
    const opening = reuse
      ? {
          selection: { ...selection, threadId: created.threadId },
          draft: true as const,
        }
      : { selection, operationId: created.threadId };
    const read = vi.mocked(database.readDEntryAccountDirectory);
    const prepare = (root: DEntryAccountWorkbenchRoot) => {
      vi.mocked(database.prepareDEntryAccountThread).mockResolvedValueOnce({
        chosen: root,
        identity: { ...f.identity, threadId: root.threadId },
      });
      f.openWorkbenchRoot.mockResolvedValueOnce(root);
    };
    try {
      prepare(created);
      read.mockResolvedValueOnce({ ...f.directory, roots: [f.root, created] });
      await f.document.select(
        f.context,
        {
          accountId: f.accountId,
          ...opening,
        },
        f.lifetime,
      );
      read.mockResolvedValueOnce({ ...f.directory, roots: [f.root, created] });
      const refresh = () => f.document.directory(f.context, f.lifetime);
      expect((await refresh()).roots).toEqual([f.root, created]);
      expect(read.mock.lastCall?.[4]?.retainThreadId).toBe(f.root.threadId);
      prepare(created);
      read.mockResolvedValueOnce({ ...f.directory, roots: [f.root, created] });
      await f.document.select(
        f.context,
        {
          accountId: f.accountId,
          ...opening,
        },
        f.lifetime,
      );
      expect(read.mock.lastCall?.[4]?.retainThreadId).toBe(f.root.threadId);
      read.mockResolvedValueOnce({ ...f.directory, roots: [created] });
      expect((await refresh()).roots).toEqual([created]);
      expect(read.mock.lastCall?.[4]?.retainThreadId).toBe(f.root.threadId);
      const next = {
        ...created,
        threadId: randomUUID(),
        nativeSessionId: 'next',
      };
      prepare(next);
      read.mockResolvedValueOnce({ ...f.directory, roots: [created, next] });
      await f.document.select(
        f.context,
        { accountId: f.accountId, selection: next },
        f.lifetime,
      );
      read.mockResolvedValueOnce({ ...f.directory, roots: [next] });
      expect((await refresh()).roots).toEqual([next]);
      expect(read.mock.lastCall?.[4]?.retainThreadId).toBeUndefined();
    } finally {
      await f.owner.close();
    }
  },
);

it.each(['transactional', 'standard'] as const)(
  'reads the creation anchor and active selection together after %s authority waits',
  async (branch) => {
    const held = deferred<void>();
    const releaseRead = deferred<void>();
    const beforeCommit = deferred<void>();
    const releaseCommit = deferred<void>();
    let holdNextCheck = false;
    async function holdStatus() {
      if (!holdNextCheck) return;
      holdNextCheck = false;
      held.resolve();
      await releaseRead.promise;
    }
    const transactional = branch === 'transactional';
    const f = await fixture(undefined, undefined, {
      checkWorkbenchRoute: transactional
        ? async (_expected, _binding, active, _check, _observe, read) => {
            await holdStatus();
            if (read) await read({} as Parameters<typeof read>[0], active);
          }
        : undefined,
    });
    if (!transactional)
      f.runningControl.mockImplementation(async () => {
        await holdStatus();
        return { host: f.host, jobId: f.jobId };
      });
    const { workspaceId, employeeInstanceId } = f.root;
    const created = {
      ...f.root,
      threadId: randomUUID(),
      nativeSessionId: 'created-while-refresh-held',
    };
    const read = vi.mocked(database.readDEntryAccountDirectory);
    vi.mocked(database.prepareDEntryAccountThread).mockResolvedValueOnce({
      chosen: created,
      identity: { ...f.identity, threadId: created.threadId },
    });
    f.openWorkbenchRoot.mockResolvedValueOnce(created);
    read.mockResolvedValueOnce({ ...f.directory, roots: [f.root, created] });
    read.mockImplementationOnce(
      async (_context, target, _vm, _active, options) => {
        expect(target.threadId).toBe(created.threadId);
        return {
          ...f.directory,
          roots:
            options?.retainThreadId === f.root.threadId
              ? [f.root, created]
              : [created],
        };
      },
    );
    const creating = f.document.select(
      f.context,
      {
        accountId: f.accountId,
        selection: { workspaceId, employeeInstanceId },
        operationId: created.threadId,
      },
      f.lifetime,
      async (_receipt, commit) => {
        beforeCommit.resolve();
        await releaseCommit.promise;
        commit();
      },
    );
    let refreshing: Promise<DEntryAccountDirectory> | undefined;
    try {
      await beforeCommit.promise;
      holdNextCheck = true;
      refreshing = f.document.directory(f.context, f.lifetime);
      await held.promise;
      releaseCommit.resolve();
      const receipt = await creating;
      releaseRead.resolve();
      const status = await refreshing;
      expect(status.revision).toBeGreaterThan(receipt.directory.revision);
      expect(status.roots).toEqual([f.root, created]);
    } finally {
      releaseCommit.resolve();
      releaseRead.resolve();
      await Promise.allSettled([creating, refreshing]);
      await f.owner.close();
    }
  },
);

it('publishes a late first-prompt ACK without retaking the selected session', async () => {
  const connected = deferred<void>();
  const disconnected = deferred<void>();
  const delivered = deferred<DEntryAccountDirectory>();
  const f = await fixture(undefined, undefined, {
    mux() {
      connected.resolve();
      return disconnected.promise;
    },
  });
  const stopTasks = vi.fn(async () => {});
  vi.mocked(database.subscribeDEntryTaskWakeups).mockReturnValueOnce(stopTasks);
  vi.mocked(database.subscribeDEntryEmployeeArchive).mockResolvedValueOnce(
    async () => {},
  );
  const original = {
    ...f.root,
    threadId: randomUUID(),
    nativeSessionId: 'draft-native-root',
  };
  const initial = f.directory;
  const accepted = { ...initial, roots: [...initial.roots, original] };
  const reads = vi.mocked(database.readDEntryAccountDirectory);
  reads.mockResolvedValueOnce(initial);
  const connection = new AbortController();
  const mux = f.document.mux({
    signal: connection.signal,
    current: async () => f.context,
    incoming: (async function* () {})(),
    async send() {},
    async publish(result) {
      const snapshot = await result;
      if (snapshot.roots.some((root) => root.threadId === original.threadId))
        delivered.resolve(snapshot);
    },
  });
  try {
    await connected.promise;
    const selection = {
      workspaceId: f.root.workspaceId,
      employeeInstanceId: f.root.employeeInstanceId,
    };
    // A4 acknowledges the draft only after history has taken focus.
    vi.mocked(database.prepareDEntryAccountThread)
      .mockResolvedValueOnce({
        chosen: { ...selection, threadId: original.threadId },
        identity: { ...f.identity, threadId: original.threadId },
      })
      .mockResolvedValueOnce({
        chosen: { ...selection, threadId: f.root.threadId },
        identity: f.identity,
      });
    f.openWorkbenchRoot.mockResolvedValueOnce(original);
    reads
      .mockResolvedValueOnce({ ...initial, roots: [original, f.root] })
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(accepted);
    await f.document.select(
      f.context,
      {
        accountId: f.accountId,
        selection,
        operationId: original.threadId,
        draft: true,
      },
      f.lifetime,
    );
    await f.document.select(
      f.context,
      {
        accountId: f.accountId,
        selection: { ...selection, threadId: f.root.threadId },
      },
      f.lifetime,
    );
    const wake = vi.mocked(database.subscribeDEntryTaskWakeups).mock
      .lastCall![1];
    wake.receive({
      personId: f.identity.personId,
      kind: 'receipt',
      taskId: randomUUID(),
      acceptedThreadId: original.threadId,
    });
    const snapshot = await delivered.promise;
    expect(snapshot.taskStatusFor).toBeUndefined();
    expect(snapshot.roots).toEqual([f.root, original]);
    expect(f.setSelection.mock.calls.map(([root]) => root.threadId)).toEqual([
      original.threadId,
      f.root.threadId,
    ]);
    expect(reads.mock.lastCall?.[1]).toMatchObject({
      threadId: f.root.threadId,
    });
  } finally {
    connection.abort();
    disconnected.resolve();
    await Promise.allSettled([mux]);
    await f.owner.close();
  }
});

it('waits for an older in-flight directory after the newest reservation fails', async () => {
  const connected = deferred<void>();
  const disconnected = deferred<void>();
  const reading = deferred<void>();
  const release = deferred<void>();
  const delivered = deferred<DEntryAccountDirectory>();
  let granted: string[] = [];
  const taskSubscription = vi.mocked(database.subscribeDEntryTaskWakeups);
  vi.mocked(database.subscribeDEntryEmployeeArchive).mockResolvedValueOnce(
    async () => {},
  );
  taskSubscription.mockReturnValueOnce(async () => {});
  const f = await fixture(undefined, undefined, {
    publishedDirectoryRootIds: () => granted,
    mux() {
      connected.resolve();
      return disconnected.promise;
    },
  });
  granted = [f.root.nativeSessionId];
  const directoryReads = vi.mocked(database.readDEntryAccountDirectory);
  const resultRead = vi.fn(async () => f.directory);
  directoryReads
    .mockResolvedValueOnce(f.directory)
    .mockImplementationOnce(async () => {
      reading.resolve();
      await release.promise;
      return f.directory;
    })
    .mockRejectedValueOnce(Error('newest directory dropped'))
    .mockImplementationOnce(resultRead);
  const connection = new AbortController();
  const mux = f.document.mux({
    signal: connection.signal,
    current: async () => f.context,
    incoming: (async function* () {})(),
    async send() {},
    async publish(result) {
      const snapshot = await result;
      if (snapshot.taskStatusFor) delivered.resolve(snapshot);
    },
  });
  try {
    await connected.promise;
    const older = f.document.directory(f.context, f.lifetime);
    await reading.promise;
    await expect(f.document.directory(f.context, f.lifetime)).rejects.toThrow(
      'newest directory dropped',
    );
    taskSubscription.mock.lastCall![1].receive({
      personId: f.identity.personId,
      kind: 'settled',
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(resultRead).not.toHaveBeenCalled();
    release.resolve();
    expect((await delivered.promise).revision).toBe((await older).revision);
    expect(resultRead).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    connection.abort();
    disconnected.resolve();
    await Promise.allSettled([mux]);
    await f.owner.close();
  }
});

it.each([true, false])(
  'replays a superseded task wake with a newer publication succeeding=%s',
  async (succeeds) => {
    const connected = deferred<void>();
    const disconnected = deferred<void>();
    const reading = deferred<void>();
    const release = deferred<void>();
    const delivered = deferred<DEntryAccountDirectory>();
    let granted: string[] = [];
    const archiveSubscription = vi.mocked(
      database.subscribeDEntryEmployeeArchive,
    );
    const taskSubscription = vi.mocked(database.subscribeDEntryTaskWakeups);
    archiveSubscription.mockResolvedValueOnce(async () => {});
    taskSubscription.mockReturnValueOnce(async () => {});
    const f = await fixture(undefined, undefined, {
      publishedDirectoryRootIds: () => granted,
      mux() {
        connected.resolve();
        return disconnected.promise;
      },
    });
    const directoryReads = vi.mocked(database.readDEntryAccountDirectory);
    granted = [f.root.nativeSessionId];
    const newId = 'another-granted-root';
    const connection = new AbortController();
    const published: DEntryAccountDirectory[] = [];
    directoryReads
      .mockResolvedValueOnce(f.directory)
      .mockImplementationOnce(
        async (_context, _selection, _vm, _signal, query) => {
          expect(query?.nativeSessionIds).toEqual([f.root.nativeSessionId]);
          reading.resolve();
          await release.promise;
          return f.directory;
        },
      )
      .mockImplementationOnce(async () => {
        if (!succeeds) throw Error('Reserved directory did not publish');
        return f.directory;
      })
      .mockImplementationOnce(
        async (_context, _selection, _vm, _signal, query) => {
          expect(query?.nativeSessionIds).toEqual([
            succeeds ? newId : f.root.nativeSessionId,
          ]);
          return f.directory;
        },
      );
    const mux = f.document.mux({
      signal: connection.signal,
      current: async () => f.context,
      incoming: (async function* () {})(),
      async send() {},
      async publish(result) {
        const snapshot = await result;
        published.push(snapshot);
        if (snapshot.taskStatusFor) delivered.resolve(snapshot);
      },
    });
    try {
      await connected.promise;
      const wake = taskSubscription.mock.lastCall![1];
      wake.receive({ personId: f.identity.personId, kind: 'settled' });
      await reading.promise;
      const status = f.document.directory(f.context, f.lifetime);
      let latest: DEntryAccountDirectory;
      if (succeeds) {
        latest = await status;
        granted = [newId];
      } else {
        await expect(status).rejects.toThrow(
          'Reserved directory did not publish',
        );
        latest = published[0]!;
      }
      release.resolve();
      expect(await delivered.promise).toMatchObject({
        revision: latest.revision,
        taskStatusFor: [succeeds ? newId : f.root.nativeSessionId],
      });
      expect(published).toHaveLength(2);
    } finally {
      release.resolve();
      connection.abort();
      disconnected.resolve();
      await Promise.allSettled([mux]);
      await f.owner.close();
    }
  },
);

async function brandMediaFixture() {
  const f = await fixture();
  const connection = new AbortController();
  const identities = new Map([[f.root.threadId, f.identity]]);
  const held = vi.mocked(database.assertDEntryAccountHostReader).mockReset();
  const cutover = vi
    .mocked(database.assertDEntryBrandMediaCutoverAdmission)
    .mockReset();
  const snapshot = vi
    .mocked(database.publishDEntryBrandMediaBootstrap)
    .mockReset()
    .mockImplementation(
      async (_context, root, _calendar, signal, pinHost, deliver) => {
        await pinHost({} as Parameters<typeof pinHost>[0]);
        const identity = identities.get(root.threadId)!;
        await deliver(
          {
            identity: { ...identity, threadId: root.threadId },
            bindingRevision: 3,
            context: {
              brands: [],
              truncated: false,
              publicationPlatforms: ['wechat', 'xiaohongshu'],
            },
            calendar: { view: 'calendar', items: [], complete: true },
            root,
          },
          () => signal.throwIfAborted(),
        );
      },
    );
  const publish = vi.fn<
    Parameters<NonNullable<typeof f.document.brandMediaBootstrap>>[3]
  >((_, assertLive) => assertLive());
  const { workspaceId, employeeInstanceId, threadId } = f.root;
  const selection = { workspaceId, employeeInstanceId, threadId };
  const bootstrap = (target: DEntrySelectionInput = selection) =>
    f.document.brandMediaBootstrap!(
      f.context,
      { selection: target, calendar: { month: '2026-11', timezone: 'UTC' } },
      connection.signal,
      publish,
    );
  function anotherEmployee() {
    const root = {
      ...f.root,
      employeeInstanceId: randomUUID(),
      threadId: randomUUID(),
      nativeSessionId: 'second-native-root',
    };
    const { workspaceId, employeeInstanceId, threadId } = root;
    const selection = { workspaceId, employeeInstanceId, threadId };
    const identity = {
      ...f.identity,
      ...selection,
      employeeVersionId: randomUUID(),
    };
    vi.mocked(database.prepareDEntryAccountThread).mockResolvedValueOnce({
      chosen: selection,
      identity,
    });
    f.openWorkbenchRoot.mockResolvedValueOnce(root);
    identities.set(threadId, identity);
    return { root, identity, selection };
  }
  return {
    ...f,
    connection,
    selection,
    bootstrap,
    publish,
    held,
    cutover,
    snapshot,
    anotherEmployee,
  };
}

it('bootstraps an already focused BrandMedia employee once without opening a root or selecting again', async () => {
  const f = await brandMediaFixture();
  try {
    const opens = vi.mocked(database.prepareDEntryAccountThread).mock.calls
      .length;
    const directories = vi.mocked(database.readDEntryAccountDirectory).mock
      .calls.length;
    await f.bootstrap();
    expect(database.prepareDEntryAccountThread).toHaveBeenCalledTimes(opens);
    expect(database.readDEntryAccountDirectory).toHaveBeenCalledTimes(
      directories,
    );
    expect(f.openWorkbenchRoot).toHaveBeenCalledOnce();
    expect(f.setSelection).not.toHaveBeenCalled();
    expect(f.snapshot).toHaveBeenCalledExactlyOnceWith(
      f.context,
      f.root,
      { month: '2026-11', timezone: 'UTC' },
      expect.any(AbortSignal),
      expect.any(Function),
      expect.any(Function),
    );
    expect(f.publish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        root: f.root,
        identity: f.identity,
        bindingRevision: 3,
      }),
      expect.any(Function),
    );
    expect(f.held).toHaveBeenCalledExactlyOnceWith({}, f.host, f.jobId);
    expect(f.cutover).toHaveBeenCalledExactlyOnceWith({});
  } finally {
    await f.owner.close();
  }
});

it('prepares a second employee once and sets focus only while publishing its own BrandMedia receipt', async () => {
  const f = await brandMediaFixture();
  try {
    const next = f.anotherEmployee();
    vi.mocked(database.readDEntryAccountDirectory).mockResolvedValueOnce(
      f.directory,
    );
    const previous = await f.document.directory(f.context, f.lifetime);
    f.publish.mockImplementationOnce((view, assertLive) => {
      expect(view.identity).toEqual(next.identity);
      expect(view.root).toEqual(next.root);
      expect(f.setSelection).not.toHaveBeenCalled();
      assertLive();
      expect(f.setSelection).toHaveBeenCalledExactlyOnceWith(
        next.root,
        previous.revision,
      );
    });
    await f.bootstrap(next.selection);
    expect(f.openWorkbenchRoot).toHaveBeenCalledTimes(2);
    await f.bootstrap(next.selection);
    expect(f.openWorkbenchRoot).toHaveBeenCalledTimes(2);
    expect(f.publish.mock.lastCall?.[0].root).toEqual(next.root);
    expect(f.setSelection).toHaveBeenCalledOnce();
  } finally {
    await f.owner.close();
  }
});

it('resolves an existing thread before preparing a different BrandMedia employee without an explicit thread', async () => {
  const f = await brandMediaFixture();
  try {
    const next = f.anotherEmployee();
    const { workspaceId, employeeInstanceId, threadId } = next.selection;
    const selection = { workspaceId, employeeInstanceId };
    const lookup = vi
      .mocked(database.findExistingDEntryAccountThread)
      .mockReset()
      .mockResolvedValueOnce(threadId);
    await f.bootstrap(selection);
    expect(lookup).toHaveBeenCalledExactlyOnceWith(
      f.context,
      selection,
      expect.any(AbortSignal),
    );
    expect(database.prepareDEntryAccountThread).toHaveBeenLastCalledWith(
      f.context,
      next.selection,
      undefined,
      expect.any(AbortSignal),
    );
    expect(f.setSelection).toHaveBeenCalledExactlyOnceWith(
      next.root,
      expect.any(Number),
    );
  } finally {
    await f.owner.close();
  }
});

it('checks the physical navigation guard before committing a prepared ordinary selection', async () => {
  const f = await brandMediaFixture();
  try {
    const next = f.anotherEmployee();
    vi.mocked(database.readDEntryAccountDirectory).mockResolvedValueOnce({
      ...f.directory,
      roots: [f.root, next.root],
    });
    const displaced = new database.DataAccessError('authorization_denied');
    await expect(
      f.document.select(
        f.context,
        { accountId: f.accountId, selection: next.selection },
        f.lifetime,
        async () => {
          throw displaced;
        },
      ),
    ).rejects.toBe(displaced);
    expect(f.setSelection).not.toHaveBeenCalled();
    await f.bootstrap();
    expect(f.publish.mock.lastCall?.[0].root).toEqual(f.root);
  } finally {
    await f.owner.close();
  }
});

it('does not commit a prepared select that lost navigation while authorizing its response', async () => {
  const f = await brandMediaFixture();
  const started = deferred<void>();
  const resume = deferred<void>();
  const next = f.anotherEmployee();
  vi.mocked(database.readDEntryAccountDirectory).mockResolvedValueOnce({
    ...f.directory,
    roots: [f.root, next.root],
  });
  const selecting = f.document.select(
    f.context,
    { accountId: f.accountId, selection: next.selection },
    f.lifetime,
    async (_, commit) => {
      started.resolve();
      await resume.promise;
      commit();
    },
  );
  try {
    await Promise.race([started.promise, selecting]);
    expect(f.setSelection).not.toHaveBeenCalled();
    const revokedTarget = f.anotherEmployee();
    const withdrawn = new database.EmployeeModuleError('module_unavailable');
    f.snapshot.mockRejectedValueOnce(withdrawn);
    await expect(f.bootstrap(revokedTarget.selection)).rejects.toBe(withdrawn);
    resume.resolve();
    await expect(selecting).rejects.toBeInstanceOf(database.DataAccessError);
    expect(f.setSelection).not.toHaveBeenCalled();
    await f.bootstrap();
    expect(f.publish.mock.lastCall?.[0].root).toEqual(f.root);
  } finally {
    resume.resolve();
    await Promise.allSettled([selecting]);
    await f.owner.close();
  }
});

it('withholds BrandMedia rows and leaves the old employee focused if the new binding is revoked before delivery', async () => {
  const f = await brandMediaFixture();
  try {
    const next = f.anotherEmployee();
    const withdrawn = new database.EmployeeModuleError('module_unavailable');
    f.snapshot.mockRejectedValueOnce(withdrawn);
    await expect(f.bootstrap(next.selection)).rejects.toBe(withdrawn);
    expect(f.snapshot).toHaveBeenCalledOnce();
    expect(f.publish).not.toHaveBeenCalled();
    expect(f.setSelection).not.toHaveBeenCalled();
    await f.bootstrap();
    expect(f.publish.mock.lastCall?.[0].identity).toEqual(f.identity);
    expect(f.publish.mock.lastCall?.[0].root).toEqual(f.root);
  } finally {
    await f.owner.close();
  }
});

it.for(['same Host', 'replacement'] as const)(
  'rechecks the exact Host outside a failed BrandMedia SQL snapshot (%s)',
  async (phase) => {
    const f = await brandMediaFixture();
    try {
      f.held.mockImplementationOnce(async () => {
        if (phase === 'replacement')
          f.runningControl.mockResolvedValue({
            host: { ...f.host, generation: randomUUID() },
            jobId: f.jobId,
          });
        throw Object.assign(new Error('fixture serialization failure'), {
          code: '40001',
        });
      });
      await expect(f.bootstrap()).rejects.toBeInstanceOf(
        phase === 'replacement'
          ? DEntryNativeUnavailable
          : database.DEntryAccountHostLeaseBusy,
      );
      expect(f.publish).not.toHaveBeenCalled();
      expect(f.setSelection).not.toHaveBeenCalled();
      expect(f.document.revoked.aborted).toBe(phase === 'replacement');
    } finally {
      await f.owner.close();
    }
  },
);

it('fences the old document when the Host changes while the other BrandMedia root is prepared', async () => {
  const f = await brandMediaFixture();
  try {
    const next = f.anotherEmployee();
    f.openWorkbenchRoot.mockReset().mockImplementationOnce(async () => {
      f.runningControl.mockResolvedValue({
        host: { ...f.host, generation: randomUUID() },
        jobId: f.jobId,
      });
      throw new PersonVmError('RUNTIME_NOT_READY');
    });
    await expect(f.bootstrap(next.selection)).rejects.toBeInstanceOf(
      DEntryNativeUnavailable,
    );
    expect(f.document.revoked.aborted).toBe(true);
    expect(f.publish).not.toHaveBeenCalled();
    expect(f.setSelection).not.toHaveBeenCalled();
  } finally {
    await f.owner.close();
  }
});

it.each(['selection', 'connection'] as const)(
  'fences a late BrandMedia snapshot across a %s change',
  async (change) => {
    const f = await brandMediaFixture();
    const began = deferred<void>();
    const release = deferred<void>();
    f.held.mockImplementationOnce(async () => {
      began.resolve();
      await release.promise;
    });
    const opening = f.bootstrap();
    try {
      await began.promise;
      if (change === 'selection') {
        const next = f.anotherEmployee();
        vi.mocked(database.readDEntryAccountDirectory).mockResolvedValueOnce({
          ...f.directory,
          roots: [f.root, next.root],
        });
        await f.document.select(
          f.context,
          {
            accountId: f.accountId,
            selection: next.selection,
          },
          f.lifetime,
        );
        expect(f.setSelection).toHaveBeenCalledExactlyOnceWith(
          next.root,
          expect.any(Number),
        );
      } else {
        f.connection.abort(new DEntryNativeUnavailable());
      }
      release.resolve();
      await expect(opening).rejects.toBeInstanceOf(
        change === 'selection'
          ? database.DataAccessError
          : DEntryNativeUnavailable,
      );
      expect(f.publish).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await Promise.allSettled([opening]);
      await f.owner.close();
    }
  },
);

it('a new open on the focused employee fences a previous pending switch', async () => {
  const f = await brandMediaFixture();
  const next = f.anotherEmployee();
  const began = deferred<void>();
  const release = deferred<void>();
  f.openWorkbenchRoot.mockReset().mockImplementationOnce(async () => {
    began.resolve();
    await release.promise;
    return next.root;
  });
  const switching = f.bootstrap(next.selection);
  try {
    await began.promise;
    await f.bootstrap();
    expect(f.publish.mock.lastCall?.[0].root).toEqual(f.root);
    release.resolve();
    await expect(switching).rejects.toBeInstanceOf(database.DataAccessError);
    expect(f.setSelection).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await Promise.allSettled([switching]);
    await f.owner.close();
  }
});

it.each(['first account', 'retained employee account'] as const)(
  'wakes an in-flight %s long poll within 100ms on ready and runs the full judgment chain',
  async (mode) => {
    const f = await fixture();
    const selection = {
      workspaceId: f.root.workspaceId,
      employeeInstanceId: f.root.employeeInstanceId,
      threadId: f.root.threadId,
    };
    const boot = deferred<void>();
    f.start.mockReturnValueOnce(boot.promise);
    f.resolve.mockRejectedValue(new PersonVmError('RUNTIME_NOT_READY'));
    vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
      f.identity,
    );
    const draft = {
      mode: 'draft' as const,
      workspaceId: selection.workspaceId,
      employeeInstanceId: selection.employeeInstanceId,
    };
    vi.mocked(database.createDEntryFirstEmployee).mockResolvedValue(draft);
    const secondLogin: RequestContext = {
      ...f.context,
      sessionId: randomUUID(),
    };
    const invoke = (ctx: RequestContext, signal = f.lifetime) =>
      mode === 'first account'
        ? f.owner.firstEntry!(
            ctx,
            { workspaceId: selection.workspaceId, phase: 'prepare' },
            signal,
          )
        : f.owner.prepare!(ctx, { selection }, signal);
    try {
      await expect(invoke(f.context)).resolves.toEqual({ state: 'preparing' });
      const runningBeforeWake = f.runningControl.mock.calls.length;
      const startedAt = performance.now();
      const waiting = invoke(secondLogin);
      setTimeout(() => {
        f.resolve.mockResolvedValue(f.host);
        boot.resolve();
      }, 60);
      const reply = await waiting;
      const elapsedMs = performance.now() - startedAt;
      expect(elapsedMs).toBeGreaterThanOrEqual(40);
      expect(elapsedMs).toBeLessThan(1_000);
      if (mode === 'first account') {
        expect(reply).toEqual({
          state: 'ready',
          proofId: expect.any(String),
        });
        // Prove prior.logins.add(secondLogin) executed via the full L394-417 chain.
        const created = await f.owner.firstEntry!(
          secondLogin,
          {
            workspaceId: selection.workspaceId,
            phase: 'create',
            proofId: (reply as { state: 'ready'; proofId: string }).proofId,
          },
          f.lifetime,
        );
        expect(created).toEqual({ state: 'created', selection: draft });
      } else {
        expect(reply).toEqual({ state: 'ready' });
        // Prove full readyHost(context, caller) executed after waking up.
        expect(f.runningControl.mock.calls.length).toBeGreaterThan(
          runningBeforeWake,
        );
      }
    } finally {
      boot.resolve();
      vi.mocked(database.isDEntryFirstEmployee).mockReset();
      vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
      vi.mocked(database.createDEntryFirstEmployee).mockReset();
      await f.owner.close();
    }
  },
);

it.each(['first account', 'retained employee account'] as const)(
  'wakes an in-flight %s long poll immediately on failure and enforces full failure/retry rules',
  async (mode) => {
    const f = await fixture();
    const selection = {
      workspaceId: f.root.workspaceId,
      employeeInstanceId: f.root.employeeInstanceId,
      threadId: f.root.threadId,
    };
    const boot = deferred<void>();
    f.start.mockReturnValueOnce(boot.promise);
    f.resolve.mockRejectedValue(new PersonVmError('RUNTIME_NOT_READY'));
    vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
      f.identity,
    );
    const invoke = (retry?: true) =>
      mode === 'first account'
        ? f.owner.firstEntry!(
            f.context,
            {
              workspaceId: selection.workspaceId,
              phase: 'prepare',
              ...(retry && { retry }),
            },
            f.lifetime,
          )
        : f.owner.prepare!(
            f.context,
            { selection, ...(retry && { retry }) },
            f.lifetime,
          );
    try {
      await expect(invoke()).resolves.toEqual({ state: 'preparing' });
      const startedAt = performance.now();
      const waiting = invoke();
      setTimeout(() => {
        boot.reject(new PersonVmAccountAttestationFailed());
      }, 60);
      await expect(waiting).resolves.toEqual({ state: 'failed' });
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      // Subsequent non-retry call still observes 'failed'; retry starts a fresh attempt.
      await expect(invoke()).resolves.toEqual({ state: 'failed' });
      const retryBoot = deferred<void>();
      f.start.mockReturnValueOnce(retryBoot.promise);
      await expect(invoke(true)).resolves.toEqual({ state: 'preparing' });
      expect(f.start).toHaveBeenCalledTimes(2);
      retryBoot.resolve();
    } finally {
      boot.resolve();
      vi.mocked(database.isDEntryFirstEmployee).mockReset();
      vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
      await f.owner.close();
    }
  },
);

it.each(['first account', 'retained employee account'] as const)(
  'returns preparing after the 8s long-poll ceiling while %s startup is still in progress',
  { timeout: 15_000 },
  async (mode) => {
    const f = await fixture();
    const selection = {
      workspaceId: f.root.workspaceId,
      employeeInstanceId: f.root.employeeInstanceId,
      threadId: f.root.threadId,
    };
    const boot = deferred<void>();
    f.start.mockReturnValueOnce(boot.promise);
    f.resolve.mockRejectedValue(new PersonVmError('RUNTIME_NOT_READY'));
    vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
      f.identity,
    );
    const invoke = () =>
      mode === 'first account'
        ? f.owner.firstEntry!(
            f.context,
            { workspaceId: selection.workspaceId, phase: 'prepare' },
            f.lifetime,
          )
        : f.owner.prepare!(f.context, { selection }, f.lifetime);
    try {
      await expect(invoke()).resolves.toEqual({ state: 'preparing' });
      const startedAt = performance.now();
      await expect(invoke()).resolves.toEqual({ state: 'preparing' });
      const elapsedMs = performance.now() - startedAt;
      expect(elapsedMs).toBeGreaterThanOrEqual(7_800);
      expect(elapsedMs).toBeLessThan(10_500);
      expect(f.start).toHaveBeenCalledTimes(1);
    } finally {
      boot.resolve();
      vi.mocked(database.isDEntryFirstEmployee).mockReset();
      vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
      await f.owner.close();
    }
  },
);

it.each(['first account', 'retained employee account'] as const)(
  'aborts a disconnected %s long poll without cancelling background startup',
  async (mode) => {
    const f = await fixture();
    const selection = {
      workspaceId: f.root.workspaceId,
      employeeInstanceId: f.root.employeeInstanceId,
      threadId: f.root.threadId,
    };
    const boot = deferred<void>();
    f.start.mockReturnValueOnce(boot.promise);
    f.resolve.mockRejectedValue(new PersonVmError('RUNTIME_NOT_READY'));
    vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
      f.identity,
    );
    const invoke = (signal: AbortSignal) =>
      mode === 'first account'
        ? f.owner.firstEntry!(
            f.context,
            { workspaceId: selection.workspaceId, phase: 'prepare' },
            signal,
          )
        : f.owner.prepare!(f.context, { selection }, signal);
    try {
      await expect(invoke(f.lifetime)).resolves.toEqual({
        state: 'preparing',
      });
      const [, startupSignal] = f.start.mock.calls[0]!;
      const client = new AbortController();
      const startedAt = performance.now();
      const waiting = invoke(client.signal);
      setTimeout(() => client.abort(Error('client-gone')), 50);
      await expect(waiting).rejects.toThrow('client-gone');
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      expect(startupSignal.aborted).toBe(false);
      // Background task still finishes and yields ready to the next caller.
      f.resolve.mockResolvedValue(f.host);
      boot.resolve();
      await expect(invoke(f.lifetime)).resolves.toMatchObject({
        state: 'ready',
      });
      expect(f.start).toHaveBeenCalledTimes(1);
    } finally {
      boot.resolve();
      vi.mocked(database.isDEntryFirstEmployee).mockReset();
      vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
      await f.owner.close();
    }
  },
);

it.each(['first account', 'retained employee account'] as const)(
  'resolves settled and wakes active %s long poll waiters on Worker shutdown',
  async (mode) => {
    const f = await fixture();
    const selection = {
      workspaceId: f.root.workspaceId,
      employeeInstanceId: f.root.employeeInstanceId,
      threadId: f.root.threadId,
    };
    const taskFinished = deferred<void>();
    f.start.mockImplementationOnce(async (_ctx, bootSignal) => {
      try {
        await delay(60_000, undefined, { signal: bootSignal, ref: false });
      } finally {
        taskFinished.resolve();
      }
    });
    f.resolve.mockRejectedValue(new PersonVmError('RUNTIME_NOT_READY'));
    vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
      f.identity,
    );
    const invoke = (signal: AbortSignal) =>
      mode === 'first account'
        ? f.owner.firstEntry!(
            f.context,
            { workspaceId: selection.workspaceId, phase: 'prepare' },
            signal,
          )
        : f.owner.prepare!(f.context, { selection }, signal);
    const client = new AbortController();
    try {
      await expect(invoke(client.signal)).resolves.toEqual({
        state: 'preparing',
      });
      const startedAt = performance.now();
      const waiting = invoke(client.signal);
      setTimeout(() => f.ownerLifetime.abort(), 50);
      await expect(waiting).rejects.toBeInstanceOf(DEntryNativeUnavailable);
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      await taskFinished.promise;
      await f.owner.close();
    } finally {
      vi.mocked(database.isDEntryFirstEmployee).mockReset();
      vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
      await f.owner.close();
    }
  },
);

it('long-polls and wakes cleanly when a concurrent prepare inserts an attempt during readyHost', async () => {
  const f = await fixture();
  const selection = {
    workspaceId: f.root.workspaceId,
    employeeInstanceId: f.root.employeeInstanceId,
    threadId: f.root.threadId,
  };
  const firstEnteredResolve = deferred<void>();
  const releaseFirstResolve = deferred<void>();
  const boot = deferred<void>();
  let resolveCall = 0;
  f.resolve.mockImplementation(async () => {
    resolveCall += 1;
    if (resolveCall === 1) {
      firstEnteredResolve.resolve();
      await releaseFirstResolve.promise;
      throw new PersonVmError('RUNTIME_NOT_READY');
    }
    if (resolveCall <= 3) throw new PersonVmError('RUNTIME_NOT_READY');
    return f.host;
  });
  f.start.mockReturnValueOnce(boot.promise);
  vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
    f.identity,
  );
  try {
    // Request A passes the top-of-prepare check and pauses inside readyHost.
    const reqA = f.owner.prepare!(f.context, { selection }, f.lifetime);
    await firstEnteredResolve.promise;
    // Request B arrives concurrently, creates the preparing attempt, and returns immediately.
    await expect(
      f.owner.prepare!(f.context, { selection }, f.lifetime),
    ).resolves.toEqual({ state: 'preparing' });
    // Now Request A's readyHost fails and hits the second `prior.state === 'preparing'` check.
    releaseFirstResolve.resolve();
    const startedAt = performance.now();
    setTimeout(() => boot.resolve(), 60);
    await expect(reqA).resolves.toEqual({ state: 'ready' });
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(f.start).toHaveBeenCalledTimes(1);
  } finally {
    releaseFirstResolve.resolve();
    boot.resolve();
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
    await f.owner.close();
  }
});

it('returns preparing immediately without waiting when prepare is called with longPoll: false', async () => {
  const f = await fixture();
  const selection = {
    workspaceId: f.root.workspaceId,
    employeeInstanceId: f.root.employeeInstanceId,
    threadId: f.root.threadId,
  };
  const boot = deferred<void>();
  f.start.mockReturnValueOnce(boot.promise);
  f.resolve.mockRejectedValue(new PersonVmError('RUNTIME_NOT_READY'));
  vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
    f.identity,
  );
  try {
    await expect(
      f.owner.prepare!(f.context, { selection }, f.lifetime),
    ).resolves.toEqual({ state: 'preparing' });
    const startedAt = performance.now();
    await expect(
      f.owner.prepare!(f.context, { selection }, f.lifetime, {
        longPoll: false,
      }),
    ).resolves.toEqual({ state: 'preparing' });
    expect(performance.now() - startedAt).toBeLessThan(500);
    expect(f.start).toHaveBeenCalledTimes(1);
  } finally {
    boot.resolve();
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
    await f.owner.close();
  }
});

it('returns existing when firstEntry wakes after another tab created the first employee', async () => {
  const f = await fixture();
  const boot = deferred<void>();
  f.start.mockReturnValueOnce(boot.promise);
  f.resolve.mockRejectedValue(new PersonVmError('RUNTIME_NOT_READY'));
  let isFirst = true;
  vi.mocked(database.isDEntryFirstEmployee).mockImplementation(
    async () => isFirst,
  );
  try {
    await expect(
      f.owner.firstEntry!(
        f.context,
        { workspaceId: f.root.workspaceId, phase: 'prepare' },
        f.lifetime,
      ),
    ).resolves.toEqual({ state: 'preparing' });
    const waiting = f.owner.firstEntry!(
      f.context,
      { workspaceId: f.root.workspaceId, phase: 'prepare' },
      f.lifetime,
    );
    setTimeout(() => {
      isFirst = false;
      f.resolve.mockResolvedValue(f.host);
      boot.resolve();
    }, 50);
    await expect(waiting).resolves.toEqual({ state: 'existing' });
  } finally {
    boot.resolve();
    vi.mocked(database.isDEntryFirstEmployee).mockReset();
    await f.owner.close();
  }
});

it('does not spawn a second detached VM start from a post-wait firstEntry retry or prepare wake', async () => {
  const f = await fixture();
  const selection = {
    workspaceId: f.root.workspaceId,
    employeeInstanceId: f.root.employeeInstanceId,
    threadId: f.root.threadId,
  };
  vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);
  vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
    f.identity,
  );
  f.resolve.mockRejectedValue(new PersonVmError('RUNTIME_NOT_READY'));
  try {
    // 1. firstEntry(retry: true) waiting on a failing attempt returns 'failed'
    // without spawning a fresh detached startFirstVm under the stale context.
    const firstBoot = deferred<void>();
    f.start.mockReturnValueOnce(firstBoot.promise);
    await expect(
      f.owner.firstEntry!(
        f.context,
        { workspaceId: selection.workspaceId, phase: 'prepare' },
        f.lifetime,
      ),
    ).resolves.toEqual({ state: 'preparing' });
    const retryingWait = f.owner.firstEntry!(
      f.context,
      { workspaceId: selection.workspaceId, phase: 'prepare', retry: true },
      f.lifetime,
    );
    setTimeout(
      () => firstBoot.reject(new PersonVmAccountAttestationFailed()),
      50,
    );
    await expect(retryingWait).resolves.toEqual({ state: 'failed' });
    expect(f.start).toHaveBeenCalledTimes(1);

    // 2. prepare() waking on a failing attempt for another login returns
    // 'preparing' without spawning a detached startVm under the stale context.
    const secondBoot = deferred<void>();
    f.start.mockReturnValueOnce(secondBoot.promise);
    await expect(
      f.owner.prepare!(f.context, { selection }, f.lifetime),
    ).resolves.toEqual({ state: 'preparing' });
    const otherLogin: RequestContext = {
      ...f.context,
      sessionId: randomUUID(),
    };
    const otherWait = f.owner.prepare!(otherLogin, { selection }, f.lifetime);
    setTimeout(
      () => secondBoot.reject(new PersonVmAccountAttestationFailed()),
      50,
    );
    await expect(otherWait).resolves.toEqual({ state: 'preparing' });
    expect(f.start).toHaveBeenCalledTimes(2);
  } finally {
    vi.mocked(database.isDEntryFirstEmployee).mockReset();
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
    await f.owner.close();
  }
});

it('rejects prepare with not_found if the employee is archived while waiting on long poll', async () => {
  const f = await fixture();
  const selection = {
    workspaceId: f.root.workspaceId,
    employeeInstanceId: f.root.employeeInstanceId,
    threadId: f.root.threadId,
  };
  const boot = deferred<void>();
  f.start.mockReturnValueOnce(boot.promise);
  f.resolve.mockRejectedValue(new PersonVmError('RUNTIME_NOT_READY'));
  let archived = false;
  vi.mocked(database.requireDEntryAccountStartupIdentity).mockImplementation(
    async () => {
      if (archived)
        throw new database.EmployeeInstanceError('instance_archived');
      return f.identity;
    },
  );
  try {
    await expect(
      f.owner.prepare!(f.context, { selection }, f.lifetime),
    ).resolves.toEqual({ state: 'preparing' });
    const waiting = f.owner.prepare!(f.context, { selection }, f.lifetime);
    setTimeout(() => {
      archived = true;
      f.resolve.mockResolvedValue(f.host);
      boot.resolve();
    }, 50);
    await expect(waiting).rejects.toMatchObject({ code: 'not_found' });
  } finally {
    boot.resolve();
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
    await f.owner.close();
  }
});

it.each([
  0,
  -1,
  -60_000,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  2_147_483_648,
])('rejects invalid reconnectGraceMs (%s)', (invalidGraceMs) => {
  const lifetime = new AbortController().signal;
  expect(() =>
    createStageAAccountWorkbenchOwner({
      runtime: {} as Parameters<
        typeof createStageAAccountWorkbenchOwner
      >[0]['runtime'],
      openCarrier: async () => {
        throw Error('unexpected openCarrier');
      },
      lifetime,
      reconnectGraceMs: invalidGraceMs,
    }),
  ).toThrow(RangeError);
});

it('falls back to 60_000 ms reconnect grace when reconnectGraceMs is omitted', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const f = await fixture();
  try {
    f.document.setConnected!(true);
    f.document.setConnected!(false);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(await f.owner.lookup(f.accountId)).toBe(f.document);
    expect(f.document.revoked.aborted).toBe(false);
    expect(f.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(await f.owner.lookup(f.accountId)).toBeUndefined();
    expect(f.document.revoked.aborted).toBe(true);
    expect(f.close).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    await f.owner.close();
  }
});

it.each([5 * 60_000, 20 * 60_000, 45 * 60_000])(
  'keeps a disconnected document resumable past 60s and retires cleanly at configured reconnectGraceMs (%d ms)',
  async (configuredGraceMs) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const f = await fixture(undefined, undefined, {
      reconnectGraceMs: configuredGraceMs,
    });
    try {
      // Connected socket cancels the post-bootstrap detach timer.
      f.document.setConnected!(true);
      await vi.advanceTimersByTimeAsync(configuredGraceMs + 60_000);
      expect(await f.owner.lookup(f.accountId)).toBe(f.document);
      expect(f.document.revoked.aborted).toBe(false);

      // Silent disconnect keeps the document alive well past the legacy 60s limit.
      f.document.setConnected!(false);
      await vi.advanceTimersByTimeAsync(60_001);
      expect(await f.owner.lookup(f.accountId)).toBe(f.document);
      expect(f.document.revoked.aborted).toBe(false);
      expect(f.close).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(configuredGraceMs - 60_002);
      expect(await f.owner.lookup(f.accountId)).toBe(f.document);
      expect(f.document.revoked.aborted).toBe(false);
      expect(f.owner.expired?.(f.accountId)).toBeUndefined();

      // Re-attaching before configuredGraceMs cancels retirement cleanly.
      f.document.setConnected!(true);
      await vi.advanceTimersByTimeAsync(configuredGraceMs + 60_000);
      expect(await f.owner.lookup(f.accountId)).toBe(f.document);
      expect(f.document.revoked.aborted).toBe(false);
      expect(f.close).not.toHaveBeenCalled();

      // A subsequent disconnect retires right at configuredGraceMs.
      f.document.setConnected!(false);
      await vi.advanceTimersByTimeAsync(configuredGraceMs - 1);
      expect(await f.owner.lookup(f.accountId)).toBe(f.document);
      expect(f.document.revoked.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(await f.owner.lookup(f.accountId)).toBeUndefined();
      expect(f.document.revoked.aborted).toBe(true);
      expect(f.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await f.owner.close();
    }
  },
);

it('uses configured reconnectGraceMs for the expired map TTL after carrier loss', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const configuredGraceMs = 15 * 60_000;
  const carrierRevoked = new AbortController();
  const f = await fixture(undefined, undefined, {
    reconnectGraceMs: configuredGraceMs,
    nextCarrierRevoked: () => carrierRevoked.signal,
  });
  try {
    carrierRevoked.abort(new PersonVmError('LEASE_LOST'));
    expect(await f.owner.lookup(f.accountId)).toBeUndefined();
    expect(f.owner.expired?.(f.accountId)).toMatchObject({
      scope: f.document.scope,
      personId: f.context.actor.id,
      loginSessionId: f.context.sessionId,
    });

    await vi.advanceTimersByTimeAsync(60_001);
    expect(f.owner.expired?.(f.accountId)).toBeDefined();

    await vi.advanceTimersByTimeAsync(configuredGraceMs - 60_002);
    expect(f.owner.expired?.(f.accountId)).toBeDefined();

    await vi.advanceTimersByTimeAsync(1);
    expect(f.owner.expired?.(f.accountId)).toBeUndefined();
    expect(f.close).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    await f.owner.close();
  }
});

it('still retires immediately on explicit retire() regardless of configured reconnectGraceMs', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const f = await fixture(undefined, undefined, {
    reconnectGraceMs: 20 * 60_000,
  });
  try {
    f.document.setConnected!(false);
    expect(vi.getTimerCount()).toBe(1);

    await f.document.retire!();
    expect(await f.owner.lookup(f.accountId)).toBeUndefined();
    expect(f.document.revoked.aborted).toBe(true);
    expect(f.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    await f.owner.close();
  }
});

it('clears armed detach and expired timers cleanly on owner shutdown', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const carrierRevoked1 = new AbortController();
  const carrierRevoked2 = new AbortController();
  let index = 0;
  const f = await fixture(undefined, undefined, {
    reconnectGraceMs: 30 * 60_000,
    nextCarrierRevoked: () =>
      index++ === 0 ? carrierRevoked1.signal : carrierRevoked2.signal,
  });
  try {
    // Bootstrap a second document on the same owner.
    vi.mocked(database.prepareDEntryAccountThread).mockResolvedValueOnce({
      chosen: f.root,
      identity: f.identity,
    });
    vi.mocked(database.readDEntryAccountDirectory).mockResolvedValueOnce(
      f.directory,
    );
    const second = await f.owner.bootstrap(f.context, f.root, f.lifetime);

    // Doc 1 holds an armed detachTimer; Doc 2 suffers carrier loss and holds an armed expired timer.
    f.document.setConnected!(false);
    carrierRevoked2.abort(new PersonVmError('LEASE_LOST'));
    expect(f.owner.expired?.(second.accountId)).toBeDefined();
    expect(vi.getTimerCount()).toBe(2);

    f.ownerLifetime.abort();
    await f.owner.close();

    expect(vi.getTimerCount()).toBe(0);
    expect(f.owner.expired?.(second.accountId)).toBeUndefined();
    expect(f.document.revoked.aborted).toBe(true);
    expect(f.close).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    await f.owner.close();
  }
});

it('does not reuse a cached firstEntry ready proof on normal refresh after VM deletion', async () => {
  const f = await fixture();
  vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);
  try {
    await expect
      .poll(() =>
        f.owner.firstEntry!(
          f.context,
          { workspaceId: f.root.workspaceId, phase: 'prepare' },
          f.lifetime,
        ),
      )
      .toMatchObject({ state: 'ready', proofId: expect.any(String) });
    const firstProof = (await f.owner.firstEntry!(
      f.context,
      { workspaceId: f.root.workspaceId, phase: 'prepare' },
      f.lifetime,
    )) as { state: 'ready'; proofId: string };

    // Simulate admin VM deletion before the user refreshes without retry: true.
    f.resolve.mockRejectedValue(new PersonVmError('NOT_FOUND'));
    f.read.mockResolvedValue({ phase: 'deleted' });
    const restart = deferred<void>();
    f.start.mockImplementationOnce(async (_ctx, _sig, attempt) => {
      expect(attempt).toBeTypeOf('object');
      await restart.promise;
    });

    const refreshed = await f.owner.firstEntry!(
      f.context,
      { workspaceId: f.root.workspaceId, phase: 'prepare' },
      f.lifetime,
    );
    expect(refreshed).toEqual({ state: 'preparing' });
    await expect.poll(() => f.start.mock.calls.length).toBe(1);

    const replacementHost = {
      ...f.host,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: f.host.leaseEpoch + 1,
      generation: randomUUID(),
    };
    const replacementJobId = randomUUID();
    f.resolve.mockResolvedValue(replacementHost);
    f.read.mockResolvedValue({ phase: 'running' });
    f.runningControl.mockResolvedValue({
      host: replacementHost,
      jobId: replacementJobId,
    });
    restart.resolve();

    await expect
      .poll(() =>
        f.owner.firstEntry!(
          f.context,
          { workspaceId: f.root.workspaceId, phase: 'prepare' },
          f.lifetime,
        ),
      )
      .toMatchObject({ state: 'ready', proofId: expect.any(String) });
    const secondProof = (await f.owner.firstEntry!(
      f.context,
      { workspaceId: f.root.workspaceId, phase: 'prepare' },
      f.lifetime,
    )) as { state: 'ready'; proofId: string };
    expect(secondProof.proofId).not.toBe(firstProof.proofId);
  } finally {
    vi.mocked(database.isDEntryFirstEmployee).mockReset();
    await f.owner.close();
  }
});

it('passes the same attempt token across LEASE_CONFLICT retries in firstEntry', async () => {
  const f = await fixture();
  vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);
  const attempts: unknown[] = [];
  f.resolve.mockRejectedValue(new PersonVmError('NOT_FOUND'));
  const done = deferred<void>();
  f.start
    .mockImplementationOnce(async (_ctx, _sig, attempt) => {
      attempts.push(attempt);
      throw new PersonVmError('LEASE_CONFLICT');
    })
    .mockImplementationOnce(async (_ctx, _sig, attempt) => {
      attempts.push(attempt);
      f.resolve.mockResolvedValue(f.host);
      done.resolve();
    });
  try {
    await expect(
      f.owner.firstEntry!(
        f.context,
        { workspaceId: f.root.workspaceId, phase: 'prepare' },
        f.lifetime,
      ),
    ).resolves.toEqual({ state: 'preparing' });
    await done.promise;
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toBeTypeOf('object');
    expect(attempts[0]).toBe(attempts[1]);
  } finally {
    vi.mocked(database.isDEntryFirstEmployee).mockReset();
    await f.owner.close();
  }
});

it('does not reuse cached firstEntry ready proof when replacement VM is starting or short reads fail twice', async () => {
  const f = await fixture();
  vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);
  try {
    await expect
      .poll(() =>
        f.owner.firstEntry!(
          f.context,
          { workspaceId: f.root.workspaceId, phase: 'prepare' },
          f.lifetime,
        ),
      )
      .toMatchObject({ state: 'ready', proofId: expect.any(String) });

    // Case 1: firstHost fails while a replacement VM is starting (service.read returns 'starting').
    f.resolve.mockRejectedValue(new PersonVmError('RUNTIME_NOT_READY'));
    f.read.mockResolvedValue({ phase: 'starting' });
    const replacementStart = deferred<void>();
    f.start.mockImplementationOnce(async () => {
      await replacementStart.promise;
    });
    await expect(
      f.owner.firstEntry!(
        f.context,
        { workspaceId: f.root.workspaceId, phase: 'prepare' },
        f.lifetime,
      ),
    ).resolves.toEqual({ state: 'preparing' });
    await expect.poll(() => f.start.mock.calls.length).toBe(1);

    // Finish replacement start to populate a new cached ready entry.
    const nextHost = {
      ...f.host,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: f.host.leaseEpoch + 1,
      generation: randomUUID(),
    };
    const nextJobId = randomUUID();
    f.resolve.mockResolvedValue(nextHost);
    f.runningControl.mockResolvedValue({ host: nextHost, jobId: nextJobId });
    replacementStart.resolve();
    await expect
      .poll(() =>
        f.owner.firstEntry!(
          f.context,
          { workspaceId: f.root.workspaceId, phase: 'prepare' },
          f.lifetime,
        ),
      )
      .toMatchObject({ state: 'ready' });

    // Case 2: both firstHost AND service.read fail (transient short-read failures) -> must NOT return stale ready!
    f.resolve.mockRejectedValue(new PersonVmError('RUNTIME_NOT_READY'));
    f.read.mockRejectedValue(new Error('short-read-2'));
    const secondRestart = deferred<void>();
    f.start.mockImplementationOnce(async () => {
      await secondRestart.promise;
    });
    await expect(
      f.owner.firstEntry!(
        f.context,
        { workspaceId: f.root.workspaceId, phase: 'prepare' },
        f.lifetime,
      ),
    ).resolves.toEqual({ state: 'preparing' });
    await expect.poll(() => f.start.mock.calls.length).toBe(2);
    secondRestart.resolve();
  } finally {
    vi.mocked(database.isDEntryFirstEmployee).mockReset();
    await f.owner.close();
  }
});

it('runs admitAttempt before returning preparing and forwards attempt to resumeRunningVm in both firstEntry and prepare', async () => {
  const admitted: unknown[] = [];
  const resumed: unknown[] = [];
  const startAttempts: unknown[] = [];
  const gate = deferred<void>();
  const f = await fixture(
    async () => {
      await gate.promise;
    },
    async (_ctx, _sig, _id, attempt) => {
      resumed.push(attempt);
      return false;
    },
    {
      admitAttempt: async (_ctx, _sig, attempt) => {
        admitted.push(attempt);
      },
      startVm: async (_ctx, _id, _sig, attempt) => {
        startAttempts.push(attempt);
      },
    },
  );
  vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);
  vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
    f.identity,
  );
  f.resolve.mockRejectedValue(new PersonVmError('NOT_FOUND'));
  f.start.mockImplementation(async (...args: unknown[]) => {
    startAttempts.push(args.at(-1));
    f.resolve.mockResolvedValue(f.host);
  });
  try {
    // 1. firstEntry calls admitAttempt BEFORE returning { state: 'preparing' }.
    expect(
      await f.owner.firstEntry!(
        f.context,
        { workspaceId: f.root.workspaceId, phase: 'prepare' },
        f.lifetime,
      ),
    ).toEqual({ state: 'preparing' });
    expect(admitted).toHaveLength(1);
    expect(startAttempts).toHaveLength(0);

    // 2. prepare calls admitAttempt BEFORE returning { state: 'preparing' }.
    expect(
      await f.owner.prepare!(
        f.context,
        {
          selection: {
            workspaceId: f.root.workspaceId,
            employeeInstanceId: f.root.employeeInstanceId,
            threadId: f.root.threadId,
          },
        },
        f.lifetime,
      ),
    ).toEqual({ state: 'preparing' });
    expect(admitted).toHaveLength(2);
    expect(startAttempts).toHaveLength(0);

    gate.resolve();
    await expect.poll(() => startAttempts.length).toBe(2);
    expect(resumed).toEqual(expect.arrayContaining([admitted[0], admitted[1]]));
    expect(startAttempts).toEqual(
      expect.arrayContaining([admitted[0], admitted[1]]),
    );
  } finally {
    gate.resolve();
    vi.mocked(database.isDEntryFirstEmployee).mockReset();
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockReset();
    await f.owner.close();
  }
});

it('maps direct and cause-wrapped PostgreSQL SQLSTATEs per D4.8 while preserving auth/domain priority and hiding SQL', () => {
  // Auth / domain errors always take priority over wrapped SQLSTATEs.
  const deniedWithSql = Object.assign(
    new database.DataAccessError('authorization_denied'),
    {
      cause: {
        code: '23505',
        detail: 'Key (thread_id)=(secret) already exists.',
      },
    },
  );
  expect(dEntryHttpProblem(deniedWithSql)).toEqual({
    status: 404,
    code: 'RESOURCE_NOT_FOUND',
  });
  const unauthWithSql = Object.assign(
    new database.DataAccessError('authentication_required'),
    { cause: { code: '55P03' } },
  );
  expect(dEntryHttpProblem(unauthWithSql)).toEqual({
    status: 401,
    code: 'AUTHENTICATION_REQUIRED',
  });
  // P2-4: Neutral outer wrapper -> nested domain/auth error -> deeper SQLSTATE
  // still resolves to the domain/auth problem rather than leaking 409/503.
  expect(
    dEntryHttpProblem(
      new Error('outer neutral wrapper', { cause: deniedWithSql }),
    ),
  ).toEqual({
    status: 404,
    code: 'RESOURCE_NOT_FOUND',
  });
  expect(
    dEntryHttpProblem(
      new Error('outer neutral wrapper', {
        cause: new Error('middle wrapper', {
          cause: Object.assign(
            new database.DataAccessError('authentication_required'),
            { cause: { code: '40P01' } },
          ),
        }),
      }),
    ),
  ).toEqual({
    status: 401,
    code: 'AUTHENTICATION_REQUIRED',
  });

  // Direct and .cause-wrapped 40P01 / 55P03 / 40001 -> retryable 503.
  for (const state of ['40P01', '55P03', '40001'] as const) {
    expect(dEntryHttpProblem({ code: state })).toEqual({
      status: 503,
      code: 'DEPENDENCY_UNAVAILABLE',
      retryable: true,
    });
    expect(
      dEntryHttpProblem(
        new Error('outer', {
          cause: new Error('middle', {
            cause: { code: state, message: 'SELECT * FROM secret_table' },
          }),
        }),
      ),
    ).toEqual({
      status: 503,
      code: 'DEPENDENCY_UNAVAILABLE',
      retryable: true,
    });
  }

  // Direct and .cause-wrapped 23505 -> 409 CONFLICT, retryable: false.
  expect(dEntryHttpProblem({ code: '23505' })).toEqual({
    status: 409,
    code: 'CONFLICT',
    retryable: false,
  });
  const wrappedUnique = new Error('insert failed', {
    cause: { code: '23505', detail: 'Key (thread_id, vm_id) already exists' },
  });
  expect(dEntryHttpProblem(wrappedUnique)).toEqual({
    status: 409,
    code: 'CONFLICT',
    retryable: false,
  });

  // Verify sendDEntryHttpProblem writes exact retryable flag and never leaks SQL details.
  const capture = (err: unknown) => {
    let status = 0;
    let body = '';
    const res = {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      writeHead(code: number) {
        status = code;
        return this;
      },
      end(chunk: string) {
        body = chunk;
        return this;
      },
    } as unknown as Parameters<typeof sendDEntryHttpProblem>[0];
    sendDEntryHttpProblem(res, err, randomUUID());
    return {
      status,
      body,
      json: JSON.parse(body) as { error: Record<string, unknown> },
    };
  };
  const lockTimeoutResp = capture(
    new Error('lock failed', {
      cause: { code: '55P03', query: 'SELECT * FROM person_virtual_machines' },
    }),
  );
  expect(lockTimeoutResp.status).toBe(503);
  expect(lockTimeoutResp.json.error).toMatchObject({
    code: 'DEPENDENCY_UNAVAILABLE',
    retryable: true,
  });
  expect(lockTimeoutResp.body).not.toContain('SELECT');
  expect(lockTimeoutResp.body).not.toContain('55P03');

  const uniqueResp = capture(wrappedUnique);
  expect(uniqueResp.status).toBe(409);
  expect(uniqueResp.json.error).toMatchObject({
    code: 'CONFLICT',
    retryable: false,
  });
  expect(uniqueResp.body).not.toContain('thread_id');
  expect(uniqueResp.body).not.toContain('23505');

  // P2-5: Unrelated outer 5-char code (e.g. EPIPE) must NOT mask inner supported SQLSTATE 23505.
  expect(
    dEntryHttpProblem(
      Object.assign(new Error('broken pipe'), {
        code: 'EPIPE',
        cause: { code: '23505' },
      }),
    ),
  ).toEqual({
    status: 409,
    code: 'CONFLICT',
    retryable: false,
  });

  // P2-5: Deep .cause chain (> 8 levels, e.g. depth 12) must still classify domain and SQLSTATE errors.
  let deepAuth: unknown = new database.DataAccessError('authorization_denied');
  let deepUnique: unknown = { code: '23505' };
  for (let i = 0; i < 12; i++) {
    deepAuth = new Error(`wrap-auth-${i}`, { cause: deepAuth });
    deepUnique = new Error(`wrap-unique-${i}`, { cause: deepUnique });
  }
  expect(dEntryHttpProblem(deepAuth)).toEqual({
    status: 404,
    code: 'RESOURCE_NOT_FOUND',
  });
  expect(dEntryHttpProblem(deepUnique)).toEqual({
    status: 409,
    code: 'CONFLICT',
    retryable: false,
  });

  // P2-5: Cyclic .cause graph terminates cleanly without infinite loop or stack overflow.
  const cycleA: { message: string; cause?: unknown } = { message: 'cycleA' };
  const cycleB: { message: string; cause?: unknown } = {
    message: 'cycleB',
    cause: cycleA,
  };
  cycleA.cause = cycleB;
  expect(dEntryHttpProblem(cycleA)).toEqual({
    status: 503,
    code: 'DEPENDENCY_UNAVAILABLE',
    retryable: false,
  });
});
