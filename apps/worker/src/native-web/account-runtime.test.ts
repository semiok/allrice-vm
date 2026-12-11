import { randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import type { DEntryAccountHostKey, RequestContext } from '@allrice/contracts';
import type { DEntryAccountHostRecord } from '@allrice/database';
import { accountRootModelRoutingProof } from '@allrice/model-gateway';
import { PersonVmError, type PersonVmManagedJob } from '@allrice/person-vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accountTurnPreparationCapability } from './account-capabilities/turn-context-wire.js';
import { accountEmployeeToolPromptProof } from './account-employee-tool-guard.js';
import { createAccountHostInbox } from './account-host/inbox.js';
import { createAccountHostLifecycle } from './account-host/lifecycle.js';
import { createAccountHostNative } from './account-host/native.js';
import type { AccountHostInput, Entry } from './account-host/state.js';
import { accountGuestProviderProof } from './account-terminal-provider.js';
import {
  createStageAAccountRuntime,
  type StageAAccountControlPort,
  type StageAAccountGuestControl,
} from './account-runtime.js';
import * as nativeWeb from './owner.js';
import type { NativeWebOwner } from './owner.js';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 64) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function makeIds() {
  const organizationId = randomUUID();
  const personId = randomUUID();
  const workspaceId = randomUUID();
  const vmId = randomUUID();
  const instanceId = randomUUID();
  const generation = randomUUID();
  const jobId = randomUUID();
  const host: DEntryAccountHostKey = {
    organizationId,
    personId,
    vmId,
    instanceId,
    generation,
    leaseEpoch: 1,
  };
  const context: RequestContext = {
    requestId: randomUUID(),
    sessionId: randomUUID(),
    actor: { type: 'user', id: personId },
    organizationId,
    workspaceId,
    memberships: [],
    authenticatedAt: new Date().toISOString(),
  };
  return {
    organizationId,
    personId,
    workspaceId,
    vmId,
    instanceId,
    generation,
    jobId,
    host,
    context,
  };
}

function makeGuestControl(
  host: DEntryAccountHostKey,
  jobId: string,
): StageAAccountGuestControl {
  return {
    host,
    jobId,
    sessions: {} as StageAAccountGuestControl['sessions'],
    employeeWorkspace: async () => 'ws',
    editor: async () => ({
      authenticated: true,
      editorReady: true,
      canSend: true,
    }),
    activity: async () => ({
      binding: host,
      observedAt: new Date().toISOString(),
      state: 'known',
      activeTurns: 0,
      activeJobs: 0,
      activeSubtasks: 0,
      pendingApprovals: 0,
    }),
    assertScheduledReady: async () => {},
  };
}

