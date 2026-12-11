import type { WorkbenchQueryScope } from '@allrice/ui/workbench';
import {
  MemoryAccessLost,
  memoryReadFailed,
  type MemoryList,
  type MemoryRow,
} from './employee-memory-client';

type Snapshot = {
  page: MemoryList | null;
  loading: boolean;
  revalidating: boolean;
  recheckingAccess: boolean;
  loadingMore: boolean;
  moreFailed: boolean;
  error: string;
  accessRevision: number;
};

const defaultFreshnessMs = 5_000;
const scopedFreshnessMs = 60_000;

export interface EmployeeMemoryListOptions {
  queryScope?: WorkbenchQueryScope;
  staleTimeMs?: number;
}

/** The panel and its pending indicator share one authorized list per owner scope. */
export function createEmployeeMemoryList(
  list: (signal?: AbortSignal, pendingCursor?: string) => Promise<MemoryList>,
  owner?: AbortSignal,
  options?: EmployeeMemoryListOptions,
) {
  const queryScope = options?.queryScope;
  const freshnessMs =
    options?.staleTimeMs ??
    (queryScope ? scopedFreshnessMs : defaultFreshnessMs);
  const abortedOnStart = Boolean(owner?.aborted || queryScope?.signal.aborted);
  const initialCached =
    !abortedOnStart && queryScope
      ? queryScope.getData<MemoryList>('memory-list')
      : undefined;
  const cachedUpdatedAt =
    initialCached && queryScope
      ? queryScope.getDataUpdatedAt('memory-list')
      : undefined;
  const cachedAgeMs =
    cachedUpdatedAt !== undefined
      ? Math.max(0, Date.now() - cachedUpdatedAt)
      : Infinity;
  let snapshot: Snapshot = {
    page: initialCached ?? null,
    loading: !abortedOnStart && !initialCached,
    revalidating: false,
    recheckingAccess: false,
    loadingMore: false,
    moreFailed: false,
    error: abortedOnStart ? memoryReadFailed : '',
    accessRevision: 0,
  };
  let pending:
    | {
        controller: AbortController;
        done: Promise<void>;
        reportErrors: boolean;
        cursor?: string;
        writeEpoch: number;
      }
    | undefined;
  let readAt =
    initialCached && Number.isFinite(cachedAgeMs)
      ? performance.now() - cachedAgeMs
      : -Infinity;
  let headStartedAt = readAt;
  let headRevision = 0;
  let writeEpoch = 0;
  let turnRevision = 0;
  let turnRefresh: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  function update(state: Partial<Snapshot>) {
    snapshot = { ...snapshot, ...state };
    listeners.forEach((listener) => listener());
  }
  function syncScopeCache(page: MemoryList | null) {
    if (!queryScope || queryScope.signal.aborted) return;
    if (page === null) {
      void queryScope.evict('memory-list').catch(() => {});
    } else {
      void queryScope.setData('memory-list', page).catch(() => {});
    }
  }
  function clear() {
    clearTimeout(turnRefresh);
    turnRefresh = undefined;
    writeEpoch += 1;
    pending?.controller.abort();
    readAt = -Infinity;
    syncScopeCache(null);
    update({
      page: null,
      loading: false,
      revalidating: false,
      recheckingAccess: false,
      loadingMore: false,
      moreFailed: false,
      error: memoryReadFailed,
      accessRevision: snapshot.accessRevision + 1,
    });
  }
  if (!abortedOnStart) {
    owner?.addEventListener('abort', clear, { once: true });
    if (queryScope && queryScope.signal !== owner) {
      queryScope.signal.addEventListener('abort', clear, { once: true });
    }
  }
  function hidePage() {
    update({
      page: null,
      revalidating: true,
      recheckingAccess: true,
      loadingMore: false,
      moreFailed: false,
    });
  }
  function sameCatalog(previous: MemoryList, next: MemoryList) {
    return (
      previous.counts.pending === next.counts.pending &&
      previous.pendingCatalogVersion === next.pendingCatalogVersion
    );
  }
  function applyOptimistic(
    updater: (page: MemoryList) => MemoryList,
  ): () => Promise<void> {
    const previous = snapshot.page;
    const appliedEpoch = ++writeEpoch;
    pending?.controller.abort();
    pending = undefined;
    if (!previous) {
      return async () => undefined;
    }
    const next = updater(previous);
    update({
      page: next,
      loading: false,
      error: '',
    });
    const scopeWrite =
      queryScope && !queryScope.signal.aborted
        ? queryScope.setData('memory-list', next).catch(() => undefined)
        : undefined;
    return async () => {
      if (owner?.aborted) return;
      if (writeEpoch === appliedEpoch) {
        writeEpoch += 1;
        update({ page: previous });
        const handle = await scopeWrite;
        if (handle) await handle.rollback().catch(() => undefined);
        else syncScopeCache(previous);
      }
    };
  }
  function request(
    signalOwner?: AbortSignal,
    {
      silent = true,
      recheckAccess = false,
      cursor,
    }: {
      silent?: boolean;
      recheckAccess?: boolean;
      cursor?: string;
    } = {},
  ) {
    if (signalOwner?.aborted || owner?.aborted) return;
    const reportErrors =
      recheckAccess || !silent || pending?.reportErrors === true;
    pending?.controller.abort();
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      ...(owner ? [owner] : []),
      ...(signalOwner ? [signalOwner] : []),
      ...(queryScope ? [queryScope.signal] : []),
    ]);
    const capturedEpoch = writeEpoch;
    if (cursor) {
      update({ loadingMore: true, moreFailed: false });
    } else {
      headStartedAt = performance.now();
      headRevision++;
      if (recheckAccess) hidePage();
      else if (reportErrors || snapshot.loadingMore || snapshot.moreFailed)
        update({
          revalidating: reportErrors,
          loadingMore: false,
          moreFailed: false,
        });
    }
    const done = (async () => {
      try {
        const result = await list(signal, cursor);
        // Monotonic writeEpoch guard: never let a slow read overwrite a newer optimistic write.
        if (signal.aborted || capturedEpoch !== writeEpoch) return;
        if (cursor) {
          const previous = snapshot.page;
          if (previous?.nextPendingCursor !== cursor) return;
          // A changed catalog can replace a loaded row without changing
          // the total. Re-read the head before combining those snapshots.
          if (!sameCatalog(previous, result)) {
            void request(signalOwner, { recheckAccess: true });
            return;
          }
          const rows = new Map(previous.pending.map((row) => [row.id, row]));
          for (const row of result.pending) rows.set(row.id, row);
          for (const row of result.active) rows.delete(row.id);
          const merged = { ...result, pending: [...rows.values()] };
          syncScopeCache(merged);
          update({ page: merged });
        } else {
          const previous = snapshot.page;
          const keepPending =
            previous &&
            result.pendingCatalogVersion !== undefined &&
            sameCatalog(previous, result);
          readAt = headStartedAt;
          const nextPage = keepPending
            ? {
                ...result,
                pending: previous.pending,
                nextPendingCursor: previous.nextPendingCursor,
              }
            : result;
          syncScopeCache(nextPage);
          update({
            page: nextPage,
            loading: false,
            recheckingAccess: false,
            error: '',
          });
        }
      } catch (cause) {
        if (signal.aborted || capturedEpoch !== writeEpoch) return;
        if (cause instanceof MemoryAccessLost) clear();
        else if (cursor) update({ moreFailed: true });
        else if (!snapshot.page || reportErrors)
          update({ loading: false, error: memoryReadFailed });
      }
    })().finally(() => {
      if (pending?.controller === controller) {
        pending = undefined;
        if (snapshot.revalidating || snapshot.loadingMore)
          update({ revalidating: false, loadingMore: false });
      }
      // A write receipt still waits for the current list if another refresh
      // supersedes its own request.
      else return pending?.done;
    });
    pending = {
      controller,
      done,
      reportErrors,
      cursor,
      writeEpoch: capturedEpoch,
    };
    return done;
  }
  return {
    signal: owner ?? queryScope?.signal,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    clear,
    optimisticConfirm(row: MemoryRow) {
      return applyOptimistic((page) => {
        if (!page.pending.some((item) => item.id === row.id)) return page;
        const confirmedRow: MemoryRow = {
          ...row,
          state: 'active',
          updatedAt: new Date().toISOString(),
        };
        return {
          ...page,
          pending: page.pending.filter((item) => item.id !== row.id),
          active: [
            confirmedRow,
            ...page.active.filter((item) => item.id !== row.id),
          ],
          counts: {
            ...page.counts,
            pending: Math.max(0, page.counts.pending - 1),
            active: page.counts.active + 1,
          },
        };
      });
    },
    optimisticRemove(row: MemoryRow) {
      return applyOptimistic((page) => {
        const wasPending = page.pending.some((item) => item.id === row.id);
        const wasActive = page.active.some((item) => item.id === row.id);
        if (!wasPending && !wasActive) return page;
        return {
          ...page,
          pending: page.pending.filter((item) => item.id !== row.id),
          active: page.active.filter((item) => item.id !== row.id),
          counts: {
            ...page.counts,
            pending: wasPending
              ? Math.max(0, page.counts.pending - 1)
              : page.counts.pending,
            active: wasActive
              ? Math.max(0, page.counts.active - 1)
              : page.counts.active,
          },
        };
      });
    },
    refresh(
      caller?: AbortSignal,
      { silent = true, joinInitial = false, recheckAccess = false } = {},
    ) {
      if (caller?.aborted || owner?.aborted) return;
      if (
        joinInitial &&
        snapshot.loading &&
        pending &&
        !pending.controller.signal.aborted
      )
        return pending.done;
      return request(caller, { silent, recheckAccess });
    },
    ensure(caller?: AbortSignal) {
      if (caller?.aborted || owner?.aborted) return;
      const reading = pending?.controller.signal.aborted ? undefined : pending;
      const now = performance.now();
      const fresh =
        snapshot.page && !snapshot.error && now - readAt < freshnessMs;
      if (fresh) return reading?.done;
      if (reading && !reading.cursor && now - headStartedAt < freshnessMs) {
        if (!queryScope && snapshot.page) hidePage();
        return reading.done;
      }
      // Scoped SWR refreshes in the background without blanking the list;
      // cross-window cookie swaps are fenced at 0ms by BroadcastChannel + focus.
      return request(caller, {
        silent: Boolean(queryScope && snapshot.page),
        recheckAccess: Boolean(!queryScope && snapshot.page),
      });
    },
    loadMore(caller?: AbortSignal) {
      if (caller?.aborted || owner?.aborted) return;
      if (pending && !pending.controller.signal.aborted) return pending.done;
      const cursor = snapshot.page?.nextPendingCursor;
      if (cursor) return request(caller, { cursor });
    },
    afterTurn() {
      if (owner?.aborted) return;
      turnRevision = headRevision;
      if (turnRefresh !== undefined) return;
      // Under scoped SWR (60s staleTime), afterTurn still refreshes promptly
      // after a completed turn so EmployeePanelsHeader red-dot stays live.
      const delayMs = queryScope
        ? Math.max(0, headStartedAt + defaultFreshnessMs - performance.now())
        : Math.max(0, headStartedAt + freshnessMs - performance.now());
      const timer = setTimeout(async () => {
        await pending?.done;
        if (turnRefresh !== timer) return;
        turnRefresh = undefined;
        // A read started after the latest completed turn already covers it.
        if (headRevision === turnRevision) void request();
      }, delayMs);
      turnRefresh = timer;
    },
  };
}

export type EmployeeMemoryListSource = ReturnType<
  typeof createEmployeeMemoryList
>;

/** Observe only a running-to-idle transition for the same authorized root. */
export function trackEmployeeMemoryTurn(completed: () => void) {
  let previous: { root: string; running: boolean } | undefined;
  return (next?: { root: string; running: boolean }) => {
    const finished =
      previous?.running && next?.root === previous.root && !next.running;
    previous = next;
    if (finished) completed();
  };
}
