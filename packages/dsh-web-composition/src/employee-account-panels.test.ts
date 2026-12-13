import { createElement, act } from 'react';
import { createLauncherMount } from '../tests/fixtures/employee-settings/launcher-mount';
import { useReferencePublicationOptions } from '../../../apps/web/app/chatflow/use-reference-publication-options';
import { ArtifactReviewError, ReferenceLibraryError } from '@allrice/database';
import {
  employeePanelsDependencies,
  EmployeePanelAccessLost,
} from '../../../apps/web/lib/d-entry/employee-panels-context';
import { createEmployeePanelsHandlers } from '../../../apps/web/lib/d-entry/employee-panels-http';
import { createEmployeePanelsHttpResolver } from '../../../apps/web/lib/chatflow/employee-panel-data-http';
import { createEmployeePanelsDataPort } from './employee-panels-data';
import {
  clearDeliverablesScopeOnDenial,
  isWorkbenchReadDeniedStatus,
} from '../../../apps/web/app/chatflow/use-workbench-panel-query-scope';
import { createSyntheticPanelsData } from '../tests/fixtures/employee-panels/data';
import { createWorkbenchQueryDocument } from '@allrice/ui/workbench';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, expect, it, vi } from 'vitest';
import { bindEmployeeAccountPanels } from './employee-account-panels';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';
import { bindEmployeePanelsHttp } from './employee-panels';
import {
  scienceReviewBoardScopeKey,
  sharedScienceReviewBoardCache,
} from './employee-science-review-board-client';

