import type { DEntryIdentity } from '@allrice/contracts';
import { subscribeDEntryScopedChanges } from '@allrice/database';
import { openFollowAuthority } from './follow-authority.js';

// Hints fence immediately. The deadline also covers authorities with no
// notification (e.g. a cutover, exact task claim or Guest attempt changed).
export async function openAccountStreamAuthority(
  identity: DEntryIdentity,
  loginId: string | undefined,
  caller: AbortSignal,
  verify: (signal: AbortSignal) => Promise<void>,
  lost?: (error: unknown) => void,
) {
  const stop = new AbortController();
  const signal = AbortSignal.any([caller, stop.signal]);
  const invalidate = (error: unknown) => {
    stop.abort(error);
    if (!caller.aborted) lost?.(error);
  };
  let changed: (() => void) | undefined;
  const subscription = await subscribeDEntryScopedChanges(
    identity,
    loginId,
    signal,
    () => changed?.(),
    invalidate,
    identity.threadId,
  );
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
      { refreshMs: 650, expiresMs: 950, lost: invalidate },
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
  }
}
