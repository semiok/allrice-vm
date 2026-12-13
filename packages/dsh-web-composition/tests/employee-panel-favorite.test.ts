import { useReferencePublicationOptions } from '../../../apps/web/app/chatflow/use-reference-publication-options';
import { useWorkbenchFileReference } from '../../../apps/web/app/chatflow/use-workbench-file-reference';
import { createEmployeePanelsHttpClient } from '../../../apps/web/lib/chatflow/employee-panel-data-http';
import { NativeDocumentPreview } from '../../../apps/web/app/chatflow/native-document-preview';
import { ReferenceSnapshotPreview } from '../../../apps/web/app/chatflow/workbench-reference-preview';
import {
  WorkbenchFilesPanel,
  prefetchEmployeeFiles,
} from '../../../apps/web/app/chatflow/workbench-files-panel';
import { useEmployeePanelDownload } from '../../../apps/web/app/chatflow/use-employee-panel-data';
import { EnterpriseMaterialsPanel } from '../../../apps/web/app/chatflow/enterprise-materials-panel';
import {
  isValidElement,
  type ReactNode,
  StrictMode,
  act,
  createElement,
  useEffect,
} from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createDeniedWorkbenchQueryScope,
  createWorkbenchQueryDocument,
  useWorkbenchInfiniteQuery,
  type WorkbenchInfiniteData,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import type { WorkbenchDeliverable } from '@allrice/contracts';
import type { WorkbenchDeliverablesActionsCatalog } from '../../../apps/web/lib/chatflow/workbench-file-actions';
import {
  createEmployeePanelDataClient,
  type EmployeePanelDataClient,
} from '../../../apps/web/lib/chatflow/employee-panel-data';
import { useWorkbenchFileFavorite } from '../../../apps/web/app/chatflow/use-workbench-file-favorite';
import {
  deliverablesQueryParams,
  getPendingDeliverableFavorites,
  useWorkbenchPanelQueryScope,
  WORKBENCH_FILES_RESOURCE,
  PUBLICATION_OPTIONS_RESOURCE,
  WORKBENCH_FILE_DETAIL_RESOURCE,
} from '../../../apps/web/app/chatflow/use-workbench-panel-query-scope';
import { createLauncherMount } from './fixtures/employee-settings/launcher-mount';
import {
  createSyntheticPanelsData,
  panelsEmployee,
  panelsViewer,
  panelsWorkspace,
  uid,
} from './fixtures/employee-panels/data';

afterEach(() => vi.unstubAllGlobals());

it.each(['resolve', 'reject'] as const)(
  'replaces the client in the same mounted favorite hook, clearing busy and ignoring late %s',
  async (outcome) => {
    const mount = await createLauncherMount();
    const changed = vi.fn();
    Object.assign(window, { dispatchEvent: changed });
    let value!: ReturnType<typeof useWorkbenchFileFavorite>;
    let mounts = 0;
    let releaseOld!: (value: unknown) => void,
      rejectOld!: (error: Error) => void;
    let releaseNew!: (value: unknown) => void;
    let oldSignal!: AbortSignal;
    const oldClient = createEmployeePanelDataClient({
      favorite: (_input, signal) => {
        oldSignal = signal;
        return new Promise((resolve, reject) => {
          releaseOld = resolve;
          rejectOld = reject;
        });
      },
    });
    const nextClient = createEmployeePanelDataClient({
      favorite: () =>
        new Promise((resolve) => {
          releaseNew = resolve;
        }),
    });
    function Probe({ dataClient }: { dataClient: EmployeePanelDataClient }) {
      value = useWorkbenchFileFavorite({
        ownerKey: 'same-owner',
        viewerId: panelsViewer,
        workspaceId: panelsWorkspace,
        headers: {},
        active: true,
        dataClient,
      });
      useEffect(() => {
        mounts++;
      }, []);
      return null;
    }
    try {
      await mount.render(createElement(Probe, { dataClient: oldClient }));
      let pendingOld!: Promise<void>;
      await act(async () => {
        pendingOld = value.setFavorite(uid(300), true);
      });
      expect(value.using).toBe(uid(300));
      await mount.render(createElement(Probe, { dataClient: nextClient }));
      expect(mounts).toBe(1);
      expect(oldSignal.aborted).toBe(true);
      expect(value.using).toBe('');
      expect(value.error).toBe('');
      let pendingNew!: Promise<void>;
      await act(async () => {
        pendingNew = value.setFavorite(uid(301), true);
      });
      await act(async () => {
        if (outcome === 'resolve')
          releaseOld({
            viewerId: panelsViewer,
            objectId: uid(300),
            favorite: true,
          });
        else rejectOld(Error('obsolete transport error'));
        await pendingOld;
      });
      expect(value.using).toBe(uid(301));
      expect(value.error).toBe('');
      expect(changed).not.toHaveBeenCalled();
      await act(async () => {
        releaseNew({
          viewerId: panelsViewer,
          objectId: uid(301),
          favorite: true,
        });
        await pendingNew;
      });
      expect(value.using).toBe('');
      expect(value.error).toBe('');
      expect(changed).toHaveBeenCalledOnce();
    } finally {
      await mount.dispose();
    }
  },
);