vi.mock('./employee-panels', () => ({ bindEmployeePanelsHttp: vi.fn() }));
vi.mock('./employee-settings-port', () => ({ bindEmployeeSettings: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());

const id = (value: number) =>
  '00000000-0000-4000-8000-' + String(value).padStart(12, '0');
const organizationId = id(1);
const workspaceId = id(2);
const personId = id(3);
const firstEmployee = id(4);
const secondEmployee = id(5);

function fixture(options?: { withQueryHub?: boolean }) {
  const owner = new AbortController();
  let readAuthority = new AbortController();
  const readListeners = new Set<() => void>();
  const queryDocument = options?.withQueryHub
    ? createWorkbenchQueryDocument(
        {
          documentGeneration: id(19),
          organizationId,
          personId,
        },
        owner.signal,
      )
    : undefined;
  const queryHub = queryDocument
    ? {
        document: queryDocument,
        openWorkspaceScope(wsId: string, moduleId: string) {
          return queryDocument.openWorkspaceScope(
            { workspaceId: wsId, moduleId },
            readAuthority.signal,
          );
        },
        peekWorkspaceScope: () => undefined,
        openEmployeeScope(wsId: string, empId: string, moduleId: string) {
          return queryDocument.openEmployeeScope(
            { workspaceId: wsId, employeeInstanceId: empId, moduleId },
            owner.signal,
          );
        },
        peekEmployeeScope: () => undefined,
      }
    : undefined;
  const selected = new Set<() => void>();
  const directory = new Set<() => void>();
  let dispose: (() => void) | undefined;
  let view: EmployeeAccountActiveRoot | null = null;
  let scope = new AbortController();
  let employees = [firstEmployee, secondEmployee];
  const memoryReads = vi.fn<
    (input: string, init?: RequestInit) => Promise<Response>
  >(async () => new Response(null, { status: 500 }));
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('fetch', memoryReads);
  const ctx = {
    get(key: string) {
      return key === 'allriceWorkbenchQueries' ? queryHub : undefined;
    },
    effect(start: () => () => void) {
      dispose = start();
    },
    sessions: {
      list: {
        getSnapshot: () => ({ ids: [], byId: {} }),
        subscribe: () => () => {},
      },
    },
  } as unknown as Context;
  const workbench = {
    signal: owner.signal,
    queryReadAuthority: () => readAuthority.signal,
    subscribeQueryReadAuthority(listener: () => void) {
      readListeners.add(listener);
      return () => readListeners.delete(listener);
    },
    loginSessionId: id(19),
    confirmLogout(sessionId: string) {
      if (sessionId !== id(19)) return false;
      owner.abort();
      return true;
    },
    getDirectory: () => ({
      workspace: {
        organizationId,
        workspaceId,
        viewerId: personId,
        employees: employees.map((id) => ({
          id,
          currentVersion: { manifest: { name: id } },
        })),
      },
    }),
    subscribeDirectory(listener: () => void) {
      directory.add(listener);
      return () => directory.delete(listener);
    },
  } as unknown as EmployeeAccountWorkbenchPort;
  const confirmLogout = vi.spyOn(workbench, 'confirmLogout');
  bindEmployeeAccountPanels(ctx, workbench, {
    getSnapshot: () => view,
    subscribe(listener) {
      selected.add(listener);
      return () => selected.delete(listener);
    },
  });
  const [, port] = vi.mocked(bindEmployeePanelsHttp).mock.lastCall!;

  return {
    reconnect() {
      const previous = readAuthority;
      readAuthority = new AbortController();
      previous.abort();
      readListeners.forEach((listener) => listener());
    },
    subscriptions: () => [selected.size, readListeners.size],
    open(employeeInstanceId: string, threadId: string) {
      scope.abort();
      scope = new AbortController();
      view = {
        signal: scope.signal,
        root: {
          signal: owner.signal,
          target: {
            organizationId,
            personId,
            workspaceId,
            employeeInstanceId,
            threadId,
            vmId: id(6),
            nativeSessionId: threadId,
            nativeWorkspaceId: 'native-workspace',
          },
        },
      };
      selected.forEach((listener) => listener());
      return port.getSnapshot(
        threadId as Parameters<typeof port.getSnapshot>[0],
      );
    },
    setEmployees(current: string[]) {
      employees = current;
      directory.forEach((listener) => listener());
    },
    memoryReads: () =>
      memoryReads.mock.calls.filter(([path]) =>
        path.startsWith('/api/v1/memories'),
      ),
    queryDocument,
    confirmLogout,
    owner,
    close() {
      owner.abort();
      readAuthority.abort();
      scope.abort();
      dispose?.();
    },
  };
}

it('rebinds both panels on 100 replacements of the same root, fences old responses and keeps a denied employee closed', async () => {
  const f = fixture({ withQueryHub: true });
  const filesEvents = vi.spyOn(window, 'addEventListener');
  const nativeId = id(11);
  const [, port, resolve] = vi.mocked(bindEmployeePanelsHttp).mock.lastCall!;
  const current = () =>
    port.getSnapshot(nativeId as Parameters<typeof port.getSnapshot>[0])!;
  const changed = vi.fn();
  const off = port.subscribe(
    nativeId as Parameters<typeof port.getSnapshot>[0],
    changed,
  );
  const stale = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  try {
    const initial = f.open(firstEmployee, nativeId)!;
    const account = resolve!(nativeId, initial);
    const lateFiles = initial.files.queryScope!.fetch({
      resource: 'files',
      read: () => {
        started.resolve();
        return stale.promise;
      },
    });
    const lateMaterials = initial.materials.queryScope!.fetch({
      resource: 'materials',
      read: () => stale.promise,
    });
    const rejected = Promise.all([
      expect(lateFiles).rejects.toBeDefined(),
      expect(lateMaterials).rejects.toBeDefined(),
    ]);
    await started.promise;
    changed.mockClear();
    for (let n = 0; n < 100; n++) {
      const previous = current();
      f.reconnect();
      const next = current();
      expect(previous.files.queryScope!.signal.aborted).toBe(true);
      expect(previous.materials.queryScope!.signal.aborted).toBe(true);
      expect(previous.dataAuthority!.aborted).toBe(true);
      expect(next.scopeKey).toBe(initial.scopeKey);
      await expect(
        next.files.queryScope!.fetch({
          resource: 'files',
          read: async () => 'files:' + n,
        }),
      ).resolves.toBe('files:' + n);
      await expect(
        next.materials.queryScope!.fetch({
          resource: 'materials',
          read: async () => 'materials:' + n,
        }),
      ).resolves.toBe('materials:' + n);
    }
    stale.resolve('old bytes');
    await rejected;
    expect(account?.signal?.aborted).toBe(true);
    expect(changed).toHaveBeenCalledTimes(100);
    expect(f.subscriptions()).toEqual([1, 1]);
    expect(
      filesEvents.mock.calls.filter(
        ([name, , options]) =>
          name === 'allrice:workbench-files-changed' &&
          typeof options === 'object' &&
          !options.signal?.aborted,
      ),
    ).toHaveLength(1);
    f.queryDocument!.denyScope('employee', {
      workspaceId,
      employeeInstanceId: firstEmployee,
    });
    f.reconnect();
    const read = vi.fn(async () => 'protected bytes');
    for (const scope of [
      current().files.queryScope!,
      current().materials.queryScope!,
    ]) {
      await expect(
        scope.fetch({ resource: 'protected', read }),
      ).rejects.toBeDefined();
    }
    expect(read).not.toHaveBeenCalled();
    expect(resolve!(nativeId, current())).toBeNull();
  } finally {
    off();
    f.close();
    expect(f.subscriptions()).toEqual([0, 0]);
    filesEvents.mockRestore();
  }
});

it('opens and switches conversations without registering or fetching employee memory', () => {
  const f = fixture();
  try {
    for (const [employee, thread] of [
      [firstEmployee, id(11)],
      [secondEmployee, id(12)],
      [firstEmployee, id(13)],
    ] as const) {
      expect(f.open(employee, thread)).not.toHaveProperty('experience');
    }
    expect(f.memoryReads()).toHaveLength(0);
  } finally {
    f.close();
  }
});
it('increments filesUnread on allrice:workbench-files-changed after prior read and clears only when onRead is called (CARBON-REVIEW Mandatory Tests #4 & #5)', async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  });
  const win = new EventTarget();
  const f = fixture();
  vi.stubGlobal('window', win);
  let deliverableIds = [id(101)];
  vi.stubGlobal('fetch', async (input: string) => {
    if (String(input).includes('/deliverables')) {
      return Response.json({
        viewerId: personId,
        objectIds: deliverableIds,
      });
    }
    return new Response(null, { status: 500 });
  });
  try {
    const [, port] = vi.mocked(bindEmployeePanelsHttp).mock.lastCall!;
    f.open(firstEmployee, id(11));
    const snapshot = port.getSnapshot(
      id(11) as Parameters<typeof port.getSnapshot>[0],
    )!;
    // Initial catalog load records baseline ids as seen (unread = 0).
    await vi.waitFor(() =>
      expect(snapshot.filesUnreadSource?.getSnapshot()).toBe(0),
    );
    // User views files tab once -> marks file-1 as read.
    snapshot.files.onRead?.();
    expect(snapshot.filesUnreadSource?.getSnapshot()).toBe(0);

    // User switches away (files tab hidden -> onRead NOT called) and a new deliverable arrives.
    deliverableIds = [id(101), id(102)];
    win.dispatchEvent(new Event('allrice:workbench-files-changed'));
    await vi.waitFor(() =>
      expect(snapshot.filesUnreadSource?.getSnapshot()).toBe(1),
    );

    // Only when user switches back to files tab and calls onRead() does unread clear to 0.
    snapshot.files.onRead?.();
    expect(snapshot.filesUnreadSource?.getSnapshot()).toBe(0);
  } finally {
    f.close();
  }
});

