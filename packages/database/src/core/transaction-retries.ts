import { setTimeout as delay } from 'node:timers/promises';
import type { Sql, TransactionSql } from 'postgres';

/**
 * MET-210 #4 observation counters. The 40P01/40001 retries stay for now, but
 * every rolled-back attempt is counted and logged under one tag, so the Dev
 * observation period can tell whether removing read-path row locks stopped
 * them. Delete the retries (and this module) once they no longer fire.
 */
export type TransactionRetryOutcome =
  /** Rolled back; the whole transaction runs again from a fresh start. */
  | 'retrying'
  /** Rolled back on the last allowed attempt; the SQLSTATE is rethrown. */
  | 'exhausted'
  /** Rolled back and returned as a settled failure for the caller to retry. */
  | 'rollback_receipt';

const counts = new Map<string, number>();

export function recordTransactionRetry(event: {
  site: string;
  sqlState: string;
  attempt: number;
  outcome: TransactionRetryOutcome;
}) {
  const key = `${event.site}:${event.sqlState}:${event.outcome}`;
  const count = (counts.get(key) ?? 0) + 1;
  counts.set(key, count);
  console.warn('[TransactionRetry] PostgreSQL rolled back a transaction', {
    ...event,
    processCount: count,
  });
}

/** Per-process totals keyed by `site:sqlState:outcome`. */
export function transactionRetryCounts(): Record<string, number> {
  return Object.fromEntries(counts);
}

const retryableTransactionSqlStates = new Set(['40001', '40P01', '55P03']);

function retryableSqlState(error: unknown): string | null {
  if (!error || typeof error !== 'object' || !('code' in error)) return null;
  const code = String((error as { code?: unknown }).code);
  return retryableTransactionSqlStates.has(code) ? code : null;
}

/** Retry a pure, SQL-only write transaction on transient PG serialization,
 * deadlock, or lock-timeout rollbacks (40001 / 40P01 / 55P03). Callers must
 * never perform external RPC or non-idempotent side effects inside `operation`. */
export async function withRetryableTransaction<T>(
  sql: Pick<Sql, 'begin'>,
  operation: (tx: TransactionSql) => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  return retrySqlTransaction(
    async () => (await sql.begin(operation)) as T,
    options,
  );
}
type RetryOptions = {
  site: string;
  maxAttempts?: number;
  baseDelayMs?: number;
  signal?: AbortSignal;
  retryLockTimeout?: boolean;
  beforeAttempt?: () => Promise<void>;
};
/** The caller owns begin, rollback and release. The operation must be SQL-only. */
export async function retrySqlTransaction<T>(
  run: () => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 25;
  const retryLockTimeout = options.retryLockTimeout ?? true;
  for (let attempt = 1; ; attempt++) {
    options.signal?.throwIfAborted();
    if (options.beforeAttempt) {
      await options.beforeAttempt();
      options.signal?.throwIfAborted();
    }
    try {
      return await run();
    } catch (error) {
      const sqlState = retryableSqlState(error);
      if (
        !sqlState ||
        (sqlState === '55P03' && !retryLockTimeout) ||
        options.signal?.aborted
      )
        throw error;
      if (attempt >= maxAttempts) {
        recordTransactionRetry({
          site: options.site,
          sqlState,
          attempt,
          outcome: 'exhausted',
        });
        throw error;
      }
      recordTransactionRetry({
        site: options.site,
        sqlState,
        attempt,
        outcome: 'retrying',
      });
      await delay(baseDelayMs * attempt, undefined, {
        signal: options.signal,
        ref: false,
      });
    }
  }
}
