import { expect, it, vi } from 'vitest';
import { MemoryAccessLost, type MemoryList } from './employee-memory-client';
import {
  createEmployeeMemoryList,
  trackEmployeeMemoryTurn,
} from './employee-memory-list';

const pending: MemoryList = {
  schemaVersion: 2,
  workspaceId: '00000000-0000-4000-8000-000000000001',
  instanceId: '00000000-0000-4000-8000-000000000002',
  counts: { active: 0, pending: 1, maxActive: 100 },
  active: [],
  pending: [
    {
      id: '00000000-0000-4000-8000-000000000003',
      summary: '以后喊我哥',
      hasDetails: false,
      state: 'pending',
      revision: 1,
      pairDigest: `sha256:${'a'.repeat(64)}`,
      capturedAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
    },
  ],
};
const empty: MemoryList = {
  ...pending,
  counts: { ...pending.counts, pending: 0 },
  pending: [],
};

it('keeps the last list visible during a refresh and a transient error', async () => {
  const list = vi
    .fn()
    .mockResolvedValueOnce(empty)
    .mockRejectedValueOnce(Error('Temporary failure'));
  const source = createEmployeeMemoryList(list);
  await source.refresh();
  const first = source.getSnapshot();
  const refresh = source.refresh();
  expect(source.getSnapshot()).toBe(first);
  await refresh;
  expect(source.getSnapshot()).toBe(first);
  expect(first).toMatchObject({ page: empty, loading: false, error: '' });
});

it('discards an older in-flight response after a new receipt or revoked access', async () => {
  let resolve!: (page: MemoryList) => void;
  const stale = new Promise<MemoryList>((done) => {
    resolve = done;
  });
  const list = vi
    .fn()
    .mockResolvedValueOnce(pending)
    .mockReturnValueOnce(stale)
    .mockRejectedValueOnce(new MemoryAccessLost());
  const source = createEmployeeMemoryList(list);
  await source.refresh();
  const obsolete = source.refresh();
  await source.refresh();
  resolve(pending);
  await obsolete;
  expect(source.getSnapshot()).toMatchObject({
    page: null,
    loading: false,
    accessRevision: 1,
  });
});

it('joins a superseding background read and still reports failure after a write receipt', async () => {
  let reject!: (error: Error) => void;
  const latest = new Promise<MemoryList>((_, fail) => {
    reject = fail;
  });
  const list = vi
    .fn()
    .mockResolvedValueOnce(pending)
    .mockImplementationOnce(async (signal: AbortSignal) => {
      await new Promise<void>((done) =>
        signal.addEventListener('abort', () => done(), { once: true }),
      );
      return pending;
    })
    .mockReturnValueOnce(latest);
  const source = createEmployeeMemoryList(list);
  await source.refresh();
  const released = vi.fn();
  const receipt = source.refresh(undefined, { silent: false })?.then(released);
  const background = source.refresh();
  await Promise.resolve();
  expect(released).not.toHaveBeenCalled();
  expect(source.getSnapshot()).toMatchObject({
    page: pending,
    loading: false,
    revalidating: true,
  });
  reject(Error('Refresh failed'));
  await Promise.all([receipt, background]);
  expect(released).toHaveBeenCalledOnce();
  expect(source.getSnapshot().error).not.toBe('');
  expect(source.getSnapshot().revalidating).toBe(false);
});

it('lets first activation join the initial read without changing post-commit refresh behavior', async () => {
  const list = vi.fn().mockResolvedValue(empty);
  const source = createEmployeeMemoryList(list);
  const initial = source.refresh(undefined, { joinInitial: true });
  expect(source.refresh(undefined, { joinInitial: true })).toBe(initial);
  await source.refresh();
  await initial;
  expect(list).toHaveBeenCalledTimes(2);
});

it('publishes pending, confirmed and cleared states through the same snapshot', async () => {
  const source = createEmployeeMemoryList(
    vi.fn().mockResolvedValueOnce(pending).mockResolvedValueOnce(empty),
  );
  const counts: (number | undefined)[] = [];
  source.subscribe(() =>
    counts.push(source.getSnapshot().page?.counts.pending),
  );
  await source.refresh();
  await source.refresh();
  source.clear();
  expect(counts.filter((count) => count !== undefined)).toEqual([1, 0]);
  expect(source.getSnapshot().page).toBeNull();
});

it('refreshes once when the same root stops and ignores selection changes and baseline idle', () => {
  const completed = vi.fn();
  const observe = trackEmployeeMemoryTurn(completed);
  observe({ root: 'a', running: false });
  observe({ root: 'a', running: true });
  observe({ root: 'b', running: false });
  observe({ root: 'b', running: true });
  observe(undefined);
  observe({ root: 'b', running: false });
  expect(completed).not.toHaveBeenCalled();
  observe({ root: 'b', running: true });
  observe({ root: 'b', running: true });
  observe({ root: 'b', running: false });
  observe({ root: 'b', running: false });
  expect(completed).toHaveBeenCalledOnce();
});
