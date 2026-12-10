import { randomUUID } from 'node:crypto';
import { PersonVmError } from './contract.ts';
import {
  DiskPoolLedger,
  diskPoolSize,
  type DiskPoolRecord,
  type DiskPoolSlot,
} from './disk-pool-ledger.ts';
import {
  DiskPoolBudgetExceeded,
  DiskPoolForegroundDeferred,
  DiskPoolInventoryMismatch,
  sameDiskPoolOwner,
  type DiskPoolCapacity,
  type DiskPoolClaim,
  type DiskPoolLock,
  type DiskPoolLocks,
  type DiskPoolOwner,
  type DiskPoolPlatform,
} from './disk-pool-platform.ts';
import {
  emitPersonVmStartupTiming,
  hasActivePersonVmStartupTiming,
  type PersonVmStartupTimingObserver,
} from './startup-timing.ts';

export type PersonVmDiskPoolOptions = Readonly<{
  platform: DiskPoolPlatform;
  source: string;
  targetReadyDisks?: number;
  minimumFreeBytes: bigint;
  reserveBytes: bigint;
  cleanupTimeoutMs: number;
  onStartupTiming?: PersonVmStartupTimingObserver;
}>;
export type DiskPoolRefill = 'settled' | 'retry' | 'continue';
type Claiming = DiskPoolClaim & { state: 'claiming' };
type Bind = { slot: DiskPoolSlot; entry: Claiming };
type ClaimGuard = Readonly<{
  signal: AbortSignal;
  assertOwner(): Promise<void>;
  assertCurrent(): Promise<void>;
  assertTicket?(signal: AbortSignal): Promise<void>;
  /** Only for a first admin allocation whose person lease has no SQL VM row. */
  commitOwner?(signal: AbortSignal): Promise<void>;
}>;
export type DiskPoolEvent = Readonly<{
  event:
    | 'pool-empty'
    | 'capacity-deferred'
    | 'foreground-deferred'
    | 'interrupted-fill'
    | 'fill-deferred'
    | 'stock-ready'
    | 'stock-retired'
    | 'stock-quarantined'
    | 'claim-started'
    | 'claim-quarantined'
    | 'claim-bound';
  lane?: 'foreground' | 'admin';
  availableBytes?: string;
  allocatedBytes?: string;
  at: string;
}>;
type PoolEvent = DiskPoolEvent;

function incomplete(cause?: unknown): never {
  throw new PersonVmError('CLEANUP_INCOMPLETE', { cause });
}

function stockInspectionError(cause: unknown, signal: AbortSignal): unknown {
  if (cause instanceof PersonVmError && cause.code === 'CLEANUP_INCOMPLETE') {
    // A read rejected before starting physical work can be retried after repair.
    // Preserve the deadline and leave physical/SQL cleanup to its owner.
    signal.throwIfAborted();
    return new Error('Disk pool inventory could not be verified', { cause });
  }
  return cause;
}

/** A historical owner blocks a replacement before any new disk work starts. */
export class DiskPoolPredecessorUnverified extends PersonVmError {
  constructor() {
    super('CLEANUP_INCOMPLETE');
  }
}
function pendingFor(slots: DiskPoolSlot[], personId: string, vmId?: string) {
  const matches = slots.filter(
    ({ entry }) =>
      (entry?.state === 'claiming' || entry?.state === 'claim-quarantined') &&
      (entry.intent.owner.personId === personId ||
        entry.intent.owner.vmId === vmId),
  );
  if (matches.length > 1) incomplete();
  return matches[0];
}
const vacant = (entry: DiskPoolRecord | null) =>
  !entry ||
  entry.state === 'bound' ||
  entry.state === 'retired' ||
  entry.state === 'released-before-write';
const unsettledFill = (entry: DiskPoolRecord | null) =>
  entry?.state === 'filling' ||
  entry?.state === 'retiring' ||
  (entry?.state === 'quarantined' && entry.reason === 'cleanup-unconfirmed');
