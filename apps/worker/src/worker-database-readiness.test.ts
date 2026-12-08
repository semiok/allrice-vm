import { expect, it, vi } from 'vitest';
import { createWorkerDatabaseReadiness } from './worker-database-readiness.js';

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('publishes a deadline, skips ticks until the old probe joins, and wakes recovery once', async () => {
  vi.useFakeTimers();
  try {
    const slow = barrier();
    const probe = vi
      .fn<(signal: AbortSignal) => Promise<void>>()
      .mockResolvedValueOnce()
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce();
    const recovered = vi.fn();
    const readiness = createWorkerDatabaseReadiness(probe, recovered);
    await readiness.refresh();
    expect(readiness.ready).toBe(true);
    const first = readiness.refresh(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probe.mock.lastCall?.[0].aborted).toBe(true);
    expect(readiness.ready).toBe(false);
    expect(readiness.lastError).toBe('WORKER_READINESS_DEADLINE');
    expect(readiness.refresh(true)).toBe(first);
    expect(probe).toHaveBeenCalledTimes(2);
    slow.resolve();
    await first;
    expect(readiness.ready).toBe(false);
    expect(recovered).not.toHaveBeenCalled();
    await readiness.refresh(true);
    expect(readiness.ready).toBe(true);
    expect(recovered).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps a newer queue failure and joins a probe on shutdown', async () => {
  const old = barrier();
  const drain = barrier();
  const probe = vi
    .fn<(signal: AbortSignal) => Promise<void>>()
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(drain.promise);
  const recovered = vi.fn();
  const readiness = createWorkerDatabaseReadiness(probe, recovered);
  const first = readiness.refresh(true);
  await Promise.resolve();
  readiness.fail(Error('queue write failed'));
  old.resolve();
  await first;
  expect(readiness.ready).toBe(false);
  expect(readiness.lastError).toBe('queue write failed');
  const last = readiness.refresh(true);
  await Promise.resolve();
  expect(readiness.close()).toBe(last);
  expect(probe.mock.lastCall?.[0].aborted).toBe(true);
  expect(readiness.refresh(true)).toBe(last);
  drain.resolve();
  await last;
  expect(readiness.refresh(true)).toBeUndefined();
  expect(recovered).not.toHaveBeenCalled();
});
