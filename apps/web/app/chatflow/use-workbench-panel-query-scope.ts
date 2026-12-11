'use client';

import { useEffect, useRef, useState } from 'react';
import {
  createWorkbenchQueryDocument,
  useOptionalWorkbenchQueryScope,
  type WorkbenchInfiniteData,
  type WorkbenchKeyPart,
  type WorkbenchQueryDocument,
  type WorkbenchQueryLru,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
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
  const [, setVersion] = useState(0);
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

  if (
    !provided &&
    (!ownedRef.current ||
      ownedRef.current.key !== localKey ||
      ownedRef.current.doc.signal.aborted)
  ) {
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

  useEffect(() => {
    if (provided) {
      ownedRef.current?.doc.dispose();
      ownedRef.current = null;
      return;
    }
    if (
      !ownedRef.current ||
      ownedRef.current.key !== localKey ||
      ownedRef.current.doc.signal.aborted
    ) {
      setVersion((v) => v + 1);
      return;
    }
    const current = ownedRef.current;
    return () => {
      if (ownedRef.current === current) {
        current.doc.dispose();
        ownedRef.current = null;
      }
    };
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

const pendingFavoritesByScope = new WeakMap<
  WorkbenchQueryScope,
  Map<string, PendingDeliverableFavorite>
>();

export function getPendingDeliverableFavorites(
  scope: WorkbenchQueryScope,
): ReadonlyMap<string, PendingDeliverableFavorite> {
  if (scope.signal.aborted) return new Map();
  let map = pendingFavoritesByScope.get(scope);
  if (!map) {
    map = new Map();
    pendingFavoritesByScope.set(scope, map);
    scope.signal.addEventListener(
      'abort',
      () => {
        map?.clear();
        pendingFavoritesByScope.delete(scope);
      },
      { once: true },
    );
  }
  return map;
}

export function setPendingDeliverableFavorite(
  scope: WorkbenchQueryScope,
  objectId: string,
  entry: PendingDeliverableFavorite,
) {
  if (scope.signal.aborted) return;
  const map = getPendingDeliverableFavorites(scope) as Map<
    string,
    PendingDeliverableFavorite
  >;
  map.set(objectId, entry);
}

export function clearPendingDeliverableFavorite(
  scope: WorkbenchQueryScope,
  objectId: string,
) {
  pendingFavoritesByScope.get(scope)?.delete(objectId);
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
  },
): Promise<{ rollback(): Promise<void> }> {
  if (scope.signal.aborted) {
    return { rollback: async () => undefined };
  }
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
  if (resolvedFile && !scope.signal.aborted) {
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
      clearPendingDeliverableFavorite(scope, input.objectId);
      await batch.rollback();
      await detailWrite?.rollback();
    },
  };
}
