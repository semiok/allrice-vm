import { act, createElement, useEffect } from 'react';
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
} from '../../../apps/web/app/chatflow/use-workbench-panel-query-scope';
import { createLauncherMount } from './fixtures/employee-settings/launcher-mount';
import {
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
