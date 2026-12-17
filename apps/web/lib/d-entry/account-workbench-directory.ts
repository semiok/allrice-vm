import type { DEntrySelectionInput } from '@allrice/contracts';
import type {
  AccountWorkbenchDirectory,
  AccountWorkbenchRoot,
} from './account-workbench';
import type {
  AccountBootstrap,
  AccountDirectory,
} from './account-workbench-wire';

type LiveRoot = AccountWorkbenchRoot & {
  controller: AbortController;
  employeeVersion: string | undefined;
  sessionVersion: string | undefined;
};
type DirectoryRow = AccountDirectory['workspace']['sessions'][number];
type TaskStatus = {
  target: AccountDirectory['roots'][number];
  employeeVersion: string | undefined;
  employeeVersionId: string;
  task: DirectoryRow['nativeTask'];
  awaitingFirstPrompt: DirectoryRow['awaitingFirstPrompt'];
};
const employeeKey = (employee: { instanceId?: string; id: string }) =>
  employee.instanceId ?? employee.id;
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
  const withdrawals = new Set<(root: AccountWorkbenchRoot) => void>();
  let snapshot: AccountWorkbenchDirectory | null = null;
  let roots: LiveRoot[] = [];
  // A loaded page authorizes new lookups. An omitted page can preserve the
  // lifetime of an already open binding, but does not publish a lookup grant.
  const uncovered = new Map<string, LiveRoot>();
  const held = new Map<AccountWorkbenchRoot, Set<AbortSignal>>();
  function withdraw(root: LiveRoot) {
    root.controller.abort();
    withdrawals.forEach((listener) => listener(root));
  }
  let revision = -1;
  const withdrawnThrough = new Map<string, { mark: number; keepRow?: true }>();
  const withdrawnEmployees = new Map<
    string,
    {
      mark: number;
      version?: string;
      assignmentId: string;
    }
  >();
  let earlyTaskStatus:
    | { revision: number; updates: Map<string, TaskStatus | undefined> }
    | undefined;

  let nextCursor: string | null | undefined;

  function mergeTaskStatus(
    updates: ReadonlyMap<string, TaskStatus | undefined>,
    mark: number,
    invalidationsOnly = false,
    employeeVersions?: ReadonlyMap<string, string>,
  ) {
    if (!snapshot || !updates.size) return false;
    const known = new Map(roots.map((root) => [root.target.threadId, root]));
    const employees = snapshot.workspace.employees.filter((employee) => {
      const id = employeeKey(employee);
      const version = employeeVersions?.get(id);
      if (!employeeVersions || employee.currentVersion.id === version)
        return true;
      withdrawnEmployees.set(id, { mark, version, assignmentId: employee.id });
      return false;
    });
    const withdrawn = new Set(
      roots.filter((root) =>
        withdrawnEmployees.has(root.target.employeeInstanceId),
      ),
    );
    for (const [id, root] of uncovered) {
      const nativeId = root.target.nativeSessionId;
      const status = updates.get(nativeId);
      if (
        (employeeVersions &&
          employeeVersions.get(root.target.employeeInstanceId) !==
            root.employeeVersion) ||
        (updates.has(nativeId) &&
          (!status ||
            !sameAccountWorkbenchRoot(root.target, status.target) ||
            status.employeeVersion !== root.employeeVersion ||
            status.employeeVersionId !== root.sessionVersion))
      ) {
        uncovered.delete(id);
        withdrawnThrough.set(id, { mark });
        withdrawn.add(root);
      }
    }
    const withdrawnAssignments = new Set(
      [...withdrawnEmployees.values()].map(({ assignmentId }) => assignmentId),
    );
    let changed =
      employees.length !== snapshot.workspace.employees.length ||
      withdrawn.size > 0;
    const sessions = snapshot.workspace.sessions.flatMap((row) => {
      if (
        (row.employeeInstanceId &&
          withdrawnEmployees.has(row.employeeInstanceId)) ||
        withdrawnAssignments.has(row.employeeAssignmentId)
      ) {
        changed = true;
        return [];
      }
      const root = known.get(row.id);
      if (!root || !updates.has(root.target.nativeSessionId)) return [row];
      const status = updates.get(root.target.nativeSessionId);
      if (
        !status ||
        !sameAccountWorkbenchRoot(root.target, status.target) ||
        root.employeeVersion !== status.employeeVersion ||
        row.employeeVersionId !== status.employeeVersionId
      ) {
        withdrawn.add(root);
        withdrawnThrough.set(row.id, { mark });
        changed = true;
        return [];
      }
      if (invalidationsOnly) return [row];
      const nativeTask = status.task;
      if (
        nativeTask?.state === row.nativeTask?.state &&
        nativeTask?.terminalTurn === row.nativeTask?.terminalTurn &&
        status.awaitingFirstPrompt === row.awaitingFirstPrompt
      )
        return [row];
      changed = true;
      return [
        { ...row, nativeTask, awaitingFirstPrompt: status.awaitingFirstPrompt },
      ];
    });
    if (!changed) return false;
    if (withdrawn.size) roots = roots.filter((root) => !withdrawn.has(root));
    snapshot = {
      workspace: { ...snapshot.workspace, employees, sessions },
      roots,
    };
    for (const root of withdrawn) withdraw(root);
    return true;
  }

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
      if (!snapshot || renewed || cursor || directory.revision < revision)
        return false;
      const refreshed = new Map(
        directory.roots.map((root) => [root.nativeSessionId, root]),
      );
      const rows = new Map(
        directory.workspace.sessions.map((row) => [row.id, row]),
      );
      const employeeVersions = new Map(
        directory.workspace.employees.map((employee) => [
          employeeKey(employee),
          employee.currentVersion.id,
        ]),
      );
      const updates = new Map<string, TaskStatus | undefined>();
      for (const id of directory.taskStatusFor) {
        const target = refreshed.get(id);
        const row = target && rows.get(target.threadId);
        updates.set(
          id,
          target && row && !row.archivedAt
            ? {
                target,
                task: row.nativeTask,
                awaitingFirstPrompt: row.awaitingFirstPrompt,
                employeeVersion: employeeVersions.get(
                  target.employeeInstanceId,
                ),
                employeeVersionId: row.employeeVersionId,
              }
            : undefined,
        );
      }
      if (directory.revision > revision) {
        if (
          mergeTaskStatus(updates, directory.revision, true, employeeVersions)
        )
          listeners.forEach((listener) => listener());
        // A mux delta can overtake the HTTP response establishing its grants.
        // Hold only the newest revision and apply it after that full receipt.
        if (!earlyTaskStatus || directory.revision > earlyTaskStatus.revision)
          earlyTaskStatus = { revision: directory.revision, updates };
        else if (directory.revision === earlyTaskStatus.revision)
          for (const [id, status] of updates)
            earlyTaskStatus.updates.set(id, status);
        return false;
      }
      if (mergeTaskStatus(updates, directory.revision, false, employeeVersions))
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
    const byThread = new Map(uncovered);
    for (const root of roots) byThread.set(root.target.threadId, root);
    const employeeVersions = new Map(
      workspace.employees.map((employee) => [
        employeeKey(employee),
        employee.currentVersion.id,
      ]),
    );
    if (!cursor)
      for (const [id, fence] of withdrawnEmployees) {
        if (
          directory.revision > fence.mark ||
          (directory.revision === fence.mark &&
            employeeVersions.get(id) === fence.version)
        )
          withdrawnEmployees.delete(id);
      }
    const withdrawnAssignments = new Set(
      [...withdrawnEmployees.values()].map(({ assignmentId }) => assignmentId),
    );
    workspace.employees = workspace.employees.filter(
      (employee) => !withdrawnEmployees.has(employeeKey(employee)),
    );
    const blockedThread = (id: string) => {
      const fence = withdrawnThrough.get(id);
      return (
        fence &&
        (directory.revision < fence.mark ||
          (cursor && directory.revision === fence.mark))
      );
    };
    workspace.sessions = workspace.sessions.filter(
      (row) =>
        !(
          row.employeeInstanceId &&
          withdrawnEmployees.has(row.employeeInstanceId)
        ) &&
        !withdrawnAssignments.has(row.employeeAssignmentId) &&
        (!blockedThread(row.id) || withdrawnThrough.get(row.id)?.keepRow),
    );
    const sessionVersions = new Map(
      workspace.sessions.map(({ id, employeeVersionId }) => [
        id,
        employeeVersionId,
      ]),
    );
    const replaced = new Set<LiveRoot>();
    const next = targets.flatMap((target) => {
      if (
        withdrawnEmployees.has(target.employeeInstanceId) ||
        blockedThread(target.threadId)
      )
        return [];
      withdrawnThrough.delete(target.threadId);
      const existing = byThread.get(target.threadId);
      const employeeVersion = employeeVersions.get(target.employeeInstanceId);
      const sessionVersion = sessionVersions.get(target.threadId);
      if (
        existing &&
        existing.employeeVersion === employeeVersion &&
        existing.sessionVersion === sessionVersion &&
        sameAccountWorkbenchRoot(existing.target, target)
      ) {
        byThread.delete(target.threadId);
        return existing;
      }
      if (existing) replaced.add(existing);
      const controller = new AbortController();
      return {
        target,
        controller,
        signal: controller.signal,
        employeeVersion,
        sessionVersion,
      };
    });
    revision = directory.revision;
    nextCursor = directory.nextCursor;
    roots = next;
    snapshot = { workspace, roots };
    uncovered.clear();
    const pagedOut = new Set<LiveRoot>();
    for (const [id, root] of byThread) {
      if (
        nextCursor &&
        !renewed &&
        !replaced.has(root) &&
        !sessionVersions.has(id) &&
        !blockedThread(id) &&
        employeeVersions.get(root.target.employeeInstanceId) ===
          root.employeeVersion &&
        !withdrawnEmployees.has(root.target.employeeInstanceId)
      ) {
        // A pending roster needs to observe a later authoritative withdrawal
        // even if no consumer held this root before it left a partial page.
        if (held.has(root) || withdrawals.size) {
          uncovered.set(id, root);
          byThread.delete(id);
        } else pagedOut.add(root);
      }
    }
    if (renewed) earlyTaskStatus = undefined;
    else if (earlyTaskStatus && revision >= earlyTaskStatus.revision) {
      const pending = earlyTaskStatus;
      earlyTaskStatus = undefined;
      if (revision === pending.revision)
        mergeTaskStatus(pending.updates, revision);
    }
    for (const root of byThread.values()) {
      if (pagedOut.has(root)) root.controller.abort();
      else withdraw(root);
    }
    listeners.forEach((listener) => listener());
    return true;
  }

  signal.addEventListener(
    'abort',
    () => {
      snapshot = null;
      earlyTaskStatus = undefined;
      withdrawnThrough.clear();
      withdrawnEmployees.clear();
      for (const root of roots) root.controller.abort();
      for (const root of uncovered.values()) root.controller.abort();
      uncovered.clear();
      held.clear();
      roots = [];
      listeners.forEach((listener) => listener());
      listeners.clear();
      withdrawals.clear();
    },
    { once: true },
  );
  publish(bootstrap.directory);
  return {
    principal,
    publish,
    sessionChangeRoot(threadId: string) {
      return (
        roots.find((entry) => entry.target.threadId === threadId) ??
        uncovered.get(threadId)
      );
    },
    retire(root: AccountWorkbenchRoot, keepRow?: true) {
      const current =
        roots.find((entry) => entry === root) ??
        uncovered.get(root.target.threadId);
      if (!snapshot || current !== root) return;
      withdrawnThrough.set(root.target.threadId, { mark: revision, keepRow });
      roots = roots.filter((entry) => entry !== current);
      uncovered.delete(root.target.threadId);
      const workspace = snapshot.workspace;
      snapshot = {
        workspace: keepRow
          ? workspace
          : {
              ...workspace,
              sessions: workspace.sessions.filter(
                ({ id }) => id !== root.target.threadId,
              ),
            },
        roots,
      };
      withdraw(current);
      listeners.forEach((listener) => listener());
    },
    isUncovered(root: AccountWorkbenchRoot) {
      return (
        uncovered.get(root.target.threadId) === root &&
        held.has(root) &&
        !root.signal.aborted
      );
    },
    isUncoveredSelection(selection: DEntrySelectionInput) {
      const root = selection.threadId && uncovered.get(selection.threadId);
      return (
        !!root &&
        held.has(root) &&
        !root.signal.aborted &&
        root.target.workspaceId === selection.workspaceId &&
        root.target.employeeInstanceId === selection.employeeInstanceId
      );
    },
    holdRoot(root: AccountWorkbenchRoot, active: AbortSignal) {
      if (
        active.aborted ||
        root.signal.aborted ||
        (!roots.some((entry) => entry === root) &&
          (uncovered.get(root.target.threadId) !== root || !held.has(root)))
      )
        return;
      const holds = held.get(root) ?? new Set<AbortSignal>();
      if (holds.has(active)) return;
      holds.add(active);
      held.set(root, holds);
      AbortSignal.any([active, root.signal]).addEventListener(
        'abort',
        () => {
          holds.delete(active);
          if (!holds.size) {
            held.delete(root);
            const id = root.target.threadId;
            const missing = uncovered.get(id);
            if (missing === root && !withdrawals.size) {
              uncovered.delete(id);
              missing.controller.abort();
            }
          }
        },
        { once: true },
      );
    },
    isWorkspace(selection: DEntrySelectionInput) {
      return selection.workspaceId === workspaceId;
    },
    getDirectory: () => snapshot,
    getCursor: () => snapshot && nextCursor,
    subscribeWithdrawals(
      listener: (root: AccountWorkbenchRoot) => void,
      active: AbortSignal,
    ) {
      if (active.aborted) return () => {};
      withdrawals.add(listener);
      const off = () => {
        active.removeEventListener('abort', off);
        if (!withdrawals.delete(listener) || withdrawals.size) return;
        for (const [id, root] of uncovered) {
          if (held.has(root)) continue;
          uncovered.delete(id);
          root.controller.abort();
        }
      };
      active.addEventListener('abort', off, { once: true });
      return off;
    },
    subscribeDirectory(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