it('clears an old client error without remounting or changing identity', async () => {
  const mount = await createLauncherMount();
  Object.assign(window, { dispatchEvent: vi.fn() });
  let value!: ReturnType<typeof useWorkbenchFileFavorite>;
  const oldClient = createEmployeePanelDataClient({
    favorite: async () => {
      throw Error('old failure');
    },
  });
  const nextClient = createEmployeePanelDataClient({});
  function Probe({ dataClient }: { dataClient: EmployeePanelDataClient }) {
    value = useWorkbenchFileFavorite({
      ownerKey: 'same-owner',
      viewerId: panelsViewer,
      workspaceId: panelsWorkspace,
      headers: {},
      active: true,
      dataClient,
    });
    return null;
  }
  try {
    await mount.render(createElement(Probe, { dataClient: oldClient }));
    await act(async () => {
      await value.setFavorite(uid(300), true);
    });
    expect(value.error).toBe('old failure');
    await mount.render(createElement(Probe, { dataClient: nextClient }));
    expect(value.error).toBe('');
    expect(value.using).toBe('');
  } finally {
    await mount.dispose();
  }
});

function makeFavoriteTestFile(
  objectId = uid(320),
  favorite = false,
): WorkbenchDeliverable {
  return {
    objectId,
    workspaceId: panelsWorkspace,
    fileName: 'deliverable.md',
    mediaType: 'text/markdown',
    checksum: '0'.repeat(64),
    sizeBytes: 128,
    createdAt: '2026-12-01T00:00:00.000Z',
    ownedByMe: true,
    canMaintain: true,
    revision: 1,
    sharing: { scope: 'personal', departmentIds: [], departmentNames: [] },
    category: 'artifact',
    sessionIds: [uid(321)],
    artifact: { id: uid(322), sessionId: uid(321), version: 1 },
    isReference: false,
    reference: null,
    origin: 'business-deliverable',
    favorite,
    canPublishReference: true,
    sources: [],
  };
}

