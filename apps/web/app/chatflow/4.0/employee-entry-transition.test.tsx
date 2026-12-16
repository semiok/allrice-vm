import { afterEach, describe, expect, it, vi } from 'vitest';
import * as entryClient from '../../../lib/d-entry/entry-client';
import {
  accountPrepareRequestTimeoutMs,
  waitForAccountPreparation,
  type AccountPreparationPollSample,
} from '../../../lib/d-entry/account-workbench-timing';

describe('waitForAccountPreparation adaptive retry (Opus P1-5)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('aligns browser prepare request timeout to 13s above the 12s Next.js proxy timeout', () => {
    expect(accountPrepareRequestTimeoutMs).toBe(13_000);
  });

  it('uses 250ms re-poll only after genuine >= 5s long-poll preparing replies, and backs off 1s->2s->3s on fast replies and failures', async () => {
    let now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const delays: number[] = [];
    vi.spyOn(entryClient, 'waitForPrewarmPoll').mockImplementation(
      async (ms, signal) => {
        signal.throwIfAborted();
        delays.push(ms);
        now += ms;
      },
    );

    const steps: Array<{
      durationMs: number;
      result: { state: string } | undefined;
    }> = [
      // 1. Immediate reply (< 5s, e.g. newly created attempt): 1_000ms backoff
      { durationMs: 25, result: { state: 'preparing' } },
      // 2. Boundary fast reply (4_999ms < 5_000ms): 2_000ms backoff
      { durationMs: 4_999, result: { state: 'preparing' } },
      // 3. Another fast reply (e.g. Worker version skew): 3_000ms backoff
      { durationMs: 40, result: { state: 'preparing' } },
      // 4. Stays capped at 3_000ms on continued fast replies
      { durationMs: 30, result: { state: 'preparing' } },
      // 5. Genuine long poll (>= 5_000ms): resets backoff, uses 250ms
      { durationMs: 8_015, result: { state: 'preparing' } },
      // 6. Exact threshold (5_000ms): uses 250ms
      { durationMs: 5_000, result: { state: 'preparing' } },
      // 7. Timed-out / 5xx failure (!next) EVEN after 13_000ms: MUST back off 1_000ms, never 250ms
      { durationMs: 13_000, result: undefined },
      // 8. Second failure: 2_000ms backoff
      { durationMs: 120, result: undefined },
      // 9. Third failure: 3_000ms backoff
      { durationMs: 120, result: undefined },
      // 10. Genuine long poll recovers: resets backoff to 250ms
      { durationMs: 8_005, result: { state: 'preparing' } },
      // 11. Immediate wake to ready
      { durationMs: 120, result: { state: 'ready' } },
    ];
    let index = 0;
    const retryFlags: boolean[] = [];
    const samples: AccountPreparationPollSample[] = [];

    const result = await waitForAccountPreparation(
      async (retry) => {
        retryFlags.push(retry);
        const step = steps[index++]!;
        now += step.durationMs;
        return step.result;
      },
      new AbortController().signal,
      true,
      (sample) => samples.push(sample),
    );

    expect(result).toEqual({ state: 'ready' });
    expect(delays).toEqual([
      1_000, 2_000, 3_000, 3_000, 250, 250, 1_000, 2_000, 3_000, 250,
    ]);
    expect(retryFlags).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(samples).toHaveLength(steps.length);
    expect(samples.at(-1)).toMatchObject({
      pollCount: steps.length,
      elapsedMs: 120,
      state: 'ready',
    });
  });

  it('renews the 310s connection budget on confirmed preparing and fails after 310s of unavailability', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(entryClient, 'waitForPrewarmPoll').mockImplementation(
      async (ms) => {
        now += ms;
      },
    );

    let call = 0;
    await expect(
      waitForAccountPreparation(
        async () => {
          call += 1;
          if (call === 1) {
            now += 311_000;
            return { state: 'preparing' };
          }
          // Unavailable replies past renewed 310s budget should eventually fail.
          now += 160_000;
          return undefined;
        },
        new AbortController().signal,
        false,
      ),
    ).rejects.toThrow('Account preparation connection unavailable');
    expect(call).toBe(3);
  });

  it('aborts promptly without sleeping when signal aborts during read', async () => {
    const controller = new AbortController();
    const waitSpy = vi.spyOn(entryClient, 'waitForPrewarmPoll');
    await expect(
      waitForAccountPreparation(
        async () => {
          controller.abort(Error('tab-closed'));
          return { state: 'preparing' };
        },
        controller.signal,
        false,
      ),
    ).rejects.toThrow('tab-closed');
    expect(waitSpy).not.toHaveBeenCalled();
  });
});
