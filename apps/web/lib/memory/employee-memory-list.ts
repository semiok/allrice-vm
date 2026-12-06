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
  error: string;
  accessRevision: number;
};

/** The panel and its pending indicator share the authorized list. */
export function createEmployeeMemoryList(
  list: (signal?: AbortSignal) => Promise<MemoryList>,
  owner?: AbortSignal,
) {
  let snapshot: Snapshot = {
    page: null,
    loading: true,
    revalidating: false,
    recheckingAccess: false,
    error: '',
    accessRevision: 0,
  };
  let pending:
    | {
        controller: AbortController;
        done: Promise<void>;
        reportErrors: boolean;
      }
    | undefined;
  const listeners = new Set<() => void>();
  function update(state: Partial<Snapshot>) {
    snapshot = { ...snapshot, ...state };
    listeners.forEach((listener) => listener());
  }
  function clear() {
    pending?.controller.abort();
    update({
      page: null,
      loading: false,
      revalidating: false,
      recheckingAccess: false,
      error: memoryReadFailed,
      accessRevision: snapshot.accessRevision + 1,
    });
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
      const reportErrors =
        recheckAccess || !silent || pending?.reportErrors === true;
      pending?.controller.abort();
      const controller = new AbortController();
      const signal = AbortSignal.any([
        controller.signal,
        ...(owner ? [owner] : []),
        ...(caller ? [caller] : []),
      ]);
      if (recheckAccess)
        update({ page: null, revalidating: true, recheckingAccess: true });
      else if (reportErrors && !snapshot.revalidating)
        update({ revalidating: true });
      const done = (async () => {
        try {
          const page = await list(signal);
          if (!signal.aborted)
            update({
              page,
              loading: false,
              recheckingAccess: false,
              error: '',
            });
        } catch (cause) {
          if (signal.aborted) return;
          if (cause instanceof MemoryAccessLost) clear();
          else if (!snapshot.page || reportErrors)
            update({ loading: false, error: memoryReadFailed });
        }
      })().finally(() => {
        if (pending?.controller === controller) {
          pending = undefined;
          if (snapshot.revalidating) update({ revalidating: false });
        }
        // A write receipt still waits for the current list if another refresh
        // supersedes its own request.
        else return pending?.done;
      });
      pending = { controller, done, reportErrors };
      return done;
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
