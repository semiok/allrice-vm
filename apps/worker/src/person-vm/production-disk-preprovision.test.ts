import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import {
  PersonVmDiskPool,
  PersonVmError,
  type DiskPoolRefill,
  type PersonVmDiskPoolOptions,
  type PersonVmDiskPreparationTarget,
} from '@allrice/person-vm';
import {
  startProductionAccountDiskPoolRefill,
  startProductionDiskPreprovision,
} from './production-disk-preprovision.js';

type Input = Parameters<typeof startProductionDiskPreprovision>[0];
type Feed = ReturnType<Input['openFeed']>;
type Listener = Parameters<Feed['subscribe']>[0];
type Roster = Awaited<ReturnType<Input['readRoster']>>;
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const first = id(1);
const second = id(2);
const third = id(3);

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const inForeground = (work: () => Promise<DiskPoolRefill>) => work();
const checkRefillSettled = async () => true;

it('asks the active anonymous refill to yield and joins it before confirming pause or close', async () => {
  const hold = latch();
  let active: AbortSignal | undefined;
  const refill = vi.fn(async (signal: AbortSignal) => {
    active = signal;
    await hold.promise;
    return 'settled' as const;
  });
  const yieldForMaintenance = vi.fn(inForeground);
  const check = vi.fn(checkRefillSettled);
  const owner = startProductionAccountDiskPoolRefill({
    lifetime: new AbortController().signal,
    refill,
    inForeground: yieldForMaintenance,
    checkRefillSettled: check,
    observe: vi.fn(),
  });
  try {
    expect(refill).toHaveBeenCalledOnce();
    const paused = vi.fn();
    const pausing = owner.pause(new AbortController().signal).then(paused);
    expect(yieldForMaintenance).toHaveBeenCalledOnce();
    const settled = vi.fn();
    const closing = owner.close().then(settled);
    expect(active?.aborted).toBe(true);
    await Promise.resolve();
    expect(check).not.toHaveBeenCalled();
    expect(paused).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
    hold.resolve();
    await Promise.all([pausing, closing]);
    expect(check).toHaveBeenCalledOnce();
    expect(paused).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledOnce();
  } finally {
    hold.resolve();
    await owner.close();
  }
});

it('keeps the yield and pause in place after the maintenance wait expires', async () => {
  const hold = latch();
  const wait = new AbortController();
  const expired = Error('maintenance wait expired');
  const refill = vi.fn(async () => {
    await hold.promise;
    return 'retry' as const;
  });
  let yielding = false;
  const owner = startProductionAccountDiskPoolRefill({
    lifetime: new AbortController().signal,
    refill,
    async inForeground(work) {
      yielding = true;
      try {
        return await work();
      } finally {
        yielding = false;
      }
    },
    checkRefillSettled,
    observe: vi.fn(),
  });
  try {
    const pausing = owner.pause(wait.signal);
    expect(yielding).toBe(true);
    wait.abort(expired);
    await expect(pausing).rejects.toBe(expired);
    expect(yielding).toBe(true);
    owner.requestRefill();
    await turn();
    expect(refill).toHaveBeenCalledOnce();
    hold.resolve();
    await turn();
    expect(yielding).toBe(false);
    expect(refill).toHaveBeenCalledOnce();
    owner.resume();
    await turn();
    expect(refill).toHaveBeenCalledOnce();
    await owner.pause(new AbortController().signal);
    owner.resume();
    await turn();
    expect(refill).toHaveBeenCalledTimes(2);
  } finally {
    hold.resolve();
    await owner.close();
  }
});

it('does not restart refill after an unconfirmed account pool cleanup', async () => {
  const failure = new PersonVmError('CLEANUP_INCOMPLETE');
  const refill = vi.fn(async () => {
    throw failure;
  });
  const observe = vi.fn();
  const owner = startProductionAccountDiskPoolRefill({
    lifetime: new AbortController().signal,
    refill,
    inForeground,
    checkRefillSettled,
    observe,
  });
  await expect(owner.close()).rejects.toBe(failure);
  expect(refill).toHaveBeenCalledOnce();
  expect(observe).toHaveBeenCalledExactlyOnceWith('cleanup-incomplete');
});