const unsettledAccountStock = (entry: DiskPoolRecord | null) =>
  entry?.state === 'quarantined' || unsettledFill(entry);

/** Storage policy only. Call claim and person-specific reads under the existing
 * per-person lease. The inventory lane is always acquired after that lease.
 * It never encloses image, mount, cache or key operations. */
export class PersonVmDiskPool {
  private readonly ledger: DiskPoolLedger;
  private foreground = 0;
  constructor(
    root: string,
    private readonly locks: DiskPoolLocks,
    private readonly observe: (event: PoolEvent) => void,
    private readonly options?: PersonVmDiskPoolOptions,
  ) {
    this.ledger = new DiskPoolLedger(root);
  }

  get enabled() {
    return this.options !== undefined;
  }

  private emit(event: Omit<PoolEvent, 'at'>) {
    this.observe({ ...event, at: new Date().toISOString() });
  }

  async inForeground<T>(work: () => Promise<T>) {
    if (!this.enabled) return work();
    this.foreground += 1;
    try {
      return await work();
    } finally {
      this.foreground -= 1;
    }
  }

  async status(
    owner: DiskPoolOwner,
    signal: AbortSignal,
    verifyPriorRetirement?: (
      previous: DiskPoolOwner,
    ) => Promise<'retired' | 'audit-missing' | 'unconfirmed'>,
    allocating = false,
  ) {
    const { slots, bound, boundByPerson, ordinaryOwners } =
      await this.ledger.read(signal, allocating);
    const ordinary = ordinaryOwners.get(owner.vmId);
    const slot = pendingFor(slots, owner.personId, owner.vmId);
    let missingPredecessorAudit = false;
    if (verifyPriorRetirement) {
      for (const previous of [
        ...(boundByPerson.get(owner.personId) ?? []).map(
          ({ intent }) => intent.owner,
        ),
        ...[...ordinaryOwners.values()].filter(
          (saved) => saved.personId === owner.personId,
        ),
      ]) {
        if (previous.organizationId !== owner.organizationId)
          throw new PersonVmError('ORGANIZATION_CONFLICT');
        if (previous.vmId === owner.vmId) continue;
        const retirement = await verifyPriorRetirement(previous);
        if (retirement === 'retired') continue;
        if (retirement !== 'audit-missing') incomplete();
        missingPredecessorAudit = true;
      }
    }
    if (slot) {
      const entry = slot.entry!;
      if (
        missingPredecessorAudit ||
        ordinary ||
        entry.state !== 'claiming' ||
        !sameDiskPoolOwner(entry.intent.owner, owner)
      )
        incomplete();
      return 'pending' as const;
    }
    const saved = bound.get(owner.vmId);
    if (saved && !sameDiskPoolOwner(saved.intent.owner, owner)) incomplete();
    if (ordinary && (saved || !sameDiskPoolOwner(ordinary, owner)))
      incomplete();
    // A missing audit cannot mask another predecessor, a pending claim, or
    // an existing owner for the requested VM.
    if (missingPredecessorAudit) {
      if (saved || ordinary) incomplete();
      throw new DiskPoolPredecessorUnverified();
    }
    if (ordinary) return 'ordinary' as const;
    return saved ? ('bound' as const) : ('none' as const);
  }

  async unaccountedFormalDisks(vmIds: readonly string[], signal: AbortSignal) {
    if (vmIds.length === 0) return [];
    const { slots, bound, ordinaryOwners } = await this.ledger.read(
      signal,
      true,
    );
    const pending = new Set(
      slots.flatMap(({ entry }) =>
        entry?.state === 'claiming' || entry?.state === 'claim-quarantined'
          ? [entry.intent.owner.vmId]
          : [],
      ),
    );
    return vmIds.filter(
      (id) => !bound.has(id) && !ordinaryOwners.has(id) && !pending.has(id),
    );
  }

