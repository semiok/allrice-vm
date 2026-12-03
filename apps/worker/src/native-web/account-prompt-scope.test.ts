import { expect, it, vi } from 'vitest';
import { joinFailedAccountPrompt } from './account-prompt-scope.js';

it('quarantines the Host and keeps the write fence until a failed job cancellation joins', async () => {
  const lifetime = new AbortController();
  const scopeFailure = Error('fixture scope acknowledgement lost');
  const closeScope = vi.fn(async () => {
    throw scopeFailure;
  });
  const quarantine = vi.fn();
  let finish!: () => void;
  const exited = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const joinJob = vi
    .fn<(signal: AbortSignal) => Promise<void>>(async () => exited)
    .mockImplementationOnce(async () => {
      // Model a shutdown after the Host has been fenced and the first
      // provider join fails. Its abort must not certify a physical exit.
      lifetime.abort();
      throw Error('fixture provider unavailable');
    });
  const releaseAuthority = vi.fn();
  const held = joinFailedAccountPrompt({
    closeScope,
    joinJob,
    quarantine,
    cleanupTimeoutMs: 3_000,
  }).finally(releaseAuthority);
  try {
    await vi.waitFor(() => expect(joinJob).toHaveBeenCalledTimes(2));
    expect(quarantine).toHaveBeenCalledExactlyOnceWith(scopeFailure);
    expect(lifetime.signal.aborted).toBe(true);
    expect(releaseAuthority).not.toHaveBeenCalled();
    expect(joinJob.mock.calls[1]?.[0].aborted).toBe(false);
  } finally {
    finish();
    await held;
    lifetime.abort();
  }
  expect(releaseAuthority).toHaveBeenCalledOnce();
});