it('preserves an independent pool-lock error after host close cancels the refill', async () => {
  const hold = latch();
  const failure = Error('pool SQL session failed to close');
  const observe = vi.fn();
  const owner = startProductionAccountDiskPoolRefill({
    lifetime: new AbortController().signal,
    async refill() {
      await hold.promise;
      throw failure;
    },
    inForeground,
    checkRefillSettled,
    observe,
  });
  const closing = owner.close();
  hold.resolve();
  await expect(closing).rejects.toBe(failure);
  await expect(owner.pause(new AbortController().signal)).rejects.toBe(failure);
  expect(observe).toHaveBeenCalledExactlyOnceWith('cleanup-incomplete');
});

it('returns the deadline and joins an independent ledger lock release failure during close', async () => {
  const hold = latch();
  const checking = latch();
  const wait = new AbortController();
  const expired = Error('maintenance wait expired');
  const unlockError = new PersonVmError('CLEANUP_INCOMPLETE', {
    cause: new AggregateError([Error('unlock failed')]),
  });
  const owner = startProductionAccountDiskPoolRefill({
    lifetime: new AbortController().signal,
    refill: async () => 'settled',
    inForeground,
    async checkRefillSettled() {
      checking.resolve();
      await hold.promise;
      throw unlockError;
    },
    observe: vi.fn(),
  });
  try {
    const pausing = owner.pause(wait.signal);
    await checking.promise;
    wait.abort(expired);
    await expect(pausing).rejects.toBe(expired);
    const closed = vi.fn();
    const closing = expect(owner.close().finally(closed)).rejects.toBe(
      unlockError,
    );
    await turn();
    expect(closed).not.toHaveBeenCalled();
    hold.resolve();
    await closing;
  } finally {
    hold.resolve();
    await expect(owner.close()).rejects.toBe(unlockError);
  }
});

it('joins the previous probe before a retry can confirm another maintenance pause', async () => {
  const hold = latch();
  const checking = latch();
  const wait = new AbortController();
  const expired = Error('maintenance wait expired');
  const unlockError = new PersonVmError('CLEANUP_INCOMPLETE');
  const check = vi.fn(checkRefillSettled).mockImplementationOnce(async () => {
    checking.resolve();
    await hold.promise;
    throw unlockError;
  });
  const owner = startProductionAccountDiskPoolRefill({
    lifetime: new AbortController().signal,
    refill: async () => 'settled',
    inForeground,
    checkRefillSettled: check,
    observe: vi.fn(),
  });
  try {
    const first = owner.pause(wait.signal);
    await checking.promise;
    wait.abort(expired);
    await expect(first).rejects.toBe(expired);
    const expiredRetry = new AbortController();
    const waiting = owner.pause(expiredRetry.signal);
    expiredRetry.abort(expired);
    await expect(waiting).rejects.toBe(expired);
    const retry = expect(
      owner.pause(new AbortController().signal),
    ).rejects.toBe(unlockError);
    await turn();
    expect(check).toHaveBeenCalledOnce();
    hold.resolve();
    await retry;
    expect(check).toHaveBeenCalledOnce();
  } finally {
    hold.resolve();
    await expect(owner.close()).rejects.toBe(unlockError);
  }
});

it('does not start another stock refill after a probe reports unconfirmed SQL cleanup', async () => {
  const failure = new PersonVmError('CLEANUP_INCOMPLETE');
  const refill = vi.fn(async () => 'settled' as const);
  const owner = startProductionAccountDiskPoolRefill({
    lifetime: new AbortController().signal,
    refill,
    inForeground,
    checkRefillSettled: async () => {
      throw failure;
    },
    observe: vi.fn(),
  });
  try {
    const signal = new AbortController().signal;
    await expect(owner.pause(signal)).rejects.toBe(failure);
    owner.resume();
    owner.requestRefill();
    await turn();
    expect(refill).toHaveBeenCalledOnce();
    await expect(owner.pause(signal)).rejects.toBe(failure);
  } finally {
    await expect(owner.close()).rejects.toBe(failure);
  }
});

