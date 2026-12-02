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
    allowPendingRenewal?: true;
    /** Model proof can retry an aged read inside this bounded renewal. */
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
  function armExpiry(remaining: number) {
    if (expiry) clearTimeout(expiry);
    expiry = setTimeout(() => lose(expired()), remaining);
    expiry.unref();
  }
  function assertCurrent() {
    signal.throwIfAborted();
    if (pending && lease?.allowPendingRenewal)
      throw Error('D_ENTRY_FOLLOW_AUTHORITY_PENDING');
    if (performance.now() >= validUntil) {
      lose(expired());
      signal.throwIfAborted();
    }
    if (pending) throw Error('D_ENTRY_FOLLOW_AUTHORITY_PENDING');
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

  function scheduleCheck() {
    if (signal.aborted) return;
    revision++;
    dirty = true;
    if (pending) return;
    if (timer) clearTimeout(timer);
    const modelDeadline =
      lease?.proofWaitMs === undefined
        ? undefined
        : performance.now() + lease.proofWaitMs;
    if (lease?.proofWaitMs !== undefined) armExpiry(lease.proofWaitMs);
    pending = Promise.resolve()
      .then(async () => {
        signal.throwIfAborted();
        const startedAt = performance.now();
        if (startedAt >= (modelDeadline ?? validUntil)) throw expired();
        // Bytes wait until all checks and commit markers agree.
        // Changes during a check share this budget, including repeated reads.
        const renewalDeadline =
          modelDeadline ??
          (lease?.allowPendingRenewal
            ? startedAt + lease.expiresMs
            : undefined);
        if (modelDeadline === undefined && renewalDeadline !== undefined)
          armExpiry(renewalDeadline - startedAt);
        do {
          dirty = false;
          signal.throwIfAborted();
          const observedAt = performance.now();
          if (lease && validUntil === Infinity) {
            validUntil = observedAt + lease.expiresMs;
            if (renewalDeadline === undefined) armExpiry(lease.expiresMs);
          }
          await verify(signal);
          await observation.observeThroughCommit(signal);
          signal.throwIfAborted();
          if (lease) {
            const deadline = observedAt + lease.expiresMs;
            const now = performance.now();
            if (now >= (renewalDeadline ?? validUntil)) throw expired();
            if (now >= deadline) {
              if (lease.proofWaitMs === undefined) throw expired();
              // The old proof must not cross a frame or the first-wire fence.
              dirty = true;
              continue;
            }
            validUntil = deadline;
            if (renewalDeadline === undefined || !dirty)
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