it('keeps workspace-scoped favorite PUT alive across unmount (Option 1), reconciles late server commit, and reflects final star on list remount', async () => {
  const mount = await createLauncherMount();
  const dispatched: Event[] = [];
  Object.assign(window, {
    dispatchEvent: (event: Event) => {
      dispatched.push(event);
      return true;
    },
  });
  const authority = new AbortController();
  const doc = createWorkbenchQueryDocument(
    {
      documentGeneration: 'doc-fav-option1-commit',
      organizationId: uid(1),
      personId: panelsViewer,
    },
    authority.signal,
  );
  const scope = doc.openWorkspaceScope(
    { workspaceId: panelsWorkspace, moduleId: 'workbench-files' },
    authority.signal,
  );
  const file = makeFavoriteTestFile(uid(320), false);
  let serverFavorite = false;
  let resolvePut!: (value: unknown) => void;
  let observedSignal!: AbortSignal;
  const listCalls = vi.fn(async () => ({
    viewerId: panelsViewer,
    files: [{ ...file, favorite: serverFavorite }],
    quotableFileIds: [file.objectId],
    employees: [],
    nextCursor: null,
  }));
  const client = createEmployeePanelDataClient({
    listDeliverables: listCalls,
    favorite: (_input, signal) => {
      observedSignal = signal;
      return new Promise((resolve) => {
        resolvePut = resolve;
      });
    },
  });

  await scope.setData<
    WorkbenchInfiniteData<WorkbenchDeliverablesActionsCatalog, string | null>
  >(
    WORKBENCH_FILES_RESOURCE,
    {
      pages: [
        {
          viewerId: panelsViewer,
          files: [file],
          quotableFileIds: [file.objectId],
          employees: [],
          nextCursor: null,
        },
      ],
      pageParams: [null],
    },
    ...deliverablesQueryParams('all', '', ''),
  );

  let value!: ReturnType<typeof useWorkbenchFileFavorite>;
  let remountedFavorite: boolean | undefined;
  function FavoriteProbe({ queryScope }: { queryScope: WorkbenchQueryScope }) {
    value = useWorkbenchFileFavorite({
      ownerKey: 'fav-option1-owner',
      viewerId: panelsViewer,
      workspaceId: panelsWorkspace,
      headers: {},
      active: true,
      dataClient: client,
      queryScope,
    });
    return null;
  }
  function ListRemountProbe({
    queryScope,
  }: {
    queryScope: WorkbenchQueryScope;
  }) {
    const query = useWorkbenchInfiniteQuery<
      WorkbenchDeliverablesActionsCatalog,
      string | null
    >(
      {
        resource: WORKBENCH_FILES_RESOURCE,
        params: deliverablesQueryParams('all', '', ''),
        initialPageParam: null,
        getNextPageParam: () => undefined,
        staleTime: 30_000,
        read: (_pageParam, signal) =>
          client.listDeliverables(
            { workspaceId: panelsWorkspace, category: 'all', query: '' },
            signal,
          ),
      },
      queryScope,
    );
    remountedFavorite = query.data?.pages[0]?.files[0]?.favorite;
    return null;
  }

  try {
    await mount.render(createElement(FavoriteProbe, { queryScope: scope }));
    let inFlight!: Promise<void>;
    await act(async () => {
      inFlight = value.setFavorite(file.objectId, true, file, true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      getPendingDeliverableFavorites(scope).get(file.objectId)?.favorite,
    ).toBe(true);

    // Unmount (e.g. user navigates from list into file preview while PUT is still in flight).
    await mount.render(null);
    // Option 1: PUT is bound to workspace scope.signal and MUST NOT abort on unmount.
    expect(observedSignal.aborted).toBe(false);
    expect(
      getPendingDeliverableFavorites(scope).get(file.objectId)?.favorite,
    ).toBe(true);

    // Server commits late after unmount.
    serverFavorite = true;
    await act(async () => {
      resolvePut({
        viewerId: panelsViewer,
        objectId: file.objectId,
        favorite: true,
      });
      await inFlight;
    });
    expect(getPendingDeliverableFavorites(scope).has(file.objectId)).toBe(
      false,
    );
    expect(dispatched).toHaveLength(1);

    // Remounting the list after late commit revalidates cleanly and shows final authoritative favorite=true.
    await act(async () => {
      await mount.render(
        createElement(ListRemountProbe, { queryScope: scope }),
      );
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(remountedFavorite).toBe(true);
  } finally {
    doc.dispose();
    await mount.dispose();
  }
});

it('rolls back optimistic favorite on late 500 after unmount and aborts immediately when workspace scope revokes or 401 arrives', async () => {
  const mount = await createLauncherMount();
  const authority = new AbortController();
  const doc = createWorkbenchQueryDocument(
    {
      documentGeneration: 'doc-fav-option1-fail',
      organizationId: uid(1),
      personId: panelsViewer,
    },
    authority.signal,
  );
  const scope = doc.openWorkspaceScope(
    { workspaceId: panelsWorkspace, moduleId: 'workbench-files' },
    authority.signal,
  );
  const file = makeFavoriteTestFile(uid(325), false);
  await scope.setData<
    WorkbenchInfiniteData<WorkbenchDeliverablesActionsCatalog, string | null>
  >(
    WORKBENCH_FILES_RESOURCE,
    {
      pages: [
        {
          viewerId: panelsViewer,
          files: [file],
          quotableFileIds: [file.objectId],
          employees: [],
          nextCursor: null,
        },
      ],
      pageParams: [null],
    },
    ...deliverablesQueryParams('all', '', ''),
  );
  let rejectPut!: (error: Error) => void;
  let observedSignal!: AbortSignal;
  const onAuthStatus = vi.fn();
  const client = createEmployeePanelDataClient({
    favorite: (_input, signal) => {
      observedSignal = signal;
      return new Promise((_resolve, reject) => {
        rejectPut = reject;
      });
    },
  });
  let value!: ReturnType<typeof useWorkbenchFileFavorite>;
  function Probe({ queryScope }: { queryScope: WorkbenchQueryScope }) {
    value = useWorkbenchFileFavorite({
      ownerKey: 'fav-option1-fail',
      viewerId: panelsViewer,
      workspaceId: panelsWorkspace,
      headers: {},
      active: true,
      dataClient: client,
      queryScope,
      onAuthStatus,
    });
    return null;
  }
  try {
    // 1. Late 500 after unmount rolls back optimistic favorite cleanly.
    await mount.render(createElement(Probe, { queryScope: scope }));
    let firstPut!: Promise<void>;
    await act(async () => {
      firstPut = value.setFavorite(file.objectId, true, file, true);
      await Promise.resolve();
      await Promise.resolve();
    });
    await mount.render(null);
    expect(observedSignal.aborted).toBe(false);
    await act(async () => {
      rejectPut(Object.assign(Error('Server failure'), { status: 500 }));
      await firstPut;
    });
    expect(getPendingDeliverableFavorites(scope).has(file.objectId)).toBe(
      false,
    );
    expect(
      scope.getData<
        WorkbenchInfiniteData<
          WorkbenchDeliverablesActionsCatalog,
          string | null
        >
      >(WORKBENCH_FILES_RESOURCE, ...deliverablesQueryParams('all', '', ''))
        ?.pages[0]?.files[0]?.favorite,
    ).toBe(false);

    // 2. 401 from favorite PUT terminates the whole login document and notifies onAuthStatus(401).
    await mount.render(createElement(Probe, { queryScope: scope }));
    let secondPut!: Promise<void>;
    await act(async () => {
      secondPut = value.setFavorite(file.objectId, true, file, true);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      rejectPut(Object.assign(Error('Unauthorized'), { status: 401 }));
      await secondPut;
    });
    expect(doc.signal.aborted).toBe(true);
    expect(scope.signal.aborted).toBe(true);
    expect(onAuthStatus).toHaveBeenCalledExactlyOnceWith(401);
  } finally {
    doc.dispose();
    await mount.dispose();
  }
});

it('aborts an in-flight workspace-scoped favorite PUT immediately when workspace access is revoked after unmount', async () => {
  const mount = await createLauncherMount();
  const authority = new AbortController();
  const doc = createWorkbenchQueryDocument(
    {
      documentGeneration: 'doc-fav-option1-revoke',
      organizationId: uid(1),
      personId: panelsViewer,
    },
    authority.signal,
  );
  const scope = doc.openWorkspaceScope(
    { workspaceId: panelsWorkspace, moduleId: 'workbench-files' },
    authority.signal,
  );
  const file = makeFavoriteTestFile(uid(326), false);
  let observedSignal!: AbortSignal;
  let rejectPut!: (error: Error) => void;
  const client = createEmployeePanelDataClient({
    favorite: (_input, signal) => {
      observedSignal = signal;
      return new Promise((_resolve, reject) => {
        rejectPut = reject;
      });
    },
  });
  let value!: ReturnType<typeof useWorkbenchFileFavorite>;
  function Probe() {
    value = useWorkbenchFileFavorite({
      ownerKey: 'fav-option1-revoke',
      viewerId: panelsViewer,
      workspaceId: panelsWorkspace,
      headers: {},
      active: true,
      dataClient: client,
      queryScope: scope,
    });
    return null;
  }
  try {
    await mount.render(createElement(Probe));
    let pending!: Promise<void>;
    await act(async () => {
      pending = value.setFavorite(file.objectId, true, file, true);
      await Promise.resolve();
      await Promise.resolve();
    });
    await mount.render(null);
    expect(observedSignal.aborted).toBe(false);
    doc.denyScope('workspace', { workspaceId: panelsWorkspace });
    expect(observedSignal.aborted).toBe(true);
    expect(getPendingDeliverableFavorites(scope).has(file.objectId)).toBe(
      false,
    );
    await act(async () => {
      rejectPut(new DOMException('Aborted', 'AbortError'));
      await pending;
    });
  } finally {
    doc.dispose();
    await mount.dispose();
  }
});

it('preserves an explicit denied queryScope in useWorkbenchPanelQueryScope without creating a local fallback or issuing reads', async () => {
  const mount = await createLauncherMount();
  const deniedScope = createDeniedWorkbenchQueryScope();
  const read = vi.fn(async () => ({ items: [] }));
  let resolvedScope!: WorkbenchQueryScope;
  let refetchFn!: () => Promise<unknown>;
  function Probe() {
    resolvedScope = useWorkbenchPanelQueryScope({
      queryScope: deniedScope,
      ownerKey: 'denied-owner',
      workspaceId: panelsWorkspace,
      viewerId: panelsViewer,
      moduleId: 'workbench-files',
    });
    const query = useWorkbenchInfiniteQuery(
      {
        resource: WORKBENCH_FILES_RESOURCE,
        params: deliverablesQueryParams('all', '', ''),
        initialPageParam: null,
        getNextPageParam: () => undefined,
        read,
      },
      resolvedScope,
    );
    refetchFn = query.refetch;
    return null;
  }
  try {
    await mount.render(createElement(Probe));
    expect(resolvedScope).toBe(deniedScope);
    expect(resolvedScope.signal.aborted).toBe(true);
    expect(read).not.toHaveBeenCalled();
    await act(async () => {
      await refetchFn().catch(() => {});
    });
    expect(read).not.toHaveBeenCalled();
  } finally {
    await mount.dispose();
  }
});

function admitted() {
  const authority = new AbortController();
  const doc = createWorkbenchQueryDocument(
    {
      documentGeneration: 'mounted',
      organizationId: uid(1),
      personId: panelsViewer,
    },
    authority.signal,
  );
  const scope = doc.openWorkspaceScope(
    { workspaceId: panelsWorkspace, moduleId: 'workbench-files' },
    authority.signal,
  );
  const sibling = doc.openWorkspaceScope(
    { workspaceId: uid(45), moduleId: 'enterprise-materials' },
    authority.signal,
  );
  return { scope, sibling, doc };
}

it.each([true, false])(
  'an unmounted PUT failure cannot undo a remounted write (old optimistic=%s)',
  async (optimistic) => {
    const mount = await createLauncherMount();
    const { scope, doc } = admitted();
    const file = makeFavoriteTestFile(uid(333), false);
    const params = deliverablesQueryParams('all', '', '');
    const catalog = {
      pages: [
        {
          viewerId: panelsViewer,
          files: [file],
          quotableFileIds: [],
          employees: [],
          nextCursor: null,
        },
      ],
      pageParams: [null],
    };
    await scope.setData(WORKBENCH_FILES_RESOURCE, catalog, ...params);
    const old = Promise.withResolvers<unknown>(),
      next = Promise.withResolvers<unknown>();
    const favorite = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(next.promise);
    const dataClient = createEmployeePanelDataClient({ favorite });
    let value!: ReturnType<typeof useWorkbenchFileFavorite>;
    function Probe() {
      value = useWorkbenchFileFavorite({
        ownerKey: 'owner',
        viewerId: panelsViewer,
        workspaceId: panelsWorkspace,
        headers: {},
        active: true,
        dataClient,
        queryScope: scope,
      });
      return null;
    }
    Object.assign(window, { dispatchEvent: vi.fn() });
    try {
      await mount.render(createElement(Probe));
      let first!: Promise<void>, second!: Promise<void>;
      await act(async () => {
        first = value.setFavorite(file.objectId, true, file, true, {
          optimistic,
        });
      });
      await mount.render(null);
      await mount.render(createElement(Probe));
      await act(async () => {
        second = value.setFavorite(file.objectId, true, file, true);
      });
      expect(favorite).toHaveBeenCalledTimes(2);
      await act(async () => {
        old.reject(Object.assign(Error('failed'), { status: 500 }));
        await first;
      });
      expect(
        getPendingDeliverableFavorites(scope).get(file.objectId)?.favorite,
      ).toBe(true);
      expect(
        scope.getData<typeof catalog>(WORKBENCH_FILES_RESOURCE, ...params)
          ?.pages[0]?.files[0]?.favorite,
      ).toBe(true);
      expect(value.using).toBe(file.objectId);
      await act(async () => {
        next.resolve({
          viewerId: panelsViewer,
          objectId: file.objectId,
          favorite: true,
        });
        await second;
      });
      expect(getPendingDeliverableFavorites(scope).size).toBe(0);
      expect(value.using).toBe('');
    } finally {
      await mount.dispose();
      doc.dispose();
    }
  },
);

const panelProps = {
  workspaceId: panelsWorkspace,
  headers: {},
  active: true,
  viewerId: panelsViewer,
};

it.each(['cold favorites', 'late commit'] as const)(
  'reconciles the mounted favorites list after %s without replaying the PUT',
  async (mode) => {
    const mount = await createLauncherMount();
    const { scope, doc } = admitted();
    const file = makeFavoriteTestFile();
    const { objectId } = file;
    const changed = vi.fn();
    Object.assign(window, { dispatchEvent: changed });
    let commit!: () => void, release!: () => void;
    const firstPut = new Promise<void>((resolve) => {
      commit = resolve;
    });
    const listGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let serverFavorite = false;
    const favorite = vi.fn(
      async ({ body }: { body: { favorite: boolean } }) => {
        if (body.favorite) await firstPut;
        serverFavorite = body.favorite;
        return { objectId, viewerId: panelsViewer, favorite: serverFavorite };
      },
    );
    const dataClient = createEmployeePanelDataClient({ favorite });
    const read = vi.fn(async () => {
      if (serverFavorite) await listGate;
      return { files: serverFavorite ? [{ ...file, favorite: true }] : [] };
    });
    const params = deliverablesQueryParams('favorite', '', '');
    const pending = () =>
      getPendingDeliverableFavorites(scope).get(objectId)?.favorite;
    const cached = () =>
      scope.getData<{ pages: { files: WorkbenchDeliverable[] }[] }>(
        WORKBENCH_FILES_RESOURCE,
        ...params,
      )?.pages[0]?.files;
    let writer!: ReturnType<typeof useWorkbenchFileFavorite>;
    function Writer() {
      writer = useWorkbenchFileFavorite({
        ...panelProps,
        ownerKey: 'files',
        dataClient,
        queryScope: scope,
      });
      return null;
    }
    function Favorites() {
      useWorkbenchInfiniteQuery(
        {
          resource: WORKBENCH_FILES_RESOURCE,
          params,
          initialPageParam: null,
          getNextPageParam: () => undefined,
          staleTime: 30_000,
          read,
        },
        scope,
      );
      return createElement(Writer);
    }
    try {
      await mount.render(createElement(Writer));
      let first!: Promise<void>;
      await act(async () => {
        first = writer.setFavorite(objectId, true, file);
      });
      await mount.render(createElement(Favorites));
      expect(cached()).toEqual([]);
      expect(pending()).toBe(true);
      if (mode === 'late commit') {
        await act(async () => {
          await writer.setFavorite(objectId, false, file, false, {
            optimistic: false,
          });
        });
        expect(pending()).toBeUndefined();
        expect(read).toHaveBeenCalledTimes(2);
      }
      await act(async () => {
        commit();
      });
      expect(read).toHaveBeenCalledTimes(mode === 'late commit' ? 3 : 2);
      expect(cached()).toEqual([]);
      expect(pending()).toBe(mode === 'late commit' ? undefined : true);
      await act(async () => {
        release();
        await first;
      });
      expect(cached()).toMatchObject([{ objectId, favorite: true }]);
      expect(pending()).toBeUndefined();
      expect(favorite).toHaveBeenCalledTimes(mode === 'late commit' ? 2 : 1);
      expect(changed).toHaveBeenCalledOnce();
    } finally {
      release();
      commit();
      await mount.dispose();
      doc.dispose();
    }
  },
);

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
it('keeps fallback login denial terminal in StrictMode and notifies the latest host once', async () => {
  const mount = await createLauncherMount();
  const stale = vi.fn(),
    current = vi.fn();
  const held = Promise.withResolvers<Response>();
  const fetch = vi.fn(() => held.promise);
  const dataClient = createEmployeePanelDataClient(
    createEmployeePanelsHttpClient(
      {
        workspaceId: panelsWorkspace,
        employeeInstanceId: panelsEmployee,
        threadId: uid(7),
      },
      { fetch },
    ),
  );
  let value!: ReturnType<typeof useReferencePublicationOptions>;
  function Probe({ onAuthStatus }: { onAuthStatus: (status: number) => void }) {
    value = useReferencePublicationOptions({
      ...panelProps,
      dataClient,
      onAuthStatus,
    });
    return null;
  }
  const render = (onAuthStatus: typeof stale) =>
    mount.render(
      createElement(StrictMode, null, createElement(Probe, { onAuthStatus })),
    );
  try {
    await render(stale);
    await render(current);
    const count = fetch.mock.calls.length;
    expect(count).toBeGreaterThan(0);
    held.resolve(Response.json({}, { status: 401 }));
    await settle();
    await render(current);
    await settle();
    expect(value).toEqual({ error: '无权访问' });
    expect(stale).not.toHaveBeenCalled();
    expect(current.mock.calls).toEqual([[401]]);
    expect(fetch).toHaveBeenCalledTimes(count);
  } finally {
    await mount.dispose();
  }
});

it.each(['capture', 'poll'])(
  'clears sibling caches on real HTTP 401 during %s, including unknown write causes',
  async (phase) => {
    const mount = await createLauncherMount();
    const { scope, sibling, doc } = admitted();
    const sample = createSyntheticPanelsData('list');
    const onUse = vi.fn(),
      onAuthStatus = vi.fn();
    const fetch = vi.fn(async () =>
      Response.json(
        {},
        { status: 401, headers: { 'x-allrice-panel-access-loss': 'login' } },
      ),
    );
    const http = createEmployeePanelsHttpClient(
      {
        workspaceId: panelsWorkspace,
        employeeInstanceId: panelsEmployee,
        threadId: uid(7),
      },
      { fetch },
    );
    const dataClient = createEmployeePanelDataClient({
      ...http,
      ...(phase === 'poll'
        ? {
            captureReference: async () => ({
              reference: { ...sample.references[0]!, processing: 'processing' },
            }),
          }
        : {}),
    });
    let value!: ReturnType<typeof useWorkbenchFileReference>;
    function Probe() {
      value = useWorkbenchFileReference({
        ...panelProps,
        sessionId: uid(7),
        onUse,
        onAuthStatus,
        dataClient,
        queryScope: scope,
      });
      return null;
    }
    try {
      await sibling.setData('private', 'secret');
      await mount.render(createElement(Probe));
      await act(async () => {
        await value.useFile(sample.files.files[0]!);
      });
      if (phase === 'poll') {
        expect(value.pending).toBeTruthy();
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 1550));
        });
      }
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(doc.signal.aborted).toBe(true);
      expect(sibling.getData('private')).toBeUndefined();
      expect(onAuthStatus.mock.calls).toEqual([[401]]);
      expect(onUse).not.toHaveBeenCalled();
    } finally {
      await mount.dispose();
      doc.dispose();
    }
  },
);