it('requires a fresh inventory verification when a late probe finishes after the pause times out', async () => {
  const checking = latch();
  const releaseCheck = latch();
  const refilling = latch();
  const wait = new AbortController();
  const expired = Error('maintenance wait expired');
  const refill = vi
    .fn(async () => {
      refilling.resolve();
      return 'settled' as const;
    })
    .mockResolvedValueOnce('settled');
  const owner = startProductionAccountDiskPoolRefill({
    lifetime: new AbortController().signal,
    refill,
    inForeground,
    async checkRefillSettled() {
      checking.resolve();
      await releaseCheck.promise;
      return true;
    },
    observe: vi.fn(),
  });
  try {
    const pausing = owner.pause(wait.signal);
    await checking.promise;
    wait.abort(expired);
    await expect(pausing).rejects.toBe(expired);
    owner.resume();
    await turn();
    expect(refill).toHaveBeenCalledOnce();
    releaseCheck.resolve();
    await turn();
    expect(refill).toHaveBeenCalledOnce();
    await owner.pause(new AbortController().signal);
    owner.resume();
    await refilling.promise;
    expect(refill).toHaveBeenCalledTimes(2);
  } finally {
    releaseCheck.resolve();
    await owner.close();
  }
});

it('parks a full anonymous pool until a claim requests refill', async () => {
  vi.useFakeTimers();
  const refill = vi.fn(async () => 'settled' as const);
  const owner = startProductionAccountDiskPoolRefill({
    lifetime: new AbortController().signal,
    refill,
    inForeground,
    checkRefillSettled,
    observe: vi.fn(),
  });
  try {
    await vi.advanceTimersByTimeAsync(600_000);
    expect(refill).toHaveBeenCalledOnce();
    owner.requestRefill();
    await vi.advanceTimersByTimeAsync(0);
    expect(refill).toHaveBeenCalledTimes(2);
    await owner.pause(new AbortController().signal);
    owner.requestRefill();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(refill).toHaveBeenCalledTimes(2);
    owner.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(refill).toHaveBeenCalledTimes(3);
  } finally {
    await owner.close();
    vi.useRealTimers();
  }
});

it('passes { skipCooldown: true } on pause, settles immediately during cooldown, and never restarts refill on cooldown wake while paused', async () => {
  vi.useFakeTimers();
  const hold = latch();
  let call = 0;
  const refill = vi.fn(async () => {
    call += 1;
    if (call === 1) {
      await hold.promise;
      return 'retry' as const;
    }
    return 'settled' as const;
  });
  const foregroundOptions: Array<{ skipCooldown?: boolean } | undefined> = [];
  const owner = startProductionAccountDiskPoolRefill({
    lifetime: new AbortController().signal,
    refill,
    async inForeground(work, options) {
      foregroundOptions.push(options);
      return work();
    },
    checkRefillSettled,
    observe: vi.fn(),
  });
  try {
    expect(refill).toHaveBeenCalledOnce();
    const pausing = owner.pause(new AbortController().signal, {
      skipCooldown: true,
    });
    expect(foregroundOptions).toEqual([{ skipCooldown: true }]);
    hold.resolve();
    await pausing;

    // Even when a cooldown timer expires and invokes requestRefill() while paused,
    // refill MUST NOT run until resume() is explicitly called.
    owner.requestRefill();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refill).toHaveBeenCalledOnce();

    // A second pause while idle and in cooldown returns immediately.
    await owner.pause(new AbortController().signal, { skipCooldown: true });
    expect(refill).toHaveBeenCalledOnce();

    owner.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(refill).toHaveBeenCalledTimes(2);
  } finally {
    hold.resolve();
    await owner.close();
    vi.useRealTimers();
  }
});