  async recordOrdinaryOwner(owner: DiskPoolOwner, guard: ClaimGuard) {
    await this.checkClaim(guard);
    await this.ledger.recordOrdinaryOwner(owner, guard.signal, () =>
      this.checkClaim(guard),
    );
  }

  async canPrepare(personId: string, signal: AbortSignal) {
    if (!this.options || this.foreground) return false;
    const { slots } = await this.ledger.read(signal);
    const available =
      Boolean(pendingFor(slots, personId)) ||
      slots.some(
        ({ entry }) =>
          entry?.state === 'ready' && entry.source === this.options?.source,
      );
    if (!available) this.emit({ event: 'pool-empty', lane: 'admin' });
    return available;
  }

  private async inventory<T>(
    signal: AbortSignal,
    work: (lock: DiskPoolLock) => Promise<T>,
  ) {
    const result = await this.locks.withLock('inventory', signal, work);
    if (result === undefined) throw new PersonVmError('LEASE_CONFLICT');
    return result;
  }

  private async checkClaim(guard: ClaimGuard, lock?: DiskPoolLock) {
    guard.signal.throwIfAborted();
    await guard.assertCurrent();
    await guard.assertOwner();
    guard.signal.throwIfAborted();
    if (lock) {
      await lock.assertOwned();
      lock.signal.throwIfAborted();
    }
    if (guard.assertTicket) {
      guard.signal.throwIfAborted();
      // Observe the admitted grant after the ownership calls have settled.
      await guard.assertTicket(lock?.signal ?? guard.signal);
      guard.signal.throwIfAborted();
      lock?.signal.throwIfAborted();
    }
  }

  async claim(
    owner: DiskPoolOwner,
    requestId: string,
    lane: 'foreground' | 'admin',
    guard: ClaimGuard,
  ): Promise<boolean> {
    const timing = this.options?.onStartupTiming;
    const trackTiming = hasActivePersonVmStartupTiming(timing);
    const claimStartedAt = trackTiming ? performance.now() : 0;
    let bindDurationMs = 0;
    let poolHit = false;
    try {
      const options = this.options;
      if (!options) {
        if ((await this.status(owner, guard.signal)) === 'pending')
          incomplete();
        return false;
      }
      if (guard.commitOwner) {
        guard.signal.throwIfAborted();
        await guard.assertCurrent();
      } else {
        await this.checkClaim(guard);
      }
      const binding = await this.inventory<Bind | null>(
        guard.signal,
        async (lock) => {
          const { slots, bound } = await this.ledger.read(lock.signal);
          const pending = pendingFor(slots, owner.personId, owner.vmId);
          if (pending) {
            const entry = pending.entry!;
            if (
              guard.commitOwner ||
              entry.state !== 'claiming' ||
              !sameDiskPoolOwner(entry.intent.owner, owner)
            )
              incomplete();
            return { slot: pending, entry: { ...entry, state: 'claiming' } };
          }
          // A completed claim without its normal disk cannot become a fresh one.
          if (bound.has(owner.vmId)) incomplete();
          if (lane === 'admin' && this.foreground) return null;
          const slot = slots.find(
            ({ entry }) =>
              entry?.state === 'ready' && entry.source === options.source,
          );
          if (!slot || slot.entry?.state !== 'ready') return null;
          if (guard.commitOwner) {
            await guard.assertCurrent();
            await lock.assertOwned();
            lock.signal.throwIfAborted();
            if (this.foreground) return null;
            await guard.commitOwner(lock.signal);
          }
          const entry: Claiming = {
            ...slot.entry,
            state: 'claiming',
            intent: {
              id: randomUUID(),
              requestId,
              owner: {
                personId: owner.personId,
                organizationId: owner.organizationId,
                vmId: owner.vmId,
              },
            },
          };
          try {
            await this.ledger.append(slot, entry, lock.signal, () =>
              this.checkClaim(guard, lock),
            );
          } finally {
            // Inventory may have changed even when durable readback fails.
            this.emit({ event: 'claim-started', lane });
          }
          return {
            slot: { ...slot, entry, revision: slot.revision + 1 },
            entry,
          };
        },
      );
      if (!binding) {
        this.emit({ event: 'pool-empty', lane });
        return false;
      }
      const { entry, slot } = binding;
      const finish = (state: 'bound' | 'claim-quarantined') =>
        this.inventory<boolean>(guard.signal, async (lock) => {
          await this.ledger.append(
            slot,
            { ...entry, state },
            lock.signal,
            async () => {
              if (state === 'bound') {
                await this.checkClaim(guard, lock);
              } else {
                await guard.assertOwner();
                await lock.assertOwned();
              }
            },
          );
          return true;
        });
      await this.checkClaim(guard);
      let state: Awaited<ReturnType<DiskPoolPlatform['inspectBinding']>>;
      const bindStartedAt = trackTiming ? performance.now() : 0;
      try {
        // A new seal changes stock eligibility, never an existing physical claim.
        state = await options.platform.inspectBinding(entry, guard.signal);
        if (state === 'pending') {
          await this.checkClaim(guard);
          await options.platform.bindDisk(entry, guard.signal, () =>
            this.checkClaim(guard),
          );
          state = await options.platform.inspectBinding(entry, guard.signal);
        }
      } finally {
        if (trackTiming) {
          bindDurationMs = Math.max(0, performance.now() - bindStartedAt);
          emitPersonVmStartupTiming(
            { phase: 'bind', durationMs: bindDurationMs },
            timing,
          );
        }
      }
      if (state === 'unknown') {
        await finish('claim-quarantined');
        this.emit({ event: 'claim-quarantined', lane });
      }
      if (state !== 'bound') incomplete();
      await this.checkClaim(guard);
      await finish('bound');
      this.emit({ event: 'claim-bound', lane });
      poolHit = true;
      return true;
    } finally {
      if (trackTiming) {
        emitPersonVmStartupTiming(
          {
            phase: 'claim',
            durationMs: Math.max(
              0,
              performance.now() - claimStartedAt - bindDurationMs,
            ),
            poolHit,
          },
          timing,
        );
      }
    }
  }

