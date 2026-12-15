import { setTimeout as delay } from 'node:timers/promises';
import type { RequestContext } from '@allrice/contracts';
import {
  PersonVmAccountAttestationFailed,
  PersonVmDiskPool,
  PersonVmError,
} from '@allrice/person-vm';
import { deferred } from '../../../../packages/model-gateway/src/gateway.fixture.js';
import {
  assertDEntryCutoverAdmission,
  assertDEntryCutoverOpen,
  DataAccessError,
  isDEntryFirstEmployee,
  requireDEntryNativeIdentity,
} from '@allrice/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as workbenchHttp from '../d-entry/account-workbench-http.js';
import { createProductionAccountWorkbench } from './production-account-workbench.js';

const fixture = vi.hoisted(() => ({
  read: vi.fn(),
  create: vi.fn(),
  start: vi.fn(),
  prewarm: vi.fn(),
  owner: vi.fn(),
  readHost: vi.fn(),
  readPhysicalStop: vi.fn(),
  confirmStopped: vi.fn(),
  hasUnfinishedWrites: vi.fn(),
  retireAfterPhysicalStop: vi.fn(),
  activate: vi.fn(),
  assertCurrentBinding: vi.fn(),
  withCurrentSelection: vi.fn(),
  withFirstAccount: vi.fn(),
}));

vi.mock('../native-web/account-runtime.js', () => ({
  createStageAAccountPersonVm: () => ({
    runtime: { afterAccountPhysicalStart: fixture.activate },
    close: async () => {},
    service: {
      create: fixture.create,
      start: fixture.start,
      prewarm: fixture.prewarm,
      assertCurrentBinding: fixture.assertCurrentBinding,
    },
  }),
}));
vi.mock('../d-entry/account-workbench-owner.js', () => ({
  createStageAAccountWorkbenchOwner: fixture.owner,
}));
vi.mock('../d-entry/business-schedule-retirement.js', () => ({
  createAccountScheduleRetirementOwner: () => ({ close: async () => {} }),
}));

vi.mock('@allrice/database', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  assertDEntryCutoverAdmission: vi.fn(),
  assertDEntryCutoverOpen: vi.fn(),
  isDEntryFirstEmployee: vi.fn(),
  requireDEntryNativeIdentity: vi.fn(),
}));

const context = { actor: { id: 'person' }, organizationId: 'organization' };
const identity = {
  personId: 'person',
  organizationId: 'organization',
  employeeInstanceId: 'employee',
  workspaceId: 'workspace',
  threadId: 'thread',
  employeeRevision: 1,
  employeeVersionId: 'version',
};

function workbench(
  lifetime: AbortSignal,
  diskPool?: PersonVmDiskPool,
  restoreEgress?: Parameters<
    typeof createProductionAccountWorkbench
  >[0]['restoreEgress'],
  idleMs = 1_200_000,
  recoverDetachedVm?: Parameters<
    typeof createProductionAccountWorkbench
  >[0]['recoverDetachedVm'],
) {
  return createProductionAccountWorkbench({
    providers: { native: { requireAccountLaunchProfile: vi.fn() }, disk: {} },
    vm: { store: { read: fixture.read }, diskPool },
    upgradeVmReader: { read: fixture.read },
    control: {
      retireAfterPhysicalStop: fixture.retireAfterPhysicalStop,
    },
    idle: { idleMs, sampleIntervalMs: 60_000, enabled: () => false },
    restoreEgress,
    recoverDetachedVm,
    store: {
      read: fixture.readHost,
      readPhysicalStop: fixture.readPhysicalStop,
      confirmStopped: fixture.confirmStopped,
      hasUnfinishedWrites: fixture.hasUnfinishedWrites,
    },
    authority: {
      withCurrentSelection: fixture.withCurrentSelection,
      withFirstAccount: fixture.withFirstAccount,
    },
    lifetime,
  } as unknown as Parameters<typeof createProductionAccountWorkbench>[0]);
}

function startVm(
  diskPool?: PersonVmDiskPool,
  restoreEgress?: Parameters<
    typeof createProductionAccountWorkbench
  >[0]['restoreEgress'],
  retainedOnly?: true,
) {
  const lifetime = new AbortController();
  workbench(lifetime.signal, diskPool, restoreEgress);
  const { startVm: start, resumeRunningVm } = fixture.owner.mock.calls[0]![0];
  return (signal = lifetime.signal, attempt?: object) =>
    retainedOnly
      ? resumeRunningVm(context, signal, identity)
      : start(context, identity, signal, attempt);
}

