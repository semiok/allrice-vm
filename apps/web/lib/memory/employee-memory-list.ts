import {
  MemoryAccessLost,
  memoryReadFailed,
  type MemoryList,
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

const freshnessMs = 5_000;

/** The panel and its pending indicator share one authorized list per owner scope. */
export function createEmployeeMemoryList(
  list: (signal?: AbortSignal, pendingCursor?: string) => Promise<MemoryList>,
  owner?: AbortSignal,
) {
  let snapshot: Snapshot = {
    page: null,
    loading: true,
    revalidating: false,
    recheckingAccess: false,
    loadingMore: false,
    moreFailed: false,
    error: '',
    accessRevision: 0,
  };
  let pending:
    | {
        controller: AbortController;
        done: Promise<void>;
        reportErrors: boolean;
        cursor?: string;
      }
    | undefined;
  let readAt = -Infinity;
  let headStartedAt = -Infinity;
  let headRevision = 0;
  let turnRevision = 0;
  let turnRefresh: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  function update(state: Partial<Snapshot>) {
    snapshot = { ...snapshot, ...state };
    listeners.forEach((listener) => listener());
  }
  function clear() {
    clearTimeout(turnRefresh);
    turnRefresh = undefined;
    pending?.controller.abort();
    readAt = -Infinity;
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
    ]);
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
        if (signal.aborted) return;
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
          update({ page: { ...result, pending: [...rows.values()] } });
        } else {
          const previous = snapshot.page;
          const keepPending =
            previous &&
            result.pendingCatalogVersion !== undefined &&
            sameCatalog(previous, result);
          readAt = headStartedAt;
          update({
            page: keepPending
              ? {
                  ...result,
                  pending: previous.pending,
                  nextPendingCursor: previous.nextPendingCursor,
                }
              : result,
            loading: false,
            recheckingAccess: false,
            error: '',
          });
        }
      } catch (cause) {
        if (signal.aborted) return;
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
    pending = { controller, done, reportErrors, cursor };
    return done;
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    clear,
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
        if (snapshot.page) hidePage();
        return reading.done;
      }
      return request(caller, { recheckAccess: Boolean(snapshot.page) });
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
      const timer = setTimeout(
        async () => {
          await pending?.done;
          if (turnRefresh !== timer) return;
          turnRefresh = undefined;
          // A read started after the latest completed turn already covers it.
          if (headRevision === turnRevision) void request();
        },
        Math.max(0, headStartedAt + freshnessMs - performance.now()),
      );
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
