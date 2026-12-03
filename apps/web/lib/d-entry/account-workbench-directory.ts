import type { DEntrySelectionInput } from '@allrice/contracts';
import type { Workspace } from '../../app/chatflow/chatflow-types';
import type {
  AccountWorkbenchDirectory,
  AccountWorkbenchRoot,
} from './account-workbench';
import type {
  AccountBootstrap,
  AccountDirectory,
} from './account-workbench-wire';

type LiveRoot = AccountWorkbenchRoot & { controller: AbortController };
export const sameAccountWorkbenchRoot = (
  a: AccountWorkbenchRoot['target'],
  b: AccountWorkbenchRoot['target'],
) =>
  a.nativeSessionId === b.nativeSessionId &&
  a.nativeWorkspaceId === b.nativeWorkspaceId &&
  a.threadId === b.threadId &&
  a.employeeInstanceId === b.employeeInstanceId &&
  a.workspaceId === b.workspaceId &&
  a.organizationId === b.organizationId &&
  a.personId === b.personId &&
  a.vmId === b.vmId;

/** Project the authenticated account feed into A6 grant lifetimes. One stale
 * HTTP receipt cannot overwrite a newer WebSocket revocation. */
export function createAccountDirectory(
  bootstrap: AccountBootstrap,
  signal: AbortSignal,
) {
  const { organizationId, viewerId, workspaceId } =
    bootstrap.directory.workspace;
  const principal = {
    organizationId,
    personId: viewerId,
    vmId: bootstrap.vmId,
  };
  const listeners = new Set<() => void>();
  let snapshot: AccountWorkbenchDirectory | null = null;
  let roots: LiveRoot[] = [];
  let revision = -1;

  function publish(directory: AccountDirectory) {
    signal.throwIfAborted();
    if (directory.revision < revision) return false;
    if (
      directory.workspace.organizationId !== organizationId ||
      directory.workspace.viewerId !== viewerId ||
      directory.workspace.workspaceId !== workspaceId ||
      directory.roots.some(
        (root) =>
          root.organizationId !== organizationId ||
          root.workspaceId !== workspaceId ||
          root.personId !== viewerId ||
          root.vmId !== bootstrap.vmId,
      )
    )
      throw Error('Account directory authority changed');
    if (directory.revision === revision) return true;
    const workspace: Workspace = {
      ...directory.workspace,
      canAdminister: false,
      employeeProfiles: [],
      sessionModels: [],
    };
    const next = directory.roots.map((target) => {
      const existing = roots.find((prior) =>
        sameAccountWorkbenchRoot(prior.target, target),
      );
      if (existing) return existing;
      const controller = new AbortController();
      return { target, controller, signal: controller.signal };
    });
    const removed = roots.filter((prior) => !next.includes(prior));
    revision = directory.revision;
    roots = next;
    snapshot = { workspace, roots };
    for (const root of removed) root.controller.abort();
    listeners.forEach((listener) => listener());
    return true;
  }

  signal.addEventListener(
    'abort',
    () => {
      snapshot = null;
      for (const root of roots) root.controller.abort();
      roots = [];
      listeners.forEach((listener) => listener());
      listeners.clear();
    },
    { once: true },
  );
  publish(bootstrap.directory);
  return {
    principal,
    publish,
    isWorkspace(selection: DEntrySelectionInput) {
      return selection.workspaceId === workspaceId;
    },
    getDirectory: () => snapshot,
    subscribeDirectory(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