it('wires PersonVmDiskPool cooldown expiry through requestRefill without bypassing pause', async () => {
  vi.useFakeTimers();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ar-acc-cool-')));
  const files = new Set<string>();
  const secondDiskCreated = latch();
  const platform: PersonVmDiskPoolOptions['platform'] = {
    async readCapacity() {
      return {
        availableBytes: 1_000n,
        allocatedBytes: BigInt(files.size * 10),
        allocatedBytesByRef: new Map([...files].map((ref) => [ref, 10n])),
      };
    },
    async createEncryptedDisk(ref, _signal, beforeKeyWrite) {
      await beforeKeyWrite?.();
      files.add(ref);
      if (files.size === 2) secondDiskCreated.resolve();
    },
    mountDisk: async (ref) => ref,
    seedPublicCache: async () => {},
    unmountDisk: async () => {},
    inspectStock: async ({ ref }) => ref,
    destroyStock: async ({ ref }) => {
      files.delete(ref);
    },
    inspectBinding: async () => 'unknown',
    bindDisk: async () => {
      throw Error('unexpected bind');
    },
  };
  let owner:
    ReturnType<typeof startProductionAccountDiskPoolRefill> | undefined;
  const pool = new PersonVmDiskPool(
    root,
    {
      withLock: (_kind, signal, work) =>
        work({
          signal,
          ownerSignal: signal,
          assertOwned: async () => {},
          foregroundStarting: async () => false,
        }),
    },
    () => {},
    {
      platform,
      source: 'synthetic@digest',
      targetReadyDisks: 2,
      minimumFreeBytes: 100n,
      reserveBytes: 100n,
      cleanupTimeoutMs: 5_000,
      onForegroundCooldownExpired: () => owner?.requestRefill(),
    },
  );
  try {
    // Seed 1 ready disk first so cooldown applies to slot 2.
    await expect(
      pool.refill(new AbortController().signal, { lane: 'account' }),
    ).resolves.toBe('continue');
    expect(files.size).toBe(1);

    // Simulate a new-account first-entry completion arming the 20s cooldown.
    await pool.inForeground(async () => {}, { cooldown: true });

    const deferredOnce = latch();
    const refill = vi.fn(async (signal: AbortSignal) => {
      const outcome = await pool.refill(signal, { lane: 'account' });
      if (outcome === 'retry') deferredOnce.resolve();
      return outcome;
    });
    owner = startProductionAccountDiskPoolRefill({
      lifetime: new AbortController().signal,
      refill,
      inForeground: (work, options) =>
        pool.inForeground(work, { ...options, skipCooldown: true }),
      checkRefillSettled: async () => true,
      observe: vi.fn(),
    });
    // Initial refill attempt defers due to cooldown (still 1 disk).
    await deferredOnce.promise;
    expect(files.size).toBe(1);

    // Maintenance pause with skipCooldown settles immediately without waiting 20s.
    await owner.pause(new AbortController().signal, { skipCooldown: true });
    // Advance past 20s so onForegroundCooldownExpired calls requestRefill while paused.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(files.size).toBe(1);
    expect(refill).toHaveBeenCalledOnce();

    // Resume triggers refill immediately (cooldown already expired and pause did not re-arm it).
    owner.resume();
    await secondDiskCreated.promise;
    expect(files.size).toBe(2);
  } finally {
    pool.close();
    await owner?.close();
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  }
});

function target(personId: string): PersonVmDiskPreparationTarget {
  return {
    personId,
    organizationId: id(4),
    workspaceId: id(5),
    employeeInstanceId: id(6),
    employeeRevision: 1,
    employeeVersionId: id(7),
    platformRevisionId: null,
    policyRevision: 'committed-1',
  };
}

function hint(table: string, personId: string | null = null) {
  return {
    table,
    personId,
    schema: 'public',
    id: null,
    organizationId: null,
    workspaceId: null,
  };
}

const started: ReturnType<typeof startProductionDiskPreprovision>[] = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((owner) => owner.close()));
});

function fixture() {
  const subscribers: Listener[] = [];
  const unsubscribed = vi.fn();
  const feed = {
    subscribe: vi.fn<Feed['subscribe']>(async (listener) => {
      subscribers.push(listener);
      return unsubscribed;
    }),
    close: vi.fn<Feed['close']>(async () => {}),
  };
  const page = vi.fn<Roster['page']>(() => ({
    personIds: [first],
    nextOffset: null,
  }));
  const input = {
    lifetime: new AbortController().signal,
    openFeed: vi.fn(() => feed),
    readRoster: vi.fn<Input['readRoster']>(async () => ({ page })),
    readTarget: vi.fn<Input['readTarget']>(async (personId) =>
      target(personId),
    ),
    foregroundBusy: vi.fn<Input['foregroundBusy']>(async () => false),
    availableBytes: vi.fn<Input['availableBytes']>(async () => 100n),
    minimumFreeBytes: 70,
    reserveBytes: 20,
    port: {
      prepare: vi.fn<Input['port']['prepare']>(async (_target, guard) => {
        await guard.assertCurrent();
        await guard.assertCapacity();
        return 'prepared';
      }),
    },
    observe: vi.fn<Input['observe']>(),
  };
  return {
    input,
    feed,
    page,
    subscribers,
    unsubscribed,
    start(register = true) {
      const owner = startProductionDiskPreprovision(input);
      if (register) started.push(owner);
      return owner;
    },
  };
}

