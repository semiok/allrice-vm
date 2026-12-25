import { describe, expect, it } from 'vitest';
import type { Workspace } from '../../app/chatflow/chatflow-types';
import {
  AccountThreadDataUnavailable,
  findAccountWorkbenchRoot,
  isAccountDraftRestoreUnavailable,
  type AccountWorkbenchDirectory,
  type AccountWorkbenchRoot,
} from './account-workbench';

it.each([
  [new AccountThreadDataUnavailable('original-thread'), true],
  [new DOMException('No saved empty conversation', 'InvalidStateError'), true],
  [new DOMException('History timed out', 'TimeoutError'), false],
  [new TypeError('Network unavailable'), false],
  [new Error('Temporary selection failure'), false],
] as const)('classifies draft restore failures (%s)', (error, unavailable) => {
  expect(isAccountDraftRestoreUnavailable(error)).toBe(unavailable);
});

function fixture() {
  const principal = { organizationId: 'org', personId: 'viewer', vmId: 'vm' };
  const selection = {
    workspaceId: 'workspace',
    employeeInstanceId: 'employee',
    threadId: 'thread',
  };
  const authority = new AbortController();
  const root: AccountWorkbenchRoot = {
    target: {
      ...principal,
      ...selection,
      nativeWorkspaceId: 'dsh-workspace',
      nativeSessionId: 'dsh-session',
    },
    signal: authority.signal,
  };
  const workspace: Workspace = {
    organizationId: principal.organizationId,
    workspaceId: selection.workspaceId,
    viewerId: principal.personId,
    employees: [
      {
        id: 'employee',
        employeeId: 'profile',
        isDefault: true,
        currentVersion: { id: 'version', manifest: { name: '策划' } },
        versions: [],
      },
    ],
    sessions: [
      {
        id: selection.threadId,
        title: '会话',
        ownerId: principal.personId,
        employeeAssignmentId: selection.employeeInstanceId,
        employeeVersionId: 'version',
        updatedAt: '2026-11-30T10:00:00Z',
        visibility: 'private',
        archivedAt: null,
      },
    ],
    employeeProfiles: [],
    sessionModels: [],
    canAdminister: false,
  };
  const directory: AccountWorkbenchDirectory = { workspace, roots: [root] };
  return { principal, selection, authority, root, directory };
}

describe('account workbench native presentation binding', () => {
  it('only projects the live A1 root for the authorized business thread', () => {
    const { principal, selection, directory, root, authority } = fixture();
    expect(findAccountWorkbenchRoot(principal, directory, selection)).toBe(
      root,
    );
    for (const denied of [
      { workspaceId: 'other-workspace' },
      { employeeInstanceId: 'other-employee' },
      { threadId: 'other-thread' },
      { threadId: undefined },
    ])
      expect(
        findAccountWorkbenchRoot(principal, directory, {
          ...selection,
          ...denied,
        }),
      ).toBeUndefined();
    for (const field of ['organizationId', 'personId', 'vmId'] as const) {
      expect(
        findAccountWorkbenchRoot(
          { ...principal, [field]: 'other' },
          directory,
          selection,
        ),
      ).toBeUndefined();
    }
    authority.abort();
    expect(
      findAccountWorkbenchRoot(principal, directory, selection),
    ).toBeUndefined();
  });

  it('does not select archived or ambiguous native addresses', () => {
    const { principal, selection, directory, root } = fixture();
    expect(
      findAccountWorkbenchRoot(
        principal,
        {
          ...directory,
          roots: [
            root,
            { ...root, target: { ...root.target, threadId: 'other' } },
          ],
        },
        selection,
      ),
    ).toBeUndefined();
    const thread = directory.workspace.sessions[0]!;
    expect(
      findAccountWorkbenchRoot(
        principal,
        {
          ...directory,
          workspace: {
            ...directory.workspace,
            sessions: [{ ...thread, archivedAt: thread.updatedAt }],
          },
        },
        selection,
      ),
    ).toBeUndefined();
  });
});
