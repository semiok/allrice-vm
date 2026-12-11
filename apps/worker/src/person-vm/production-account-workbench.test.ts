import { setTimeout as delay } from 'node:timers/promises';
import type { RequestContext } from '@allrice/contracts';
import {
  PersonVmAccountAttestationFailed,
  PersonVmDiskPool,
  PersonVmError,
} from '@allrice/person-vm';
import { deferred } from '../../../../packages/model-gateway/src/gateway.fixture.js';
import { requireDEntryNativeIdentity } from '@allrice/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as workbenchHttp from '../d-entry/account-workbench-http.js';
import { createProductionAccountWorkbench } from './production-account-workbench.js';

const fixture = vi.hoisted(() => ({
  read: vi.fn(),
  create: vi.fn(),
  start: vi.fn(),
  owner: vi.fn(),
  readHost: vi.fn(),
  activate: vi.fn(),
  assertCurrentBinding: vi.fn(),
  withCurrentSelection: vi.fn(),
}));

vi.mock('../native-web/account-runtime.js', () => ({
  createStageAAccountPersonVm: () => ({
    runtime: { afterAccountPhysicalStart: fixture.activate },
    close: async () => {},
    service: {
      create: fixture.create,
      start: fixture.start,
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
  assertDEntryCutoverOpen: vi.fn(),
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
) {
  return createProductionAccountWorkbench({
    providers: { native: { requireAccountLaunchProfile: vi.fn() }, disk: {} },
    vm: { store: { read: fixture.read }, diskPool },
    upgradeVmReader: { read: fixture.read },
    control: {},
    idle: { idleMs, sampleIntervalMs: 60_000, enabled: () => false },
    restoreEgress,
    store: { read: fixture.readHost },
    authority: { withCurrentSelection: fixture.withCurrentSelection },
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
  return (signal = lifetime.signal) =>
    retainedOnly
      ? resumeRunningVm(context, signal, identity)
      : start(context, identity, signal);
}

describe('production account workbench physical startup', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    fixture.withCurrentSelection.mockImplementation(
      (_context, _identity, _signal, work: () => Promise<unknown>) => work(),
    );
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
    fixture.create.mockResolvedValue({ phase: 'stopped' });
    fixture.start.mockResolvedValue({ phase: 'running' });

    await expect(startVm()(signal)).resolves.toEqual({ phase: 'running' });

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
    );
  });

  it('starts a retained VM without provisioning a replacement', async () => {
    fixture.read.mockResolvedValue({
      organizationId: context.organizationId,
      phase: 'stopped',
      diskRetained: true,
    });

    await startVm()();

    expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.start).toHaveBeenCalledTimes(1);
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
});