it('subscribes before scanning, pages serially, and gives the foreground lease priority', async () => {
  const f = fixture();
  f.page
    .mockReturnValueOnce({ personIds: [first, second], nextOffset: 2 })
    .mockReturnValueOnce({ personIds: [third], nextOffset: null });
  f.input.foregroundBusy.mockImplementation(
    async (personId) => personId === first,
  );
  const gate = latch();
  f.input.port.prepare.mockImplementationOnce(async () => {
    await gate.promise;
    return 'prepared';
  });
  f.start();
  try {
    await vi.waitFor(() =>
      expect(f.input.port.prepare).toHaveBeenCalledTimes(1),
    );
    expect(f.feed.subscribe).toHaveBeenCalledBefore(f.input.readRoster);
    expect(f.input.port.prepare.mock.calls[0]?.[0].personId).toBe(second);
    expect(f.page).toHaveBeenCalledTimes(1);
  } finally {
    gate.resolve();
  }
  await vi.waitFor(() => expect(f.input.port.prepare).toHaveBeenCalledTimes(2));
  expect(f.page.mock.calls[1]?.[0]).toBe(2);
  expect(f.input.readRoster).toHaveBeenCalledOnce();
  expect(f.input.port.prepare.mock.calls[1]?.[0].personId).toBe(third);
});

it('reserves bytes above the floor and defers rather than calling the port at low space', async () => {
  const f = fixture();
  f.input.availableBytes.mockResolvedValue(89n);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(10_000);
  const jitter = vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const owner = f.start(false);
  try {
    await vi.waitFor(() =>
      expect(f.input.observe).toHaveBeenCalledExactlyOnceWith(
        'capacity-deferred',
      ),
    );
    expect(f.input.port.prepare).not.toHaveBeenCalled();
    // The next scan is allowed at 11,000, before retry becomes due at 11,500.
    clock.mockReturnValue(11_000);
    f.subscribers[0]?.changed(hint('allrice_settings'));
    await vi.waitFor(() => expect(f.input.readRoster).toHaveBeenCalledTimes(2));
    expect(f.input.availableBytes).toHaveBeenCalledOnce();
  } finally {
    await owner.close();
    clock.mockRestore();
    jitter.mockRestore();
  }
});

it('rejects a changed revision before dispatch and never treats notification data as a grant', async () => {
  const f = fixture();
  f.input.readTarget
    .mockResolvedValueOnce(target(first))
    .mockResolvedValue({ ...target(first), policyRevision: 'committed-2' });
  f.start();
  await vi.waitFor(() => expect(f.input.readTarget).toHaveBeenCalledTimes(2));
  expect(f.input.port.prepare).not.toHaveBeenCalled();
});

it('fences revoked work, ignores its own lease hints, and joins before closing the feed', async () => {
  const f = fixture();
  const gate = latch();
  f.input.port.prepare.mockImplementation(async () => {
    await gate.promise;
    return 'deferred';
  });
  const owner = f.start();
  try {
    await vi.waitFor(() => expect(f.input.port.prepare).toHaveBeenCalledOnce());
    const guard = f.input.port.prepare.mock.calls[0]![1];
    f.subscribers[0]?.changed(hint('person_virtual_machines', first));
    f.subscribers[0]?.changed(hint('allrice_memberships', second));
    expect(guard.signal.aborted).toBe(false);
    const reads = f.input.readTarget.mock.calls.length;
    f.subscribers[0]?.changed(hint('allrice_settings'));
    await vi.waitFor(() =>
      expect(f.input.readTarget.mock.calls).toHaveLength(reads + 1),
    );
    expect(guard.signal.aborted).toBe(false);

    f.input.readTarget.mockResolvedValue(null);
    f.subscribers[0]?.changed(hint('allrice_memberships', first));
    await vi.waitFor(() => expect(guard.signal.aborted).toBe(true));
    await expect(guard.assertCurrent()).rejects.toThrow('AUTHORITY_CHANGED');
    const close = owner.close();
    expect(owner.close()).toBe(close);
    await turn();
    expect(f.feed.close).not.toHaveBeenCalled();
    gate.resolve();
    await close;
    expect(f.unsubscribed).toHaveBeenCalledOnce();
    expect(f.feed.close).toHaveBeenCalledOnce();
    await expect(guard.assertCapacity()).rejects.toThrow('AUTHORITY_CHANGED');
  } finally {
    gate.resolve();
  }
});

