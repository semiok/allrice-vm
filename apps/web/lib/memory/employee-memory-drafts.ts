import type { MemoryRow } from './employee-memory-client';
import type { EmployeeMemoryDraft } from './employee-memory-page-writes';

type DraftChange =
  | { type: 'saved'; draft: EmployeeMemoryDraft }
  | {
      type: 'save-failed';
      draft: EmployeeMemoryDraft;
      message: string;
      conflict: boolean;
    }
  | { type: 'write-state' }
  | { type: 'refresh'; conflictId?: string }
  | { type: 'recheck-access' }
  | { type: 'revoked' };
export type EmployeeMemoryDraftPort = {
  readDraft?(row?: MemoryRow | null): EmployeeMemoryDraft | null;
  writeDraft?(draft: EmployeeMemoryDraft | null, row?: MemoryRow | null): void;
  confirmDraft?(draft: EmployeeMemoryDraft): void;
  failDraft?(
    draft: EmployeeMemoryDraft,
    message: string,
    conflict?: boolean,
  ): void;
  readDraftError?(draft: EmployeeMemoryDraft): string | undefined;
  isSaving?(row: MemoryRow | null): boolean;
  beginSave?(draft: EmployeeMemoryDraft): (() => void) | null;
  subscribeDrafts?(listener: (change: DraftChange) => void): () => void;
};

/** One in-memory store per authorized employee. Each draft keeps its own CAS. */
export function createEmployeeMemoryDrafts() {
  const drafts = new Map<string | null, EmployeeMemoryDraft>();
  const failures = new WeakMap<EmployeeMemoryDraft, string>();
  const pending = new Map<string | null, symbol>();
  const listeners = new Set<(change: DraftChange) => void>();
  const notify = (change: DraftChange) =>
    listeners.forEach((listener) => listener(change));
  return {
    readDraft(row?: MemoryRow | null) {
      return row === undefined
        ? ([...drafts.values()].at(-1) ?? null)
        : (drafts.get(row?.id ?? null) ?? null);
    },
    writeDraft(draft: EmployeeMemoryDraft | null, row?: MemoryRow | null) {
      const key = (draft ? draft.row : row)?.id ?? null;
      drafts.delete(key);
      if (draft) drafts.set(key, draft);
    },
    confirmDraft(draft: EmployeeMemoryDraft) {
      const key = draft.row?.id ?? null;
      if (drafts.get(key) !== draft) return;
      drafts.delete(key);
      notify({ type: 'saved', draft });
    },
    failDraft(draft: EmployeeMemoryDraft, message: string, conflict = false) {
      if (drafts.get(draft.row?.id ?? null) !== draft) return;
      failures.set(draft, message);
      notify({ type: 'save-failed', draft, message, conflict });
    },
    readDraftError: (draft: EmployeeMemoryDraft) => failures.get(draft),
    isSaving(row: MemoryRow | null) {
      return pending.has(row?.id ?? null);
    },
    beginSave(draft: EmployeeMemoryDraft) {
      const key = draft.row?.id ?? null;
      if (drafts.get(key) !== draft || pending.has(key)) return null;
      failures.delete(draft);
      const lock = Symbol();
      pending.set(key, lock);
      notify({ type: 'write-state' });
      return () => {
        if (pending.get(key) !== lock) return;
        pending.delete(key);
        notify({ type: 'write-state' });
      };
    },
    subscribeDrafts(listener: (change: DraftChange) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh(conflictId?: string) {
      notify({ type: 'refresh', conflictId });
    },
    recheckAccess() {
      notify({ type: 'recheck-access' });
    },
    pruneDrafts(visible: ReadonlySet<string>) {
      for (const id of drafts.keys())
        if (id !== null && !visible.has(id)) drafts.delete(id);
    },
    clear() {
      drafts.clear();
      pending.clear();
      notify({ type: 'revoked' });
    },
  };
}

export type EmployeeMemoryDrafts = ReturnType<
  typeof createEmployeeMemoryDrafts
>;

/** Owns the memory UI for one authenticated workbench document. */
export function createEmployeeMemoryDraftDirectory(scopeId: string) {
  const lifetime = new AbortController();
  const employees = new Map<string, EmployeeMemoryDrafts>();
  function prune(active: ReadonlySet<string>) {
    for (const [id, drafts] of employees) {
      if (active.has(id)) continue;
      drafts.clear();
      employees.delete(id);
    }
  }
  return {
    scopeId,
    signal: lifetime.signal,
    drafts(id: string) {
      const current = employees.get(id);
      if (current) return current;
      const store = createEmployeeMemoryDrafts();
      if (!lifetime.signal.aborted) employees.set(id, store);
      return store;
    },
    prune,
    clear() {
      for (const drafts of employees.values()) drafts.clear();
    },
    forget(id: string) {
      employees.get(id)?.clear();
      employees.delete(id);
    },
    requireSignIn() {
      lifetime.abort();
      prune(new Set());
    },
  };
}
export type EmployeeMemoryDraftDirectory = ReturnType<
  typeof createEmployeeMemoryDraftDirectory
>;
