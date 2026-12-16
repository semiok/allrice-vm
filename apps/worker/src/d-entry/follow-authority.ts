import { createLinkedAbortSignal } from '@allrice/person-vm';
import type { DEntryAuthorityObservation } from '@allrice/database';
import { setTimeout as delay } from 'node:timers/promises';
import { waitForPromptFact } from '../native-web/prompt-observation.js';

// Match the existing notification connection's query budget. Even if a
// writer's hint was missed, an established stream must renew its evidence.
const continuityIntervalMs = 5000;

export class FollowAuthorityPending extends Error {
  constructor() {
    super('D_ENTRY_FOLLOW_AUTHORITY_PENDING');
  }
}

export async function openFollowAuthority(
  observation: DEntryAuthorityObservation,
  caller: AbortSignal,
  verify: (signal: AbortSignal) => Promise<void>,
  lease?: {
    refreshMs: number;
    expiresMs: number;
    allowPendingRenewal?: true;
    /** Keep delivery paused across aged proofs until a fresh read settles. */
    retryAgedProof?: true;
    lost(reason: unknown): void;
  },
) {
  const stop = new AbortController();
  const lifetime = createLinkedAbortSignal([caller, stop.signal]);
  const signal = lifetime.signal;
  let pending: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let validUntil = Infinity;
  let dirty = false;
  let revision = 0;
  let changeRevision = 0;
  let changePending = false;

  function lose(error: unknown) {
    stop.abort(error);
    if (!caller.aborted) lease?.lost(error);
  }
  const expired = () => Error('D_ENTRY_FOLLOW_AUTHORITY_EXPIRED');
  function armExpiry(remaining: number) {
    if (expiry) clearTimeout(expiry);
    expiry = setTimeout(() => lose(expired()), remaining);
    expiry.unref();
  }
  function assertCurrent() {
    signal.throwIfAborted();
    if (lease?.retryAgedProof && performance.now() >= validUntil && !pending)
      scheduleCheck();
    if (pending && lease?.allowPendingRenewal)
      throw new FollowAuthorityPending();
    if (performance.now() >= validUntil) {
      lose(expired());
      signal.throwIfAborted();
    }
    if (pending) throw new FollowAuthorityPending();
  }

  // The first-wire transaction has its own locked grant checks. Never wait for
  // another proof under those locks or let an expired or dirty grant write.
  function canDispatch() {
    signal.throwIfAborted();
    return (
      !pending &&
      !changePending &&
      validUntil !== Infinity &&
      performance.now() < validUntil
    );
  }

  // A periodic proof for the same grant can replace our proof during
  // preparation. A change hint or a replaced listener requires re-preparing
  // even if its read has already settled by the time the writer checks it.
  function firstWriteProof() {
    const observedChange = changeRevision;
    return () => {
      signal.throwIfAborted();
      const remainingMs = validUntil - performance.now();
      return {
        reason:
          changePending || observedChange !== changeRevision
            ? ('proof_changed' as const)
            : remainingMs <= 0
              ? ('proof_expired' as const)
              : pending || !Number.isFinite(remainingMs)
                ? ('proof_pending' as const)
                : undefined,
        ...(lease &&
          Number.isFinite(remainingMs) && {
            ageMs: lease.expiresMs - remainingMs,
            remainingMs: Math.max(0, remainingMs),
          }),
        pending: pending !== undefined,
        changePending,
      };
    };
  }

  function scheduleCheck() {
    if (signal.aborted) return;
    revision++;
    dirty = true;
    if (pending) return;
    if (timer) clearTimeout(timer);
    if (lease?.retryAgedProof && expiry) clearTimeout(expiry);
    pending = Promise.resolve()
      .then(async () => {
        signal.throwIfAborted();
        const startedAt = performance.now();
        if (!lease?.retryAgedProof && startedAt >= validUntil) throw expired();
        // Bytes wait until all checks and commit markers agree.
        // Changes during a check share this budget, including repeated reads.
        const renewalDeadline =
          lease?.allowPendingRenewal && !lease.retryAgedProof
            ? startedAt + lease.expiresMs
            : undefined;
        if (renewalDeadline !== undefined)
          armExpiry(renewalDeadline - startedAt);
        do {
          dirty = false;
          signal.throwIfAborted();
          const observedAt = performance.now();
          if (lease && !lease.retryAgedProof && validUntil === Infinity) {
            validUntil = observedAt + lease.expiresMs;
            if (renewalDeadline === undefined) armExpiry(lease.expiresMs);
          }
          await verify(signal);
          await observation.observeThroughCommit(signal);
          signal.throwIfAborted();
          if (lease) {
            const deadline = observedAt + lease.expiresMs;
            const now = performance.now();
            if (!lease.retryAgedProof && now >= (renewalDeadline ?? validUntil))
              throw expired();
            if (now >= deadline) {
              if (!lease.retryAgedProof) throw expired();
              // Start a new proof after the aged read has joined. Keep both
              // directions fenced while the store or Guest catches up.
              dirty = true;
              await delay(100, undefined, { signal });
              continue;
            }
            validUntil = deadline;
            if (
              !lease.retryAgedProof &&
              (renewalDeadline === undefined || !dirty)
            )
              armExpiry(deadline - now);
          }
        } while (dirty);
        changePending = false;
      })
      .catch((error: unknown) => {
        if (!signal.aborted) lose(error);
      })
      .finally(() => {
        pending = undefined;
        if (signal.aborted) return;
        if (dirty) scheduleCheck();
        else {
          const now = performance.now();
          const due = lease && validUntil - lease.expiresMs + lease.refreshMs;
          // A successfully observed grant remains usable through its full
          // freshness window. A change hint still fences synchronously.
          const delayMs =
            due === undefined
              ? continuityIntervalMs
              : lease?.retryAgedProof
                ? Math.max(0, validUntil - now)
                : Math.max(0, due - now);
          timer = setTimeout(scheduleCheck, delayMs);
          timer.unref();
        }
      });
  }

  const unsubscribe = observation.subscribe(() => {
    changeRevision++;
    changePending = true;
    scheduleCheck();
  });
  function currentRead() {
    if (lease?.retryAgedProof && performance.now() >= validUntil && !pending)
      scheduleCheck();
    return pending;
  }
  async function settle(caller = signal) {
    for (;;) {
      caller.throwIfAborted();
      signal.throwIfAborted();
      const reading = currentRead();
      if (!reading) return assertCurrent();
      await waitForPromptFact(reading, caller);
    }
  }
  async function deliver<T>(
    write: (
      assertObserved: (peerProofCurrent?: true) => void,
      waited: boolean,
    ) => Promise<T>,
    caller = signal,
  ) {
    let waited = false;
    for (;;) {
      caller.throwIfAborted();
      if (currentRead()) {
        waited = true;
        await settle(caller);
      }
      const observed = revision;
      const observedChange = changeRevision;
      try {
        return await write((peerProofCurrent) => {
          caller.throwIfAborted();
          // If the Guest became ready during our renewal, a complete read
          // immediately after the one in progress shifts our next window.
          // Two slow periodic reads can otherwise remain out of phase.
          if (peerProofCurrent && lease?.retryAgedProof && pending)
            scheduleCheck();
          assertCurrent();
          // The paired Guest proof can use a newer Worker read of the same
          // grant. Changes and listener replacement require a new pair.
          if (
            peerProofCurrent && lease?.retryAgedProof
              ? observedChange !== changeRevision
              : observed !== revision
          )
            throw new FollowAuthorityPending();
        }, waited);
      } catch (error) {
        if (!(error instanceof FollowAuthorityPending)) throw error;
        waited = true;
      }
    }
  }
  function abort() {
    if (timer) clearTimeout(timer);
    if (expiry) clearTimeout(expiry);
    unsubscribe();
  }
  async function close() {
    stop.abort();
    signal.removeEventListener('abort', abort);
    await pending;
  }
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) abort();
    scheduleCheck();
    await settle();
    return {
      signal,
      assertCurrent,
      canDispatch,
      firstWriteProof,
      deliver,
      /** Synchronous steady state. Join a check only when observation is dirty. */
      pending: (caller?: AbortSignal) =>
        currentRead() ? settle(caller) : undefined,
      /** Remembers changes even after the corresponding check has settled. */
      revision: () => revision,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
