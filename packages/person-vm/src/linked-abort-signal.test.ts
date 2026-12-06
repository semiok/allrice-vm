import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
} from './linked-abort-signal.ts';

const listeners = (controller: AbortController) =>
  getEventListeners(controller.signal, 'abort').length;

describe('linked abort ownership', () => {
  it('uses a new empty signal and passes a single unique source through', () => {
    const single = new AbortController();
    const one = createLinkedAbortSignal([]);
    const two = createLinkedAbortSignal([]);
    expect(one.signal).not.toBe(two.signal);
    expect(one.signal.aborted).toBe(false);
    expect(createLinkedAbortSignal([single.signal]).signal).toBe(single.signal);
    expect(createLinkedAbortSignal([single.signal, single.signal]).signal).toBe(
      single.signal,
    );
    using owned = createLinkedAbortSignal([single.signal], { ownSignal: true });
    expect(owned.signal).not.toBe(single.signal);
    expect(listeners(single)).toBe(1);
  });

  it.each([false, 0, null, '', { state: 'revoked' }])(
    'preserves the first pre-aborted reason by identity: %j',
    (reason) => {
      const older = new AbortController();
      const first = new AbortController();
      const live = new AbortController();
      older.abort(Error('earlier in time, later in input'));
      first.abort(reason);
      using link = createLinkedAbortSignal([
        live.signal,
        first.signal,
        older.signal,
      ]);
      expect(link.signal.reason).toBe(reason);
      expect(listeners(live)).toBe(0);
      expect(listeners(first)).toBe(0);
      expect(listeners(older)).toBe(0);
    },
  );

  it('deduplicates and synchronously unlinks the sources before notifying', () => {
    const one = new AbortController();
    const two = new AbortController();
    const reason = { kind: 'closed' };
    one.signal.addEventListener('abort', (event) =>
      event.stopImmediatePropagation(),
    );
    using linked = createLinkedAbortSignal([
      two.signal,
      one.signal,
      two.signal,
    ]);
    const notify = vi.fn(() => [
      listeners(one),
      listeners(two),
      linked.signal.reason,
    ]);
    linked.signal.addEventListener('abort', notify);
    expect([listeners(one), listeners(two)]).toEqual([2, 1]);
    one.abort(reason);
    two.abort(Error('late'));
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveReturnedWith([1, 0, reason]);
    expect(linked.signal.reason).toBe(reason);
  });

  it('disposes twice without triggering cancellation', () => {
    const one = new AbortController();
    const two = new AbortController();
    const link = createLinkedAbortSignal([one.signal, two.signal]);
    link.dispose();
    link.dispose();
    one.abort();
    expect(link.signal.aborted).toBe(false);
    expect([listeners(one), listeners(two)]).toEqual([0, 0]);
  });

  it('retires partial registration if a source throws after adding the listener', () => {
    const one = new AbortController();
    const two = new AbortController();
    const add = two.signal.addEventListener.bind(two.signal);
    const failure = Error('fixture listener registration');
    const restore = vi
      .spyOn(two.signal, 'addEventListener')
      .mockImplementation((...args) => {
        add(...args);
        throw failure;
      });
    try {
      expect(() => createLinkedAbortSignal([one.signal, two.signal])).toThrow(
        failure,
      );
      expect([listeners(one), listeners(two)]).toEqual([0, 0]);
    } finally {
      restore.mockRestore();
    }
  });

  it('joins callback success, synchronous throw and asynchronous rejection', async () => {
    const one = new AbortController();
    const two = new AbortController();
    const sources = [one.signal, two.signal];
    const error = Error('fixture callback error');
    await expect(
      withLinkedAbortSignal(sources, async () => {
        await Promise.resolve();
        expect(listeners(one)).toBe(1);
        return 42;
      }),
    ).resolves.toBe(42);
    expect(listeners(one)).toBe(0);
    await expect(
      withLinkedAbortSignal(sources, () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(listeners(one)).toBe(0);
    await expect(
      withLinkedAbortSignal(sources, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect([listeners(one), listeners(two)]).toEqual([0, 0]);
  });

  it('clears timers on completion and external cancellation and preserves the local deadline reason', async () => {
    vi.useFakeTimers();
    try {
      const source = new AbortController();
      await withLinkedAbortSignal([source.signal], () => {}, {
        timeoutMs: 5_000,
      });
      expect(vi.getTimerCount()).toBe(0);
      const deadline = new DOMException('local deadline', 'TimeoutError');
      using completed = createLinkedAbortSignal([source.signal], {
        timeoutMs: 5_000,
        timeoutReason: deadline,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(completed.signal.reason).toBe(deadline);
      expect(listeners(source)).toBe(0);
      using canceled = createLinkedAbortSignal([source.signal], {
        timeoutMs: 5_000,
        timeoutReason: deadline,
      });
      source.abort(false);
      expect(canceled.signal.reason).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
