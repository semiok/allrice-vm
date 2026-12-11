import { expect, it, vi } from 'vitest';
import { createWorkbenchQueryDocument } from '@allrice/ui/workbench';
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

it('shares an in-flight and fresh head across opens and hides an expired page until rechecked', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  try {
    const list = vi
      .fn()
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(empty);
    const source = createEmployeeMemoryList(list);
    const first = source.ensure();
    expect(source.ensure()).toBe(first);
    await first;
    expect(source.ensure()).toBeUndefined();
    expect(list).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(5000);
    const expired = source.ensure();
    expect(source.getSnapshot()).toMatchObject({
      page: null,
      recheckingAccess: true,
    });
    await expired;
    expect(source.getSnapshot()).toMatchObject({
      page: empty,
      recheckingAccess: false,
    });
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('coalesces nearby completed turns and reads after the latest one', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  try {
    const list = vi
      .fn()
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(pending);
    const source = createEmployeeMemoryList(list);
    await source.ensure();
    source.afterTurn();
    await vi.advanceTimersByTimeAsync(1_000);
    source.afterTurn();
    expect(list).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(list).toHaveBeenCalledTimes(2);
    expect(source.getSnapshot().page).toEqual(pending);
    source.afterTurn();
    source.clear();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(list).toHaveBeenCalledTimes(2);
    expect(source.getSnapshot().page).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

const firstPage: MemoryList = {
  ...pending,
  counts: { ...pending.counts, pending: 2 },
  nextPendingCursor: 'cursor',
  pendingCatalogVersion: '0000000000000001',
};
const tailPage: MemoryList = {
  ...firstPage,
  pending: [{ ...pending.pending[0]!, id: 'tail' }],
  nextPendingCursor: null,
};

it('joins repeated page requests and retries a failed page without losing the head', async () => {
  const list = vi
    .fn()
    .mockResolvedValueOnce(firstPage)
    .mockRejectedValueOnce(Error('Unavailable'))
    .mockResolvedValueOnce(tailPage);
  const source = createEmployeeMemoryList(list);
  await source.ensure();
  const reading = source.loadMore();
  expect(source.loadMore()).toBe(reading);
  expect(source.getSnapshot()).toMatchObject({
    page: firstPage,
    loadingMore: true,
  });
  await reading;
  expect(source.getSnapshot()).toMatchObject({
    page: firstPage,
    loadingMore: false,
    moreFailed: true,
    error: '',
  });
  await source.loadMore();
  expect(list.mock.calls.slice(1).map((call) => call[1])).toEqual([
    'cursor',
    'cursor',
  ]);
  expect(source.getSnapshot()).toMatchObject({
    page: {
      nextPendingCursor: null,
      pending: [...firstPage.pending, ...tailPage.pending],
    },
    moreFailed: false,
  });
});

it('drops an old append when an authorized head refresh supersedes it', async () => {
  let resolve!: (page: MemoryList) => void;
  const late = new Promise<MemoryList>((done) => {
    resolve = done;
  });
  const list = vi
    .fn()
    .mockResolvedValueOnce(firstPage)
    .mockReturnValueOnce(late)
    .mockResolvedValueOnce(empty);
  const source = createEmployeeMemoryList(list);
  await source.ensure();
  const append = source.loadMore();
  await source.refresh(undefined, { recheckAccess: true });
  resolve(tailPage);
  await append;
  expect(source.getSnapshot()).toMatchObject({
    page: empty,
    loadingMore: false,
  });
});

it('hides an expired head on reopen even when a continuation is pending', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  try {
    let resolve!: (page: MemoryList) => void;
    const late = new Promise<MemoryList>((done) => {
      resolve = done;
    });
    const list = vi
      .fn()
      .mockResolvedValueOnce(firstPage)
      .mockReturnValueOnce(late)
      .mockRejectedValueOnce(Error('Unavailable'));
    const source = createEmployeeMemoryList(list);
    await source.ensure();
    vi.advanceTimersByTime(5000);
    const append = source.loadMore();
    const reopened = source.ensure();
    expect(source.ensure()).toBe(reopened);
    expect(reopened).not.toBe(append);
    expect(source.getSnapshot()).toMatchObject({
      page: null,
      recheckingAccess: true,
    });
    expect(list.mock.calls[1]?.[0].aborted).toBe(true);
    expect(list.mock.calls[2]?.[1]).toBeUndefined();
    await reopened;
    resolve(tailPage);
    await append;
    expect(source.getSnapshot().page).toBeNull();
    expect(source.getSnapshot().error).not.toBe('');
  } finally {
    vi.useRealTimers();
  }
});

it('restarts an old pending head rather than sharing it on reopen', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  try {
    let resolve!: (page: MemoryList) => void;
    const late = new Promise<MemoryList>((done) => {
      resolve = done;
    });
    const list = vi
      .fn()
      .mockResolvedValueOnce(firstPage)
      .mockReturnValueOnce(late)
      .mockResolvedValueOnce(empty);
    const source = createEmployeeMemoryList(list);
    await source.ensure();
    const slow = source.refresh();
    vi.advanceTimersByTime(5000);
    const reopened = source.ensure();
    expect(reopened).not.toBe(slow);
    expect(source.getSnapshot().page).toBeNull();
    expect(list.mock.calls[1]?.[0].aborted).toBe(true);
    resolve(firstPage);
    await Promise.all([slow, reopened]);
    expect(source.getSnapshot().page).toEqual(empty);
    expect(list).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps loaded pages on an unchanged head refresh', async () => {
  const source = createEmployeeMemoryList(
    vi
      .fn()
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(tailPage)
      .mockResolvedValueOnce(firstPage),
  );
  await source.ensure();
  await source.loadMore();
  await source.refresh();
  expect(source.getSnapshot().page?.pending).toEqual([
    ...firstPage.pending,
    ...tailPage.pending,
  ]);
  expect(source.getSnapshot().page?.nextPendingCursor).toBeNull();
});

it('discards loaded pages on an equal-count replacement', async () => {
  const changedTail = {
    ...tailPage,
    pendingCatalogVersion: '0000000000000002',
  };
  const replacement = {
    ...firstPage,
    pending: [{ ...firstPage.pending[0]!, id: 'replacement' }],
    pendingCatalogVersion: changedTail.pendingCatalogVersion,
  };
  const source = createEmployeeMemoryList(
    vi
      .fn()
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(changedTail)
      .mockResolvedValueOnce(replacement),
  );
  await source.ensure();
  await source.loadMore();
  expect(source.getSnapshot().page).toEqual(replacement);
});

it('clears derived pages on lost access during continuation', async () => {
  const source = createEmployeeMemoryList(
    vi
      .fn()
      .mockResolvedValueOnce(firstPage)
      .mockRejectedValueOnce(new MemoryAccessLost(403)),
  );
  await source.ensure();
  await source.loadMore();
  expect(source.getSnapshot()).toMatchObject({
    page: null,
    loadingMore: false,
    moreFailed: false,
    accessRevision: 1,
  });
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

it('guards optimistic confirm and remove against stale slow reads via writeEpoch and rolls back on failure (CARBON-REVIEW Mandatory Test #3)', async () => {
  const controller = new AbortController();
  const doc = createWorkbenchQueryDocument(
    {
      documentGeneration: '00000000-0000-4000-8000-000000000012',
      organizationId: '00000000-0000-4000-8000-000000000010',
      personId: '00000000-0000-4000-8000-000000000011',
    },
    controller.signal,
  );
  const queryScope = doc.openEmployeeScope(
    {
      workspaceId: pending.workspaceId,
      employeeInstanceId: pending.instanceId,
      moduleId: 'employee',
    },
    controller.signal,
  );
  try {
    let resolveSlowRead!: (page: MemoryList) => void;
    const slowRead = new Promise<MemoryList>((done) => {
      resolveSlowRead = done;
    });
    const list = vi
      .fn()
      .mockResolvedValueOnce(pending)
      .mockReturnValueOnce(slowRead);
    const source = createEmployeeMemoryList(list, undefined, {
      queryScope,
      staleTimeMs: 60_000,
    });
    await source.ensure();
    expect(source.getSnapshot().page?.counts).toMatchObject({
      active: 0,
      pending: 1,
    });

    // Start slow read R1 that will return pre-write stale `pending`.
    const r1 = source.refresh();
    // Apply optimistic confirm W1 while R1 is in flight -> bumps writeEpoch immediately.
    const rollbackConfirm = source.optimisticConfirm(pending.pending[0]!);
    expect(source.getSnapshot().page?.counts).toMatchObject({
      active: 1,
      pending: 0,
    });
    expect(source.getSnapshot().page?.active[0]?.id).toBe(
      pending.pending[0]!.id,
    );

    // Release slow stale R1 -> must NOT overwrite optimistic state!
    resolveSlowRead(pending);
    await r1;
    expect(source.getSnapshot().page?.counts).toMatchObject({
      active: 1,
      pending: 0,
    });

    // Simulate 500/409 server error -> rollback restores original pending state
    // AND rolls back the shared queryScope cache.
    await rollbackConfirm();
    expect(source.getSnapshot().page?.counts).toMatchObject({
      active: 0,
      pending: 1,
    });
    expect(source.getSnapshot().page?.pending[0]?.id).toBe(
      pending.pending[0]!.id,
    );
    expect(queryScope.getData<MemoryList>('memory-list')?.counts).toMatchObject(
      {
        active: 0,
        pending: 1,
      },
    );

    // Optimistic remove + async rollback restores both snapshot and queryScope.
    const rollbackRemove = source.optimisticRemove(pending.pending[0]!);
    expect(source.getSnapshot().page?.counts.pending).toBe(0);
    expect(source.getSnapshot().page?.pending).toHaveLength(0);
    await rollbackRemove();
    expect(source.getSnapshot().page?.counts.pending).toBe(1);
    expect(source.getSnapshot().page?.pending).toHaveLength(1);
    expect(queryScope.getData<MemoryList>('memory-list')?.counts.pending).toBe(
      1,
    );
  } finally {
    controller.abort();
  }
});

it('serves 60s SWR without blanking yet still runs prompt afterTurn refresh at 5s to light up the pending red dot (CARBON-REVIEW Mandatory Test #5)', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const controller = new AbortController();
  const doc = createWorkbenchQueryDocument(
    {
      documentGeneration: '00000000-0000-4000-8000-000000000022',
      organizationId: '00000000-0000-4000-8000-000000000020',
      personId: '00000000-0000-4000-8000-000000000021',
    },
    controller.signal,
  );
  const queryScope = doc.openEmployeeScope(
    {
      workspaceId: pending.workspaceId,
      employeeInstanceId: pending.instanceId,
      moduleId: 'employee',
    },
    controller.signal,
  );
  try {
    const list = vi
      .fn()
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(pending);
    const source = createEmployeeMemoryList(list, undefined, {
      queryScope,
      staleTimeMs: 60_000,
    });
    await source.ensure();
    expect(source.getSnapshot().page?.counts.pending).toBe(0);

    // Within 60s SWR window, reopening hits cache with 0 extra fetches and no blanking.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(source.ensure()).toBeUndefined();
    expect(list).toHaveBeenCalledTimes(1);
    expect(source.getSnapshot().page).toEqual(empty);

    // Turn finishes inside the 60s SWR window -> afterTurn refreshes promptly at 5s!
    source.afterTurn();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(list).toHaveBeenCalledTimes(2);
    expect(source.getSnapshot().page?.counts.pending).toBe(1);
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});

it('clears cached memories at 0ms when cross-module denyScope aborts queryScope and respects aged initialCached timestamps', async () => {
  vi.useFakeTimers({
    toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'],
  });
  const controller = new AbortController();
  const doc = createWorkbenchQueryDocument(
    {
      documentGeneration: '00000000-0000-4000-8000-000000000032',
      organizationId: '00000000-0000-4000-8000-000000000030',
      personId: '00000000-0000-4000-8000-000000000031',
    },
    controller.signal,
  );
  const queryScope = doc.openEmployeeScope(
    {
      workspaceId: pending.workspaceId,
      employeeInstanceId: pending.instanceId,
      moduleId: 'employee',
    },
    controller.signal,
  );
  try {
    await queryScope.setData('memory-list', pending);
    // Advance wall clock beyond 60s SWR threshold before hydrating a new list.
    await vi.advanceTimersByTimeAsync(70_000);
    const list = vi.fn().mockResolvedValue(empty);
    const source = createEmployeeMemoryList(list, undefined, {
      queryScope,
      staleTimeMs: 60_000,
    });
    // Aged initial cache renders immediately without blanking, yet triggers SWR on ensure().
    expect(source.getSnapshot().page?.counts.pending).toBe(1);
    await source.ensure();
    expect(list).toHaveBeenCalledTimes(1);
    expect(source.getSnapshot().page?.counts.pending).toBe(0);

    // Cross-module employee denial aborts queryScope -> clears snapshot at 0ms.
    const notified = vi.fn();
    source.subscribe(notified);
    const revBefore = source.getSnapshot().accessRevision;
    doc.denyScope('employee', {
      workspaceId: pending.workspaceId,
      employeeInstanceId: pending.instanceId,
    });
    expect(source.getSnapshot().page).toBeNull();
    expect(source.getSnapshot().accessRevision).toBe(revBefore + 1);
    expect(notified).toHaveBeenCalled();
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});
