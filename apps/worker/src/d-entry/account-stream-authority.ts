import { createLinkedAbortSignal } from '@allrice/person-vm';
import type {
  DEntryAccountWorkbenchRoot,
  DEntryIdentity,
} from '@allrice/contracts';
import { subscribeDEntryScopedChanges } from '@allrice/database';
import { awaitAccountAuthorityRead } from '../person-vm/model-authorization/authority-read.js';
import { openFollowAuthority } from './follow-authority.js';

export {
  AccountAuthorityLeaseBusy,
  accountAuthorityTemporarilyUnavailable,
  awaitAccountAuthorityRead,
} from '../person-vm/model-authorization/authority-read.js';

const deliveryLeaseMs = 950;

// Hints fence immediately. The deadline also covers authorities with no
// notification (e.g. a cutover, exact task claim or Guest attempt changed).
export async function openAccountStreamAuthority(
  identity:
    DEntryIdentity | DEntryAccountWorkbenchRoot | DEntryAccountWorkbenchRoot[],
  loginId: string | undefined,
  caller: AbortSignal,
  verify: (signal: AbortSignal) => Promise<void>,
  lost?: (error: unknown) => void,
  options?:
    | { boundStartup: true }
    | { pauseForRenewal: true }
    | { workbenchDelivery: true; accountTeam?: true }
    | { modelDelivery: true },
) {
  const stop = new AbortController();
  const lifetime = createLinkedAbortSignal([caller, stop.signal]);
  const signal = lifetime.signal;
  const invalidate = (error: unknown) => {
    if (stop.signal.aborted) return;
    stop.abort(error);
    if (!caller.aborted) lost?.(error);
  };
  const expireStartup = () =>
    invalidate(Error('D_ENTRY_FOLLOW_AUTHORITY_EXPIRED'));
  const retryAgedProof =
    options && ('modelDelivery' in options || 'workbenchDelivery' in options);
  const modelDelivery = Boolean(options && 'modelDelivery' in options);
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
  type Observation = Omit<Subscription, 'close'> & { close(): void };
  let subscription: Observation | undefined;
  function closeSubscription() {
    const previous = subscription;
    subscription = undefined;
    previous?.close();
  }
  async function subscribe() {
    const opening: { handle?: Observation } = {};
    let lostWhileOpening: { error: unknown } | undefined;
    const lost = (error: unknown) => {
      if (!retryAgedProof) return invalidate(error);
      if (signal.aborted) return;
      if (!opening.handle) lostWhileOpening = { error };
      else if (subscription === opening.handle) {
        closeSubscription();
        changed?.();
      }
    };
    const attached: Subscription[] = [];
    const scopes = Array.isArray(identity) ? identity : [identity];
    const accountTeam =
      options && 'workbenchDelivery' in options
        ? options.accountTeam
        : undefined;
    try {
      for (const scope of scopes) {
        attached.push(
          await subscribeDEntryScopedChanges(
            scope,
            loginId,
            signal,
            () => changed?.(),
            lost,
            scope.threadId,
            false,
            accountTeam,
            undefined,
            // Permit counters do not change the attempt's grant. The scoped
            // feed keeps all VM route changes and falls back to raw hints
            // when the semantic trigger cannot be verified.
            modelDelivery,
          ),
        );
        signal.throwIfAborted();
        if (lostWhileOpening) throw lostWhileOpening.error;
      }
    } catch (error) {
      for (const handle of attached) handle.close();
      throw error;
    }
    const barriers = new Set(attached.map((handle) => handle.throughCommit));
    const owned: Observation = {
      close() {
        for (const handle of attached) handle.close();
      },
      async throughCommit(active) {
        for (const observe of barriers) await observe(active);
      },
    };
    opening.handle = owned;
    subscription = owned;
    return owned;
  }
  signal.addEventListener('abort', closeSubscription, { once: true });
  try {
    if (retryAgedProof) await awaitAccountAuthorityRead(signal, subscribe);
    else await subscribe();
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
          await awaitAccountAuthorityRead(current, subscribe);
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