it.each([500, 503, 0, 403, 404])(
  'a standalone snapshot settles after %s and retries only transient errors on demand',
  async (status) => {
    const mount = await createLauncherMount();
    const previewMaterial = vi
      .fn()
      .mockRejectedValueOnce(
        status
          ? Object.assign(Error('failed'), { status })
          : new TypeError('offline'),
      )
      .mockResolvedValue({
        kind: 'text',
        mediaType: 'text/plain',
        text: 'retry',
        offset: 1,
        lines: 1,
        eof: true,
      });
    const dataClient = createEmployeePanelDataClient({ previewMaterial });
    let output!: ReturnType<typeof ReferenceSnapshotPreview>;
    function Probe() {
      output = ReferenceSnapshotPreview({
        ...panelProps,
        dataClient,
        title: '资料',
        revisionId: uid(27),
        material: { purpose: '', footer: null },
      });
      return null;
    }
    try {
      await mount.render(createElement(Probe));
      await settle();
      await mount.render(createElement(Probe));
      await settle();
      expect(previewMaterial).toHaveBeenCalledTimes(1);
      if (status === 403 || status === 404) {
        expect(output.props.children).toBe('无权访问');
      } else {
        // Read the latest render: alerts share the scrolling heading with the toolbar.
        const readingArea = () => output.props.children.props.children;
        const headingItems = () =>
          readingArea()[0].props.children.props.children;
        const findError = () =>
          headingItems().find(
            (node: { props?: { children?: string[] } }) =>
              node?.props?.children?.[0] === '预览加载失败',
          );
        const alert = findError();
        const retry = alert.props.children[1];
        expect(retry.props.children).toBe('重新加载');
        await act(async () => {
          retry.props.onClick();
        });
        await settle();
        expect(previewMaterial).toHaveBeenCalledTimes(2);
        expect(headingItems()).not.toContain(alert);
        expect(findError()).toBeUndefined();
        const [, content] = readingArea();
        const document = content.props.children;
        expect(document.type).toBe(NativeDocumentPreview);
        expect(document.props.preview).toMatchObject({
          kind: 'text',
          text: 'retry',
        });
      }
    } finally {
      await mount.dispose();
    }
  },
);

