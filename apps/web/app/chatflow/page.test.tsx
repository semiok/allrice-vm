import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEntrySelectionInputSchema,
  encodeReferenceShortId,
} from '@allrice/contracts';
import { DataAccessError, IdentityError } from '@allrice/database';
import type * as Database from '@allrice/database';
import type * as NativeWorker from '../../lib/d-entry/native-worker';
import type * as Session from '../../lib/identity/session';
import ChatFlowPage from './page';
import ChatFlowEmployeesPage from './employees/page';
import ChatFlowGovernancePage from './governance/page';
import HomePage from '../page';
import LegacyWorkbenchPage from './4.0/page';
import EmployeeNativeEntryPage from './4.0/employee-entry-page';
import { controlAccountWorkbench } from '../../lib/d-entry/account-workbench-http';
import { EmployeeFirstStart } from './4.0/employee-first-start';
import {
  EmployeeAccountEntry,
  EmployeeAccountInitialSetup,
  EmployeeAccountOpening,
} from './4.0/employee-entry-transition';

const entry = vi.hoisted(() => ({
  host: 'localhost',
  context: vi.fn(),
  find: vi.fn(),
  findThread: vi.fn(),
  released: vi.fn(),
  createWorkspace: vi.fn(),
  prepareAssignments: vi.fn(),
  first: vi.fn(),
  savedSelection: vi.fn(),
  attempt: vi.fn(),
  assertSelection: vi.fn(),
  assertNative: vi.fn(),
  releasedOrganization: vi.fn(),
  writableWorkspace: vi.fn(),
  organizationDenial: vi.fn(),
  startup: vi.fn(),
  prime: vi.fn(),
}));
vi.mock('@allrice/database', async (importOriginal) => ({
  ...(await importOriginal<typeof Database>()),
  prepareDEntryEntryAssignments: entry.prepareAssignments,
  isDEntryFirstEmployee: entry.first,
  requireDEntryAccountStartupIdentity: entry.assertSelection,
  requireDEntryNativeIdentity: entry.assertNative,
  readDEntryOrganizationRelease: entry.releasedOrganization,
  findWritableOrganizationWorkspace: entry.writableWorkspace,
  readOrganizationDraftDenial: entry.organizationDenial,
  findExistingDEntryAccountThread: (
    context: Parameters<typeof Database.findExistingDEntryAccountThread>[0],
    selection: Parameters<typeof Database.findExistingDEntryAccountThread>[1],
    ...rest: [signal?: AbortSignal, options?: object]
  ) =>
    entry.findThread(
      context,
      DEntrySelectionInputSchema.parse(selection),
      ...rest,
    ),
  hasDEntryAccountHttpPublication: () => true,
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => {
      if (name === 'allrice_session') return { value: 'fixture-login' };
      if (name === 'allrice_entry_attempt') return entry.attempt();
      return entry.savedSelection(name);
    },
  }),
  headers: async () => new Headers({ host: entry.host }),
}));
vi.mock('next/navigation', () => ({
  redirect: (path: string) => {
    throw Error(path);
  },
}));
vi.mock('../../lib/identity/session', async (original) => ({
  ...(await original<typeof Session>()),
  getRequestContext: async (
    request: Request,
    target?: {
      organizationId: string;
      workspaceId: string;
    },
  ) => {
    const context = await entry.context(request, target);
    if (!context || !target) return context;
    if (context.workspaceId && context.workspaceId !== target.workspaceId)
      return null;
    return { ...context, ...target };
  },
  requireRequestContext: async () => {
    const context = await entry.context();
    if (!context) throw new DataAccessError('authentication_required');
    return context;
  },
}));
vi.mock('../../lib/d-entry/native-worker', async (original) => ({
  ...(await original<typeof NativeWorker>()),
  requestAccountWorkbench: entry.prime,
}));
vi.mock('../../lib/d-entry/released-profile-assets', () => ({
  readStartupProfileAssetUrls: entry.startup,
}));
vi.mock('../../lib/d-entry/entry-threads', () => ({
  findDEntryEmployee: entry.find,
  findDEntryCreationWorkspace: entry.createWorkspace,
  isDEntryPersonReleased: entry.released,
}));

