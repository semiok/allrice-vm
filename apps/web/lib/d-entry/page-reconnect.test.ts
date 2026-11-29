import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EmployeeEntryError } from './entry-client';
import { pendingPageResult } from './page-carrier';
import { startPageReconnect } from './page-reconnect';

const documentState = Object.assign(new EventTarget(), { hidden: false });
const browserState = { onLine: true };
const browserEvents = new EventTarget();
let lifecycle: AbortController;

beforeEach(() => {
  vi.useFakeTimers();
  documentState.hidden = false;
  browserState.onLine = true;
  vi.stubGlobal('document', documentState);
  vi.stubGlobal('navigator', browserState);
  vi.stubGlobal(
    'window',
    Object.assign(browserEvents, { setTimeout, clearTimeout }),
  );
  lifecycle = new AbortController();
});

afterEach(() => {
  lifecycle.abort();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('waits in a hidden tab and attempts immediately on visibility or online without overlapping', async () => {
  documentState.hidden = true;
  const hold = pendingPageResult<void>();
  const attempt = vi.fn(() => hold.promise);
  const done = vi.fn();
  startPageReconnect(lifecycle.signal, attempt, done);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(attempt).not.toHaveBeenCalled();
  browserEvents.dispatchEvent(new Event('online'));
  expect(attempt).toHaveBeenCalledOnce();
  documentState.hidden = false;
  documentState.dispatchEvent(new Event('visibilitychange'));
  expect(attempt).toHaveBeenCalledOnce();
  hold.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(done).toHaveBeenCalledExactlyOnceWith('ready');
});

it('bounds retries and permits a fresh budget only from explicit retry', async () => {
  const attempt = vi.fn(async () => {
    throw Error('offline');
  });
  const done = vi.fn();
  const retry = startPageReconnect(lifecycle.signal, attempt, done);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(attempt).toHaveBeenCalledTimes(5);
  expect(done).toHaveBeenCalledExactlyOnceWith('failed');
  browserEvents.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(90_000);
  expect(attempt).toHaveBeenCalledTimes(5);
  retry();
  await vi.advanceTimersByTimeAsync(0);
  expect(attempt).toHaveBeenCalledTimes(6);
});

it.each([
  [401, 'sign-in'],
  [403, 'forbidden'],
  [404, 'forbidden'],
] as const)('ends recovery immediately on HTTP %i', async (status, outcome) => {
  const done = vi.fn();
  const attempt = vi.fn(async () => {
    throw new EmployeeEntryError(status);
  });
  startPageReconnect(lifecycle.signal, attempt, done);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(attempt).toHaveBeenCalledOnce();
  expect(done).toHaveBeenCalledExactlyOnceWith(outcome);
});

it('cancels an outstanding attempt when its document is retired', async () => {
  const attempt = vi.fn(
    (signal: AbortSignal) =>
      new Promise<void>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        }),
      ),
  );
  const done = vi.fn();
  startPageReconnect(lifecycle.signal, attempt, done);
  await vi.advanceTimersByTimeAsync(0);
  lifecycle.abort();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(attempt).toHaveBeenCalledOnce();
  expect(attempt.mock.calls[0]?.[0].aborted).toBe(true);
  expect(done).not.toHaveBeenCalled();
});
