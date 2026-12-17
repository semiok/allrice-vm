import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { DEntryAccountHostKey, RequestContext } from '@allrice/contracts';
import * as database from '@allrice/database';
import {
  PersonVmDiskPool,
  PersonVmError,
  emitPersonVmStartupTiming,
  hasActivePersonVmStartupTiming,
  measurePersonVmStartupTiming,
  type DiskPoolEvent,
  type PersonVmDiskPoolOptions,
  type PersonVmLaunchProfile,
} from '@allrice/person-vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createStageAAccountRuntime,
  type StageAAccountControlPort,
  type StageAAccountGuestControl,
} from '../native-web/account-runtime.js';
import { createStageAAccountWorkbenchOwner } from './account-workbench-owner.js';
import {
  dEntryStartupTiming,
  type DEntryStartupTimingReport,
} from './startup-timing.js';

vi.mock('@allrice/database', async (original) => ({
  ...(await original<typeof database>()),
  assertDEntryCutoverOpen: vi.fn(async () => {}),
  isDEntryFirstEmployee: vi.fn(async () => true),
  requireDEntryAccountStartupIdentity: vi.fn(),
}));

const tempDirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('dEntryStartupTiming', () => {
  it('preserves exact backward-compatible log shape for existing operations', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const timing = dEntryStartupTiming('principal-wire');
    const endOpen = timing.begin('open');
    await delay(5);
    endOpen();
    const result = await timing.run('wire', async () => 'wired');
    timing.ready();

    expect(result).toBe('wired');
    expect(info).toHaveBeenCalledTimes(1);
    const [tag, payload] = info.mock.calls[0]!;
    expect(tag).toBe('[d-entry-startup-timing]');
    expect(Object.keys(payload as Record<string, unknown>).sort()).toEqual([
      'elapsedMs',
      'failedPhase',
      'operation',
      'outcome',
      'phases',
    ]);
    expect(payload).toMatchObject({
      operation: 'principal-wire',
      outcome: 'ready',
      failedPhase: undefined,
      phases: {
        open: expect.any(Number),
        wire: expect.any(Number),
      },
    });
  });

  it('reports overlapping artifact subphases without adding them to the wall clock sum', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const report = vi.fn();
    const timing = dEntryStartupTiming('account-prepare', report);
    const artifact = {
      branch: 'restart',
      steps: [
        { phase: 'workDiskReceipt', durationMs: 25 },
        { phase: 'readonlyVolumeResolve', durationMs: 60 },
        {
          phase: 'readonlyVolumeHash',
          durationMs: 50,
          cache: 'shared',
          bytes: 0,
        },
        { phase: 'inspectJson', durationMs: 55 },
      ],
    };
    const measured = {
      phase: 'workDiskAndArtifact' as const,
      durationMs: 80,
      artifact,
    };
    timing.observePersonVm(measured);
    timing.ready();
    expect(info).toHaveBeenCalledExactlyOnceWith(
      '[d-entry-startup-timing]',
      expect.objectContaining({
        workDiskAndArtifactDetails: JSON.stringify([artifact]),
      }),
    );
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        phases: { workDiskAndArtifact: 80 },
        phasesSumMs: 80,
        workDiskAndArtifactDetails: [artifact],
      }),
    );
  });

  it('aggregates all account-first-entry cold-start phases, counters, and splits guestAuth from guestReadyWait', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const reports: DEntryStartupTimingReport[] = [];
    const timing = dEntryStartupTiming('account-first-entry', (report) =>
      reports.push(report),
    );

    timing.addPhase('preflight', 12);
    timing.observePersonVm({ phase: 'claim', durationMs: 30, poolHit: true });
    timing.observePersonVm({ phase: 'bind', durationMs: 120 });
    timing.observePersonVm({ phase: 'attach', durationMs: 85 });
    timing.observePersonVm({ phase: 'cacheVerify', durationMs: 210 });
    timing.observePersonVm({ phase: 'msbCreate', durationMs: 340 });
    timing.observePersonVm({ phase: 'bootstrap', durationMs: 190 });
    timing.observePersonVm({
      phase: 'attest',
      durationMs: 70,
      stage: 'before-layout',
    });
    timing.observePersonVm({ phase: 'stageA', durationMs: 65 });
    timing.observePersonVm({ phase: 'check', durationMs: 50 });
    timing.observePersonVm({ phase: 'check', durationMs: 55 });
    timing.observePersonVm({ phase: 'acquire' });
    timing.observePersonVm({
      phase: 'attest',
      durationMs: 80,
      stage: 'host-start',
    });
    timing.observePersonVm({ phase: 'stage', durationMs: 410, fileCount: 54 });
    timing.observePersonVm({
      phase: 'attest',
      durationMs: 75,
      stage: 'host-start',
    });
    timing.observePersonVm({ phase: 'dispatch', durationMs: 45 });
    timing.observePersonVm({ phase: 'acquire' });
    timing.observePersonVm({ phase: 'acquire' });
    timing.observePersonVm({ phase: 'guestAuth', durationMs: 300 });
    timing.observePersonVm({ phase: 'guestReadyWait', durationMs: 460 });
    timing.observePersonVm({ phase: 'check', durationMs: 60 });
    timing.addPhase('firstHost', 15);
    timing.ready();

    // Late events after ready() must be ignored.
    timing.observePersonVm({ phase: 'check', durationMs: 999 });
    timing.observePersonVm({ phase: 'acquire' });

    expect(info).toHaveBeenCalledTimes(1);
    expect(reports).toHaveLength(1);
    const report = reports[0]!;
    expect(report).toMatchObject({
      operation: 'account-first-entry',
      outcome: 'ready',
      poolHit: true,
      checkCount: 3,
      checkDurationsMs: [50, 55, 60],
      attestCount: 3,
      attestDurationsMs: [70, 80, 75],
      stageFileCount: 54,
      acquireCount: 3,
      phases: {
        preflight: 12,
        claim: 30,
        bind: 120,
        attach: 85,
        cacheVerify: 210,
        msbCreate: 340,
        bootstrap: 190,
        stageA: 65,
        check: 165,
        attest: 225,
        stage: 410,
        dispatch: 45,
        guestAuth: 300,
        guestReadyTail: 160,
        firstHost: 15,
      },
      phasesSumMs:
        12 +
        30 +
        120 +
        85 +
        210 +
        340 +
        190 +
        65 +
        165 +
        225 +
        410 +
        45 +
        300 +
        160 +
        15,
    });
  });

  it('swallows telemetry console.info and onReport callback errors', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {
      throw new Error('console failed');
    });
    const timing = dEntryStartupTiming('account-first-entry', () => {
      throw new Error('onReport failed');
    });
    expect(() => {
      timing.observePersonVm({ phase: 'acquire' });
      timing.ready();
    }).not.toThrow();
  });

  it('bounds guestAuth to guestReadyWait and preserves exact integer split invariant', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});

    const overflowReports: DEntryStartupTimingReport[] = [];
    const overflow = dEntryStartupTiming('account-first-entry', (report) =>
      overflowReports.push(report),
    );
    overflow.observePersonVm({ phase: 'guestAuth', durationMs: 4_000 });
    overflow.observePersonVm({ phase: 'guestReadyWait', durationMs: 460.4 });
    overflow.ready();
    expect(overflowReports[0]?.phases).toMatchObject({
      guestAuth: 460,
      guestReadyTail: 0,
    });
    expect(overflowReports[0]?.phasesSumMs).toBe(460);

    const fractionalReports: DEntryStartupTimingReport[] = [];
    const fractional = dEntryStartupTiming('account-first-entry', (report) =>
      fractionalReports.push(report),
    );
    fractional.observePersonVm({ phase: 'guestAuth', durationMs: 50.6 });
    fractional.observePersonVm({ phase: 'guestReadyWait', durationMs: 100.4 });
    fractional.ready();
    expect(fractionalReports[0]?.phases).toMatchObject({
      guestAuth: 51,
      guestReadyTail: 49,
    });
    expect(
      fractionalReports[0]!.phases.guestAuth! +
        fractionalReports[0]!.phases.guestReadyTail!,
    ).toBe(100);
    expect(fractionalReports[0]?.phasesSumMs).toBe(100);
  });
});