const savedSelection = {
  workspaceId: '11111111-1111-4111-8111-111111111111',
  employeeInstanceId: '22222222-2222-4222-8222-222222222222',
  threadId: '33333333-3333-4333-8333-333333333333',
};
const currentLogin = {
  actor: { type: 'user', id: 'current-owner' },
  organizationId: 'current-organization',
  sessionId: 'current-login',
  workspaceId: null,
};
const entryView = {
  opening: EmployeeAccountOpening,
  'initial-setup': EmployeeAccountInitialSetup,
  'first-employee': EmployeeFirstStart,
};
const entryProof = (value: string) =>
  createHmac('sha256', 'fixture-login')
    .update('d-entry:' + value)
    .digest('hex');

async function openEntry(selectors: Record<string, string | string[]> = {}) {
  const url = new URL('http://localhost/api/v1/d-entry/account/entry');
  for (const [key, value] of Object.entries(selectors))
    for (const item of Array.isArray(value) ? value : [value])
      url.searchParams.append(key, item);
  const response = await controlAccountWorkbench(
    new Request(url, { method: 'POST', headers: { origin: url.origin } }),
    'entry',
  );
  if (response.ok) {
    const { kind, ...props } = await response.json();
    return { type: entryView[kind as keyof typeof entryView], props };
  }
  if (response.status === 409) {
    expect(response.headers.get('x-allrice-entry-recover')).toBe('1');
    throw Error('/');
  }
  const status =
    response.status === 403
      ? 'denied'
      : response.status === 400
        ? 'selection-unavailable'
        : 'failed';
  return { props: { status } };
}

