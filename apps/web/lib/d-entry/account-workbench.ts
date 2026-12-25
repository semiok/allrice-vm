import type {
  DEntryEmployeeSessionTarget,
  DEntrySelectionInput,
} from '@allrice/contracts';
import type { Workspace } from '../../app/chatflow/chatflow-types';
import {
  employeeChoice,
  sessionEmployeeKey,
} from '../../app/chatflow/employee-instances';

export type AccountWorkbenchPrincipal = Readonly<
  Pick<DEntryEmployeeSessionTarget, 'organizationId' | 'personId' | 'vmId'>
>;

/** The Web admission owner projects an A1 root binding and its live authority.
 * The native IDs are output addresses. Browser navigation only sends business
 * workspace, employee and thread IDs to the owner. */
export interface AccountWorkbenchRoot {
  readonly target: Readonly<
    Omit<DEntryEmployeeSessionTarget, 'cwd'> & { nativeSessionId: string }
  >;
  readonly signal: AbortSignal;
}

export interface AccountWorkbenchDirectory {
  readonly workspace: Workspace & { readonly writable?: boolean };
  readonly roots: readonly AccountWorkbenchRoot[];
}

export function findAccountWorkbenchRoot(
  principal: AccountWorkbenchPrincipal,
  directory: AccountWorkbenchDirectory | null,
  selection: DEntrySelectionInput,
) {
  const workspace = directory?.workspace;
  if (
    !selection.threadId ||
    !directory ||
    !workspace ||
    workspace.organizationId !== principal.organizationId ||
    workspace.viewerId !== principal.personId ||
    workspace.workspaceId !== selection.workspaceId ||
    !employeeChoice(workspace, selection.employeeInstanceId) ||
    !workspace.sessions.some(
      (thread) =>
        thread.id === selection.threadId &&
        thread.ownerId === principal.personId &&
        thread.visibility === 'private' &&
        thread.archivedAt === null &&
        sessionEmployeeKey(thread) === selection.employeeInstanceId,
    )
  )
    return;
  const roots = directory.roots.filter(
    ({ target, signal }) =>
      !signal.aborted &&
      target.threadId === selection.threadId &&
      target.workspaceId === selection.workspaceId &&
      target.employeeInstanceId === selection.employeeInstanceId &&
      target.organizationId === principal.organizationId &&
      target.personId === principal.personId &&
      target.vmId === principal.vmId,
  );
  if (roots.length !== 1) return;
  const [root] = roots;
  if (
    !root ||
    !root.target.nativeSessionId ||
    !root.target.nativeWorkspaceId ||
    directory.roots.some(
      (other) =>
        other !== root &&
        !other.signal.aborted &&
        other.target.nativeSessionId === root.target.nativeSessionId,
    )
  )
    return;
  return root;
}
export class AccountThreadDataUnavailable extends Error {
  readonly code = 'account/saved-thread-unavailable';

  constructor(readonly threadId: string) {
    super('The saved conversation data is unavailable');
  }
}

export function isAccountThreadDataUnavailable(
  error: unknown,
): error is AccountThreadDataUnavailable {
  return (
    !!error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'account/saved-thread-unavailable' &&
    'threadId' in error &&
    typeof error.threadId === 'string'
  );
}

export function isAccountDraftRestoreUnavailable(error: unknown): boolean {
  return (
    isAccountThreadDataUnavailable(error) ||
    (error instanceof DOMException && error.name === 'InvalidStateError')
  );
}

export class AccountPreviousDraftPending extends Error {
  readonly code = 'account/previous-draft-pending';

  constructor(
    message: string,
    readonly withdraw?: (signal: AbortSignal) => Promise<void>,
    readonly abandonUnconfirmed = false,
  ) {
    super(message);
  }
}

export function isAccountPreviousDraftPending(
  error: unknown,
): error is AccountPreviousDraftPending {
  return (
    !!error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'account/previous-draft-pending' &&
    'message' in error &&
    typeof error.message === 'string' &&
    (!('withdraw' in error) ||
      error.withdraw === undefined ||
      typeof error.withdraw === 'function')
  );
}
