import { setTimeout as delay } from 'node:timers/promises';
import type { DEntryIdentity } from '@allrice/contracts';
import { subscribeDEntryScopedChanges } from '@allrice/database';
import { PersonVmError } from '@allrice/person-vm';
import { openFollowAuthority } from './follow-authority.js';

const deliveryLeaseMs = 950;

export async function awaitAccountAuthorityRead<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
) {
  for (;;) {
    signal.throwIfAborted();
    try {
      const result = await read();
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      const reason =
        error instanceof Error && error.name === 'AbortError'
          ? error.cause
          : error;
      if (
        !(reason instanceof DOMException && reason.name === 'TimeoutError') &&
        !(error instanceof PersonVmError && error.code === 'LEASE_CONFLICT')
      )
        throw error;
      // These reads have no side effects. Recheck the exact grant after the
      // temporary deadline or physical lease, without forwarding any bytes.
      await delay(100, undefined, { signal });
    }
  }
}

// Hints fence immediately. The deadline also covers authorities with no
// notification (e.g. a cutover, exact task claim or Guest attempt changed).
export async function openAccountStreamAuthority(
  identity: DEntryIdentity,
  loginId: string | undefined,
  caller: AbortSignal,
  verify: (signal: AbortSignal) => Promise<void>,
  lost?: (error: unknown) => void,
  options?:
    | { boundStartup: true }
    | { pauseForRenewal: true }
    | { workbenchDelivery: true }
    | { modelDelivery: true },
) {
  const stop = new AbortController();
  const signal = AbortSignal.any([caller, stop.signal]);
  const invalidate = (error: unknown) => {
    if (stop.signal.aborted) return;
    stop.abort(error);
    if (!caller.aborted) lost?.(error);
  };
  const expireStartup = () =>
    invalidate(Error('D_ENTRY_FOLLOW_AUTHORITY_EXPIRED'));
  const retryAgedProof =
    options && ('modelDelivery' in options || 'workbenchDelivery' in options);
  const startupWaitMs =
    options && 'boundStartup' in options ? deliveryLeaseMs : undefined;
  const startupDeadlineAt =
    startupWaitMs === undefined ? Infinity : performance.now() + startupWaitMs;
  const startupDeadline =
    startupWaitMs === undefined
      ? undefined
      : setTimeout(expireStartup, startupWaitMs);
  startupDeadline?.unref();
  let changed: (() => void) | undefined;
  type Subscription = Awaited<ReturnType<typeof subscribeDEntryScopedChanges>>;
  let subscription: Subscription | undefined;
  function closeSubscription() {
    const previous = subscription;
    subscription = undefined;
    previous?.close();
  }
  async function subscribe() {
    let owned: Subscription | undefined;
    let lostWhileOpening: { error: unknown } | undefined;
    owned = await subscribeDEntryScopedChanges(
      identity,
      loginId,
      signal,
      () => changed?.(),
      (error) => {
        if (!retryAgedProof) return invalidate(error);
        if (signal.aborted) return;
        if (!owned) lostWhileOpening = { error };
        else if (subscription === owned) {
          closeSubscription();
          changed?.();
        }
      },
      identity.threadId,
    );
    if (signal.aborted || lostWhileOpening) {
      owned.close();
      signal.throwIfAborted();
      throw lostWhileOpening?.error;
    }
    subscription = owned;
    return owned;
  }
  signal.addEventListener('abort', closeSubscription, { once: true });
  try {
    await subscribe();
    if (performance.now() >= startupDeadlineAt) expireStartup();
    signal.throwIfAborted();
    const authority = await openFollowAuthority(
      {
        subscribe(listener) {
          changed = listener;
          return () => {
            changed = undefined;
          };
        },
        async observeThroughCommit(current) {
          const before = subscription;
          if (before) {
            try {
              await before.throughCommit(current);
            } catch (error) {
              current.throwIfAborted();
              if (subscription === before) throw error;
            }
            if (subscription === before) return;
          }
          current.throwIfAborted();
          await subscribe();
          // A replacement LISTEN cannot attest to commits before it was
          // installed. Start a fresh grant read against the new listener.
          changed?.();
        },
      },
      signal,
      retryAgedProof
        ? (current) => awaitAccountAuthorityRead(current, () => verify(current))
        : verify,
      {
        refreshMs: 650,
        expiresMs: deliveryLeaseMs,
        allowPendingRenewal:
          options && ('pauseForRenewal' in options || retryAgedProof)
            ? true
            : undefined,
        retryAgedProof: retryAgedProof ? true : undefined,
        lost: invalidate,
      },
    );
    if (performance.now() >= startupDeadlineAt) expireStartup();
    if (signal.aborted) {
      await authority.close();
      signal.throwIfAborted();
    }
    return {
      ...authority,
      async close() {
        stop.abort();
        await authority.close();
      },
    };
  } catch (error) {
    stop.abort();
    throw error;
  } finally {
    clearTimeout(startupDeadline);
  }
}
