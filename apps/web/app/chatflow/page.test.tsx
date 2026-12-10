import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityError } from '@allrice/database';
import type * as Database from '@allrice/database';
import ChatFlowPage from './page';
import EmployeeNativeEntryPage from './4.0/page';
import { EmployeeFirstStart } from './4.0/employee-first-start';
import {
  EmployeeAccountFirstConversation,
  EmployeeAccountInitialSetup,
  EmployeeAccountOpening,
} from './4.0/employee-entry-transition';

const entry = vi.hoisted(() => ({
  host: 'localhost',
  context: vi.fn(),
  find: vi.fn(),
  released: vi.fn(),
  createWorkspace: vi.fn(),
  prepareAssignments: vi.fn(),
  findThread: vi.fn(),
  first: vi.fn(),
  savedSelection: vi.fn(),
  assertSelection: vi.fn(),
  startup: vi.fn(),
  prime: vi.fn(),
}));
vi.mock('@allrice/database', async (importOriginal) => ({
  ...(await importOriginal<typeof Database>()),
  prepareDEntryEntryAssignments: entry.prepareAssignments,
  findExistingDEntryAccountThread: entry.findThread,
  isDEntryFirstEmployee: entry.first,
  requireDEntryNativeIdentity: entry.assertSelection,
}));
vi.mock('./chatflow-client', () => ({ ChatFlowClient: () => null }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: entry.savedSelection }),
  headers: async () => new Headers({ host: entry.host }),
}));
vi.mock('next/navigation', () => ({
  redirect: (path: string) => {
    throw Error(path);
  },
}));
vi.mock('../../lib/identity/session', () => ({
  getRequestContext: entry.context,
}));
vi.mock('../../lib/d-entry/account-workbench-http', () => ({
  primeAccountEntry: entry.prime,
}));
vi.mock('../../lib/d-entry/released-profile-assets', () => ({
  readStartupProfileAssetUrls: entry.startup,
}));
vi.mock('../../lib/d-entry/entry-threads', () => ({
  findDEntryEmployee: entry.find,
  findDEntryCreationWorkspace: entry.createWorkspace,
  isDEntryPersonReleased: entry.released,
}));