it('never re-fetches memories when openEmployeeScope is denied for an active or unopened employee (P1-A)', async () => {
  const f = fixture({ withQueryHub: true });
  try {
    f.open(firstEmployee, id(11));
    for (const employeeInstanceId of [firstEmployee, secondEmployee]) {
      f.queryDocument!.denyScope('employee', {
        workspaceId,
        employeeInstanceId,
      });
      f.open(employeeInstanceId, id(12));
    }
    expect(f.memoryReads()).toHaveLength(0);
  } finally {
    f.close();
  }
});

it('passes explicit aborted query scopes for files and materials when workspace access is denied', () => {
  const f = fixture({ withQueryHub: true });
  try {
    const [, port] = vi.mocked(bindEmployeePanelsHttp).mock.lastCall!;
    f.queryDocument!.denyScope('workspace', { workspaceId });
    f.open(firstEmployee, id(15));
    const snapshot = port.getSnapshot(
      id(15) as Parameters<typeof port.getSnapshot>[0],
    )!;
    expect(snapshot.files.queryScope).toBeDefined();
    expect(snapshot.files.queryScope!.signal.aborted).toBe(true);
    expect(snapshot.materials.queryScope).toBeDefined();
    expect(snapshot.materials.queryScope!.signal.aborted).toBe(true);
  } finally {
    f.close();
  }
});

