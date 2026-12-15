import { setTimeout as delay } from 'node:timers/promises';
import { DEntryAccountHostLeaseBusy } from '@allrice/database';
import {
  isModelConnectionClosed,
  withConnectionReadRetryBudget,
  type ModelDispatchRetryBudget,
} from '@allrice/model-gateway';
import {
  createLinkedAbortSignal,
  type LinkedAbortSignal,
  PersonVmError,
  postgresShortReadErrorCode,
} from '@allrice/person-vm';

export class AccountAuthorityLeaseBusy extends PersonVmError {
  constructor(readonly retryBudget?: ModelDispatchRetryBudget) {
    super('LEASE_CONFLICT');
  }
}

export class AccountAuthorityReadDeadline extends DOMException {
  constructor() {
    super('Account authority read deadline', 'TimeoutError');
  }
}

function authorityConnectionBusy(error: unknown) {
  if (isModelConnectionClosed(error) || postgresShortReadErrorCode(error))
    return true;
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
        'ECONNREFUSED',
        'ECONNRESET',
        'EPIPE',
      ].includes(code))
  );
}

export function accountVmShortReadPoolBusy(error: unknown) {
  return (
    error instanceof Error &&
    error.message === 'DATABASE_SHORT_READ_POOL_BUSY' &&
    'code' in error &&
    error.code === '53300'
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

export function awaitAccountAuthorityRead<T>(
  signal: AbortSignal,
  read: (active: AbortSignal, remainingMs: () => number) => Promise<T>,
  retry = accountAuthorityTemporarilyUnavailable,
) {
  return withConnectionReadRetryBudget(async (spend) => {
    // One lifetime across checkout, retries and the connection retry budget.
    // Match the short-read operation bound and inherit any earlier caller abort.
    const timeoutMs = 5_000;
    const deadline = performance.now() + timeoutMs;
    const expired = new AccountAuthorityReadDeadline();
    using lifetime = createLinkedAbortSignal([signal], {
      timeoutMs,
      timeoutReason: expired,
    });
    let waiting = lifetime.signal;
    let budget: ModelDispatchRetryBudget | undefined;
    let retryLifetime: LinkedAbortSignal | undefined;
    const remainingMs = () => {
      waiting.throwIfAborted();
      budget?.assertCurrent();
      const ms = Math.ceil(deadline - performance.now());
      if (ms <= 0) throw expired;
      return ms;
    };
    try {
      for (;;) {
        remainingMs();
        try {
          const result = await read(waiting, remainingMs);
          // The owner must check the budget before publishing. A commit
          // witness can settle later and still describes the original result.
          signal.throwIfAborted();
          return result;
        } catch (error) {
          signal.throwIfAborted();
          if (!retry(error)) throw error;
          remainingMs();
          if (isModelConnectionClosed(error) && !spend()) throw error;
          if (
            !budget &&
            error instanceof AccountAuthorityLeaseBusy &&
            error.retryBudget
          ) {
            budget = error.retryBudget;
            retryLifetime = createLinkedAbortSignal([
              lifetime.signal,
              budget.signal,
            ]);
            waiting = retryLifetime.signal;
            remainingMs();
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
    } finally {
      retryLifetime?.dispose();
    }
  });
}

/** One retry for a transient PG failure. Leave a full local queue and
 * rejected authority to the caller. */
export function awaitAccountVmShortRead<T>(
  signal: AbortSignal,
  read: (active: AbortSignal) => Promise<T>,
) {
  let retryAvailable = true;
  return awaitAccountAuthorityRead(
    signal,
    async (active, remainingMs) => {
      const result = await read(active);
      remainingMs();
      return result;
    },
    (error) => {
      if (
        !retryAvailable ||
        accountVmShortReadPoolBusy(error) ||
        !authorityConnectionBusy(error)
      )
        return false;
      retryAvailable = false;
      return true;
    },
  );
}