describe('ChatFlow server local command capability', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    entry.host = 'localhost';
  });

  it.each([
    ['0', '0', '0', false],
    ['1', '0', '1', false],
    ['1', '1', '0', false],
    ['0', '1', '1', true],
    ['1', '1', '1', true],
  ])(
    'keeps file confirmation available without the command runner (%s/%s/%s)',
    async (command, policy, ledger, enabled) => {
      vi.stubEnv('ALLRICE_LOCAL_COMMAND_ENABLED', command);
      vi.stubEnv('ALLRICE_RUNTIME_POLICY_ENABLED', policy);
      vi.stubEnv('ALLRICE_BRIDGE_OPERATION_LEDGER_ENABLED', ledger);
      const page = await ChatFlowPage({ searchParams: Promise.resolve({}) });
      expect(page.props.localCommandsEnabled).toBe(enabled);
      expect(entry.context).not.toHaveBeenCalled();
    },
  );
  it('opens 4.0 from the trial login destination for a released person with an empty roster', async () => {
    entry.host = 'allricevm.bplabs.xyz';
    entry.context.mockResolvedValue({ actor: { id: 'owner' } });
    entry.released.mockResolvedValue(true).mockResolvedValueOnce(false);
    await expect(
      ChatFlowPage({ searchParams: Promise.resolve({}) }),
    ).resolves.toHaveProperty('props');
    await expect(
      ChatFlowPage({ searchParams: Promise.resolve({}) }),
    ).rejects.toThrow('/chatflow/4.0');
    await expect(
      ChatFlowPage({
        searchParams: Promise.resolve({ session: 'legacy-bookmark' }),
      }),
    ).resolves.toHaveProperty('props');
    await expect(
      ChatFlowPage({ searchParams: Promise.resolve({ employee: '' }) }),
    ).rejects.toThrow('/chatflow/4.0');
    await expect(
      ChatFlowPage({ searchParams: Promise.resolve({ employee: 'selected' }) }),
    ).resolves.toHaveProperty('props');
    await expect(
      ChatFlowPage({
        searchParams: Promise.resolve({
          employee: '',
          session: 'legacy-bookmark',
        }),
      }),
    ).resolves.toHaveProperty('props');
    entry.released.mockResolvedValueOnce(false);
    await expect(
      ChatFlowPage({ searchParams: Promise.resolve({ employee: '' }) }),
    ).resolves.toHaveProperty('props');
    entry.host = 'allrice.bplabs.xyz';
    await expect(
      ChatFlowPage({ searchParams: Promise.resolve({ employee: '' }) }),
    ).resolves.toHaveProperty('props');
    expect(entry.released).toHaveBeenCalledTimes(4);
    expect(entry.find).not.toHaveBeenCalled();
  });
  it('keeps the explicit publication deep link on its compatible material reader on the 4.0 host', async () => {
    entry.host = 'allricevm.bplabs.xyz';
    const result = await ChatFlowPage({
      searchParams: Promise.resolve({
        workspaceId: '10000000-0000-4000-8000-000000000001',
        referenceSource: '10000000-0000-4000-8000-000000000002',
        referenceRevision: '10000000-0000-4000-8000-000000000003',
      }),
    });
    expect(result.props).toHaveProperty('workbenchEnabled');
    expect(entry.find).not.toHaveBeenCalled();
    expect(entry.released).not.toHaveBeenCalled();
  });
  it('shows the trial failure instead of defaulting to the legacy writer when policy is unavailable', async () => {
    entry.host = 'allricevm.bplabs.xyz';
    entry.context.mockResolvedValue({ actor: { id: 'owner' } });
    entry.released.mockRejectedValue(Error('policy unavailable'));
    await expect(
      ChatFlowPage({ searchParams: Promise.resolve({}) }),
    ).rejects.toThrow('/chatflow/4.0');
  });
  it('offers the first employee form only with an authorized creation workspace', async () => {
    entry.context.mockResolvedValue({
      actor: { type: 'user', id: 'owner' },
      organizationId: 'organization',
    });
    entry.find.mockResolvedValue(null);
    entry.prepareAssignments.mockResolvedValue(null);
    entry.createWorkspace
      .mockResolvedValueOnce('writable')
      .mockResolvedValueOnce(null);
    const input = { searchParams: Promise.resolve({}) };
    const empty = await EmployeeNativeEntryPage(input);
    expect(empty.type).toBe(EmployeeFirstStart);
    expect(entry.startup).not.toHaveBeenCalled();
    expect(empty.props).toEqual({
      organizationId: 'organization',
      workspaceId: 'writable',
      viewerId: 'owner',
    });
    const denied = await EmployeeNativeEntryPage(input);
    expect(denied.type).not.toBe(EmployeeFirstStart);
    expect(denied.props).toEqual({ status: 'selection-unavailable' });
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
    const input = { searchParams: Promise.resolve({}) };
    const first = await EmployeeNativeEntryPage(input);
    expect(first.type).toBe(EmployeeAccountInitialSetup);
    expect(first.props).toMatchObject({
      sessionId: 'login',
      startupAssets: ['/sealed-account-entry'],
    });
    expect(entry.prime).toHaveBeenCalledExactlyOnceWith(
      { ...owner, workspaceId: 'writable' },
      { workspaceId: 'writable', phase: 'prepare' },
    );
    expect((await EmployeeNativeEntryPage(input)).type).toBe(
      EmployeeFirstStart,
    );
  });
  it('opens the first conversation if another tab completes setup during discovery', async () => {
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
    const threadId = '33333333-3333-4333-8333-333333333333';
    entry.findThread.mockResolvedValue(threadId);
    const page = await EmployeeNativeEntryPage({
      searchParams: Promise.resolve({}),
    });
    expect(page.type).toBe(EmployeeAccountOpening);
    expect(page.props.href).toBe(
      '/chatflow/4.0/account?' + new URLSearchParams({ ...selected, threadId }),
    );
  });
  it('restores only the current person’s authorized last conversation', async () => {
    const selected = {
      workspaceId: '11111111-1111-4111-8111-111111111111',
      employeeInstanceId: '22222222-2222-4222-8222-222222222222',
      threadId: '33333333-3333-4333-8333-333333333333',
    };
    const owner = {
      actor: { type: 'user', id: 'owner' },
      organizationId: 'organization',
      sessionId: 'login',
    };
    entry.context.mockResolvedValue(owner);
    entry.savedSelection.mockReturnValue({
      value: encodeURIComponent(JSON.stringify(selected)),
    });
    entry.assertSelection
      .mockResolvedValueOnce(selected)
      .mockRejectedValueOnce(new IdentityError('authorization_denied'));
    const input = { searchParams: Promise.resolve({}) };
    const restored = await EmployeeNativeEntryPage(input);
    expect(restored.props.href).toBe(
      '/chatflow/4.0/account?' + new URLSearchParams(selected),
    );
    expect(entry.prime).toHaveBeenCalledExactlyOnceWith(
      { ...owner, workspaceId: selected.workspaceId },
      { selection: selected },
    );
    expect(entry.savedSelection).toHaveBeenCalledWith(
      'allrice4-selection-organization-owner',
    );
    expect(entry.assertSelection).toHaveBeenCalledWith(owner, selected);
    expect(entry.find).not.toHaveBeenCalled();
    await EmployeeNativeEntryPage(input);
    expect(entry.find).toHaveBeenCalledWith(owner);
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
    const threadId = '33333333-3333-4333-8333-333333333333';
    entry.findThread.mockResolvedValue(threadId);
    entry.startup.mockResolvedValue(['/sealed-account-entry']);
    const page = await EmployeeNativeEntryPage({
      searchParams: Promise.resolve({}),
    });
    expect(entry.prepareAssignments).toHaveBeenCalledWith(owner);
    expect(page.type).toBe(EmployeeAccountOpening);
    expect(page.props).toEqual({
      href:
        '/chatflow/4.0/account?' +
        new URLSearchParams({ ...selected, threadId }),
      startupAssets: ['/sealed-account-entry'],
      organizationId: 'organization',
      sessionId: 'login',
      selection: { ...selected, threadId },
    });
    expect(entry.startup).toHaveBeenCalledExactlyOnceWith(undefined, 'account');
  });
  it('offers explicit session creation for a cold employee with no conversation', async () => {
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
    entry.findThread.mockResolvedValue(null);
    entry.startup.mockResolvedValue(['/sealed-account-entry']);
    const page = await EmployeeNativeEntryPage({
      searchParams: Promise.resolve(selection),
    });
    expect(entry.findThread).toHaveBeenCalledExactlyOnceWith(
      context,
      selection,
    );
    expect(page.type).toBe(EmployeeAccountFirstConversation);
    expect(page.props).toEqual({
      selection,
      organizationId,
      sessionId,
      startupAssets: ['/sealed-account-entry'],
    });
  });
  it('renders the denied trial entry when the original login has lost its tenant', async () => {
    entry.host = 'allricevm.bplabs.xyz';
    entry.context.mockRejectedValue(
      new IdentityError('tenant_context_invalid'),
    );
    const input = { searchParams: Promise.resolve({}) };
    await expect(ChatFlowPage(input)).rejects.toThrow('/chatflow/4.0');
    const denied = await EmployeeNativeEntryPage(input);
    expect(denied.props).toEqual({ status: 'denied' });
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
    const threadId = '33333333-3333-4333-8333-333333333333';
    entry.findThread
      .mockRejectedValueOnce(nowaitLockError)
      .mockResolvedValueOnce(threadId);
    entry.startup.mockResolvedValue(['/sealed-account-entry']);

    const page = await EmployeeNativeEntryPage({
      searchParams: Promise.resolve({}),
    });
    expect(entry.prepareAssignments).toHaveBeenCalledTimes(3);
    expect(entry.findThread).toHaveBeenCalledTimes(2);
    expect(page.type).toBe(EmployeeAccountOpening);
    expect(page.props.href).toBe(
      '/chatflow/4.0/account?' + new URLSearchParams({ ...selected, threadId }),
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
    const page = await EmployeeNativeEntryPage({
      searchParams: Promise.resolve({}),
    });
    expect(entry.prepareAssignments).toHaveBeenCalledTimes(4);
    expect(page.props).toEqual({ status: 'failed' });
  });
});
