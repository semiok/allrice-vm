import type { Context } from '@deepseek-ai/cordis';
import type {
  SessionBinding,
  SessionListState,
} from '@deepseek-ai/dsh-api-session-controller/client';
import type { Session } from '../../../apps/web/app/chatflow/chatflow-types';
import {
  employeeChoices,
  employeeChoiceId,
  sessionEmployeeKey,
} from '../../../apps/web/app/chatflow/employee-instances';
import type {
  AccountWorkbenchDirectory,
  AccountWorkbenchPrincipal,
  AccountWorkbenchRoot,
} from '../../../apps/web/lib/d-entry/account-workbench';
import type { AccountFirstPromptTracker } from '../../../apps/web/lib/d-entry/account-first-prompt';

export type SidebarNativeSessionId = SessionListState['ids'][number];

function pendingKind(kind: string | undefined): Session['pendingInteraction'] {
  switch (kind) {
    case 'approval':
    case 'plan-review':
    case 'question':
      return kind;
  }
}

function indexRoots(
  directory: AccountWorkbenchDirectory,
  rows: readonly Session[],
  principal: AccountWorkbenchPrincipal,
) {
  const workspace = directory.workspace;
  const employees = new Set(employeeChoices(workspace).map(employeeChoiceId));
  const threads = new Map(rows.map((row) => [row.id, sessionEmployeeKey(row)]));
  const byThread = new Map<string, AccountWorkbenchRoot | null>();
  const byNative = new Map<string, number>();
  for (const root of directory.roots) {
    if (root.signal.aborted) continue;
    const target = root.target;
    byNative.set(
      target.nativeSessionId,
      (byNative.get(target.nativeSessionId) ?? 0) + 1,
    );
    if (
      target.workspaceId === workspace.workspaceId &&
      target.personId === principal.personId &&
      target.organizationId === principal.organizationId &&
      target.vmId === principal.vmId &&
      target.employeeInstanceId === threads.get(target.threadId) &&
      employees.has(target.employeeInstanceId)
    )
      byThread.set(
        target.threadId,
        byThread.has(target.threadId) ? null : root,
      );
  }
  const roots = new Map<string, AccountWorkbenchRoot>();
  for (const [id, root] of byThread) {
    if (
      root?.target.nativeSessionId &&
      root.target.nativeWorkspaceId &&
      byNative.get(root.target.nativeSessionId) === 1
    )
      roots.set(id, root);
  }
  return roots;
}

type Projections =
  SessionListState['projectionsBySession'][SidebarNativeSessionId]['values'];

function projectedQuestionKind(
  projections: Projections | undefined,
  hint: Projections | undefined,
): Session['pendingInteraction'] {
  const questions = (projections?.userQuestions ?? hint?.userQuestions)?.active;
  if (!questions?.length) return;
  const inbox = projections?.inbox ?? hint?.inbox;
  const queued = new Set<string>();
  for (const message of [
    ...(inbox?.['next-step'] ?? []),
    ...(inbox?.['next-turn'] ?? []),
  ]) {
    if (typeof message !== 'object' || !message || Array.isArray(message))
      continue;
    const source = message.source;
    if (
      typeof source === 'object' &&
      source &&
      !Array.isArray(source) &&
      source.kind === 'user-question-reply' &&
      typeof source.callId === 'string'
    )
      queued.add(source.callId);
  }
  const pending = questions.filter(
    (row) => row.state === 'open' || !queued.has(row.callId),
  );
  if (
    pending.some(({ questions }) => {
      // Match the question shape recognized by the rc.2 plan-review card.
      const [question] = questions;
      if (!question || questions.length !== 1) return false;
      const intent = question.intent;
      const options = question.options ?? [];
      return (
        intent?.kind === 'plan-review' &&
        question.detail !== undefined &&
        question.multiSelect !== true &&
        options.length <= 2 &&
        options.some(({ label }) => label === intent.approve)
      );
    })
  )
    return 'plan-review';
  if (pending.length) return 'question';
}

