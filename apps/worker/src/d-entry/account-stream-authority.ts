import type { DEntryIdentity } from '@allrice/contracts';
import { subscribeDEntryScopedChanges } from '@allrice/database';
import { openFollowAuthority } from './follow-authority.js';

const deliveryLeaseMs = 950;
// Bound I/O across PostgreSQL and Guest during a pause in delivery. The
// 950ms freshness requirement still applies to the successful proof.
const deliveryProofWaitMs = 3_000;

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
  const proofWaitMs =
    options && ('modelDelivery' in options || 'workbenchDelivery' in options)
      ? deliveryProofWaitMs
      : undefined;
  const startupWaitMs =
    proofWaitMs ??
    (options && 'boundStartup' in options ? deliveryLeaseMs : undefined);
  const startupDeadlineAt =
    startupWaitMs === undefined ? Infinity : performance.now() + startupWaitMs;
  const startupDeadline =
    startupWaitMs === undefined
      ? undefined
      : setTimeout(expireStartup, startupWaitMs);
  startupDeadline?.unref();
  let changed: (() => void) | undefined;
  const subscription = await subscribeDEntryScopedChanges(
    identity,
    loginId,
    signal,
    () => changed?.(),
    invalidate,
    identity.threadId,
  ).catch((error: unknown) => {
    clearTimeout(startupDeadline);
    throw error;
  });
  signal.addEventListener('abort', subscription.close, { once: true });
  try {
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
        observeThroughCommit: subscription.throughCommit,
      },
      signal,
      verify,
      {
        refreshMs: 650,
        expiresMs: deliveryLeaseMs,
        allowPendingRenewal:
          options && ('pauseForRenewal' in options || proofWaitMs !== undefined)
            ? true
            : undefined,
        proofWaitMs,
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
    subscription.close();
    throw error;
  } finally {
    clearTimeout(startupDeadline);
  }
}