function attachPanelWindow(href: string) {
  const events = new EventTarget();
  Object.assign(window, {
    location: { href },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  });
  return events;
}

it('joins host and mounted files panel GETs per change and supersedes older reads', async () => {
  const mount = await createLauncherMount();
  const { scope, doc } = admitted();
  const events = attachPanelWindow('https://test.invalid/');
  const listen = vi.spyOn(window, 'addEventListener');
  const params = deliverablesQueryParams('all', '', '');
  const { files } = createSyntheticPanelsData();
  const cached = () =>
    scope.getData<{ pages: (typeof files)[] }>(
      WORKBENCH_FILES_RESOURCE,
      ...params,
    )?.pages[0]?.files[0]?.fileName;
  const response = (fileName: string) =>
    Response.json({ ...files, files: [{ ...files.files[0], fileName }] });
  const old = Promise.withResolvers<Response>();
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockReturnValueOnce(old.promise)
    .mockImplementationOnce(async () => response('fresh.md'))
    .mockImplementationOnce(async () => response('later.md'));
  const dataClient = createEmployeePanelDataClient(
    createEmployeePanelsHttpClient(
      {
        workspaceId: panelsWorkspace,
        employeeInstanceId: panelsEmployee,
        threadId: uid(7),
      },
      { fetch },
    ),
  );
  const changed = 'allrice:workbench-files-changed';
  // The account host listens on the same scope as the mounted panel.
  let refresh!: Promise<void>;
  events.addEventListener(changed, () => {
    refresh = scope.revalidateResource(WORKBENCH_FILES_RESOURCE, {
      refetchType: 'active',
    });
  });
  function Probe() {
    WorkbenchFilesPanel({
      ...panelProps,
      ownerKey: 'files',
      sessionId: uid(7),
      refreshKey: '1',
      dataClient,
      queryScope: scope,
      onUse: vi.fn(),
      onOpen: vi.fn(),
    });
    return null;
  }
  try {
    await scope.setData(
      WORKBENCH_FILES_RESOURCE,
      { pages: [files], pageParams: [null] },
      ...params,
    );
    await mount.render(createElement(Probe));
    expect(listen).toHaveBeenCalledWith(changed, expect.any(Function));
    expect(cached()).toBe(files.files[0]!.fileName);
    expect(fetch).not.toHaveBeenCalled();
    await act(async () => {
      events.dispatchEvent(new Event(changed));
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const prior = refresh;
    const oldSignal = fetch.mock.calls[0]![1]!.signal!;
    expect(oldSignal.aborted).toBe(false);
    await act(async () => {
      events.dispatchEvent(new Event(changed));
      await refresh;
    });
    expect(oldSignal.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(cached()).toBe('fresh.md');
    await act(async () => {
      old.resolve(response('stale.md'));
      await prior;
    });
    expect(cached()).toBe('fresh.md');
    await act(async () => {
      events.dispatchEvent(new Event(changed));
      await refresh;
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(cached()).toBe('later.md');
    for (const [url, init] of fetch.mock.calls) {
      expect(String(url)).toContain('/deliverables?');
      expect(init?.method).toBe('GET');
    }
  } finally {
    listen.mockRestore();
    await mount.dispose();
    doc.dispose();
  }
});

it('drops a successful deep link and Blob after a sibling HTTP 403 without aborting the document', async () => {
  const mount = await createLauncherMount();
  const { scope, doc } = admitted();
  const sample = createSyntheticPanelsData();
  const id = sample.files.files[0]!.objectId;
  attachPanelWindow(
    'https://test.invalid/?workspaceId=' + panelsWorkspace + '&file=' + id,
  );
  const held = Promise.withResolvers<void>();
  const onOpen = vi.fn(),
    downloaded = vi.spyOn(URL, 'createObjectURL');
  const deep = vi.fn(async () => {
    await held.promise;
    return sample.files;
  });
  const dataClient = createEmployeePanelDataClient({
    listDeliverables: async (input) => (input.objectId ? deep() : sample.files),
  });
  const fetch = vi.fn(async () =>
    Response.json(
      {},
      { status: 403, headers: { 'x-allrice-panel-access-loss': 'item' } },
    ),
  );
  const http = createEmployeePanelDataClient(
    createEmployeePanelsHttpClient(
      {
        workspaceId: panelsWorkspace,
        employeeInstanceId: panelsEmployee,
        threadId: uid(7),
      },
      { fetch },
    ),
  );
  let download!: ReturnType<typeof useEmployeePanelDownload>;
  function Probe() {
    WorkbenchFilesPanel({
      ...panelProps,
      ownerKey: 'files',
      sessionId: uid(7),
      refreshKey: '1',
      currentEmployee: { id: panelsEmployee, name: 'Rice' },
      dataClient,
      queryScope: scope,
      onUse: vi.fn(),
      onOpen,
    });
    download = useEmployeePanelDownload(dataClient, 'files', true, {
      queryScope: scope,
    });
    return null;
  }
  try {
    await mount.render(createElement(Probe));
    expect(deep).toHaveBeenCalledTimes(1);
    const bytes = vi.fn(async () => {
      await held.promise;
      return new Blob(['late']);
    });
    let pending!: Promise<void>;
    await act(async () => {
      pending = download.download(bytes, 'late.txt');
    });
    expect(bytes).toHaveBeenCalledTimes(1);
    const revision = scope.denialRevision;
    await act(async () => {
      prefetchEmployeeFiles({
        ...panelProps,
        queryScope: scope,
        dataClient: http,
      });
      await vi.waitFor(() =>
        expect(scope.denialRevision).toBeGreaterThan(revision),
      );
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(scope.signal.aborted).toBe(false);
    await act(async () => {
      held.resolve();
      await pending;
    });
    await settle();
    expect(deep).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
    expect(downloaded).not.toHaveBeenCalled();
    expect(scope.getData(WORKBENCH_FILE_DETAIL_RESOURCE, id)).toBeUndefined();
  } finally {
    downloaded.mockRestore();
    await mount.dispose();
    doc.dispose();
  }
});

it.each([403, 404])(
  'keeps a concurrent deep link and download live when only publication options return %i',
  async (status) => {
    const mount = await createLauncherMount();
    const { scope, doc } = admitted();
    const sample = createSyntheticPanelsData();
    const file = sample.files.files[0]!;
    attachPanelWindow(
      'https://test.invalid/?workspaceId=' +
        panelsWorkspace +
        '&file=' +
        file.objectId,
    );
    const delivery = Promise.withResolvers<void>();
    const denied = Promise.withResolvers<Response>();
    const fetch = vi.fn(() => denied.promise);
    const click = vi.fn();
    Object.assign(document, {
      createElement: () => ({ click, remove: vi.fn() }),
      body: { append: vi.fn() },
    });
    const deep = vi.fn(async () => {
      await delivery.promise;
      return sample.files;
    });
    const dataClient = createEmployeePanelDataClient({
      ...createEmployeePanelsHttpClient(
        {
          workspaceId: panelsWorkspace,
          employeeInstanceId: panelsEmployee,
          threadId: uid(7),
        },
        { fetch },
      ),
      listDeliverables: async (input) =>
        input.objectId ? deep() : sample.files,
    });
    const onOpen = vi.fn();
    let download!: ReturnType<typeof useEmployeePanelDownload>;
    function Probe() {
      WorkbenchFilesPanel({
        ...panelProps,
        dataClient,
        queryScope: scope,
        ownerKey: 'files',
        sessionId: uid(7),
        refreshKey: '1',
        onOpen,
        onPublish: vi.fn(),
        onUse: vi.fn(),
      });
      download = useEmployeePanelDownload(dataClient, 'files', true, {
        queryScope: scope,
      });
      return null;
    }
    try {
      await scope.setData(
        PUBLICATION_OPTIONS_RESOURCE,
        sample.options,
        panelsWorkspace,
        panelsViewer,
      );
      await scope.revalidateResource(PUBLICATION_OPTIONS_RESOURCE);
      const revision = scope.denialRevision;
      await mount.render(createElement(Probe));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(deep).toHaveBeenCalledTimes(1);
      const pending = download.download(async () => {
        await delivery.promise;
        return new Blob(['current']);
      }, 'current.txt');
      await act(async () => {
        denied.resolve(
          Response.json(
            {},
            { status, headers: { 'x-allrice-panel-access-loss': 'item' } },
          ),
        );
        await vi.waitFor(() =>
          expect(
            scope.getData(
              PUBLICATION_OPTIONS_RESOURCE,
              panelsWorkspace,
              panelsViewer,
            ),
          ).toBeUndefined(),
        );
      });
      expect(scope.denialRevision).toBe(revision);
      await act(async () => {
        delivery.resolve();
        await pending;
      });
      await settle();
      expect(click).toHaveBeenCalledTimes(1);
      expect(onOpen).toHaveBeenCalledWith(file);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      await mount.dispose();
      doc.dispose();
    }
  },
);

it('keeps the pending star on native tab hide and commits without flashing an old value', async () => {
  const mount = await createLauncherMount();
  const { scope, doc } = admitted();
  const file = makeFavoriteTestFile(uid(333), false);
  const params = deliverablesQueryParams('all', '', '');
  const catalog = {
    pages: [
      {
        files: [file],
        viewerId: panelsViewer,
        quotableFileIds: [],
        employees: [],
        nextCursor: null,
      },
    ],
    pageParams: [null],
  };
  const write = Promise.withResolvers<unknown>();
  const favorite = vi.fn(() => write.promise);
  const dataClient = createEmployeePanelDataClient({ favorite });
  const star = () =>
    scope.getData<typeof catalog>(WORKBENCH_FILES_RESOURCE, ...params)?.pages[0]
      ?.files[0]?.favorite;
  let value!: ReturnType<typeof useWorkbenchFileFavorite>;
  function Probe({ active }: { active: boolean }) {
    value = useWorkbenchFileFavorite({
      ...panelProps,
      active,
      retainOnHide: true,
      ownerKey: 'files',
      dataClient,
      queryScope: scope,
    });
    return null;
  }
  Object.assign(window, { dispatchEvent: vi.fn() });
  try {
    await scope.setData(WORKBENCH_FILES_RESOURCE, catalog, ...params);
    await mount.render(createElement(Probe, { active: true }));
    let pending!: Promise<void>;
    await act(async () => {
      pending = value.setFavorite(file.objectId, true, file);
    });
    await mount.render(createElement(Probe, { active: false }));
    expect(star()).toBe(true);
    expect(getPendingDeliverableFavorites(scope).size).toBe(1);
    await act(async () => {
      write.resolve({
        viewerId: panelsViewer,
        objectId: file.objectId,
        favorite: true,
      });
      await pending;
    });
    await mount.render(createElement(Probe, { active: true }));
    expect(star()).toBe(true);
    expect(value.using).toBe('');
    expect(getPendingDeliverableFavorites(scope).size).toBe(0);
    expect(favorite).toHaveBeenCalledTimes(1);
  } finally {
    await mount.dispose();
    doc.dispose();
  }
});

function quoteAction(node: ReactNode): (() => void) | undefined {
  if (Array.isArray(node)) return node.map(quoteAction).find(Boolean);
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node))
    return;
  if (node.props.children === '引用到对话') return node.props.onClick;
  return quoteAction(node.props.children);
}

it('cancels an active quote on a sibling preview 404 before late selection success', async () => {
  const mount = await createLauncherMount();
  const { doc } = admitted();
  const scope = doc.openWorkspaceScope(
    { workspaceId: panelsWorkspace, moduleId: 'enterprise-materials' },
    doc.signal,
  );
  attachPanelWindow('https://test.invalid/');
  const sample = createSyntheticPanelsData();
  const r = sample.references[0]!;
  const onUse = vi.fn(),
    held = Promise.withResolvers<void>();
  let signal!: AbortSignal;
  const selectMaterial = vi.fn(async (_input: unknown, active: AbortSignal) => {
    signal = active;
    await held.promise;
    return sample.selection(r.revisionId);
  });
  const dataClient = createEmployeePanelDataClient({
    queryMaterials: async () => sample.catalog,
    selectMaterial,
  });
  let output!: ReturnType<typeof EnterpriseMaterialsPanel>;
  function Probe() {
    output = EnterpriseMaterialsPanel({
      ...panelProps,
      ownerKey: 'materials',
      sessionId: uid(7),
      initialReference: { sourceId: r.sourceId, revisionId: r.revisionId },
      dataClient,
      queryScope: scope,
      onUse,
    });
    return null;
  }
  try {
    await mount.render(createElement(Probe));
    await settle();
    const preview = output.props.children[2].props.children[1];
    expect(preview.type).toBe(ReferenceSnapshotPreview);
    const click = quoteAction(preview.props.material.footer);
    expect(click).toBeTypeOf('function');
    await act(async () => {
      click!();
    });
    expect(selectMaterial).toHaveBeenCalledTimes(1);
    expect(signal.aborted).toBe(false);
    await act(async () => {
      preview.props.onReadFailure(
        Object.assign(Error('denied'), { status: 404 }),
      );
    });
    expect(scope.signal.aborted).toBe(false);
    expect(signal.aborted).toBe(true);
    await act(async () => {
      held.resolve();
    });
    await settle();
    expect(onUse).not.toHaveBeenCalled();
  } finally {
    await mount.dispose();
    doc.dispose();
  }
});