it('rechecks capacity for the storage owner and invalidates guards after return', async () => {
  const f = fixture();
  f.input.port.prepare.mockImplementation(async (_target, guard) => {
    f.input.availableBytes.mockResolvedValue(89n);
    await guard.assertCapacity();
    return 'prepared';
  });
  f.start();
  await vi.waitFor(() =>
    expect(f.input.observe).toHaveBeenCalledExactlyOnceWith(
      'capacity-deferred',
    ),
  );
  const guard = f.input.port.prepare.mock.calls[0]![1];
  expect(guard.signal.aborted).toBe(true);
  await expect(guard.assertCurrent()).rejects.toBeDefined();
});

it('fences disconnected work, waits for join, then reconnects and starts a fresh scan', async () => {
  const f = fixture();
  const gate = latch();
  f.input.port.prepare.mockImplementationOnce(async () => {
    await gate.promise;
    return 'deferred';
  });
  f.start();
  try {
    await vi.waitFor(() => expect(f.input.port.prepare).toHaveBeenCalledOnce());
    f.subscribers[0]?.lost(Error('synthetic feed disconnect'));
    expect(f.input.port.prepare.mock.calls[0]?.[1].signal.aborted).toBe(true);
    expect(f.input.openFeed).toHaveBeenCalledOnce();
    expect(f.feed.close).not.toHaveBeenCalled();
  } finally {
    gate.resolve();
  }
  await vi.waitFor(() => expect(f.subscribers).toHaveLength(2), {
    timeout: 2_500,
  });
  await vi.waitFor(() => expect(f.page.mock.calls[1]?.[0]).toBe(0));
  expect(f.feed.close).toHaveBeenCalled();
  await vi.waitFor(() => expect(f.input.port.prepare).toHaveBeenCalledTimes(2));
  expect(f.input.observe).toHaveBeenCalledWith('source-unavailable');
});

it.each(['close', 'disconnect'] as const)(
  'retains incomplete provider cleanup and never reconnects after %s',
  async (cause) => {
    const f = fixture();
    const gate = latch();
    const cleanupError = new PersonVmError('CLEANUP_INCOMPLETE');
    f.input.port.prepare.mockImplementationOnce(async () => {
      await gate.promise;
      throw cleanupError;
    });
    const owner = f.start(false);
    try {
      await vi.waitFor(() =>
        expect(f.input.port.prepare).toHaveBeenCalledOnce(),
      );
      if (cause === 'close') void owner.close();
      else f.subscribers[0]?.lost(Error('synthetic disconnect'));
      expect(f.input.port.prepare.mock.calls[0]?.[1].signal.aborted).toBe(true);
      expect(f.feed.close).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
      await vi.waitFor(() =>
        expect(f.input.observe).toHaveBeenCalledWith('cleanup-incomplete'),
      );
      await expect(owner.close()).rejects.toBe(cleanupError);
    }
    expect(f.input.openFeed).toHaveBeenCalledOnce();
    expect(f.feed.close).toHaveBeenCalledOnce();
  },
);

