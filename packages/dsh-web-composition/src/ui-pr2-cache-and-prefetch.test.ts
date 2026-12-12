import type { WorkbenchDeliverable } from '@allrice/contracts';
import { brandMediaRelease } from '@allrice/contracts';
import {
  createWorkbenchQueryDocument,
  type WorkbenchInfiniteData,
} from '@allrice/ui/workbench';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchDeliverablesActionsCatalog } from '../../../apps/web/lib/chatflow/workbench-file-actions';
import {
  applyDeliverableFavoriteToScope,
  clearDeliverablesScopeOnDenial,
  clearMaterialsScopeOnDenial,
  deliverablesQueryParams,
  ENTERPRISE_MATERIALS_RESOURCE,
  getPendingDeliverableFavorites,
  MATERIAL_PREVIEW_RESOURCE,
  materialsQueryParams,
  previewLruForScope,
  WORKBENCH_FILE_DETAIL_RESOURCE,
  WORKBENCH_FILE_PREVIEW_RESOURCE,
  WORKBENCH_FILES_RESOURCE,
  WORKBENCH_LIST_STALE_MS,
} from '../../../apps/web/app/chatflow/use-workbench-panel-query-scope';
import { createEmployeeBrandMediaClient } from './employee-brand-media-client';
import {
  brandMediaListStaleTimeMs,
  createBrandMediaReads,
  prefetchBrandMediaReads,
  type BrandMediaPanel,
} from './employee-brand-media-reads';

const id = (n: number) =>
  '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

function makeDeliverable(n: number, favorite = false): WorkbenchDeliverable {
  return {
    objectId: id(100 + n),
    workspaceId: id(2),
    fileName: `report-${n}.md`,
    mediaType: 'text/markdown',
    checksum: `${String(n).padStart(64, '0')}`,
    sizeBytes: 512,
    createdAt: `2026-12-0${(n % 9) + 1}T00:00:00.000Z`,
    ownedByMe: true,
    canMaintain: true,
    revision: 1,
    sharing: {
      scope: 'personal',
      departmentIds: [],
      departmentNames: [],
    },
    category: 'artifact',
    sessionIds: [id(200 + n)],
    artifact: {
      id: id(400 + n),
      sessionId: id(200 + n),
      version: 1,
    },
    isReference: false,
    reference: null,
    origin: 'business-deliverable',
    favorite,
    canPublishReference: true,
    sources: [
      {
        sessionId: id(200 + n),
        sessionTitle: `会话 ${n}`,
        employeeAssignmentId: id(300 + n),
        employeeInstanceId: id(4),
        employeeName: '数据分析',
      },
    ],
  };
}

function makeCatalog(
  files: WorkbenchDeliverable[],
  nextCursor: string | null = null,
): WorkbenchDeliverablesActionsCatalog {
  return {
    viewerId: id(3),
    files,
    quotableFileIds: files.map((f) => f.objectId),
    employees: [{ id: id(4), name: '数据分析' }],
    nextCursor,
  };
}

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