function createRuntimeHarness(options?: {
  ids?: ReturnType<typeof makeIds>;
  adopt?: StageAAccountControlPort['adopt'];
  get?: StageAAccountControlPort['get'];
  recoverRetained?: StageAAccountControlPort['recoverRetained'];
  initialHostRecord?: DEntryAccountHostRecord | null;
  onReserve?: (count: number) => void;
  isReserveContended?: () => boolean;
  onLaunchStarted?: () => Promise<void> | void;
  onReady?: (
    control: StageAAccountGuestControl,
    signal: AbortSignal,
  ) => Promise<void>;
  controlOverride?: StageAAccountControlPort;
  lifetimeController?: AbortController;
  onSupervisorError?: (error: unknown) => void;
}) {
  const ids = options?.ids ?? makeIds();
  const runtimeDigest = 'c'.repeat(64);
  const lifetimeController =
    options?.lifetimeController ?? new AbortController();
  const lifetime = lifetimeController.signal;
  let hostRecord: DEntryAccountHostRecord | null =
    options?.initialHostRecord ?? null;
  let acquireCount = 0;
  let inFlightReserves = 0;
  let leaseConflictCount = 0;
  let guestReady = false;
  const guestControl = makeGuestControl(ids.host, ids.jobId);

  const defaultControl: StageAAccountControlPort = {
    async command() {
      return {
        executable: 'node',
        args: [
          `/opt/allrice/dsh/${runtimeDigest}/node_modules/@deepseek-ai/dsh/lib/bin.js`,
        ],
        env: { DSH_HOME: '/var/lib/allrice/host-private/dsh' },
        workdir: '/var/lib/allrice/host-private/dsh',
      };
    },
    ...(options?.adopt && { adopt: options.adopt }),
    ...(options?.recoverRetained && {
      recoverRetained: options.recoverRetained,
    }),
    async get(host, jobId, signal, opts) {
      try {
        if (options?.get) return await options.get(host, jobId, signal, opts);
        return guestReady ? guestControl : null;
      } catch (error) {
        if (error instanceof PersonVmError && error.code === 'LEASE_CONFLICT') {
          leaseConflictCount += 1;
        }
        throw error;
      }
    },
    async retireAfterPhysicalStop() {},
  };

  const accountStore = {
    async read() {
      return hostRecord;
    },
    async reserve() {
      if (inFlightReserves > 0 || options?.isReserveContended?.()) {
        leaseConflictCount += 1;
        throw new PersonVmError('LEASE_CONFLICT');
      }
      inFlightReserves += 1;
      try {
        // Yield across a microtask so overlapping reserve() calls genuinely trip inFlightReserves.
        await Promise.resolve();
        acquireCount += 1;
        options?.onReserve?.(acquireCount);
        if (!hostRecord) {
          hostRecord = {
            key: ids.host,
            phase: 'starting',
            jobId: null,
            stopId: null,
            stopReason: null,
            stopFreezeOwner: null,
            stopDispatched: false,
            lastActivityAt: new Date(),
          };
          return { kind: 'launch' as const, record: hostRecord };
        }
        return { kind: 'existing' as const, record: hostRecord };
      } finally {
        inFlightReserves -= 1;
      }
    },
    async dispatchManagedJob(
      _key: DEntryAccountHostKey,
      _signal: AbortSignal,
      dispatch: (signal: AbortSignal) => Promise<string>,
    ) {
      const id = await dispatch(lifetime);
      if (hostRecord) hostRecord = { ...hostRecord, jobId: id };
      return id;
    },
    async registerJob(_key: DEntryAccountHostKey, id: string) {
      if (hostRecord) hostRecord = { ...hostRecord, jobId: id };
    },
    async readyHostHasRecovery() {
      return false;
    },
    async readRecoveryCandidates() {
      return [];
    },
    async recordRecovery() {},
    async publishReady() {
      if (hostRecord) hostRecord = { ...hostRecord, phase: 'running' };
    },
    async confirmStopped() {
      return true;
    },
    async canReclaimIdleStop() {
      return false;
    },
    async withdrawIdleStop() {},
    async beginIdleStop() {
      return null;
    },
    async markIdleStopDispatch() {},
    async canRetirePhysicalWatch() {
      return true;
    },
  } as unknown as Parameters<
    typeof createStageAAccountRuntime
  >[0]['accountStore'];

  const runtime = createStageAAccountRuntime({
    native: {
      async attestAccountGuest() {
        return {
          runtimeDigest,
          bwrapSha256: 'd'.repeat(64),
          cliSha256: 'e'.repeat(64),
        };
      },
      async launchPreparedAccountGuest(
        scope,
        _plan,
        _command,
        _profile,
        _mount,
        dispatch,
      ) {
        await options?.onLaunchStarted?.();
        const id = await dispatch(scope.signal, async () => ids.jobId);
        return {
          binding: ids.host,
          jobId: id,
          wait: async () => ({ exitCode: 0, timedOut: false }),
          cancelAndWait: async () => ({ exitCode: 0, timedOut: false }),
        };
      },
      async inspectAccountGuestJob() {
        return {
          job: {
            pid: 4242,
            state: 'running' as const,
            exitCode: null,
            timedOut: false,
            runtimeBootId: 'boot-1',
          },
          joined: null,
        };
      },
    },
    vmStore: {
      async read() {
        return {
          vmId: ids.vmId,
          personId: ids.personId,
          organizationId: ids.organizationId,
          phase: 'running',
          diskTier: 'warm',
          diskRetained: true,
          nativeCreated: true,
          verifiedWebSlotCapacity: 1,
          instanceId: ids.instanceId,
          leaseEpoch: 1,
          leaseOwner: null,
          leaseExpiresAt: null,
          egressReceipt: {
            binding: ids.host,
            bindingId: 'egress-1',
            gatewayPorts: [443],
          },
          gatewayPorts: [443],
          holds: [],
          lastActivityAt: new Date().toISOString(),
          stoppedAt: null,
          idleSince: null,
          activityObservedAt: null,
        };
      },
    },
    disk: {
      async inspect() {
        return { state: 'ready', disk: { vmId: ids.vmId, tier: 'warm' } };
      },
      async inspectMount() {
        return {
          state: 'attached',
          mount: `/Volumes/${ids.vmId}`,
          image: { device: 'disk99', inode: '1001' },
        };
      },
      async inspectAttachedMount(id: string) {
        return {
          state: 'attached',
          mount: `/Volumes/${id}`,
          disk: { vmId: id, tier: 'warm' },
          image: { device: 'disk99', inode: '1001' },
        };
      },
    },
    resolveLaunchProfile: () => ({
      imageRef: 'ghcr.io/test/image@sha256:' + 'b'.repeat(64),
      imageDigest: 'sha256:' + 'b'.repeat(64),
      platform: 'linux/arm64',
      memoryMiB: 2048,
      readOnlyVolumes: [],
    }),
    memoryGuestPlan: async () => ({
      files: [],
      initialize: { executable: 'node', args: ['/work/init.cjs'] },
      launcher: '/work/launcher',
      env: {},
    }),
    control: options?.controlOverride ?? defaultControl,
    lifetime,
    requireCutover: false,
    accountStore,
    ...(options?.onReady && { onReady: options.onReady }),
    ...(options?.onSupervisorError && {
      onSupervisorError: options.onSupervisorError,
    }),
  });

  return {
    ids,
    runtime,
    guestControl,
    lifetimeController,
    get acquireCount() {
      return acquireCount;
    },
    get leaseConflictCount() {
      return leaseConflictCount;
    },
    setGuestReady(ready: boolean) {
      guestReady = ready;
    },
    setHostRecord(record: DEntryAccountHostRecord | null) {
      hostRecord = record;
    },
    get hostRecord() {
      return hostRecord;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('afterAccountPhysicalStart event-driven wakeup and capped backoff', () => {
  it('wakes immediately on local adopt settlement with acquireCount <= 3 and LEASE_CONFLICT = 0', async () => {
    const opening = createDeferred<void>();
    const onReady = vi.fn(async () => {});
    // Any redundant reserve() poll firing during the 0..250 ms boot lock window (e.g. legacy 200 ms poll)
    // would trip isReserveContended() -> LEASE_CONFLICT and fail this test.
    let bootContentionActive = false;
    const harness = createRuntimeHarness({
      adopt: () => {
        bootContentionActive = true;
        return opening.promise;
      },
      isReserveContended: () => bootContentionActive,
      onReady,
    });
    const caller = new AbortController();
    let pending: Promise<void> | undefined;
    try {
      const startedAt = performance.now();
      pending = harness.runtime.runtime.afterAccountPhysicalStart!(
        harness.ids.host,
        async () => {},
        caller.signal,
        harness.ids.context,
      );

      await flushMicrotasks();
      expect(harness.acquireCount).toBe(1);
      // Settle at 260 ms (> legacy 200 ms poll interval, < 2_000 ms heartbeat).
      setTimeout(() => {
        bootContentionActive = false;
        harness.setGuestReady(true);
        opening.resolve();
      }, 260);

      await pending;
      const elapsedMs = performance.now() - startedAt;

      expect(harness.acquireCount).toBe(2);
      expect(harness.acquireCount).toBeLessThanOrEqual(3);
      expect(harness.leaseConflictCount).toBe(0);
      // Must wake immediately after 260ms settlement rather than waiting for 2_000ms heartbeat.
      expect(elapsedMs).toBeLessThan(700);
      expect(onReady).toHaveBeenCalledOnce();
      expect(harness.hostRecord?.phase).toBe('running');
      expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
    } finally {
      bootContentionActive = false;
      opening.resolve();
      await harness.runtime.close();
      await pending?.catch(() => {});
    }
  });

  it('uses 2_000ms -> 3_000ms capped heartbeat while local opening is active and wakes immediately at ~3.7s guestAuth with acquireCount <= 3', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const opening = createDeferred<void>();
    let bootContentionActive = false;
    const harness = createRuntimeHarness({
      adopt: () => {
        bootContentionActive = true;
        return opening.promise;
      },
      isReserveContended: () => bootContentionActive,
    });
    const caller = new AbortController();
    let pending: Promise<void> | undefined;
    try {
      pending = harness.runtime.runtime.afterAccountPhysicalStart!(
        harness.ids.host,
        async () => {},
        caller.signal,
        harness.ids.context,
      );

      await flushMicrotasks();
      expect(harness.acquireCount).toBe(1);
      expect(vi.getTimerCount()).toBe(2);

      // First heartbeat must not fire before 2_000 ms (0..1_900 ms lock window sees 0 conflicting polls).
      await vi.advanceTimersByTimeAsync(1_900);
      expect(harness.acquireCount).toBe(1);
      expect(harness.leaseConflictCount).toBe(0);
      bootContentionActive = false;

      await vi.advanceTimersByTimeAsync(99);
      expect(harness.acquireCount).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(harness.acquireCount).toBe(2);

      // Second heartbeat uses the 3_000 ms cap (fires at t = 5_000 ms).
      // Settling at t = 3_664 ms (+1_664 ms, Wave 1 mean guestAuth) must avoid a 3rd heartbeat
      // and wake immediately on settle with acquireCount === 3.
      await vi.advanceTimersByTimeAsync(1_664);
      expect(harness.acquireCount).toBe(2);

      harness.setGuestReady(true);
      opening.resolve();

      await pending;
      expect(harness.acquireCount).toBe(3);
      expect(harness.acquireCount).toBeLessThanOrEqual(3);
      expect(harness.leaseConflictCount).toBe(0);
      // Losing 3_000ms heartbeat timer + 60_000ms overall timer must both be cleared.
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
    } finally {
      bootContentionActive = false;
      opening.resolve();
      await harness.runtime.close();
      await pending?.catch(() => {});
    }
  });

  it('caps active local opening heartbeat strictly at 3_000ms across repeated beats', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const opening = createDeferred<void>();
    const harness = createRuntimeHarness({
      adopt: () => opening.promise,
    });
    const caller = new AbortController();
    let pending: Promise<void> | undefined;
    try {
      pending = harness.runtime.runtime.afterAccountPhysicalStart!(
        harness.ids.host,
        async () => {},
        caller.signal,
        harness.ids.context,
      );

      await flushMicrotasks();
      expect(harness.acquireCount).toBe(1);
      expect(vi.getTimerCount()).toBe(2);

      // Beat 1: 2_000 ms
      await vi.advanceTimersByTimeAsync(1_999);
      expect(harness.acquireCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(harness.acquireCount).toBe(2);

      // Beat 2: 3_000 ms
      await vi.advanceTimersByTimeAsync(2_999);
      expect(harness.acquireCount).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(harness.acquireCount).toBe(3);

      // Beat 3: still capped at 3_000 ms
      await vi.advanceTimersByTimeAsync(2_999);
      expect(harness.acquireCount).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(harness.acquireCount).toBe(4);

      harness.setGuestReady(true);
      opening.resolve();
      await pending;
      expect(harness.acquireCount).toBe(5);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      opening.resolve();
      await harness.runtime.close();
      await pending?.catch(() => {});
    }
  });

  it('caps no-signal backoff strictly at <= 1_000ms (250ms -> 500ms -> 1_000ms -> 1_000ms)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Simulate cross-generation / external-owner host with no local adopt signal.
    const ids = makeIds();
    const harness = createRuntimeHarness({
      ids,
      initialHostRecord: {
        key: ids.host,
        phase: 'starting',
        jobId: ids.jobId,
        stopId: null,
        stopReason: null,
        stopFreezeOwner: null,
        stopDispatched: false,
        lastActivityAt: new Date(),
      },
      get: async (host, jobId) =>
        harness.acquireCount >= 5 ? makeGuestControl(host, jobId) : null,
    });
    const caller = new AbortController();
    let pending: Promise<void> | undefined;
    try {
      pending = harness.runtime.runtime.afterAccountPhysicalStart!(
        ids.host,
        async () => {},
        caller.signal,
        ids.context,
      );

      await flushMicrotasks();
      expect(harness.acquireCount).toBe(1);
      expect(vi.getTimerCount()).toBe(2);

      // Wait 1: 250 ms
      await vi.advanceTimersByTimeAsync(249);
      expect(harness.acquireCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(harness.acquireCount).toBe(2);

      // Wait 2: 500 ms
      await vi.advanceTimersByTimeAsync(499);
      expect(harness.acquireCount).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(harness.acquireCount).toBe(3);

      // Wait 3: 1_000 ms (cap)
      await vi.advanceTimersByTimeAsync(999);
      expect(harness.acquireCount).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(harness.acquireCount).toBe(4);

      // Wait 4: remains capped at 1_000 ms (strictly <= 1_000 ms)
      await vi.advanceTimersByTimeAsync(999);
      expect(harness.acquireCount).toBe(4);
      await vi.advanceTimersByTimeAsync(1);
      await pending;

      expect(harness.acquireCount).toBe(5);
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
    } finally {
      await harness.runtime.close();
      await pending?.catch(() => {});
    }
  });

  it('does not accumulate timers or abort listeners across repeated waiting timeouts and aborts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const lifetimeController = new AbortController();
    const baselineLifetimeListeners = getEventListeners(
      lifetimeController.signal,
      'abort',
    ).length;

    let currentOpening = createDeferred<void>();
    const harness = createRuntimeHarness({
      lifetimeController,
      adopt: () => currentOpening.promise,
    });

    const afterCreateLifetimeListeners = getEventListeners(
      lifetimeController.signal,
      'abort',
    ).length;

    try {
      // 1. Repeated heartbeat timeouts while an opening signal stays pending must keep
      // timers and abort listeners bounded at O(1).
      const firstCaller = new AbortController();
      const first = harness.runtime.runtime.afterAccountPhysicalStart!(
        harness.ids.host,
        async () => {},
        firstCaller.signal,
        harness.ids.context,
      );
      await flushMicrotasks();
      expect(harness.acquireCount).toBe(1);

      for (let i = 0; i < 6; i++) {
        // Only the 60 s outer timeout + 1 active per-wait timer should exist.
        expect(vi.getTimerCount()).toBeLessThanOrEqual(2);
        expect(
          getEventListeners(firstCaller.signal, 'abort').length,
        ).toBeLessThanOrEqual(1);
        await vi.advanceTimersByTimeAsync(i === 0 ? 2_000 : 3_000);
        await flushMicrotasks();
        expect(harness.acquireCount).toBe(i + 2);
      }

      const abortReason = new Error('caller-disconnected');
      firstCaller.abort(abortReason);
      await expect(first).rejects.toBe(abortReason);
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(firstCaller.signal, 'abort')).toHaveLength(0);
      expect(getEventListeners(lifetimeController.signal, 'abort').length).toBe(
        afterCreateLifetimeListeners,
      );

      // 2. Repeated aborted waiting calls with never-settling adopt promises must not leak.
      for (let round = 0; round < 15; round++) {
        harness.setHostRecord(null);
        currentOpening = createDeferred<void>();
        const caller = new AbortController();
        const targetAcquires = harness.acquireCount + 1;
        const run = harness.runtime.runtime.afterAccountPhysicalStart!(
          harness.ids.host,
          async () => {},
          caller.signal,
          harness.ids.context,
        );
        await flushMicrotasks();
        expect(harness.acquireCount).toBe(targetAcquires);
        expect(vi.getTimerCount()).toBe(2);
        const stop = new Error(`abort-round-${round}`);
        caller.abort(stop);
        await expect(run).rejects.toBe(stop);
        expect(vi.getTimerCount()).toBe(0);
        expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
        expect(
          getEventListeners(lifetimeController.signal, 'abort').length,
        ).toBe(afterCreateLifetimeListeners);
      }

      // 3. Overall 60 s timeout aborts cleanly with DOMException('TimeoutError') (matching
      //    production-account-workbench.ts:222) and zero leftover timers.
      harness.setHostRecord(null);
      currentOpening = createDeferred<void>();
      const timeoutCaller = new AbortController();
      const beforeTimeout = harness.acquireCount + 1;
      const timedOut = harness.runtime.runtime.afterAccountPhysicalStart!(
        harness.ids.host,
        async () => {},
        timeoutCaller.signal,
        harness.ids.context,
      );
      await flushMicrotasks();
      expect(harness.acquireCount).toBe(beforeTimeout);
      const timeoutResult = timedOut.then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      const timeoutError = await timeoutResult;
      expect(timeoutError).toBeInstanceOf(DOMException);
      expect((timeoutError as DOMException).name).toBe('TimeoutError');
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(timeoutCaller.signal, 'abort')).toHaveLength(0);
      expect(getEventListeners(lifetimeController.signal, 'abort').length).toBe(
        afterCreateLifetimeListeners,
      );
    } finally {
      await harness.runtime.close();
      expect(
        getEventListeners(lifetimeController.signal, 'abort').length,
      ).toBeLessThanOrEqual(afterCreateLifetimeListeners);
      expect(baselineLifetimeListeners).toBe(0);
    }
  });

  it('keeps starting set drained by close() and cancels waiting timers immediately on shutdown (Opus P2-8)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Phase 1: close() called while operation is mid-flight inside launch must wait for `starting` to drain.
    const launchGate = createDeferred<void>();
    const launchEntered = createDeferred<void>();
    const opening = createDeferred<void>();
    const harness = createRuntimeHarness({
      adopt: () => opening.promise,
      onLaunchStarted: async () => {
        launchEntered.resolve();
        await launchGate.promise;
      },
    });
    const caller = new AbortController();

    const startPromise = harness.runtime.runtime.afterAccountPhysicalStart!(
      harness.ids.host,
      async () => {},
      caller.signal,
      harness.ids.context,
    );
    await launchEntered.promise;

    let closed = false;
    const closePromise = harness.runtime.close().then(() => {
      closed = true;
    });
    await flushMicrotasks(4);
    expect(closed).toBe(false);

    launchGate.resolve();
    await expect(startPromise).rejects.toBeDefined();
    await closePromise;
    expect(closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);

    // Phase 2: close() called while actively waiting in waitForNextAcquire (2 timers live: 60s + 2_000ms)
    // must wake & cancel both timers immediately with 0 ms fake timer advance.
    const pendingOpening = createDeferred<void>();
    const harness2 = createRuntimeHarness({
      adopt: () => pendingOpening.promise,
    });
    const caller2 = new AbortController();
    const waitingPromise = harness2.runtime.runtime.afterAccountPhysicalStart!(
      harness2.ids.host,
      async () => {},
      caller2.signal,
      harness2.ids.context,
    );
    await flushMicrotasks();
    expect(harness2.acquireCount).toBe(1);
    expect(vi.getTimerCount()).toBe(2);

    const waitingSettled = waitingPromise.then(
      () => null,
      (error: unknown) => error,
    );
    await harness2.runtime.close();
    expect(await waitingSettled).toBeDefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(caller2.signal, 'abort')).toHaveLength(0);
  });

  it('wakes immediately without 250ms sleep if adopt settles during acquire exactControl and handles rejected adopt safely', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const adoptSettled = createDeferred<void>();
    let getCalls = 0;
    const harness = createRuntimeHarness({
      adopt: () => adoptSettled.promise,
      get: async (host, jobId) => {
        getCalls += 1;
        if (getCalls === 1) {
          // Settle adopt during acquire #1 after get() returns null.
          queueMicrotask(() => {
            harness.setGuestReady(true);
            adoptSettled.resolve();
          });
          return null;
        }
        return makeGuestControl(host, jobId);
      },
    });
    const caller = new AbortController();
    try {
      await harness.runtime.runtime.afterAccountPhysicalStart!(
        harness.ids.host,
        async () => {},
        caller.signal,
        harness.ids.context,
      );
      // Zero timer advancement needed!
      expect(harness.acquireCount).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await harness.runtime.close();
    }

    // Rejected adopt promise must not trigger unhandledRejection and must fall back cleanly to <= 1_000 ms backoff.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const rejectedOpening = createDeferred<void>();
    const harness2 = createRuntimeHarness({
      adopt: () => rejectedOpening.promise,
    });
    const caller2 = new AbortController();
    let pending: Promise<void> | undefined;
    try {
      pending = harness2.runtime.runtime.afterAccountPhysicalStart!(
        harness2.ids.host,
        async () => {},
        caller2.signal,
        harness2.ids.context,
      );
      await flushMicrotasks();
      expect(harness2.acquireCount).toBe(1);
      expect(vi.getTimerCount()).toBe(2);

      // Reject adopt -> wakes immediately for acquire #2 (still waiting), then falls back to 250ms backoff.
      rejectedOpening.reject(new Error('transient-attach-failure'));
      await flushMicrotasks();
      expect(harness2.acquireCount).toBe(2);
      expect(vi.getTimerCount()).toBe(2);

      harness2.setGuestReady(true);
      await vi.advanceTimersByTimeAsync(249);
      expect(harness2.acquireCount).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      await pending;

      expect(harness2.acquireCount).toBe(3);
      expect(unhandled).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await harness2.runtime.close();
      await pending?.catch(() => {});
    }
  });

  it('keeps opening signal active for a concurrent caller when the first caller aborts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const opening = createDeferred<void>();
    const harness = createRuntimeHarness({
      adopt: () => opening.promise,
    });
    const callerA = new AbortController();
    const callerB = new AbortController();
    let waitA: Promise<void> | undefined;
    let waitB: Promise<void> | undefined;
    try {
      waitA = harness.runtime.runtime.afterAccountPhysicalStart!(
        harness.ids.host,
        async () => {},
        callerA.signal,
        harness.ids.context,
      );
      await flushMicrotasks();
      expect(harness.acquireCount).toBe(1);
      expect(vi.getTimerCount()).toBe(2);

      waitB = harness.runtime.runtime.afterAccountPhysicalStart!(
        harness.ids.host,
        async () => {},
        callerB.signal,
        harness.ids.context,
      );
      await flushMicrotasks();
      expect(harness.acquireCount).toBe(2);

      // Caller A disconnects; Caller B must still keep the active local opening signal.
      const disconnect = new Error('tab-closed');
      callerA.abort(disconnect);
      await expect(waitA).rejects.toBe(disconnect);
      expect(getEventListeners(callerA.signal, 'abort')).toHaveLength(0);

      // Advance 1_200ms (still below 2_000ms heartbeat, proving Caller B did not downgrade to 250ms backoff).
      await vi.advanceTimersByTimeAsync(1_200);
      expect(harness.acquireCount).toBe(2);

      // Settle opening -> Caller B wakes immediately without timer advance.
      harness.setGuestReady(true);
      opening.resolve();
      await waitB;

      expect(harness.acquireCount).toBe(3);
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(callerB.signal, 'abort')).toHaveLength(0);
    } finally {
      opening.resolve();
      await harness.runtime.close();
      await waitA?.catch(() => {});
      await waitB?.catch(() => {});
    }
  });

  it('wires real createAccountHostLifecycle adopt() -> entry.reattaching settle signal end-to-end', async () => {
    const ids = makeIds();
    const runtimeDigest = 'c'.repeat(64);
    const lifetimeController = new AbortController();
    const lifetime = lifetimeController.signal;
    const ownerOpenGate = createDeferred<NativeWebOwner>();
    const ownerOpenStarted = createDeferred<void>();
    const installedAdapter = {
      origin: 'http://127.0.0.1:41234/',
      capability: 'fixture-cap',
      provider: 'openai-codex',
      model: 'sol',
      modelInfo: { provider: 'openai-codex', id: 'sol', name: 'Sol' },
      scoped: { rules: [], models: [] },
    };
    const fakeOwner = {
      revoked: new AbortController().signal,
      jobExited: new AbortController().signal,
      legacyModelCarrier: true,
      rootModelRouting: accountRootModelRoutingProof(installedAdapter, false),
      nativeActivityRevision: () => 0,
      releaseUnpublishedAccountCarrier: vi.fn(async () => {}),
      releasedAccountCarrier: () => false,
      retireAfterJobExit: () => undefined,
      retireAfterNativeStop: vi.fn(async () => {}),
      retireAfterConfirmedJobExit: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    } as unknown as NativeWebOwner;

    vi.spyOn(nativeWeb, 'openNativeWebOwner').mockImplementation(() => {
      ownerOpenStarted.resolve();
      return ownerOpenGate.promise;
    });

    const entries = new Map<string, Entry>();
    let hostRecord: DEntryAccountHostRecord | null = null;
    let acquireCount = 0;

    const accountStore = {
      async read() {
        return hostRecord;
      },
      async reserve() {
        acquireCount += 1;
        if (!hostRecord) {
          hostRecord = {
            key: ids.host,
            phase: 'starting',
            jobId: null,
            stopId: null,
            stopReason: null,
            stopFreezeOwner: null,
            stopDispatched: false,
            lastActivityAt: new Date(),
          };
          return { kind: 'launch' as const, record: hostRecord };
        }
        return { kind: 'existing' as const, record: hostRecord };
      },
      async dispatchManagedJob(
        _key: DEntryAccountHostKey,
        _signal: AbortSignal,
        dispatch: (signal: AbortSignal) => Promise<string>,
      ) {
        const id = await dispatch(lifetime);
        if (hostRecord) hostRecord = { ...hostRecord, jobId: id };
        return id;
      },
      async registerJob(_key: DEntryAccountHostKey, id: string) {
        if (hostRecord) hostRecord = { ...hostRecord, jobId: id };
      },
      async readyHostHasRecovery() {
        return false;
      },
      async readRecoveryCandidates() {
        return [];
      },
      async recordRecovery() {},
      async publishReady() {
        if (hostRecord) hostRecord = { ...hostRecord, phase: 'running' };
      },
      async confirmStopped() {
        return true;
      },
      async canReclaimIdleStop() {
        return false;
      },
      async withdrawIdleStop() {},
      async beginIdleStop() {
        return null;
      },
      async markIdleStopDispatch() {},
      async canRetirePhysicalWatch() {
        return true;
      },
    } as unknown as AccountHostInput['store'];

    const vmRow = {
      vmId: ids.vmId,
      personId: ids.personId,
      organizationId: ids.organizationId,
      phase: 'running' as const,
      diskTier: 'warm' as const,
      diskRetained: true,
      nativeCreated: true,
      verifiedWebSlotCapacity: 1,
      instanceId: ids.instanceId,
      leaseEpoch: 1,
      leaseOwner: null,
      leaseExpiresAt: null,
      egressReceipt: {
        binding: ids.host,
        bindingId: 'egress-1',
        gatewayPorts: [443],
      },
      gatewayPorts: [443],
      holds: [],
      lastActivityAt: new Date().toISOString(),
      stoppedAt: null,
      idleSince: null,
      activityObservedAt: null,
    };

    const hostInput = {
      store: accountStore,
      vmStore: { read: async () => vmRow },
      lifetime,
      configuration: {
        publicOrigin: 'https://allrice.example',
        cliPath: `/opt/allrice/dsh/${runtimeDigest}/node_modules/@deepseek-ai/dsh/lib/bin.js`,
        startupTimeoutMs: 5_000,
        terminalEnabled: false,
        cleanupTimeoutMs: 1_000,
        nativeMemoryEnabled: false,
      },
    } as unknown as AccountHostInput;

    const hostNative = {
      ...createAccountHostNative(hostInput, entries),
      assertExact: vi.fn(async () => {}),
      assertOpening: vi.fn(async () => {}),
      call: vi.fn(async () => ({
        host: ids.host,
        providers: accountGuestProviderProof,
        toolPrompt: accountEmployeeToolPromptProof,
        turnPreparation: accountTurnPreparationCapability,
      })),
    };
    const inbox = createAccountHostInbox(hostInput, entries, hostNative);
    const lifecycle = createAccountHostLifecycle(
      hostInput,
      entries,
      new Map(),
      hostNative,
      inbox,
    );

    const control: StageAAccountControlPort = {
      ...lifecycle.control,
      async command(host) {
        entries.set(host.personId, {
          host,
          secret: 'a'.repeat(64),
          launch: {
            binding: host,
            auth: {
              dshHome: '/var/lib/allrice/host-private/dsh',
              nonce: randomUUID(),
              modelAdapterId: 'a'.repeat(64),
              origin: 'http://127.0.0.1:41234/',
              timeoutMs: 5_000,
            },
            command: {
              executable: 'node',
              args: [hostInput.configuration.cliPath],
              workdir: '/var/lib/allrice/host-private/dsh',
            },
            files: [],
          },
          adapter: installedAdapter as Entry['adapter'],
          web: {
            readNativeWebGuestAddress: async () => '127.0.0.1:41234',
            readNativeWebAuth: async () => ({ token: 'tok' }),
          } as unknown as Entry['web'],
          stop: new AbortController(),
          profiles: new Map(),
        });
        return {
          executable: 'node',
          args: [hostInput.configuration.cliPath],
          env: { DSH_HOME: '/var/lib/allrice/host-private/dsh' },
          workdir: '/var/lib/allrice/host-private/dsh',
        };
      },
    };

    const runtime = createStageAAccountRuntime({
      native: {
        async attestAccountGuest() {
          return {
            runtimeDigest,
            bwrapSha256: 'd'.repeat(64),
            cliSha256: 'e'.repeat(64),
          };
        },
        async launchPreparedAccountGuest(
          scope,
          _plan,
          _command,
          _profile,
          _mount,
          dispatch,
        ) {
          const id = await dispatch(scope.signal, async () => ids.jobId);
          return {
            binding: ids.host,
            jobId: id,
            wait: async () => ({ exitCode: 0, timedOut: false }),
            cancelAndWait: async () => ({ exitCode: 0, timedOut: false }),
          } satisfies PersonVmManagedJob;
        },
        async inspectAccountGuestJob() {
          return {
            job: {
              pid: 4242,
              state: 'running' as const,
              exitCode: null,
              timedOut: false,
              runtimeBootId: 'boot-1',
            },
            joined: null,
          };
        },
      },
      vmStore: { read: async () => vmRow },
      disk: {
        async inspect() {
          return { state: 'ready', disk: { vmId: ids.vmId, tier: 'warm' } };
        },
        async inspectAttachedMount(id: string) {
          return {
            state: 'attached',
            mount: `/Volumes/${id}`,
            disk: { vmId: id, tier: 'warm' },
            image: { device: 'disk99', inode: '1001' },
          };
        },
      },
      resolveLaunchProfile: () => ({
        imageRef: 'ghcr.io/test/image@sha256:' + 'b'.repeat(64),
        imageDigest: 'sha256:' + 'b'.repeat(64),
        platform: 'linux/arm64',
        memoryMiB: 2048,
        readOnlyVolumes: [],
      }),
      memoryGuestPlan: async () => ({
        files: [],
        initialize: { executable: 'node', args: ['/work/init.cjs'] },
        launcher: '/work/launcher',
        env: {},
      }),
      control,
      lifetime,
      requireCutover: false,
      accountStore,
    });

    const caller = new AbortController();
    let pending: Promise<void> | undefined;
    try {
      const startedAt = performance.now();
      pending = runtime.runtime.afterAccountPhysicalStart!(
        ids.host,
        async () => {},
        caller.signal,
        ids.context,
      );

      await ownerOpenStarted.promise;
      expect(acquireCount).toBe(1);
      expect(entries.get(ids.personId)?.reattaching).toBeDefined();

      // Simulate Guest finishing boot at 50ms -> real lifecycle.requestAttachment settles -> immediate wake!
      setTimeout(() => ownerOpenGate.resolve(fakeOwner), 50);

      await pending;
      const elapsedMs = performance.now() - startedAt;

      expect(acquireCount).toBe(2);
      expect(acquireCount).toBeLessThanOrEqual(3);
      expect(elapsedMs).toBeLessThan(500);
      expect(entries.get(ids.personId)?.reattaching).toBeUndefined();
      expect(entries.get(ids.personId)?.guest).toBeDefined();
      expect((await accountStore.read(ids.personId))?.phase).toBe('running');
    } finally {
      ownerOpenGate.resolve(fakeOwner);
      await runtime.close();
      await pending?.catch(() => {});
      await lifecycle.close().catch(() => {});
    }
  });

  it('ignores a stale generation opening signal and falls back to <= 1_000ms backoff for the replacement generation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const staleOpening = createDeferred<void>();
    const ids = makeIds();
    const nextHost: DEntryAccountHostKey = {
      ...ids.host,
      generation: randomUUID(),
    };
    const nextJobId = randomUUID();
    let reserveCalls = 0;
    let hostRecord: DEntryAccountHostRecord | null = null;
    const lifetimeController = new AbortController();
    const lifetime = lifetimeController.signal;
    const runtimeDigest = 'c'.repeat(64);
    const runtime = createStageAAccountRuntime({
      native: {
        async attestAccountGuest() {
          return {
            runtimeDigest,
            bwrapSha256: 'd'.repeat(64),
            cliSha256: 'e'.repeat(64),
          };
        },
        async launchPreparedAccountGuest(
          scope,
          _plan,
          _command,
          _profile,
          _mount,
          dispatch,
        ) {
          const id = await dispatch(scope.signal, async () => ids.jobId);
          return {
            binding: ids.host,
            jobId: id,
            wait: async () => ({ exitCode: 0, timedOut: false }),
            cancelAndWait: async () => ({ exitCode: 0, timedOut: false }),
          };
        },
        async inspectAccountGuestJob() {
          return {
            job: {
              pid: 4242,
              state: 'running' as const,
              exitCode: null,
              timedOut: false,
              runtimeBootId: 'boot-1',
            },
            joined: null,
          };
        },
      },
      vmStore: {
        async read() {
          return {
            vmId: ids.vmId,
            personId: ids.personId,
            organizationId: ids.organizationId,
            phase: 'running',
            diskTier: 'warm',
            diskRetained: true,
            nativeCreated: true,
            verifiedWebSlotCapacity: 1,
            instanceId: ids.instanceId,
            leaseEpoch: 1,
            leaseOwner: null,
            leaseExpiresAt: null,
            egressReceipt: {
              binding: ids.host,
              bindingId: 'egress-1',
              gatewayPorts: [443],
            },
            gatewayPorts: [443],
            holds: [],
            lastActivityAt: new Date().toISOString(),
            stoppedAt: null,
            idleSince: null,
            activityObservedAt: null,
          };
        },
      },
      disk: {
        async inspect() {
          return { state: 'ready', disk: { vmId: ids.vmId, tier: 'warm' } };
        },
        async inspectAttachedMount(id: string) {
          return {
            state: 'attached',
            mount: `/Volumes/${id}`,
            disk: { vmId: id, tier: 'warm' },
            image: { device: 'disk99', inode: '1001' },
          };
        },
      },
      resolveLaunchProfile: () => ({
        imageRef: 'ghcr.io/test/image@sha256:' + 'b'.repeat(64),
        imageDigest: 'sha256:' + 'b'.repeat(64),
        platform: 'linux/arm64',
        memoryMiB: 2048,
        readOnlyVolumes: [],
      }),
      memoryGuestPlan: async () => ({
        files: [],
        initialize: { executable: 'node', args: ['/work/init.cjs'] },
        launcher: '/work/launcher',
        env: {},
      }),
      control: {
        async command() {
          return {
            executable: 'node',
            args: [
              `/opt/allrice/dsh/${runtimeDigest}/node_modules/@deepseek-ai/dsh/lib/bin.js`,
            ],
            env: { DSH_HOME: '/var/lib/allrice/host-private/dsh' },
            workdir: '/var/lib/allrice/host-private/dsh',
          };
        },
        adopt: () => staleOpening.promise,
        async get(host, jobId) {
          return reserveCalls >= 4 && host.generation === nextHost.generation
            ? makeGuestControl(host, jobId)
            : null;
        },
        async retireAfterPhysicalStop() {},
      },
      lifetime,
      requireCutover: false,
      accountStore: {
        async read() {
          return hostRecord;
        },
        async reserve() {
          reserveCalls += 1;
          if (reserveCalls === 1) {
            hostRecord = {
              key: ids.host,
              phase: 'starting',
              jobId: null,
              stopId: null,
              stopReason: null,
              stopFreezeOwner: null,
              stopDispatched: false,
              lastActivityAt: new Date(),
            };
            return { kind: 'launch' as const, record: hostRecord };
          }
          // Replacement generation now owns the PG record while old adopt promise is still unsettled.
          hostRecord = {
            key: nextHost,
            phase: 'starting',
            jobId: nextJobId,
            stopId: null,
            stopReason: null,
            stopFreezeOwner: null,
            stopDispatched: false,
            lastActivityAt: new Date(),
          };
          return { kind: 'existing' as const, record: hostRecord };
        },
        async dispatchManagedJob(
          _key: DEntryAccountHostKey,
          _signal: AbortSignal,
          dispatch: (signal: AbortSignal) => Promise<string>,
        ) {
          const id = await dispatch(lifetime);
          if (hostRecord) hostRecord = { ...hostRecord, jobId: id };
          return id;
        },
        async registerJob(_key: DEntryAccountHostKey, id: string) {
          if (hostRecord) hostRecord = { ...hostRecord, jobId: id };
        },
        async readyHostHasRecovery() {
          return false;
        },
        async readRecoveryCandidates() {
          return [];
        },
        async recordRecovery() {},
        async publishReady() {
          if (hostRecord) hostRecord = { ...hostRecord, phase: 'running' };
        },
        async confirmStopped() {
          return true;
        },
        async canReclaimIdleStop() {
          return false;
        },
        async withdrawIdleStop() {},
        async beginIdleStop() {
          return null;
        },
        async markIdleStopDispatch() {},
        async canRetirePhysicalWatch() {
          return true;
        },
      } as unknown as Parameters<
        typeof createStageAAccountRuntime
      >[0]['accountStore'],
    });
    const caller = new AbortController();
    let pending: Promise<void> | undefined;
    try {
      pending = runtime.runtime.afterAccountPhysicalStart!(
        ids.host,
        async () => {},
        caller.signal,
        ids.context,
      );
      await flushMicrotasks();
      expect(reserveCalls).toBe(1);
      expect(vi.getTimerCount()).toBe(2);

      // First wait matches gen 1 (2_000 ms heartbeat).
      await vi.advanceTimersByTimeAsync(2_000);
      await flushMicrotasks();
      expect(reserveCalls).toBe(2);

      // Acquire #2 returned gen 2 (`nextHost`); gen 1 opening signal must be ignored -> 250 ms backoff!
      await vi.advanceTimersByTimeAsync(249);
      expect(reserveCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(reserveCalls).toBe(3);

      // Next backoff step for gen 2 is 500 ms.
      await vi.advanceTimersByTimeAsync(499);
      expect(reserveCalls).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      await pending;

      expect(reserveCalls).toBe(4);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      staleOpening.resolve();
      await runtime.close();
      await pending?.catch(() => {});
    }
  });

  it('wakes a concurrent observer immediately when in-flight recoverRetained settles without spinning on fast no-op recoverRetained', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ids = makeIds();
    const recoveryGate = createDeferred<void>();
    let recoveryCalls = 0;
    let guestReady = false;
    let reserveCalls = 0;
    const hostRecord: DEntryAccountHostRecord = {
      key: ids.host,
      phase: 'starting',
      jobId: ids.jobId,
      stopId: null,
      stopReason: null,
      stopFreezeOwner: null,
      stopDispatched: false,
      lastActivityAt: new Date(),
    };
    const lifetimeController = new AbortController();
    const runtimeDigest = 'c'.repeat(64);
    const runtime = createStageAAccountRuntime({
      native: {
        async attestAccountGuest() {
          return {
            runtimeDigest,
            bwrapSha256: 'd'.repeat(64),
            cliSha256: 'e'.repeat(64),
          };
        },
        async launchPreparedAccountGuest() {
          throw new Error('unexpected launch');
        },
        async inspectAccountGuestJob() {
          return {
            job: {
              pid: 4242,
              state: 'running' as const,
              exitCode: null,
              timedOut: false,
              runtimeBootId: 'boot-1',
            },
            joined: null,
          };
        },
        async attachAccountGuestJob() {
          return {
            binding: ids.host,
            jobId: ids.jobId,
            wait: async () => ({ exitCode: 0, timedOut: false }),
            cancelAndWait: async () => ({ exitCode: 0, timedOut: false }),
          };
        },
      },
      vmStore: {
        async read() {
          return {
            vmId: ids.vmId,
            personId: ids.personId,
            organizationId: ids.organizationId,
            phase: 'running',
            diskTier: 'warm',
            diskRetained: true,
            nativeCreated: true,
            verifiedWebSlotCapacity: 1,
            instanceId: ids.instanceId,
            leaseEpoch: 1,
            leaseOwner: null,
            leaseExpiresAt: null,
            egressReceipt: {
              binding: ids.host,
              bindingId: 'egress-1',
              gatewayPorts: [443],
            },
            gatewayPorts: [443],
            holds: [],
            lastActivityAt: new Date().toISOString(),
            stoppedAt: null,
            idleSince: null,
            activityObservedAt: null,
          };
        },
      },
      disk: {
        async inspect() {
          return { state: 'ready', disk: { vmId: ids.vmId, tier: 'warm' } };
        },
        async inspectAttachedMount(id: string) {
          return {
            state: 'attached',
            mount: `/Volumes/${id}`,
            disk: { vmId: id, tier: 'warm' },
            image: { device: 'disk99', inode: '1001' },
          };
        },
      },
      resolveLaunchProfile: () => ({
        imageRef: 'ghcr.io/test/image@sha256:' + 'b'.repeat(64),
        imageDigest: 'sha256:' + 'b'.repeat(64),
        platform: 'linux/arm64',
        memoryMiB: 2048,
        readOnlyVolumes: [],
      }),
      memoryGuestPlan: async () => ({
        files: [],
        initialize: { executable: 'node', args: ['/work/init.cjs'] },
        launcher: '/work/launcher',
        env: {},
      }),
      control: {
        async command() {
          throw new Error('unexpected command');
        },
        async recoverRetained() {
          recoveryCalls += 1;
          if (recoveryCalls === 1) {
            await recoveryGate.promise;
            return undefined;
          }
          // Simulates lifecycle.ts:627 returning immediately once entries.has(personId).
          return undefined;
        },
        async get(host, jobId) {
          return guestReady ? makeGuestControl(host, jobId) : null;
        },
        async retireAfterPhysicalStop() {},
      },
      lifetime: lifetimeController.signal,
      requireCutover: false,
      accountStore: {
        async read() {
          return hostRecord;
        },
        async reserve() {
          reserveCalls += 1;
          return { kind: 'existing' as const, record: hostRecord };
        },
        async dispatchManagedJob() {
          throw new Error('unexpected dispatch');
        },
        async registerJob() {},
        async readyHostHasRecovery() {
          return false;
        },
        async readRecoveryCandidates() {
          return [];
        },
        async recordRecovery() {},
        async publishReady() {
          hostRecord.phase = 'running';
        },
        async confirmStopped() {
          return true;
        },
        async canReclaimIdleStop() {
          return false;
        },
        async withdrawIdleStop() {},
        async beginIdleStop() {
          return null;
        },
        async markIdleStopDispatch() {},
        async canRetirePhysicalWatch() {
          return true;
        },
      } as unknown as Parameters<
        typeof createStageAAccountRuntime
      >[0]['accountStore'],
    });
    const callerA = new AbortController();
    const callerB = new AbortController();
    let waitA: Promise<void> | undefined;
    let waitB: Promise<void> | undefined;
    try {
      waitA = runtime.runtime.afterAccountPhysicalStart!(
        ids.host,
        async () => {},
        callerA.signal,
        ids.context,
      );
      await flushMicrotasks();
      expect(reserveCalls).toBe(1);
      expect(recoveryCalls).toBe(1);

      // Caller B arrives while Caller A's recoverRetained is still open.
      waitB = runtime.runtime.afterAccountPhysicalStart!(
        ids.host,
        async () => {},
        callerB.signal,
        ids.context,
      );
      await flushMicrotasks();
      expect(reserveCalls).toBe(2);
      expect(recoveryCalls).toBe(2);

      // Caller B must be racing Caller A's active opening signal (2_000ms heartbeat, not 250ms backoff).
      await vi.advanceTimersByTimeAsync(1_200);
      expect(reserveCalls).toBe(2);

      // Caller A's recoverRetained settles -> both Caller A and Caller B finish immediately.
      guestReady = true;
      recoveryGate.resolve();
      await Promise.all([waitA, waitB]);

      expect(reserveCalls).toBe(3);
      expect(vi.getTimerCount()).toBe(0);

      // Fast no-op recoverRetained (e.g. entries already populated, adopt returned void)
      // must NOT busy-loop at 0 ms; it must obey the 250 ms -> 500 ms -> 1_000 ms backoff.
      guestReady = false;
      hostRecord.phase = 'starting';
      const noOpCaller = new AbortController();
      const beforeNoOp = reserveCalls;
      const noOpWait = runtime.runtime.afterAccountPhysicalStart!(
        ids.host,
        async () => {},
        noOpCaller.signal,
        ids.context,
      );
      try {
        await flushMicrotasks();
        expect(reserveCalls).toBe(beforeNoOp + 1);
        await vi.advanceTimersByTimeAsync(249);
        expect(reserveCalls).toBe(beforeNoOp + 1);
        guestReady = true;
        await vi.advanceTimersByTimeAsync(1);
        await noOpWait;
        expect(reserveCalls).toBe(beforeNoOp + 2);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        noOpCaller.abort();
        await noOpWait.catch(() => {});
      }
    } finally {
      recoveryGate.resolve();
      await runtime.close();
      await waitA?.catch(() => {});
      await waitB?.catch(() => {});
    }
  });

  it('bounds immediate settlement retry to 1 without busy-looping and supports void-returning adopt()', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // 1. adopt() settles during acquire #1 while control.get() still returns null on both #1 and #2:
    //    must do exactly 1 immediate retry (#2), then enforce the 250 ms -> 500 ms -> 1_000 ms backoff.
    const fastSettle = createDeferred<void>();
    let getCalls = 0;
    const harness = createRuntimeHarness({
      adopt: () => fastSettle.promise,
      get: async (host, jobId) => {
        getCalls += 1;
        if (getCalls === 1) {
          queueMicrotask(() => fastSettle.resolve());
          return null;
        }
        return getCalls >= 3 ? makeGuestControl(host, jobId) : null;
      },
    });
    const caller = new AbortController();
    let pending: Promise<void> | undefined;
    try {
      pending = harness.runtime.runtime.afterAccountPhysicalStart!(
        harness.ids.host,
        async () => {},
        caller.signal,
        harness.ids.context,
      );
      await flushMicrotasks();
      // Immediate retry #2 ran at 0 ms, saw null, and entered 250 ms backoff (no spin to #3!).
      expect(harness.acquireCount).toBe(2);
      expect(vi.getTimerCount()).toBe(2);

      await vi.advanceTimersByTimeAsync(249);
      expect(harness.acquireCount).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(harness.acquireCount).toBe(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await harness.runtime.close();
      await pending?.catch(() => {});
    }

    // 2. Backward-compatible void-returning adopt() on fresh launch uses [250, 500, 1_000] capped backoff.
    let voidAdoptCalls = 0;
    const harnessVoid = createRuntimeHarness({
      adopt: () => {
        voidAdoptCalls += 1;
        return undefined;
      },
    });
    const callerVoid = new AbortController();
    let voidPending: Promise<void> | undefined;
    try {
      voidPending = harnessVoid.runtime.runtime.afterAccountPhysicalStart!(
        harnessVoid.ids.host,
        async () => {},
        callerVoid.signal,
        harnessVoid.ids.context,
      );
      await flushMicrotasks();
      expect(voidAdoptCalls).toBe(1);
      expect(harnessVoid.acquireCount).toBe(1);

      await vi.advanceTimersByTimeAsync(249);
      expect(harnessVoid.acquireCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(harnessVoid.acquireCount).toBe(2);

      await vi.advanceTimersByTimeAsync(499);
      expect(harnessVoid.acquireCount).toBe(2);
      harnessVoid.setGuestReady(true);
      await vi.advanceTimersByTimeAsync(1);
      await voidPending;
      expect(harnessVoid.acquireCount).toBe(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await harnessVoid.runtime.close();
      await voidPending?.catch(() => {});
    }
  });

  it('cleans up openingSignals per VM binding across distinct personIds and overlapping instanceIds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ids1 = makeIds();
    const host2: DEntryAccountHostKey = {
      ...ids1.host,
      instanceId: randomUUID(),
      leaseEpoch: 2,
      generation: randomUUID(),
    };
    const jobId2 = randomUUID();
    const opening2 = createDeferred<void>();
    const recordsByPerson = new Map<string, DEntryAccountHostRecord>();
    const vmByPerson = new Map<string, DEntryAccountHostKey>([
      [ids1.personId, ids1.host],
    ]);
    let reserveCalls = 0;
    let host2ReserveCalls = 0;
    const lifetimeController = new AbortController();
    const runtimeDigest = 'c'.repeat(64);

    const runtime = createStageAAccountRuntime({
      native: {
        async attestAccountGuest() {
          return {
            runtimeDigest,
            bwrapSha256: 'd'.repeat(64),
            cliSha256: 'e'.repeat(64),
          };
        },
        async launchPreparedAccountGuest(
          scope,
          _plan,
          _command,
          _profile,
          _mount,
          dispatch,
        ) {
          const id = await dispatch(scope.signal, async () =>
            scope.binding.instanceId === host2.instanceId
              ? jobId2
              : randomUUID(),
          );
          return {
            binding: scope.binding,
            jobId: id,
            wait: async () => ({ exitCode: 0, timedOut: false }),
            cancelAndWait: async () => ({ exitCode: 0, timedOut: false }),
          };
        },
        async inspectAccountGuestJob() {
          return {
            job: {
              pid: 4242,
              state: 'running' as const,
              exitCode: null,
              timedOut: false,
              runtimeBootId: 'boot-1',
            },
            joined: null,
          };
        },
      },
      vmStore: {
        async read(personId: string) {
          const binding = vmByPerson.get(personId);
          if (!binding) return null;
          return {
            vmId: binding.vmId,
            personId: binding.personId,
            organizationId: binding.organizationId,
            phase: 'running',
            diskTier: 'warm',
            diskRetained: true,
            nativeCreated: true,
            verifiedWebSlotCapacity: 1,
            instanceId: binding.instanceId,
            leaseEpoch: binding.leaseEpoch,
            leaseOwner: null,
            leaseExpiresAt: null,
            egressReceipt: {
              binding,
              bindingId: 'egress-1',
              gatewayPorts: [443],
            },
            gatewayPorts: [443],
            holds: [],
            lastActivityAt: new Date().toISOString(),
            stoppedAt: null,
            idleSince: null,
            activityObservedAt: null,
          };
        },
      },
      disk: {
        async inspect(vmId: string) {
          return { state: 'ready', disk: { vmId, tier: 'warm' } };
        },
        async inspectAttachedMount(id: string) {
          return {
            state: 'attached',
            mount: `/Volumes/${id}`,
            disk: { vmId: id, tier: 'warm' },
            image: { device: 'disk99', inode: '1001' },
          };
        },
      },
      resolveLaunchProfile: () => ({
        imageRef: 'ghcr.io/test/image@sha256:' + 'b'.repeat(64),
        imageDigest: 'sha256:' + 'b'.repeat(64),
        platform: 'linux/arm64',
        memoryMiB: 2048,
        readOnlyVolumes: [],
      }),
      memoryGuestPlan: async () => ({
        files: [],
        initialize: { executable: 'node', args: ['/work/init.cjs'] },
        launcher: '/work/launcher',
        env: {},
      }),
      control: {
        async command() {
          return {
            executable: 'node',
            args: [
              `/opt/allrice/dsh/${runtimeDigest}/node_modules/@deepseek-ai/dsh/lib/bin.js`,
            ],
            env: { DSH_HOME: '/var/lib/allrice/host-private/dsh' },
            workdir: '/var/lib/allrice/host-private/dsh',
          };
        },
        adopt(host) {
          if (host.instanceId === host2.instanceId) return opening2.promise;
          // Return void for binding1 so Caller 1 stays actively waiting in
          // settlementListeners when binding2 registers its openingSignal.
          if (host.instanceId === ids1.host.instanceId) return undefined;
          return new Promise<void>(() => {});
        },
        async get() {
          return null;
        },
        async retireAfterPhysicalStop() {},
      },
      lifetime: lifetimeController.signal,
      requireCutover: false,
      accountStore: {
        async read(personId: string) {
          return recordsByPerson.get(personId) ?? null;
        },
        async reserve(vm: typeof ids1.host) {
          reserveCalls += 1;
          if (vm.instanceId === host2.instanceId) host2ReserveCalls += 1;
          const current = recordsByPerson.get(vm.personId);
          const key = vmByPerson.get(vm.personId) ?? vm;
          if (!current || current.key.instanceId !== key.instanceId) {
            const created: DEntryAccountHostRecord = {
              key,
              phase: 'starting',
              jobId: null,
              stopId: null,
              stopReason: null,
              stopFreezeOwner: null,
              stopDispatched: false,
              lastActivityAt: new Date(),
            };
            recordsByPerson.set(vm.personId, created);
            return { kind: 'launch' as const, record: created };
          }
          return { kind: 'existing' as const, record: current };
        },
        async dispatchManagedJob(
          key: DEntryAccountHostKey,
          _signal: AbortSignal,
          dispatch: (signal: AbortSignal) => Promise<string>,
        ) {
          const id = await dispatch(lifetimeController.signal);
          const current = recordsByPerson.get(key.personId);
          if (current)
            recordsByPerson.set(key.personId, { ...current, jobId: id });
          return id;
        },
        async registerJob(key: DEntryAccountHostKey, id: string) {
          const current = recordsByPerson.get(key.personId);
          if (current)
            recordsByPerson.set(key.personId, { ...current, jobId: id });
        },
        async readyHostHasRecovery() {
          return false;
        },
        async readRecoveryCandidates() {
          return [];
        },
        async recordRecovery() {},
        async publishReady() {},
        async confirmStopped() {
          return true;
        },
        async canReclaimIdleStop() {
          return false;
        },
        async withdrawIdleStop() {},
        async beginIdleStop() {
          return null;
        },
        async markIdleStopDispatch() {},
        async canRetirePhysicalWatch() {
          return true;
        },
      } as unknown as Parameters<
        typeof createStageAAccountRuntime
      >[0]['accountStore'],
    });

    const caller1 = new AbortController();
    const caller2 = new AbortController();
    const caller2Followup = new AbortController();
    let wait1: Promise<void> | undefined;
    let wait2: Promise<void> | undefined;
    let wait2Followup: Promise<void> | undefined;
    try {
      // 1. Overlapping instanceIds for the same personId: Caller 2 aborting while Caller 1
      //    is still registered on binding1 must immediately clear binding2's openingSignal.
      wait1 = runtime.runtime.afterAccountPhysicalStart!(
        ids1.host,
        async () => {},
        caller1.signal,
        ids1.context,
      );
      await flushMicrotasks();
      expect(reserveCalls).toBe(1);

      vmByPerson.set(ids1.personId, host2);
      wait2 = runtime.runtime.afterAccountPhysicalStart!(
        host2,
        async () => {},
        caller2.signal,
        ids1.context,
      );
      await flushMicrotasks();
      expect(reserveCalls).toBe(2);

      const abort2 = new Error('caller2-aborted');
      caller2.abort(abort2);
      await expect(wait2).rejects.toBe(abort2);

      // Verify binding2's openingSignal was cleared (250 ms no-signal backoff for host2,
      // not 2_000 ms) while Caller 1 is STILL registered on binding1 (which also proves
      // Caller 1 exiting later won't touch a different VM binding).
      const beforeFollowup = host2ReserveCalls;
      wait2Followup = runtime.runtime.afterAccountPhysicalStart!(
        host2,
        async () => {},
        caller2Followup.signal,
        ids1.context,
      );
      await flushMicrotasks();
      expect(host2ReserveCalls).toBe(beforeFollowup + 1);
      await vi.advanceTimersByTimeAsync(249);
      expect(host2ReserveCalls).toBe(beforeFollowup + 1);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      // Proves host2's openingSignal was cleared (250 ms no-signal backoff fired for host2 specifically)
      // even while Caller 1 is still active on binding1.
      expect(host2ReserveCalls).toBe(beforeFollowup + 2);

      caller1.abort(new Error('caller1-aborted'));
      caller2Followup.abort(new Error('followup-aborted'));
      await expect(wait1).rejects.toThrow('caller1-aborted');
      await expect(wait2Followup).rejects.toThrow('followup-aborted');
      expect(vi.getTimerCount()).toBe(0);

      // 2. Distinct personIds with never-settling adopt() promises: aborting each clears its
      //    openingSignal entry so a subsequent observer on the same personId immediately uses 250 ms backoff.
      for (let i = 0; i < 5; i++) {
        const distinct = makeIds();
        vmByPerson.set(distinct.personId, distinct.host);
        const abortFirst = new AbortController();
        const firstRun = runtime.runtime.afterAccountPhysicalStart!(
          distinct.host,
          async () => {},
          abortFirst.signal,
          distinct.context,
        );
        await flushMicrotasks();
        const reason = new Error(`distinct-abort-${i}`);
        abortFirst.abort(reason);
        await expect(firstRun).rejects.toBe(reason);
        expect(vi.getTimerCount()).toBe(0);

        const probeCaller = new AbortController();
        const beforeProbe = reserveCalls;
        const probe = runtime.runtime.afterAccountPhysicalStart!(
          distinct.host,
          async () => {},
          probeCaller.signal,
          distinct.context,
        );
        await flushMicrotasks();
        expect(reserveCalls).toBe(beforeProbe + 1);
        await vi.advanceTimersByTimeAsync(250);
        await flushMicrotasks();
        expect(reserveCalls).toBe(beforeProbe + 2);
        probeCaller.abort(new Error(`probe-done-${i}`));
        await expect(probe).rejects.toThrow(`probe-done-${i}`);
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      opening2.resolve();
      await runtime.close();
      await wait1?.catch(() => {});
      await wait2?.catch(() => {});
      await wait2Followup?.catch(() => {});
    }
  });
});