it('routes 401 from files/materials onAuthStatus to queryDocument.denyScope(login) + confirmLogout and binds initialDeliverableDenialRevision on open', () => {
  const f = fixture({ withQueryHub: true });
  try {
    const [, port] = vi.mocked(bindEmployeePanelsHttp).mock.lastCall!;
    f.open(firstEmployee, id(16));
    const snapshot = port.getSnapshot(
      id(16) as Parameters<typeof port.getSnapshot>[0],
    )!;
    const filesScope = snapshot.files.queryScope!;
    expect(filesScope.denialRevision).toBe(0);

    // Bump denialRevision before opening a file preview -> filePreview records exact revision.
    filesScope.clearResourceData('deliverables');
    expect(filesScope.denialRevision).toBe(1);
    snapshot.files.onOpen({
      objectId: id(901),
      workspaceId,
      fileName: 'report.md',
      mediaType: 'text/markdown',
      checksum: '0'.repeat(64),
      sizeBytes: 12,
      createdAt: '2026-12-01T00:00:00.000Z',
      ownedByMe: true,
      canMaintain: true,
      revision: 1,
      sharing: { scope: 'personal', departmentIds: [], departmentNames: [] },
      category: 'artifact',
      sessionIds: [id(16)],
      artifact: null,
      isReference: false,
      reference: null,
      origin: 'business-deliverable',
      favorite: false,
      canPublishReference: true,
      sources: [],
    } as Parameters<typeof snapshot.files.onOpen>[0]);
    const opened = port.getSnapshot(
      id(16) as Parameters<typeof port.getSnapshot>[0],
    )!;
    expect(opened.filePreview?.initialDeliverableDenialRevision).toBe(1);

    // 401 via onAuthStatus terminates the entire queryDocument and confirms logout.
    expect(f.queryDocument!.signal.aborted).toBe(false);
    opened.files.onAuthStatus?.(401);
    expect(f.queryDocument!.signal.aborted).toBe(true);
    expect(opened.files.queryScope!.signal.aborted).toBe(true);
    expect(opened.materials.queryScope!.signal.aborted).toBe(true);
  } finally {
    f.close();
  }
});

function boundPanel(f: ReturnType<typeof fixture>, fetcher: typeof fetch) {
  const [, source, resolve] = vi.mocked(bindEmployeePanelsHttp).mock.lastCall!;
  const port = createEmployeePanelsDataPort(
    source,
    createEmployeePanelsHttpResolver(resolve!, f.owner.signal, {
      fetch: fetcher,
    }),
    f.owner.signal,
  );
  const session = id(16) as Parameters<typeof source.getSnapshot>[0];
  f.open(firstEmployee, session);
  return () => port.getSnapshot(session)!;
}

