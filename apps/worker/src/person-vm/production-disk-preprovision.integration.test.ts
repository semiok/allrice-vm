import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  authenticateSession,
  createDedicatedDatabase,
  createDEntryAuthorityFeed,
  createEmployeeInstance,
  createSession,
  ensureBootstrapPortalPrincipal,
  readPersonVmDiskPreparationForegroundBusy,
  readPersonVmDiskPreparationRoster,
  readPersonVmDiskPreparationTarget,
} from '@allrice/database';
import {
  ApfsPersonVmDisk,
  FilePersonVmKeyStore,
  MacosPersonVmDiskPool,
  PersonVmError,
  PersonVmDiskPool,
  PostgresPersonVmStore,
  type PersonVmDiskPoolOptions,
} from '@allrice/person-vm';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import * as content from '../../../../packages/database/src/content-maintenance.ts';
import * as client from '../../../../packages/database/src/core/client.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { deferred } from '../../../../packages/d-entry-principal/test/host-fixture.ts';
import {
  DiskPoolLedger,
  type DiskPoolSlot,
} from '../../../../packages/person-vm/src/disk-pool-ledger.ts';
import { DiskPoolInventoryMismatch } from '../../../../packages/person-vm/src/disk-pool-platform.ts';
import { syntheticApfsRunner } from '../../../../packages/person-vm/src/test-support.ts';
import {
  startProductionAccountDiskPoolRefill,
  startProductionDiskPreprovision,
} from './production-disk-preprovision.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
const loopback = '127.0.0.1';
const firstListen = Buffer.from('LISTEN allrice_d_entry_authority\0');
const firstQualificationQuery = [
  Buffer.from('from pg_catalog.pg_type'),
  Buffer.from('begin isolation level repeatable read read only'),
];
const poll = { timeout: 5_000, interval: 25 };
type Hold = 'startup' | 'listen' | 'qualification' | null;
type ScannerInput = Parameters<typeof startProductionDiskPreprovision>[0];

