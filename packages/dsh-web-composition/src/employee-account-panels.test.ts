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