it.each([
  ['missing', 401, 'login'],
  ['session', 403, 'login'],
  ['viewer', 409, 'login'],
  ['workspace', 403, 'workspace'],
  ['employee', 403, 'employee'],
  ['item', 404, 'item'],
  ['conflict', 409, null],
] as const)(
  'maps real file BFF %s through the HTTP resolver to the owning query document',
  async (mode, status, level) => {
    const f = fixture({ withQueryHub: true });
    const doc = f.queryDocument!;
    try {
      const other = doc.openWorkspaceScope(
        { workspaceId: id(44), moduleId: 'other' },
        f.owner.signal,
      );
      const sibling = doc.openEmployeeScope(
        { workspaceId, employeeInstanceId: secondEmployee, moduleId: 'other' },
        f.owner.signal,
      );
      const handlers = createEmployeePanelsHandlers({
        ...employeePanelsDependencies,
        context: async () =>
          mode === 'missing'
            ? null
            : {
                requestId: id(93),
                sessionId: mode === 'session' ? id(90) : id(19),
                actor: {
                  type: 'user',
                  id: mode === 'viewer' ? id(91) : personId,
                },
                organizationId,
                workspaceId: mode === 'workspace' ? id(92) : workspaceId,
                memberships: [],
                authenticatedAt: new Date().toISOString(),
              },
        authorize: async () => {
          if (mode === 'employee')
            throw new EmployeePanelAccessLost('employee');
          if (mode === 'item')
            throw new ArtifactReviewError('artifact_not_found');
          if (mode === 'conflict')
            throw new ReferenceLibraryError('version_conflict');
          throw Error('identity precondition missed');
        },
      });
      let transport!: AbortSignal;
      const view = boundPanel(f, async (input, init) => {
        transport = init!.signal!;
        const request = new Request(
          new URL(String(input), 'https://test.invalid'),
          init,
        );
        expect(request.headers.get('x-allrice-expected-session-id')).toBe(
          id(19),
        );
        expect(request.headers.get('x-allrice-expected-viewer-id')).toBe(
          personId,
        );
        const response = await handlers.listDeliverables(request, {
          params: Promise.resolve({ panelEmployeeInstanceId: firstEmployee }),
        });
        expect(response.status).toBe(status);
        expect(response.headers.get('x-allrice-panel-access-loss')).toBe(level);
        return response;
      });
      const { files, materials } = view();
      const scope = files.queryScope!;
      files.onOpen(createSyntheticPanelsData().files.files[0]!);
      expect(view().filePreview).toBeDefined();
      await scope.setData('deliverables', 'private');
      await materials.queryScope!.setData('enterprise-materials', 'sibling');
      let boardAuthority: AbortSignal | undefined;
      if (level === 'item') {
        sharedScienceReviewBoardCache.switchScope(
          scienceReviewBoardScopeKey({
            organizationId,
            workspaceId,
            employeeInstanceId: firstEmployee,
            viewerId: personId,
            loginSessionId: id(19),
          }),
        );
        boardAuthority = sharedScienceReviewBoardCache.getScopeSignal();
      }
      const cause = await files
        .dataClient!.listDeliverables({ workspaceId }, scope.signal)
        .catch((error: unknown) => error);
      expect(cause).toMatchObject({ status });
      if (boardAuthority) expect(boardAuthority.aborted).toBe(true);
      if (isWorkbenchReadDeniedStatus(cause))
        clearDeliverablesScopeOnDenial(scope, {
          cause,
          onAuthStatus: files.onAuthStatus,
        });
      expect(doc.signal.aborted).toBe(level === 'login');
      expect(f.confirmLogout).toHaveBeenCalledTimes(level === 'login' ? 1 : 0);
      expect(other.signal.aborted).toBe(level === 'login');
      expect(sibling.signal.aborted).toBe(
        level === 'login' || level === 'workspace',
      );
      expect(
        doc.isDenied({ workspaceId, employeeInstanceId: firstEmployee }),
      ).toBe(
        level === 'login' || level === 'workspace' || level === 'employee',
      );
      expect(scope.getData('deliverables')).toBe(level ? undefined : 'private');
      expect(materials.queryScope!.getData('enterprise-materials')).toBe(
        level === 'item' || !level ? 'sibling' : undefined,
      );
      if (level === 'employee' || level === 'workspace') {
        expect(view().files.queryScope!.signal.aborted).toBe(true);
        expect(view().materials.queryScope!.signal.aborted).toBe(true);
        expect(view().filePreview).toBeUndefined();
        expect(view().files.readOnly).toBe(true);
        expect(view().dataAuthority).toBeUndefined();
        expect(view().files.dataClient).not.toBe(files.dataClient);
        expect(transport.aborted).toBe(true);
        await expect(
          files.dataClient!.listDeliverables(
            { workspaceId },
            new AbortController().signal,
          ),
        ).rejects.toThrow();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['commit', 'revoke'] as const)(
  'keeps the real favorite PUT across onOpen / close and observes late %s',
  async (mode) => {
    const f = fixture({ withQueryHub: true });
    const file = createSyntheticPanelsData().files.files[0]!;
    try {
      let transport!: AbortSignal, release!: () => void;
      const read = boundPanel(f, async (_, init) => {
        expect(init?.method).toBe('PUT');
        transport = init!.signal!;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return Response.json({
          objectId: file.objectId,
          viewerId: personId,
          favorite: true,
        });
      });
      const client = read().files.dataClient!;
      const result = client.favorite(
        { workspaceId, objectId: file.objectId, body: { favorite: true } },
        new AbortController().signal,
      );
      read().files.onOpen(file);
      expect(read().filePreview?.objectId).toBe(file.objectId);
      expect(read().files.dataClient).toBe(client);
      expect(transport.aborted).toBe(false);
      read().filePreview!.close();
      expect(read().filePreview).toBeUndefined();
      expect(transport.aborted).toBe(false);
      if (mode === 'revoke') f.open(secondEmployee, id(17));
      expect(transport.aborted).toBe(mode === 'revoke');
      release();
      if (mode === 'commit')
        await expect(result).resolves.toMatchObject({ favorite: true });
      else await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      f.close();
    }
  },
);

it('retires a pending non-query favorite transport when a sibling read reports workspace loss', async () => {
  const f = fixture({ withQueryHub: true });
  const { objectId } = createSyntheticPanelsData().files.files[0]!;
  let transport!: AbortSignal;
  let release!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => {
    release = resolve;
  });
  try {
    const read = boundPanel(f, async (_, init) => {
      if (init?.method === 'PUT') {
        transport = init.signal!;
        return held;
      }
      return new Response(null, {
        status: 403,
        headers: { 'x-allrice-panel-access-loss': 'workspace' },
      });
    });
    const client = read().files.dataClient!;
    const caller = new AbortController();
    const pending = client.favorite(
      { workspaceId, objectId, body: { favorite: true } },
      caller.signal,
    );
    expect(transport.aborted).toBe(false);
    await expect(
      client.listDeliverables({ workspaceId }, caller.signal),
    ).rejects.toMatchObject({ status: 403 });
    expect(caller.signal.aborted).toBe(false);
    expect(transport.aborted).toBe(true);
    release(Response.json({ objectId, viewerId: personId, favorite: true }));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    f.close();
  }
});

it('routes dialog options HTTP 401 through the bound account owner and clears sibling data once', async () => {
  const f = fixture({ withQueryHub: true });
  const pending = Promise.withResolvers<Response>();
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    expect(String(url)).toContain('/materials/options?');
    return pending.promise;
  });
  const read = boundPanel(f, fetcher);
  const { files, materials } = read();
  const mount = await createLauncherMount();
  let result!: ReturnType<typeof useReferencePublicationOptions>;
  function Options() {
    result = useReferencePublicationOptions({ ...files, active: true });
    return null;
  }
  try {
    await materials.queryScope!.setData('sibling', 'private');
    await mount.render(createElement(Options));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => {
      pending.resolve(Response.json({}, { status: 401 }));
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    await mount.render(createElement(Options));
    expect(result).toEqual({ error: '无权访问' });
    expect(materials.queryScope!.getData('sibling')).toBeUndefined();
    expect(f.queryDocument!.signal.aborted).toBe(true);
    expect(f.confirmLogout).toHaveBeenCalledExactlyOnceWith(id(19));
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    await mount.dispose();
    f.close();
  }
});
