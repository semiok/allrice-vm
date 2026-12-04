import type { Context } from '@deepseek-ai/cordis';
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client';
import type { Session } from '../../../apps/web/app/chatflow/chatflow-types';
import { sessionEmployeeKey } from '../../../apps/web/app/chatflow/employee-instances';
import {
  findAccountWorkbenchRoot,
  type AccountWorkbenchDirectory,
  type AccountWorkbenchPrincipal,
  type AccountWorkbenchRoot,
} from '../../../apps/web/lib/d-entry/account-workbench';

export type SidebarNativeSessionId = SessionListState['ids'][number];

function pendingKind(kind: string | undefined): Session['pendingInteraction'] {
  switch (kind) {
    case 'approval':
    case 'plan-review':
    case 'question':
      return kind;
  }
}

/** Observe the account's native catalog without retaining or opening a Session. */
export function createEmployeeSidebarStatus(
  native: {
    list: Context['sessions']['list'];
    activity: Context['uiSession']['sessionStatus'];
  },
  principal: AccountWorkbenchPrincipal,
  getDirectory: () => AccountWorkbenchDirectory | null,
) {
  let directory: AccountWorkbenchDirectory | null = null;
  let rows: Session[] = [];
  let roots = new Map<string, AccountWorkbenchRoot>();
  let snapshot = {
    sessions: rows,
    nativeSessionIds: new Map<string, SidebarNativeSessionId>(),
  };

  function getSnapshot() {
    const next = getDirectory();
    const directoryChanged = directory !== next;
    if (directoryChanged) {
      directory = next;
      const workspace = directory?.workspace;
      rows =
        workspace?.organizationId === principal.organizationId &&
        workspace.viewerId === principal.personId
          ? workspace.sessions.filter(
              (thread) =>
                thread.ownerId === principal.personId &&
                thread.visibility === 'private' &&
                thread.archivedAt === null &&
                !thread.teamSession,
            )
          : [];
      roots = new Map();
      if (workspace)
        for (const thread of rows) {
          const root = findAccountWorkbenchRoot(principal, directory, {
            workspaceId: workspace.workspaceId,
            employeeInstanceId: sessionEmployeeKey(thread),
            threadId: thread.id,
          });
          if (root) roots.set(thread.id, root);
        }
    }

    const activity = native.activity.getSnapshot();
    const { byId, projectionsBySession } = native.list.getSnapshot();
    const ids = new Map<string, SidebarNativeSessionId>();
    let changed = directoryChanged;
    const sessions = rows.map((thread, index) => {
      const root = roots.get(thread.id);
      const id =
        root && !root.signal.aborted
          ? (root.target.nativeSessionId as SidebarNativeSessionId)
          : undefined;
      if (id) ids.set(thread.id, id);
      const live = id ? activity.get(id) : undefined;
      const running =
        live?.running ?? (id ? byId[id]?.running : undefined) ?? thread.running;
      const pendingInteraction = live
        ? pendingKind(live.pendingInteraction?.kind)
        : thread.pendingInteraction;
      const completed = live?.completionUnread === true;
      const children = id
        ? projectionsBySession[id]?.values.subagentCatalog
        : undefined;
      const runningSubagentCount =
        children?.filter(
          (child) =>
            (activity.get(child.id)?.running ?? byId[child.id]?.running) ===
            true,
        ).length ?? 0;
      const previous = snapshot.sessions[index];
      if (
        !directoryChanged &&
        previous &&
        previous.running === running &&
        previous.pendingInteraction === pendingInteraction &&
        previous.completed === completed &&
        previous.runningSubagentCount === runningSubagentCount &&
        snapshot.nativeSessionIds.get(thread.id) === id
      )
        return previous;
      changed = true;
      return {
        ...thread,
        running,
        pendingInteraction,
        completed,
        runningSubagentCount,
      };
    });
    if (changed) snapshot = { sessions, nativeSessionIds: ids };
    return snapshot;
  }

  return {
    getSnapshot,
    subscribe(listener: () => void) {
      const update = () => {
        const previous = snapshot;
        if (getSnapshot() !== previous) listener();
      };
      const offActivity = native.activity.subscribe(update);
      const offList = native.list.subscribe(update);
      return () => {
        offActivity();
        offList();
      };
    },
  };
}
