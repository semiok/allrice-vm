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
import { dEntryNewSessionTitle } from '@allrice/contracts';

export type SidebarNativeSessionId = SessionListState['ids'][number];
type SidebarSession = Session & { blank?: boolean };
type Reading = {
  completedTurn: number;
  readTurn: number;
  manualUnread: boolean;
  nativeUnread: boolean;
  nativeAcknowledged: boolean;
  viewing: boolean;
};

function isUnread(reading: Reading) {
  return (
    reading.manualUnread ||
    (!reading.viewing &&
      (reading.completedTurn > reading.readTurn ||
        (reading.nativeUnread && !reading.nativeAcknowledged)))
  );
}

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

/** Observe every authorized directory root without retaining or opening a Session. */
export function createEmployeeSidebarStatus(
  native: {
    list: Context['sessions']['list'];
    activity: Pick<
      Context['uiSession']['sessionStatus'],
      'getSnapshot' | 'subscribe'
    >;
  },
  principal: AccountWorkbenchPrincipal,
  getDirectory: () => AccountWorkbenchDirectory | null,
  prompt?: Pick<AccountFirstPromptTracker, 'read' | 'readAuthority'>,
  refreshCompletion?: () => Promise<void>,
  blocksBlank?: (root: AccountWorkbenchRoot) => boolean | undefined,
  confirmedTitle?: (
    root: AccountWorkbenchRoot,
    directoryTitle: string,
    liveTitle?: string,
  ) => string | undefined,
  firstMessageTitle?: (root: AccountWorkbenchRoot) => string | undefined,
  getViewedRoot?: () => AccountWorkbenchRoot | undefined,
) {
  let directory: AccountWorkbenchDirectory | null = null;
  let rows: SidebarSession[] = [];
  let roots = new Map<string, AccountWorkbenchRoot>();
  const titleAgreement = new WeakMap<AccountWorkbenchRoot, string>();
  // Account carriers filter the Host-wide reading RPCs. Track reminders only
  // for this document's live directory grants using its authorized turn facts.
  const readings = new WeakMap<AccountWorkbenchRoot, Reading>();
  const outcomes = new WeakMap<
    AccountWorkbenchRoot,
    {
      outcome: Session['completionOutcome'];
      seq: number;
      turn: number;
      live: boolean;
    }
  >();
  const runs = new WeakMap<
    AccountWorkbenchRoot,
    {
      busy: boolean;
      settledTurn: number;
      idleOutlineTurn: number;
      previousTurn: number;
      previousProvenTurn: number;
      startTurn?: number;
    }
  >();
  let snapshot = {
    sessions: rows,
    nativeSessionIds: new Map<string, SidebarNativeSessionId>(),
  };

  let refreshing = false;
  let refreshAgain = false;
  function reconcileCompletion() {
    if (!refreshCompletion) return;
    refreshAgain = true;
    if (refreshing) return;
    refreshing = true;
    void Promise.resolve()
      .then(async () => {
        while (refreshAgain) {
          refreshAgain = false;
          await refreshCompletion().catch(() => {});
        }
      })
      .finally(() => {
        refreshing = false;
        if (refreshAgain) reconcileCompletion();
      });
  }

  function canReadRoot(root: AccountWorkbenchRoot) {
    return !root.signal.aborted && !prompt?.readAuthority(root).aborted;
  }

  function projectReading(
    root: AccountWorkbenchRoot,
    turn: number | undefined,
    receivedTurn: number | undefined,
    nativeUnread: boolean,
    viewing: boolean,
  ) {
    let reading = readings.get(root);
    if (!reading) {
      reading = {
        completedTurn: turn ?? 0,
        readTurn: turn ?? 0,
        manualUnread: false,
        nativeUnread: false,
        nativeAcknowledged: false,
        viewing: false,
      };
      readings.set(root, reading);
    }
    reading.completedTurn = Math.max(reading.completedTurn, turn ?? 0);
    reading.nativeUnread = nativeUnread;
    if (!nativeUnread) reading.nativeAcknowledged = false;
    if (viewing) {
      reading.readTurn = Math.max(reading.readTurn, receivedTurn ?? 0);
      reading.nativeAcknowledged = nativeUnread;
      if (!reading.viewing) reading.manualUnread = false;
    }
    reading.viewing = viewing;
    return isUnread(reading);
  }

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
    const {
      byId,
      ids: nativeIds,
      projectionsBySession,
    } = native.list.getSnapshot();
    const listed = new Set(nativeIds);
    const viewed = getViewedRoot?.();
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
      const nativeRow = id && listed.has(id) ? byId[id] : undefined;
      const projections = id ? projectionsBySession[id]?.values : undefined;
      const queueReadable = root && canReadRoot(root);
      const candidate = queueReadable ? thread.nativeTask : undefined;
      const running =
        live?.running ??
        nativeRow?.running ??
        (candidate?.state === 'running' ? true : thread.running);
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
      const projected = Array.isArray(outline) ? outline.at(-1) : undefined;
      const projectedTurn = projected?.turn;
      const observation = root && outcomes.get(root);
      const run = root && runs.get(root);
      const queueBusy =
        candidate &&
        ['queued', 'reserved', 'dispatching', 'running', 'recovering'].includes(
          candidate.state,
        );
      const queueUnconfirmed = candidate?.state === 'uncertain';
      const busy = running === true || Boolean(queueBusy);
      const began = busy && !run?.busy;
      const previousProvenTurn = began
        ? (run?.settledTurn ?? candidate?.terminalTurn ?? 0)
        : (run?.previousProvenTurn ?? 0);
      const previousTurn = began
        ? Math.max(previousProvenTurn, run?.idleOutlineTurn ?? 0)
        : (run?.previousTurn ?? 0);
      const startTurn =
        observation?.outcome === undefined &&
        observation &&
        observation.turn > previousProvenTurn
          ? observation.turn
          : began
            ? undefined
            : run?.startTurn;
      const verified =
        queueReadable &&
        observation &&
        (observation.turn > previousTurn ||
          (observation.turn === startTurn &&
            observation.turn > previousProvenTurn)) &&
        (projectedTurn === undefined || observation.turn >= projectedTurn)
          ? observation.outcome
          : undefined;
      const lastTurn =
        observation &&
        (projectedTurn === undefined || observation.turn > projectedTurn)
          ? observation.turn
          : projectedTurn;
      const starting =
        observation &&
        observation.outcome === undefined &&
        observation.turn === lastTurn;
      const task =
        candidate?.terminalTurn !== undefined &&
        (candidate.terminalTurn <= previousProvenTurn ||
          (lastTurn !== undefined && candidate.terminalTurn < lastTurn))
          ? undefined
          : candidate;
      if (root) {
        runs.set(root, {
          busy,
          previousTurn,
          previousProvenTurn,
          startTurn,
          idleOutlineTurn:
            !busy && !starting
              ? (projectedTurn ?? 0)
              : (run?.idleOutlineTurn ?? 0),
          settledTurn: Math.max(
            run?.settledTurn ?? 0,
            observation?.outcome ? observation.turn : 0,
            candidate?.terminalTurn ?? 0,
            !busy && projected?.response ? (projectedTurn ?? 0) : 0,
          ),
        });
      }
      const taskFailure =
        task?.state === 'failed' || task?.state === 'cancelled'
          ? task.state
          : undefined;
      const taskSucceeded =
        task?.state === 'succeeded' && task.terminalTurn !== undefined;
      const terminalOutcome =
        taskFailure ?? (verified === 'succeeded' ? undefined : verified);
      const nativeUnread = live?.completionUnread === true && !starting;
      const observedTurn = observation?.outcome ? observation.turn : undefined;
      const terminalTurn =
        taskSucceeded || taskFailure === 'failed'
          ? task?.terminalTurn
          : observation?.live &&
              (verified === 'succeeded' || verified === 'failed')
            ? observedTurn
            : undefined;
      const readingUnread =
        getViewedRoot && queueReadable && root
          ? projectReading(
              root,
              terminalTurn,
              observedTurn,
              nativeUnread,
              root === viewed,
            )
          : undefined;
      const unread = !starting && (readingUnread ?? nativeUnread);
      const nativeFailureRead =
        terminalOutcome === 'failed' &&
        (readingUnread ?? live?.completionUnread) === false &&
        observation?.outcome === 'failed' &&
        (!taskFailure || task?.terminalTurn === observedTurn);
      const showCompletion =
        queueReadable &&
        !queueBusy &&
        !queueUnconfirmed &&
        !running &&
        !pendingInteraction;
      const completionOutcome: Session['completionOutcome'] =
        showCompletion && root
          ? ((nativeFailureRead ? undefined : terminalOutcome) ??
            (unread && live?.completionFailed ? 'failed' : undefined) ??
            (!candidate && prompt?.read(root)?.confirmedFailure
              ? 'failed'
              : undefined) ??
            (unread
              ? taskSucceeded || (!task && verified === 'succeeded')
                ? 'succeeded'
                : 'unknown'
              : undefined))
          : undefined;
      // The Host's reading record can arrive without a turn outline or a
      // queue receipt. It also covers explicit unread marks on older turns.
      const manuallyUnread = root && readings.get(root)?.manualUnread === true;
      const completed =
        unread &&
        (completionOutcome === 'succeeded' ||
          (completionOutcome === 'unknown' && terminalOutcome === undefined) ||
          (showCompletion && manuallyUnread && completionOutcome !== 'failed'));
      const children =
        projections?.subagentCatalog ??
        nativeRow?.projectionValues?.subagentCatalog;
      const runningSubagentCount =
        children?.filter(
          (child) => byId[child.id]?.parentId === id && byId[child.id]?.running,
        ).length ?? 0;
      const values = nativeRow && (projections ?? nativeRow.projectionValues);
      const projection = values && 'title' in values ? values.title : undefined;
      const liveTitle =
        (typeof projection === 'string' && projection.trim()
          ? projection
          : undefined) ??
        (nativeRow?.title?.trim() ? nativeRow.title : undefined);
      // The directory has no title-source bit. Protect an existing concrete
      // title until the native projection has agreed with it on this root.
      if (root && liveTitle === thread.title)
        titleAgreement.set(root, thread.title);
      const manualTitle =
        root && confirmedTitle?.(root, thread.title, liveTitle);
      const authoritativeTitle =
        manualTitle ??
        (root &&
        (thread.title === dEntryNewSessionTitle ||
          titleAgreement.get(root) === thread.title)
          ? (liveTitle ?? thread.title)
          : thread.title);
      const pendingTitle =
        root && id && !prompt?.readAuthority(root).aborted
          ? firstMessageTitle?.(root)
          : undefined;
      const title =
        pendingTitle &&
        !manualTitle &&
        thread.title === dEntryNewSessionTitle &&
        authoritativeTitle === dEntryNewSessionTitle
          ? pendingTitle
          : authoritativeTitle;
      const blank =
        nativeRow?.blank === true &&
        !running &&
        !pendingInteraction &&
        !thread.nativeTask &&
        !thread.activeRunIds?.length &&
        !children?.length &&
        !!root &&
        !live?.completionUnread &&
        lastTurn === undefined &&
        !pendingTitle &&
        (!blocksBlank || blocksBlank(root) === false) &&
        !prompt?.read(root);
      const previous = snapshot.sessions[index];
      if (
        !directoryChanged &&
        previous &&
        previous.title === title &&
        previous.blank === blank &&
        previous.running === running &&
        previous.pendingInteraction === pendingInteraction &&
        previous.completed === completed &&
        previous.readingUnread === readingUnread &&
        previous.completionOutcome === completionOutcome &&
        previous.runningSubagentCount === runningSubagentCount &&
        snapshot.nativeSessionIds.get(thread.id) === id
      )
        return previous;
      changed = true;
      return {
        ...thread,
        title,
        blank,
        running,
        pendingInteraction,
        completed,
        readingUnread,
        completionOutcome,
        runningSubagentCount,
      };
    });
    if (changed) snapshot = { sessions, nativeSessionIds: ids };
    return snapshot;
  }

  return {
    getSnapshot,
    markReading(threadId: string, unread: boolean) {
      getSnapshot();
      const root = roots.get(threadId);
      if (!root || !canReadRoot(root)) return false;
      const reading = readings.get(root);
      if (!reading || unread === isUnread(reading)) return false;
      reading.manualUnread = unread;
      if (!unread) {
        reading.readTurn = reading.completedTurn;
        reading.nativeAcknowledged = reading.nativeUnread;
      }
      return true;
    },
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
        if (boundary?.type !== 'turn/start' && boundary?.type !== 'turn/end')
          return;
        const previous = outcomes.get(root);
        const { turn } = boundary.data;
        if (previous && (turn < previous.turn || boundary.seq <= previous.seq))
          return;
        const reason =
          boundary.type === 'turn/end' ? boundary.data.reason.kind : undefined;
        const outcome =
          reason === 'completed'
            ? 'succeeded'
            : reason === 'aborted'
              ? 'cancelled'
              : reason === 'error'
                ? 'failed'
                : boundary.type === 'turn/end'
                  ? 'unknown'
                  : undefined;
        const live =
          boundary.type === 'turn/end' &&
          (Boolean(runs.get(root)?.busy) ||
            (previous?.turn === turn && previous.outcome === undefined));
        outcomes.set(root, { outcome, seq: boundary.seq, turn, live });
        notify();
        if (boundary.type === 'turn/end' && previous) reconcileCompletion();
      };
      const off = binding.eventSource.subscribe(update);
      let openState = getViewedRoot && binding.session.getSnapshot().openState;
      const offView =
        getViewedRoot &&
        binding.session.subscribe(() => {
          const next = binding.session.getSnapshot().openState;
          if (next === openState) return;
          openState = next;
          notify();
        });
      active.addEventListener(
        'abort',
        () => {
          off();
          offView?.();
          if (
            (authority?.aborted || root.signal.aborted) &&
            outcomes.delete(root)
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
      let previousDirectory = getDirectory();
      let pending = Promise.resolve();
      return (creationReceipt?: Promise<string | undefined>) => {
        const before = previousDirectory;
        const current = getSnapshot().nativeSessionIds;
        previousDirectory = directory;
        if (before && directory !== before) {
          const priorTasks = new Map(
            before.workspace.sessions.map(({ id, nativeTask }) => [
              id,
              nativeTask,
            ]),
          );
          if (
            directory?.workspace.sessions.some(({ id, nativeTask }) => {
              const prior = priorTasks.get(id);
              return (
                nativeTask &&
                priorTasks.has(id) &&
                (prior?.state !== nativeTask.state ||
                  prior.terminalTurn !== nativeTask.terminalTurn) &&
                ['succeeded', 'failed', 'cancelled'].includes(nativeTask.state)
              );
            })
          )
            reconcileCompletion();
        }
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
            const missingFromNative = () => {
              if (signal.aborted) return false;
              const visible = getSnapshot().nativeSessionIds;
              const seen = new Set(native.list.getSnapshot().ids);
              return added.some(
                ([thread, id]) =>
                  thread !== created &&
                  visible.get(thread) === id &&
                  !seen.has(id),
              );
            };
            if (!missingFromNative()) return;
            // The first call may join a catalog read made before the grant.
            await refresh().catch(() => {});
            if (missingFromNative()) await refresh();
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
      let previous = native.activity.getSnapshot();
      const offActivity = native.activity.subscribe(() => {
        const current = native.activity.getSnapshot();
        const ids = snapshot.nativeSessionIds;
        if (
          [...ids.values()].some(
            (id) =>
              previous.get(id)?.running && current.get(id)?.running === false,
          )
        )
          reconcileCompletion();
        previous = current;
        update();
      });
      const offList = native.list.subscribe(update);
      return () => {
        offActivity();
        offList();
      };
    },
  };
}