it.each(['close', 'disconnect'] as const)(
  'reports incomplete qualification socket cleanup when a recheck overlaps %s',
  async (action) => {
    const f = fixture();
    const releaseRead = latch();
    const releasePrepare = latch();
    const cleanup = new PersonVmError('CLEANUP_INCOMPLETE');
    f.input.port.prepare.mockImplementationOnce(async () => {
      await releasePrepare.promise;
      return 'deferred';
    });
    const owner = f.start(false);
    try {
      await vi.waitFor(() =>
        expect(f.input.port.prepare).toHaveBeenCalledOnce(),
      );
      const readCount = f.input.readTarget.mock.calls.length;
      f.input.readTarget.mockImplementationOnce(async () => {
        await releaseRead.promise;
        throw cleanup;
      });
      f.subscribers[0]?.changed(hint('allrice_settings'));
      await vi.waitFor(() =>
        expect(f.input.readTarget).toHaveBeenCalledTimes(readCount + 1),
      );
      if (action === 'disconnect') f.subscribers[0]?.lost(Error('feed lost'));
      else void owner.close();
    } finally {
      releasePrepare.resolve();
      releaseRead.resolve();
      if (action === 'disconnect')
        await vi.waitFor(() =>
          expect(f.input.observe).toHaveBeenCalledWith('cleanup-incomplete'),
        );
      await expect(owner.close()).rejects.toBe(cleanup);
    }
    expect(f.feed.close).toHaveBeenCalledOnce();
    expect(f.input.openFeed).toHaveBeenCalledOnce();
  },
);

it.each(['readTarget', 'foregroundBusy'] as const)(
  'stops the entire pass and joins the feed after %s fails',
  async (source) => {
    const f = fixture();
    const gate = latch();
    f.page.mockReturnValueOnce({
      personIds: [first, second],
      nextOffset: null,
    });
    f.input[source].mockRejectedValueOnce(Error('synthetic database error'));
    f.feed.close.mockImplementationOnce(async () => gate.promise);
    f.start();
    try {
      await vi.waitFor(() => expect(f.feed.close).toHaveBeenCalledOnce());
      expect(f.input.readTarget.mock.calls.map(([person]) => person)).toEqual([
        first,
      ]);
      expect(f.input.port.prepare).not.toHaveBeenCalled();
      expect(f.input.openFeed).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
    }
    await vi.waitFor(
      () => expect(f.input.port.prepare).toHaveBeenCalledOnce(),
      { timeout: 2_500 },
    );
    expect(f.input.openFeed).toHaveBeenCalledTimes(2);
  },
);

it('reports ambiguous enterprise ownership without failing the whole roster', async () => {
  const f = fixture();
  f.page.mockReturnValueOnce({ personIds: [first, second], nextOffset: null });
  f.input.readTarget.mockRejectedValueOnce(
    new PersonVmError('ORGANIZATION_CONFLICT'),
  );
  f.start();
  await vi.waitFor(() => expect(f.input.port.prepare).toHaveBeenCalledOnce());
  expect(f.input.port.prepare.mock.calls[0]?.[0].personId).toBe(second);
  expect(f.input.observe).toHaveBeenCalledExactlyOnceWith(
    'organization-conflict',
  );
  expect(f.feed.close).not.toHaveBeenCalled();
});

it('coalesces repeated notifications without starving the foreground database', async () => {
  const f = fixture();
  const reads: number[] = [];
  f.input.readTarget.mockResolvedValue(null);
  f.input.readRoster.mockImplementation(async () => {
    reads.push(performance.now());
    for (let i = 0; i < 10; i += 1)
      f.subscribers[0]?.changed(hint('allrice_settings'));
    return { page: f.page };
  });
  f.start();
  await vi.waitFor(() => expect(reads).toHaveLength(2), { timeout: 2_500 });
  expect(reads[1]! - reads[0]!).toBeGreaterThan(900);
  expect(f.input.readTarget).toHaveBeenCalledTimes(2);
});

it('joins direct guard reads even if a parallel guard rejects first', async () => {
  const f = fixture();
  const gate = latch();
  f.input.readTarget
    .mockResolvedValueOnce(target(first))
    .mockResolvedValueOnce(target(first))
    .mockImplementationOnce(async () => {
      await gate.promise;
      return target(first);
    });
  f.input.availableBytes.mockResolvedValueOnce(100n).mockResolvedValueOnce(89n);
  f.input.port.prepare.mockImplementationOnce(async (_target, guard) => {
    await Promise.all([guard.assertCurrent(), guard.assertCapacity()]);
    return 'prepared';
  });
  const owner = f.start();
  try {
    await vi.waitFor(() =>
      expect(f.input.observe).toHaveBeenCalledWith('capacity-deferred'),
    );
    const close = owner.close();
    await turn();
    expect(f.feed.close).not.toHaveBeenCalled();
    gate.resolve();
    await close;
    expect(f.feed.close).toHaveBeenCalledOnce();
  } finally {
    gate.resolve();
  }
});