describe('UI-PR2 cache, optimistic favorite, preview LRU and BrandMedia grant isolation', () => {
  it('blocks a slow in-flight read from overwriting optimistic cross-list favorite and preserves page 2 on 500/409 rollback', async () => {
    const authority = new AbortController();
    const doc = createWorkbenchQueryDocument(
      {
        documentGeneration: 'doc-pr2-1',
        organizationId: id(1),
        personId: id(3),
      },
      authority.signal,
    );
    disposers.push(doc.dispose);
    const scope = doc.openWorkspaceScope(
      { workspaceId: id(2), moduleId: 'workbench-files' },
      authority.signal,
    );

    const file1 = makeDeliverable(1, false);
    const file2 = makeDeliverable(2, false);
    const page1 = makeCatalog([file1], 'cursor-page-2');
    const page2 = makeCatalog([file2], null);
    const emptyFavorites = makeCatalog([], null);

    // Seed 2-page `all` infinite list and 1-page `favorite` infinite list.
    await scope.setData<
      WorkbenchInfiniteData<WorkbenchDeliverablesActionsCatalog, string | null>
    >(
      WORKBENCH_FILES_RESOURCE,
      { pages: [page1, page2], pageParams: [null, 'cursor-page-2'] },
      ...deliverablesQueryParams('all', '', ''),
    );
    await scope.setData<
      WorkbenchInfiniteData<WorkbenchDeliverablesActionsCatalog, string | null>
    >(
      WORKBENCH_FILES_RESOURCE,
      { pages: [emptyFavorites], pageParams: [null] },
      ...deliverablesQueryParams('favorite', '', ''),
    );
    await scope.setData(
      WORKBENCH_FILE_DETAIL_RESOURCE,
      { file: file1, quotable: true, publicationViewerId: id(3) },
      file1.objectId,
    );

    // Start a slow read R1 that will resolve with stale `favorite: false` after W1.
    let resolveSlowRead!: (value: WorkbenchDeliverablesActionsCatalog) => void;
    const slowRead = scope.fetch({
      resource: WORKBENCH_FILE_DETAIL_RESOURCE,
      params: [file1.objectId],
      staleTime: 0,
      read: () =>
        new Promise((resolve) => {
          resolveSlowRead = (catalog) =>
            resolve({
              file: catalog.files[0]!,
              quotable: true,
              publicationViewerId: id(3),
            });
        }),
    });

    // Execute optimistic favorite W1 (flips both `all` page 1, inserts into `favorite`, updates detail).
    const optimistic = await applyDeliverableFavoriteToScope(scope, {
      objectId: file1.objectId,
      favorite: true,
      file: file1,
      quotable: true,
    });

    // Release slow read R1 with pre-write stale data; cancelQueries + writeEpoch must prevent overwrite.
    resolveSlowRead(makeCatalog([makeDeliverable(1, false)], null));
    await expect(slowRead).rejects.toThrow();

    const allAfterOptimistic = scope.getData<
      WorkbenchInfiniteData<WorkbenchDeliverablesActionsCatalog, string | null>
    >(WORKBENCH_FILES_RESOURCE, ...deliverablesQueryParams('all', '', ''));
    const favAfterOptimistic = scope.getData<
      WorkbenchInfiniteData<WorkbenchDeliverablesActionsCatalog, string | null>
    >(WORKBENCH_FILES_RESOURCE, ...deliverablesQueryParams('favorite', '', ''));
    const detailAfterOptimistic = scope.getData<{
      file: WorkbenchDeliverable;
    }>(WORKBENCH_FILE_DETAIL_RESOURCE, file1.objectId);

    // Optimistic flip visible across all views, and page 2 is intact.
    expect(allAfterOptimistic?.pages).toHaveLength(2);
    expect(allAfterOptimistic?.pages[0]?.files[0]?.favorite).toBe(true);
    expect(allAfterOptimistic?.pages[1]?.files[0]?.objectId).toBe(
      file2.objectId,
    );
    expect(favAfterOptimistic?.pages[0]?.files.map((f) => f.objectId)).toEqual([
      file1.objectId,
    ]);
    expect(detailAfterOptimistic?.file.favorite).toBe(true);

    // Simulate 500/409 write failure -> rollback restores BOTH lists AND keeps page 2 intact!
    await optimistic.rollback();

    const allAfterRollback = scope.getData<
      WorkbenchInfiniteData<WorkbenchDeliverablesActionsCatalog, string | null>
    >(WORKBENCH_FILES_RESOURCE, ...deliverablesQueryParams('all', '', ''));
    const favAfterRollback = scope.getData<
      WorkbenchInfiniteData<WorkbenchDeliverablesActionsCatalog, string | null>
    >(WORKBENCH_FILES_RESOURCE, ...deliverablesQueryParams('favorite', '', ''));
    const detailAfterRollback = scope.getData<{ file: WorkbenchDeliverable }>(
      WORKBENCH_FILE_DETAIL_RESOURCE,
      file1.objectId,
    );

    expect(allAfterRollback?.pages).toHaveLength(2);
    expect(allAfterRollback?.pages[0]?.files[0]?.favorite).toBe(false);
    expect(allAfterRollback?.pages[1]?.files[0]?.objectId).toBe(file2.objectId);
    expect(favAfterRollback?.pages[0]?.files).toEqual([]);
    expect(detailAfterRollback?.file.favorite).toBe(false);
  });

  it('caps immutable deliverable and material previews at 16 LRU entries and physically evicts oldest 4', async () => {
    const authority = new AbortController();
    const doc = createWorkbenchQueryDocument(
      {
        documentGeneration: 'doc-pr2-lru',
        organizationId: id(1),
        personId: id(3),
      },
      authority.signal,
    );
    disposers.push(doc.dispose);
    const scope = doc.openWorkspaceScope(
      { workspaceId: id(2), moduleId: 'workbench-files' },
      authority.signal,
    );
    const lru = previewLruForScope(scope);

    // 10 deliverable previews + 10 material previews = 20 distinct immutable previews.
    for (let i = 1; i <= 10; i += 1) {
      await lru.fetch({
        resource: WORKBENCH_FILE_PREVIEW_RESOURCE,
        params: [id(300 + i), `doc-${i}.md`, 'workbench'],
        staleTime: WORKBENCH_LIST_STALE_MS,
        read: async () => ({ kind: 'text', text: `deliverable-${i}` }),
      });
    }
    for (let i = 1; i <= 10; i += 1) {
      await lru.fetch({
        resource: MATERIAL_PREVIEW_RESOURCE,
        params: [id(400 + i), id(2)],
        staleTime: WORKBENCH_LIST_STALE_MS,
        read: async () => ({ kind: 'text', text: `material-${i}` }),
      });
    }

    expect(lru.size()).toBe(16);
    // Earliest 4 deliverables must be physically evicted from QueryClient.
    for (let i = 1; i <= 4; i += 1) {
      expect(
        scope.getData(
          WORKBENCH_FILE_PREVIEW_RESOURCE,
          id(300 + i),
          `doc-${i}.md`,
          'workbench',
        ),
      ).toBeUndefined();
    }
    // Entries 5..10 of deliverables and 1..10 of materials remain cached (16 total).
    for (let i = 5; i <= 10; i += 1) {
      expect(
        scope.getData(
          WORKBENCH_FILE_PREVIEW_RESOURCE,
          id(300 + i),
          `doc-${i}.md`,
          'workbench',
        ),
      ).toEqual({ kind: 'text', text: `deliverable-${i}` });
    }
    for (let i = 1; i <= 10; i += 1) {
      expect(
        scope.getData(MATERIAL_PREVIEW_RESOURCE, id(400 + i), id(2)),
      ).toEqual({ kind: 'text', text: `material-${i}` });
    }
  });

  it('aborts and clears BrandMedia 15s SWR prefetch immediately when grant or brandMediaReadAuthority revokes', async () => {
    expect(brandMediaListStaleTimeMs).toBe(15_000);
    const docAuthority = new AbortController();
    const brandAuthority = new AbortController();
    const grantRevoke = new AbortController();
    const doc = createWorkbenchQueryDocument(
      {
        documentGeneration: 'doc-pr2-bm',
        organizationId: id(1),
        personId: id(3),
      },
      docAuthority.signal,
    );
    disposers.push(doc.dispose);

    const scopeInfo = {
      organizationId: id(1),
      workspaceId: id(2),
      personId: id(3),
      employeeInstanceId: id(4),
      threadId: id(5),
    };
    const grant = {
      revision: 1,
      release: brandMediaRelease,
      employee: { revision: 2, versionId: id(6) },
    };
    const combinedSignal = AbortSignal.any([
      grantRevoke.signal,
      brandAuthority.signal,
    ]);
    const queries = doc.openScope(
      {
        workspaceId: scopeInfo.workspaceId,
        employeeInstanceId: scopeInfo.employeeInstanceId,
        rootId: scopeInfo.threadId,
        moduleId: brandMediaRelease.moduleId,
        moduleRevision: grant.revision,
      },
      combinedSignal,
    );

    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input), 'https://brand.test');
      if (url.pathname.endsWith('/context')) {
        return Response.json({
          brands: [{ id: id(8), name: '测试品牌' }],
          truncated: false,
          publicationPlatforms: ['wechat'],
        });
      }
      return Response.json({ view: 'calendar', items: [] });
    });

    const target = { scope: scopeInfo, grant, signal: combinedSignal };
    const client = createEmployeeBrandMediaClient(target, fetcher);

    // Prefetch warms both context & initial calendar month.
    await prefetchBrandMediaReads(client, target, queries, combinedSignal);
    expect(fetcher).toHaveBeenCalledTimes(2);

    // Subsequent workspace read hits the 15s SWR cache with 0 additional HTTP requests.
    const panel: BrandMediaPanel = {
      ...target,
      queries,
      returnToChat: vi.fn(),
      write: vi.fn(),
    };
    const reads = createBrandMediaReads(client, panel);
    await reads.context(combinedSignal);
    expect(fetcher).toHaveBeenCalledTimes(2);

    // Revoking grant (`grant=false`) / aborting `brandMediaReadAuthority()` immediately clears cache!
    brandAuthority.abort();
    expect(queries.signal.aborted).toBe(true);
    expect(
      queries.getData(
        'brand-media.context',
        grant.release.digest,
        grant.employee.versionId,
        grant.employee.revision,
      ),
    ).toBeUndefined();
    await expect(
      reads.context(new AbortController().signal),
    ).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('evicts warm deliverables lists, detail, preview, LRU, and pending favorites on file or catalog denial', async () => {
    const authority = new AbortController();
    const doc = createWorkbenchQueryDocument(
      {
        documentGeneration: 'doc-pr2-deny',
        organizationId: id(1),
        personId: id(3),
      },
      authority.signal,
    );
    disposers.push(doc.dispose);
    const scope = doc.openWorkspaceScope(
      { workspaceId: id(2), moduleId: 'workbench-files' },
      authority.signal,
    );
    const file1 = makeDeliverable(1, false);
    const file2 = makeDeliverable(2, false);

    // Seed warm lists across categories, detail cache, preview LRU, and pending favorite.
    await scope.setData(
      WORKBENCH_FILES_RESOURCE,
      { pages: [makeCatalog([file1, file2])], pageParams: [null] },
      ...deliverablesQueryParams('all', '', ''),
    );
    await scope.setData(
      WORKBENCH_FILES_RESOURCE,
      { pages: [makeCatalog([file1])], pageParams: [null] },
      ...deliverablesQueryParams('artifact', '', ''),
    );
    await scope.setData(
      WORKBENCH_FILE_DETAIL_RESOURCE,
      { file: file1, quotable: true, publicationViewerId: id(3) },
      file1.objectId,
    );
    await scope.setData(
      WORKBENCH_FILE_DETAIL_RESOURCE,
      { file: file2, quotable: true, publicationViewerId: id(3) },
      file2.objectId,
    );
    const lru = previewLruForScope(scope);
    await lru.fetch({
      resource: WORKBENCH_FILE_PREVIEW_RESOURCE,
      params: [file1.objectId, file1.fileName, 'workbench'],
      staleTime: WORKBENCH_LIST_STALE_MS,
      read: async () => ({ kind: 'text', text: 'secret-1' }),
    });
    await lru.fetch({
      resource: WORKBENCH_FILE_PREVIEW_RESOURCE,
      params: [file2.objectId, file2.fileName, 'workbench'],
      staleTime: WORKBENCH_LIST_STALE_MS,
      read: async () => ({ kind: 'text', text: 'allowed-2' }),
    });
    await applyDeliverableFavoriteToScope(scope, {
      objectId: file1.objectId,
      favorite: true,
      file: file1,
      quotable: true,
    });

    // Single-file denial (`forgetPreview`): evicts warm lists + denied file's detail/preview/LRU/pending favorite.
    clearDeliverablesScopeOnDenial(scope, { objectId: file1.objectId });
    expect(
      scope.getData(
        WORKBENCH_FILES_RESOURCE,
        ...deliverablesQueryParams('all', '', ''),
      ),
    ).toBeUndefined();
    expect(
      scope.getData(
        WORKBENCH_FILES_RESOURCE,
        ...deliverablesQueryParams('artifact', '', ''),
      ),
    ).toBeUndefined();
    expect(
      scope.getData(WORKBENCH_FILE_DETAIL_RESOURCE, file1.objectId),
    ).toBeUndefined();
    expect(
      scope.getData(
        WORKBENCH_FILE_PREVIEW_RESOURCE,
        file1.objectId,
        file1.fileName,
        'workbench',
      ),
    ).toBeUndefined();
    expect(getPendingDeliverableFavorites(scope).has(file1.objectId)).toBe(
      false,
    );
    // Unrelated file's detail & preview stay intact until catalog-level denial.
    expect(
      scope.getData(WORKBENCH_FILE_DETAIL_RESOURCE, file2.objectId),
    ).toBeDefined();
    expect(
      scope.getData(
        WORKBENCH_FILE_PREVIEW_RESOURCE,
        file2.objectId,
        file2.fileName,
        'workbench',
      ),
    ).toBeDefined();

    // Catalog-level denial (panel or hover-prefetch): clears active list data + evicts sibling lists, details, and previews.
    await scope.setData(
      WORKBENCH_FILES_RESOURCE,
      { pages: [makeCatalog([file2])], pageParams: [null] },
      ...deliverablesQueryParams('all', id(4), ''),
    );
    await scope.setData(
      WORKBENCH_FILES_RESOURCE,
      { pages: [makeCatalog([file2])], pageParams: [null] },
      ...deliverablesQueryParams('upload', id(4), ''),
    );
    clearDeliverablesScopeOnDenial(scope, {
      excludeListParams: deliverablesQueryParams('all', id(4), ''),
    });
    expect(
      scope.getData(
        WORKBENCH_FILES_RESOURCE,
        ...deliverablesQueryParams('all', id(4), ''),
      ),
    ).toBeUndefined();
    expect(
      scope.getData(
        WORKBENCH_FILES_RESOURCE,
        ...deliverablesQueryParams('upload', id(4), ''),
      ),
    ).toBeUndefined();
    expect(
      scope.getData(WORKBENCH_FILE_DETAIL_RESOURCE, file2.objectId),
    ).toBeUndefined();
    expect(
      scope.getData(
        WORKBENCH_FILE_PREVIEW_RESOURCE,
        file2.objectId,
        file2.fileName,
        'workbench',
      ),
    ).toBeUndefined();
    expect(lru.size()).toBe(0);

    // Materials catalog denial (panel or hover-prefetch): clears active list + sibling lists + material previews.
    const matScope = doc.openWorkspaceScope(
      { workspaceId: id(2), moduleId: 'enterprise-materials' },
      authority.signal,
    );
    await matScope.setData(
      ENTERPRISE_MATERIALS_RESOURCE,
      { pages: [{ references: [] }], pageParams: [null] },
      ...materialsQueryParams('all', '', undefined),
    );
    await matScope.setData(
      ENTERPRISE_MATERIALS_RESOURCE,
      { pages: [{ references: [] }], pageParams: [null] },
      ...materialsQueryParams('company', '', undefined),
    );
    await previewLruForScope(matScope).fetch({
      resource: MATERIAL_PREVIEW_RESOURCE,
      params: [id(501), id(2)],
      staleTime: WORKBENCH_LIST_STALE_MS,
      read: async () => ({ kind: 'text', text: 'material-1' }),
    });
    clearMaterialsScopeOnDenial(matScope, {
      excludeListParams: materialsQueryParams('all', '', undefined),
    });
    expect(
      matScope.getData(
        ENTERPRISE_MATERIALS_RESOURCE,
        ...materialsQueryParams('all', '', undefined),
      ),
    ).toBeUndefined();
    expect(
      matScope.getData(
        ENTERPRISE_MATERIALS_RESOURCE,
        ...materialsQueryParams('company', '', undefined),
      ),
    ).toBeUndefined();
    expect(
      matScope.getData(MATERIAL_PREVIEW_RESOURCE, id(501), id(2)),
    ).toBeUndefined();
    expect(previewLruForScope(matScope).size()).toBe(0);
  });

  it('routes 401 in clearDeliverablesScopeOnDenial and clearMaterialsScopeOnDenial to whole-document login denial + onAuthStatus(401)', async () => {
    for (const trigger of ['deliverables', 'materials'] as const) {
      const authority = new AbortController();
      const doc = createWorkbenchQueryDocument(
        {
          documentGeneration: `doc-pr2-401-${trigger}`,
          organizationId: id(1),
          personId: id(3),
        },
        authority.signal,
      );
      disposers.push(doc.dispose);
      const filesScope = doc.openWorkspaceScope(
        { workspaceId: id(2), moduleId: 'workbench-files' },
        authority.signal,
      );
      const matScope = doc.openWorkspaceScope(
        { workspaceId: id(2), moduleId: 'enterprise-materials' },
        authority.signal,
      );
      const file1 = makeDeliverable(1, false);
      const file2 = makeDeliverable(2, false);

      await filesScope.setData(
        WORKBENCH_FILES_RESOURCE,
        { pages: [makeCatalog([file1, file2])], pageParams: [null] },
        ...deliverablesQueryParams('all', '', ''),
      );
      await filesScope.setData(
        WORKBENCH_FILE_DETAIL_RESOURCE,
        { file: file2, quotable: true, publicationViewerId: id(3) },
        file2.objectId,
      );
      await previewLruForScope(filesScope).fetch({
        resource: WORKBENCH_FILE_PREVIEW_RESOURCE,
        params: [file2.objectId, file2.fileName, 'workbench'],
        staleTime: WORKBENCH_LIST_STALE_MS,
        read: async () => ({ kind: 'text', text: 'other-file-preview' }),
      });
      await matScope.setData(
        ENTERPRISE_MATERIALS_RESOURCE,
        { pages: [{ references: [] }], pageParams: [null] },
        ...materialsQueryParams('all', '', undefined),
      );
      await previewLruForScope(matScope).fetch({
        resource: MATERIAL_PREVIEW_RESOURCE,
        params: [id(602), id(2)],
        staleTime: WORKBENCH_LIST_STALE_MS,
        read: async () => ({ kind: 'text', text: 'other-material-preview' }),
      });

      const onAuthStatus = vi.fn();
      const unauthorized = Object.assign(Error('登录已失效'), { status: 401 });
      if (trigger === 'deliverables') {
        clearDeliverablesScopeOnDenial(filesScope, {
          cause: unauthorized,
          objectId: file1.objectId,
          onAuthStatus,
        });
      } else {
        clearMaterialsScopeOnDenial(matScope, {
          cause: unauthorized,
          revisionId: id(601),
          onAuthStatus,
        });
      }

      // Entire document is terminated — unrelated file2 detail/preview AND sibling scope are all cleared.
      expect(doc.signal.aborted).toBe(true);
      expect(filesScope.signal.aborted).toBe(true);
      expect(matScope.signal.aborted).toBe(true);
      expect(
        filesScope.getData(WORKBENCH_FILE_DETAIL_RESOURCE, file2.objectId),
      ).toBeUndefined();
      expect(
        filesScope.getData(
          WORKBENCH_FILE_PREVIEW_RESOURCE,
          file2.objectId,
          file2.fileName,
          'workbench',
        ),
      ).toBeUndefined();
      expect(
        matScope.getData(
          ENTERPRISE_MATERIALS_RESOURCE,
          ...materialsQueryParams('all', '', undefined),
        ),
      ).toBeUndefined();
      expect(
        matScope.getData(MATERIAL_PREVIEW_RESOURCE, id(602), id(2)),
      ).toBeUndefined();
      expect(onAuthStatus).toHaveBeenCalledExactlyOnceWith(401);
    }
  });
});
