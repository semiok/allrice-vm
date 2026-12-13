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
import { employeeMemoryClient } from '../../../apps/web/lib/memory/employee-memory-client';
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
            owner.signal,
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
  let memoryStatus = 500;
  const memoryReads = vi.fn<
    (input: string, init?: RequestInit) => Promise<Response>
  >(async (input) => {
    if (!String(input).startsWith('/api/v1/memories/manage?'))
      return new Response(null, { status: 500 });
    const query = new URL(input, 'http://example.test').searchParams;
    const current = query.get('instanceId');
    return memoryStatus === 200
      ? Response.json({
          schemaVersion: 2,
          workspaceId,
          instanceId: current,
          counts: { active: 0, pending: 0, maxActive: 100 },
          active: [],
          pending: [],
        })
      : new Response(null, { status: memoryStatus });
  });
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
      const experience = port.getSnapshot(
        threadId as Parameters<typeof port.getSnapshot>[0],
      )?.experience;
      if (!experience || !('management' in experience))
        throw Error('Missing account memory pane');
      return experience.management;
    },
    setEmployees(current: string[]) {
      employees = current;
      directory.forEach((listener) => listener());
    },
    serveMemory(status: number) {
      memoryStatus = status;
    },
    memoryReads: () =>
      memoryReads.mock.calls.filter(([path]) =>
        path.startsWith('/api/v1/memories/manage?'),
      ),
    createKeys: () =>
      memoryReads.mock.calls.flatMap(([path, options]) =>
        path === '/api/v1/memories' && typeof options?.body === 'string'
          ? [JSON.parse(options.body).idempotencyKey as string]
          : [],
      ),
    queryDocument,
    confirmLogout,
    owner,
    close() {
      owner.abort();
      scope.abort();
      dispose?.();
    },
  };
}

it('retains only the same employee draft across conversation focus and clears a withdrawn employee even while away', () => {
  const f = fixture();
  try {
    const first = f.open(firstEmployee, id(11)).drafts!;
    const draft = { row: null, summary: '原员工私有草稿', details: '正文' };
    first.writeDraft(draft);
    const other = f.open(secondEmployee, id(12)).drafts!;
    expect(other.readDraft()).toBeNull();
    other.writeDraft({ ...draft, summary: '另一员工草稿' });
    expect(f.open(firstEmployee, id(13)).drafts?.readDraft()).toBe(draft);
    f.open(secondEmployee, id(12));
    f.setEmployees([secondEmployee]);
    expect(first.readDraft()).toBeNull();
    expect(other.readDraft()?.summary).toBe('另一员工草稿');
    f.setEmployees([firstEmployee, secondEmployee]);
    expect(f.open(firstEmployee, id(14)).drafts?.readDraft()).toBeNull();
    f.close();
    expect(other.readDraft()).toBeNull();
  } finally {
    f.close();
  }
});

it('purges employee drafts on a real denied list response through the account panel reader', async () => {
  const f = fixture();
  try {
    const memory = f.open(firstEmployee, id(11));
    memory.drafts?.writeDraft({ row: null, summary: '私有草稿', details: '' });
    f.serveMemory(403);
    await memory.listSource?.refresh();
    expect(memory.listSource?.getSnapshot().accessRevision).toBe(1);
    expect(memory.drafts?.readDraft()).toBeNull();
  } finally {
    f.close();
  }
});

it('retains an unknown creation receipt across a resource denial within the same login', async () => {
  const f = fixture();
  try {
    const memory = f.open(firstEmployee, id(11));
    const writes = memory.writes!;
    const client = employeeMemoryClient(memory, writes);
    const pair = { summary: '等待原回执', details: null };
    await expect(client.save(pair, null)).rejects.toThrow();
    expect(f.createKeys()).toHaveLength(1);

    f.serveMemory(403);
    await memory.listSource?.refresh();
    expect(writes.size).toBe(1);
    f.serveMemory(200);
    await memory.listSource?.refresh();
    await expect(client.save(pair, null)).rejects.toThrow();
    expect(f.createKeys()).toEqual([f.createKeys()[0], f.createKeys()[0]]);

    f.close();
    expect(writes.size).toBe(0);
  } finally {
    f.close();
  }
});