it('joins actual feed close even when the abandoned connect promise never settles', async () => {
  const f = fixture();
  const closed = latch();
  f.feed.subscribe.mockImplementationOnce(() => new Promise(() => {}));
  f.feed.close.mockImplementationOnce(() => closed.promise);
  const owner = f.start();
  try {
    await vi.waitFor(() => expect(f.feed.subscribe).toHaveBeenCalledOnce());
    const closing = owner.close();
    const finished = vi.fn();
    void closing.then(finished, finished);
    await vi.waitFor(() => expect(f.feed.close).toHaveBeenCalledOnce());
    expect(finished).not.toHaveBeenCalled();
    closed.resolve();
    await closing;
    expect(finished).toHaveBeenCalledOnce();
    expect(f.input.readRoster).not.toHaveBeenCalled();
  } finally {
    closed.resolve();
  }
});

it('invalidates the original platform release even when the version ID stays the same', async () => {
  const f = fixture();
  f.input.readTarget.mockResolvedValue({
    ...target(first),
    platformRevisionId: id(9),
  });
  const gate = latch();
  f.input.port.prepare.mockImplementationOnce(async () => {
    await gate.promise;
    return 'deferred';
  });
  f.start();
  try {
    await vi.waitFor(() => expect(f.input.port.prepare).toHaveBeenCalledOnce());
    const guard = f.input.port.prepare.mock.calls[0]![1];
    f.input.readTarget.mockResolvedValue(target(first));
    f.subscribers[0]?.changed(hint('allrice_employee_version_sources'));
    await vi.waitFor(() => expect(guard.signal.aborted).toBe(true));
    await expect(guard.assertCurrent()).rejects.toThrow('AUTHORITY_CHANGED');
  } finally {
    gate.resolve();
  }
});

it('reports unknown version provenance and skips disk work without stopping the roster', async () => {
  const f = fixture();
  f.page.mockReturnValueOnce({ personIds: [first, second], nextOffset: null });
  f.input.readTarget.mockResolvedValueOnce('version-source-unverified');
  f.start();
  await vi.waitFor(() => expect(f.input.port.prepare).toHaveBeenCalledOnce());
  expect(f.input.port.prepare.mock.calls[0]?.[0].personId).toBe(second);
  expect(f.input.foregroundBusy).not.toHaveBeenCalledWith(
    first,
    expect.anything(),
  );
  expect(f.input.observe).toHaveBeenCalledExactlyOnceWith(
    'version-source-unverified',
  );
});

it('keeps scanning and joins shutdown when one person is fenced before disk work', async () => {
  const f = fixture();
  f.page.mockReturnValueOnce({ personIds: [first, second], nextOffset: null });
  f.input.port.prepare.mockResolvedValueOnce('predecessor-unverified');
  const owner = f.start();

  await vi.waitFor(() => expect(f.input.port.prepare).toHaveBeenCalledTimes(2));
  expect(
    f.input.port.prepare.mock.calls.map(([target]) => target.personId),
  ).toEqual([first, second]);
  expect(f.input.observe).toHaveBeenCalledExactlyOnceWith(
    'predecessor-unverified',
  );
  expect(f.feed.close).not.toHaveBeenCalled();
  await expect(owner.close()).resolves.toBeUndefined();
  expect(f.feed.close).toHaveBeenCalledOnce();
  expect(f.input.openFeed).toHaveBeenCalledOnce();
});

it('preserves a genuine feed close failure and does not start a replacement', async () => {
  const f = fixture();
  const failure = Error('feed close incomplete');
  f.feed.close.mockRejectedValue(failure);
  f.input.readRoster.mockRejectedValue(Error('source lost'));
  const owner = f.start(false);

  await vi.waitFor(() =>
    expect(f.input.observe).toHaveBeenCalledExactlyOnceWith(
      'cleanup-incomplete',
    ),
  );
  await expect(owner.close()).rejects.toBe(failure);
  expect(f.feed.close).toHaveBeenCalledOnce();
  expect(f.input.openFeed).toHaveBeenCalledOnce();
});