describe('ChatFlow 4.2 default entry routing', () => {
  beforeEach(() => {
    entry.releasedOrganization.mockResolvedValue({ released: true });
    entry.organizationDenial.mockResolvedValue('account');
    entry.writableWorkspace.mockResolvedValue(null);
    entry.assertNative.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    entry.host = 'localhost';
  });

  it('uses the employee entry at root and redirects legacy workbench bookmarks with their selectors', async () => {
    const searchParams = Promise.resolve(savedSelection);
    for (const host of [
      'localhost',
      'allrice.bplabs.xyz',
      'allricevm.bplabs.xyz',
    ]) {
      entry.host = host;
      const home = await HomePage({ searchParams });
      expect(home.props.children[1].type).toBe(EmployeeNativeEntryPage);
      await expect(LegacyWorkbenchPage({ searchParams })).rejects.toThrow(
        new Error('/?' + new URLSearchParams(savedSelection)),
      );
      await expect(ChatFlowPage({ searchParams })).rejects.toThrow(
        new Error('/?' + new URLSearchParams(savedSelection)),
      );
      expect(() => ChatFlowEmployeesPage()).toThrow(new Error('/'));
      expect(() => ChatFlowGovernancePage()).toThrow(new Error('/'));
    }
    entry.host = 'allrice-admin.bplabs.xyz';
    await expect(HomePage({ searchParams })).rejects.toThrow(
      new Error('/runtime-console'),
    );
    expect(entry.released).not.toHaveBeenCalled();
    expect(entry.find).not.toHaveBeenCalled();
  });

  it('preserves the complete selection when a legacy bookmark has retired aliases', async () => {
    const searchParams = Promise.resolve({
      ...savedSelection,
      session: 'old-thread',
      employee: 'old-employee',
      organizationId: 'legacy-organization',
    });
    const target = '/?' + new URLSearchParams(savedSelection);
    await expect(ChatFlowPage({ searchParams })).rejects.toHaveProperty(
      'message',
      target,
    );
    await expect(LegacyWorkbenchPage({ searchParams })).rejects.toHaveProperty(
      'message',
      target,
    );
  });

  it('routes reference downloads and recovers legacy chat bookmarks', async () => {
    const organizationId = '10000000-0000-4000-8000-000000000000';
    const workspaceId = '10000000-0000-4000-8000-000000000001';
    const referenceSource = '10000000-0000-4000-8000-000000000002';
    const referenceRevision = '10000000-0000-4000-8000-000000000003';
    await expect(
      ChatFlowPage({
        searchParams: Promise.resolve({
          organizationId,
          workspaceId,
          referenceSource,
          referenceRevision,
        }),
      }),
    ).rejects.toThrow(
      `/r/${encodeReferenceShortId(referenceRevision)}?download=1`,
    );
    await expect(
      ChatFlowPage({
        searchParams: Promise.resolve({ workspaceId }),
      }),
    ).rejects.toThrow(`/?workspaceId=${workspaceId}`);
    await expect(
      ChatFlowPage({
        searchParams: Promise.resolve({ organizationId, workspaceId }),
      }),
    ).rejects.toHaveProperty('message', '/');
    await expect(
      ChatFlowPage({
        searchParams: Promise.resolve({ workspaceId: 'not-a-uuid' }),
      }),
    ).rejects.toHaveProperty('message', '/');
    await expect(
      ChatFlowPage({
        searchParams: Promise.resolve({
          workspaceId: [workspaceId, workspaceId],
        }),
      }),
    ).rejects.toHaveProperty('message', '/');
    await expect(
      ChatFlowPage({
        searchParams: Promise.resolve({ employee: '', session: 'old' }),
      }),
    ).rejects.toHaveProperty('message', '/');
    await expect(
      ChatFlowPage({
        searchParams: Promise.resolve({ workspaceId, session: 'old' }),
      }),
    ).rejects.toHaveProperty('message', '/?workspaceId=' + workspaceId);
  });
  it('offers the first employee form only with an authorized creation workspace', async () => {
    entry.context.mockResolvedValue({
      actor: { type: 'user', id: 'owner' },
      organizationId: 'organization',
      sessionId: 'login',
    });
    entry.find.mockResolvedValue(null);
    entry.prepareAssignments.mockResolvedValue(null);
    entry.createWorkspace
      .mockResolvedValueOnce('writable')
      .mockResolvedValueOnce(null);
    const empty = await openEntry();
    expect(empty.type).toBe(EmployeeFirstStart);
    expect(entry.startup).not.toHaveBeenCalled();
    expect(empty.props).toEqual({
      organizationId: 'organization',
      sessionId: 'login',
      workspaceId: 'writable',
      viewerId: 'owner',
    });
    const denied = await openEntry();
    expect(denied.type).not.toBe(EmployeeFirstStart);
    expect(denied.props).toEqual({ status: 'denied' });
  });
  it('auto-prepares the account only on first use', async () => {
    const owner = {
      actor: { type: 'user', id: 'owner' },
      organizationId: 'organization',
      sessionId: 'login',
    };
    entry.context.mockResolvedValue(owner);
    entry.find.mockResolvedValue(null);
    entry.prepareAssignments.mockResolvedValue(null);
    entry.createWorkspace.mockResolvedValue('writable');
    entry.first.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    entry.startup.mockResolvedValue(['/sealed-account-entry']);
    const first = await openEntry();
    expect(first.type).toBe(EmployeeAccountInitialSetup);
    expect(first.props).toMatchObject({
      sessionId: 'login',
      startupAssets: ['/sealed-account-entry'],
    });
    expect(entry.prime).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        context: { ...owner, workspaceId: 'writable' },
      }),
      'first-entry',
      { workspaceId: 'writable', phase: 'prepare' },
    );
    expect((await openEntry()).type).toBe(EmployeeFirstStart);
  });
  it('opens a draft if another tab completes setup during discovery', async () => {
    const selected = {
      workspaceId: '11111111-1111-4111-8111-111111111111',
      employeeInstanceId: '22222222-2222-4222-8222-222222222222',
    };
    entry.context.mockResolvedValue({
      actor: { type: 'user', id: 'owner' },
      organizationId: 'organization',
      sessionId: 'login',
    });
    entry.find.mockResolvedValueOnce(null).mockResolvedValueOnce(selected);
    entry.prepareAssignments.mockResolvedValue(null);
    entry.createWorkspace.mockResolvedValue(selected.workspaceId);
    entry.first.mockResolvedValue(false);
    const page = await openEntry();
    expect(page.type).toBe(EmployeeAccountOpening);
    expect(page.props.href).toBe(
      '/?' + new URLSearchParams({ mode: 'draft', ...selected }),
    );
  });
  it('uses directory discovery for a new tab regardless of the legacy shared selection', async () => {
    const owner = {
      actor: { type: 'user', id: 'owner' },
      organizationId: 'organization',
      sessionId: 'login',
    };
    entry.context.mockResolvedValue(owner);
    entry.savedSelection.mockReturnValue({ value: 'legacy-selection' });
    await openEntry();
    expect(entry.find).toHaveBeenCalledWith(owner);
    expect(entry.savedSelection).not.toHaveBeenCalled();
    expect(entry.assertSelection).not.toHaveBeenCalled();
  });
  it('opens an existing assignment materialized during the zero employee check', async () => {
    const selected = {
      workspaceId: '11111111-1111-4111-8111-111111111111',
      employeeInstanceId: '22222222-2222-4222-8222-222222222222',
    };
    const owner = {
      actor: { type: 'user', id: 'owner' },
      organizationId: 'organization',
      sessionId: 'login',
      workspaceId: selected.workspaceId,
    };
    entry.context.mockResolvedValue(owner);
    entry.find.mockResolvedValue(null);
    entry.createWorkspace.mockResolvedValue(selected.workspaceId);
    entry.prepareAssignments.mockResolvedValue(selected);
    entry.startup.mockResolvedValue(['/sealed-account-entry']);
    const page = await openEntry();
    expect(entry.prepareAssignments).toHaveBeenCalledWith(owner);
    expect(page.type).toBe(EmployeeAccountOpening);
    expect(page.props).toEqual({
      href: '/?' + new URLSearchParams({ mode: 'draft', ...selected }),
      startupAssets: ['/sealed-account-entry'],
      organizationId: 'organization',
      sessionId: 'login',
      selection: { mode: 'draft', ...selected },
    });
    expect(entry.startup).toHaveBeenCalledExactlyOnceWith(undefined, 'account');
  });
  it('opens an explicit new session for the authorized employee even with existing history', async () => {
    const selection = {
      workspaceId: '11111111-1111-4111-8111-111111111111',
      employeeInstanceId: '22222222-2222-4222-8222-222222222222',
    };
    const organizationId = '33333333-3333-4333-8333-333333333333';
    const sessionId = '44444444-4444-4444-8444-444444444444';
    const context = {
      actor: { type: 'user', id: 'owner' },
      organizationId,
      sessionId,
    };
    entry.context.mockResolvedValue(context);
    entry.startup.mockResolvedValue(['/sealed-account-entry']);
    const draft = { mode: 'draft', ...selection };
    entry.findThread.mockResolvedValue(savedSelection.threadId);
    const page = await openEntry(draft);
    expect(entry.assertSelection).toHaveBeenCalledExactlyOnceWith(
      context,
      draft,
    );
    expect(page.type).toBe(EmployeeAccountOpening);
    expect(entry.findThread).not.toHaveBeenCalled();
    expect(page.props).toEqual({
      selection: draft,
      href: '/?' + new URLSearchParams(draft),
      organizationId,
      sessionId,
      startupAssets: ['/sealed-account-entry'],
    });
  });
  it.each([false, true])(
    'opens existing history without preparing a new session (employee selector: %s)',
    async (explicit) => {
      entry.context.mockResolvedValue(currentLogin);
      const { workspaceId, employeeInstanceId, threadId } = savedSelection;
      const employee = { workspaceId, employeeInstanceId };
      entry.find.mockResolvedValue(employee);
      entry.findThread.mockResolvedValue(threadId);
      const page = await openEntry(explicit ? employee : undefined);
      expect(page.props).toMatchObject({ selection: savedSelection });
      expect(entry.findThread).toHaveBeenCalledExactlyOnceWith(
        currentLogin,
        employee,
        expect.any(AbortSignal),
      );
      expect(entry.prime).not.toHaveBeenCalled();
    },
  );
  it('renders the denied trial entry when the original login has lost its tenant', async () => {
    entry.host = 'allricevm.bplabs.xyz';
    entry.context.mockRejectedValue(
      new IdentityError('tenant_context_invalid'),
    );
    const input = { searchParams: Promise.resolve({}) };
    await expect(ChatFlowPage(input)).rejects.toThrow('/');
    const denied = await EmployeeNativeEntryPage(input);
    expect(denied.type).toBe(EmployeeAccountEntry);
    expect(denied.props).toEqual({});
    expect(entry.find).not.toHaveBeenCalled();
  });

  it.each(['denied', 'failed'])(
    'reauthenticates a saved entry with an old %s marker and keeps its selectors in next',
    async (openError) => {
      entry.context.mockResolvedValue(null);
      const next = '/?' + new URLSearchParams(savedSelection);
      await expect(
        EmployeeNativeEntryPage({
          searchParams: Promise.resolve({ ...savedSelection, openError }),
        }),
      ).rejects.toThrow('/login?' + new URLSearchParams({ next }));
      expect(entry.assertSelection).not.toHaveBeenCalled();
      expect(entry.find).not.toHaveBeenCalled();
    },
  );

  it('preserves an authorized deep link without running default discovery', async () => {
    entry.context.mockResolvedValue(currentLogin);
    const page = await openEntry(savedSelection);
    expect(entry.assertSelection).toHaveBeenCalledExactlyOnceWith(
      currentLogin,
      savedSelection,
    );
    expect(entry.find).not.toHaveBeenCalled();
    expect(page.type).toBe(EmployeeAccountOpening);
    expect(page.props.href).toBe('/?' + new URLSearchParams(savedSelection));
  });

  it.each([
    ['authorization_denied', 'denied'],
    ['not_found', 'failed'],
  ] as const)(
    'recovers %s behind an old %s marker using only the current login for discovery',
    async (code, openError) => {
      entry.context.mockResolvedValue(currentLogin);
      entry.assertSelection.mockRejectedValue(new DataAccessError(code));
      entry.findThread.mockRejectedValue(new DataAccessError(code));
      entry.find.mockResolvedValue(null);
      entry.createWorkspace.mockResolvedValue('current-workspace');
      await expect(openEntry({ ...savedSelection, openError })).rejects.toThrow(
        /^\/$/,
      );
      expect(entry.find).toHaveBeenCalledExactlyOnceWith(currentLogin);
      expect(entry.createWorkspace).toHaveBeenCalledExactlyOnceWith(
        currentLogin,
      );
      expect(entry.prepareAssignments).not.toHaveBeenCalled();
      expect(entry.prime).not.toHaveBeenCalled();
    },
  );

  it('falls back to a published conversation for the same employee when the saved thread is missing', async () => {
    entry.context.mockResolvedValue(currentLogin);
    entry.assertSelection.mockRejectedValueOnce(
      new DataAccessError('not_found'),
    );
    const alternative = '44444444-4444-4444-8444-444444444444';
    entry.findThread.mockResolvedValue(alternative);
    const page = await openEntry(savedSelection);
    const { workspaceId, employeeInstanceId } = savedSelection;
    expect(page.props).toMatchObject({
      selection: { threadId: alternative, workspaceId, employeeInstanceId },
      replace: true,
    });
    expect(entry.findThread).toHaveBeenCalledExactlyOnceWith(
      currentLogin,
      { workspaceId, employeeInstanceId },
      expect.any(AbortSignal),
      { excludeThreadId: savedSelection.threadId },
    );
    expect(entry.find).not.toHaveBeenCalled();
    expect(entry.prime).not.toHaveBeenCalled();
  });

  it('settles a stale target as denied when the current login has no default', async () => {
    const login = { ...currentLogin, workspaceId: 'current-workspace' };
    entry.context.mockResolvedValue(login);
    entry.find.mockResolvedValue(null);
    entry.createWorkspace.mockResolvedValue(null);
    expect((await openEntry(savedSelection)).props).toEqual({
      status: 'denied',
    });
    expect(entry.assertSelection).not.toHaveBeenCalled();
    expect(entry.find).toHaveBeenCalledExactlyOnceWith(login);
  });

  it.each(['D_ENTRY_THREAD_DISK_UNAVAILABLE', 'connection reset'])(
    'keeps an owned entry retryable after %s rather than discovering another entry',
    async (failure) => {
      entry.context.mockResolvedValue(currentLogin);
      entry.assertSelection.mockRejectedValue(new Error(failure));
      expect((await openEntry(savedSelection)).props).toEqual({
        status: 'failed',
      });
      expect(entry.find).not.toHaveBeenCalled();
      expect(entry.prime).not.toHaveBeenCalled();
    },
  );

  it('settles a document failure only for the login that observed it', async () => {
    entry.context.mockResolvedValue(currentLogin);
    entry.attempt.mockReturnValue({ value: entryProof('attempt') });
    const page = await openEntry({ ...savedSelection, openError: 'failed' });
    expect(page.props).toEqual({ status: 'failed' });
    expect(entry.assertSelection).toHaveBeenCalledExactlyOnceWith(
      currentLogin,
      savedSelection,
    );
    expect(entry.prime).not.toHaveBeenCalled();
  });

  it.each(['denied', 'failed'])(
    'honors an owned target after a new login with an old %s marker',
    async (openError) => {
      entry.context.mockResolvedValue(currentLogin);
      entry.attempt.mockReturnValue({ value: 'a'.repeat(64) });
      const shell = await EmployeeNativeEntryPage({
        searchParams: Promise.resolve({ ...savedSelection, openError }),
      });
      expect(shell.type).toBe(EmployeeAccountEntry);
      expect(shell.props).toEqual({});
      expect(entry.assertSelection).not.toHaveBeenCalled();
      const page = await openEntry({ ...savedSelection, openError });
      expect(page.type).toBe(EmployeeAccountOpening);
      expect(page.props.selection).toEqual(savedSelection);
    },
  );

  it('reauthorizes the employee before falling back from an unavailable saved thread', async () => {
    entry.context.mockResolvedValue(currentLogin);
    entry.findThread.mockResolvedValue(null);
    const openProof = entryProof(
      'missing:' + new URLSearchParams(savedSelection),
    );
    const page = await openEntry({
      ...savedSelection,
      openError: 'missing',
      openProof,
    });
    const { workspaceId, employeeInstanceId } = savedSelection;
    const draft = { mode: 'draft', workspaceId, employeeInstanceId };
    expect(page.props).toMatchObject({ selection: draft, replace: true });
    expect(entry.assertSelection).toHaveBeenCalledExactlyOnceWith(
      currentLogin,
      draft,
    );
    expect(entry.find).not.toHaveBeenCalled();
    expect(entry.prime).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ context: { ...currentLogin, workspaceId } }),
      'prepare',
      { selection: draft },
    );
    const forged = await openEntry({
      ...savedSelection,
      openError: 'missing',
      openProof: 'f'.repeat(64),
    });
    expect(forged.type).toBe(EmployeeAccountOpening);
    expect(forged.props.selection).toEqual(savedSelection);
  });

  it.each<Record<string, string | string[]>>([
    { threadId: ['one', 'two'], openError: 'denied' },
    { openError: ['failed', 'denied'] },
    { workspaceId: 'invalid', openError: 'failed' },
    { threadId: '', openError: 'denied' },
    { mode: 'draft' },
    { prepare: '1', mode: 'draft' },
  ])('rejects malformed selectors and markers %j', async (overrides) => {
    entry.context.mockResolvedValue(currentLogin);
    const page = await openEntry({ ...savedSelection, ...overrides });
    expect(page.props).toEqual({ status: 'selection-unavailable' });
    expect(entry.assertSelection).not.toHaveBeenCalled();
    expect(entry.find).not.toHaveBeenCalled();
  });

  it('retries prepareDEntryEntryAssignments automatically across transient PG 55P03 lock contention', async () => {
    const selected = {
      workspaceId: '11111111-1111-4111-8111-111111111111',
      employeeInstanceId: '22222222-2222-4222-8222-222222222222',
    };
    const owner = {
      actor: { type: 'user', id: 'owner' },
      organizationId: 'organization',
      sessionId: 'login',
      workspaceId: selected.workspaceId,
    };
    const nowaitLockError = Object.assign(
      new Error(
        'could not obtain lock on row in relation "allrice_employee_assignments"',
      ),
      { code: '55P03', table_name: 'allrice_employee_assignments' },
    );
    const deadlockError = Object.assign(new Error('deadlock detected'), {
      code: '40P01',
    });
    entry.context.mockResolvedValue(owner);
    entry.find.mockResolvedValue(null);
    entry.createWorkspace.mockResolvedValue(selected.workspaceId);
    entry.prepareAssignments
      .mockRejectedValueOnce(nowaitLockError)
      .mockRejectedValueOnce(deadlockError)
      .mockResolvedValueOnce(selected);
    entry.startup.mockResolvedValue(['/sealed-account-entry']);

    const page = await openEntry();
    expect(entry.prepareAssignments).toHaveBeenCalledTimes(3);
    expect(page.type).toBe(EmployeeAccountOpening);
    expect(page.props.href).toBe(
      '/?' + new URLSearchParams({ mode: 'draft', ...selected }),
    );
  });

  it('falls back safely to failed entry status when PG 55P03 persists beyond bounded retries', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    entry.context.mockResolvedValue({
      actor: { type: 'user', id: 'owner' },
      organizationId: 'organization',
      sessionId: 'login',
      workspaceId,
    });
    entry.find.mockResolvedValue(null);
    entry.createWorkspace.mockResolvedValue(workspaceId);
    entry.prepareAssignments.mockRejectedValue(
      Object.assign(new Error('lock_not_available'), { code: '55P03' }),
    );
    const page = await openEntry();
    expect(entry.prepareAssignments).toHaveBeenCalledTimes(4);
    expect(page.props).toEqual({ status: 'failed' });
  });
});