// Both endpoints connect to real drivers. Observe only fixed query markers,
// including across TCP reads. The relay never logs packets or destroys the
// driver-facing socket to satisfy a test.
async function relay(
  dbUrl: URL,
  hold: Hold = null,
  firstClose?: Promise<void>,
) {
  const sockets = new Set<Socket>();
  const peers: {
    upstream: Socket;
    backendPid?: number;
    held: boolean;
    upstreamEnded: boolean;
    clientClosed: boolean;
    upstreamClosed: boolean;
    holdReplies(): void;
  }[] = [];
  const server = createServer({ allowHalfOpen: true }, (clientSocket) => {
    const first = peers.length === 0;
    let holding = first && hold === 'startup';
    let markers =
      first && hold === 'listen'
        ? [firstListen]
        : peers.length === 1 && hold === 'qualification'
          ? firstQualificationQuery
          : [];
    const tailSize = Math.max(...markers.map((marker) => marker.length), 1) - 1;
    let tail = Buffer.alloc(0);
    const upstream = createConnection({
      host: loopback,
      port: Number(dbUrl.port),
      allowHalfOpen: true,
    });
    const peer: (typeof peers)[number] = {
      upstream,
      held: false,
      upstreamEnded: false,
      clientClosed: false,
      upstreamClosed: false,
      holdReplies() {
        holding = true;
      },
    };
    peers.push(peer);
    sockets.add(clientSocket);
    sockets.add(upstream);
    let startupFrames: Buffer = Buffer.alloc(0);
    clientSocket.on('data', (chunk: Buffer) => {
      if (markers.length) {
        const frame = Buffer.concat([tail, chunk]);
        if (markers.some((marker) => frame.includes(marker))) {
          holding = true;
          markers = [];
          tail = Buffer.alloc(0);
        } else tail = frame.subarray(-tailSize);
      }
      if (!upstream.destroyed) upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      // Read only the PID from PostgreSQL's BackendKeyData. A forwarded
      // PostgreSQL service can see a different TCP address and port.
      if (peer.backendPid === undefined) {
        startupFrames = Buffer.concat([startupFrames, chunk]);
        while (startupFrames.length >= 5) {
          const frameLength = startupFrames.readUInt32BE(1) + 1;
          if (frameLength < 5 || startupFrames.length < frameLength) break;
          if (startupFrames[0] === 0x4b && frameLength >= 9) {
            peer.backendPid = startupFrames.readInt32BE(5);
            startupFrames = Buffer.alloc(0);
            break;
          }
          startupFrames = startupFrames.subarray(frameLength);
        }
      }
      if (holding) peer.held = true;
      else if (!clientSocket.destroyed) clientSocket.write(chunk);
    });
    clientSocket.on('error', () => upstream.destroy());
    upstream.on('error', () => clientSocket.end());
    clientSocket.once('close', () => {
      peer.clientClosed = true;
      sockets.delete(clientSocket);
      upstream.end();
    });
    const finishClient = () => {
      if (first && firstClose) {
        void firstClose.then(() => clientSocket.end());
      } else clientSocket.end();
    };
    upstream.once('close', () => {
      peer.upstreamClosed = true;
      sockets.delete(upstream);
      finishClient();
    });
    // TCP half-close is forwarded without destroying the opposite end.
    clientSocket.once('end', () => upstream.end());
    upstream.once('end', () => {
      peer.upstreamEnded = true;
      finishClient();
    });
  });
  server.listen(0, loopback);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw Error('TCP relay not bound');
  const url = new URL(dbUrl);
  url.port = String(address.port);
  return {
    url,
    peers,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
type Relay = Awaited<ReturnType<typeof relay>>;
type Peer = Relay['peers'][number];

suite('disk-preprovision scanner with actual PostgreSQL sockets', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  let databaseUrl: URL;
  let fixtureSchema: string;
  let personId: string;
  let employeeId: string;
  let scannerClosing: Promise<void> | undefined;
  let suiteClosing = false;
  const scannerCleanups: Promise<void>[] = [];

  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    const [schema] = await db<
      { name: string }[]
    >`select current_schema() as name`;
    if (!schema || !/^p25_[a-f0-9]{32}$/.test(schema.name))
      throw Error('Dedicated fixture schema required');
    fixtureSchema = schema.name;
    databaseUrl = new URL(process.env.ALLRICE_TEST_DATABASE_URL!);
    databaseUrl.searchParams.set('sslmode', 'disable');
    databaseUrl.searchParams.set('options', '-csearch_path=' + schema.name);
    const owner = await ensureBootstrapPortalPrincipal(
      {
        organizationSlug: 'preprovision-socket',
        organizationName: 'Synthetic disk-preprovision',
        workspaceSlug: 'test',
        workspaceName: 'Test',
        email: 'disk-preprovision@example.test',
        displayName: 'Synthetic member',
        role: 'member',
      },
      db,
    );
    personId = owner.user.id;
    await db`insert into allrice_settings(scope_type,key,value,updated_by)
      values('system','d_entry_rollout_policy',${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [{ organizationId: owner.organizationId, personId }],
      })},${personId})`;
    const dbSetup = vi.spyOn(client, 'getDatabase').mockReturnValue(db);
    try {
      const login = await createSession(personId);
      const context = await authenticateSession(login.token, {
        organizationId: owner.organizationId,
        workspaceId: owner.workspaceId,
      });
      if (!context) throw Error('Synthetic employee owner required');
      const employee = await createEmployeeInstance(context, {
        workspaceId: owner.workspaceId,
        expectedOwnerId: personId,
        requestId: randomUUID(),
        profile: { name: 'Synthetic employee' },
      });
      employeeId = employee.id;
    } finally {
      dbSetup.mockRestore();
    }
  }, 120_000);

  beforeEach(() => {
    if (scannerClosing)
      throw Error('Previous disk scanner still owns the fixture');
  });

  afterAll(async () => {
    suiteClosing = true;
    const failures = (await Promise.allSettled(scannerCleanups)).flatMap(
      (result) => (result.status === 'rejected' ? [result.reason] : []),
    );
    try {
      if (!scannerClosing) await fixture?.close();
    } catch (error) {
      if (!failures.includes(error)) failures.push(error);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, 'Disk scanner suite cleanup failed');
  }, 30_000);

  async function stockPoolFixture() {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'ar-pool-pause-')),
    );
    const signal = AbortSignal.timeout(poll.timeout);
    const locks = new PostgresPersonVmStore(() =>
      createDedicatedDatabase(fixture.db),
    ).diskPoolLocks(root);
    const files = new Set<string>();
    const platform = {
      readCapacity: vi.fn<PersonVmDiskPoolOptions['platform']['readCapacity']>(
        async (inventory) => {
          const known = new Set(inventory.map(({ ref }) => ref));
          if ([...files].some((ref) => !known.has(ref)))
            throw new DiskPoolInventoryMismatch();
          return {
            availableBytes: 100n,
            allocatedBytes: BigInt(files.size),
            allocatedBytesByRef: new Map([...files].map((ref) => [ref, 1n])),
          };
        },
      ),
      async createEncryptedDisk(ref, _signal, beforeKeyWrite) {
        await beforeKeyWrite?.();
        files.add(ref);
      },
      mountDisk: async (ref) => ref,
      seedPublicCache: vi.fn<
        PersonVmDiskPoolOptions['platform']['seedPublicCache']
      >(async () => {}),
      unmountDisk: async () => {},
      inspectStock: async ({ ref }) => ref,
      destroyStock: async ({ ref }) => {
        expect(files.delete(ref)).toBe(true);
      },
      inspectBinding: async () => 'unknown',
      bindDisk: async () => {
        throw Error('unexpected claim');
      },
    } satisfies PersonVmDiskPoolOptions['platform'];
    const options = {
      platform,
      source: 'synthetic-source',
      minimumFreeBytes: 0n,
      reserveBytes: 10n,
      targetReadyDisks: 2,
      cleanupTimeoutMs: poll.timeout,
    };
    const createPool = (
      observe = vi.fn(),
      targetReadyDisks = options.targetReadyDisks,
      poolLocks = locks,
    ) =>
      new PersonVmDiskPool(root, poolLocks, observe, {
        ...options,
        targetReadyDisks,
      });
    const readInventory = async (slots: readonly DiskPoolSlot[]) => {
      const ready = new Set(
        slots.flatMap(({ entry }) =>
          entry?.state === 'ready' ? [entry.ref] : [],
        ),
      );
      return (
        ready.size === files.size && [...ready].every((ref) => files.has(ref))
      );
    };
    return {
      root,
      signal,
      locks,
      files,
      platform,
      createPool,
      readInventory,
      ledger: new DiskPoolLedger(root),
    };
  }

  it('joins the cancelled stock copy and its PostgreSQL locks before confirming maintenance pause', async () => {
    const {
      root,
      signal,
      locks,
      files,
      platform,
      createPool,
      readInventory,
      ledger,
    } = await stockPoolFixture();
    const pool = createPool();
    let filling: string | undefined;
    const cancelCopy = deferred();
    try {
      await expect(pool.refill(signal)).resolves.toBe('continue');
      const ready = (await ledger.read(signal)).slots[0]!;
      platform.seedPublicCache.mockImplementationOnce(
        async (ref, _mount, _source, _budget, _signal, checkpoint) => {
          filling = ref;
          await cancelCopy.promise;
          await checkpoint?.();
        },
      );
      const owner = startProductionAccountDiskPoolRefill({
        lifetime: signal,
        refill: (signal) => pool.refill(signal, { lane: 'account' }),
        inForeground: (work) => pool.inForeground(work),
        checkRefillSettled: (signal) =>
          pool.checkRefillSettled(signal, readInventory),
        observe: vi.fn(),
      });
      try {
        await vi.waitFor(() => expect(filling).toBeDefined(), poll);
        const paused = owner.pause(signal);
        cancelCopy.resolve();
        await paused;
        await expect(
          locks.withLock('fill', signal, async () => {
            await expect(
              pool.checkRefillSettled(signal, readInventory),
            ).resolves.toBe(false);
            return 'released';
          }),
        ).resolves.toBe('released');
        expect((await ledger.read(signal)).slots.slice(0, 2)).toEqual([
          ready,
          expect.objectContaining({
            entry: expect.objectContaining({ ref: filling, state: 'retired' }),
          }),
        ]);
        expect([...files]).toEqual([ready.entry!.ref]);
      } finally {
        cancelCopy.resolve();
        await owner.close();
      }
      const restarted = createPool();
      await expect(restarted.refill(signal)).resolves.toBe('continue');
      expect((await ledger.read(signal)).slots[0]).toEqual(ready);
      expect(files.size).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps ready stock when pause races election of a surplus disk for retirement', async () => {
    const { root, signal, locks, files, createPool, readInventory, ledger } =
      await stockPoolFixture();
    const readyPool = createPool();
    const election = deferred();
    const resumeElection = deferred();
    const gatedLocks: typeof locks = {
      withLock(kind, wait, work) {
        return locks.withLock(kind, wait, (lock) =>
          work(
            kind === 'fill'
              ? {
                  ...lock,
                  async assertOwned() {
                    await lock.assertOwned();
                    election.resolve();
                    await resumeElection.promise;
                  },
                }
              : lock,
          ),
        );
      },
    };
    try {
      await expect(readyPool.refill(signal)).resolves.toBe('continue');
      await expect(readyPool.refill(signal)).resolves.toBe('continue');
      const before = (await ledger.read(signal)).slots;
      const pool = createPool(vi.fn(), 1, gatedLocks);
      const owner = startProductionAccountDiskPoolRefill({
        lifetime: signal,
        refill: (wait) => pool.refill(wait, { lane: 'account' }),
        inForeground: (work) => pool.inForeground(work),
        checkRefillSettled: (wait) =>
          pool.checkRefillSettled(wait, readInventory),
        observe: vi.fn(),
      });
      try {
        await election.promise;
        const paused = owner.pause(signal);
        resumeElection.resolve();
        await paused;
        expect((await ledger.read(signal)).slots).toEqual(before);
        expect(files.size).toBe(2);
      } finally {
        resumeElection.resolve();
        await owner.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    { next: 'retry', stalled: true },
    { next: 'close', stalled: true },
    { next: 'close', stalled: false },
  ] as const)(
    'joins the cancelled PostgreSQL inventory probe before $next (stalled query: $stalled)',
    async ({ next, stalled }) => {
      const { root, signal, locks, createPool, readInventory } =
        await stockPoolFixture();
      const releaseClose = deferred();
      const proxy = await relay(databaseUrl, null, releaseClose.promise);
      const probeLocks = new PostgresPersonVmStore(() =>
        createDedicatedDatabase({
          options: { ...fixture.db.options, port: [Number(proxy.url.port)] },
        }),
      ).diskPoolLocks(root, { cancelReadOnAbort: true });
      const pool = createPool();
      let held = false;
      const owner = startProductionAccountDiskPoolRefill({
        lifetime: signal,
        refill: async () => 'settled',
        inForeground: (work) => pool.inForeground(work),
        checkRefillSettled: (wait) =>
          pool.checkRefillSettled(
            wait,
            (slots) => {
              if (stalled && !held) {
                held = true;
                // The callback runs with the fill lock already acknowledged.
                proxy.peers[0]!.holdReplies();
              }
              return readInventory(slots);
            },
            probeLocks,
          ),
        observe: vi.fn(),
      });
      try {
        const wait = new AbortController();
        const deadline = new DOMException(
          'Maintenance expired',
          'TimeoutError',
        );
        const pause = owner.pause(wait.signal);
        void pause.catch(() => {});
        await vi.waitFor(
          () =>
            expect(
              stalled ? proxy.peers[0]?.held : proxy.peers[0]?.upstreamEnded,
            ).toBe(true),
          poll,
        );
        const peer = proxy.peers[0]!;
        if (stalled)
          expect((await backends(peer))[0]?.query.trim()).toBe('select 1');
        await expect(
          locks.withLock('fill', signal, async () => 'acquired'),
        ).resolves.toBe(stalled ? undefined : 'acquired');
        wait.abort(deadline);
        await expect(pause).rejects.toBe(deadline);
        const finished = vi.fn();
        const completing = (
          next === 'retry' ? owner.pause(signal) : owner.close()
        ).then(finished);
        void completing.catch(() => {});
        await vi.waitFor(() => expect(peer.upstreamEnded).toBe(true), poll);
        await delay(0);
        expect(peer.clientClosed).toBe(false);
        expect(finished).not.toHaveBeenCalled();
        releaseClose.resolve();
        await completing;
        await closed(peer);
        await expect(
          locks.withLock('fill', signal, async () => 'acquired'),
        ).resolves.toBe('acquired');
        await expect(owner.close()).resolves.toBeUndefined();
      } finally {
        releaseClose.resolve();
        try {
          await proxy.close();
          await owner.close();
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }
    },
  );

  it('refuses to confirm a stock copy quarantined after a PostgreSQL statement timeout', async () => {
    const {
      root,
      signal,
      locks,
      platform,
      files,
      createPool,
      readInventory,
      ledger,
    } = await stockPoolFixture();
    const pool = createPool();
    const failCopy = deferred();
    platform.seedPublicCache.mockImplementationOnce(async () => {
      await failCopy.promise;
      await fixture.db.begin(async (tx) => {
        await tx`set local statement_timeout = '25ms'`;
        await tx`select pg_sleep(1)`;
      });
    });
    const refill = vi.fn((signal: AbortSignal) =>
      pool.refill(signal, { lane: 'account' }),
    );
    const owner = startProductionAccountDiskPoolRefill({
      lifetime: signal,
      refill,
      inForeground: (work) => pool.inForeground(work),
      checkRefillSettled: (signal) =>
        pool.checkRefillSettled(signal, readInventory),
      observe: vi.fn(),
    });
    try {
      await vi.waitFor(
        () => expect(platform.seedPublicCache).toHaveBeenCalledOnce(),
        poll,
      );
      const pausing = owner.pause(signal);
      failCopy.resolve();
      await expect(pausing).rejects.toMatchObject({
        code: 'CLEANUP_INCOMPLETE',
      });
      await expect(refill.mock.results[0]?.value).resolves.toBe('retry');
      expect((await ledger.read(signal)).slots[0]?.entry).toMatchObject({
        state: 'quarantined',
        reason: 'preparation-failed',
      });
      expect(files.size).toBe(1);
      owner.resume();
      await delay(0);
      expect(refill).toHaveBeenCalledOnce();
      await expect(pool.refill(signal, { lane: 'account' })).resolves.toBe(
        'retry',
      );
      const disabled = new PersonVmDiskPool(root, locks, () => {});
      await expect(disabled.refill(signal)).resolves.toBe('settled');
      await expect(
        disabled.checkRefillSettled(signal, readInventory),
      ).resolves.toBe(false);
    } finally {
      failCopy.resolve();
      await owner.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('confirms a clean ledger after a transient refill error and capacity deferral', async () => {
    const { root, signal, locks, platform, createPool, readInventory, ledger } =
      await stockPoolFixture();
    const observePool = vi.fn();
    const pool = createPool(observePool);
    const observeRefill = vi.fn();
    platform.readCapacity
      .mockRejectedValueOnce(Error('temporary capacity query failure'))
      .mockResolvedValueOnce({
        availableBytes: 0n,
        allocatedBytes: 0n,
        allocatedBytesByRef: new Map(),
      });
    const owner = startProductionAccountDiskPoolRefill({
      lifetime: signal,
      refill: (signal) => pool.refill(signal, { lane: 'account' }),
      inForeground: (work) => pool.inForeground(work),
      checkRefillSettled: (signal) =>
        pool.checkRefillSettled(signal, readInventory),
      observe: observeRefill,
    });
    try {
      await vi.waitFor(
        () => expect(observeRefill).toHaveBeenCalledWith('prepare-failed'),
        poll,
      );
      owner.requestRefill();
      await vi.waitFor(
        () =>
          expect(observePool).toHaveBeenCalledWith(
            expect.objectContaining({ event: 'capacity-deferred' }),
          ),
        poll,
      );
      await expect(owner.pause(signal)).resolves.toBeUndefined();
      expect(
        (await ledger.read(signal)).slots.every(({ entry }) => entry === null),
      ).toBe(true);
      const disabled = new PersonVmDiskPool(root, locks, () => {});
      await expect(
        disabled.checkRefillSettled(signal, readInventory),
      ).resolves.toBe(true);
    } finally {
      await owner.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('checks the same ledger again after its permissions are repaired', async () => {
    const { root, signal, createPool, readInventory, ledger } =
      await stockPoolFixture();
    const pool = createPool();
    try {
      await expect(pool.refill(signal)).resolves.toBe('continue');
      await expect(pool.refill(signal)).resolves.toBe('continue');
      const { slots } = await ledger.read(signal);
      const refill = vi.fn((signal: AbortSignal) =>
        pool.refill(signal, { lane: 'account' }),
      );
      const owner = startProductionAccountDiskPoolRefill({
        lifetime: signal,
        refill,
        inForeground: (work) => pool.inForeground(work),
        checkRefillSettled: (signal) =>
          pool.checkRefillSettled(signal, readInventory),
        observe: vi.fn(),
      });
      const directory = join(root, '.preprovision-ledger');
      const finishRead = deferred();
      try {
        await owner.pause(signal);
        await chmod(directory, 0o755);
        await expect(pool.refill(signal)).rejects.toMatchObject({
          code: 'CLEANUP_INCOMPLETE',
        });
        const readRejected = deferred();
        const realRead = DiskPoolLedger.prototype.read;
        const read = vi
          .spyOn(DiskPoolLedger.prototype, 'read')
          .mockImplementationOnce(async function (
            this: DiskPoolLedger,
            active,
          ) {
            try {
              return await realRead.call(this, active);
            } catch (error) {
              // Return the actual filesystem error after the caller's deadline.
              readRejected.resolve();
              await finishRead.promise;
              throw error;
            }
          });
        try {
          const wait = new AbortController();
          const deadline = new DOMException(
            'Maintenance expired',
            'TimeoutError',
          );
          const pause = owner.pause(wait.signal);
          await readRejected.promise;
          wait.abort(deadline);
          await expect(pause).rejects.toBe(deadline);
        } finally {
          finishRead.resolve();
          read.mockRestore();
        }
        await expect(owner.pause(signal)).rejects.toMatchObject({
          cause: { code: 'CLEANUP_INCOMPLETE' },
        });
        owner.resume();
        await delay(0);
        expect(refill).toHaveBeenCalledOnce();
        await chmod(directory, 0o700);
        await expect(owner.pause(signal)).resolves.toBeUndefined();
        owner.resume();
        await vi.waitFor(() => expect(refill).toHaveBeenCalledTimes(2), poll);
        expect((await ledger.read(signal)).slots).toEqual(slots);
      } finally {
        await chmod(directory, 0o700);
        await owner.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['repairable', 'untracked'] as const)(
    'does not mutate ready stock when the pre-reservation capacity check finds %s inventory',
    async (kind) => {
      const {
        root,
        signal,
        platform,
        files,
        createPool,
        readInventory,
        ledger,
      } = await stockPoolFixture();
      const pool = createPool();
      let owner:
        ReturnType<typeof startProductionAccountDiskPoolRefill> | undefined;
      try {
        await expect(pool.refill(signal)).resolves.toBe('continue');
        const { slots } = await ledger.read(signal);
        const untracked = kind === 'untracked' ? randomUUID() : undefined;
        if (untracked) files.add(untracked);
        else
          platform.readCapacity.mockRejectedValueOnce(
            new PersonVmError('CLEANUP_INCOMPLETE'),
          );
        const observe = vi.fn();
        const refill = vi.fn((signal: AbortSignal) =>
          pool.refill(signal, { lane: 'account' }),
        );
        owner = startProductionAccountDiskPoolRefill({
          lifetime: signal,
          refill,
          inForeground: (work) => pool.inForeground(work),
          checkRefillSettled: (signal) =>
            pool.checkRefillSettled(signal, readInventory),
          observe,
        });
        await vi.waitFor(
          () =>
            expect(observe).toHaveBeenCalledExactlyOnceWith('prepare-failed'),
          poll,
        );
        if (untracked) {
          await expect(owner.pause(signal)).rejects.toMatchObject({
            code: 'CLEANUP_INCOMPLETE',
          });
          owner.resume();
          await delay(0);
          expect(refill).toHaveBeenCalledOnce();
          files.delete(untracked);
        }
        await expect(owner.pause(signal)).resolves.toBeUndefined();
        expect(await ledger.read(signal)).toMatchObject({ slots });
        expect([...files]).toEqual([slots[0]?.entry?.ref]);
      } finally {
        try {
          await owner?.close();
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }
    },
  );

  it('releases its reservation and permits maintenance after a capacity read fails before writing a key', async () => {
    const { root, signal, platform, files, createPool, readInventory, ledger } =
      await stockPoolFixture();
    const observe = vi.fn();
    const pool = createPool(observe);
    try {
      await expect(pool.refill(signal)).resolves.toBe('continue');
      const ready = (await ledger.read(signal)).slots[0]!;
      platform.readCapacity
        .mockImplementationOnce(platform.readCapacity.getMockImplementation()!)
        .mockRejectedValueOnce(new PersonVmError('CLEANUP_INCOMPLETE'));
      const owner = startProductionAccountDiskPoolRefill({
        lifetime: signal,
        refill: (signal) => pool.refill(signal, { lane: 'account' }),
        inForeground: (work) => pool.inForeground(work),
        checkRefillSettled: (signal) =>
          pool.checkRefillSettled(signal, readInventory),
        observe: vi.fn(),
      });
      try {
        await vi.waitFor(
          () =>
            expect(observe).toHaveBeenCalledWith({
              event: 'fill-deferred',
              at: expect.any(String),
            }),
          poll,
        );
        await expect(owner.pause(signal)).resolves.toBeUndefined();
        expect((await ledger.read(signal)).slots.slice(0, 2)).toEqual([
          ready,
          expect.objectContaining({
            revision: 2,
            entry: expect.objectContaining({ state: 'released-before-write' }),
          }),
        ]);
        expect([...files]).toEqual([ready.entry!.ref]);
        owner.resume();
        await vi.waitFor(async () => {
          expect((await ledger.read(signal)).slots[1]?.entry?.state).toBe(
            'ready',
          );
        }, poll);
        await owner.pause(signal);
        expect((await ledger.read(signal)).slots[0]).toEqual(ready);
      } finally {
        await owner.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['untracked', 'missing'] as const)(
    'refuses to confirm maintenance if a %s stock image is detected after the refill parks',
    async (mismatch) => {
      const {
        root,
        signal,
        platform,
        files,
        createPool,
        readInventory,
        ledger,
      } = await stockPoolFixture();
      const pool = createPool();
      try {
        await expect(pool.refill(signal)).resolves.toBe('continue');
        await expect(pool.refill(signal)).resolves.toBe('continue');
        const { slots } = await ledger.read(signal);
        const refill = vi.fn((signal: AbortSignal) =>
          pool.refill(signal, { lane: 'account' }),
        );
        const owner = startProductionAccountDiskPoolRefill({
          lifetime: signal,
          refill,
          inForeground: (work) => pool.inForeground(work),
          checkRefillSettled: (signal) =>
            pool.checkRefillSettled(signal, readInventory),
          observe: vi.fn(),
        });
        try {
          await expect(refill.mock.results[0]?.value).resolves.toBe('settled');
          if (mismatch === 'untracked') files.add(randomUUID());
          else files.delete(slots[0]!.entry!.ref);
          const inventory = [...files];
          await expect(owner.pause(signal)).rejects.toMatchObject({
            code: 'CLEANUP_INCOMPLETE',
          });
          expect(refill).toHaveBeenCalledOnce();
          expect((await ledger.read(signal)).slots).toEqual(slots);
          expect([...files]).toEqual(inventory);
          expect(platform.seedPublicCache).toHaveBeenCalledTimes(2);
        } finally {
          await owner.close();
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('settles Worker pause and claims a legacy ready disk with its pre-reboot ledger under PostgreSQL locks', async () => {
    const { root, locks } = await stockPoolFixture();
    const signal = AbortSignal.timeout(15_000);
    const keyRoot = join(root, 'keys');
    const keys = new FilePersonVmKeyStore(keyRoot);
    const expectedKeys = new Map<string, string>();
    const runner = syntheticApfsRunner(async ({ args, executable, input }) => {
      if (executable.endsWith('/plutil')) return Buffer.from(input!).toString();
      if (args[0] === 'info') return JSON.stringify({ images: [] });
      const digest = createHash('sha256').update(input!).digest('hex');
      if (args[0] === 'create') {
        const payload = randomUUID();
        await writeFile(args.at(-1)!, payload);
        expectedKeys.set(payload, digest);
      } else if (args[0] === 'imageinfo') {
        if (expectedKeys.get(await readFile(args[1]!, 'utf8')) !== digest)
          throw Error('wrong stock key');
      } else throw Error('unexpected test disk command');
      return '';
    });
    function createPlatform() {
      const disk = new ApfsPersonVmDisk({ root, keys, capacityGiB: 1, runner });
      const platform = new MacosPersonVmDiskPool({
        root,
        keyRoot,
        disk,
        keys,
        capacityGiB: 1,
        runner,
        image: `docker.io/library/node@sha256:${'2'.repeat(64)}`,
        imageCache: {
          directory: join(root, '1'.repeat(64)),
          manifestSha256: '1'.repeat(64),
        },
      });
      return { disk, platform };
    }
    try {
      const { platform: before } = createPlatform();
      const ref = randomUUID();
      const stock = { ref, source: before.source };
      await before.createEncryptedDisk(ref, signal);
      const observed = JSON.parse(await before.inspectStock(stock, signal));
      const image = { device: '16777234', inode: observed.image.inode };
      const key = { device: '16777234', inode: observed.key.inode };
      const stockManifest = join(
        root,
        '.preprovision-images',
        'manifests',
        `${ref}.json`,
      );
      const legacy = JSON.stringify({ version: 1, vmId: ref, ...image });
      await writeFile(stockManifest, legacy);
      const ledger = new DiskPoolLedger(root);
      const [initial] = (await ledger.read(signal)).slots;
      await ledger.append(initial!, { ...stock, state: 'filling' }, signal);
      const [filling] = (await ledger.read(signal)).slots;
      await ledger.append(
        filling!,
        { ...stock, state: 'ready', proof: JSON.stringify({ image, key }) },
        signal,
      );

      const { disk, platform } = createPlatform();
      const pool = new PersonVmDiskPool(root, locks, () => {}, {
        platform,
        source: platform.source,
        minimumFreeBytes: 0n,
        reserveBytes: 512n * 1024n ** 2n,
        targetReadyDisks: 1,
        cleanupTimeoutMs: 5_000,
      });
      const readInventory = (
        slots: readonly DiskPoolSlot[],
        active: AbortSignal,
      ) =>
        MacosPersonVmDiskPool.verifyStockInventory(
          { root, keyRoot, capacityGiB: 1, runner },
          slots,
          active,
        );
      const check = (active: AbortSignal) =>
        pool.checkRefillSettled(active, readInventory);
      await expect(check(signal)).resolves.toBe(true);
      const loop = startProductionAccountDiskPoolRefill({
        lifetime: signal,
        refill: (active) => pool.refill(active, { lane: 'account' }),
        inForeground: (work, options) => pool.inForeground(work, options),
        checkRefillSettled: check,
        observe: () => {},
      });
      try {
        await expect(loop.pause(signal)).resolves.toBeUndefined();
        expect(await readFile(stockManifest, 'utf8')).toBe(legacy);
        const owner = {
          vmId: randomUUID(),
          personId: randomUUID(),
          organizationId: randomUUID(),
        };
        await expect(
          pool.claim(owner, randomUUID(), 'foreground', {
            signal,
            assertCurrent: async () => {},
            assertOwner: async () => {},
          }),
        ).resolves.toBe(true);
        expect(
          (await ledger.read(signal)).bound.get(owner.vmId)?.intent.owner,
        ).toEqual(owner);
        expect(await disk.inspect(owner.vmId, signal)).toEqual({
          state: 'ready',
          disk: { vmId: owner.vmId, tier: 'warm' },
        });
        await expect(check(signal)).resolves.toBe(true);
      } finally {
        await loop.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('inspects actual anonymous APFS image names with preprovision disabled without creating or deleting files', async () => {
    const { root, signal, locks } = await stockPoolFixture();
    const disabled = new PersonVmDiskPool(root, locks, () => {});
    const readInventory = (
      slots: readonly DiskPoolSlot[],
      active: AbortSignal,
    ) =>
      MacosPersonVmDiskPool.verifyStockInventory(
        { root, keyRoot: join(root, 'keys'), capacityGiB: 8 },
        slots,
        active,
      );
    try {
      await expect(
        disabled.checkRefillSettled(signal, readInventory),
      ).resolves.toBe(true);
      expect(await readdir(root)).toEqual([]);
      const warm = join(root, '.preprovision-images', 'warm');
      await mkdir(warm, { recursive: true, mode: 0o700 });
      const image = join(warm, randomUUID() + '.sparseimage');
      const content = 'synthetic untracked sparse image';
      await writeFile(image, content, { flag: 'wx', mode: 0o600 });
      await expect(
        disabled.checkRefillSettled(signal, readInventory),
      ).resolves.toBe(false);
      expect(await readFile(image, 'utf8')).toBe(content);
      await unlink(image);
      await expect(
        disabled.checkRefillSettled(signal, readInventory),
      ).resolves.toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  async function backends(peer: Peer) {
    if (peer.backendPid === undefined) return [];
    return fixture.db<
      {
        pid: number;
        state: string | null;
        query: string;
        wait_event_type: string | null;
      }[]
    >`select pid,state,query,wait_event_type from pg_stat_activity
      where datname=current_database() and usename=current_user
        and pid=${peer.backendPid}`;
  }
  async function closed(peer: Peer) {
    // A fixture cleanup can outlive Vitest's test context.
    await vi.waitFor(() => {
      if (!peer.clientClosed || !peer.upstreamClosed)
        throw Error(
          `Disk scanner socket still open (clientClosed=${peer.clientClosed}, upstreamClosed=${peer.upstreamClosed})`,
        );
    }, poll);
    if (peer.backendPid !== undefined)
      await vi.waitFor(async () => {
        if ((await backends(peer)).length)
          throw Error(
            `Disk scanner PG backend ${peer.backendPid} still attached`,
          );
      }, poll);
  }

  async function terminate(peer: Peer, pid: number) {
    expect(pid).toBe(peer.backendPid);
    const stopped = await fixture.db`select pg_terminate_backend(pid) as stopped
      from pg_stat_activity where pid=${pid}
        and datname=current_database() and usename=current_user`;
    expect(stopped).toEqual([{ stopped: true }]);
  }

  async function withScanner(
    hold: Hold,
    run: (input: {
      feed: Relay;
      reads: Relay;
      closeOwner: () => Promise<void>;
      openFeed: ReturnType<typeof vi.fn<ScannerInput['openFeed']>>;
      readRoster: ReturnType<typeof vi.fn<ScannerInput['readRoster']>>;
      prepared: ReturnType<typeof vi.fn<ScannerInput['port']['prepare']>>;
      waitForSweep: (
        generation: number,
        requirePrepared: boolean,
        witness?: () => boolean,
      ) => Promise<Awaited<ReturnType<ScannerInput['readRoster']>>>;
      outcomes: string[];
      previousFeedClosed: boolean[];
      rosterReturnedAfterEof: boolean[];
      settledReadsAtFeedOpen: number[];
    }) => Promise<void>,
    options: {
      holdQualification?: boolean;
      releaseBlockedRead?: () => void;
    } = {},
  ) {
    if (suiteClosing) throw Error('Disk scanner fixture is closing');
    const closedScanner = deferred<void>();
    void closedScanner.promise.catch(() => undefined);
    scannerCleanups.push(closedScanner.promise);
    scannerClosing = closedScanner.promise;
    const releaseOwner = () => {
      scannerClosing = undefined;
      closedScanner.resolve();
    };
    const feed = await relay(databaseUrl, hold).catch((error: unknown) => {
      releaseOwner();
      throw error;
    });
    const reads = await relay(
      databaseUrl,
      options.holdQualification ? 'qualification' : null,
    ).catch(async (error: unknown) => {
      try {
        await feed.close();
      } catch (closeError) {
        const failure = new AggregateError(
          [error, closeError],
          'Disk scanner fixture could not close its first relay',
        );
        closedScanner.reject(failure);
        throw failure;
      }
      releaseOwner();
      throw error;
    });
    vi.stubEnv('DATABASE_URL', reads.url.toString());
    const outcomes: string[] = [];
    const observations: {
      generation: number;
      event: Parameters<ScannerInput['observe']>[0];
    }[] = [];
    const subscribed = new Set<number>();
    const rosterReads = new Map<
      number,
      Awaited<ReturnType<ScannerInput['readRoster']>>
    >();
    const completedPreparation = new Set<number>();
    const previousFeedClosed: boolean[] = [];
    const settledReadsAtFeedOpen: number[] = [];
    const openFeed = vi.fn<ScannerInput['openFeed']>(() => {
      const generation = openFeed.mock.calls.length;
      const prev = feed.peers.at(-1);
      if (prev)
        previousFeedClosed.push(prev.clientClosed && prev.upstreamClosed);
      settledReadsAtFeedOpen.push(outcomes.length);
      const source = createDEntryAuthorityFeed(feed.url.toString());
      return {
        close: source.close,
        async subscribe({ changed, lost }, signal) {
          const unsubscribe = await source.subscribe(
            {
              // PostgreSQL NOTIFY spans schemas. Keep other parallel fixtures
              // from waking this scanner without substituting the real feed.
              changed(change) {
                if (change.schema === fixtureSchema) changed(change);
              },
              lost,
            },
            signal,
          );
          subscribed.add(generation);
          return unsubscribe;
        },
      };
    });
    const rosterReturnedAfterEof: boolean[] = [];
    const readRoster = vi.fn<ScannerInput['readRoster']>(async (signal) => {
      const generation = openFeed.mock.calls.length;
      const roster = await readPersonVmDiskPreparationRoster(signal);
      const peer = reads.peers.at(-1);
      rosterReturnedAfterEof.push(
        Boolean(peer?.upstreamEnded || peer?.upstreamClosed),
      );
      rosterReads.set(generation, roster);
      return roster;
    });
    const prepared = vi.fn<ScannerInput['port']['prepare']>(
      async (target, guard) => {
        const generation = openFeed.mock.calls.length;
        expect(target).toMatchObject({
          personId,
          employeeInstanceId: employeeId,
        });
        await guard.assertCurrent();
        completedPreparation.add(generation);
        return 'prepared';
      },
    );
    const owner = startProductionDiskPreprovision({
      lifetime: new AbortController().signal,
      openFeed,
      readRoster,
      async readTarget(id, signal) {
        try {
          const target = await readPersonVmDiskPreparationTarget(id, signal);
          outcomes.push('fulfilled');
          return target;
        } catch (error) {
          outcomes.push('rejected');
          throw error;
        }
      },
      foregroundBusy: readPersonVmDiskPreparationForegroundBusy,
      availableBytes: async () => 100n,
      minimumFreeBytes: 70,
      reserveBytes: 20,
      port: { prepare: prepared },
      observe(event) {
        observations.push({ generation: openFeed.mock.calls.length, event });
      },
    });
    async function waitForSweep(
      generation: number,
      requirePrepared: boolean,
      witness?: () => boolean,
    ) {
      // A replacement feed has a six-second startup budget of its own. Give
      // the real LISTEN and the following SQL/qualification one shared bound.
      const deadline = AbortSignal.timeout(12_000);
      while (!deadline.aborted) {
        const failure = observations.find(
          ({ event, generation: observed }) =>
            event === 'cleanup-incomplete' || observed >= generation,
        );
        if (failure)
          throw Error(
            `Preprovision generation ${failure.generation}: ${failure.event}`,
          );
        const roster = rosterReads.get(generation);
        if (
          subscribed.has(generation) &&
          roster &&
          (!requirePrepared || completedPreparation.has(generation)) &&
          (witness?.() ?? true)
        )
          return roster;
        await delay(25, undefined, { signal: deadline }).catch(
          (error: unknown) => {
            if (!deadline.aborted) throw error;
          },
        );
      }
      throw Error(
        `Preprovision generation ${generation} deadline (LISTEN=${subscribed.has(generation)}, roster=${rosterReads.has(generation)}, prepared=${completedPreparation.has(generation)}, witness=${witness?.()})`,
      );
    }
    let stop: Promise<void> | undefined;
    let observedStop: Promise<void> | undefined;
    function closeOwner() {
      if (observedStop) return observedStop;
      stop = owner.close();
      const deadline = new AbortController();
      observedStop = Promise.race([
        stop,
        delay(8_000, undefined, { signal: deadline.signal }).then(() => {
          throw Error('Preprovision owner did not join its real sockets');
        }),
      ]).finally(() => deadline.abort());
      return observedStop;
    }
    const failures: unknown[] = [];
    try {
      await run({
        feed,
        reads,
        closeOwner,
        openFeed,
        readRoster,
        prepared,
        waitForSweep,
        outcomes,
        previousFeedClosed,
        rosterReturnedAfterEof,
        settledReadsAtFeedOpen,
      });
    } catch (error) {
      failures.push(error);
    }
    try {
      await closeOwner();
    } catch (error) {
      if (!failures.includes(error)) failures.push(error);
      // A broken close may still hold qualification behind our test lock.
      options.releaseBlockedRead?.();
    }
    const cleanup = (async () => {
      // After tearing down the relay, join the actual stop before letting any
      // later case touch the shared PostgreSQL client and environment.
      const [feedClosed, readsClosed, ownerStopped] = await Promise.allSettled([
        feed.close(),
        reads.close(),
        stop,
      ]);
      const verified = await Promise.allSettled([
        ...[...feed.peers, ...reads.peers].map(closed),
        client.closeDatabase(),
      ]);
      const errors = [feedClosed, readsClosed, ...verified].flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      vi.unstubAllEnvs();
      if (!errors.length) scannerClosing = undefined;
      if (ownerStopped.status === 'rejected')
        errors.unshift(ownerStopped.reason);
      if (errors.length === 1) throw errors[0];
      if (errors.length)
        throw new AggregateError(
          errors,
          'Disk scanner close was not confirmed',
        );
    })().then(
      () => closedScanner.resolve(),
      (error: unknown) => {
        // The suite retains the original failure even if Vitest or one of
        // the observation deadlines has already stopped waiting.
        closedScanner.reject(error);
        throw error;
      },
    );
    const deadline = new AbortController();
    try {
      await Promise.race([
        cleanup,
        delay(10_000, undefined, { signal: deadline.signal }).then(() => {
          throw Error('Preprovision socket cleanup still owns the fixture');
        }),
      ]);
    } catch (error) {
      if (!failures.includes(error)) failures.push(error);
    } finally {
      deadline.abort();
    }
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        'Preprovision scenario and cleanup failed',
      );
    if (failures.length) throw failures[0];
  }

  it.each([
    ['startup', 'disconnect'],
    ['listen', 'disconnect'],
    ['idle', 'disconnect'],
    ['startup', 'close'],
    ['listen', 'close'],
    ['idle', 'close'],
  ] as const)(
    'joins the %s notification socket on %s',
    async (phase, action) => {
      await withScanner(phase === 'idle' ? null : phase, async (f) => {
        await expect.poll(() => f.feed.peers.length, poll).toBe(1);
        const first = f.feed.peers[0]!;
        if (phase === 'idle') {
          expect(await f.waitForSweep(1, true)).toHaveProperty('page');
          expect(f.outcomes.length).toBeGreaterThanOrEqual(3);
          await expect
            .poll(() => backends(first), poll)
            .toMatchObject([
              { state: 'idle', query: 'LISTEN allrice_d_entry_ticket_fence' },
            ]);
        } else {
          await expect.poll(() => first.held, poll).toBe(true);
          if (phase === 'listen') {
            await expect
              .poll(() => backends(first), poll)
              .toMatchObject([{ query: 'LISTEN allrice_d_entry_authority' }]);
          }
          expect(f.readRoster).not.toHaveBeenCalled();
          expect(f.prepared).not.toHaveBeenCalled();
        }
        if (action === 'close') {
          await f.closeOwner();
          expect(f.openFeed).toHaveBeenCalledTimes(1);
        } else {
          first.upstream.destroy();
        }
        await closed(first);
        if (action === 'disconnect') {
          expect(await f.waitForSweep(2, phase !== 'idle')).toHaveProperty(
            'page',
          );
          expect(f.previousFeedClosed).toEqual([true]);
          await f.closeOwner();
          await closed(f.feed.peers[1]!);
        }
        expect(f.rosterReturnedAfterEof).toEqual(
          Array.from({ length: f.rosterReturnedAfterEof.length }, () => true),
        );
        expect(await fixture.db`select 1 as ok`).toEqual([{ ok: 1 }]);
      });
    },
    35_000,
  );

  it('handles qualification cancellation in the same turn as opening the connection', async () => {
    const reads = await relay(databaseUrl);
    vi.stubEnv('DATABASE_URL', reads.url.toString());
    try {
      const cancellation = new AbortController();
      const reading = readPersonVmDiskPreparationTarget(
        personId,
        cancellation.signal,
      );
      cancellation.abort(Error('qualification cancelled'));
      await expect(reading).rejects.toBeInstanceOf(Error);
      await expect(reading).rejects.not.toHaveProperty(
        'code',
        'CLEANUP_INCOMPLETE',
      );
      expect(reads.peers.length).toBeLessThanOrEqual(1);
      await Promise.all(reads.peers.map(closed));
    } finally {
      try {
        await reads.close();
        await client.closeDatabase();
      } finally {
        vi.unstubAllEnvs();
      }
    }
  }, 20_000);

  it('closes a fresh qualification connection during its first SQL response', async () => {
    await withScanner(
      null,
      async (f) => {
        await expect.poll(() => f.reads.peers[1]?.held, poll).toBe(true);
        expect(f.outcomes).toEqual([]);
        expect(f.prepared).not.toHaveBeenCalled();
        await f.closeOwner();
        expect(f.outcomes).toEqual(['rejected']);
        expect(f.openFeed).toHaveBeenCalledTimes(1);
        await Promise.all([...f.feed.peers, ...f.reads.peers].map(closed));
      },
      { holdQualification: true },
    );
  }, 20_000);

  it('does not resume a qualification transaction on a new socket after an idle disconnect', async () => {
    let reading = false;
    const resume = deferred<void>();
    const read = content.readContentPrincipal;
    const paused = vi
      .spyOn(content, 'readContentPrincipal')
      .mockImplementationOnce(async (...args) => {
        reading = true;
        await resume.promise;
        return read(...args);
      });
    try {
      await withScanner(null, async (f) => {
        try {
          await f.waitForSweep(1, false, () => reading);
          const peer = f.reads.peers[1]!;
          const [backend] = await backends(peer);
          expect(backend?.state).toBe('idle in transaction');
          await terminate(peer, backend!.pid);
          await closed(peer);
          expect(f.outcomes).toEqual([]);
          expect(f.openFeed).toHaveBeenCalledTimes(1);
        } finally {
          resume.resolve();
        }
        expect(await f.waitForSweep(2, true)).toHaveProperty('page');
        expect(f.outcomes[0]).toBe('rejected');
        expect(f.settledReadsAtFeedOpen).toEqual([0, 1]);
        expect(f.previousFeedClosed).toEqual([true]);
        // The replacement starts with a new roster before qualification can
        // succeed again. The first callback and its transaction ended together.
        expect(f.readRoster).toHaveBeenCalledTimes(2);
        await f.closeOwner();
        await Promise.all([...f.feed.peers, ...f.reads.peers].map(closed));
      });
    } finally {
      resume.resolve();
      paused.mockRestore();
    }
  }, 35_000);

  it.each(['disconnect', 'close'] as const)(
    'settles the blocked qualification transaction and sockets on %s',
    async (action) => {
      const locked = deferred<void>();
      const release = deferred<void>();
      const lock = fixture.db.begin(async (tx) => {
        await tx`lock table person_virtual_machines in access exclusive mode`;
        locked.resolve();
        await release.promise;
      });
      try {
        await Promise.race([locked.promise, lock]);
        await withScanner(
          null,
          async (f) => {
            await expect.poll(() => f.reads.peers.length, poll).toBe(2);
            const [roster, target] = f.reads.peers;
            await closed(roster!); // A successful dedicated read does not stay idle.
            const peer = target!;
            let heldPid: number | undefined;
            await expect
              .poll(async () => {
                const [backend] = await backends(peer);
                if (
                  backend?.wait_event_type === 'Lock' &&
                  backend.query.includes('from person_virtual_machines')
                )
                  heldPid = backend.pid;
                return heldPid;
              }, poll)
              .toBeTypeOf('number');
            expect(f.outcomes).toEqual([]);
            expect(f.prepared).not.toHaveBeenCalled();
            if (action === 'disconnect') {
              await terminate(peer, heldPid!);
            } else {
              await f.closeOwner();
              // The relay sends EOF to the driver only after the PostgreSQL
              // side ends. Returning after end(0) alone would fail this check.
              expect(peer.upstreamEnded || peer.upstreamClosed).toBe(true);
              expect(f.outcomes).toEqual(['rejected']);
            }
            await closed(peer);
            await expect.poll(() => f.outcomes, poll).toEqual(['rejected']);
            expect(f.prepared).not.toHaveBeenCalled();
            if (action === 'disconnect') {
              release.resolve();
              await lock;
              expect(await f.waitForSweep(2, true)).toHaveProperty('page');
              expect(f.settledReadsAtFeedOpen).toEqual([0, 1]);
              expect(f.previousFeedClosed).toEqual([true]);
            } else {
              expect(f.openFeed).toHaveBeenCalledTimes(1);
            }
            await f.closeOwner();
            await Promise.all([...f.feed.peers, ...f.reads.peers].map(closed));
          },
          { releaseBlockedRead: release.resolve },
        );
      } finally {
        release.resolve();
        await lock;
      }
    },
    35_000,
  );
});
