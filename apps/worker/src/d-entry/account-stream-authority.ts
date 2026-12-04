import { setTimeout as delay } from 'node:timers/promises';
import type {
  DEntryAccountWorkbenchRoot,
  DEntryIdentity,
} from '@allrice/contracts';
import type { ModelDispatchRetryBudget } from '@allrice/model-gateway';
import {
  DEntryAccountHostLeaseBusy,
  subscribeDEntryScopedChanges,
} from '@allrice/database';
import { PersonVmError } from '@allrice/person-vm';
import { openFollowAuthority } from './follow-authority.js';

const deliveryLeaseMs = 950;

export class AccountAuthorityLeaseBusy extends PersonVmError {
  constructor(readonly retryBudget?: ModelDispatchRetryBudget) {
    super('LEASE_CONFLICT');
  }
}

function authorityConnectionBusy(error: unknown) {
  if (!(error instanceof Error)) return false;
  if (!('code' in error)) {
    // pg emits these code-less connection and query errors.
    return [
      'Connection terminated unexpectedly',
      'timeout expired',
      'Query read timeout',
    ].includes(error.message);
  }
  const { code } = error;
  return (
    typeof code === 'string' &&
    (code.startsWith('08') ||
      [
        '57P01',
        '57P02',
        '57P03',
        '53300',
        '55P03',
        '57014',
        '25P04',
        'CONNECT_TIMEOUT',
        'CONNECTION_CLOSED',
        'ECONNREFUSED',
        'ECONNRESET',
        'EPIPE',
      ].includes(code))
  );
}

export function accountAuthorityTemporarilyUnavailable(error: unknown) {
  const reason =
    error instanceof Error && error.name === 'AbortError' ? error.cause : error;
  return (
    (reason instanceof DOMException && reason.name === 'TimeoutError') ||
    error instanceof AccountAuthorityLeaseBusy ||
    error instanceof DEntryAccountHostLeaseBusy ||
    authorityConnectionBusy(reason)
  );
}

export async function awaitAccountAuthorityRead<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
) {
  let waiting = signal;
  let budget: ModelDispatchRetryBudget | undefined;
  for (;;) {
    waiting.throwIfAborted();
    budget?.assertCurrent();
    try {
      const result = await read();
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      if (!accountAuthorityTemporarilyUnavailable(error)) throw error;
      if (
        !budget &&
        error instanceof AccountAuthorityLeaseBusy &&
        error.retryBudget
      ) {
        budget = error.retryBudget;
        waiting = AbortSignal.any([signal, budget.signal]);
        waiting.throwIfAborted();
        budget.assertCurrent();
      }
      // These reads have no side effects. Recheck the exact grant after the
      // temporary deadline or physical lease, without forwarding any bytes.
      await delay(100, undefined, { signal: waiting }).catch(
        (reason: unknown) => {
          // timers/promises wraps the abort reason. Downstream document
          // retirement needs the exact reason to authorize renewal.
          waiting.throwIfAborted();
          throw reason;
        },
      );
    }
  }
}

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
