import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  DEntryAccountHostKey,
  DEntryAccountWorkbenchRoot,
  DEntryIdentity,
  RequestContext,
} from '@allrice/contracts';
import * as database from '@allrice/database';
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
import { DEntryNativeUnavailable } from './native-owner.js';
import { deferred } from './native-entry.fixture.js';

vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof database>()),
  openDEntryAccountThread: vi.fn(),
  isDEntryFirstEmployee: vi.fn(),
  requireDEntryNativeIdentity: vi.fn(),
  readDEntryAccountDirectory: vi.fn(),
}));

async function fixture(
  waitForStartupMemory?: VmStartupMemoryWait,
  resumeRunningVm?: Parameters<
    typeof createStageAAccountWorkbenchOwner
  >[0]['resumeRunningVm'],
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
  vi.mocked(database.openDEntryAccountThread).mockResolvedValueOnce(root);
  vi.mocked(database.requireDEntryNativeIdentity).mockResolvedValueOnce(
    identity,
  );
  const directory = {
    roots: [root],
    workspace: {
      organizationId: root.organizationId,
      workspaceId: root.workspaceId,
      viewerId: root.personId,
      employees: [],
      sessions: [],
    },
  };
  vi.mocked(database.readDEntryAccountDirectory).mockResolvedValueOnce(
    directory,
  );
  const jobId = randomUUID();
  type Runtime = Parameters<
    typeof createStageAAccountWorkbenchOwner
  >[0]['runtime'];
  const start = vi.fn<
    (context: RequestContext, signal: AbortSignal) => Promise<void>
  >(async () => {});
  const resolve = vi.fn(async () => host);
  const runningControl = vi.fn(async () => ({ host, jobId }));
  const runtime = {
    service: {
      start,
      resolve,
      async assertCurrentBinding() {},
    },
    runningControl,
    async openWorkbenchRoot() {
      return root;
    },
  } as unknown as Runtime;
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
    startFirstVm: start,
    waitForStartupMemory,
    ...(resumeRunningVm && { resumeRunningVm }),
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
      revoked: lifetime,
      assertCurrent: async () => {},
      rpc,
      close,
      bundle: unexpected,
      mux: unexpected,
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
    host,
    jobId,
    runningControl,
    ownerLifetime,
  };
}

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

it('joins one admitted cold start across requests after the initiating browser disconnects', async () => {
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
  vi.mocked(database.requireDEntryNativeIdentity).mockResolvedValue(f.identity);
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
    expect(database.requireDEntryNativeIdentity).toHaveBeenCalledWith(
      refreshedLogin,
      selection,
    );
    vi.mocked(database.requireDEntryNativeIdentity).mockRejectedValueOnce(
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
    vi.mocked(database.requireDEntryNativeIdentity).mockReset();
    await f.owner.close();
  }
});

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
  vi.mocked(database.requireDEntryNativeIdentity).mockResolvedValue(f.identity);
  try {
    await expect(
      f.owner.prepare(f.context, { selection }, request.signal),
    ).resolves.toEqual({ state: 'preparing' });
    request.abort();
    await restarted.promise;
    expect(f.start).toHaveBeenCalledTimes(2);
  } finally {
    vi.mocked(database.requireDEntryNativeIdentity).mockReset();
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
  { timeout: 12_000 },
  async (mode) => {
    let pressure: 'warn' | 'normal' = 'warn';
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
    vi.mocked(database.requireDEntryNativeIdentity).mockResolvedValue(
      f.identity,
    );
    vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      await expect(prepare(original.signal)).resolves.toEqual({
        state: 'preparing',
      });
      original.abort();
      await expect(prepare(f.lifetime)).resolves.toEqual({
        state: 'preparing',
      });
      expect(f.start).not.toHaveBeenCalled();
      expect(timeout).not.toHaveBeenCalledWith(300_000);
      pressure = 'normal';
      await expect
        .poll(() => f.start.mock.calls.length, { timeout: 5_000 })
        .toBe(1);
      await expect(prepare(f.lifetime)).resolves.toEqual({
        state: 'preparing',
      });
      await expect
        .poll(() => prepare(f.lifetime), { timeout: 5_000 })
        .toMatchObject({ state: 'ready' });
      expect(f.start).toHaveBeenCalledTimes(2);
    } finally {
      await f.owner.close();
      timeout.mockRestore();
      vi.mocked(database.requireDEntryNativeIdentity).mockReset();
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
    vi.mocked(database.requireDEntryNativeIdentity).mockResolvedValue(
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
      );
      expect(wait).not.toHaveBeenCalled();
      expect(f.start).not.toHaveBeenCalled();
    } finally {
      vi.mocked(database.requireDEntryNativeIdentity).mockReset();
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
    const timeout = new AbortController();
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const clock = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) =>
        ms === 300_000 ? timeout.signal : nativeTimeout(ms),
      );
    f.resolve.mockRejectedValue(new EgressError('STALE_BINDING'));
    vi.mocked(database.requireDEntryNativeIdentity).mockResolvedValue(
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
      expect(clock).toHaveBeenCalledWith(300_000);
      const reason = new DOMException(
        'Native inspection deadline',
        'TimeoutError',
      );
      timeout.abort(reason);
      expect(attempt.reason).toBe(reason);
      joined.resolve();
      await expect.poll(prepare).toEqual({ state: 'failed' });
      expect(wait).not.toHaveBeenCalled();
      expect(f.start).not.toHaveBeenCalled();
    } finally {
      timeout.abort();
      joined.resolve();
      clock.mockRestore();
      vi.mocked(database.requireDEntryNativeIdentity).mockReset();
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
          pressure: 'warn',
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
    vi.mocked(database.requireDEntryNativeIdentity).mockResolvedValue(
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
      vi.mocked(database.requireDEntryNativeIdentity).mockReset();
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
  vi.mocked(database.openDEntryAccountThread).mockResolvedValueOnce(root);
  vi.mocked(database.requireDEntryNativeIdentity).mockResolvedValueOnce({
    ...root,
    employeeRevision: 1,
    employeeVersionId: randomUUID(),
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
