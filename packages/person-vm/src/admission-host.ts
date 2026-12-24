import { createLinkedAbortSignal } from './linked-abort-signal.ts';
import { isDeepStrictEqual } from 'node:util';
import type postgres from 'postgres';
import { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { RequestContextSchema, type RequestContext } from '@allrice/contracts';
import {
  PersonVmError,
  PERSON_VM_IDLE_MS,
  type PersonVmAction,
  type PersonVmAuthority,
  type PersonVmBinding,
  type PersonVmEgressReceipt,
  type PersonVmView,
} from './contract.ts';
import {
  EntryPermitReleasePending,
  NativeWebGuestLaunchUnacknowledged,
  NATIVE_ROSTER_PREPARATION_OPERATION,
  type PersonVmAdmissionBoundary,
  type PersonVmAdmissionPermit,
} from './admission-boundary.ts';
import type {
  PersonVmActivityCursor,
  PersonVmAdmissionAuthorityPort,
  PersonVmAdmissionLease,
  PersonVmAdmissionObservation,
  PersonVmAdmissionParticipant,
  PersonVmAdmissionPort,
  PersonVmAdmissionSubscription,
  PersonVmNativeIdleCoverage,
  PersonVmIdleStopDispatch,
  PersonVmIdleStopSource,
  PersonVmNativeActivityPort,
  PersonVmPrepareIdleStop,
  PersonVmScheduledIdleAuthority,
} from './admission-contract.ts';
import {
  type PostgresPersonVmAdmissionStore,
  checkAdmissionBinding,
  released,
  rowBinding,
  sameBinding,
  sameLease,
  type AdmissionTransaction,
} from './admission-store.ts';
import {
  bindingOf,
  type PersonVmStore,
  type VmLease,
  type VmRecord,
} from './store.ts';
import type { PersonVmWebRoster } from './web-endpoints.ts';

type GatewayPreparation = {
  binding: PersonVmBinding;
  request: AbortSignal;
  /** Await all preparation here. Only the subsequent activation may
   * start a provider or leave a live process behind. */
  prepare(signal: AbortSignal): Promise<void>;
  wake?(
    signal: AbortSignal,
    resume: (context: RequestContext) => Promise<PersonVmBinding>,
  ): Promise<PersonVmBinding>;
};
type GatewayPreparationScope = GatewayPreparation & {
  context: string;
  available: boolean;
  unconfirmedRegistration?: {
    error: unknown;
    permit: PersonVmAdmissionPermit;
  };
};
type GatewayPermitOwner = {
  signal: AbortSignal;
  follow(source: string): void;
  close(): Promise<void>;
};
type GatewayBindingRead = {
  started: boolean;
  owners: number;
  stop: AbortController;
  result: ReturnType<PostgresPersonVmAdmissionStore['readBinding']>;
};
type PermitRegistration = {
  disposition: 'queued' | 'deferred';
  source: string;
  freeze: PersonVmAdmissionLease | null;
};
type OwnedPermit = {
  authorize(binding: PersonVmBinding, signal: AbortSignal): Promise<void>;
  operationId: string;
  owner: string;
  source: string;
  freeze: PersonVmAdmissionLease | null;
  controller: AbortController;
  pending: Set<Promise<unknown>>;
  finish?: Promise<void>;
  closing: boolean;
  activated: boolean;
  joined: boolean;
  unsafe?: 'entry-guest-launch' | 'unknown';
  entryLaunchListenerJoined?: true;
  entryLaunchNativeJoined?: true;
  rosterIdleBefore?: number;
  gatewayWake?: GatewayPreparation['wake'];
  gateway?: {
    owner: GatewayPermitOwner;
    prepare?: GatewayPreparation['prepare'];
  };
  detach(): void;
};
type Frame = { personId: string; lease: VmLease; active: boolean };
const cursorEqual = (
  a: PersonVmActivityCursor | null,
  b: PersonVmActivityCursor | null,
) => a?.sourceId === b?.sourceId && a?.revision === b?.revision;
type IdleCandidate = { key: string; mono: number };

function ownAdmissionListener<T>(
  operation: Promise<T>,
  unconfirmed?: () => void,
  startup?: AbortSignal,
): Promise<T> {
  if (!unconfirmed) return operation;
  return operation.catch((error: unknown) => {
    // listen() only rethrows its caller's cancellation after close() joins.
    // A close rejection supersedes it and is still an unknown join.
    if (startup?.aborted && error === startup.reason) throw error;
    unconfirmed();
    throw new PersonVmError('CLEANUP_INCOMPLETE', { cause: error });
  });
}

/** @internal Actual candidate calculation; deliberately not a package export.
 * Notification revisions wake readers, while accepted revisions interrupt idle. */
export function advanceIdleCandidate(
  previous: IdleCandidate | undefined,
  binding: PersonVmBinding,
  coverage: readonly PersonVmNativeIdleCoverage[],
  acceptedRevisions: readonly (string | undefined)[],
  row: Pick<VmRecord, 'holds' | 'lastActivityAt'> | null,
  mono: number,
): IdleCandidate | undefined {
  if (
    row?.holds.length ||
    coverage.some((value) => value.state === 'unknown' || !value.idleSince)
  )
    return undefined;
  const key = JSON.stringify([
    binding,
    coverage.map((value) => [
      value.cursor?.sourceId,
      value.state === 'unknown' ? null : value.idleSince,
    ]),
    acceptedRevisions,
    row?.lastActivityAt,
  ]);
  return !previous || previous.key !== key || mono < previous.mono
    ? { key, mono }
    : previous;
}

/** Instantiate through PersonVmService.createAdmissionHost: actual store owner
 * and private owned lifecycle callbacks, never public stop/start recursion. */
export class PersonVmAdmissionHost
  implements PersonVmAdmissionAuthorityPort, PersonVmAdmissionBoundary
{
  private readonly frames = new AsyncLocalStorage<Frame>();
  private readonly permits = new WeakMap<
    PersonVmAdmissionPermit,
    OwnedPermit
  >();
  // Local ownership survives an unknown close. A predecessor recovery
  // must never treat a current Host's permit as foreign.
  private readonly localPermitOwners = new Set<string>();
  private readonly stoppedEntryPermits = new Map<
    string,
    Set<PersonVmAdmissionPermit>
  >();
  // Exact local owners only. Retain releases after a failed DB acknowledgement
  // if we never dispatched the transfer or have already joined it.
  private readonly joinedPermitReleases = new Map<
    string,
    Map<
      string,
      {
        binding: PersonVmBinding;
        participant: PersonVmAdmissionParticipant;
        owner: string;
      }
    >
  >();
  // Only failed admit calls that never returned a handle/callback. Not TTL takeover.
  private readonly unacknowledged = new Set<string>();
  private readonly projection = randomUUID();
  private readonly windows = new Map<
    string,
    { revision: string; at: string; mono: number }
  >();
  private readonly idle = new Map<string, IdleCandidate>();
  private readonly idleMs: number;
  constructor(
    private readonly options: {
      shared: PostgresPersonVmAdmissionStore;
      watchEntry?: PostgresPersonVmAdmissionStore['listen'];
      store: PersonVmStore;
      authority: PersonVmAuthority;
      leaseTtlMs: number;
      /** Host-only platform configuration snapshot; does not grant reclamation. */
      idleMs?: number;
      now: () => Date;
      monotonic?: () => number;
      nativeActivity?: PersonVmNativeActivityPort;
      activityMaxAgeMs: number;
      prepareIdleStop?: PersonVmPrepareIdleStop;
      idleReconcileTimeoutMs?: number;
      completeIdleActivityRoster?(
        request: PersonVmIdleStopSource,
        signal: AbortSignal,
      ): Promise<void>;
      scheduledIdleAuthority?: PersonVmScheduledIdleAuthority;
      recoverIdleStop(
        binding: PersonVmBinding,
        assertAuthority: (signal: AbortSignal) => Promise<void>,
        signal: AbortSignal,
      ): Promise<boolean>;
      idleStopped(binding: PersonVmBinding): void | Promise<void>;
      withLaunchProfile?<T>(
        organizationId: string,
        signal: AbortSignal,
        work: () => Promise<T>,
      ): Promise<T>;
      startOwned(
        context: RequestContext,
        lease: VmLease,
        signal: AbortSignal,
      ): Promise<PersonVmBinding>;
      stopOwned(
        context: RequestContext,
        lease: VmLease,
        signal: AbortSignal,
      ): Promise<PersonVmView>;
      assertStopSafe(lease: VmLease, signal: AbortSignal): Promise<void>;
      joinStoppedEntry(
        lease: VmLease,
        signal: AbortSignal,
        assertNoOtherWork: () => Promise<void>,
        authorize?: (signal: AbortSignal) => Promise<void>,
      ): Promise<void>;
      stopIdleOwned(
        requestId: string,
        lease: VmLease,
        signal: AbortSignal,
        assertStopCurrent: (signal: AbortSignal) => Promise<void>,
        dispatch?: PersonVmIdleStopDispatch,
      ): Promise<PersonVmView>;
    },
  ) {
    this.idleMs =
      options.idleMs === undefined ? PERSON_VM_IDLE_MS : options.idleMs;
    if (!Number.isSafeInteger(this.idleMs) || this.idleMs <= 0)
      throw new PersonVmError('PROVIDER_FAILED');
  }
  private mono() {
    return (this.options.monotonic ?? (() => performance.now()))();
  }
  /** Bounded current owner, not another ownership registry. Revocation/PG loss
   * aborts it, but release waits for the real callback and control reads. */
  async trackOwner<T>(
    personId: string,
    signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
    unconfirmed?: () => void,
  ) {
    const abort = new AbortController();
    let checking = Promise.resolve();
    let closing = false;
    const verify = () => {
      if (closing) return;
      checking = checking
        .then(() => this.options.shared.assertNotRevoked(personId, signal))
        .catch((error) => {
          abort.abort(error);
        });
    };
    signal.throwIfAborted();
    const listener = await ownAdmissionListener(
      this.options.shared.listen(personId, verify, signal),
      unconfirmed,
      signal,
    );
    using currentLink = createLinkedAbortSignal([
      signal,
      abort.signal,
      listener.signal,
    ]);
    const current = currentLink.signal;
    try {
      verify();
      await checking;
      current.throwIfAborted();
      return await operation(current);
    } finally {
      closing = true;
      await checking;
      await ownAdmissionListener(listener.close(), unconfirmed);
    }
  }
  private async authorize(
    context: RequestContext,
    binding: PersonVmBinding,
    signal: AbortSignal,
    action: PersonVmAction = 'read',
  ) {
    signal.throwIfAborted();
    const identity = await this.options.authority.authorize(
      context,
      action,
      signal,
    );
    if (
      identity.personId !== binding.personId ||
      identity.organizationId !== binding.organizationId ||
      context.organizationId !== binding.organizationId ||
      context.actor.type !== 'user' ||
      context.actor.id !== binding.personId
    )
      throw new PersonVmError('AUTHORIZATION_DENIED');
  }
  private check(tx: AdmissionTransaction, binding: PersonVmBinding) {
    checkAdmissionBinding(tx, binding);
  }
  private exact(tx: AdmissionTransaction, lease: PersonVmAdmissionLease) {
    this.check(tx, lease.binding);
    const round = tx.state.round;
    if (
      !round ||
      tx.version !== lease.version ||
      !sameLease(round.lease, lease)
    )
      throw new PersonVmError('LEASE_LOST');
    return round;
  }
  async issue(
    context: RequestContext,
    binding: PersonVmBinding,
    signal: AbortSignal,
  ) {
    await this.authorize(context, binding, signal, 'stop');
    return this.options.store.withLease(
      binding.personId,
      { now: this.options.now, ttlMs: this.options.leaseTtlMs },
      async (owned) => {
        using currentLink = createLinkedAbortSignal([signal, owned.signal]);
        const current = currentLink.signal;
        const result = await this.options.shared.transaction(
          binding.personId,
          current,
          async (tx) => {
            this.check(tx, binding);
            if (tx.state.round && !released(tx.state.round))
              return tx.state.round.lease;
            if (
              tx.state.round &&
              !['none', 'confirmed'].includes(tx.state.round.stop)
            )
              throw new PersonVmError('CLEANUP_INCOMPLETE');
            if (tx.state.previous) tx.state.history.push(tx.state.previous);
            const references =
              await tx.sql`select distinct freeze_id from person_vm_admission_permits
            where person_id=${binding.personId} and disposition='deferred'`;
            tx.state.history = tx.state.history.filter((round) =>
              references.some((row) => row.freeze_id === round.lease.freezeId),
            );
            tx.state.previous = tx.state.round ?? tx.state.previous;
            const lease = {
              binding: Object.freeze({ ...binding }),
              freezeId: randomUUID(),
              version: randomUUID(),
            };
            tx.version = lease.version;
            tx.state.round = { lease, frozen: [], released: [], stop: 'none' };
            tx.touch();
            return lease;
          },
        );
        await owned.audit(owned.row!, {
          requestId: result.freezeId,
          action: 'admission.issue',
          result: 'succeeded',
        });
        return result;
      },
    );
  }
  async assertLease(lease: PersonVmAdmissionLease, signal: AbortSignal) {
    await this.options.shared.transaction(
      lease.binding.personId,
      signal,
      async (tx) => {
        this.exact(tx, lease);
      },
    );
  }
  async withLease<T>(
    lease: PersonVmAdmissionLease,
    operation: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ) {
    const active = this.frames.getStore();
    if (active?.active && active.personId === lease.binding.personId)
      throw new PersonVmError('LEASE_CONFLICT');
    return this.options.store.withLease(
      lease.binding.personId,
      { now: this.options.now, ttlMs: this.options.leaseTtlMs },
      async (owned) => {
        using currentLink = createLinkedAbortSignal([signal, owned.signal]);
        const current = currentLink.signal;
        await this.assertLease(lease, current);
        const frame = {
          personId: lease.binding.personId,
          lease: owned,
          active: true,
        };
        return await this.frames.run(frame, async () => {
          try {
            return await this.trackOwner(
              lease.binding.personId,
              current,
              operation,
            );
          } finally {
            frame.active = false;
          }
        });
      },
    );
  }
  private cursor(tx: AdmissionTransaction): PersonVmActivityCursor {
    return {
      sourceId: this.projection + ':' + tx.state.sourceId,
      revision: tx.revision,
    };
  }
  private async observation(
    tx: AdmissionTransaction,
    participant: PersonVmAdmissionParticipant,
  ): Promise<PersonVmAdmissionObservation> {
    const counts = await this.options.shared.counts(tx, participant);
    const cursor = this.cursor(tx);
    const key = tx.state.binding.personId + ':' + participant;
    const mono = this.mono();
    let window = this.windows.get(key);
    const idleRevision =
      tx.state.sourceId + ':' + tx.state[participant].idleRevision;
    if (!window || window.revision !== idleRevision || mono < window.mono) {
      window = {
        revision: idleRevision,
        at: this.options.now().toISOString(),
        mono,
      };
      this.windows.set(key, window);
    }
    const through = new Date(
      Date.parse(window.at) + mono - window.mono,
    ).toISOString();
    const round = tx.state.round;
    return {
      binding: rowBinding(tx.row),
      participant,
      observedAt: through,
      state: 'known',
      ...counts,
      frozen:
        round?.frozen.includes(participant) &&
        !round.released.includes(participant)
          ? round.lease
          : null,
      coverage: {
        state: 'continuous',
        cursor,
        from: window.at,
        through,
        idleSince: counts.active + counts.queued === 0 ? window.at : null,
      },
    };
  }
  participant(
    participant: PersonVmAdmissionParticipant,
  ): PersonVmAdmissionPort {
    return {
      participant,
      observe: (binding, signal) =>
        this.options.shared.transaction(
          binding.personId,
          signal,
          async (tx) => {
            this.check(tx, binding);
            return this.observation(tx, participant);
          },
        ),
      subscribe: (binding, signal) =>
        this.subscribe(binding, participant, signal),
      freeze: async (lease, signal) =>
        this.withLease(
          lease,
          async (current) => {
            const result = await this.options.shared.transaction(
              lease.binding.personId,
              current,
              async (tx) => {
                const round = this.exact(tx, lease);
                if (round.released.includes(participant))
                  throw new PersonVmError('LEASE_LOST');
                if (!round.frozen.includes(participant)) {
                  round.frozen.push(participant);
                  tx.touch(participant);
                }
                return this.observation(tx, participant);
              },
            );
            const owned = this.frames.getStore()!.lease;
            await owned.audit(owned.row!, {
              requestId: lease.freezeId,
              action: 'admission.freeze.' + participant,
              result: 'succeeded',
            });
            return result;
          },
          signal,
        ),
      assertFrozen: async (lease, signal) =>
        this.options.shared.transaction(
          lease.binding.personId,
          signal,
          async (tx) => {
            const round = this.exact(tx, lease);
            if (
              !round.frozen.includes(participant) ||
              round.released.includes(participant)
            )
              throw new PersonVmError('LEASE_LOST');
          },
        ),
      thaw: async (lease, signal) => {
        // Only an exact older release receipt proves already-released. No epoch exception.
        const old = await this.options.shared.transaction(
          lease.binding.personId,
          signal,
          async (tx) => {
            const round = tx.state.round ?? tx.state.previous;
            return (
              round &&
              sameLease(round.lease, lease) &&
              round.released.includes(participant)
            );
          },
        );
        if (old) return 'already-released';
        try {
          return await this.withLease(
            lease,
            async (current) => {
              const result = await this.options.shared.transaction(
                lease.binding.personId,
                current,
                async (tx) => {
                  const round = this.exact(tx, lease);
                  if (!['none', 'confirmed'].includes(round.stop))
                    throw new PersonVmError('CLEANUP_INCOMPLETE');
                  if (!round.released.includes(participant)) {
                    round.released.push(participant);
                    tx.touch(participant);
                  }
                  return 'released' as const;
                },
              );
              const owned = this.frames.getStore()!.lease;
              await owned.audit(owned.row!, {
                requestId: lease.freezeId,
                action: 'admission.release.' + participant,
                result: 'succeeded',
              });
              return result;
            },
            signal,
          );
        } catch (error) {
          if (error instanceof PersonVmError && error.code === 'LEASE_LOST')
            return 'superseded';
          throw error;
        }
      },
    };
  }
  private async subscribe(
    binding: PersonVmBinding,
    participant: PersonVmAdmissionParticipant,
    signal: AbortSignal,
    unconfirmed?: () => void,
  ): Promise<PersonVmAdmissionSubscription> {
    const closeSignal = new AbortController();
    const waits = new Set<Promise<void>>(),
      checks = new Set<Promise<void>>(),
      pulses = new Set<() => void>();
    const wake = () => {
      for (const pulse of [...pulses]) pulse();
    };
    signal.throwIfAborted();
    const listener = await ownAdmissionListener(
      this.options.shared.listen(binding.personId, wake, signal),
      unconfirmed,
      signal,
    );
    const initial = await this.participant(participant)
      .observe(binding, signal)
      .catch(async (error) => {
        await ownAdmissionListener(listener.close(), unconfirmed);
        throw error;
      });
    const initialCursor = initial.coverage.cursor;
    let closing: Promise<void> | undefined;
    return {
      wait: (after, waitSignal) => {
        const waiting = createLinkedAbortSignal([
          signal,
          waitSignal,
          closeSignal.signal,
          listener.signal,
        ]);
        const current = waiting.signal;
        const promise = new Promise<void>((resolve, reject) => {
          const clean = () => {
            pulses.delete(check);
            current.removeEventListener('abort', abort);
            waiting.dispose();
          };
          const abort = () => {
            clean();
            reject(current.reason);
          };
          let checking = false,
            again = false;
          const check = () => {
            if (checking) {
              again = true;
              return;
            }
            checking = true;
            const query = this.participant(participant)
              .observe(binding, current)
              .then(
                (value) => {
                  if (
                    !cursorEqual(after ?? initialCursor, value.coverage.cursor)
                  ) {
                    clean();
                    resolve();
                  }
                },
                (error) => {
                  clean();
                  reject(error);
                },
              )
              .finally(() => {
                checking = false;
                if (again) {
                  again = false;
                  if (pulses.has(check)) check();
                }
              });
            checks.add(query);
            void query.finally(() => checks.delete(query)).catch(() => {});
          };
          pulses.add(check);
          current.addEventListener('abort', abort, { once: true });
          if (current.aborted) abort();
          else check();
        });
        waits.add(promise);
        void promise.finally(() => waits.delete(promise)).catch(() => {});
        return promise;
      },
      close: () =>
        (closing ??= (async () => {
          closeSignal.abort(new PersonVmError('LEASE_LOST'));
          wake();
          await Promise.allSettled([...waits]);
          await Promise.allSettled([...checks]);
          await ownAdmissionListener(listener.close(), unconfirmed);
        })()),
    };
  }
  async admit(
    context: RequestContext,
    binding: PersonVmBinding,
    input: { participant: PersonVmAdmissionParticipant; operationId: string },
    signal: AbortSignal,
  ) {
    const preparation =
      input.participant === 'gateway'
        ? this.gatewayPreparation.getStore()
        : undefined;
    if (preparation) {
      preparation.request.throwIfAborted();
      if (
        !preparation.available ||
        preparation.context !== JSON.stringify(context) ||
        !sameBinding(preparation.binding, binding)
      )
        throw new PersonVmError('LEASE_CONFLICT');
      preparation.available = false;
    }
    const authorize = (bound: PersonVmBinding, active: AbortSignal) =>
      this.authorize(context, bound, active);
    await authorize(binding, signal);
    if (!['gateway', 'entry'].includes(input.participant) || !input.operationId)
      throw new PersonVmError('AUTHORIZATION_DENIED');
    if (preparation) {
      preparation.request.throwIfAborted();
      const owner = await this.openGatewayPermitOwner(binding, signal);
      let admitted: PersonVmAdmissionPermit | undefined;
      try {
        const permit = await this.admitBound(
          binding,
          input,
          signal,
          authorize,
          undefined,
          undefined,
          {
            owner,
            prepare: preparation.prepare,
            wake: preparation.wake,
            retain(permit) {
              admitted = permit;
            },
          },
        );
        admitted = permit;
        const owned = this.owned(permit);
        if (permit.disposition === 'deferred') {
          // Deferred demand still has its own wait, reauthorization and wake.
          await owner.close();
          owned.gateway = undefined;
        } else owner.follow(owned.source);
        return permit;
      } catch (error) {
        let failure = error;
        try {
          await owner.close();
        } catch (cleanup) {
          failure = new AggregateError(
            [error, cleanup],
            'gateway admission owner close failed',
          );
        }
        if (admitted) {
          this.owned(admitted).unsafe = 'unknown';
          await this.finish(admitted).catch(() => {});
          preparation.unconfirmedRegistration = {
            error: failure,
            permit: admitted,
          };
        }
        throw failure;
      }
    }
    if (input.participant !== 'entry')
      return this.admitBound(binding, input, signal, authorize);
    if (input.operationId === NATIVE_ROSTER_PREPARATION_OPERATION)
      throw new PersonVmError('AUTHORIZATION_DENIED');
    await this.recoverJoinedPermits(binding.personId, signal, true);
    return this.admitBound(
      binding,
      input,
      signal,
      authorize,
      (permitId, owner) =>
        this.retainJoinedPermitRelease(binding, permitId, 'entry', owner),
    );
  }

  takeUnconfirmedGatewayRegistration(error: unknown) {
    const scope = this.gatewayPreparation.getStore();
    if (!scope || scope.unconfirmedRegistration?.error !== error) return;
    const permit = scope.unconfirmedRegistration?.permit;
    scope.unconfirmedRegistration = undefined;
    return permit;
  }

  private readonly gatewayPreparation =
    new AsyncLocalStorage<GatewayPreparationScope>();
  private readonly gatewayBindingReads = new Map<string, GatewayBindingRead>();

  private async readGatewayBinding(
    binding: PersonVmBinding,
    source: string,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const key = JSON.stringify([
      binding.personId,
      binding.organizationId,
      binding.vmId,
      binding.instanceId,
      binding.leaseEpoch,
      source,
    ]);
    let read = this.gatewayBindingReads.get(key);
    if (!read || read.started || read.stop.signal.aborted) {
      const previous = read;
      const stop = new AbortController();
      const queued: GatewayBindingRead = {
        started: false,
        owners: 0,
        stop,
        // Callbacks for the same NOTIFY join before SQL starts. A later
        // invalidation needs a fresh read after the current one settles.
        result: Promise.resolve()
          .then(async () => {
            await previous?.result.catch(() => {});
            queued.started = true;
            stop.signal.throwIfAborted();
            return this.options.shared.readBinding(
              binding.personId,
              stop.signal,
            );
          })
          .finally(() => {
            if (this.gatewayBindingReads.get(key) === queued)
              this.gatewayBindingReads.delete(key);
          }),
      };
      read = queued;
      this.gatewayBindingReads.set(key, read);
    }
    read.owners++;
    let cancelled: Disposable | undefined;
    try {
      const observed = await Promise.race([
        read.result,
        new Promise<never>((_, reject) => {
          cancelled = addAbortListener(signal, () => reject(signal.reason));
        }),
      ]);
      signal.throwIfAborted();
      checkAdmissionBinding(observed, binding);
      if (!observed.current || observed.state.sourceId !== source)
        throw new PersonVmError('LEASE_LOST');
    } finally {
      cancelled?.[Symbol.dispose]();
      if (--read.owners === 0 && signal.aborted) {
        read.stop.abort(signal.reason);
        await read.result.catch(() => {});
      }
    }
  }

  /** The authenticated request owns the scope. Gateway snapshots its context. */
  withGatewayPreparation<T>(
    context: RequestContext,
    preparation: GatewayPreparation,
    work: () => Promise<T>,
  ): Promise<T> {
    preparation.request.throwIfAborted();
    if (this.gatewayPreparation.getStore())
      throw new PersonVmError('LEASE_CONFLICT');
    const scope: GatewayPreparationScope = {
      ...preparation,
      context: JSON.stringify(context),
      available: true,
    };
    return this.gatewayPreparation.run(scope, async () => {
      try {
        return await work();
      } finally {
        scope.available = false;
      }
    });
  }

  async prepareGatewayStream(
    permit: PersonVmAdmissionPermit,
    signal: AbortSignal,
  ) {
    const gateway = this.owned(permit).gateway;
    if (!gateway) return;
    const prepare = gateway.prepare;
    if (!prepare) throw new PersonVmError('LEASE_CONFLICT');
    gateway.prepare = undefined;
    signal.throwIfAborted();
    await prepare(signal);
    signal.throwIfAborted();
  }

  private async openGatewayPermitOwner(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<GatewayPermitOwner> {
    const failed = new AbortController();
    const closed = new AbortController();
    let source: string | undefined;
    let dirty = false;
    let closing: Promise<void> | undefined;
    let checking: Promise<void> | undefined;
    const check = () => {
      dirty = true;
      if (!source || checking || closing || failed.signal.aborted) return;
      checking = (async () => {
        while (dirty && !closing) {
          dirty = false;
          await this.readGatewayBinding(binding, source, reading);
        }
      })()
        .catch((error: unknown) => {
          if (!closing) failed.abort(error);
        })
        .finally(() => {
          checking = undefined;
          if (dirty) check();
        });
    };
    const listener = this.options.watchEntry
      ? await this.options.watchEntry(binding.personId, check, signal)
      : await this.options.shared.listen(binding.personId, check, signal);
    const active = createLinkedAbortSignal([
      signal,
      listener.signal,
      failed.signal,
    ]);
    // A clean listener join only cancels its probe. It must not revoke a
    // result returned by a queued callback that used the live permit signal.
    const reading = AbortSignal.any([active.signal, closed.signal]);
    return {
      signal: active.signal,
      follow(value) {
        source = value;
        if (dirty) check();
      },
      close() {
        return (closing ??= Promise.resolve().then(async () => {
          closed.abort(new PersonVmError('LEASE_LOST'));
          try {
            await checking;
            await listener.close();
          } finally {
            active.dispose();
          }
        }));
      },
    };
  }

  /** Trusted worker-only native roster preparation. Use the existing entry
   * permit so a stop cannot race the launch and the gateway stays admissible.
   * The callback owns its exact native child and reports unconfirmed cleanup. */
  async withActivityRosterEntry(
    binding: PersonVmBinding,
    authorize: (signal: AbortSignal) => Promise<void>,
    prepare: (signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
    idleBefore?: number,
  ) {
    const personId = binding.personId;
    await authorize(signal);
    await this.recoverJoinedPermits(personId, signal, true);
    const permit = await this.admitBound(
      binding,
      {
        participant: 'entry',
        operationId: NATIVE_ROSTER_PREPARATION_OPERATION,
      },
      signal,
      (_binding, active) => authorize(active),
      (permitId, owner) =>
        this.retainJoinedPermitRelease(binding, permitId, 'entry', owner),
      idleBefore,
    );
    let outcome: { error: unknown } | undefined;
    try {
      outcome = await this.activate(
        permit,
        async (active) => {
          try {
            await prepare(active);
            return undefined;
          } catch (error) {
            if (
              error instanceof PersonVmError &&
              error.code === 'CLEANUP_INCOMPLETE'
            )
              throw error;
            return { error };
          }
        },
        signal,
      );
    } catch (error) {
      outcome = { error };
    }
    try {
      await this.finish(permit);
    } catch (error) {
      if (!this.owned(permit).joined)
        throw new PersonVmError('CLEANUP_INCOMPLETE', {
          cause: new AggregateError(
            outcome ? [outcome.error, error] : [error],
            'Native roster preparation did not join',
          ),
        });
      throw error;
    }
    if (outcome) throw outcome.error;
  }

  /** Host-only lifetime for traffic already authenticated to the exact VM
   * proxy. It can never wake a VM or authorize an actor or managed route. */
  async withPublicEgress(
    binding: PersonVmBinding,
    signal: AbortSignal,
    transfer: (signal: AbortSignal) => Promise<void>,
  ) {
    const personId = binding.personId;
    await this.recoverJoinedPermits(personId, signal);
    const permit = await this.admitBound(
      binding,
      { participant: 'gateway', operationId: randomUUID() },
      signal,
      async (_bound, active) => active.throwIfAborted(),
      (permitId, owner) =>
        this.retainJoinedPermitRelease(binding, permitId, 'gateway', owner),
    );
    let failed: { error: unknown } | undefined;
    try {
      if (permit.disposition === 'deferred')
        throw new PersonVmError('RUNTIME_NOT_READY');
      await this.activate(permit, transfer, signal);
    } catch (error) {
      failed = { error };
    }
    try {
      await this.finish(permit);
    } catch (cleanup) {
      if (failed)
        throw new AggregateError(
          [failed.error, cleanup],
          'PUBLIC_EGRESS_CLEANUP_INCOMPLETE',
          {
            cause: failed.error,
          },
        );
      throw cleanup;
    }
    if (failed) throw failed.error;
  }

  private retainJoinedPermitRelease(
    binding: PersonVmBinding,
    permitId: string,
    participant: PersonVmAdmissionParticipant,
    owner: string,
  ) {
    const releases =
      this.joinedPermitReleases.get(binding.personId) ?? new Map();
    releases.set(permitId, {
      binding: Object.freeze({ ...binding }),
      participant,
      owner,
    });
    this.joinedPermitReleases.set(binding.personId, releases);
  }

  async recoverJoinedPermits(
    personId: string,
    signal: AbortSignal,
    bounded = false,
  ) {
    const releases = this.joinedPermitReleases.get(personId);
    if (!releases) return;
    for (const permitId of [...releases.keys()])
      await this.recoverJoinedRelease(personId, permitId, signal, bounded);
  }

  async recoverAllJoinedPermits(signal: AbortSignal) {
    const failures: unknown[] = [];
    for (const personId of [...this.joinedPermitReleases.keys()]) {
      signal.throwIfAborted();
      try {
        await this.recoverJoinedPermits(personId, signal, true);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length)
      throw new AggregateError(failures, 'Joined permit release unconfirmed');
  }

  private async recoverJoinedRelease(
    personId: string,
    permitId: string,
    signal: AbortSignal,
    bounded: boolean,
  ) {
    const releases = this.joinedPermitReleases.get(personId);
    const release = releases?.get(permitId);
    if (!releases || !release) return;
    const { binding, participant, owner } = release;
    await this.releasePermitRecord(
      binding,
      participant,
      permitId,
      owner,
      signal,
      bounded || participant === 'entry',
    );
    releases.delete(permitId);
    if (!releases.size && this.joinedPermitReleases.get(personId) === releases)
      this.joinedPermitReleases.delete(personId);
  }

  private async admitBound(
    binding: PersonVmBinding,
    input: { participant: PersonVmAdmissionParticipant; operationId: string },
    signal: AbortSignal,
    authorize: OwnedPermit['authorize'],
    retainUnknown?: (permitId: string, owner: string) => void,
    rosterIdleBefore?: number,
    gateway?: NonNullable<OwnedPermit['gateway']> & {
      wake?: GatewayPreparation['wake'];
      retain(permit: PersonVmAdmissionPermit): void;
    },
  ) {
    const owner = randomUUID(),
      permitId = randomUUID();
    const preparingRoster =
      input.participant === 'entry' &&
      input.operationId === NATIVE_ROSTER_PREPARATION_OPERATION;
    let inserting = false;
    let issued: PermitRegistration;
    let attempted: PermitRegistration | undefined;
    const keep = ({ disposition, source, freeze }: PermitRegistration) => {
      const controller = new AbortController();
      const cancel = () => controller.abort(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      const permit = Object.freeze({
        permitId,
        binding: Object.freeze({ ...binding }),
        participant: input.participant,
        disposition,
        signal: controller.signal,
      });
      this.permits.set(permit, {
        authorize,
        operationId: input.operationId,
        owner,
        source,
        freeze,
        controller,
        pending: new Set(),
        closing: false,
        activated: false,
        joined: false,
        rosterIdleBefore,
        gateway: gateway && { owner: gateway.owner, prepare: gateway.prepare },
        gatewayWake: gateway?.wake,
        detach: () => signal.removeEventListener('abort', cancel),
      });
      return permit;
    };
    try {
      using registration = gateway
        ? createLinkedAbortSignal([signal, gateway.owner.signal])
        : undefined;
      const active = registration?.signal ?? signal;
      issued = await this.options.shared.transaction(
        binding.personId,
        active,
        async (tx) => {
          this.check(tx, binding);
          if (preparingRoster)
            await this.assertRosterPreparationOpen(tx, rosterIdleBefore);
          const frozen =
            tx.state.round?.frozen.includes(input.participant) &&
            !released(tx.state.round);
          const freezeOwner = tx.state.round && !released(tx.state.round);
          if (
            !frozen &&
            (tx.row.phase !== 'running' || (tx.row.lease_owner && !freezeOwner))
          )
            throw new PersonVmError('RUNTIME_NOT_READY');
          const disposition = frozen ? 'deferred' : 'queued';
          const [previous] =
            await tx.sql`select * from person_vm_admission_permits where person_id=${binding.personId}
        and instance_id=${binding.instanceId} and lease_epoch=${binding.leaseEpoch}
        and participant=${input.participant} and operation_id=${input.operationId}`;
          if (previous) {
            if (!this.unacknowledged.has(String(previous.owner_ref)))
              throw new PersonVmError('LEASE_CONFLICT');
            await tx.sql`delete from person_vm_admission_permits where permit_id=${previous.permit_id}`;
          }
          const freeze = frozen ? tx.state.round!.lease : null;
          attempted = { disposition, source: tx.state.sourceId, freeze };
          inserting = true;
          this.localPermitOwners.add(owner);
          await tx.sql`insert into person_vm_admission_permits(permit_id,person_id,vm_id,organization_id,instance_id,
        lease_epoch,participant,operation_id,owner_ref,disposition,freeze_id,freeze_version) values(${permitId},${binding.personId},${binding.vmId},
        ${binding.organizationId},${binding.instanceId},${binding.leaseEpoch},${input.participant},${input.operationId},${owner},${disposition},${freeze?.freezeId ?? null},${freeze?.version ?? null})`;
          tx.touch(input.participant, disposition === 'queued');
          return attempted;
        },
        false,
        preparingRoster,
        gateway && (() => authorize(binding, active)),
        true,
      );
    } catch (error) {
      if (gateway && attempted) {
        // A managed COMMIT whose reply was lost can only be reconciled using
        // the original permit after the dispatcher has physically stopped.
        gateway.retain(keep(attempted));
      } else if (inserting) {
        if (retainUnknown) retainUnknown(permitId, owner);
        else {
          this.unacknowledged.add(owner);
          this.retainJoinedPermitRelease(
            binding,
            permitId,
            input.participant,
            owner,
          );
        }
      }
      throw error;
    }
    return keep(issued);
  }
  private async assertRosterPreparationOpen(
    tx: AdmissionTransaction,
    idleBefore?: number,
    ownPermit?: string,
  ) {
    if (tx.row.phase !== 'running')
      throw new PersonVmError('RUNTIME_NOT_READY');
    if (tx.row.lease_owner || (tx.state.round && !released(tx.state.round)))
      throw new PersonVmError('LEASE_CONFLICT');
    if (!Array.isArray(tx.row.holds) || tx.row.holds.length)
      throw new PersonVmError('VM_ACTIVE');
    if (idleBefore !== undefined) {
      const lastActivity = tx.row.last_activity_at;
      const lastActivityMs =
        lastActivity instanceof Date
          ? lastActivity.getTime()
          : typeof lastActivity === 'string'
            ? Date.parse(lastActivity)
            : NaN;
      if (!(lastActivityMs <= idleBefore)) throw new PersonVmError('VM_ACTIVE');
    }
    const [busy] = await tx.sql`select 1 from person_vm_admission_permits
      where person_id=${tx.state.binding.personId} and disposition<>'deferred'
        and permit_id is distinct from ${ownPermit ?? null}::uuid limit 1`;
    if (busy) throw new PersonVmError('VM_ACTIVE');
  }

  private owned(permit: PersonVmAdmissionPermit) {
    const owned = this.permits.get(permit);
    if (!owned) throw new PersonVmError('LEASE_LOST');
    return owned;
  }
  private run<T>(
    permit: PersonVmAdmissionPermit,
    active: boolean,
    operation: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    const owned = this.owned(permit);
    if (owned.closing || owned.activated || permit.disposition === 'deferred')
      return Promise.reject(new PersonVmError('LEASE_CONFLICT'));
    if (active) owned.activated = true;
    const preparingRoster =
      permit.participant === 'entry' &&
      owned.operationId === NATIVE_ROSTER_PREPARATION_OPERATION;
    const promise = Promise.resolve().then(async () => {
      using currentLink = createLinkedAbortSignal([signal, permit.signal]);
      const current = currentLink.signal;
      current.throwIfAborted();
      let checking = Promise.resolve();
      let closing = false;
      const verify = () => {
        if (closing) return;
        checking = checking
          .then(async () => {
            await this.options.shared.transaction(
              permit.binding.personId,
              current,
              async (tx) => {
                this.check(tx, permit.binding);
                if (tx.state.sourceId !== owned.source)
                  throw new PersonVmError('LEASE_LOST');
              },
              false,
              preparingRoster,
            );
          })
          .catch((error) => {
            owned.controller.abort(error);
          });
      };
      const personId = permit.binding.personId;
      const gateway = owned.gateway;
      const gatewayObserver =
        gateway?.owner ??
        (permit.participant === 'gateway'
          ? await this.openGatewayPermitOwner(permit.binding, current)
          : undefined);
      if (!gateway) gatewayObserver?.follow(owned.source);
      const listener =
        gatewayObserver ??
        (this.options.watchEntry
          ? await this.options.watchEntry(personId, verify, current)
          : await this.options.shared.listen(personId, verify, current));
      const lost = () => owned.controller.abort(listener.signal.reason);
      listener.signal.addEventListener('abort', lost, { once: true });
      if (listener.signal.aborted) lost();
      using operationSignalLink = createLinkedAbortSignal([
        current,
        listener.signal,
      ]);
      const operationSignal = operationSignalLink.signal;
      const closeListener = async () => {
        try {
          await listener.close();
        } catch (error) {
          owned.unsafe = 'unknown';
          throw error;
        }
      };
      let entered = false;
      let activationWritten = false;
      try {
        // Managed registration ran behind the already-live listener and
        // proved this exact binding under lock. Activation still reauthorizes
        // and must commit before the provider callback can enter.
        if (!gateway || active) {
          await owned.authorize(permit.binding, operationSignal);
          await this.options.shared.transaction(
            permit.binding.personId,
            operationSignal,
            async (tx) => {
              this.check(tx, permit.binding);
              if (tx.state.sourceId !== owned.source)
                throw new PersonVmError('LEASE_LOST');
              if (preparingRoster)
                await this.assertRosterPreparationOpen(
                  tx,
                  owned.rosterIdleBefore,
                  permit.permitId,
                );
              const [record] = await tx.sql`with accepted as (
              select permit_id, disposition from person_vm_admission_permits
              where permit_id=${permit.permitId} and owner_ref=${owned.owner}
                and disposition<>'deferred'
              for update
            ), activation as (
              update person_vm_admission_permits as stored
              set disposition='active' from accepted
              where stored.permit_id=accepted.permit_id and ${active}::boolean
                and accepted.disposition='queued'
              returning 1
            )
            select exists (select 1 from activation) as activated from accepted`;
              if (!record) throw new PersonVmError('LEASE_LOST');
              if (active && !record.activated)
                throw new PersonVmError('LEASE_CONFLICT');
              if (record.activated) {
                activationWritten = true;
                tx.touch(permit.participant, true);
              }
            },
            false,
            preparingRoster,
            gateway && (() => owned.authorize(permit.binding, operationSignal)),
            true,
          );
        }
        operationSignal.throwIfAborted();
        entered = true;
        return await operation(operationSignal);
      } catch (error) {
        if (gateway && activationWritten && !entered) owned.unsafe = 'unknown';
        // Rejection after entry is not proof that actual children joined.
        // Confirmed business failure/cancellation must fulfil a local outcome;
        // an outer catch (including another queued callback) cannot undo this.
        if (entered) {
          owned.unsafe =
            !owned.unsafe &&
            active &&
            permit.participant === 'entry' &&
            error instanceof NativeWebGuestLaunchUnacknowledged &&
            sameBinding(error.binding, permit.binding)
              ? 'entry-guest-launch'
              : 'unknown';
        }
        throw error;
      } finally {
        closing = true;
        listener.signal.removeEventListener('abort', lost);
        await checking;
        if (!gateway) await closeListener();
        if (active && owned.unsafe === 'entry-guest-launch')
          owned.entryLaunchListenerJoined = true;
      }
    });
    owned.pending.add(promise);
    void promise.finally(() => owned.pending.delete(promise)).catch(() => {});
    return promise;
  }
  async queued<T>(
    permit: PersonVmAdmissionPermit,
    operation: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ) {
    return this.run(permit, false, operation, signal);
  }
  async activate<T>(
    permit: PersonVmAdmissionPermit,
    operation: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ) {
    return this.run(permit, true, operation, signal);
  }
  finish(permit: PersonVmAdmissionPermit) {
    const owned = this.owned(permit);
    return (owned.finish ??= (async () => {
      const entry = permit.participant === 'entry';
      const report = (stage: string) => {
        if (entry)
          console.info('[person-vm.entry-retirement]', {
            permitId: permit.permitId,
            operationId: owned.operationId,
            leaseEpoch: permit.binding.leaseEpoch,
            stage,
          });
      };
      owned.closing = true;
      report('joining');
      owned.controller.abort(new PersonVmError('LEASE_LOST'));
      await Promise.allSettled([...owned.pending]);
      owned.detach();
      try {
        await owned.gateway?.owner.close();
      } catch (error) {
        owned.unsafe = 'unknown';
        throw new PersonVmError('CLEANUP_INCOMPLETE', { cause: error });
      }
      if (owned.unsafe) {
        if (
          owned.unsafe === 'entry-guest-launch' &&
          owned.entryLaunchListenerJoined &&
          !owned.pending.size
        ) {
          const personId = permit.binding.personId;
          const permits = this.stoppedEntryPermits.get(personId) ?? new Set();
          permits.add(permit);
          this.stoppedEntryPermits.set(personId, permits);
        }
        report('join_unknown');
        throw new PersonVmError('CLEANUP_INCOMPLETE');
      }
      owned.joined = true;
      report('releasing');
      try {
        await this.releasePermit(permit, owned, new AbortController().signal);
        report('released');
      } catch (error) {
        report('release_failed');
        // Only a confirmed join reaches this point. Idle/upgrade can
        // retry this exact deletion even if its commit ACK was lost.
        this.retainJoinedPermitRelease(
          permit.binding,
          permit.permitId,
          permit.participant,
          owned.owner,
        );
        if (!entry && owned.activated) {
          try {
            await this.recoverJoinedRelease(
              permit.binding.personId,
              permit.permitId,
              AbortSignal.timeout(2000),
              true,
            );
            return;
          } catch {
            // Maintenance keeps the original joined witness and tries again.
          }
        }
        if (entry && owned.operationId !== NATIVE_ROSTER_PREPARATION_OPERATION)
          throw new EntryPermitReleasePending(error);
        throw error;
      }
    })());
  }
  private async releasePermit(
    permit: PersonVmAdmissionPermit,
    owned: OwnedPermit,
    signal: AbortSignal,
  ) {
    return this.releasePermitRecord(
      permit.binding,
      permit.participant,
      permit.permitId,
      owned.owner,
      signal,
      permit.participant === 'entry',
    );
  }

  private async releasePermitRecord(
    binding: PersonVmBinding,
    participant: PersonVmAdmissionParticipant,
    permitId: string,
    owner: string,
    signal: AbortSignal,
    bounded = false,
  ) {
    try {
      await this.options.shared.transaction(
        binding.personId,
        signal,
        async (tx) => {
          const records =
            await tx.sql`delete from person_vm_admission_permits where permit_id=${permitId}
            and owner_ref=${owner} and person_id=${binding.personId} and participant=${participant}
            and organization_id=${binding.organizationId} and vm_id=${binding.vmId}
            and instance_id=${binding.instanceId} and lease_epoch=${binding.leaseEpoch}
            returning disposition`;
          if (records.length)
            tx.touch(participant, records[0]!.disposition !== 'deferred');
        },
        true, // Actual join may finish after an authorized VM tombstone; never admit there.
        bounded,
        () => delay(50, undefined, { signal }),
        {
          binding,
          permitId,
          participant,
          async confirmTombstone(sql) {
            const [present] =
              await sql`select 1 from person_vm_admission_permits
              where permit_id=${permitId} and owner_ref=${owner} and participant=${participant}
                and person_id=${binding.personId} and organization_id=${binding.organizationId}
                and vm_id=${binding.vmId} and instance_id=${binding.instanceId}
                and lease_epoch=${binding.leaseEpoch}`;
            if (present) throw new PersonVmError('CLEANUP_INCOMPLETE');
          },
        },
      );
    } catch (error) {
      // The permit has a VM foreign key. A confirmed missing parent also
      // resolves a lost delete acknowledgement after the VM was removed.
      if (!(error instanceof PersonVmError) || error.code !== 'NOT_FOUND')
        throw error;
      signal.throwIfAborted();
    }
    this.localPermitOwners.delete(owner);
    this.unacknowledged.delete(owner);
  }

  /** Caller holds the predecessor ingress fence. This nominates an exact
   * roster row for the lease claim. It releases nothing by itself. */
  async previousRosterPermit(binding: PersonVmBinding, signal: AbortSignal) {
    return this.options.shared.transaction(
      binding.personId,
      signal,
      async (tx) => {
        this.check(tx, binding);
        const [row] =
          await tx.sql`select permit_id, owner_ref, disposition from person_vm_admission_permits
          where person_id=${binding.personId} and vm_id=${binding.vmId}
            and organization_id=${binding.organizationId} and instance_id=${binding.instanceId}
            and lease_epoch=${binding.leaseEpoch} and participant='entry'
            and operation_id=${NATIVE_ROSTER_PREPARATION_OPERATION}`;
        if (!row) return undefined;
        if (
          row.disposition === 'deferred' ||
          this.localPermitOwners.has(String(row.owner_ref))
        )
          throw new PersonVmError('VM_ACTIVE');
        return String(row.permit_id);
      },
      false,
      true,
    );
  }

  /** The caller holds proof of the predecessor's exit, the ingress fence
   * and an exact native join or VM stop. Recheck custody and evidence on
   * the transaction that deletes each original permit and records its audit. */
  async recoverFencedPredecessorPermits(
    binding: PersonVmBinding,
    expected: {
      leaseOwner: string | null;
      egressReceipt: PersonVmEgressReceipt | null;
    },
    sql: postgres.TransactionSql,
    signal: AbortSignal,
    verifyAndRecord: (
      permits: readonly {
        permitId: string;
        owner: string;
        operationId: string;
        participant: PersonVmAdmissionParticipant;
        disposition: 'active' | 'queued';
      }[],
    ) => Promise<void>,
  ) {
    return this.options.shared.withLockedVm(
      sql,
      binding.personId,
      signal,
      async (tx) => {
        this.check(tx, binding);
        const { row, state } = tx;
        if (
          row.lease_owner !== expected.leaseOwner ||
          !isDeepStrictEqual(row.egress_receipt, expected.egressReceipt) ||
          (expected.leaseOwner
            ? row.phase !== 'running' && row.phase !== 'failed'
            : expected.egressReceipt
              ? row.phase !== 'running'
              : !row.stopped_at ||
                (row.phase !== 'stopped' && row.phase !== 'cold'))
        )
          throw new PersonVmError('LEASE_LOST');
        if (
          (state.round && !released(state.round)) ||
          !Array.isArray(row.holds) ||
          row.holds.length
        )
          throw new PersonVmError('VM_ACTIVE');
        const rows = await sql`select permit_id, owner_ref, operation_id,
          participant, disposition, vm_id, organization_id, instance_id, lease_epoch
          from person_vm_admission_permits where person_id=${binding.personId}
          order by permit_id`;
        const permits = rows.map((permit) => {
          const { participant, disposition } = permit;
          if (
            permit.vm_id !== binding.vmId ||
            permit.organization_id !== binding.organizationId ||
            permit.instance_id !== binding.instanceId ||
            Number(permit.lease_epoch) !== binding.leaseEpoch ||
            this.localPermitOwners.has(permit.owner_ref) ||
            (participant !== 'entry' && participant !== 'gateway') ||
            (disposition !== 'active' && disposition !== 'queued')
          )
            throw new PersonVmError('VM_ACTIVE');
          return {
            permitId: String(permit.permit_id),
            owner: String(permit.owner_ref),
            operationId: String(permit.operation_id),
            participant,
            disposition,
          };
        });
        await verifyAndRecord(permits);
        signal.throwIfAborted();
        if (!permits.length) return;
        const removed = await sql`delete from person_vm_admission_permits permit
          using jsonb_to_recordset(${sql.json(permits)}) as expected(
            "permitId" uuid, owner uuid, "operationId" text, participant text, disposition text)
          where permit.permit_id=expected."permitId" and permit.owner_ref=expected.owner
            and permit.operation_id=expected."operationId" and permit.participant=expected.participant
            and permit.disposition=expected.disposition and permit.person_id=${binding.personId}
            and permit.vm_id=${binding.vmId} and permit.organization_id=${binding.organizationId}
            and permit.instance_id=${binding.instanceId} and permit.lease_epoch=${binding.leaseEpoch}
            and (${expected.leaseOwner === null} or exists (
              select 1 from person_virtual_machines vm where vm.person_id=permit.person_id
                and vm.lease_owner=${expected.leaseOwner}::uuid and vm.lease_expires_at>clock_timestamp()
            ))
          returning permit.participant`;
        if (removed.length !== permits.length)
          throw new PersonVmError('LEASE_LOST');
        for (const participant of new Set(
          permits.map((permit) => permit.participant),
        ))
          tx.touch(participant, true);
      },
    );
  }

  /** Caller holds the physical lease and the prior Worker's ingress fence,
   * and has read the exact native instance as stopped or absent. Deletion
   * additionally requires the native stop operation to have joined. */
  async reconcilePreviousStoppedEntries(
    lease: VmLease,
    binding: PersonVmBinding,
    signal: AbortSignal,
    nativeJoined: boolean,
  ) {
    const token = lease.ownerToken;
    if (!token) throw new PersonVmError('LEASE_LOST');
    const guard = () => lease.assertPhysicalOwner?.() ?? lease.guard();
    await guard();
    const permits = await this.options.shared.transaction(
      binding.personId,
      signal,
      async (tx) => {
        this.check(tx, binding);
        if (tx.row.lease_owner !== token) throw new PersonVmError('LEASE_LOST');
        if (tx.state.round && !released(tx.state.round))
          throw new PersonVmError('LEASE_CONFLICT');
        const blocking =
          await tx.sql`select permit_id, owner_ref, participant, vm_id,
          organization_id, instance_id, lease_epoch, disposition
          from person_vm_admission_permits where person_id=${binding.personId}`;
        if (
          blocking.some(
            (row) =>
              row.participant !== 'entry' ||
              row.disposition === 'deferred' ||
              row.vm_id !== binding.vmId ||
              row.organization_id !== binding.organizationId ||
              row.instance_id !== binding.instanceId ||
              Number(row.lease_epoch) !== binding.leaseEpoch ||
              this.localPermitOwners.has(String(row.owner_ref)),
          )
        )
          throw new PersonVmError('VM_ACTIVE');
        if (!nativeJoined || !blocking.length) return [];
        const removed = await tx.sql`delete from person_vm_admission_permits
          where person_id=${binding.personId} and participant='entry'
            and vm_id=${binding.vmId} and organization_id=${binding.organizationId}
            and instance_id=${binding.instanceId} and lease_epoch=${binding.leaseEpoch}
            and disposition in ('active','queued')
            and permit_id=any(${blocking.map((row) => String(row.permit_id))}::uuid[])
          returning permit_id`;
        if (removed.length !== blocking.length)
          throw new PersonVmError('LEASE_LOST');
        tx.touch('entry', true);
        return removed;
      },
      true,
      true,
    );
    if (permits.length)
      console.info('[person-vm.entry-retirement]', {
        stage: 'stopped_predecessor_released',
        vmId: binding.vmId,
        leaseEpoch: binding.leaseEpoch,
        permitIds: permits.map(({ permit_id }) => permit_id),
      });
  }

  isPermitJoined(permit: PersonVmAdmissionPermit) {
    const owned = this.owned(permit);
    return owned.joined && !owned.unsafe;
  }

  /** Explicit retry after same-process actual join but a lost finish write.
   * A foreign handle/host cannot use this proof; MET274 must fence its owner. */
  async recoverPermit(permit: PersonVmAdmissionPermit, signal: AbortSignal) {
    const owned = this.owned(permit);
    if (owned.finish) await owned.finish.catch(() => {});
    if (!owned.joined || owned.unsafe)
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    await this.releasePermit(permit, owned, signal);
  }
  hasStoppedEntryRecovery(binding: PersonVmBinding) {
    return [...(this.stoppedEntryPermits.get(binding.personId) ?? [])].some(
      (permit) => sameBinding(binding, permit.binding),
    );
  }
  stoppedEntryLaunchJoined(binding: PersonVmBinding) {
    const entries = [
      ...(this.stoppedEntryPermits.get(binding.personId) ?? []),
    ].filter((permit) => sameBinding(binding, permit.binding));
    return (
      entries.length > 0 &&
      entries.every((permit) => this.owned(permit).entryLaunchNativeJoined)
    );
  }
  hasStoppedRosterRecovery(personId: string) {
    return [...(this.stoppedEntryPermits.get(personId) ?? [])].some(
      (permit) =>
        this.owned(permit).operationId === NATIVE_ROSTER_PREPARATION_OPERATION,
    );
  }
  stoppedRosterRecoveryPermit(binding: PersonVmBinding) {
    return [...(this.stoppedEntryPermits.get(binding.personId) ?? [])].find(
      (permit) =>
        sameBinding(permit.binding, binding) &&
        this.owned(permit).operationId === NATIVE_ROSTER_PREPARATION_OPERATION,
    )?.permitId;
  }
  forgetStoppedEntryRecovery(binding: PersonVmBinding) {
    const permits = this.stoppedEntryPermits.get(binding.personId);
    if (!permits) return;
    for (const permit of permits)
      if (sameBinding(permit.binding, binding)) permits.delete(permit);
    if (!permits.size) this.stoppedEntryPermits.delete(binding.personId);
  }
  /** Runs under the existing physical lease with this Host's original handles.
   * Generic unsafe entry callbacks and handles from another process stay put. */
  async recoverStoppedEntryPermits(
    lease: VmLease,
    signal: AbortSignal,
    expected?: PersonVmBinding,
    authorize?: (signal: AbortSignal) => Promise<void>,
  ) {
    if (!lease.row?.instanceId) return false;
    const binding = bindingOf(lease.row);
    if (expected && !sameBinding(expected, binding))
      throw new PersonVmError('LEASE_LOST');
    if (!this.hasStoppedEntryRecovery(binding)) return false;
    const token = lease.ownerToken;
    if (!token) throw new PersonVmError('LEASE_LOST');
    using activeLink = createLinkedAbortSignal([signal, lease.signal]);
    const active = activeLink.signal;
    const guard = () => lease.assertPhysicalOwner?.() ?? lease.guard();
    const permits = [...this.stoppedEntryPermits.get(binding.personId)!].filter(
      (permit) => sameBinding(permit.binding, binding),
    );
    await guard();
    const assertNoOtherWork = () =>
      this.options.shared.transaction(
        binding.personId,
        active,
        async (tx) => {
          if (
            tx.row.lease_owner !== token ||
            !sameBinding(rowBinding(tx.row), binding)
          )
            throw new PersonVmError('LEASE_LOST');
          const round = tx.state.round;
          if (
            round &&
            !released(round) &&
            (!round.frozen.includes('entry') ||
              !round.frozen.includes('gateway'))
          )
            throw new PersonVmError('LEASE_CONFLICT');
          const [busy] = await tx.sql`select 1 from person_vm_admission_permits
          where person_id=${binding.personId} and disposition<>'deferred'
            and not (permit_id=any(${permits.map(({ permitId }) => permitId)}::uuid[]))
          limit 1`;
          if (busy) throw new PersonVmError('VM_ACTIVE');
        },
        true,
        true,
      );
    if (this.stoppedEntryLaunchJoined(binding)) {
      await assertNoOtherWork();
    } else {
      try {
        await this.options.joinStoppedEntry(
          lease,
          active,
          assertNoOtherWork,
          authorize,
        );
      } catch (error) {
        if (error instanceof PersonVmError && error.code === 'ACTIVITY_UNKNOWN')
          return false;
        throw error;
      }
      for (const permit of permits)
        this.owned(permit).entryLaunchNativeJoined = true;
    }
    await guard();
    for (const permit of permits) {
      const owned = this.owned(permit);
      if (
        !owned.finish ||
        !owned.closing ||
        owned.unsafe !== 'entry-guest-launch'
      )
        throw new PersonVmError('CLEANUP_INCOMPLETE');
      await owned.finish.catch(() => {});
      if (owned.pending.size) throw new PersonVmError('CLEANUP_INCOMPLETE');
      await this.options.shared.transaction(
        binding.personId,
        active,
        async (tx) => {
          if (
            tx.row.lease_owner !== token ||
            !sameBinding(rowBinding(tx.row), binding) ||
            tx.state.sourceId !== owned.source
          )
            throw new PersonVmError('LEASE_LOST');
          const removed = await tx.sql`delete from person_vm_admission_permits
          where permit_id=${permit.permitId} and owner_ref=${owned.owner} and operation_id=${owned.operationId}
          and person_id=${binding.personId} and vm_id=${binding.vmId} and organization_id=${binding.organizationId}
          and instance_id=${binding.instanceId} and lease_epoch=${binding.leaseEpoch}
          and participant='entry' and disposition='active' returning permit_id`;
          if (removed.length) tx.touch('entry', true);
        },
        true,
        owned.operationId === NATIVE_ROSTER_PREPARATION_OPERATION,
      );
      this.localPermitOwners.delete(owned.owner);
    }
    // Keep the original local witness until the lifecycle actually publishes
    // a stopped row or a new generation. Other permits may still block stop.
    return true;
  }
  /** Process-local recovery after the owning Gateway callbacks and its exact
   * dispatcher are stopped. Only that Gateway's original handle can settle. */
  async recoverStoppedGatewayPermit(
    permit: PersonVmAdmissionPermit,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const owned = this.owned(permit);
    if (permit.participant !== 'gateway' || !owned.finish || !owned.closing)
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    await owned.finish.catch(() => {});
    if (owned.pending.size) throw new PersonVmError('CLEANUP_INCOMPLETE');
    await this.releasePermit(permit, owned, signal);
  }
  async waitUntilReady(
    context: RequestContext,
    permit: PersonVmAdmissionPermit,
    signal: AbortSignal,
  ) {
    const owned = this.owned(permit);
    if (owned.closing || permit.disposition !== 'deferred')
      throw new PersonVmError('LEASE_CONFLICT');
    const promise = (async () => {
      using currentLink = createLinkedAbortSignal([signal, permit.signal]);
      const current = currentLink.signal;
      const unconfirmed = () => {
        owned.unsafe = 'unknown';
      };
      const wake = () => {
        const resume = (authorized: RequestContext) =>
          this.wakeCurrent(
            authorized,
            permit.binding,
            current,
            owned.freeze!,
            unconfirmed,
          );
        return owned.gatewayWake
          ? owned.gatewayWake(current, resume)
          : resume(context);
      };
      const oldReleased = () =>
        this.options.shared.transaction(
          permit.binding.personId,
          current,
          async (tx) => {
            const round = [
              tx.state.round,
              tx.state.previous,
              ...tx.state.history,
            ].find(
              (value) =>
                value && owned.freeze && sameLease(value.lease, owned.freeze),
            );
            return {
              released: !tx.state.revoked && Boolean(round && released(round)),
              cursor: this.cursor(tx),
            };
          },
        );
      let subscription: PersonVmAdmissionSubscription;
      try {
        subscription = await this.subscribe(
          permit.binding,
          permit.participant,
          current,
          unconfirmed,
        );
      } catch (error) {
        if (
          error instanceof PersonVmError &&
          error.code === 'LEASE_LOST' &&
          (await oldReleased()).released
        )
          return await wake();
        throw error;
      }
      try {
        for (;;) {
          await this.authorize(context, permit.binding, current);
          const barrier = await oldReleased();
          if (barrier.released) return await wake();
          try {
            // Predicate and watermark come from ONE locked snapshot. A peer
            // ACK between this read and wait remains visible in the PG revision.
            await subscription.wait(barrier.cursor, current);
          } catch (error) {
            // Another deferred waiter may already have completed the one wake.
            // Only authoritative old-round release can resolve this to ready.
            if (
              error instanceof PersonVmError &&
              error.code === 'LEASE_LOST' &&
              (await oldReleased()).released
            )
              return await wake();
            throw error;
          }
        }
      } finally {
        await subscription.close();
      }
    })();
    owned.pending.add(promise);
    void promise.finally(() => owned.pending.delete(promise)).catch(() => {});
    return promise;
  }
  async wake(
    context: RequestContext,
    previousBinding: PersonVmBinding,
    signal: AbortSignal,
  ) {
    return this.wakeCurrent(context, previousBinding, signal);
  }
  private wakeBarrier(
    tx: AdmissionTransaction,
    previousBinding: PersonVmBinding,
    receipt?: PersonVmAdmissionLease,
  ) {
    if (tx.state.revoked) throw new PersonVmError('AUTHORIZATION_DENIED');
    const currentBinding = rowBinding(tx.row);
    if (
      currentBinding.organizationId !== previousBinding.organizationId ||
      currentBinding.vmId !== previousBinding.vmId
    )
      throw new PersonVmError('ORGANIZATION_CONFLICT');
    const old = [tx.state.round, tx.state.previous, ...tx.state.history].find(
      (round) =>
        round &&
        (receipt
          ? sameLease(round.lease, receipt)
          : sameBinding(round.lease.binding, previousBinding)),
    );
    if (!old) throw new PersonVmError('LEASE_LOST');
    const current = tx.state.round;
    for (const round of [old, current])
      if (round && !round.demand) {
        round.demand = true;
        tx.touch();
      }
    // Old receipt proves only its own release. A later generation's gate is
    // independently closed until its exact dual release and known stop result.
    return [old, current].every(
      (round) =>
        !round ||
        (released(round) && ['none', 'confirmed'].includes(round.stop)),
    );
  }
  private async wakeCurrent(
    context: RequestContext,
    previousBinding: PersonVmBinding,
    signal: AbortSignal,
    receipt?: PersonVmAdmissionLease,
    unconfirmed?: () => void,
  ) {
    await this.authorize(context, previousBinding, signal, 'start');
    let sequence = 0;
    const pulses = new Set<() => void>();
    const listener = await ownAdmissionListener(
      this.options.shared.listen(
        previousBinding.personId,
        () => {
          sequence += 1;
          for (const pulse of [...pulses]) pulse();
        },
        signal,
      ),
      unconfirmed,
      signal,
    );
    using currentLink = createLinkedAbortSignal([signal, listener.signal]);
    const current = currentLink.signal;
    const wait = (after: number) =>
      new Promise<void>((resolve, reject) => {
        const clean = () => {
          pulses.delete(check);
          current.removeEventListener('abort', abort);
        };
        const check = () => {
          if (sequence !== after) {
            clean();
            resolve();
          }
        };
        const abort = () => {
          clean();
          reject(current.reason);
        };
        pulses.add(check);
        current.addEventListener('abort', abort, { once: true });
        if (current.aborted) abort();
        else check();
      });
    try {
      for (;;) {
        const after = sequence;
        const barrier = await this.options.shared.transaction(
          previousBinding.personId,
          current,
          async (tx) => this.wakeBarrier(tx, previousBinding, receipt),
        );
        if (!barrier) {
          await wait(after);
          continue;
        }
        try {
          const start = () =>
            this.options.store.withLease(
              previousBinding.personId,
              { now: this.options.now, ttlMs: this.options.leaseTtlMs },
              async (owned) => {
                using operationSignalLink = createLinkedAbortSignal([
                  current,
                  owned.signal,
                ]);
                const operationSignal = operationSignalLink.signal;
                await this.authorize(
                  context,
                  previousBinding,
                  operationSignal,
                  'start',
                );
                await this.options.shared.transaction(
                  previousBinding.personId,
                  operationSignal,
                  async (tx) => {
                    if (!this.wakeBarrier(tx, previousBinding, receipt))
                      throw new PersonVmError('LEASE_CONFLICT');
                  },
                );
                return await this.trackOwner(
                  previousBinding.personId,
                  operationSignal,
                  (ownedSignal) =>
                    this.options.startOwned(context, owned, ownedSignal),
                  unconfirmed,
                );
              },
            );
          return await (this.options.withLaunchProfile
            ? this.options.withLaunchProfile(
                context.organizationId,
                current,
                start,
              )
            : start());
        } catch (error) {
          if (
            !(error instanceof PersonVmError) ||
            error.code !== 'LEASE_CONFLICT'
          )
            throw error;
          await wait(after); // A concurrent physical owner must truly settle first.
        }
      }
    } finally {
      await ownAdmissionListener(listener.close(), unconfirmed);
    }
  }
  /** No native admission barrier is invented here. The real lifecycle callback
   * permits cleanup of an already-stopped VM; running remains ACTIVITY_UNKNOWN. */
  async stopFrozen(
    context: RequestContext,
    lease: PersonVmAdmissionLease,
    signal: AbortSignal,
  ) {
    await this.authorize(context, lease.binding, signal, 'stop');
    return this.withLease(
      lease,
      async (current) => {
        const owned = this.frames.getStore()!.lease;
        await this.options.assertStopSafe(owned, current);
        await this.recoverStoppedEntryPermits(owned, current, lease.binding);
        await this.options.shared.transaction(
          lease.binding.personId,
          current,
          async (tx) => {
            const round = await this.stopFacts(tx, lease, false);
            round.stop = 'pending';
            tx.touch();
          },
        );
        try {
          const result = await this.options.stopOwned(context, owned, current);
          await this.options.shared.transaction(
            lease.binding.personId,
            current,
            async (tx) => {
              this.exact(tx, lease).stop = 'confirmed';
              tx.touch();
            },
          );
          return result;
        } catch (error) {
          await this.options.shared
            .transaction(
              lease.binding.personId,
              new AbortController().signal,
              async (tx) => {
                this.exact(tx, lease).stop = 'unknown';
                tx.touch();
              },
            )
            .catch(() => {}); // durable pending is equally closed after DB loss
          throw error;
        }
      },
      signal,
    );
  }
  private async stopFacts(
    tx: AdmissionTransaction,
    lease: PersonVmAdmissionLease,
    recovery: boolean,
  ) {
    const round = this.exact(tx, lease);
    if (recovery && !['pending', 'unknown'].includes(round.stop))
      throw new PersonVmError('LEASE_CONFLICT');
    for (const participant of ['gateway', 'entry'] as const) {
      if (
        !round.frozen.includes(participant) ||
        round.released.includes(participant)
      )
        throw new PersonVmError('LEASE_LOST');
      const counts = await this.options.shared.counts(tx, participant);
      if (counts.active + counts.queued) throw new PersonVmError('VM_ACTIVE');
    }
    if ((tx.row.holds as unknown[]).length)
      throw new PersonVmError('VM_ACTIVE');
    return round;
  }
  /** Explicit existing-store recovery. Consumes only that store's joined proof
   * or MET274's real fence, then claims a NEW recovery owner before providers. */
  async recoverStop(
    context: RequestContext,
    lease: PersonVmAdmissionLease,
    signal: AbortSignal,
  ) {
    await this.authorize(context, lease.binding, signal, 'stop');
    return this.options.store.recover(
      lease.binding.personId,
      { now: this.options.now, ttlMs: this.options.leaseTtlMs, signal },
      async (owned) => {
        using currentLink = createLinkedAbortSignal([signal, owned.signal]);
        const current = currentLink.signal;
        return await this.trackOwner(
          lease.binding.personId,
          current,
          async (ownedSignal) => {
            await this.options.shared.transaction(
              lease.binding.personId,
              ownedSignal,
              async (tx) => {
                await this.stopFacts(tx, lease, true);
              },
            );
            await this.options.assertStopSafe(owned, ownedSignal);
            const result = await this.options.stopOwned(
              context,
              owned,
              ownedSignal,
            );
            await this.options.shared.transaction(
              lease.binding.personId,
              ownedSignal,
              async (tx) => {
                this.exact(tx, lease).stop = 'confirmed';
                tx.touch();
              },
            );
            return result;
          },
        );
      },
    );
  }
  private async readIdleCandidate(
    binding: PersonVmBinding,
    row: VmRecord | null,
    previous: IdleCandidate | undefined,
    signal: AbortSignal,
    purpose: 'inspection' | 'stop-guard',
    onSample?: (cursor: PersonVmActivityCursor) => void,
  ) {
    if (
      !this.options.nativeActivity ||
      row?.phase !== 'running' ||
      !sameBinding(bindingOf(row), binding)
    )
      return undefined;
    await this.recoverJoinedPermits(binding.personId, signal);
    const observations = await this.options.shared.transaction(
      binding.personId,
      signal,
      async (tx) => {
        this.check(tx, binding);
        if (tx.state.round && !released(tx.state.round)) return undefined;
        return [
          await this.observation(tx, 'gateway'),
          await this.observation(tx, 'entry'),
          [tx.state.gateway.idleRevision, tx.state.entry.idleRevision],
        ] as const;
      },
    );
    if (!observations) return undefined;
    const [g, e, accepted] = observations;
    const native = await this.options.nativeActivity.observe(
      binding,
      signal,
      purpose,
    );
    const now = this.options.now().getTime();
    const age = now - Date.parse(native.activity.observedAt);
    const coverage = native.coverage;
    const through =
      coverage.state === 'unknown' ? NaN : Date.parse(coverage.through);
    if (
      g.state !== 'known' ||
      e.state !== 'known' ||
      g.active + g.queued + e.active + e.queued ||
      !sameBinding(native.activity.binding, binding) ||
      native.activity.state !== 'known' ||
      coverage.state === 'unknown' ||
      (coverage.state === 'sampled' &&
        !this.options.nativeActivity.assertSampleCurrent) ||
      !coverage.idleSince ||
      !(Date.parse(coverage.from) <= Date.parse(coverage.idleSince)) ||
      !(Date.parse(coverage.idleSince) <= through) ||
      through > now ||
      now - through > this.options.activityMaxAgeMs ||
      !coverage.cursor.sourceId ||
      !coverage.cursor.revision ||
      !Number.isFinite(age) ||
      age < 0 ||
      age > this.options.activityMaxAgeMs ||
      native.activeScheduleDeliveries !== 0 ||
      ![
        native.activity.activeTurns,
        native.activity.activeJobs,
        native.activity.activeSubtasks,
        native.activity.pendingApprovals,
      ].every((count) => count === 0)
    )
      return undefined;
    const candidate = advanceIdleCandidate(
      previous,
      binding,
      [g.coverage, e.coverage, native.coverage],
      [...accepted, native.coverage.cursor?.revision],
      row,
      this.mono(),
    );
    if (candidate && coverage.state === 'sampled') onSample?.(coverage.cursor);
    return candidate;
  }
  async reconcileIdle(
    context: RequestContext,
    binding: PersonVmBinding,
    signal: AbortSignal,
  ) {
    RequestContextSchema.parse(context);
    return this.reconcileOwnedIdle(
      { binding, context },
      (active) => this.authorize(context, binding, active),
      signal,
    );
  }

  async reconcileScheduledIdle(
    binding: PersonVmBinding,
    scheduledRoster: PersonVmWebRoster,
    signal: AbortSignal,
  ) {
    const authority = this.options.scheduledIdleAuthority;
    if (!authority || !this.options.prepareIdleStop)
      throw new PersonVmError('AUTHORIZATION_DENIED');
    const requestId = randomUUID();
    const assertOwned = async (active: AbortSignal) => {
      active.throwIfAborted();
      authority.assertOwned(binding, scheduledRoster);
    };
    await assertOwned(signal);
    return this.reconcileOwnedIdle(
      { binding, requestId, scheduledRoster },
      async (active) => {
        await assertOwned(active);
        await authority.assertCurrent(binding, scheduledRoster, active);
        await assertOwned(active);
      },
      signal,
      {
        assertOwned,
        dispatch: (active, stop) =>
          authority.dispatch(binding, scheduledRoster, requestId, active, stop),
      },
    );
  }

  private async reconcileOwnedIdle(
    request: PersonVmIdleStopSource,
    assertAuthority: (signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
    scheduled?: {
      assertOwned(signal: AbortSignal): Promise<void>;
      dispatch: PersonVmIdleStopDispatch;
    },
  ) {
    const { binding } = request;
    const requestId =
      'context' in request ? request.context.requestId : request.requestId;
    // Only an exact joined native receipt enters this path; it closes
    // existing resources without granting a new stop after revocation.
    if (
      scheduled &&
      (await this.options.recoverIdleStop(
        binding,
        scheduled.assertOwned,
        signal,
      ))
    ) {
      this.idle.delete(binding.personId);
      return;
    }
    try {
      await assertAuthority(signal);
      signal.throwIfAborted();
    } catch (error) {
      if ('scheduledRoster' in request) this.idle.delete(binding.personId);
      throw error;
    }
    if (
      !scheduled &&
      this.options.prepareIdleStop &&
      (await this.options.recoverIdleStop(binding, assertAuthority, signal))
    ) {
      this.idle.delete(binding.personId);
      return;
    }
    try {
      if (this.options.completeIdleActivityRoster) {
        await this.recoverJoinedPermits(binding.personId, signal, true);
        await this.options.completeIdleActivityRoster(request, signal);
      }
    } catch (error) {
      this.idle.delete(binding.personId);
      throw error;
    }
    // Native owner startup may use its own budget before inspection. Once
    // sampling begins, preserve the existing stop and wake lead budget.
    const timeoutMs = this.options.idleReconcileTimeoutMs;
    using idleDeadline =
      timeoutMs !== undefined
        ? createLinkedAbortSignal([signal], { timeoutMs })
        : undefined;
    signal = idleDeadline?.signal ?? signal;
    let candidate: IdleCandidate | undefined;
    try {
      candidate = await this.readIdleCandidate(
        binding,
        await this.options.store.read(binding.personId, signal),
        this.idle.get(binding.personId),
        signal,
        'inspection',
      );
    } catch (error) {
      this.idle.delete(binding.personId);
      throw error;
    }
    if (!candidate) {
      this.idle.delete(binding.personId);
      return;
    }
    this.idle.set(binding.personId, candidate);
    const prepare = this.options.prepareIdleStop;
    if (!prepare || this.mono() - candidate.mono < this.idleMs) return;
    const stopped = await this.options.store
      .withLease(
        binding.personId,
        { now: this.options.now, ttlMs: this.options.leaseTtlMs },
        async (owned) => {
          using currentLink = createLinkedAbortSignal([signal, owned.signal]);
          const current = currentLink.signal;
          return await this.trackOwner(
            binding.personId,
            current,
            async (active) => {
              let sample: PersonVmActivityCursor | undefined;
              const checkIdle = async (checking: AbortSignal) => {
                await owned.guard();
                const latest = await this.readIdleCandidate(
                  binding,
                  owned.row,
                  candidate,
                  checking,
                  'stop-guard',
                  (cursor) => {
                    sample = cursor;
                  },
                );
                if (
                  latest !== candidate ||
                  this.mono() - latest.mono < this.idleMs
                )
                  throw new PersonVmError('ACTIVITY_UNKNOWN');
                await assertAuthority(checking);
                checking.throwIfAborted();
              };
              let pendingCheck: Promise<void> | undefined;
              const assertStopCurrent = async (probe: AbortSignal) => {
                using checkingLink = createLinkedAbortSignal([active, probe]);
                const checking = checkingLink.signal;
                checking.throwIfAborted();
                // Schedule capture reads employee catalogs in parallel, all
                // under this exact physical lease and with the same authority.
                // Share only in-flight checks. Each later round reads live again.
                pendingCheck ??= checkIdle(checking).finally(() => {
                  pendingCheck = undefined;
                });
                await pendingCheck;
                checking.throwIfAborted();
              };
              await assertStopCurrent(active);
              const preparation = { ...request, assertStopCurrent };
              const plan = await prepare(preparation, active);
              if (!('ok' in plan) || plan.ok !== true) return;
              const assertWakeWindow = () => {
                if (
                  plan.nextWakeAt !== null &&
                  !(Date.parse(plan.nextWakeAt) > this.options.now().getTime())
                )
                  throw new PersonVmError('ACTIVITY_UNKNOWN');
              };
              await this.options.stopIdleOwned(
                requestId,
                owned,
                active,
                async (probe) => {
                  await assertStopCurrent(probe);
                  const checked = await prepare(preparation, probe);
                  if (
                    !('ok' in checked) ||
                    checked.nextWakeAt !== plan.nextWakeAt
                  )
                    throw new PersonVmError('ACTIVITY_UNKNOWN');
                  await assertStopCurrent(probe);
                  assertWakeWindow();
                },
                scheduled || plan.dispatch || sample
                  ? async (dispatchSignal, stop) => {
                      await owned.guard();
                      const dispatch = (fenced: AbortSignal) => {
                        fenced.throwIfAborted();
                        assertWakeWindow();
                        if (sample)
                          this.options.nativeActivity?.assertSampleCurrent?.(
                            binding,
                            sample,
                            fenced,
                          );
                        return stop(fenced);
                      };
                      const authorizeDispatch =
                        scheduled?.dispatch ?? plan.dispatch;
                      if (authorizeDispatch)
                        await authorizeDispatch(dispatchSignal, dispatch);
                      else await dispatch(dispatchSignal);
                    }
                  : undefined,
              );
              this.idle.delete(binding.personId);
              return true;
            },
          );
        },
      )
      .catch((error: unknown) => {
        this.idle.delete(binding.personId);
        throw error;
      });
    if (stopped) await this.options.idleStopped(binding);
  }
}
