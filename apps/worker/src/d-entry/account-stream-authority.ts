import type { DEntryIdentity } from '@allrice/contracts';
import { subscribeDEntryScopedChanges } from '@allrice/database';
import { openFollowAuthority } from './follow-authority.js';

const deliveryLeaseMs = 950;

// Hints fence immediately. The deadline also covers authorities with no
// notification (e.g. a cutover, exact task claim or Guest attempt changed).
export async function openAccountStreamAuthority(
  identity: DEntryIdentity,
  loginId: string | undefined,
  caller: AbortSignal,
  verify: (signal: AbortSignal) => Promise<void>,
  lost?: (error: unknown) => void,
  options?: { boundStartup: true } | { pauseForRenewal: true },
) {
  const stop = new AbortController();
  const signal = AbortSignal.any([caller, stop.signal]);
  const invalidate = (error: unknown) => {
    if (stop.signal.aborted) return;
    stop.abort(error);
    if (!caller.aborted) lost?.(error);
  };
  const firstProof =
    options && 'boundStartup' in options
      ? setTimeout(
          () => invalidate(Error('D_ENTRY_FOLLOW_AUTHORITY_EXPIRED')),
          deliveryLeaseMs,
        )
      : undefined;
  firstProof?.unref();
  let changed: (() => void) | undefined;
  const subscription = await subscribeDEntryScopedChanges(
    identity,
    loginId,
    signal,
    () => changed?.(),
    invalidate,
    identity.threadId,
  ).catch((error: unknown) => {
    clearTimeout(firstProof);
    throw error;
  });
  signal.addEventListener('abort', subscription.close, { once: true });
  try {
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
          options && 'pauseForRenewal' in options ? true : undefined,
        lost: invalidate,
      },
    );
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
    clearTimeout(firstProof);
  }
}
