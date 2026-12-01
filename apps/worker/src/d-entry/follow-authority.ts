import type { DEntryAuthorityObservation } from '@allrice/database';

// Match the existing notification connection's query budget. Even if a
// writer's hint was missed, an established stream must renew its evidence.
const continuityIntervalMs = 5000;

export async function openFollowAuthority(
  observation: DEntryAuthorityObservation,
  caller: AbortSignal,
  verify: (signal: AbortSignal) => Promise<void>,
  lease?: {
    refreshMs: number;
    expiresMs: number;
    /** Model delivery can wait behind an in-flight proof with output fenced. */
    proofWaitMs?: number;
    lost(reason: unknown): void;
  },
) {
  const stop = new AbortController();
  const signal = AbortSignal.any([caller, stop.signal]);
  let pending: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let validUntil = Infinity;
  let dirty = false;
  let revision = 0;
  let changePending = false;

  function lose(error: unknown) {
    stop.abort(error);
    if (!caller.aborted) lease?.lost(error);
  }
  const expired = () => Error('D_ENTRY_FOLLOW_AUTHORITY_EXPIRED');
  const pendingProof = () => Error('D_ENTRY_FOLLOW_AUTHORITY_PENDING');
  function assertCurrent() {
    signal.throwIfAborted();
    if (pending && lease?.proofWaitMs !== undefined) throw pendingProof();
    if (performance.now() >= validUntil) {
      lose(expired());
      signal.throwIfAborted();
    }
    if (pending) throw pendingProof();
  }

  // The first-wire transaction has its own locked grant checks. Never wait for
  // another proof under those locks or let an expired or dirty grant write.
  function canDispatch() {
    signal.throwIfAborted();
    return (
      !changePending &&
      validUntil !== Infinity &&
      performance.now() < validUntil
    );
  }

  function expireAfter(ms: number) {
    if (expiry) clearTimeout(expiry);
    expiry = setTimeout(() => lose(expired()), ms);
    expiry.unref();
  }

  function scheduleCheck() {
    if (signal.aborted) return;
    revision++;
    dirty = true;
    if (pending) return;
    if (timer) clearTimeout(timer);
    const proofWaitMs = lease?.proofWaitMs;
    const waitUntil =
      proofWaitMs === undefined ? Infinity : performance.now() + proofWaitMs;
    if (proofWaitMs !== undefined) expireAfter(proofWaitMs);
    pending = Promise.resolve()
      .then(async () => {
        do {
          dirty = false;
          signal.throwIfAborted();
          const observedAt = performance.now();
          if (lease && proofWaitMs === undefined && validUntil === Infinity) {
            validUntil = observedAt + lease.expiresMs;
            expireAfter(lease.expiresMs);
          }
          await verify(signal);
          await observation.observeThroughCommit(signal);
          signal.throwIfAborted();
          if (lease) {
            const deadline = observedAt + lease.expiresMs;
            const now = performance.now();
            if (now >= waitUntil) throw expired();
            if (proofWaitMs !== undefined && deadline <= now) {
              // A slow read may already be stale. Read again while output is
              // fenced, within the same bounded wait for proof.
              dirty = true;
              continue;
            }
            if (
              deadline <= now ||
              (proofWaitMs === undefined && now >= validUntil)
            )
              throw expired();
            validUntil = deadline;
            if (proofWaitMs === undefined) expireAfter(deadline - now);
          }
        } while (dirty);
        if (proofWaitMs !== undefined)
          expireAfter(Math.max(0, validUntil - performance.now()));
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
          timer = setTimeout(
            scheduleCheck,
            lease
              ? Math.max(
                  0,
                  validUntil -
                    lease.expiresMs +
                    lease.refreshMs -
                    performance.now(),
                )
              : continuityIntervalMs,
          );
          timer.unref();
        }
      });
  }

  const unsubscribe = observation.subscribe(() => {
    changePending = true;
    scheduleCheck();
  });
  async function settle() {
    while (pending) {
      signal.throwIfAborted();
      await pending;
    }
    assertCurrent();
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
      /** Synchronous steady state. Join a check only when observation is dirty. */
      pending: () => (pending ? settle() : undefined),
      /** Remembers changes even after the corresponding check has settled. */
      revision: () => revision,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
