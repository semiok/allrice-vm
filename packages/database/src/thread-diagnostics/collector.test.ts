import { afterEach, expect, it, vi } from 'vitest';
import {
  createThreadDiagnosticCollector,
  type insertThreadDiagnostics,
} from './collector.ts';

type Row = Parameters<typeof insertThreadDiagnostics>[0][number];
const entry = {
  scope: { organizationId: null },
  source: 'entry',
  status: 'failed',
  code: 'AUTHENTICATION_REQUIRED',
} as const;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('keeps the failure throttle after dropping a batch until a later write succeeds', async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const unavailable = Error('fixture database offline');
  const write = vi
    .fn<(rows: readonly Row[]) => Promise<void>>()
    .mockRejectedValueOnce(unavailable)
    .mockRejectedValueOnce(unavailable)
    .mockRejectedValueOnce(unavailable)
    .mockResolvedValue(undefined);
  const record = createThreadDiagnosticCollector(write);
  record({ ...entry, key: 'first', code: 'ENTRY_FAILED' });
  await vi.advanceTimersByTimeAsync(2_050);
  expect(write).toHaveBeenCalledTimes(3);

  record({ ...entry, key: 'second', code: 'ENTRY_FAILED' });
  await vi.advanceTimersByTimeAsync(999);
  expect(write).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(write).toHaveBeenCalledTimes(4);

  record({ ...entry, key: 'third', code: 'ENTRY_FAILED' });
  await vi.advanceTimersByTimeAsync(50);
  expect(write).toHaveBeenCalledTimes(5);
});

it('deduplicates anonymous 401s across collectors within one UTC minute', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-25T15:59:50Z'));
  const write = vi
    .fn<(rows: readonly Row[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const recordWeb = createThreadDiagnosticCollector(write);
  const recordWorker = createThreadDiagnosticCollector(write);
  recordWeb({ ...entry, key: 'web-request-1' });
  recordWeb({ ...entry, key: 'web-request-2' });
  recordWorker({ ...entry, key: 'worker-request-1' });
  await vi.advanceTimersByTimeAsync(50);
  expect(write.mock.calls.map(([rows]) => rows.length)).toEqual([1, 1]);
  expect(write.mock.calls[0]![0][0]!.id).toBe(write.mock.calls[1]![0][0]!.id);
  recordWeb({ ...entry, key: 'after-flush' });
  await vi.advanceTimersByTimeAsync(50);
  expect(write).toHaveBeenCalledTimes(2);

  await vi.advanceTimersByTimeAsync(10_000);
  recordWeb({ ...entry, key: 'web-request-3' });
  await vi.advanceTimersByTimeAsync(50);
  expect(write).toHaveBeenCalledTimes(3);
  expect(write.mock.calls[2]![0][0]!.id).not.toBe(
    write.mock.calls[0]![0][0]!.id,
  );
});

it('joins the current write and discards waiting diagnostics on shutdown', async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const writing = new Promise<void>((resolve) => {
    release = resolve;
  });
  const write = vi.fn<(rows: readonly Row[]) => Promise<void>>(() => writing);
  const record = createThreadDiagnosticCollector(write);
  record({ ...entry, key: 'first', code: 'ENTRY_FAILED' });
  await vi.advanceTimersByTimeAsync(50);
  expect(write).toHaveBeenCalledOnce();
  record({ ...entry, key: 'waiting', code: 'ENTRY_FAILED' });
  let closed = false;
  const closing = record.close().then(() => {
    closed = true;
  });
  await vi.advanceTimersByTimeAsync(50);
  expect(closed).toBe(false);
  release();
  await closing;
  record({ ...entry, key: 'after-close', code: 'ENTRY_FAILED' });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(write).toHaveBeenCalledOnce();
});

it('pauses concurrent drains and resumes collection after the pool retires', async () => {
  vi.useFakeTimers();
  let rejectWrite!: (error: Error) => void;
  let finishRetirement!: () => void;
  const active = new Promise<void>((_, reject) => {
    rejectWrite = reject;
  });
  const retirement = new Promise<void>((resolve) => {
    finishRetirement = resolve;
  });
  const write = vi
    .fn<(rows: readonly Row[]) => Promise<void>>()
    .mockReturnValueOnce(active)
    .mockResolvedValue(undefined);
  const record = createThreadDiagnosticCollector(write);
  record({ ...entry, key: 'active' });
  await vi.advanceTimersByTimeAsync(50);
  expect(write).toHaveBeenCalledOnce();
  record({ ...entry, key: 'queued', code: 'ENTRY_FAILED' });

  const afterDrain = vi.fn(() => retirement);
  const retiring = record.drain(afterDrain);
  const concurrent = record.drain();
  await vi.advanceTimersByTimeAsync(50);
  expect(afterDrain).not.toHaveBeenCalled();
  rejectWrite(Error('fixture write failed during retirement'));
  await concurrent;
  expect(afterDrain).toHaveBeenCalledOnce();

  record({ ...entry, key: 'while-retiring', code: 'ENTRY_FAILED' });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(write).toHaveBeenCalledOnce();
  finishRetirement();
  await retiring;

  record({ ...entry, key: 'resumed' });
  await vi.advanceTimersByTimeAsync(50);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[1]![0]).toHaveLength(1);
  expect(write.mock.calls[1]![0][0]!.code).toBe('AUTHENTICATION_REQUIRED');
});

it('never flushes a pending batch into a different fixture database', async () => {
  vi.useFakeTimers();
  let binding = 'first';
  const write = vi
    .fn<(rows: readonly Row[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const record = createThreadDiagnosticCollector(write, 50, {
    url: () => binding,
  });
  record({ ...entry, key: 'first', code: 'ENTRY_FAILED' });
  binding = 'second';
  await vi.advanceTimersByTimeAsync(50);
  expect(write).not.toHaveBeenCalled();
  expect(record.ownsDatabase('first')).toBe(true);

  await record.drain();
  expect(record.ownsDatabase('first')).toBe(false);
  record({ ...entry, key: 'second' });
  await vi.advanceTimersByTimeAsync(50);
  expect(write).toHaveBeenCalledOnce();
  expect(write.mock.calls[0]![0][0]!.code).toBe('AUTHENTICATION_REQUIRED');
});

it('starts retiring the pool while a shutdown write has no reply', async () => {
  vi.useFakeTimers();
  let rejectWrite!: (error: Error) => void;
  const pendingWrite = new Promise<void>((_, reject) => {
    rejectWrite = reject;
  });
  const write = vi.fn<(rows: readonly Row[]) => Promise<void>>(
    () => pendingWrite,
  );
  const retire = vi.fn(async () => {
    rejectWrite(Error('fixture connection ended'));
  });
  const record = createThreadDiagnosticCollector(write, 50, {
    url: () => 'fixture',
    retire,
  });
  record({ ...entry, key: 'active' });
  await vi.advanceTimersByTimeAsync(50);
  expect(write).toHaveBeenCalledOnce();
  const closing = record.close();
  await vi.advanceTimersByTimeAsync(0);
  expect(retire).toHaveBeenCalledExactlyOnceWith('fixture');
  await closing;
  record({ ...entry, key: 'late', code: 'ENTRY_FAILED' });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(write).toHaveBeenCalledOnce();
});
