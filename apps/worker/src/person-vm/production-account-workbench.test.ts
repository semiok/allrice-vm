import { PersonVmDiskPool } from '@allrice/person-vm';
import { deferred } from '../../../../packages/model-gateway/src/gateway.fixture.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createProductionAccountWorkbench } from './production-account-workbench.js';

const fixture = vi.hoisted(() => ({
  read: vi.fn(),
  create: vi.fn(),
  start: vi.fn(),
  owner: vi.fn(),
  withCurrentSelection: vi.fn(),
}));

vi.mock('../native-web/account-runtime.js', () => ({
  createStageAAccountPersonVm: () => ({
    service: { create: fixture.create, start: fixture.start },
  }),
}));
vi.mock('../d-entry/account-workbench-owner.js', () => ({
  createStageAAccountWorkbenchOwner: fixture.owner,
}));
vi.mock('../d-entry/business-schedule-retirement.js', () => ({
  createAccountScheduleRetirementOwner: vi.fn(),
}));

const context = { actor: { id: 'person' } };
const identity = { personId: 'person' };

function startVm(
  diskPool?: PersonVmDiskPool,
  restoreEgress?: Parameters<
    typeof createProductionAccountWorkbench
  >[0]['restoreEgress'],
) {
  const lifetime = new AbortController();
  createProductionAccountWorkbench({
    providers: { native: { requireAccountLaunchProfile: vi.fn() } },
    vm: { store: { read: fixture.read }, diskPool },
    restoreEgress,
    authority: { withCurrentSelection: fixture.withCurrentSelection },
    lifetime: lifetime.signal,
  } as unknown as Parameters<typeof createProductionAccountWorkbench>[0]);
  const { startVm: start } = fixture.owner.mock.calls[0]![0];
  return () => start(context, identity, lifetime.signal);
}

describe('production account workbench physical startup', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    fixture.withCurrentSelection.mockImplementation(
      (_context, _identity, _signal, work: () => Promise<unknown>) => work(),
    );
  });

  it('reserves a missing account disk before starting the first VM', async () => {
    fixture.read.mockResolvedValue(null);
    fixture.create.mockResolvedValue({ phase: 'stopped' });
    fixture.start.mockResolvedValue({ phase: 'running' });

    await expect(startVm()()).resolves.toEqual({ phase: 'running' });

    expect(fixture.withCurrentSelection).toHaveBeenCalledExactlyOnceWith(
      context,
      identity,
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(fixture.read).toHaveBeenCalledExactlyOnceWith(identity.personId);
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
    fixture.read.mockResolvedValue({ phase: 'stopped', diskRetained: true });

    await startVm()();

    expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.start).toHaveBeenCalledTimes(1);
  });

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
      });
      expect(fixture.start).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await opening;
    }
    await pool.refill(new AbortController().signal);
    expect(withLock).toHaveBeenCalledOnce();
  });

  it('does not start when disk reservation fails', async () => {
    fixture.read.mockResolvedValue(null);
    fixture.create.mockRejectedValue(Error('reservation failed'));

    await expect(startVm()()).rejects.toThrow('reservation failed');
    expect(fixture.start).not.toHaveBeenCalled();
  });

  it('resumes an interrupted first disk create before retrying startup', async () => {
    fixture.read.mockResolvedValueOnce(null).mockResolvedValueOnce({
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
});