/** Observe the account's native catalog without retaining or opening a Session. */
export function createEmployeeSidebarStatus(
  native: {
    list: Context['sessions']['list'];
    activity: Context['uiSession']['sessionStatus'];
  },
  principal: AccountWorkbenchPrincipal,
  getDirectory: () => AccountWorkbenchDirectory | null,
  prompt?: Pick<AccountFirstPromptTracker, 'read' | 'readAuthority'>,
) {
  let directory: AccountWorkbenchDirectory | null = null;
  let rows: Session[] = [];
  let roots = new Map<string, AccountWorkbenchRoot>();
  const outcomes = new WeakMap<
    AbortSignal,
    {
      outcome: Session['completionOutcome'];
      activityAt: number | undefined;
      turn: number;
    }
  >();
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
      roots =
        directory && rows.length
          ? indexRoots(directory, rows, principal)
          : new Map();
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
      const nativeRow = id ? byId[id] : undefined;
      const projections = id ? projectionsBySession[id]?.values : undefined;
      const running = live?.running ?? nativeRow?.running ?? thread.running;
      const pendingInteraction =
        pendingKind(live?.pendingInteraction?.kind) ??
        projectedQuestionKind(projections, nativeRow?.projectionValues) ??
        (live ? undefined : thread.pendingInteraction);
      const outline =
        projections && 'turnOutline' in projections
          ? projections.turnOutline
          : nativeRow?.projectionValues &&
              'turnOutline' in nativeRow.projectionValues
            ? nativeRow.projectionValues.turnOutline
            : undefined;
      const lastTurn = Array.isArray(outline)
        ? outline.at(-1)?.turn
        : undefined;
      const queueReadable = id && root && !prompt?.readAuthority(root).aborted;
      const observation = root && outcomes.get(root.signal);
      if (
        root &&
        observation &&
        (!queueReadable ||
          running ||
          observation.activityAt !== nativeRow?.updatedAt ||
          (lastTurn !== undefined && observation.turn !== lastTurn))
      )
        outcomes.delete(root.signal);
      const verified = queueReadable && outcomes.get(root.signal)?.outcome;
      const task = queueReadable ? thread.nativeTask : undefined;
      const taskFailure =
        task?.state === 'failed' || task?.state === 'cancelled'
          ? task.state
          : undefined;
      const taskBlocksSuccess = task && task.state !== 'succeeded';
      const taskSucceeded =
        task?.state === 'succeeded' &&
        task.terminalTurn !== undefined &&
        task.terminalTurn === lastTurn;
      const completionOutcome: Session['completionOutcome'] =
        !queueReadable || running || pendingInteraction
          ? undefined
          : (taskFailure ??
            (verified && verified !== 'succeeded' ? verified : undefined) ??
            (!taskSucceeded &&
            ['failed', 'rejected'].includes(prompt?.read(root)?.phase ?? '')
              ? 'failed'
              : undefined) ??
            (live?.completionUnread
              ? !taskBlocksSuccess &&
                (taskSucceeded || verified === 'succeeded')
                ? 'succeeded'
                : 'unknown'
              : undefined));
      const completed = completionOutcome === 'succeeded';
      const children =
        projections?.subagentCatalog ??
        nativeRow?.projectionValues?.subagentCatalog;
      const runningSubagentCount =
        children?.filter(
          (child) => byId[child.id]?.parentId === id && byId[child.id]?.running,
        ).length ?? 0;
      const previous = snapshot.sessions[index];
      if (
        !directoryChanged &&
        previous &&
        previous.running === running &&
        previous.pendingInteraction === pendingInteraction &&
        previous.completed === completed &&
        previous.completionOutcome === completionOutcome &&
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
        completionOutcome,
        runningSubagentCount,
      };
    });
    if (changed) snapshot = { sessions, nativeSessionIds: ids };
    return snapshot;
  }

  return {
    getSnapshot,
    observeOutcome(
      root: AccountWorkbenchRoot,
      binding: SessionBinding,
      signal: AbortSignal,
      notify: () => void,
    ) {
      const authority = prompt?.readAuthority(root);
      const active = AbortSignal.any(
        authority ? [signal, root.signal, authority] : [signal, root.signal],
      );
      if (active.aborted) return;
      const update = () => {
        if (active.aborted) return;
        const { entries } = binding.eventSource.getSnapshot();
        const boundary = entries.findLast(
          ({ type, event }) =>
            type === 'event' &&
            (event.type === 'turn/end' || event.type === 'turn/start'),
        )?.event;
        if (boundary?.type === 'turn/start') {
          if (outcomes.delete(root.signal)) notify();
          return;
        }
        if (boundary?.type !== 'turn/end') return;
        const reason = boundary.data.reason.kind;
        const outcome =
          reason === 'completed'
            ? 'succeeded'
            : reason === 'aborted'
              ? 'cancelled'
              : reason === 'error'
                ? 'failed'
                : 'unknown';
        const previous = outcomes.get(root.signal);
        const activityAt =
          native.list.getSnapshot().byId[binding.sessionId]?.updatedAt;
        const turn = boundary.data.turn;
        if (
          outcome === previous?.outcome &&
          activityAt === previous.activityAt &&
          turn === previous.turn
        )
          return;
        outcomes.set(root.signal, { outcome, activityAt, turn });
        notify();
      };
      const off = binding.eventSource.subscribe(update);
      active.addEventListener(
        'abort',
        () => {
          off();
          if (
            (authority?.aborted || root.signal.aborted) &&
            outcomes.delete(root.signal)
          )
            notify();
        },
        { once: true },
      );
      update();
    },
    refreshOnDirectoryChange(
      refresh: () => Promise<void>,
      signal: AbortSignal,
    ) {
      let previous = getSnapshot().nativeSessionIds;
      let pending = Promise.resolve();
      return (creationReceipt?: Promise<string | undefined>) => {
        const current = getSnapshot().nativeSessionIds;
        const added = [...current].filter(
          ([thread, id]) => previous.get(thread) !== id,
        );
        previous = current;
        if (!added.length) return;
        pending = pending
          .then(async () => {
            if (signal.aborted) return;
            // Explicit New has its own native catalog and selection commit.
            const created = await creationReceipt;
            const stillVisible = () => {
              if (signal.aborted) return false;
              const visible = getSnapshot().nativeSessionIds;
              return added.some(
                ([thread, id]) =>
                  thread !== created && visible.get(thread) === id,
              );
            };
            if (!stillVisible()) return;
            // The first call may join a catalog read made before the grant.
            await refresh().catch(() => {});
            if (stillVisible()) await refresh();
          })
          .catch(() => {
            if (!signal.aborted)
              console.warn(
                '[employee-sidebar] native session catalog refresh failed',
              );
          });
      };
    },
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