it('reuses one authorized memory request across roots and never shares another employee page', async () => {
  const f = fixture();
  try {
    f.serveMemory(200);
    const first = f.open(firstEmployee, id(11)).listSource!;
    const firstAgain = f.open(firstEmployee, id(12)).listSource!;
    expect(firstAgain).toBe(first);
    await firstAgain.ensure();
    expect(f.memoryReads()).toHaveLength(1);
    expect(
      new Headers(f.memoryReads()[0]?.[1]?.headers).get(
        'x-allrice-expected-session-id',
      ),
    ).toBe(id(19));
    const other = f.open(secondEmployee, id(14)).listSource!;
    await other.ensure();
    expect(other).not.toBe(first);
    expect(other.getSnapshot().page?.instanceId).toBe(secondEmployee);
    expect(
      f.open(firstEmployee, id(13)).listSource?.getSnapshot().page?.instanceId,
    ).toBe(firstEmployee);
    expect(f.memoryReads()).toHaveLength(2);
    f.serveMemory(403);
    await first.refresh();
    expect(first.getSnapshot().page).toBeNull();
    expect(other.getSnapshot().page?.instanceId).toBe(secondEmployee);
    f.serveMemory(401);
    await other.refresh();
    expect(other.getSnapshot().page).toBeNull();
  } finally {
    f.close();
  }
});

it('clears the current employee after a retired conversation confirms sign-in is required', () => {
  const f = fixture();
  try {
    const previous = f.open(firstEmployee, id(11));
    previous.drafts?.writeDraft({
      row: null,
      summary: '旧员工草稿',
      details: '',
    });
    const current = f.open(secondEmployee, id(12));
    current.drafts?.writeDraft({
      row: null,
      summary: '当前员工草稿',
      details: '',
    });
    previous.onSignInRequired?.();
    expect(current.ownerSignal?.aborted).toBe(true);
    expect(previous.drafts?.readDraft()).toBeNull();
    expect(current.drafts?.readDraft()).toBeNull();
    expect(current.listSource?.getSnapshot().page).toBeNull();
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
    f.serveMemory(200);
    const first = f.open(firstEmployee, id(11));
    await first.listSource?.ensure();
    expect(f.memoryReads()).toHaveLength(1);
    expect(first.listSource?.getSnapshot().page?.instanceId).toBe(
      firstEmployee,
    );

    // Deny the active employee through QueryDocument (e.g. from another module).
    f.queryDocument!.denyScope('employee', {
      workspaceId,
      employeeInstanceId: firstEmployee,
    });
    expect(first.listSource?.getSnapshot().page).toBeNull();
    expect(first.listSource?.signal?.aborted).toBe(true);

    // Switching conversations or re-opening the denied employee must NOT fall back to un-scoped fetches.
    const firstReopened = f.open(firstEmployee, id(12));
    await firstReopened.listSource?.ensure();
    await firstReopened.listSource?.refresh();
    expect(firstReopened.listSource?.signal?.aborted).toBe(true);
    expect(firstReopened.listSource?.getSnapshot().page).toBeNull();
    expect(f.memoryReads()).toHaveLength(1);

    // Deny a second employee BEFORE its memory state is ever created -> still ZERO fetches on first open.
    f.queryDocument!.denyScope('employee', {
      workspaceId,
      employeeInstanceId: secondEmployee,
    });
    const secondDenied = f.open(secondEmployee, id(13));
    await secondDenied.listSource?.ensure();
    expect(secondDenied.listSource?.signal?.aborted).toBe(true);
    expect(secondDenied.listSource?.getSnapshot().page).toBeNull();
    expect(f.memoryReads()).toHaveLength(1);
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
