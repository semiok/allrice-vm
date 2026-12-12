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

it('clears and rolls back an in-flight optimistic favorite on unmount so remount does not keep a stuck override', async () => {
  const mount = await createLauncherMount();
  const authority = new AbortController();
  const doc = createWorkbenchQueryDocument(
    {
      documentGeneration: 'doc-fav-unmount',
      organizationId: uid(1),
      personId: panelsViewer,
    },
    authority.signal,
  );
  const scope = doc.openWorkspaceScope(
    { workspaceId: panelsWorkspace, moduleId: 'workbench-files' },
    authority.signal,
  );
  const file: WorkbenchDeliverable = {
    objectId: uid(320),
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
    favorite: false,
    canPublishReference: true,
    sources: [],
  };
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
  let rejectInFlight!: (error: Error) => void;
  let observedSignal!: AbortSignal;
  const client = createEmployeePanelDataClient({
    favorite: (_input, signal) => {
      observedSignal = signal;
      return new Promise((_resolve, reject) => {
        rejectInFlight = reject;
      });
    },
  });
  let value!: ReturnType<typeof useWorkbenchFileFavorite>;
  function Probe({ queryScope }: { queryScope: WorkbenchQueryScope }) {
    value = useWorkbenchFileFavorite({
      ownerKey: 'fav-unmount-owner',
      viewerId: panelsViewer,
      workspaceId: panelsWorkspace,
      headers: {},
      active: true,
      dataClient: client,
      queryScope,
    });
    return null;
  }
  try {
    await mount.render(createElement(Probe, { queryScope: scope }));
    let inFlight!: Promise<void>;
    await act(async () => {
      inFlight = value.setFavorite(file.objectId, true, file, true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      getPendingDeliverableFavorites(scope).get(file.objectId)?.favorite,
    ).toBe(true);
    expect(
      scope.getData<
        WorkbenchInfiniteData<
          WorkbenchDeliverablesActionsCatalog,
          string | null
        >
      >(WORKBENCH_FILES_RESOURCE, ...deliverablesQueryParams('all', '', ''))
        ?.pages[0]?.files[0]?.favorite,
    ).toBe(true);

    // Unmount (e.g. user opens file detail while favorite PATCH is still in-flight).
    await mount.render(null);
    expect(observedSignal.aborted).toBe(true);
    expect(getPendingDeliverableFavorites(scope).has(file.objectId)).toBe(
      false,
    );
    await act(async () => {
      rejectInFlight(new DOMException('Aborted', 'AbortError'));
      await inFlight;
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
