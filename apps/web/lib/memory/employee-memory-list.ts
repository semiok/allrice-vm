import {
  MemoryAccessLost,
  memoryReadFailed,
  type MemoryList,
} from './employee-memory-client';

type Snapshot = {
  page: MemoryList | null;
  loading: boolean;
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
    error: '',
    accessRevision: 0,
  };
  let pending: AbortController | undefined;
  const listeners = new Set<() => void>();
  function update(state: Partial<Snapshot>) {
    snapshot = { ...snapshot, ...state };
    listeners.forEach((listener) => listener());
  }
  function clear() {
    pending?.abort();
    update({
      page: null,
      loading: false,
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
    async refresh(caller?: AbortSignal) {
      if (caller?.aborted || owner?.aborted) return;
      pending?.abort();
      const request = (pending = new AbortController());
      const signal = AbortSignal.any([
        request.signal,
        ...(owner ? [owner] : []),
        ...(caller ? [caller] : []),
      ]);
      if (!snapshot.page && !snapshot.error) update({ loading: true });
      try {
        const page = await list(signal);
        if (!signal.aborted) update({ page, loading: false, error: '' });
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof MemoryAccessLost) clear();
        else if (!snapshot.page)
          update({ loading: false, error: memoryReadFailed });
      } finally {
        if (pending === request) pending = undefined;
      }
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
