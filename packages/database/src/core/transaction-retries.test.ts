import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { getDatabase } from './client.ts';
import {
  recordTransactionRetry,
  transactionRetryCounts,
  withRetryableTransaction,
} from './transaction-retries.ts';
import { employeeAccessTransaction } from '../employees/employee-access-cancellation.ts';
import { retryArchiveTransaction } from '../workspace/session-archive.ts';

const rollback = (code: string) =>
  Object.assign(new Error('rolled back'), { code });

describe('MET-210 #4 transaction retry counters', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    warn.mockRestore();
  });
  const delta = (key: string, before: Record<string, number>) =>
    (transactionRetryCounts()[key] ?? 0) - (before[key] ?? 0);

  it('counts each rollback by site, SQLSTATE and outcome under one log tag', () => {
    const before = transactionRetryCounts();
    recordTransactionRetry({
      site: 'unit_site',
      sqlState: '40P01',
      attempt: 1,
      outcome: 'retrying',
    });
    recordTransactionRetry({
      site: 'unit_site',
      sqlState: '40P01',
      attempt: 2,
      outcome: 'retrying',
    });
    expect(delta('unit_site:40P01:retrying', before)).toBe(2);
    expect(warn).toHaveBeenLastCalledWith(
      '[TransactionRetry] PostgreSQL rolled back a transaction',
      expect.objectContaining({
        site: 'unit_site',
        sqlState: '40P01',
        attempt: 2,
        outcome: 'retrying',
      }),
    );
  });

  it('records a retried and an exhausted 40P01 for the named admission site', async () => {
    const begin = vi.fn();
    const sql = { begin } as unknown as ReturnType<typeof getDatabase>;
    let before = transactionRetryCounts();
    begin
      .mockRejectedValueOnce(rollback('40P01'))
      .mockResolvedValueOnce('fresh');
    const retried = employeeAccessTransaction(sql, vi.fn(), {
      retryDeadlock: true,
      retrySite: 'unit_start',
    });
    await vi.runAllTimersAsync();
    await expect(retried).resolves.toBe('fresh');
    expect(delta('unit_start:40P01:retrying', before)).toBe(1);
    expect(delta('unit_start:40P01:exhausted', before)).toBe(0);

    before = transactionRetryCounts();
    begin.mockReset().mockRejectedValue(rollback('40P01'));
    const exhausted = expect(
      employeeAccessTransaction(sql, vi.fn(), {
        retryDeadlock: true,
        retrySite: 'unit_start',
      }),
    ).rejects.toMatchObject({ code: '40P01' });
    await vi.runAllTimersAsync();
    await exhausted;
    expect(delta('unit_start:40P01:retrying', before)).toBe(4);
    expect(delta('unit_start:40P01:exhausted', before)).toBe(1);
  });

  it('does not count lock-busy retries or unretried deadlocks', async () => {
    const begin = vi.fn();
    const sql = { begin } as unknown as ReturnType<typeof getDatabase>;
    const before = transactionRetryCounts();
    begin.mockRejectedValueOnce(rollback('55P03')).mockResolvedValueOnce('ok');
    const busy = employeeAccessTransaction(sql, vi.fn());
    await vi.runAllTimersAsync();
    await expect(busy).resolves.toBe('ok');
    begin.mockReset().mockRejectedValue(rollback('40P01'));
    await expect(employeeAccessTransaction(sql, vi.fn())).rejects.toMatchObject(
      { code: '40P01' },
    );
    expect(transactionRetryCounts()).toEqual(before);
  });

  it('counts session archive retries and their exhaustion', async () => {
    const before = transactionRetryCounts();
    const run = vi
      .fn()
      .mockRejectedValueOnce(rollback('40001'))
      .mockResolvedValueOnce('archived');
    await expect(retryArchiveTransaction(run)).resolves.toBe('archived');
    expect(delta('session_archive:40001:retrying', before)).toBe(1);

    const failing = vi.fn().mockRejectedValue(rollback('40P01'));
    await expect(retryArchiveTransaction(failing)).rejects.toMatchObject({
      code: '40P01',
    });
    expect(failing).toHaveBeenCalledTimes(3);
    expect(delta('session_archive:40P01:retrying', before)).toBe(2);
    expect(delta('session_archive:40P01:exhausted', before)).toBe(1);
  });

  it('retries 40001, 40P01, and 55P03 in withRetryableTransaction and stops on non-retryable or aborted errors', async () => {
    const before = transactionRetryCounts();
    const begin = vi
      .fn()
      .mockRejectedValueOnce(rollback('40001'))
      .mockRejectedValueOnce(rollback('40P01'))
      .mockRejectedValueOnce(rollback('55P03'))
      .mockResolvedValueOnce('settled');
    const sql = { begin } as unknown as ReturnType<typeof getDatabase>;
    const ok = withRetryableTransaction(sql, vi.fn(), {
      site: 'unit_retryable',
      maxAttempts: 4,
    });
    await vi.runAllTimersAsync();
    await expect(ok).resolves.toBe('settled');
    expect(begin).toHaveBeenCalledTimes(4);
    expect(delta('unit_retryable:40001:retrying', before)).toBe(1);
    expect(delta('unit_retryable:40P01:retrying', before)).toBe(1);
    expect(delta('unit_retryable:55P03:retrying', before)).toBe(1);

    begin.mockReset().mockRejectedValueOnce(rollback('55P03'));
    await expect(
      withRetryableTransaction(sql, vi.fn(), {
        site: 'unit_no_lock_retry',
        retryLockTimeout: false,
      }),
    ).rejects.toMatchObject({ code: '55P03' });
    expect(begin).toHaveBeenCalledTimes(1);

    const businessError = new Error('not retryable');
    begin.mockReset().mockRejectedValueOnce(businessError);
    await expect(
      withRetryableTransaction(sql, vi.fn(), { site: 'unit_non_retryable' }),
    ).rejects.toBe(businessError);
    expect(begin).toHaveBeenCalledTimes(1);

    const stop = new AbortController();
    stop.abort();
    await expect(
      withRetryableTransaction(sql, vi.fn(), {
        site: 'unit_aborted',
        signal: stop.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    const beforeAttempt = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('liveness lost before retry'));
    begin.mockReset().mockRejectedValueOnce(rollback('55P03'));
    const abortedRetry = expect(
      withRetryableTransaction(sql, vi.fn(), {
        site: 'unit_before_attempt',
        beforeAttempt,
      }),
    ).rejects.toThrow('liveness lost before retry');
    await vi.runAllTimersAsync();
    await abortedRetry;
    expect(beforeAttempt).toHaveBeenCalledTimes(2);
    expect(begin).toHaveBeenCalledTimes(1);
  });
});
