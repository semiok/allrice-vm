import type { Context } from '@deepseek-ai/cordis';
import { afterEach, expect, it, vi } from 'vitest';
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

function fixture() {
  const owner = new AbortController();
  const selected = new Set<() => void>();
  const directory = new Set<() => void>();
  let dispose: (() => void) | undefined;
  let view: EmployeeAccountActiveRoot | null = null;
  let scope = new AbortController();
  let employees = [firstEmployee, secondEmployee];
  let memoryStatus = 500;
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal(
    'fetch',
    async (input: string) =>
      new Response(null, {
        status: String(input).startsWith('/api/v1/memories/manage?')
          ? memoryStatus
          : 500,
      }),
  );
  const ctx = {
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
    denyMemory() {
      memoryStatus = 403;
    },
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
    f.denyMemory();
    await memory.listSource?.refresh();
    expect(memory.listSource?.getSnapshot().accessRevision).toBe(1);
    expect(memory.drafts?.readDraft()).toBeNull();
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