describe('production account workbench physical startup', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    fixture.withCurrentSelection.mockImplementation(
      (_context, _identity, _signal, work: () => Promise<unknown>) => work(),
    );
    fixture.withFirstAccount.mockImplementation(
      (_context, _signal, work: () => Promise<unknown>) => work(),
    );
  });

  it('repairs the detached generation during retained preparation and uses the next epoch on cold start', async () => {
    const signal = new AbortController().signal;
    const restore = vi.fn();
    const running = {
      vmId: 'vm',
      personId: identity.personId,
      organizationId: identity.organizationId,
      instanceId: 'previous',
      leaseEpoch: 3,
      phase: 'running',
      diskRetained: true,
      leaseOwner: null,
      egressReceipt: { bindingId: 'old' },
      nativeCreated: true,
      prewarmDeletionFence: 'prior-fence',
    };
    fixture.read.mockResolvedValue(running);
    const recover = vi.fn(async () => {
      fixture.read.mockResolvedValue({
        ...running,
        phase: 'stopped',
        egressReceipt: null,
      });
      return true;
    });
    fixture.start.mockResolvedValue({ phase: 'running' });
    workbench(signal, undefined, restore, 1_200_000, recover);
    const { admitAttempt, resumeRunningVm, startVm } =
      fixture.owner.mock.calls[0]![0];
    const attempt = {};
    await admitAttempt(context, signal, attempt, identity);
    await expect(
      resumeRunningVm(context, signal, identity, attempt),
    ).resolves.toBe(false);
    expect(fixture.start).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
    await expect(startVm(context, identity, signal, attempt)).resolves.toEqual({
      phase: 'running',
    });
    expect(recover).toHaveBeenCalledTimes(1);
    expect(fixture.start).toHaveBeenCalledWith(
      context,
      signal,
      expect.objectContaining({
        vmId: 'vm',
        instanceId: null,
        leaseEpoch: 4,
        deletionFence: 'prior-fence',
      }),
    );
    expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.activate).not.toHaveBeenCalled();
  });

  it('preserves BrandMedia and legacy proof options through the published production carrier', async () => {
    const login: RequestContext = {
      ...context,
      actor: { ...context.actor, type: 'user' },
      workspaceId: identity.workspaceId,
      requestId: 'request',
      sessionId: 'login',
      authenticatedAt: new Date(0).toISOString(),
      memberships: [],
    };
    const assertCurrent =
      vi.fn<workbenchHttp.DEntryAccountDocument['assertCurrent']>();
    const signal = new AbortController().signal;
    fixture.owner.mockReturnValueOnce({
      lookup: () => ({
        personId: identity.personId,
        vmId: 'vm',
        assertCurrent,
      }),
      close: async () => {},
    });
    const install = vi
      .spyOn(workbenchHttp, 'installDEntryAccountWorkbench')
      .mockReturnValue(() => {});
    const mounted = workbench(signal);
    try {
      mounted.publish();
      const carrier = await install.mock.lastCall![0].lookup('account');
      await carrier!.assertCurrent(login, signal, true);
      await carrier!.assertCurrent(login, signal);
      expect(assertCurrent.mock.calls).toEqual([
        [login, signal, true],
        [login, signal],
      ]);
    } finally {
      await mounted.close();
      install.mockRestore();
    }
  });

  it('reserves a missing account disk before starting the first VM', async () => {
    const signal = new AbortController().signal;
    fixture.read.mockResolvedValue(null);
    fixture.create.mockResolvedValue({ vmId: 'created-vm', phase: 'stopped' });
    fixture.start.mockResolvedValue({ vmId: 'created-vm', phase: 'running' });

    await expect(startVm()(signal)).resolves.toEqual({
      vmId: 'created-vm',
      phase: 'running',
    });

    expect(fixture.withCurrentSelection).toHaveBeenCalledExactlyOnceWith(
      context,
      identity,
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(fixture.read).toHaveBeenCalledExactlyOnceWith(
      identity.personId,
      signal,
    );
    expect(fixture.create).toHaveBeenCalledExactlyOnceWith(
      context,
      expect.any(AbortSignal),
      {
        vmId: null,
        instanceId: null,
        leaseEpoch: 1,
        deletionFence: null,
        assertAuthority: expect.any(Function),
      },
    );
    expect(fixture.create).toHaveBeenCalledBefore(fixture.start);
    expect(fixture.start).toHaveBeenCalledExactlyOnceWith(
      context,
      expect.any(AbortSignal),
      {
        vmId: 'created-vm',
        instanceId: null,
        leaseEpoch: 1,
        deletionFence: null,
        assertAuthority: expect.any(Function),
      },
    );
  });

  it('starts a retained VM without provisioning a replacement', async () => {
    fixture.read.mockResolvedValue({
      organizationId: context.organizationId,
      vmId: 'retained-vm',
      leaseEpoch: 2,
      prewarmDeletionFence: 'retain-fence',
      phase: 'stopped',
      diskRetained: true,
    });

    await startVm()();

    expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.start).toHaveBeenCalledExactlyOnceWith(
      context,
      expect.any(AbortSignal),
      {
        vmId: 'retained-vm',
        instanceId: null,
        leaseEpoch: 3,
        deletionFence: 'retain-fence',
        assertAuthority: expect.any(Function),
      },
    );
  });

  it.each([
    'stopped',
    'wrong job binding',
    'ready',
    'attestation failed',
  ] as const)(
    'checks only the exact running account before admission (%s)',
    async (state) => {
      const binding = {
        personId: 'person',
        organizationId: 'organization',
        vmId: 'vm',
        instanceId: 'instance',
        leaseEpoch: 2,
      };
      fixture.read.mockResolvedValue({
        ...binding,
        phase: state === 'stopped' ? 'stopped' : 'running',
        egressReceipt: {},
        nativeCreated: true,
        diskRetained: true,
      });
      fixture.readHost.mockResolvedValue({
        key: {
          ...binding,
          instanceId:
            state === 'wrong job binding' ? 'prior' : binding.instanceId,
          generation: 'host',
        },
        phase: 'running',
        jobId: 'confirmed-job',
      });
      vi.mocked(requireDEntryNativeIdentity).mockResolvedValue(identity);
      const restore = vi.fn(async () => {});
      const prepare = startVm(undefined, restore, true);
      const exact = state === 'ready' || state === 'attestation failed';
      if (state === 'attestation failed') {
        const error = new PersonVmAccountAttestationFailed();
        fixture.activate.mockRejectedValueOnce(error);
        await expect(prepare()).rejects.toBe(error);
      } else await expect(prepare()).resolves.toBe(exact);
      expect(restore).toHaveBeenCalledTimes(exact ? 1 : 0);
      expect(fixture.activate).toHaveBeenCalledTimes(exact ? 1 : 0);
      expect(fixture.start).not.toHaveBeenCalled();
      expect(fixture.create).not.toHaveBeenCalled();
    },
  );

  it('defers background refill while a foreground account open reclaims the live gateway', async () => {
    const observation = vi.fn();
    const withLock = vi.fn(async () => undefined);
    // Refill must return before acquiring any lock or touching storage.
    const pool = new PersonVmDiskPool(
      '/unused',
      { withLock },
      observation,
      {} as NonNullable<ConstructorParameters<typeof PersonVmDiskPool>[3]>,
    );
    fixture.read.mockResolvedValue({
      organizationId: context.organizationId,
      phase: 'running',
      instanceId: 'retained',
    });
    const release = deferred();
    const entered = deferred();
    const restore = vi.fn(async () => {
      entered.resolve();
      await release.promise;
    });
    const opening = startVm(pool, restore)();
    try {
      await entered.promise;
      await expect(pool.refill(new AbortController().signal)).resolves.toBe(
        'retry',
      );
      expect(withLock).not.toHaveBeenCalled();
      expect(observation).toHaveBeenCalledWith({
        event: 'foreground-deferred',
        at: expect.any(String),
      });
      expect(fixture.start).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await opening;
    }
    await pool.refill(new AbortController().signal);
    expect(withLock).toHaveBeenCalledOnce();
  });

  it.each([
    { cause: undefined, expected: undefined },
    { cause: new PersonVmError('PROVIDER_FAILED'), expected: 'LEASE_CONFLICT' },
    {
      cause: new PersonVmAccountAttestationFailed(),
      expected: 'PROVIDER_FAILED',
    },
    {
      cause: new DOMException('Native proof deadline', 'TimeoutError'),
      expected: 'LEASE_CONFLICT',
    },
    { cause: 'supervisor-poll-deadline', expected: 'LEASE_CONFLICT' },
    { cause: 'pre-proof-lease-lost', expected: 'LEASE_CONFLICT' },
    { cause: 'post-proof-lease-lost', expected: 'LEASE_CONFLICT' },
    { cause: 'caller-cancelled', expected: undefined },
    {
      cause: new PersonVmError('AUTHORIZATION_DENIED'),
      expected: 'AUTHORIZATION_DENIED',
    },
    {
      cause: new PersonVmError('CLEANUP_INCOMPLETE'),
      expected: 'CLEANUP_INCOMPLETE',
    },
  ])(
    'joins the live Host supervisor without a physical start lease ($expected)',
    async ({ cause, expected }) => {
      const binding = {
        personId: 'person',
        organizationId: 'organization',
        vmId: 'vm',
        instanceId: 'instance',
        leaseEpoch: 2,
      };
      const host = { ...binding, generation: 'host' };
      fixture.read.mockResolvedValue({
        ...binding,
        phase: 'running',
        egressReceipt: {},
        nativeCreated: true,
        diskRetained: true,
      });
      fixture.readHost.mockResolvedValue({
        key: host,
        phase: 'running',
        jobId: 'exact-job',
      });
      const caller = new AbortController();
      const callerReason = Error('Browser preparation ended');
      if (cause === 'caller-cancelled')
        fixture.activate.mockImplementationOnce(() => {
          caller.abort(callerReason);
          throw new DOMException('Native proof deadline', 'TimeoutError');
        });
      else if (
        cause === 'pre-proof-lease-lost' ||
        cause === 'post-proof-lease-lost'
      ) {
        if (cause === 'post-proof-lease-lost')
          fixture.assertCurrentBinding.mockResolvedValueOnce(undefined);
        fixture.assertCurrentBinding.mockRejectedValueOnce(
          new PersonVmError('LEASE_LOST'),
        );
      } else if (cause === 'supervisor-poll-deadline')
        fixture.activate.mockImplementation(() =>
          delay(1000, undefined, {
            signal: AbortSignal.abort(
              new DOMException('Native proof deadline', 'TimeoutError'),
            ),
          }),
        );
      else if (cause) fixture.activate.mockRejectedValue(cause);
      else fixture.activate.mockResolvedValue(undefined);
      vi.mocked(requireDEntryNativeIdentity).mockResolvedValue(identity);
      const restore = vi.fn(async () => {});
      const opening = startVm(undefined, restore)(caller.signal);
      if (cause === 'caller-cancelled')
        await expect(opening).rejects.toBe(callerReason);
      else if (expected)
        await expect(opening).rejects.toMatchObject({ code: expected });
      else await opening;
      if (cause === 'pre-proof-lease-lost')
        expect(fixture.activate).not.toHaveBeenCalled();
      else
        expect(fixture.activate).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining(binding),
          expect.any(Function),
          expect.any(AbortSignal),
          context,
        );
      expect(fixture.assertCurrentBinding).toHaveBeenCalledTimes(
        !cause || cause === 'post-proof-lease-lost' ? 2 : 1,
      );
      expect(fixture.start).not.toHaveBeenCalled();
      expect(fixture.create).not.toHaveBeenCalled();
    },
  );

  it('does not start when disk reservation fails', async () => {
    fixture.read.mockResolvedValue(null);
    fixture.create.mockRejectedValue(Error('reservation failed'));

    await expect(startVm()()).rejects.toThrow('reservation failed');
    expect(fixture.start).not.toHaveBeenCalled();
  });

  it('resumes an interrupted first disk create before retrying startup', async () => {
    fixture.read.mockResolvedValueOnce(null).mockResolvedValueOnce({
      organizationId: context.organizationId,
      vmId: 'reserved-vm',
      leaseEpoch: 3,
      prewarmDeletionFence: 'disk-generation',
      phase: 'failed',
      instanceId: null,
      nativeCreated: false,
      diskRetained: true,
    });
    fixture.create
      .mockRejectedValueOnce(Error('disk provider interrupted'))
      .mockResolvedValueOnce({ phase: 'stopped' });
    fixture.start.mockResolvedValue({ phase: 'running' });
    const open = startVm();

    await expect(open()).rejects.toThrow('disk provider interrupted');
    expect(fixture.start).not.toHaveBeenCalled();
    await expect(open()).resolves.toEqual({ phase: 'running' });

    expect(fixture.create).toHaveBeenCalledTimes(2);
    expect(fixture.create).toHaveBeenLastCalledWith(
      context,
      expect.any(AbortSignal),
      {
        vmId: 'reserved-vm',
        instanceId: null,
        leaseEpoch: 4,
        deletionFence: 'disk-generation',
        assertAuthority: expect.any(Function),
      },
    );
    expect(fixture.start).toHaveBeenCalledTimes(1);
  });

  it('does not read or allocate a disk when current employee authority is denied', async () => {
    fixture.withCurrentSelection.mockRejectedValue(Error('not authorized'));

    await expect(startVm()()).rejects.toThrow('not authorized');
    expect(fixture.read).not.toHaveBeenCalled();
    expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.start).not.toHaveBeenCalled();
  });

  it.each([5 * 60_000, 20 * 60_000, 60 * 60_000])(
    'passes configured input.idle.idleMs (%d ms) dynamically as reconnectGraceMs',
    async (idleMs) => {
      const lifetime = new AbortController();
      fixture.owner.mockReturnValueOnce({ close: async () => {} });
      const mounted = workbench(lifetime.signal, undefined, undefined, idleMs);
      try {
        expect(fixture.owner).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            reconnectGraceMs: idleMs,
          }),
        );
      } finally {
        await mounted.close();
      }
    },
  );

  it.each([0, -1, Number.NaN, 2_147_483_648])(
    'rejects invalid input.idle.idleMs (%s) before allocating workbench owners',
    (invalidIdleMs) => {
      const lifetime = new AbortController();
      expect(() =>
        workbench(lifetime.signal, undefined, undefined, invalidIdleMs),
      ).toThrow(RangeError);
      expect(fixture.owner).not.toHaveBeenCalled();
    },
  );

  it('recreates a purged account VM with replacesVmId and deletionFence before starting', async () => {
    const signal = new AbortController().signal;
    fixture.read.mockResolvedValue({
      organizationId: context.organizationId,
      vmId: 'purged-vm',
      leaseEpoch: 2,
      prewarmDeletionFence: 'purge-fence',
      phase: 'deleted',
      instanceId: null,
      nativeCreated: false,
      diskRetained: false,
    });
    fixture.create.mockResolvedValue({ vmId: 'fresh-vm', phase: 'stopped' });
    fixture.start.mockResolvedValue({ vmId: 'fresh-vm', phase: 'running' });

    await expect(startVm()(signal)).resolves.toEqual({
      vmId: 'fresh-vm',
      phase: 'running',
    });

    expect(fixture.create).toHaveBeenCalledExactlyOnceWith(
      context,
      expect.any(AbortSignal),
      {
        vmId: null,
        instanceId: null,
        leaseEpoch: 3,
        replacesVmId: 'purged-vm',
        deletionFence: 'purge-fence',
        assertAuthority: expect.any(Function),
      },
    );
    expect(fixture.create.mock.calls[0]![2]).not.toHaveProperty(
      'restoreRetained',
    );
    expect(fixture.create).toHaveBeenCalledBefore(fixture.start);
    expect(fixture.start).toHaveBeenCalledExactlyOnceWith(
      context,
      expect.any(AbortSignal),
      {
        vmId: 'fresh-vm',
        instanceId: null,
        leaseEpoch: 3,
        deletionFence: 'purge-fence',
        assertAuthority: expect.any(Function),
      },
    );
  });

  it('restores a retained-disk deleted account VM with restoreRetained and deletionFence before starting', async () => {
    const signal = new AbortController().signal;
    fixture.read.mockResolvedValue({
      organizationId: context.organizationId,
      vmId: 'retained-vm',
      leaseEpoch: 4,
      prewarmDeletionFence: 'retain-fence',
      phase: 'deleted',
      instanceId: 'prior-instance',
      nativeCreated: true,
      diskRetained: true,
    });
    fixture.create.mockResolvedValue({ vmId: 'retained-vm', phase: 'stopped' });
    fixture.start.mockResolvedValue({ vmId: 'retained-vm', phase: 'running' });

    await expect(startVm()(signal)).resolves.toEqual({
      vmId: 'retained-vm',
      phase: 'running',
    });

    expect(fixture.create).toHaveBeenCalledExactlyOnceWith(
      context,
      expect.any(AbortSignal),
      {
        vmId: 'retained-vm',
        instanceId: null,
        leaseEpoch: 5,
        restoreRetained: true,
        deletionFence: 'retain-fence',
        assertAuthority: expect.any(Function),
      },
    );
    expect(fixture.create.mock.calls[0]![2]).not.toHaveProperty('replacesVmId');
    expect(fixture.create).toHaveBeenCalledBefore(fixture.start);
    expect(fixture.start).toHaveBeenCalledExactlyOnceWith(
      context,
      expect.any(AbortSignal),
      {
        vmId: 'retained-vm',
        instanceId: null,
        leaseEpoch: 5,
        deletionFence: 'retain-fence',
        assertAuthority: expect.any(Function),
      },
    );
  });

  it('retains the initial deletionFence across LEASE_CONFLICT retries in the same open attempt', async () => {
    const signal = new AbortController().signal;
    const attempt = {};
    const open = startVm();
    fixture.read
      .mockResolvedValueOnce({
        organizationId: context.organizationId,
        vmId: 'vm-1',
        leaseEpoch: 2,
        prewarmDeletionFence: 'fence-before-delete',
        phase: 'stopped',
        diskRetained: true,
      })
      .mockResolvedValueOnce({
        organizationId: context.organizationId,
        vmId: 'vm-1',
        leaseEpoch: 2,
        prewarmDeletionFence: 'fence-after-delete',
        phase: 'deleted',
        diskRetained: false,
      });
    fixture.start.mockRejectedValueOnce(new PersonVmError('LEASE_CONFLICT'));

    await expect(open(signal, attempt)).rejects.toMatchObject({
      code: 'LEASE_CONFLICT',
    });
    await expect(open(signal, attempt)).rejects.toMatchObject({
      code: 'LEASE_LOST',
    });
    expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.start).toHaveBeenCalledTimes(1);
  });

  it('settles a pre-existing stale host and retires its local controller before replacing a purged VM', async () => {
    const signal = new AbortController().signal;
    const staleKey = {
      personId: 'person',
      organizationId: context.organizationId,
      vmId: 'purged-vm',
      instanceId: 'stale-instance',
      leaseEpoch: 2,
      generation: 'stale-gen',
    };
    const proof = {
      kind: 'vm-stopped',
      host: staleKey,
      receiptId: 'purge-audit-1',
    };
    fixture.read.mockResolvedValue({
      personId: 'person',
      organizationId: context.organizationId,
      vmId: 'purged-vm',
      leaseEpoch: 2,
      prewarmDeletionFence: 'purge-fence',
      phase: 'deleted',
      instanceId: null,
      nativeCreated: false,
      diskRetained: false,
    });
    fixture.readHost.mockResolvedValue({ key: staleKey, phase: 'running' });
    fixture.readPhysicalStop.mockResolvedValue(proof);
    fixture.confirmStopped.mockResolvedValue(true);
    fixture.create.mockResolvedValue({ vmId: 'fresh-vm', phase: 'stopped' });
    fixture.start.mockResolvedValue({ vmId: 'fresh-vm', phase: 'running' });

    await expect(startVm()(signal)).resolves.toEqual({
      vmId: 'fresh-vm',
      phase: 'running',
    });

    expect(fixture.readPhysicalStop).toHaveBeenCalledExactlyOnceWith(staleKey);
    expect(fixture.retireAfterPhysicalStop).toHaveBeenCalledExactlyOnceWith(
      staleKey,
      signal,
    );
    expect(fixture.confirmStopped).toHaveBeenCalledExactlyOnceWith(proof);
    expect(fixture.retireAfterPhysicalStop).toHaveBeenCalledBefore(
      fixture.confirmStopped,
    );
    expect(fixture.confirmStopped).toHaveBeenCalledBefore(fixture.create);
  });

  it.each(['LEASE_LOST', 'CLEANUP_INCOMPLETE'] as const)(
    'does not call start when recreating a deleted VM rejects with %s',
    async (code) => {
      fixture.read.mockResolvedValue({
        organizationId: context.organizationId,
        vmId: 'deleted-vm',
        leaseEpoch: 1,
        prewarmDeletionFence: 'fence-1',
        phase: 'deleted',
        instanceId: null,
        nativeCreated: false,
        diskRetained: code === 'CLEANUP_INCOMPLETE',
      });
      fixture.create.mockRejectedValueOnce(new PersonVmError(code));

      await expect(startVm()()).rejects.toMatchObject({ code });
      expect(fixture.start).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      label: 'purge-disk',
      diskRetained: false,
      expectedTarget: {
        vmId: null,
        instanceId: null,
        leaseEpoch: 2,
        replacesVmId: 'deleted-first-vm',
        deletionFence: 'first-fence',
      },
    },
    {
      label: 'retain-disk',
      diskRetained: true,
      expectedTarget: {
        vmId: 'deleted-first-vm',
        instanceId: null,
        leaseEpoch: 2,
        restoreRetained: true,
        deletionFence: 'first-fence',
      },
    },
  ])(
    'recreates a deleted VM through firstEntry ($label) and never creates on resumeRunningVm',
    async ({ diskRetained, expectedTarget }) => {
      const lifetime = new AbortController();
      const restore = vi.fn(async () => {});
      workbench(lifetime.signal, undefined, restore);
      const { startFirstVm, resumeRunningVm } = fixture.owner.mock.calls[0]![0];
      const firstContext = { ...context, workspaceId: identity.workspaceId };
      fixture.read.mockResolvedValue({
        organizationId: context.organizationId,
        vmId: 'deleted-first-vm',
        leaseEpoch: 1,
        prewarmDeletionFence: 'first-fence',
        phase: 'deleted',
        instanceId: null,
        nativeCreated: false,
        diskRetained,
      });
      fixture.create.mockResolvedValue({
        vmId: diskRetained ? 'deleted-first-vm' : 'fresh-first-vm',
        phase: 'stopped',
      });
      fixture.start.mockResolvedValue({ phase: 'running' });

      await expect(
        resumeRunningVm(firstContext, lifetime.signal),
      ).resolves.toBe(false);
      expect(fixture.create).not.toHaveBeenCalled();
      expect(fixture.start).not.toHaveBeenCalled();

      await expect(
        startFirstVm(firstContext, lifetime.signal),
      ).resolves.toEqual({ phase: 'running' });
      expect(fixture.withFirstAccount).toHaveBeenCalledTimes(2);
      expect(fixture.create).toHaveBeenCalledExactlyOnceWith(
        firstContext,
        expect.any(AbortSignal),
        {
          ...expectedTarget,
          assertAuthority: expect.any(Function),
        },
      );
      expect(fixture.start).toHaveBeenCalledExactlyOnceWith(
        firstContext,
        expect.any(AbortSignal),
        {
          vmId: diskRetained ? 'deleted-first-vm' : 'fresh-first-vm',
          instanceId: null,
          leaseEpoch: 2,
          deletionFence: 'first-fence',
          assertAuthority: expect.any(Function),
        },
      );
    },
  );

  it.each([
    {
      scenario: 'exact binding',
      host: {
        vmId: 'vm-1',
        instanceId: 'inst-2',
        leaseEpoch: 2,
        phase: 'running',
      },
      shouldConfirm: true,
    },
    {
      scenario: 'lagging prior-epoch host on same VM',
      host: {
        vmId: 'vm-1',
        instanceId: 'inst-1',
        leaseEpoch: 1,
        phase: 'running',
      },
      shouldConfirm: true,
    },
    {
      scenario:
        'already stopped prior-epoch host (for idempotent A2 write settlement)',
      host: {
        vmId: 'vm-1',
        instanceId: 'inst-1',
        leaseEpoch: 1,
        phase: 'stopped',
      },
      shouldConfirm: true,
    },
    {
      scenario: 'different VM id',
      host: {
        vmId: 'vm-0',
        instanceId: 'inst-1',
        leaseEpoch: 1,
        phase: 'running',
      },
      shouldConfirm: false,
    },
    {
      scenario: 'newer epoch host',
      host: {
        vmId: 'vm-1',
        instanceId: 'inst-3',
        leaseEpoch: 3,
        phase: 'running',
      },
      shouldConfirm: false,
    },
  ])(
    'confirmPhysicalStop handles $scenario',
    async ({ host, shouldConfirm }) => {
      const lifetime = new AbortController();
      fixture.owner.mockReturnValueOnce({ close: async () => {} });
      const mounted = workbench(lifetime.signal);
      try {
        const key = {
          personId: 'person',
          organizationId: context.organizationId,
          vmId: host.vmId,
          instanceId: host.instanceId,
          leaseEpoch: host.leaseEpoch,
          generation: 'gen-1',
        };
        const proof = { kind: 'vm-stopped', host: key, receiptId: 'stop-1' };
        fixture.readHost.mockResolvedValue({ key, phase: host.phase });
        fixture.readPhysicalStop.mockResolvedValue(proof);
        fixture.confirmStopped.mockResolvedValue(true);

        await mounted.confirmPhysicalStop(
          {
            personId: 'person',
            organizationId: context.organizationId,
            vmId: 'vm-1',
            instanceId: 'inst-2',
            leaseEpoch: 2,
          },
          lifetime.signal,
        );

        expect(fixture.readPhysicalStop).toHaveBeenCalledTimes(
          shouldConfirm ? 1 : 0,
        );
        expect(fixture.retireAfterPhysicalStop).toHaveBeenCalledTimes(
          shouldConfirm ? 1 : 0,
        );
        expect(fixture.confirmStopped).toHaveBeenCalledTimes(
          shouldConfirm ? 1 : 0,
        );
        if (shouldConfirm) {
          expect(fixture.retireAfterPhysicalStop).toHaveBeenCalledWith(
            key,
            lifetime.signal,
          );
          expect(fixture.retireAfterPhysicalStop).toHaveBeenCalledBefore(
            fixture.confirmStopped,
          );
          expect(fixture.confirmStopped).toHaveBeenCalledWith(proof);
        }
      } finally {
        await mounted.close();
      }
    },
  );

  it('rejects switching from restore-retained (erasing checkpoint) to replace-purged on LEASE_CONFLICT retry with the same fence', async () => {
    const signal = new AbortController().signal;
    const attempt = {};
    const lifetime = new AbortController();
    fixture.owner.mockReturnValueOnce({ close: async () => {} });
    workbench(lifetime.signal);
    const ownerInput = fixture.owner.mock.calls.at(-1)?.[0] as {
      admitAttempt: (
        ctx: RequestContext,
        sig: AbortSignal,
        attemptToken: object,
      ) => Promise<void>;
      startVm: (
        ctx: RequestContext,
        id: typeof identity,
        sig: AbortSignal,
        attemptToken?: object,
      ) => Promise<unknown>;
    };
    fixture.read
      .mockResolvedValueOnce({
        personId: 'person',
        organizationId: context.organizationId,
        vmId: 'vm-erasing',
        leaseEpoch: 3,
        prewarmDeletionFence: 'erasing-fence',
        phase: 'deleted',
        instanceId: null,
        nativeCreated: false,
        diskRetained: true,
      })
      .mockResolvedValueOnce({
        personId: 'person',
        organizationId: context.organizationId,
        vmId: 'vm-erasing',
        leaseEpoch: 3,
        prewarmDeletionFence: 'erasing-fence',
        phase: 'deleted',
        instanceId: null,
        nativeCreated: false,
        diskRetained: true,
      })
      .mockResolvedValueOnce({
        personId: 'person',
        organizationId: context.organizationId,
        vmId: 'vm-erasing',
        leaseEpoch: 3,
        prewarmDeletionFence: 'erasing-fence',
        phase: 'deleted',
        instanceId: null,
        nativeCreated: false,
        diskRetained: false,
      });
    fixture.create.mockRejectedValueOnce(new PersonVmError('LEASE_CONFLICT'));

    await ownerInput.admitAttempt(
      context as unknown as RequestContext,
      signal,
      attempt,
    );
    await expect(
      ownerInput.startVm(
        context as unknown as RequestContext,
        identity,
        signal,
        attempt,
      ),
    ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
    await expect(
      ownerInput.startVm(
        context as unknown as RequestContext,
        identity,
        signal,
        attempt,
      ),
    ).rejects.toMatchObject({ code: 'LEASE_LOST' });
    expect(fixture.create).toHaveBeenCalledTimes(1);
    expect(fixture.start).not.toHaveBeenCalled();
  });

  it('enforces the admitted deletionFence in resumeRunningVm and passes lease tx through assertAuthority without opening a second pool tx', async () => {
    const signal = new AbortController().signal;
    const attempt = {};
    const lifetime = new AbortController();
    const restoreEgress = vi.fn(async () => {});
    fixture.owner.mockReturnValueOnce({ close: async () => {} });
    workbench(lifetime.signal, undefined, restoreEgress);
    const ownerInput = fixture.owner.mock.calls.at(-1)?.[0] as {
      admitAttempt: (
        ctx: RequestContext,
        sig: AbortSignal,
        attemptToken: object,
      ) => Promise<void>;
      resumeRunningVm: (
        ctx: RequestContext,
        sig: AbortSignal,
        id?: typeof identity,
        attemptToken?: object,
      ) => Promise<boolean>;
      startVm: (
        ctx: RequestContext,
        id: typeof identity,
        sig: AbortSignal,
        attemptToken?: object,
      ) => Promise<unknown>;
      startFirstVm: (
        ctx: RequestContext,
        sig: AbortSignal,
        attemptToken?: object,
      ) => Promise<unknown>;
    };

    // 1. Admitted on stopped vm-1; admin deletes before resumeRunningVm wakes -> LEASE_LOST, no restoreEgress.
    fixture.read
      .mockResolvedValueOnce({
        personId: 'person',
        organizationId: context.organizationId,
        vmId: 'vm-1',
        leaseEpoch: 1,
        prewarmDeletionFence: 'fence-1',
        phase: 'stopped',
        diskRetained: true,
      })
      .mockResolvedValueOnce({
        personId: 'person',
        organizationId: context.organizationId,
        vmId: 'vm-1',
        leaseEpoch: 1,
        prewarmDeletionFence: 'fence-2',
        phase: 'deleted',
        diskRetained: false,
      });
    await ownerInput.admitAttempt(
      context as unknown as RequestContext,
      signal,
      attempt,
    );
    await expect(
      ownerInput.resumeRunningVm(
        context as unknown as RequestContext,
        signal,
        identity,
        attempt,
      ),
    ).rejects.toMatchObject({ code: 'LEASE_LOST' });
    expect(restoreEgress).not.toHaveBeenCalled();

    // 2. When PersonVmService supplies a lease TransactionSql, create() and start() assertAuthority
    //    use it directly (zero getDatabase() pool borrows).
    const fakeTx = { __leaseTx: true } as unknown as Parameters<
      typeof assertDEntryCutoverAdmission
    >[0];
    vi.mocked(assertDEntryCutoverAdmission).mockResolvedValue(
      undefined as never,
    );
    vi.mocked(assertDEntryCutoverOpen).mockClear();
    vi.mocked(requireDEntryNativeIdentity).mockResolvedValue(identity);
    vi.mocked(isDEntryFirstEmployee).mockResolvedValue(true);
    fixture.read.mockResolvedValue({
      personId: 'person',
      organizationId: context.organizationId,
      vmId: 'vm-1',
      leaseEpoch: 1,
      prewarmDeletionFence: null,
      phase: 'deleted',
      diskRetained: false,
      nativeCreated: false,
      instanceId: null,
    });
    fixture.create.mockImplementation(
      async (
        _ctx: unknown,
        sig: AbortSignal,
        target?: {
          assertAuthority: (s: AbortSignal, tx?: unknown) => Promise<void>;
        },
      ) => {
        await target?.assertAuthority(sig, fakeTx);
        return { vmId: 'vm-2', phase: 'stopped' };
      },
    );
    fixture.start.mockImplementation(
      async (
        _ctx: unknown,
        sig: AbortSignal,
        target?: {
          assertAuthority: (s: AbortSignal, tx?: unknown) => Promise<void>;
        },
      ) => {
        await target?.assertAuthority(sig, fakeTx);
        return { phase: 'running' };
      },
    );
    await ownerInput.startVm(
      context as unknown as RequestContext,
      identity,
      signal,
    );
    expect(assertDEntryCutoverAdmission).toHaveBeenCalledWith(
      fakeTx,
      'account',
      signal,
    );
    expect(assertDEntryCutoverOpen).not.toHaveBeenCalled();
    // P1-2: FULL requireDEntryNativeIdentity runs on BOTH create AND start on fakeTx.
    expect(requireDEntryNativeIdentity).toHaveBeenCalledTimes(2);
    expect(requireDEntryNativeIdentity).toHaveBeenCalledWith(
      context,
      {
        workspaceId: identity.workspaceId,
        employeeInstanceId: identity.employeeInstanceId,
        threadId: identity.threadId,
      },
      expect.objectContaining({
        tx: fakeTx,
        deferDenialAudit: expect.any(Function),
      }),
    );

    // P2-1: deferDenialAudit callbacks are collected and executed even when denied throws.
    const auditWrite = vi.fn(async () => {});
    vi.mocked(requireDEntryNativeIdentity).mockImplementationOnce(
      async (_ctx, _sel, opts) => {
        opts?.deferDenialAudit?.(auditWrite);
        throw new DataAccessError('authorization_denied');
      },
    );
    await expect(
      ownerInput.startVm(
        context as unknown as RequestContext,
        identity,
        signal,
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    expect(auditWrite).toHaveBeenCalledOnce();

    // P1-2: UPGRADE_OPEN_REQUIRED fallback preserves identity.threadId instead of nulling it.
    fixture.read.mockResolvedValue({
      personId: 'person',
      organizationId: context.organizationId,
      vmId: 'vm-1',
      leaseEpoch: 1,
      prewarmDeletionFence: null,
      phase: 'running',
      diskRetained: true,
      nativeCreated: true,
      instanceId: 'inst-1',
    });
    fixture.readHost.mockResolvedValue({
      key: {
        personId: 'person',
        organizationId: context.organizationId,
        vmId: 'vm-1',
        instanceId: 'inst-1',
        leaseEpoch: 1,
        generation: 'gen-1',
      },
      phase: 'running',
      jobId: 'job-1',
    });
    fixture.start.mockRejectedValueOnce(
      new PersonVmError('UPGRADE_OPEN_REQUIRED'),
    );
    fixture.prewarm.mockResolvedValueOnce({ phase: 'running', vmId: 'vm-1' });
    fixture.withCurrentSelection.mockClear();
    await ownerInput.startVm(
      context as unknown as RequestContext,
      identity,
      signal,
    );
    expect(fixture.withCurrentSelection).toHaveBeenLastCalledWith(
      context,
      expect.objectContaining({ threadId: identity.threadId }),
      signal,
      expect.any(Function),
    );
    expect(fixture.prewarm).toHaveBeenCalledWith(
      context,
      expect.objectContaining({
        trigger: 'open',
        editorThreadId: identity.threadId,
      }),
      signal,
    );

    // P1-4: stopped predecessor Host with unfinished A2 writes and no physical stop proof rejects CLEANUP_INCOMPLETE.
    fixture.read.mockResolvedValue({
      personId: 'person',
      organizationId: context.organizationId,
      vmId: 'vm-1',
      leaseEpoch: 1,
      prewarmDeletionFence: null,
      phase: 'deleted',
      diskRetained: false,
      nativeCreated: false,
      instanceId: null,
    });
    fixture.readHost.mockResolvedValueOnce({
      key: {
        personId: 'person',
        organizationId: context.organizationId,
        vmId: 'vm-1',
        instanceId: 'inst-1',
        leaseEpoch: 1,
        generation: 'gen-1',
      },
      phase: 'stopped',
      jobId: null,
    });
    fixture.readPhysicalStop.mockResolvedValueOnce(null);
    fixture.hasUnfinishedWrites.mockResolvedValueOnce(true);
    await expect(
      ownerInput.startVm(
        context as unknown as RequestContext,
        identity,
        signal,
      ),
    ).rejects.toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
    fixture.readHost.mockResolvedValue(null);

    const firstContext = { ...context, workspaceId: 'workspace' };
    await ownerInput.startFirstVm(
      firstContext as unknown as RequestContext,
      signal,
    );
    expect(isDEntryFirstEmployee).toHaveBeenCalledWith(
      firstContext,
      'workspace',
      signal,
      fakeTx,
      { lock: false },
    );
  });
});
