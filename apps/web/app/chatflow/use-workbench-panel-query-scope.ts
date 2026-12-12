'use client';

import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import {
  createWorkbenchQueryDocument,
  useOptionalWorkbenchQueryScope,
  type WorkbenchInfiniteData,
  type WorkbenchKeyPart,
  type WorkbenchQueryDocument,
  type WorkbenchQueryLru,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import { panelFailure } from '../../lib/chatflow/reference-selection';
import type { WorkbenchDeliverable } from '@allrice/contracts';
import type { WorkbenchDeliverablesActionsCatalog } from '../../lib/chatflow/workbench-file-actions';

export const WORKBENCH_LIST_STALE_MS = 30_000;
export const WORKBENCH_LIST_GC_MS = 10 * 60_000;
export const WORKBENCH_OPTIONS_STALE_MS = 5 * 60_000;
export const WORKBENCH_PREVIEW_STALE_MS = 5 * 60_000;
export const WORKBENCH_PREVIEW_GC_MS = 15 * 60_000;
export const WORKBENCH_PREVIEW_LRU_LIMIT = 16;

export const WORKBENCH_FILES_RESOURCE = 'deliverables';
export const WORKBENCH_FILE_DETAIL_RESOURCE = 'deliverable-detail';
export const WORKBENCH_FILE_PREVIEW_RESOURCE = 'deliverable-preview';
export const ENTERPRISE_MATERIALS_RESOURCE = 'enterprise-materials';
export const MATERIAL_PREVIEW_RESOURCE = 'material-preview';
export const PUBLICATION_OPTIONS_RESOURCE = 'publication-options';

export function deliverablesQueryParams(
  category: 'all' | 'artifact' | 'upload' | 'favorite',
  employeeId: string,
  query: string,
): readonly WorkbenchKeyPart[] {
  return [category, employeeId, query];
}

export function materialsQueryParams(
  category: 'all' | 'company' | 'departments' | 'mine',
  query: string,
  locatedSourceId?: string,
): readonly WorkbenchKeyPart[] {
  return [category, query, locatedSourceId ?? null];
}

let localDocSeq = 0;
let clientSeq = 0;
const clientIds = new WeakMap<object, number>();

function clientIdentity(client: unknown): number {
  if (!client || typeof client !== 'object') return 0;
  let id = clientIds.get(client);
  if (id === undefined) {
    id = ++clientSeq;
    clientIds.set(client, id);
  }
  return id;
}

/**
 * Resolves the admitted WorkbenchQueryScope (explicit prop or provider context),
 * or falls back to a strictly isolated local scope for standalone test mounts.
 * Never falls back when an explicit admitted scope has been aborted/revoked.
 */
export function useWorkbenchPanelQueryScope(input: {
  queryScope?: WorkbenchQueryScope;
  ownerKey: string;
  workspaceId: string;
  viewerId?: string;
  moduleId: string;
  headers?: Record<string, string>;
  dataClient?: unknown;
}): WorkbenchQueryScope {
  const inherited = useOptionalWorkbenchQueryScope();
  const provided = input.queryScope ?? inherited ?? undefined;

  const localKey = provided
    ? ''
    : JSON.stringify([
        input.ownerKey,
        input.workspaceId,
        input.viewerId ?? '',
        input.moduleId,
        input.headers ?? null,
        clientIdentity(input.dataClient),
      ]);
  const ownedRef = useRef<{
    key: string;
    doc: WorkbenchQueryDocument;
    scope: WorkbenchQueryScope;
  } | null>(null);

  if (!provided && (!ownedRef.current || ownedRef.current.key !== localKey)) {
    ownedRef.current?.doc.dispose();
    const doc = createWorkbenchQueryDocument(
      {
        documentGeneration: `panel-local-${++localDocSeq}`,
        organizationId: 'panel-local',
        personId: input.viewerId?.trim() || 'panel-viewer',
      },
      new AbortController().signal,
    );
    const scope = doc.openWorkspaceScope(
      {
        workspaceId: input.workspaceId?.trim() || 'panel-workspace',
        moduleId: input.moduleId,
      },
      doc.signal,
    );
    ownedRef.current = { key: localKey, doc, scope };
  }

  // StrictMode replays effects synchronously. Dispose only if this exact
  // owner was not reclaimed. Login loss is terminal for the same local key.
  const lease = useRef(0);
  useEffect(() => {
    const token = ++lease.current;
    const current = ownedRef.current;
    if (!current) return;
    if (provided) {
      current.doc.dispose();
      ownedRef.current = null;
      return;
    }
    return () =>
      queueMicrotask(() => {
        if (lease.current === token && ownedRef.current === current) {
          current.doc.dispose();
          ownedRef.current = null;
        }
      });
  }, [provided, localKey]);

  return provided ?? ownedRef.current!.scope;
}

const previewLrus = new WeakMap<WorkbenchQueryScope, WorkbenchQueryLru>();

/** Single bounded 16-entry LRU per admitted query scope for immutable previews. */
export function previewLruForScope(
  scope: WorkbenchQueryScope,
): WorkbenchQueryLru {
  let lru = previewLrus.get(scope);
  if (!lru) {
    lru = scope.createLru(WORKBENCH_PREVIEW_LRU_LIMIT);
    previewLrus.set(scope, lru);
    scope.signal.addEventListener(
      'abort',
      () => {
        previewLrus.delete(scope);
      },
      { once: true },
    );
  }
  return lru;
}

export interface PendingDeliverableFavorite {
  favorite: boolean;
  file?: WorkbenchDeliverable;
  quotable?: boolean;
}

interface PendingFavoritesStore {
  entries: Map<string, PendingDeliverableFavorite>;
  writeSeqs: Map<string, number>;
  nextWriteSeq: number;
  version: number;
  listeners: Set<() => void>;
}

const pendingFavoritesByScope = new WeakMap<
  WorkbenchQueryScope,
  PendingFavoritesStore
>();

function getPendingFavoritesStore(
  scope: WorkbenchQueryScope,
): PendingFavoritesStore {
  let store = pendingFavoritesByScope.get(scope);
  if (!store) {
    store = {
      entries: new Map(),
      writeSeqs: new Map(),
      nextWriteSeq: 0,
      version: 0,
      listeners: new Set(),
    };
    pendingFavoritesByScope.set(scope, store);
    scope.signal.addEventListener(
      'abort',
      () => {
        if (!store) return;
        store.entries.clear();
        store.writeSeqs.clear();
        store.version += 1;
        for (const listener of [...store.listeners]) listener();
        store.listeners.clear();
        pendingFavoritesByScope.delete(scope);
      },
      { once: true },
    );
  }
  return store;
}

function notifyPendingFavorites(store: PendingFavoritesStore) {
  store.version += 1;
  for (const listener of [...store.listeners]) listener();
}

export function getPendingDeliverableFavorites(
  scope: WorkbenchQueryScope,
): ReadonlyMap<string, PendingDeliverableFavorite> {
  if (scope.signal.aborted) return new Map();
  return getPendingFavoritesStore(scope).entries;
}

export function usePendingDeliverableFavoritesVersion(
  scope: WorkbenchQueryScope,
): number {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (scope.signal.aborted) return () => {};
      const store = getPendingFavoritesStore(scope);
      store.listeners.add(listener);
      return () => {
        store.listeners.delete(listener);
      };
    },
    [scope],
  );
  const getSnapshot = useCallback(
    () => (scope.signal.aborted ? -1 : getPendingFavoritesStore(scope).version),
    [scope],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function setPendingDeliverableFavorite(
  scope: WorkbenchQueryScope,
  objectId: string,
  entry: PendingDeliverableFavorite,
) {
  if (scope.signal.aborted) return;
  const store = getPendingFavoritesStore(scope);
  store.entries.set(objectId, entry);
  notifyPendingFavorites(store);
}

export function clearPendingDeliverableFavorite(
  scope: WorkbenchQueryScope,
  objectId: string,
) {
  const store = pendingFavoritesByScope.get(scope);
  if (!store || !store.entries.delete(objectId)) return;
  notifyPendingFavorites(store);
}

export function clearAllPendingDeliverableFavorites(
  scope: WorkbenchQueryScope,
) {
  const store = pendingFavoritesByScope.get(scope);
  if (!store || store.entries.size === 0) return;
  store.entries.clear();
  notifyPendingFavorites(store);
}

export function beginDeliverableFavoriteWrite(
  scope: WorkbenchQueryScope,
  objectId: string,
): number {
  if (scope.signal.aborted) return 0;
  const store = getPendingFavoritesStore(scope);
  const seq = ++store.nextWriteSeq;
  store.writeSeqs.set(objectId, seq);
  return seq;
}

export function isLatestDeliverableFavoriteWrite(
  scope: WorkbenchQueryScope,
  objectId: string,
  seq: number,
): boolean {
  if (scope.signal.aborted || seq <= 0) return false;
  return pendingFavoritesByScope.get(scope)?.writeSeqs.get(objectId) === seq;
}

export function getWorkbenchErrorStatus(cause: unknown): number | undefined {
  return panelFailure(cause).status;
}

export function isWorkbenchReadDeniedStatus(cause: unknown): boolean {
  const status = getWorkbenchErrorStatus(cause);
  return status === 401 || status === 403 || status === 404;
}

/**
 * Clears cached deliverables list, detail, preview, LRU, and pending favorite
 * state when any read/write entry point observes an access denial.
 * On 401 login loss, terminates the entire owning document via `denyLogin()`
 * and notifies `onAuthStatus(401)` instead of per-resource clearing.
 */
export function clearDeliverablesScopeOnDenial(
  scope: WorkbenchQueryScope,
  options?: {
    status?: number;
    cause?: unknown;
    onAuthStatus?: (status: number) => void;
    excludeListParams?: readonly WorkbenchKeyPart[];
    objectId?: string;
  },
) {
  if (scope.signal.aborted) return;
  const status = options?.status ?? getWorkbenchErrorStatus(options?.cause);
  if (status === 401) {
    clearAllPendingDeliverableFavorites(scope);
    scope.denyLogin();
    options?.onAuthStatus?.(401);
    return;
  }
  if (options?.excludeListParams) {
    scope.clearData(WORKBENCH_FILES_RESOURCE, ...options.excludeListParams);
    scope.evictResource(WORKBENCH_FILES_RESOURCE, {
      excludeParams: options.excludeListParams,
    });
  } else {
    scope.clearResourceData(WORKBENCH_FILES_RESOURCE);
    scope.evictResource(WORKBENCH_FILES_RESOURCE);
  }
  if (options?.objectId) {
    clearPendingDeliverableFavorite(scope, options.objectId);
    void scope
      .evict(WORKBENCH_FILE_DETAIL_RESOURCE, options.objectId)
      .catch(() => {});
    scope.evictResource(WORKBENCH_FILE_PREVIEW_RESOURCE, {
      predicate: (params) => params[0] === options.objectId,
    });
    previewLruForScope(scope).deleteMatching(
      WORKBENCH_FILE_PREVIEW_RESOURCE,
      (params) => params[0] === options.objectId,
    );
  } else {
    clearAllPendingDeliverableFavorites(scope);
    scope.evictResource(WORKBENCH_FILE_DETAIL_RESOURCE);
    scope.evictResource(WORKBENCH_FILE_PREVIEW_RESOURCE);
    previewLruForScope(scope).clear();
  }
}

/**
 * Clears cached enterprise materials list and preview entries when any read
 * entry point observes an access denial.
 * On 401 login loss, terminates the entire owning document via `denyLogin()`
 * and notifies `onAuthStatus(401)` instead of per-resource clearing.
 */
export function clearMaterialsScopeOnDenial(
  scope: WorkbenchQueryScope,
  options?: {
    status?: number;
    cause?: unknown;
    onAuthStatus?: (status: number) => void;
    excludeListParams?: readonly WorkbenchKeyPart[];
    revisionId?: string;
  },
) {
  if (scope.signal.aborted) return;
  const status = options?.status ?? getWorkbenchErrorStatus(options?.cause);
  if (status === 401) {
    scope.denyLogin();
    options?.onAuthStatus?.(401);
    return;
  }
  if (options?.excludeListParams) {
    scope.clearData(
      ENTERPRISE_MATERIALS_RESOURCE,
      ...options.excludeListParams,
    );
    scope.evictResource(ENTERPRISE_MATERIALS_RESOURCE, {
      excludeParams: options.excludeListParams,
    });
  } else {
    scope.clearResourceData(ENTERPRISE_MATERIALS_RESOURCE);
    scope.evictResource(ENTERPRISE_MATERIALS_RESOURCE);
  }
  if (options?.revisionId) {
    scope.evictResource(MATERIAL_PREVIEW_RESOURCE, {
      predicate: (params) => params[0] === options.revisionId,
    });
    previewLruForScope(scope).deleteMatching(
      MATERIAL_PREVIEW_RESOURCE,
      (params) => params[0] === options.revisionId,
    );
  } else {
    scope.evictResource(MATERIAL_PREVIEW_RESOURCE);
    previewLruForScope(scope).clear();
  }
}

export interface DeliverableDetailCacheEntry {
  file: WorkbenchDeliverable;
  quotable: boolean;
  publicationViewerId?: string;
}

export async function applyDeliverableFavoriteToScope(
  scope: WorkbenchQueryScope,
  input: {
    objectId: string;
    favorite: boolean;
    file?: WorkbenchDeliverable;
    quotable?: boolean;
    writeSeq?: number;
  },
): Promise<{ rollback(): Promise<void> }> {
  if (scope.signal.aborted) {
    return { rollback: async () => undefined };
  }
  const latest = () =>
    !scope.signal.aborted &&
    (input.writeSeq === undefined ||
      isLatestDeliverableFavoriteWrite(scope, input.objectId, input.writeSeq));
  let resolvedFile = input.file;
  let resolvedQuotable = input.quotable;

  // Capture item metadata from detail cache if caller didn't pass the full file.
  const existingDetail = scope.getData<DeliverableDetailCacheEntry>(
    WORKBENCH_FILE_DETAIL_RESOURCE,
    input.objectId,
  );
  if (!resolvedFile && existingDetail?.file) {
    resolvedFile = existingDetail.file;
    resolvedQuotable ??= existingDetail.quotable;
  }

  setPendingDeliverableFavorite(scope, input.objectId, {
    favorite: input.favorite,
    file: resolvedFile
      ? { ...resolvedFile, favorite: input.favorite }
      : undefined,
    quotable: resolvedQuotable,
  });

  const batch = await scope.setResourceData<
    WorkbenchInfiniteData<WorkbenchDeliverablesActionsCatalog, string | null>
  >(WORKBENCH_FILES_RESOURCE, (previous, params) => {
    const category = params[0];
    const queryText = typeof params[2] === 'string' ? params[2] : '';
    // Remember item metadata from any already-loaded page so favorite tab can insert it.
    if (!resolvedFile) {
      for (const page of previous.pages) {
        const hit = page.files.find((f) => f.objectId === input.objectId);
        if (hit) {
          resolvedFile = hit;
          resolvedQuotable ??= page.quotableFileIds.includes(hit.objectId);
          break;
        }
      }
    }
    const nextPages = previous.pages.map((page, pageIndex) => {
      if (category === 'favorite') {
        if (input.favorite) {
          const alreadyPresent = previous.pages.some((p) =>
            p.files.some((f) => f.objectId === input.objectId),
          );
          if (alreadyPresent) {
            return {
              ...page,
              files: page.files.map((f) =>
                f.objectId === input.objectId ? { ...f, favorite: true } : f,
              ),
            };
          }
          if (pageIndex === 0 && resolvedFile && !queryText) {
            const updatedFile: WorkbenchDeliverable = {
              ...resolvedFile,
              favorite: true,
            };
            return {
              ...page,
              files: [updatedFile, ...page.files],
              quotableFileIds:
                resolvedQuotable &&
                !page.quotableFileIds.includes(input.objectId)
                  ? [...page.quotableFileIds, input.objectId]
                  : page.quotableFileIds,
            };
          }
          return page;
        }
        return {
          ...page,
          files: page.files.filter((f) => f.objectId !== input.objectId),
        };
      }
      if (!page.files.some((f) => f.objectId === input.objectId)) return page;
      return {
        ...page,
        files: page.files.map((f) =>
          f.objectId === input.objectId
            ? { ...f, favorite: input.favorite }
            : f,
        ),
      };
    });
    return { ...previous, pages: nextPages };
  });

  // Update pending map if we discovered file metadata from cached list pages.
  if (!latest()) return { rollback: async () => undefined };
  if (resolvedFile) {
    setPendingDeliverableFavorite(scope, input.objectId, {
      favorite: input.favorite,
      file: { ...resolvedFile, favorite: input.favorite },
      quotable: resolvedQuotable,
    });
  }

  let detailWrite: { rollback(): Promise<void> } | undefined;
  if (existingDetail) {
    detailWrite = await scope.setData<DeliverableDetailCacheEntry>(
      WORKBENCH_FILE_DETAIL_RESOURCE,
      (prev) =>
        prev
          ? {
              ...prev,
              file: { ...prev.file, favorite: input.favorite },
            }
          : existingDetail,
      input.objectId,
    );
  }

  return {
    async rollback() {
      if (!latest()) return;
      clearPendingDeliverableFavorite(scope, input.objectId);
      await batch.rollback();
      if (latest()) await detailWrite?.rollback();
    },
  };
}
