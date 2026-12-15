import type { DEntrySelectionInput } from '@allrice/contracts';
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

  let nextCursor: string | null | undefined;
  function publish(
    directory: AccountDirectory,
    cursor?: string,
    renewed = false,
  ) {
    signal.throwIfAborted();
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
    if (directory.taskStatusFor) {
      if (!snapshot || renewed || cursor || directory.revision !== revision)
        return false;
      const scoped = new Set(directory.taskStatusFor);
      const refreshed = new Map(
        directory.roots.map((root) => [root.threadId, root]),
      );
      const tasks = new Map(
        directory.workspace.sessions.map((row) => [row.id, row.nativeTask]),
      );
      const known = new Map(roots.map((root) => [root.target.threadId, root]));
      const withdrawn = new Set<LiveRoot>();
      let changed = false;
      const sessions = snapshot.workspace.sessions.flatMap((row) => {
        const root = known.get(row.id);
        if (!root || !scoped.has(root.target.nativeSessionId)) return [row];
        const target = refreshed.get(row.id);
        if (
          !target ||
          !sameAccountWorkbenchRoot(root.target, target) ||
          !tasks.has(row.id)
        ) {
          withdrawn.add(root);
          changed = true;
          return [];
        }
        const nativeTask = tasks.get(row.id);
        if (
          nativeTask?.state === row.nativeTask?.state &&
          nativeTask?.terminalTurn === row.nativeTask?.terminalTurn
        )
          return [row];
        changed = true;
        return [{ ...row, nativeTask }];
      });
      if (!changed) return true;
      roots = roots.filter((root) => !withdrawn.has(root));
      snapshot = { workspace: { ...snapshot.workspace, sessions }, roots };
      for (const root of withdrawn) root.controller.abort();
      listeners.forEach((listener) => listener());
      return true;
    }
    const workspace: AccountWorkbenchDirectory['workspace'] = {
      ...directory.workspace,
      canAdminister: false,
      employeeProfiles: [],
      sessionModels: [],
    };
    let targets = directory.roots;
    if (cursor) {
      // A page extends only the exact active snapshot. A later WS refresh
      // revokes the old cursor even when it happens to have the same value.
      if (directory.revision !== revision || cursor !== nextCursor || !snapshot)
        return false;
      const sessions = new Map(
        snapshot.workspace.sessions.map((row) => [row.id, row]),
      );
      const combined = new Map(
        roots.map((root) => [root.target.threadId, root.target]),
      );
      for (const row of directory.workspace.sessions) {
        // The selected anchor may already have been delivered with page one.
        sessions.delete(row.id);
        sessions.set(row.id, row);
        combined.delete(row.id);
      }
      for (const root of directory.roots) combined.set(root.threadId, root);
      workspace.sessions = [...sessions.values()];
      targets = [...combined.values()];
    } else if (!renewed) {
      if (directory.revision < revision) return false;
      if (directory.revision === revision) return true;
    }
    const byThread = new Map(roots.map((root) => [root.target.threadId, root]));
    const next = targets.map((target) => {
      const existing = byThread.get(target.threadId);
      if (existing && sameAccountWorkbenchRoot(existing.target, target)) {
        byThread.delete(target.threadId);
        return existing;
      }
      const controller = new AbortController();
      return { target, controller, signal: controller.signal };
    });
    revision = directory.revision;
    nextCursor = directory.nextCursor;
    roots = next;
    snapshot = { workspace, roots };
    for (const root of byThread.values()) root.controller.abort();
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
    getCursor: () => snapshot && nextCursor,
    subscribeDirectory(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