describe('account-first-entry end-to-end observability without behavior change', () => {
  async function runColdStartScenario(options: {
    mode: 'observed' | 'omitted' | 'throwing';
    failStart?: boolean;
  }) {
    const warnCalls: unknown[][] = [];
    const infoCalls: unknown[][] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args) => {
      warnCalls.push(args);
    });
    vi.spyOn(console, 'info').mockImplementation((...args) => {
      infoCalls.push(args);
      if (options.mode === 'throwing') {
        throw new Error('console.info failed');
      }
    });
    vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);

    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'allrice-pr0-e2e-')),
    );
    tempDirs.push(root);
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

    // Real PersonVmDiskPool with fake platform verifying ISO `at` on [person-vm.disk-pool].
    const stock = new Map<string, { mounted: boolean; bound?: string }>();
    const platform: PersonVmDiskPoolOptions['platform'] = {
      async readCapacity() {
        return {
          availableBytes: 1_000n,
          allocatedBytes: BigInt(stock.size) * 100n,
          allocatedBytesByRef: new Map(
            [...stock.keys()].map((ref) => [ref, 100n]),
          ),
        };
      },
      async createEncryptedDisk(ref, _signal, beforeKeyWrite) {
        await beforeKeyWrite?.();
        stock.set(ref, { mounted: false });
      },
      async mountDisk(ref) {
        stock.get(ref)!.mounted = true;
        return `/Volumes/${ref}`;
      },
      async seedPublicCache() {},
      async unmountDisk(ref) {
        stock.get(ref)!.mounted = false;
      },
      async inspectStock(entry) {
        return `proof-${entry.ref}`;
      },
      async destroyStock(entry) {
        stock.delete(entry.ref);
      },
      async inspectBinding(claim) {
        return stock.get(claim.ref)?.bound === claim.intent.owner.vmId
          ? 'bound'
          : 'pending';
      },
      async bindDisk(claim) {
        await delay(10);
        stock.get(claim.ref)!.bound = claim.intent.owner.vmId;
      },
    };
    const pool = new PersonVmDiskPool(
      root,
      {
        async withLock(_kind, signal, work) {
          const owner = new AbortController();
          return work({
            signal: AbortSignal.any([signal, owner.signal]),
            ownerSignal: owner.signal,
            assertOwned: async () => {},
            foregroundStarting: async () => false,
          });
        },
      },
      (event: DiskPoolEvent) => {
        console.warn('[person-vm.disk-pool]', event);
      },
      {
        platform,
        source: 'test@sha256:' + 'a'.repeat(64),
        minimumFreeBytes: 100n,
        reserveBytes: 200n,
        cleanupTimeoutMs: 5_000,
      },
    );

    const lifetimeController = new AbortController();
    const lifetime = lifetimeController.signal;
    await pool.inForeground(() => pool.refill(lifetime));
    await pool.refill(lifetime);

    const launchProfile: PersonVmLaunchProfile = {
      imageRef: 'ghcr.io/test/image@sha256:' + 'b'.repeat(64),
      imageDigest: 'sha256:' + 'b'.repeat(64),
      platform: 'linux/arm64',
      memoryMiB: 2048,
      readOnlyVolumes: [],
    };
    const runtimeDigest = 'c'.repeat(64);
    let guestReady = false;
    let hostRecord: {
      key: DEntryAccountHostKey;
      phase: 'starting' | 'running' | 'stopping' | 'stopped';
      jobId: string | null;
      stopId: string | null;
      stopReason: null;
      stopFreezeOwner: null;
    } | null = null;
    let acquireCalls = 0;

    const guestControl: StageAAccountGuestControl = {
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

    const control: StageAAccountControlPort = {
      async command() {
        await delay(5);
        await measurePersonVmStartupTiming(
          () => delay(15),
          (durationMs) => ({ phase: 'stage', durationMs, fileCount: 12 }),
        );
        return {
          executable: 'node',
          args: [
            `/opt/allrice/dsh/${runtimeDigest}/node_modules/@deepseek-ai/dsh/lib/bin.js`,
          ],
          env: { DSH_HOME: '/var/lib/allrice/host-private/dsh' },
          workdir: '/var/lib/allrice/host-private/dsh',
        };
      },
      adopt() {
        // Simulate asynchronous openControl -> readNativeWebAuth in background.
        void Promise.resolve().then(async () => {
          await measurePersonVmStartupTiming(
            () => delay(40),
            (durationMs) => ({ phase: 'guestAuth', durationMs }),
          );
          await delay(10);
          guestReady = true;
        });
      },
      async get() {
        return guestReady ? guestControl : null;
      },
      async retireAfterPhysicalStop() {},
    };

    const accountRuntime = createStageAAccountRuntime({
      native: {
        async attestAccountGuest() {
          await delay(8);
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
          // Simulate internal second host-start attest + dispatch.
          await measurePersonVmStartupTiming(
            () => delay(8),
            (durationMs) => ({
              phase: 'attest',
              durationMs,
              stage: 'host-start',
            }),
          );
          const id = await dispatch(scope.signal, async () => {
            await delay(6);
            return jobId;
          });
          return {
            binding: host,
            jobId: id,
            wait: async () => ({ exitCode: 0, timedOut: false }),
            cancelAndWait: async () => ({ exitCode: 0, timedOut: false }),
          };
        },
        async inspectAccountGuestJob() {
          await delay(5);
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
            vmId,
            personId,
            organizationId,
            phase: 'running',
            diskTier: 'warm',
            diskRetained: true,
            nativeCreated: true,
            verifiedWebSlotCapacity: 1,
            instanceId,
            leaseEpoch: 1,
            leaseOwner: null,
            leaseExpiresAt: null,
            egressReceipt: {
              binding: host,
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
        inspect: vi.fn(async () => {
          throw new Error(
            'inspect must not run when inspectAttachedMount exists',
          );
        }),
        inspectMount: vi.fn(async () => {
          throw new Error(
            'inspectMount must not run when inspectAttachedMount exists',
          );
        }),
        inspectAttachedMount: vi.fn(async (id: string) => ({
          state: 'attached' as const,
          mount: `/Volumes/${id}`,
          disk: { vmId: id, tier: 'warm' as const },
          image: { device: 'disk99', inode: '1001' },
        })),
      },
      resolveLaunchProfile: () => launchProfile,
      memoryGuestPlan: async () => ({
        files: [],
        initialize: { executable: 'node', args: ['/work/init.cjs'] },
        launcher: '/work/launcher',
        env: {},
      }),
      control,
      lifetime,
      requireCutover: false,
      accountStore: {
        async read() {
          return hostRecord;
        },
        async reserve() {
          acquireCalls += 1;
          if (!hostRecord) {
            hostRecord = {
              key: host,
              phase: 'starting',
              jobId: null,
              stopId: null,
              stopReason: null,
              stopFreezeOwner: null,
            };
            return { kind: 'launch' as const, record: hostRecord };
          }
          return { kind: 'observe' as const, record: hostRecord };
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
        async readPhysicalStop() {
          return null;
        },
        async canRetirePhysicalWatch() {
          return true;
        },
      } as unknown as Parameters<
        typeof createStageAAccountRuntime
      >[0]['accountStore'],
    });

    const reports: DEntryStartupTimingReport[] = [];
    const owner = createStageAAccountWorkbenchOwner({
      runtime: {
        ...accountRuntime,
        service: {
          resolve: async () => host,
          assertCurrentBinding: async () => {},
          start: async () => ({
            vmId,
            personId,
            organizationId,
            phase: 'running',
            ready: true,
            diskRetained: true,
            lastActivityAt: new Date().toISOString(),
          }),
          read: async () => null,
        } as unknown as Parameters<
          typeof createStageAAccountWorkbenchOwner
        >[0]['runtime']['service'],
      },
      lifetime,
      ...(options.mode === 'observed' && {
        onStartupTiming: (report) => reports.push(report),
      }),
      ...(options.mode === 'throwing' && {
        onStartupTiming: () => {
          throw new Error('owner timing callback failed');
        },
      }),
      startFirstVm: async (_ctx, boot) => {
        if (options.failStart) throw new Error('synthetic-start-failure');
        await pool.claim(
          { personId, organizationId, vmId },
          context.requestId,
          'foreground',
          {
            signal: boot,
            assertCurrent: async () => {},
            assertOwner: async () => {},
          },
        );
        await measurePersonVmStartupTiming(
          () => delay(8),
          (durationMs) => ({ phase: 'attach', durationMs }),
        );
        await measurePersonVmStartupTiming(
          () => delay(12),
          (durationMs) => ({ phase: 'cacheVerify', durationMs }),
        );
        await measurePersonVmStartupTiming(
          () => delay(15),
          (durationMs) => ({ phase: 'msbCreate', durationMs }),
        );
        await measurePersonVmStartupTiming(
          () => delay(10),
          (durationMs) => ({ phase: 'bootstrap', durationMs }),
        );
        await accountRuntime.runtime.start(
          host,
          boot,
          {
            binding: host,
            signal: boot,
            assertCurrent: async () => {},
            launch: async () => ({
              binding: host,
              jobId: 'stage-a',
              wait: async () => {
                await delay(8);
                return { exitCode: 0, timedOut: false };
              },
              cancelAndWait: async () => ({ exitCode: 0, timedOut: false }),
            }),
          },
          {
            context,
            receipt: {
              binding: host,
              rosterDigest: 'f'.repeat(64),
              endpoints: [],
            },
            recordNativeFailure: async () => {},
          },
        );
        const check = async () => {
          await delay(5);
        };
        await measurePersonVmStartupTiming(check, (durationMs) => ({
          phase: 'check',
          durationMs,
        }));
        await accountRuntime.runtime.afterAccountPhysicalStart!(
          host,
          check,
          boot,
          context,
        );
        await measurePersonVmStartupTiming(check, (durationMs) => ({
          phase: 'check',
          durationMs,
        }));
      },
      openCarrier: async () => {
        throw Error('unexpected openCarrier');
      },
    });

    try {
      const firstEntry = owner.firstEntry!;
      const initial = await firstEntry(
        context,
        { workspaceId, phase: 'prepare' },
        lifetime,
      );
      expect(initial).toEqual({ state: 'preparing' });

      let settled: Awaited<ReturnType<typeof firstEntry>> = initial;
      await vi.waitFor(
        async () => {
          settled = await firstEntry(
            context,
            { workspaceId, phase: 'prepare' },
            lifetime,
          );
          expect(settled.state).not.toBe('preparing');
        },
        { timeout: 5_000, interval: 25 },
      );

      return {
        settled,
        reports,
        warnCalls,
        infoCalls,
        acquireCalls,
        ids: { personId, organizationId, workspaceId, vmId },
      };
    } finally {
      lifetimeController.abort();
      await owner.close();
      await accountRuntime.close();
    }
  }

  it('logs ISO timestamps on [person-vm.disk-pool] and accurate account-first-entry breakdown', async () => {
    const { settled, reports, warnCalls, infoCalls, acquireCalls, ids } =
      await runColdStartScenario({ mode: 'observed' });

    expect(settled).toEqual({ state: 'ready', proofId: expect.any(String) });

    // ① [person-vm.disk-pool] logs include valid ISO `at` across all lifecycle events.
    const poolLogs = warnCalls
      .filter(([tag]) => tag === '[person-vm.disk-pool]')
      .map(([, event]) => event as DiskPoolEvent);
    expect(poolLogs.map((entry) => entry.event)).toEqual(
      expect.arrayContaining([
        'foreground-deferred',
        'stock-ready',
        'claim-started',
        'claim-bound',
      ]),
    );
    for (const entry of poolLogs) {
      expect(typeof entry.at).toBe('string');
      expect(new Date(entry.at).toISOString()).toBe(entry.at);
    }

    // ② [d-entry-startup-timing] emits complete account-first-entry breakdown.
    expect(reports).toHaveLength(1);
    const report = reports[0]!;
    expect(report.operation).toBe('account-first-entry');
    expect(report.outcome).toBe('ready');
    expect(report.poolHit).toBe(true);
    expect(report.checkCount).toBe(2);
    expect(report.checkDurationsMs).toHaveLength(2);
    expect(report.attestCount).toBe(3);
    expect(report.attestDurationsMs).toHaveLength(3);
    expect(report.stageFileCount).toBe(12);
    expect(report.acquireCount).toBe(acquireCalls);
    expect(report.acquireCount).toBeGreaterThanOrEqual(2);
    for (const required of [
      'claim',
      'bind',
      'attach',
      'cacheVerify',
      'msbCreate',
      'bootstrap',
      'stageA',
      'check',
      'attest',
      'stage',
      'dispatch',
      'guestAuth',
      'guestReadyTail',
      'firstHost',
    ]) {
      expect(report.phases[required]).toEqual(expect.any(Number));
      expect(report.phases[required]!).toBeGreaterThanOrEqual(0);
    }
    expect(report.phasesSumMs).toEqual(expect.any(Number));
    expect(
      Math.abs(report.elapsedMs - report.phasesSumMs!),
    ).toBeLessThanOrEqual(100);

    const serialized = JSON.stringify(infoCalls);
    for (const secret of [
      ids.personId,
      ids.organizationId,
      ids.workspaceId,
      ids.vmId,
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('produces identical firstEntry behavior when timing callbacks are omitted or throw', async () => {
    const omitted = await runColdStartScenario({ mode: 'omitted' });
    expect(omitted.settled).toEqual({
      state: 'ready',
      proofId: expect.any(String),
    });

    const throwing = await runColdStartScenario({ mode: 'throwing' });
    expect(throwing.settled).toEqual({
      state: 'ready',
      proofId: expect.any(String),
    });

    const failed = await runColdStartScenario({
      mode: 'throwing',
      failStart: true,
    });
    expect(failed.settled).toEqual({ state: 'failed' });
    const failedTiming = failed.infoCalls.find(
      ([tag]) => tag === '[d-entry-startup-timing]',
    );
    expect(failedTiming?.[1]).toMatchObject({
      operation: 'account-first-entry',
      outcome: 'failed',
      failedPhase: 'start',
    });
  });

  it('detaches onReady background tasks from startup timing ALS', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);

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
    const lifetimeController = new AbortController();
    const lifetime = lifetimeController.signal;
    const runtimeDigest = 'c'.repeat(64);
    let hostRecord: {
      key: DEntryAccountHostKey;
      phase: 'starting' | 'running' | 'stopping' | 'stopped';
      jobId: string | null;
      stopId: string | null;
      stopReason: null;
      stopFreezeOwner: null;
    } | null = null;
    let readyFlag = false;
    let syncActiveInOnReady = true;
    let asyncActiveInOnReady = true;
    let backgroundDone!: Promise<void>;

    const guestControl: StageAAccountGuestControl = {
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

    const accountRuntime = createStageAAccountRuntime({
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
          const id = await dispatch(scope.signal, async () => jobId);
          return {
            binding: host,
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
            vmId,
            personId,
            organizationId,
            phase: 'running',
            diskTier: 'warm',
            diskRetained: true,
            nativeCreated: true,
            verifiedWebSlotCapacity: 1,
            instanceId,
            leaseEpoch: 1,
            leaseOwner: null,
            leaseExpiresAt: null,
            egressReceipt: {
              binding: host,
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
        inspect: vi.fn(async () => {
          throw new Error(
            'inspect must not run when inspectAttachedMount exists',
          );
        }),
        inspectMount: vi.fn(async () => {
          throw new Error(
            'inspectMount must not run when inspectAttachedMount exists',
          );
        }),
        inspectAttachedMount: vi.fn(async (id: string) => ({
          state: 'attached' as const,
          mount: `/Volumes/${id}`,
          disk: { vmId: id, tier: 'warm' as const },
          image: { device: 'disk99', inode: '1001' },
        })),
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
        adopt() {
          readyFlag = true;
        },
        async get() {
          return readyFlag ? guestControl : null;
        },
        async retireAfterPhysicalStop() {},
      },
      onReady: async () => {
        syncActiveInOnReady = hasActivePersonVmStartupTiming();
        emitPersonVmStartupTiming({ phase: 'check', durationMs: 999 });
        backgroundDone = delay(25).then(() => {
          asyncActiveInOnReady = hasActivePersonVmStartupTiming();
          emitPersonVmStartupTiming({ phase: 'check', durationMs: 888 });
        });
      },
      lifetime,
      requireCutover: false,
      accountStore: {
        async read() {
          return hostRecord;
        },
        async reserve() {
          if (!hostRecord) {
            hostRecord = {
              key: host,
              phase: 'starting',
              jobId: null,
              stopId: null,
              stopReason: null,
              stopFreezeOwner: null,
            };
            return { kind: 'launch' as const, record: hostRecord };
          }
          return { kind: 'observe' as const, record: hostRecord };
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
        async readPhysicalStop() {
          return null;
        },
        async canRetirePhysicalWatch() {
          return true;
        },
      } as unknown as Parameters<
        typeof createStageAAccountRuntime
      >[0]['accountStore'],
    });

    const reports: DEntryStartupTimingReport[] = [];
    const owner = createStageAAccountWorkbenchOwner({
      runtime: {
        ...accountRuntime,
        service: {
          resolve: async () => host,
          assertCurrentBinding: async () => {},
          start: async () => ({
            vmId,
            personId,
            organizationId,
            phase: 'running',
            ready: true,
            diskRetained: true,
            lastActivityAt: new Date().toISOString(),
          }),
          read: async () => null,
        } as unknown as Parameters<
          typeof createStageAAccountWorkbenchOwner
        >[0]['runtime']['service'],
      },
      lifetime,
      onStartupTiming: (report) => reports.push(report),
      startFirstVm: async (_ctx, boot) => {
        await accountRuntime.runtime.afterAccountPhysicalStart!(
          host,
          async () => {},
          boot,
          context,
        );
      },
      openCarrier: async () => {
        throw Error('unexpected openCarrier');
      },
    });

    try {
      await owner.firstEntry!(
        context,
        { workspaceId, phase: 'prepare' },
        lifetime,
      );
      await vi.waitFor(
        async () => {
          const next = await owner.firstEntry!(
            context,
            { workspaceId, phase: 'prepare' },
            lifetime,
          );
          expect(next.state).toBe('ready');
        },
        { timeout: 5_000, interval: 25 },
      );
      await backgroundDone;

      expect(syncActiveInOnReady).toBe(false);
      expect(asyncActiveInOnReady).toBe(false);
      expect(reports).toHaveLength(1);
      // afterAccountPhysicalStart no longer repeats check #2; neither onReady emit leaks in.
      expect(reports[0]!.checkCount).toBe(0);
    } finally {
      lifetimeController.abort();
      await owner.close();
      await accountRuntime.close();
    }
  });

  it('reports account-prepare breakdown with startOverhead via owner.prepare', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const organizationId = randomUUID();
    const personId = randomUUID();
    const workspaceId = randomUUID();
    const employeeInstanceId = randomUUID();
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
    const threadId = randomUUID();
    const identity = {
      organizationId,
      personId,
      workspaceId,
      employeeInstanceId,
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
      threadId,
    };
    vi.mocked(database.requireDEntryAccountStartupIdentity).mockResolvedValue(
      identity,
    );

    let ready = false;
    const reports: DEntryStartupTimingReport[] = [];
    const lifetimeController = new AbortController();
    const lifetime = lifetimeController.signal;
    const owner = createStageAAccountWorkbenchOwner({
      runtime: {
        service: {
          resolve: async () => host,
          assertCurrentBinding: async () => {},
          start: async () => ({
            vmId,
            personId,
            organizationId,
            phase: 'running',
            ready: true,
            diskRetained: true,
            lastActivityAt: new Date().toISOString(),
          }),
          read: async () => null,
        },
        runningControl: async () => {
          if (!ready) throw new PersonVmError('RUNTIME_NOT_READY');
          return { host, jobId };
        },
        readEmployeeControl: async () => {
          throw new Error('unused');
        },
        ensureEmployeeControl: async () => {
          throw new Error('unused');
        },
        resumeRetained: async () => false,
      } as unknown as Parameters<
        typeof createStageAAccountWorkbenchOwner
      >[0]['runtime'],
      lifetime,
      onStartupTiming: (report) => reports.push(report),
      startVm: async () => {
        await delay(10);
        await measurePersonVmStartupTiming(
          () => delay(15),
          (durationMs) => ({ phase: 'attach', durationMs }),
        );
        await measurePersonVmStartupTiming(
          () => delay(10),
          (durationMs) => ({ phase: 'check', durationMs }),
        );
        ready = true;
      },
      openCarrier: async () => {
        throw Error('unexpected openCarrier');
      },
    });

    try {
      const selection = { workspaceId, employeeInstanceId, threadId };
      const first = await owner.prepare!(context, { selection }, lifetime);
      expect(first).toEqual({ state: 'preparing' });
      await vi.waitFor(
        async () => {
          const next = await owner.prepare!(context, { selection }, lifetime);
          expect(next).toEqual({ state: 'ready' });
        },
        { timeout: 5_000, interval: 25 },
      );

      expect(reports).toHaveLength(1);
      const report = reports[0]!;
      expect(report.operation).toBe('account-prepare');
      expect(report.outcome).toBe('ready');
      expect(report.checkCount).toBe(1);
      expect(report.phases.preflight).toEqual(expect.any(Number));
      expect(report.phases.startOverhead).toEqual(expect.any(Number));
      expect(report.phases.attach).toEqual(expect.any(Number));
      expect(report.phases.check).toEqual(expect.any(Number));
      expect(
        Math.abs(report.elapsedMs - report.phasesSumMs!),
      ).toBeLessThanOrEqual(100);
    } finally {
      lifetimeController.abort();
      await owner.close();
    }
  });

  it('drops late guestAuth across LEASE_CONFLICT retries and resets failedPhase across retries', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);

    // 1. Retry succeeds on round 2: attempt 1 spawns late guestAuth (4000ms) inside
    // afterAccountPhysicalStart's excluded frame before failing with LEASE_CONFLICT.
    {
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
      const lifetimeController = new AbortController();
      const lifetime = lifetimeController.signal;
      const runtimeDigest = 'c'.repeat(64);
      let attemptNumber = 0;
      let lateAuthDone!: Promise<void>;
      let guestReady = false;
      let hostRecord: {
        key: DEntryAccountHostKey;
        phase: 'starting' | 'running' | 'stopping' | 'stopped';
        jobId: string | null;
        stopId: string | null;
        stopReason: null;
        stopFreezeOwner: null;
      } | null = null;
      const guestControl: StageAAccountGuestControl = {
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
      const accountRuntime = createStageAAccountRuntime({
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
            const id = await dispatch(scope.signal, async () => jobId);
            return {
              binding: host,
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
              vmId,
              personId,
              organizationId,
              phase: 'running',
              diskTier: 'warm',
              diskRetained: true,
              nativeCreated: true,
              verifiedWebSlotCapacity: 1,
              instanceId,
              leaseEpoch: 1,
              leaseOwner: null,
              leaseExpiresAt: null,
              egressReceipt: {
                binding: host,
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
            return { state: 'ready', disk: { vmId, tier: 'warm' } };
          },
          async inspectMount() {
            return {
              state: 'attached',
              mount: `/Volumes/${vmId}`,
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
          adopt() {
            if (attemptNumber === 1) {
              // Attempt 1 spawns an uncancelled readNativeWebAuth that finishes during retryWait.
              lateAuthDone = delay(120).then(() => {
                emitPersonVmStartupTiming({
                  phase: 'guestAuth',
                  durationMs: 4_000,
                });
              });
            } else {
              void Promise.resolve().then(async () => {
                await measurePersonVmStartupTiming(
                  () => delay(30),
                  (durationMs) => ({ phase: 'guestAuth', durationMs }),
                );
                await delay(10);
                guestReady = true;
              });
            }
          },
          async get() {
            if (attemptNumber === 1) throw new PersonVmError('LEASE_CONFLICT');
            return guestReady ? guestControl : null;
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
            if (!hostRecord) {
              hostRecord = {
                key: host,
                phase: 'starting',
                jobId: null,
                stopId: null,
                stopReason: null,
                stopFreezeOwner: null,
              };
              return { kind: 'launch' as const, record: hostRecord };
            }
            return { kind: 'observe' as const, record: hostRecord };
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
          async readPhysicalStop() {
            return null;
          },
          async canRetirePhysicalWatch() {
            return true;
          },
        } as unknown as Parameters<
          typeof createStageAAccountRuntime
        >[0]['accountStore'],
      });
      const reports: DEntryStartupTimingReport[] = [];
      const owner = createStageAAccountWorkbenchOwner({
        runtime: {
          ...accountRuntime,
          service: {
            resolve: async () => host,
            assertCurrentBinding: async () => {},
            start: async () => ({
              vmId,
              personId,
              organizationId,
              phase: 'running',
              ready: true,
              diskRetained: true,
              lastActivityAt: new Date().toISOString(),
            }),
            read: async () => null,
          } as unknown as Parameters<
            typeof createStageAAccountWorkbenchOwner
          >[0]['runtime']['service'],
        },
        lifetime,
        onStartupTiming: (report) => reports.push(report),
        startFirstVm: async (_ctx, boot) => {
          attemptNumber += 1;
          if (attemptNumber === 2) hostRecord = null;
          await accountRuntime.runtime.afterAccountPhysicalStart!(
            host,
            async () => {},
            boot,
            context,
          );
        },
        openCarrier: async () => {
          throw Error('unexpected openCarrier');
        },
      });
      try {
        await owner.firstEntry!(
          context,
          { workspaceId, phase: 'prepare' },
          lifetime,
        );
        await vi.waitFor(
          async () => {
            const next = await owner.firstEntry!(
              context,
              { workspaceId, phase: 'prepare' },
              lifetime,
            );
            expect(next.state).toBe('ready');
          },
          { timeout: 5_000, interval: 25 },
        );
        await lateAuthDone;

        expect(reports).toHaveLength(1);
        const report = reports[0]!;
        expect(report.outcome).toBe('ready');
        expect(report.phases.retryWait).toBeGreaterThanOrEqual(900);
        // Attempt 1's late 4000ms guestAuth must be dropped by the severed excluded frame.
        expect(report.phases.guestAuth).toBeLessThan(500);
        expect(
          Math.abs(report.elapsedMs - report.phasesSumMs!),
        ).toBeLessThanOrEqual(150);
      } finally {
        lifetimeController.abort();
        await owner.close();
        await accountRuntime.close();
      }
    }

    // 2. Abort during retryWait reports failedPhase: 'retryWait' (not stale 'start').
    {
      const organizationId = randomUUID();
      const personId = randomUUID();
      const workspaceId = randomUUID();
      const context: RequestContext = {
        requestId: randomUUID(),
        sessionId: randomUUID(),
        actor: { type: 'user', id: personId },
        organizationId,
        workspaceId,
        memberships: [],
        authenticatedAt: new Date().toISOString(),
      };
      const lifetimeController = new AbortController();
      const reports: DEntryStartupTimingReport[] = [];
      const owner = createStageAAccountWorkbenchOwner({
        runtime: {
          service: {
            resolve: async () => {
              throw new PersonVmError('RUNTIME_NOT_READY');
            },
            assertCurrentBinding: async () => {},
            start: async () => {
              throw new PersonVmError('RUNTIME_NOT_READY');
            },
            read: async () => null,
          },
          runningControl: async () => {
            throw new PersonVmError('RUNTIME_NOT_READY');
          },
          readEmployeeControl: async () => {
            throw new Error('unused');
          },
          ensureEmployeeControl: async () => {
            throw new Error('unused');
          },
          resumeRetained: async () => false,
        } as unknown as Parameters<
          typeof createStageAAccountWorkbenchOwner
        >[0]['runtime'],
        lifetime: lifetimeController.signal,
        onStartupTiming: (report) => reports.push(report),
        startFirstVm: async () => {
          setTimeout(() => lifetimeController.abort(), 40);
          throw new PersonVmError('LEASE_CONFLICT');
        },
        openCarrier: async () => {
          throw Error('unexpected openCarrier');
        },
      });
      await owner.firstEntry!(
        context,
        { workspaceId, phase: 'prepare' },
        lifetimeController.signal,
      );
      await vi.waitFor(() => expect(reports).toHaveLength(1), {
        timeout: 3_000,
      });
      await owner.close();
      expect(reports[0]).toMatchObject({
        operation: 'account-first-entry',
        outcome: 'failed',
        failedPhase: 'retryWait',
      });
    }

    // 3. Round-2 preflight failure after round-1 LEASE_CONFLICT reports failedPhase: 'preflight'.
    {
      const organizationId = randomUUID();
      const personId = randomUUID();
      const workspaceId = randomUUID();
      const context: RequestContext = {
        requestId: randomUUID(),
        sessionId: randomUUID(),
        actor: { type: 'user', id: personId },
        organizationId,
        workspaceId,
        memberships: [],
        authenticatedAt: new Date().toISOString(),
      };
      const lifetimeController = new AbortController();
      const reports: DEntryStartupTimingReport[] = [];
      let resolveCalls = 0;
      const owner = createStageAAccountWorkbenchOwner({
        runtime: {
          service: {
            resolve: async () => {
              resolveCalls += 1;
              if (resolveCalls >= 3) {
                // Round 2 preflight (1 = initial firstEntry probe, 2 = round 1 preflight, 3 = round 2 preflight).
                throw new Error('round-2-preflight-denied');
              }
              throw new PersonVmError('RUNTIME_NOT_READY');
            },
            assertCurrentBinding: async () => {},
            start: async () => {
              throw new PersonVmError('RUNTIME_NOT_READY');
            },
            read: async () => null,
          },
          runningControl: async () => {
            throw new PersonVmError('RUNTIME_NOT_READY');
          },
          readEmployeeControl: async () => {
            throw new Error('unused');
          },
          ensureEmployeeControl: async () => {
            throw new Error('unused');
          },
          resumeRetained: async () => false,
        } as unknown as Parameters<
          typeof createStageAAccountWorkbenchOwner
        >[0]['runtime'],
        lifetime: lifetimeController.signal,
        onStartupTiming: (report) => reports.push(report),
        startFirstVm: async () => {
          throw new PersonVmError('LEASE_CONFLICT');
        },
        openCarrier: async () => {
          throw Error('unexpected openCarrier');
        },
      });
      try {
        await owner.firstEntry!(
          context,
          { workspaceId, phase: 'prepare' },
          lifetimeController.signal,
        );
        await vi.waitFor(() => expect(reports).toHaveLength(1), {
          timeout: 5_000,
        });
        expect(reports[0]).toMatchObject({
          operation: 'account-first-entry',
          outcome: 'failed',
          failedPhase: 'preflight',
        });
      } finally {
        lifetimeController.abort();
        await owner.close();
      }
    }
  });

  it('isolates concurrent two-account firstEntry cold starts without cross-talk', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(database.isDEntryFirstEmployee).mockResolvedValue(true);

    const organizationId = randomUUID();
    const personA = randomUUID();
    const personB = randomUUID();
    const workspaceId = randomUUID();
    const makeHost = (personId: string): DEntryAccountHostKey => ({
      organizationId,
      personId,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      generation: randomUUID(),
      leaseEpoch: 1,
    });
    const hosts = new Map<string, DEntryAccountHostKey>([
      [personA, makeHost(personA)],
      [personB, makeHost(personB)],
    ]);
    const readyPeople = new Set<string>();
    const reports: DEntryStartupTimingReport[] = [];
    const lifetimeController = new AbortController();
    const lifetime = lifetimeController.signal;

    const owner = createStageAAccountWorkbenchOwner({
      runtime: {
        service: {
          resolve: async (ctx: RequestContext) => {
            const id = ctx.actor.type === 'user' ? ctx.actor.id : '';
            if (!readyPeople.has(id))
              throw new PersonVmError('RUNTIME_NOT_READY');
            return hosts.get(id)!;
          },
          assertCurrentBinding: async () => {},
          start: async () => {
            throw new Error('unused');
          },
          read: async () => null,
        },
        runningControl: async (binding: DEntryAccountHostKey) => {
          if (!readyPeople.has(binding.personId))
            throw new PersonVmError('RUNTIME_NOT_READY');
          return { host: binding, jobId: `job-${binding.personId}` };
        },
        readEmployeeControl: async () => {
          throw new Error('unused');
        },
        ensureEmployeeControl: async () => {
          throw new Error('unused');
        },
        resumeRetained: async () => false,
      } as unknown as Parameters<
        typeof createStageAAccountWorkbenchOwner
      >[0]['runtime'],
      lifetime,
      onStartupTiming: (report) => reports.push(report),
      startFirstVm: async (ctx) => {
        const isA = ctx.actor.type === 'user' && ctx.actor.id === personA;
        await measurePersonVmStartupTiming(
          () => delay(isA ? 15 : 25),
          (durationMs) => ({ phase: 'claim', durationMs, poolHit: isA }),
        );
        await measurePersonVmStartupTiming(
          () => delay(isA ? 25 : 15),
          (durationMs) => ({
            phase: 'stage',
            durationMs,
            fileCount: isA ? 11 : 29,
          }),
        );
        readyPeople.add(ctx.actor.type === 'user' ? ctx.actor.id : '');
      },
      openCarrier: async () => {
        throw Error('unexpected openCarrier');
      },
    });

    const contextA: RequestContext = {
      requestId: randomUUID(),
      sessionId: randomUUID(),
      actor: { type: 'user', id: personA },
      organizationId,
      workspaceId,
      memberships: [],
      authenticatedAt: new Date().toISOString(),
    };
    const contextB: RequestContext = {
      requestId: randomUUID(),
      sessionId: randomUUID(),
      actor: { type: 'user', id: personB },
      organizationId,
      workspaceId,
      memberships: [],
      authenticatedAt: new Date().toISOString(),
    };

    try {
      await Promise.all([
        owner.firstEntry!(
          contextA,
          { workspaceId, phase: 'prepare' },
          lifetime,
        ),
        owner.firstEntry!(
          contextB,
          { workspaceId, phase: 'prepare' },
          lifetime,
        ),
      ]);
      await vi.waitFor(
        async () => {
          const [resA, resB] = await Promise.all([
            owner.firstEntry!(
              contextA,
              { workspaceId, phase: 'prepare' },
              lifetime,
            ),
            owner.firstEntry!(
              contextB,
              { workspaceId, phase: 'prepare' },
              lifetime,
            ),
          ]);
          expect(resA.state).toBe('ready');
          expect(resB.state).toBe('ready');
        },
        { timeout: 5_000, interval: 25 },
      );

      expect(reports).toHaveLength(2);
      expect(reports).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            operation: 'account-first-entry',
            outcome: 'ready',
            poolHit: true,
            stageFileCount: 11,
          }),
          expect.objectContaining({
            operation: 'account-first-entry',
            outcome: 'ready',
            poolHit: false,
            stageFileCount: 29,
          }),
        ]),
      );
    } finally {
      lifetimeController.abort();
      await owner.close();
    }
  });
});