  private async capacity(
    signal: AbortSignal,
    options: PersonVmDiskPoolOptions,
    { retryPreflightErrors = false } = {},
  ) {
    const readLedger = () => this.readStockLedger(signal, retryPreflightErrors);
    let { slots } = await readLedger();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const inventory = slots.flatMap(({ entry }) =>
        !entry || vacant(entry)
          ? []
          : [
              {
                ref: entry.ref,
                ...((entry.state === 'claiming' ||
                  entry.state === 'claim-quarantined') && {
                  vmId: entry.intent.owner.vmId,
                }),
              },
            ],
      );
      let measured: DiskPoolCapacity | undefined;
      let mismatch: DiskPoolInventoryMismatch | undefined;
      try {
        measured = await options.platform.readCapacity(inventory, signal);
      } catch (cause) {
        if (!(cause instanceof DiskPoolInventoryMismatch))
          throw retryPreflightErrors
            ? stockInspectionError(cause, signal)
            : cause;
        mismatch = cause;
      }
      const latest = (await readLedger()).slots;
      if (
        latest.every((slot, index) => slot.revision === slots[index]?.revision)
      ) {
        if (
          !measured ||
          measured.availableBytes < 0n ||
          measured.allocatedBytes < 0n
        ) {
          if (retryPreflightErrors && mismatch) throw mismatch;
          incomplete(mismatch);
        }
        return measured;
      }
      slots = latest;
    }
    // Repeated catalog changes are a capacity deferral. An untracked file
    // against the same catalog revision is a maintenance error above.
    throw new DiskPoolBudgetExceeded();
  }

  async availableBytes(signal: AbortSignal) {
    if (!this.options) incomplete();
    try {
      return (await this.capacity(signal, this.options)).availableBytes;
    } catch (error) {
      if (error instanceof DiskPoolBudgetExceeded) return 0n;
      throw error;
    }
  }

  private capacityDeferred(
    capacity?: Pick<DiskPoolCapacity, 'availableBytes' | 'allocatedBytes'>,
  ) {
    this.emit({
      event: 'capacity-deferred',
      ...(capacity && {
        availableBytes: String(capacity.availableBytes),
        allocatedBytes: String(capacity.allocatedBytes),
      }),
    });
  }

  private advanceStock(
    slot: DiskPoolSlot,
    entry: DiskPoolRecord,
    fill: DiskPoolLock,
    signal: AbortSignal,
    beforeLink?: () => Promise<void>,
  ) {
    return this.inventory(signal, async (lock) => {
      await fill.assertOwned();
      await lock.assertOwned();
      await this.ledger.append(slot, entry, lock.signal, beforeLink);
      return { ...slot, entry, revision: slot.revision + 1 };
    });
  }

  private async retireStock(
    slot: DiskPoolSlot,
    proof: string,
    reason: 'source-changed' | 'preparation-deferred',
    fill: DiskPoolLock,
    options: PersonVmDiskPoolOptions,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const { ref, source } = slot.entry!;
    const stock = { ref, source, proof };
    const retiring = await this.advanceStock(
      slot,
      { ...stock, state: 'retiring', reason },
      fill,
      fill.ownerSignal,
      reason === 'source-changed'
        ? () => {
            signal.throwIfAborted();
            if (this.foreground) throw new DiskPoolForegroundDeferred();
            return Promise.resolve();
          }
        : undefined,
    );
    try {
      // A later owner cannot reissue a retiring slot whose actual deletion did
      // not settle. Even during shutdown, join this exact physical operation.
      await options.platform.destroyStock(
        stock,
        AbortSignal.any([
          fill.ownerSignal,
          AbortSignal.timeout(options.cleanupTimeoutMs),
        ]),
      );
      await this.advanceStock(
        retiring,
        { ...stock, state: 'retired', reason },
        fill,
        fill.ownerSignal,
      );
    } catch (error) {
      incomplete(error);
    }
    this.emit({ event: 'stock-retired' });
  }

  private async prepareStock(
    reservation: DiskPoolSlot,
    fill: DiskPoolLock,
    options: PersonVmDiskPoolOptions,
    foregroundStarting: () => Promise<boolean>,
    retryPreflightErrors: boolean,
  ) {
    const entry = reservation.entry!;
    const active = fill.signal;
    const { platform, minimumFreeBytes, reserveBytes } = options;
    let mayHaveStorage = false;
    let created = false;
    let detached = false;
    let unconfirmed = false;
    let proof: string | undefined;
    let seed: Awaited<ReturnType<DiskPoolPlatform['seedPublicCache']>> =
      undefined;
    let inspecting = false;
    let nextForegroundProbe = 0;
    const checkpoint = async (force = false) => {
      active.throwIfAborted();
      if (this.foreground) throw new DiskPoolForegroundDeferred();
      if (force || performance.now() >= nextForegroundProbe) {
        const busy = await foregroundStarting();
        // The local marker is checked at every write boundary. Remote
        // starting hints share this connection and are sampled at most 1 Hz.
        nextForegroundProbe = performance.now() + 1000;
        if (busy || this.foreground) throw new DiskPoolForegroundDeferred();
      }
      active.throwIfAborted();
    };
    try {
      const check = await this.capacity(active, options, {
        retryPreflightErrors,
      });
      await checkpoint();
      if (check.availableBytes < minimumFreeBytes + reserveBytes)
        throw new DiskPoolBudgetExceeded(check);
      await fill.assertOwned();
      await checkpoint(true);
      let problem: { error: unknown } | undefined;
      let rejectedBeforeKey: { error: unknown } | undefined;
      try {
        await platform.createEncryptedDisk(entry.ref, active, async () => {
          try {
            await checkpoint(true);
          } catch (error) {
            rejectedBeforeKey = { error };
            throw error;
          }
          mayHaveStorage = true;
        });
        if (!mayHaveStorage) incomplete();
        created = true;
        await checkpoint();
        const mount = await platform.mountDisk(entry.ref, active);
        const beforeSeed = await this.capacity(active, options);
        const spent = beforeSeed.allocatedBytesByRef.get(entry.ref);
        if (spent === undefined) incomplete();
        if (
          spent >= reserveBytes ||
          beforeSeed.availableBytes < minimumFreeBytes + reserveBytes - spent
        )
          throw new DiskPoolBudgetExceeded(beforeSeed, {
            fixed: spent >= reserveBytes,
          });
        await fill.assertOwned();
        await checkpoint();
        seed = await platform.seedPublicCache(
          entry.ref,
          mount,
          entry.source,
          { reserveBytes, minimumFreeBytes },
          active,
          () => checkpoint(),
        );
      } catch (error) {
        // Before the key-write guard succeeds, a known cancellation or its
        // own rejection cannot have allocated storage. An independent
        // preflight error can still mean conflicting or unidentified storage.
        if (!mayHaveStorage)
          mayHaveStorage = !(
            (active.aborted && error === active.reason) ||
            (rejectedBeforeKey && error === rejectedBeforeKey.error)
          );
        problem = { error };
      } finally {
        if (mayHaveStorage) {
          // A rejected attach can still have reached the physical device.
          try {
            await platform.unmountDisk(
              entry.ref,
              AbortSignal.timeout(options.cleanupTimeoutMs),
            );
            detached = true;
          } catch (error) {
            unconfirmed = true;
            problem = {
              error: problem
                ? new AggregateError([problem.error, error])
                : error,
            };
          }
        }
      }
      if (problem) throw problem.error;
      inspecting = true;
      // After complete seeding and confirmed detach, join proof under the
      // physical fill owner even if the scanner is being stopped.
      const settlement = AbortSignal.any([
        fill.ownerSignal,
        AbortSignal.timeout(options.cleanupTimeoutMs),
      ]);
      proof = await platform.inspectStock(entry, settlement, seed || undefined);
      const after = await this.capacity(settlement, options);
      const allocated = after.allocatedBytesByRef.get(entry.ref);
      if (allocated === undefined) incomplete();
      if (allocated > reserveBytes || after.availableBytes < minimumFreeBytes)
        throw new DiskPoolBudgetExceeded(after, {
          fixed: allocated > reserveBytes,
        });
    } catch (error) {
      if (error instanceof DiskPoolBudgetExceeded)
        this.capacityDeferred(error.capacity);
      const yielding = error instanceof DiskPoolForegroundDeferred;
      let confirmedYield = yielding && !mayHaveStorage;
      let cancelledAndRetired = false;
      let retired = false;
      let first = error;
      if (!fill.ownerSignal.aborted) {
        const canRetire =
          created &&
          detached &&
          (error instanceof DiskPoolBudgetExceeded ||
            yielding ||
            active.aborted);
        let known = canRetire ? proof : undefined;
        if (canRetire && !known && !inspecting) {
          try {
            known = await platform.inspectStock(
              entry,
              AbortSignal.any([
                fill.ownerSignal,
                AbortSignal.timeout(options.cleanupTimeoutMs),
              ]),
            );
          } catch (inspectionFailure) {
            first = new AggregateError([error, inspectionFailure]);
          }
        }
        try {
          if (known) {
            await this.retireStock(
              reservation,
              known,
              'preparation-deferred',
              fill,
              options,
              fill.ownerSignal,
            );
            retired = true;
            confirmedYield = yielding;
            cancelledAndRetired =
              active.aborted &&
              error instanceof PersonVmError &&
              error.code === 'PROVIDER_FAILED' &&
              error.cause === active.reason;
          } else {
            await this.advanceStock(
              reservation,
              mayHaveStorage
                ? {
                    ...entry,
                    state: 'quarantined',
                    reason: unconfirmed
                      ? 'cleanup-unconfirmed'
                      : 'preparation-failed',
                  }
                : { ...entry, state: 'released-before-write' },
              fill,
              fill.ownerSignal,
            );
            if (mayHaveStorage) this.emit({ event: 'stock-quarantined' });
          }
        } catch (cleanupFailure) {
          incomplete(new AggregateError([first, cleanupFailure]));
        }
      }
      if (
        unconfirmed ||
        (yielding && !confirmedYield) ||
        (first instanceof PersonVmError && first.code === 'CLEANUP_INCOMPLETE')
      )
        incomplete(first);
      if (active.aborted) throw cancelledAndRetired ? active.reason : first;
      this.emit({
        event: yielding ? 'foreground-deferred' : 'fill-deferred',
      });
      return retired && error instanceof DiskPoolBudgetExceeded && error.fixed
        ? ('settled' as const)
        : ('retry' as const);
    }
    // Once publication is attempted, a lost acknowledgement can already
    // have admitted the disk. No failure path here may delete it.
    if (!proof) incomplete();
    await this.advanceStock(
      reservation,
      { ...entry, state: 'ready', proof },
      fill,
      fill.ownerSignal,
    );
    this.emit({ event: 'stock-ready' });
    return 'continue' as const;
  }

  private async readStockLedger(
    signal: AbortSignal,
    retryPreflightErrors: boolean,
  ) {
    try {
      return await this.ledger.read(signal);
    } catch (cause) {
      throw retryPreflightErrors ? stockInspectionError(cause, signal) : cause;
    }
  }

  /** Confirm the durable stock state after the local refill loop is paused. */
  async checkRefillSettled(
    signal: AbortSignal,
    verifyInventory: (
      slots: readonly DiskPoolSlot[],
      signal: AbortSignal,
    ) => Promise<boolean>,
    locks = this.locks,
  ) {
    const settled = await locks.withLock('fill', signal, async (fill) => {
      const { slots } = await this.readStockLedger(fill.signal, true);
      if (slots.some(({ entry }) => unsettledAccountStock(entry))) return false;
      const confirmed = await verifyInventory(slots, fill.signal).catch(
        (cause: unknown) => {
          throw stockInspectionError(cause, fill.signal);
        },
      );
      if (!confirmed) return false;
      // A concurrent claim can move the anonymous image while we read it.
      const latest = (await this.readStockLedger(fill.signal, true)).slots;
      await fill.assertOwned();
      return latest.every(
        (slot, index) => slot.revision === slots[index]?.revision,
      );
    });
    return settled === true;
  }

  async refill(
    signal: AbortSignal,
    { lane = 'employee' }: { lane?: 'employee' | 'account' } = {},
  ): Promise<DiskPoolRefill> {
    const options = this.options;
    if (!options) return 'settled';
    const retryPreflightErrors = lane === 'account';
    const unsettledStock =
      lane === 'account' ? unsettledAccountStock : unsettledFill;
    const delayed = () => {
      this.emit({ event: 'foreground-deferred' });
      return 'retry' as const;
    };
    if (this.foreground) return delayed();
    const target = options.targetReadyDisks ?? diskPoolSize;
    const result = await this.locks.withLock<DiskPoolRefill>(
      'fill',
      signal,
      async (fill) => {
        const active = fill.signal;
        const foregroundStarting = async () =>
          this.foreground > 0 ||
          (await fill.foregroundStarting()) ||
          this.foreground > 0;
        const snapshot = await this.readStockLedger(
          active,
          retryPreflightErrors,
        );
        if (snapshot.slots.some(({ entry }) => unsettledStock(entry))) {
          this.emit({ event: 'interrupted-fill' });
          return 'retry';
        }
        const ready = snapshot.slots.filter(
          ({ entry }) => entry?.state === 'ready',
        );
        const obsolete = ready.find(
          ({ entry }) => entry!.source !== options.source,
        );
        const capacity =
          options.targetReadyDisks !== undefined && ready.length
            ? await this.capacity(active, options, { retryPreflightErrors })
            : undefined;
        if (
          capacity &&
          ready.some(
            ({ entry }) => !capacity.allocatedBytesByRef.has(entry!.ref),
          )
        )
          return 'retry';
        const overBudget = ready.find(
          ({ entry }) =>
            (capacity?.allocatedBytesByRef.get(entry!.ref) ?? 0n) >
            options.reserveBytes,
        );
        const excess =
          overBudget ?? (ready.length > target ? ready.at(-1) : undefined);
        const retire = obsolete ?? excess;
        if (!retire && ready.length >= target) return 'settled';
        if (!retire && !snapshot.slots.some(({ entry }) => vacant(entry)))
          return 'retry';
        if (await foregroundStarting()) return delayed();
        if (!excess) {
          try {
            await options.platform.assertSourceFitsReserve?.(
              options.reserveBytes,
              active,
            );
          } catch (error) {
            if (!(error instanceof DiskPoolBudgetExceeded)) throw error;
            this.capacityDeferred(error.capacity);
            return 'settled';
          }
          if (await foregroundStarting()) return delayed();
        }
        try {
          if (retire?.entry?.state === 'ready') {
            await this.retireStock(
              retire,
              retire.entry.proof,
              // Use the existing transition for stock excluded by the current policy.
              'source-changed',
              fill,
              options,
              active,
            );
            active.throwIfAborted();
            if (excess || ready.length - 1 >= target) return 'continue';
          }
          const initial =
            (!retire && capacity) ||
            (await this.capacity(active, options, { retryPreflightErrors }));
          if (
            initial.availableBytes <
            options.minimumFreeBytes + options.reserveBytes
          )
            throw new DiskPoolBudgetExceeded(initial);
        } catch (error) {
          if (error instanceof DiskPoolForegroundDeferred) return delayed();
          if (!(error instanceof DiskPoolBudgetExceeded)) throw error;
          this.capacityDeferred(error.capacity);
          return 'retry';
        }
        active.throwIfAborted();
        let acknowledged:
          { slot: DiskPoolSlot; inventoryOwner: AbortSignal } | undefined;
        const reservation = await this.inventory<DiskPoolSlot | null>(
          active,
          async (lock) => {
            if (this.foreground) return null;
            const { slots } = await this.readStockLedger(
              lock.signal,
              retryPreflightErrors,
            );
            if (this.foreground) return null;
            if (slots.some(({ entry }) => unsettledStock(entry))) {
              this.emit({ event: 'interrupted-fill' });
              return null;
            }
            const slot = slots.find(({ entry }) => vacant(entry));
            if (!slot) return null;
            const entry = {
              ref: randomUUID(),
              source: options.source,
              state: 'filling',
            } as const;
            await fill.assertOwned();
            await lock.assertOwned();
            if (this.foreground) return null;
            await this.ledger.append(slot, entry, lock.signal);
            const elected = { ...slot, entry, revision: slot.revision + 1 };
            // Only the durable append acknowledgement proves that this exact
            // empty slot can be released if the wrapper reports cancellation.
            acknowledged = { slot: elected, inventoryOwner: lock.ownerSignal };
            return elected;
          },
        ).catch(async (error: unknown) => {
          if (
            acknowledged &&
            signal.aborted &&
            error === signal.reason &&
            !fill.ownerSignal.aborted &&
            !acknowledged.inventoryOwner.aborted
          ) {
            const slot = acknowledged.slot;
            try {
              await this.advanceStock(
                slot,
                { ...slot.entry!, state: 'released-before-write' },
                fill,
                fill.ownerSignal,
              );
            } catch (cleanup) {
              incomplete(new AggregateError([error, cleanup]));
            }
          }
          throw error;
        });
        if (reservation)
          return this.prepareStock(
            reservation,
            fill,
            options,
            foregroundStarting,
            retryPreflightErrors,
          );
        return this.foreground ? delayed() : 'retry';
      },
    );
    return result ?? 'retry';
  }
}
