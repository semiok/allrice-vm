import {
  type ComponentType,
  createContext,
  useContext,
  useMemo,
  useEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type {
  SessionBinding,
  SessionReference,
} from '@deepseek-ai/dsh-api-session-controller/client';
import type {} from '@deepseek-ai/dsh-client-ui-chat/client';
import type {
  ComposerAttachmentsProps,
  ConversationViewsProps,
} from '@deepseek-ai/dsh-client-ui-conversation/client';
import {
  IconStopFillRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { Button } from '@allrice/ui/workbench';
import type { SidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import type {
  PropsRenderFactories,
  PropsRenderSlots,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots';
import type { DEntryDelegationTeam } from '@allrice/contracts';
import type {} from '@deepseek-ai/dsh-client-ui-subagent/client';
import {
  findAccountWorkbenchRoot,
  type AccountWorkbenchRoot,
} from '../../../apps/web/lib/d-entry/account-workbench';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';
import type { EmployeeTeamTaskDock } from './employee-team-display';
import type { DelegationReader } from './employee-delegation-card';
import {
  sessionHistoryDenied,
  latestSessionTurn,
  noProgressStopText,
  runningSessionTurn,
  sidebarRetryDelay,
  useSidebarHistory,
  useNoProgressStop,
  waitForSidebarRead,
} from './employee-sidebar-history';
import { cancelQueuedTeamTask } from '../../../apps/web/lib/d-entry/use-native-task-queue';
import { childTaskTitle } from './child-pane.cjs';
import css from './employee-delegation-sidebar.module.css';

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    allriceTeamConversation: unknown;
    allriceTeamStop: unknown;
    allriceChildHistory: unknown;
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'allrice.child.conversation': { kind: 'single'; scope: 'session' };
    'allrice.team.conversation': {
      kind: 'single';
      scope: 'session';
      owner: object;
    };
  }
}

const tabKind = 'allrice-team-conversation';
const resourcePrefix = 'dsh-resource://allrice-team-conversation/';
const fallbackTitle = '协作会话';
const loadingText = '正在读取会话';
const teamReadTimeoutMs = 4500;
const unavailableText = '暂时无法查看这段会话。';
export const EmployeeDelegationReadOnly = createContext(false);

type Member = DEntryDelegationTeam['lead'];
type Task = DEntryDelegationTeam['tasks'][number];
type ConversationTab = {
  member: Member;
  taskGrant?: { id: string; signal: AbortSignal };
  root: AccountWorkbenchRoot | undefined;
  source: EmployeeAccountActiveRoot;
  label: string;
  historyGeneration: number;
  stop: AbortController;
};
type TabEntry = ConversationTab | 'read-failed' | null;
type TeamRead = {
  promise: Promise<DEntryDelegationTeam>;
  stop: AbortController;
  readers: number;
};
type SourceTeam = {
  tabs: Map<string, TabEntry>;
  openings: Map<string, AbortController>;
  stop: AbortController;
  roster?: readonly Member[];
  receipt?: DEntryDelegationTeam;
  board?: DEntryDelegationTeam;
  denied?: true;
  roots: Map<string, { root: AccountWorkbenchRoot; stop: AbortController }>;
  stops: Map<string, TeamStop>;
  reading?: TeamRead;
};
type TeamStop = {
  readonly task: Task;
  readonly stop: AbortController;
  phase: 'stopping' | 'failed' | 'finished';
  binding?: SessionBinding;
  turn?: number;
  dispatching?: true;
};
type DispatchedStop = {
  phase: 'stopping' | 'finished';
};
type ObservedGrant = {
  epoch?: string;
  retired: Set<string>;
  generation: number;
};
type TeamHistory = {
  reference: SessionReference;
  stop: AbortController;
  readers: number;
};
const withdrawnText = '这段会话已失去访问权限。';
const noHistory = AbortSignal.abort();
const teamRetryDelay = sidebarRetryDelay.slice(0, 1);
const terminalTeamTask = (state: Task['state']) =>
  state === 'succeeded' || state === 'failed' || state === 'cancelled';

function ConversationStatus({
  children,
  loading = false,
  retry,
}: {
  children: string;
  loading?: boolean;
  retry?(): void;
}) {
  return (
    <div
      className={css.conversationStatus}
      role="status"
      aria-label={loading ? children : undefined}
    >
      {loading && <StateDot state="ongoing" />}
      <span>{children}</span>
      {retry && (
        <Button variant="outline" size="sm" onClick={retry}>
          重试
        </Button>
      )}
    </div>
  );
}

function Conversation({
  reference,
  SessionProvider,
  renderSlot,
  retry,
}: PropsRenderSlots<'allrice.team.conversation'> & {
  reference: SessionReference;
  retry(): void;
}) {
  const binding = reference.binding;
  const { session } = binding;
  const { openState, blank, removed, running } = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.getSnapshot(),
  );
  const chat =
    running && !removed
      ? binding.ctx.get('uiConversation')?.binding(binding).target('chat')
      : undefined;
  const hasMessages = useSyncExternalStore(
    (listener) => chat?.subscribe(listener) ?? (() => {}),
    () => (chat?.getSnapshot()?.order.length ?? 0) > 0,
  );
  const noProgressStop = useNoProgressStop(binding);
  if (removed) return <ConversationStatus>{withdrawnText}</ConversationStatus>;
  if (openState === 'error')
    return (
      <ConversationStatus retry={retry}>{unavailableText}</ConversationStatus>
    );
  if (openState !== 'open')
    return <ConversationStatus loading>{loadingText}</ConversationStatus>;
  if (blank && !running)
    return <ConversationStatus>这段会话还没有消息。</ConversationStatus>;
  return (
    <EmployeeDelegationReadOnly.Provider value={true}>
      {noProgressStop && (
        <p className={css.stopNotice} role="status">
          {noProgressStopText}
        </p>
      )}
      {running && (blank || !hasMessages) ? (
        <ConversationStatus loading>
          同事正在处理，消息尚未到达。
        </ConversationStatus>
      ) : (
        <SessionProvider session={reference}>
          {renderSlot('allrice.team.conversation', {})}
        </SessionProvider>
      )}
    </EmployeeDelegationReadOnly.Provider>
  );
}

function ChatView({ renderSlot }: ConversationViewsProps) {
  return renderSlot('conversation.session', { view: 'chat' });
}

function EmbeddedConversation({ renderFactorySlot }: PropsRenderFactories) {
  return renderFactorySlot(
    'conversation.content',
    {
      variant: 'embedded',
      phase: 'active',
      hero: false,
      async onWorkspaceSelected() {
        throw Error('Team conversation workspace is already bound');
      },
    },
    { slots: { views: ChatView } },
  );
}

export function bindEmployeeDelegationSidebar(
  ctx: Context,
  port: Pick<
    EmployeeAccountWorkbenchPort,
    | 'getDirectory'
    | 'subscribeDirectory'
    | 'loginSessionId'
    | 'principal'
    | 'readDelegation'
    | 'retainTeamHistory'
    | 'holdDirectoryRoot'
    | 'isDirectoryRootUncovered'
  >,
  selection: EmployeeAccountSelection,
  dock: EmployeeTeamTaskDock,
  isTeamSession: (threadId: string) => boolean,
  lifetime: AbortSignal,
  read: NonNullable<EmployeeAccountWorkbenchPort['readDelegationTeam']>,
) {
  const teams = new WeakMap<EmployeeAccountActiveRoot, SourceTeam>();
  const directoryReader = port.readDelegation as DelegationReader | undefined;
  // Keep the dispatch receipt across selections in this account document.
  // It carries no session reference, roster data or permission to dispatch.
  const dispatchedStops = new Map<string, DispatchedStop>();
  lifetime.addEventListener('abort', () => dispatchedStops.clear(), {
    once: true,
  });
  const grants = new WeakMap<EmployeeAccountActiveRoot, ObservedGrant>();
  const histories = new WeakMap<ConversationTab, TeamHistory>();
  const attachments = 'conversation.input.attachments';
  const attachmentEntry = () =>
    ctx.slots
      .entries(attachments)
      .find(
        (entry) =>
          entry.module === '@deepseek-ai/dsh-client-ui-attachment' &&
          (entry.options.priority ?? 0) === 0 &&
          typeof entry.component === 'function' &&
          entry.locale === 'conversation' &&
          !entry.store &&
          entry.inject?.length === 0 &&
          !entry.children,
      );
  // Reuse the native slot occupant for the main composer. An embedded
  // read-only occurrence must not mount the document-wide drag/drop listener.
  ctx.slots.inject(attachments, () =>
    ctx.slots.register(
      { name: attachments, priority: -100, locale: 'conversation' },
      function TeamAttachmentGate(props: ComposerAttachmentsProps) {
        const readOnly = useContext(EmployeeDelegationReadOnly);
        const entry = useSyncExternalStore(
          (listener) => ctx.slots.subscribe(attachments, listener),
          attachmentEntry,
        );
        if (readOnly || !entry) return null;
        // The RC.4 attachment registration injects its native file-drag reader.
        const readFileDrag = entry.inject?.().readFileDrag;
        if (typeof readFileDrag !== 'function') return null;
        const NativeAttachments = entry.component as ComponentType<
          ComposerAttachmentsProps & {
            readFileDrag(transfer: DataTransfer): File | undefined;
          }
        >;
        return (
          <NativeAttachments
            {...props}
            readFileDrag={
              readFileDrag as (transfer: DataTransfer) => File | undefined
            }
          />
        );
      },
    ),
  );

  const observers = new Set<() => void>();
  const publish = () => observers.forEach((listener) => listener());

  function forget(target: ConversationTab, unavailable = true) {
    const tabs = teams.get(target.source)?.tabs;
    if (tabs?.get(target.member.threadId) === target) {
      if (unavailable) tabs.set(target.member.threadId, null);
      else tabs.delete(target.member.threadId);
      target.stop.abort();
      publish();
    }
  }

  const findRoot = (member: Member, state?: SourceTeam) => {
    const root = findAccountWorkbenchRoot(
      port.principal,
      port.getDirectory(),
      member,
    );
    if (
      root?.target.nativeSessionId === member.nativeSessionId &&
      !root.signal.aborted
    )
      return root;
    const held = state?.roots.get(member.threadId)?.root;
    if (
      held &&
      sameMember(member, held.target) &&
      port.isDirectoryRootUncovered?.(held)
    )
      return held;
  };
  function currentRoot(sessionId?: string) {
    const current = selection.getSnapshot();
    return !lifetime.aborted &&
      current &&
      !current.signal.aborted &&
      (sessionId === undefined ||
        sessionId === current.root.target.nativeSessionId)
      ? current
      : null;
  }

  function hasTeam(current: EmployeeAccountActiveRoot) {
    const state = dock.getSnapshot();
    return (
      state.root === current &&
      (state.historyGrant === true ||
        isTeamSession(current.root.target.threadId))
    );
  }

  function selected(sessionId?: string) {
    const current = currentRoot(sessionId);
    return current && hasTeam(current) ? current : null;
  }

  function memberThread(address: string, current: EmployeeAccountActiveRoot) {
    if (!address.startsWith(resourcePrefix)) return;
    const [owner, threadId, extra] = address
      .slice(resourcePrefix.length)
      .split('/');
    if (
      owner !== current.root.target.threadId ||
      !threadId ||
      threadId === owner ||
      extra !== undefined
    )
      return;
    return threadId;
  }

  function resolve(address: string, sessionId?: string) {
    const current = currentRoot(sessionId);
    if (!current) return;
    const threadId = memberThread(address, current);
    if (!threadId) return null;
    if (teams.get(current)?.openings.has(threadId)) return 'opening' as const;
    if (!hasTeam(current)) {
      const state = dock.getSnapshot();
      if (state.root !== current) return;
      if (state.historyGrant === false) return null;
      return state.busy ? undefined : 'read-failed';
    }
    const target = teams.get(current)?.tabs.get(threadId);
    if (
      target &&
      target !== 'read-failed' &&
      target.root &&
      target.root !== findRoot(target.member, teams.get(current))
    )
      return null;
    return target;
  }

  function teamFor(source: EmployeeAccountActiveRoot) {
    const existing = teams.get(source);
    if (existing) return existing;
    const team: SourceTeam = {
      tabs: new Map(),
      openings: new Map(),
      roots: new Map(),
      stops: new Map(),
      stop: new AbortController(),
    };
    teams.set(source, team);
    return team;
  }

  function remember(
    source: EmployeeAccountActiveRoot,
    member: Member,
    taskGrant?: ConversationTab['taskGrant'],
  ) {
    const state = teamFor(source);
    const { tabs } = state;
    const root = findRoot(member, state);
    const existing = tabs.get(member.threadId);
    if (existing && existing !== 'read-failed') {
      if (existing.root === root && !taskGrant) return;
      forget(existing);
    }
    if (member.workspaceId === source.root.target.workspaceId && !root) {
      tabs.set(member.threadId, 'read-failed');
    } else {
      const labels = new Set(
        [...tabs.values()].map((tab) =>
          tab === 'read-failed' ? undefined : tab?.label,
        ),
      );
      let label = member.employeeName;
      for (let index = 2; labels.has(label); index++)
        label = member.employeeName + ' · ' + index;
      const target = {
        member,
        taskGrant,
        root,
        source,
        label,
        historyGeneration: 0,
        stop: new AbortController(),
      };
      tabs.set(member.threadId, target);
      watchMember(target);
    }
    publish();
  }

  function watchMember(target: ConversationTab) {
    const id = target.member.nativeSessionId as SessionReference['sessionId'];
    const signal = AbortSignal.any([
      target.stop.signal,
      target.source.signal,
      ...(target.root ? [target.root.signal] : []),
      ...(target.taskGrant ? [target.taskGrant.signal] : []),
    ]);
    let seen = false;
    const update = () => {
      const { ids, phase } = ctx.sessions.list.getSnapshot();
      const present = ids.includes(id);
      if (
        (target.root &&
          target.root !== findRoot(target.member, teams.get(target.source))) ||
        ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(id) ||
        (seen &&
          phase === 'ready' &&
          !present &&
          !(target.root && port.isDirectoryRootUncovered?.(target.root)))
      ) {
        forget(target);
        return;
      }
      seen ||= present;
    };
    const off = [
      ctx.sessions.list.subscribe(update),
      ctx.workspaces.list.subscribe(update),
      port.subscribeDirectory(update),
    ];
    const clear = () => {
      for (const stop of off) stop();
      if (target.root?.signal.aborted || target.taskGrant?.signal.aborted)
        forget(target);
    };
    if (signal.aborted) clear();
    else signal.addEventListener('abort', clear, { once: true });
    update();
  }

  function sameMember(row: Member, member: Omit<Member, 'employeeName'>) {
    return (
      row.threadId === member.threadId &&
      row.nativeSessionId === member.nativeSessionId &&
      row.workspaceId === member.workspaceId &&
      row.employeeInstanceId === member.employeeInstanceId
    );
  }

  function stopKey(source: EmployeeAccountActiveRoot, task: Task) {
    const lead = source.root.target;
    return JSON.stringify([
      lead.organizationId,
      lead.personId,
      lead.workspaceId,
      lead.threadId,
      lead.nativeSessionId,
      task.id,
      task.workspaceId,
      task.employeeInstanceId,
      task.threadId,
      task.nativeSessionId,
    ]);
  }

  function teamStopStatus(source: EmployeeAccountActiveRoot, task: Task) {
    return (
      dispatchedStops.get(stopKey(source, task))?.phase ??
      teams.get(source)?.stops.get(task.id)?.phase
    );
  }

  function memberInTeam(
    source: EmployeeAccountActiveRoot,
    roster: readonly Member[],
    threadId: string,
  ) {
    const parent = source.root.target;
    if (!roster.some((row) => sameMember(row, parent))) return;
    return roster.find(
      (row) =>
        row.threadId === threadId &&
        row.nativeSessionId !== parent.nativeSessionId,
    );
  }

  function reconcileBoard(
    source: EmployeeAccountActiveRoot,
    state: SourceTeam,
    fresh = false,
  ) {
    const receipt = state.receipt;
    if (!receipt) return;
    const archived = ctx.workspaces.list.getSnapshot().archivedSessionIds;
    const withdrawn = new Set<string>();
    for (const task of receipt.tasks) {
      const previous = state.roots.get(task.threadId);
      if (
        archived.includes(
          task.nativeSessionId as SessionReference['sessionId'],
        ) ||
        (previous && previous.root !== findRoot(task, state))
      )
        withdrawn.add(task.threadId);
    }
    const tasks = withdrawn.size
      ? receipt.tasks.filter((task) => !withdrawn.has(task.threadId))
      : receipt.tasks;
    if (withdrawn.size) {
      // Losing a member grant invalidates the receipt for that member and
      // any roster still in flight under the old directory authority.
      state.receipt = { ...receipt, tasks };
      if (!fresh) {
        const pending = state.reading;
        state.reading = undefined;
        pending?.stop.abort();
      }
      for (const id of withdrawn) {
        const hold = state.roots.get(id);
        state.roots.delete(id);
        hold?.stop.abort();
      }
    }
    for (const task of tasks) {
      const root = findRoot(task, state);
      const previous = state.roots.get(task.threadId);
      if (root && !previous) {
        const stop = new AbortController();
        state.roots.set(task.threadId, { root, stop });
        port.holdDirectoryRoot?.(
          root,
          AbortSignal.any([stop.signal, state.stop.signal, source.signal]),
        );
        root.signal.addEventListener(
          'abort',
          () => reconcileBoard(source, state),
          { once: true, signal: stop.signal },
        );
      }
    }
    const previous = state.board;
    if (
      previous?.lead === receipt.lead &&
      previous.leadRunning === receipt.leadRunning &&
      previous.tasks.length === tasks.length &&
      previous.tasks.every((task, index) => task === tasks[index])
    )
      return;
    state.board = { ...receipt, tasks };
    state.roster = [receipt.lead, ...tasks];
    if (dispatchedStops.size)
      for (const task of tasks)
        if (terminalTeamTask(task.state))
          dispatchedStops.delete(stopKey(source, task));
    for (const [id, attempt] of state.stops) {
      if (
        tasks.some(
          (task) =>
            task.id === id &&
            !terminalTeamTask(task.state) &&
            sameMember(task, attempt.task),
        )
      )
        continue;
      state.stops.delete(id);
      attempt.stop.abort();
    }
    for (const target of state.tabs.values())
      if (
        target &&
        target !== 'read-failed' &&
        (target.taskGrant
          ? !tasks.some(
              (task) =>
                task.id === target.taskGrant?.id &&
                sameMember(task, target.member),
            )
          : !state.roster.some((member) => sameMember(member, target.member)))
      )
        forget(target);
    publish();
  }

  function clearBoard(state: SourceTeam) {
    state.roster = undefined;
    state.receipt = undefined;
    state.board = undefined;
    for (const hold of state.roots.values()) hold.stop.abort();
    state.roots.clear();
    for (const attempt of state.stops.values()) attempt.stop.abort();
    state.stops.clear();
  }

  function beginRead(source: EmployeeAccountActiveRoot, state: SourceTeam) {
    const stop = new AbortController();
    const signal = AbortSignal.any([
      source.signal,
      state.stop.signal,
      stop.signal,
      lifetime,
      AbortSignal.timeout(teamReadTimeoutMs),
    ]);
    // The menu and restored tabs use one in-flight roster per selection.
    // A slower restoration cannot replace a newer menu roster.
    const promise = Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return waitForSidebarRead(read(source.root.target, signal), signal);
      })
      .then((team) => {
        signal.throwIfAborted();
        if (selected() !== source) throw Error('Team unavailable');
        state.receipt = team;
        state.denied = undefined;
        const threads = new Set(team.tasks.map(({ threadId }) => threadId));
        for (const [id, hold] of state.roots) {
          if (threads.has(id)) continue;
          state.roots.delete(id);
          hold.stop.abort();
        }
        reconcileBoard(source, state, true);
        for (const tab of ctx.sidebarRight.openTabs.getSnapshot()) {
          if (
            tab.kind !== tabKind ||
            tab.sessionId !== source.root.target.nativeSessionId
          )
            continue;
          const id = memberThread(tab.contentId, source);
          if (id && !state.openings.has(id) && !state.tabs.has(id))
            state.tabs.set(id, 'read-failed');
        }
        for (const [id, target] of state.tabs) {
          const member = state.roster && memberInTeam(source, state.roster, id);
          if (target === 'read-failed') {
            if (member) remember(source, member);
            else {
              state.tabs.set(id, null);
              publish();
            }
          } else if (target && (!member || !sameMember(member, target.member)))
            forget(target);
        }
        return state.board ?? team;
      })
      .catch((error: unknown) => {
        if (
          !signal.aborted &&
          selected() === source &&
          sessionHistoryDenied(error)
        ) {
          clearBoard(state);
          state.denied = true;
          dock.invalidateTriggerAppearance(source);
          for (const [id, target] of state.tabs) {
            if (target && target !== 'read-failed') forget(target);
            else state.tabs.set(id, null);
          }
          publish();
        }
        throw error;
      })
      .finally(() => {
        if (state.reading?.stop === stop) state.reading = undefined;
      });
    const pending: TeamRead = { promise, stop, readers: 0 };
    state.reading = pending;
    return pending;
  }

  function readTeam(source: EmployeeAccountActiveRoot, caller: AbortSignal) {
    if (caller.aborted || selected() !== source)
      return Promise.reject(Error('Team unavailable'));
    const state = teamFor(source);
    const pending = state.reading ?? beginRead(source, state);
    pending.readers++;
    let attached = true;
    const release = () => {
      if (!attached) return;
      attached = false;
      caller.removeEventListener('abort', release);
      if (--pending.readers === 0 && state.reading === pending) {
        state.reading = undefined;
        pending.stop.abort();
      }
    };
    caller.addEventListener('abort', release, { once: true });
    return waitForSidebarRead(pending.promise, caller).finally(release);
  }

  async function readTeamForOpen(
    source: EmployeeAccountActiveRoot,
    caller: AbortSignal,
  ) {
    if (selected() !== source) {
      const signal = AbortSignal.any([
        caller,
        AbortSignal.timeout(teamReadTimeoutMs),
      ]);
      let off: (() => void) | undefined;
      try {
        await waitForSidebarRead(
          new Promise<void>((resolve, reject) => {
            const inspect = () => {
              const state = dock.getSnapshot();
              if (selected() === source) resolve();
              else if (state.root === source && !state.busy)
                reject(new DOMException('Team unavailable', 'NotAllowedError'));
            };
            off = dock.subscribe(inspect);
            inspect();
          }),
          signal,
        );
      } finally {
        off?.();
      }
    }
    caller.throwIfAborted();
    // A displayed board has no live member lease. Join an authorization
    // already in flight for this root before opening the native history.
    return readTeam(source, caller);
  }

  async function restore(
    source: EmployeeAccountActiveRoot,
    threadId: string,
    tabSignal: AbortSignal,
  ) {
    const state = teamFor(source);
    const { tabs } = state;
    const unchanged = () =>
      !state.stop.signal.aborted &&
      !tabSignal.aborted &&
      selected() === source &&
      (!tabs.has(threadId) || tabs.get(threadId) === 'read-failed');
    if (!unchanged()) return false;
    try {
      await readTeam(source, tabSignal);
    } catch (error) {
      if (!unchanged()) return false;
      const denied = sessionHistoryDenied(error);
      tabs.set(threadId, denied ? null : 'read-failed');
      publish();
      return !denied;
    }
    return false;
  }

  const subscribe = (listener: () => void) => {
    const offSelection = selection.subscribe(listener);
    const offDirectory = port.subscribeDirectory(listener);
    const offDock = dock.subscribe(listener);
    observers.add(listener);
    return () => {
      observers.delete(listener);
      offSelection();
      offDirectory();
      offDock();
    };
  };

  function useTarget(tab: SidebarRightTabInfo['tab'], sessionId: string) {
    return useSyncExternalStore(subscribe, () =>
      resolve(tab.contentId, sessionId),
    );
  }

  function useRestore(
    tab: SidebarRightTabInfo['tab'],
    sessionId: string,
    enabled: boolean,
  ) {
    const { contentId, signal, visible, actions } = tab;
    const source = useSyncExternalStore(subscribe, () =>
      currentRoot(sessionId),
    );
    const available = useSyncExternalStore(
      subscribe,
      () => source !== null && hasTeam(source),
    );
    const generation = useSyncExternalStore(
      subscribe,
      () => source && grantGeneration(source),
    );
    const [revision, setRevision] = useState(0);
    useEffect(() => {
      if (!source || signal.aborted || !visible) return;
      const threadId = memberThread(contentId, source);
      if (!threadId) {
        actions.close();
        return;
      }
      if (!enabled || !available) return;
      const stop = new AbortController();
      const active = AbortSignal.any([signal, stop.signal, source.signal]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      void restore(source, threadId, active).then((retry) => {
        if (retry && !active.aborted)
          timer = setTimeout(
            () => void restore(source, threadId, active),
            teamRetryDelay[0],
          );
      });
      return () => {
        stop.abort();
        clearTimeout(timer);
      };
    }, [
      source,
      contentId,
      signal,
      visible,
      actions,
      enabled,
      available,
      generation,
      revision,
    ]);
    return () => {
      if (source && !available) dock.retry(source);
      setRevision((value) => value + 1);
    };
  }

  function grantFor(source: EmployeeAccountActiveRoot) {
    const existing = grants.get(source);
    if (existing) return existing;
    const grant: ObservedGrant = { retired: new Set(), generation: 0 };
    grants.set(source, grant);
    return grant;
  }

  function grantGeneration(source: EmployeeAccountActiveRoot) {
    return grants.get(source)?.generation ?? 0;
  }

  function withdrawTeam(source: EmployeeAccountActiveRoot) {
    const state = teams.get(source);
    if (!state) return;
    teams.delete(source);
    grantFor(source).generation++;
    state.stop.abort();
    clearBoard(state);
    for (const target of state.tabs.values())
      if (target && target !== 'read-failed') target.stop.abort();
    publish();
  }

  ctx.effect(() => {
    const withdraw = () => {
      const current = currentRoot();
      if (!current) return;
      if (!hasTeam(current)) {
        const state = dock.getSnapshot();
        if (
          state.root !== current ||
          state.historyGrant !== undefined ||
          !state.busy
        )
          withdrawTeam(current);
      } else {
        const state = teams.get(current);
        if (!state) return;
        reconcileBoard(current, state);
        if (
          !state.reading &&
          [...state.stops.values()].some(
            (attempt) =>
              attempt.phase === 'stopping' && attempt.stop.signal.aborted,
          )
        )
          void readTeam(current, current.signal).catch(() => {});
      }
    };
    const offDock = dock.subscribe(() => {
      const { root } = dock.getSnapshot();
      if (!root || root.signal.aborted || lifetime.aborted) return;
      const { historyGrant, busy } = dock.getSnapshot();
      if (!hasTeam(root) && (historyGrant !== undefined || !busy))
        withdrawTeam(root);
    });
    const offDirectory = port.subscribeDirectory(withdraw);
    const offWorkspaces = ctx.workspaces.list.subscribe(withdraw);
    return () => {
      offDock();
      offDirectory();
      offWorkspaces();
    };
  });

  ctx.effect(() =>
    ctx.sidebarRight.openTabs.subscribe(() => {
      const current = currentRoot();
      const state = current && teams.get(current);
      if (!current || !state || (!state.tabs.size && !state.openings.size))
        return;
      const { nativeSessionId, threadId } = current.root.target;
      const remaining = new Set(
        ctx.sidebarRight.openTabs
          .getSnapshot()
          .filter(
            (tab) => tab.sessionId === nativeSessionId && tab.kind === tabKind,
          )
          .map((tab) => tab.contentId),
      );
      for (const [id, opening] of state.openings) {
        if (!remaining.has(resourcePrefix + threadId + '/' + id))
          opening.abort();
      }
      for (const [id, target] of state.tabs) {
        if (remaining.has(resourcePrefix + threadId + '/' + id)) continue;
        state.tabs.delete(id);
        if (target && target !== 'read-failed') target.stop.abort();
        publish();
      }
    }),
  );

  function beginHistory(
    target: ConversationTab,
    id: SessionReference['sessionId'],
  ) {
    const stop = new AbortController();
    try {
      const blocks = ctx.get('conversation')?.blocks;
      if (!blocks) throw Error('Native conversation unavailable');
      const block = { reason: '只读会话' };
      const store = blocks.storeFor(id);
      if (!store.getSnapshot()) blocks.set(id, block);
      // The rc.2 composer fallback must stay blocked for all copies of the tab.
      stop.signal.addEventListener(
        'abort',
        () => {
          if (store.getSnapshot() === block) blocks.set(id, undefined);
        },
        { once: true },
      );
      const route: unknown = port.retainTeamHistory?.(
        target.source.root.target,
        id,
        stop.signal,
      );
      const reference = ctx.sessions.retain(id, {
        source: 'allriceTeamConversation',
        facets: { conversation: true },
        signal: stop.signal,
      });
      stop.signal.addEventListener('abort', () => reference.release(), {
        once: true,
      });
      const history: TeamHistory = { reference, stop, readers: 0 };
      histories.set(target, history);
      if (route instanceof AbortSignal)
        route.addEventListener(
          'abort',
          () => {
            if (stop.signal.aborted) return;
            histories.delete(target);
            stop.abort();
            target.historyGeneration++;
            publish();
          },
          { once: true },
        );
      return history;
    } catch (error) {
      stop.abort();
      throw error;
    }
  }

  function holdHistory(
    target: ConversationTab,
    id: SessionReference['sessionId'],
    signal: AbortSignal,
  ) {
    const history = histories.get(target) ?? beginHistory(target, id);
    history.readers++;
    const release = () => {
      if (--history.readers !== 0) return;
      if (histories.get(target) === history) histories.delete(target);
      history.stop.abort();
    };
    if (signal.aborted) {
      release();
      signal.throwIfAborted();
    }
    signal.addEventListener('abort', release, { once: true });
    return history.reference;
  }

  async function waitForMember(target: ConversationTab, signal: AbortSignal) {
    const { source, member } = target;
    const id = member.nativeSessionId as SessionReference['sessionId'];
    function inspect() {
      signal.throwIfAborted();
      const state = teams.get(source);
      const current =
        state?.roster && memberInTeam(source, state.roster, member.threadId);
      if (
        selected() !== source ||
        state?.tabs.get(member.threadId) !== target ||
        !current ||
        !sameMember(current, member) ||
        (target.root && target.root !== findRoot(member, state)) ||
        ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(id)
      )
        throw new DOMException('Team history withdrawn', 'NotAllowedError');
      return ctx.sessions.list.getSnapshot();
    }
    if (inspect().ids.includes(id)) return true;
    await waitForSidebarRead(ctx.sessions.refresh(), signal);
    const latest = inspect();
    if (latest.ids.includes(id)) return true;
    if (latest.phase === 'ready') return false;

    // A pending native list has yet to publish its first successful pull.
    // Subscribe only until that pull settles or this occurrence is cancelled.
    let off: (() => void) | undefined;
    try {
      const published = new Promise<boolean>((resolve, reject) => {
        const update = () => {
          try {
            const snapshot = inspect();
            if (snapshot.ids.includes(id)) resolve(true);
            else if (snapshot.phase === 'ready') resolve(false);
          } catch (error) {
            reject(error);
          }
        };
        off = ctx.sessions.list.subscribe(update);
        update();
      });
      return await waitForSidebarRead(published, signal);
    } finally {
      off?.();
    }
  }

  async function reopenMember(
    target: ConversationTab,
    signal: AbortSignal,
    recovering: boolean,
  ) {
    const id = target.member.nativeSessionId as SessionReference['sessionId'];
    if (recovering || target.historyGeneration > 0) {
      await readTeam(target.source, signal);
    }
    if (!(await waitForMember(target, signal))) return;
    signal.throwIfAborted();
    return holdHistory(target, id, signal);
  }

  function currentTask(
    source: EmployeeAccountActiveRoot,
    nativeId: string,
    id?: string,
    status: 'queued' | 'running' = 'running',
    allowUncovered = false,
  ) {
    const state = teams.get(source);
    const board = state?.board;
    if (
      !board ||
      selected() !== source ||
      !sameMember(board.lead, source.root.target) ||
      board.lead.nativeSessionId === nativeId
    )
      return;
    return board.tasks.find(
      (task) =>
        task.nativeSessionId === nativeId &&
        task.state === status &&
        task.canCancel === true &&
        (id === undefined || task.id === id) &&
        (task.workspaceId !== board.lead.workspaceId ||
          findRoot(task, state) ||
          (allowUncovered && directoryReader?.canCoverTarget?.(task))),
    );
  }

  function canStop(nativeId: string) {
    const source = selected();
    if (!source) return false;
    for (const attempt of teams.get(source)?.stops.values() ?? []) {
      if (
        attempt.task.nativeSessionId !== nativeId ||
        attempt.phase !== 'stopping' ||
        !attempt.dispatching ||
        attempt.stop.signal.aborted ||
        attempt.turn === undefined ||
        runningSessionTurn(attempt.binding)?.seq !== attempt.turn
      )
        continue;
      const task = currentTask(source, nativeId, attempt.task.id);
      if (task && sameMember(task, attempt.task)) return true;
    }
    return false;
  }

  async function waitForTurnEnd(
    binding: SessionBinding,
    turn: NonNullable<ReturnType<typeof runningSessionTurn>>,
    signal: AbortSignal,
  ) {
    let off: (() => void) | undefined;
    try {
      const settled = new Promise<void>((resolve) => {
        const settle = () => {
          if (
            binding.eventSource
              .getSnapshot()
              .entries.some(
                ({ type, event }) =>
                  type === 'event' &&
                  event.type === 'turn/end' &&
                  event.seq > turn.seq &&
                  event.data.turn === turn.data.turn,
              )
          )
            resolve();
        };
        off = binding.eventSource.subscribe(settle);
        settle();
      });
      await waitForSidebarRead(settled, signal);
    } finally {
      off?.();
    }
  }

  async function waitForRunningTurn(
    binding: SessionBinding,
    expected: number | undefined,
    signal: AbortSignal,
  ) {
    const off: (() => void)[] = [];
    try {
      const proof = new Promise<ReturnType<typeof runningSessionTurn>>(
        (resolve, reject) => {
          let paging = false;
          let requestedBase: number | null | undefined;
          const inspect = () => {
            const turn = latestSessionTurn(binding);
            const current = runningSessionTurn(binding);
            const { openState, removed, hasMore, loadingOlder } =
              binding.session.getSnapshot();
            if (current)
              return resolve(
                expected === undefined || current.seq === expected
                  ? current
                  : undefined,
              );
            if (turn?.type === 'turn/end' || removed) return resolve(undefined);
            if (
              signal.aborted ||
              openState !== 'open' ||
              !hasMore ||
              loadingOlder ||
              paging
            )
              return;
            // A long active turn may start outside the initial native window.
            // Stop paging when the public cursor ceases to make progress.
            const base =
              binding.eventSource
                .getSnapshot()
                .entries.find(({ type }) => type === 'event')?.event.seq ??
              null;
            if (requestedBase === base) return;
            requestedBase = base;
            paging = true;
            void binding.session.loadOlder().then(() => {
              paging = false;
              inspect();
            }, reject);
          };
          off.push(
            binding.eventSource.subscribe(inspect),
            binding.session.subscribe(inspect),
          );
          inspect();
        },
      );
      return await waitForSidebarRead(proof, signal);
    } finally {
      for (const unsubscribe of off) unsubscribe();
    }
  }

  async function cancelTask(source: EmployeeAccountActiveRoot, task: Task) {
    const state = teams.get(source);
    if (
      state &&
      !findRoot(task, state) &&
      directoryReader?.canCoverTarget?.(task)
    ) {
      const scoped = AbortSignal.any([
        source.signal,
        state.stop.signal,
        lifetime,
      ]);
      await directoryReader.coverTarget?.(task, scoped).catch(() => {});
      if (scoped.aborted) return;
    }
    if (task.state === 'running') return stopTask(source, task);
    const loginSessionId = port.loginSessionId;
    const current = currentTask(
      source,
      task.nativeSessionId,
      task.id,
      'queued',
    );
    const prior = state?.stops.get(task.id);
    if (
      !loginSessionId ||
      !state ||
      task.state !== 'queued' ||
      !current ||
      !sameMember(current, task) ||
      (prior && prior.phase !== 'failed')
    )
      return;
    const lead = source.root.target;
    const attempt: TeamStop = {
      task,
      stop: new AbortController(),
      phase: 'stopping',
    };
    state.stops.set(task.id, attempt);
    const member = findRoot(task, state);
    const signal = AbortSignal.any([
      source.signal,
      state.stop.signal,
      lifetime,
      attempt.stop.signal,
      ...(member ? [member.signal] : []),
    ]);
    publish();
    try {
      signal.throwIfAborted();
      await cancelQueuedTeamTask(
        {
          organizationId: lead.organizationId,
          viewerId: lead.personId,
          workspaceId: lead.workspaceId,
          loginSessionId,
        },
        task.id,
        lead.threadId,
        signal,
      );
    } catch {
      if (!signal.aborted) attempt.phase = 'failed';
    } finally {
      // Both outcomes require a fresh roster. A queued task that started
      // during the request needs a new, explicit click to stop its turn.
      try {
        if (state.reading)
          await waitForSidebarRead(state.reading.promise, signal).catch(
            () => {},
          );
        signal.throwIfAborted();
        await readTeam(source, signal);
        if (
          attempt.phase === 'stopping' &&
          state.stops.get(task.id) === attempt
        )
          state.stops.delete(task.id);
      } catch {
        if (!signal.aborted) attempt.phase = 'failed';
      }
      attempt.stop.abort();
      publish();
    }
  }

  async function stopTask(source: EmployeeAccountActiveRoot, task: Task) {
    const state = teams.get(source);
    const current = currentTask(source, task.nativeSessionId, task.id);
    if (!state || !current || !sameMember(task, current)) return;
    const prior = state.stops.get(task.id);
    if (prior && prior.phase !== 'failed') return;
    const key = stopKey(source, task);
    if (dispatchedStops.has(key)) return;
    const id = task.nativeSessionId as SessionReference['sessionId'];
    const knownBinding = ctx.sessions.binding(id);
    const knownTurn = latestSessionTurn(knownBinding);
    if (
      knownTurn?.type === 'turn/end' &&
      knownBinding?.session.getSnapshot().openState === 'open'
    )
      return;
    const expected =
      knownTurn?.type === 'turn/start' ? knownTurn.seq : undefined;
    if (
      prior?.turn !== undefined &&
      expected !== undefined &&
      prior.turn !== expected
    )
      return;
    const root = findRoot(task, state);
    const attempt: TeamStop = {
      task,
      stop: new AbortController(),
      phase: 'stopping',
      turn: prior?.turn,
    };
    state.stops.set(task.id, attempt);
    const owner = AbortSignal.any([
      source.signal,
      state.stop.signal,
      lifetime,
      ...(root ? [root.signal] : []),
    ]);
    const active = AbortSignal.any([owner, attempt.stop.signal]);
    const acquisition = AbortSignal.any([active, AbortSignal.timeout(6000)]);
    const matches = () => {
      const latest = currentTask(source, id, task.id);
      return (
        !active.aborted &&
        latest &&
        sameMember(latest, task) &&
        state.stops.get(task.id) === attempt &&
        findRoot(task, state) === root
      );
    };
    let sent: DispatchedStop | undefined;
    let binding: SessionBinding | undefined;
    let turn: ReturnType<typeof runningSessionTurn>;
    const refresh = () => void readTeam(source, owner).catch(() => {});
    publish();
    try {
      acquisition.throwIfAborted();
      const tab = state.tabs.get(task.threadId);
      const history =
        tab && tab !== 'read-failed' ? histories.get(tab) : undefined;
      let reference: SessionReference;
      let route: unknown;
      if (
        tab &&
        tab !== 'read-failed' &&
        history &&
        !history.stop.signal.aborted &&
        runningSessionTurn(history.reference.binding) !== undefined
      ) {
        route = port.retainTeamHistory?.(source.root.target, id, active);
        reference = holdHistory(tab, id, active);
      } else {
        // Stop owns a short native reference independent of the drawer's
        // presentation state. rc.2 can retain an ordinary session once its
        // authorized identity has appeared in the native catalog.
        if (
          !ctx.sessions.binding(id) &&
          !ctx.sessions.list.getSnapshot().ids.includes(id)
        ) {
          await readTeam(source, acquisition);
          if (!matches()) return;
          await waitForSidebarRead(ctx.sessions.refresh(), acquisition);
          if (!matches() || !ctx.sessions.list.getSnapshot().ids.includes(id))
            return;
        }
        route = port.retainTeamHistory?.(source.root.target, id, active);
        reference = ctx.sessions.retain(id, {
          source: 'allriceTeamStop',
          signal: active,
        });
        active.addEventListener('abort', () => reference.release(), {
          once: true,
        });
      }
      binding = await waitForSidebarRead(reference.ready, acquisition);
      turn = await waitForRunningTurn(
        binding,
        expected ?? prior?.turn,
        acquisition,
      );
      if (!turn || (attempt.turn !== undefined && attempt.turn !== turn.seq))
        return;
      attempt.binding = binding;
      attempt.turn = turn.seq;

      // A roster read that began before the native turn proof is unsuitable.
      // Re-read only the same team, then let the Worker's exact occurrence
      // and turn sequence guard validate the native cancel at dispatch.
      if (state.reading)
        await waitForSidebarRead(state.reading.promise, acquisition).catch(
          () => {},
        );
      acquisition.throwIfAborted();
      if (!matches()) return;
      await readTeam(source, acquisition);
      acquisition.throwIfAborted();
      if (!matches() || runningSessionTurn(binding)?.seq !== turn.seq) return;
      if (route instanceof AbortSignal) route.throwIfAborted();
      if (dispatchedStops.has(key)) return;
      sent = { phase: 'stopping' };
      dispatchedStops.set(key, sent);
      attempt.dispatching = true;
      const result = await waitForSidebarRead(
        binding.session.cancel(),
        acquisition,
      );
      attempt.dispatching = undefined;
      if (!result.ok && result.error.code === 'session/not-found') {
        if (dispatchedStops.get(key) === sent) dispatchedStops.delete(key);
        attempt.phase = 'failed';
        refresh();
      }
    } catch {
      // After dispatch a transport error is an unknown result. Keep the same
      // task and turn pending until the original turn or roster settles.
    } finally {
      attempt.dispatching = undefined;
      if (!sent && attempt.phase === 'stopping') attempt.phase = 'failed';
      if (
        sent &&
        attempt.phase === 'stopping' &&
        binding &&
        turn &&
        !active.aborted
      ) {
        try {
          await waitForTurnEnd(
            binding,
            turn,
            AbortSignal.any([active, AbortSignal.timeout(6000)]),
          );
          attempt.phase = 'finished';
          sent.phase = 'finished';
        } catch {
          // The visible drawer or popover continues reading the original task.
        }
        refresh();
      }
      attempt.binding = undefined;
      attempt.stop.abort();
      if (owner.aborted && state.stops.get(task.id) === attempt)
        state.stops.delete(task.id);
      publish();
    }
  }

  ctx.effect(() =>
    ctx.sidebarRightTabs.register({
      id: tabKind,
      kind: tabKind,
      canOpen: (address) => {
        const target = resolve(address);
        return !!target && target !== 'read-failed';
      },
      // The DSH layout persists this fallback. Keep business data in the
      // live title seat, with the same lifetime as the tab's contents.
      title: () => fallbackTitle,
    }),
  );
  ctx.slots.inject('sidebar.right.pane.tab.title', () =>
    ctx.slots.register(
      { name: 'sidebar.right.pane.tab.title', key: tabKind },
      function DelegationTabTitle({
        useTabInfo,
        sessionId,
      }: PropsRuntime<'sidebar.right.pane.tab.title'>) {
        const { tab } = useTabInfo();
        const target = useTarget(tab, sessionId);
        return target && target !== 'opening' && target !== 'read-failed'
          ? target.label
          : fallbackTitle;
      },
    ),
  );
  ctx.slots.inject('sidebar.right.pane.tab', () =>
    ctx.slots.register(
      {
        name: 'sidebar.right.pane.tab',
        key: tabKind,
        children: {
          'allrice.team.conversation': { kind: 'single', scope: 'session' },
        },
      },
      function DelegationTab({
        useTabInfo,
        sessionId,
        ...slots
      }: PropsRuntime<'sidebar.right.pane.tab'> &
        PropsRenderSlots<'allrice.team.conversation'>) {
        const { tab } = useTabInfo();
        const target = useTarget(tab, sessionId);
        const retryRoster = useRestore(
          tab,
          sessionId,
          target === undefined || target === 'read-failed',
        );
        const member =
          target && target !== 'opening' && target !== 'read-failed'
            ? target
            : undefined;
        const stopTaskInDrawer = useSyncExternalStore(
          subscribe,
          () =>
            member && currentTask(member.source, member.member.nativeSessionId),
        );
        const stopStatus = useSyncExternalStore(subscribe, () =>
          stopTaskInDrawer && member
            ? teamStopStatus(member.source, stopTaskInDrawer)
            : undefined,
        );
        const historyGeneration = useSyncExternalStore(
          subscribe,
          () => member?.historyGeneration,
        );
        const authority = useMemo(
          () =>
            tab.visible && member
              ? AbortSignal.any([
                  tab.signal,
                  member.source.signal,
                  member.stop.signal,
                  lifetime,
                  ...(member.root ? [member.root.signal] : []),
                ])
              : noHistory,
          [
            member,
            tab.signal,
            tab.visible,
            tab.navigation.revision,
            historyGeneration,
          ],
        );
        useEffect(() => {
          if (!member || authority.aborted) return;
          const stop = new AbortController();
          const signal = AbortSignal.any([authority, stop.signal]);
          let timer: ReturnType<typeof setTimeout>;
          async function refresh() {
            if (!member || signal.aborted) return;
            let again = true;
            try {
              const team = await readTeam(member.source, signal);
              again = team.tasks.some(
                (task) =>
                  sameMember(task, member.member) &&
                  !terminalTeamTask(task.state),
              );
            } catch (error) {
              again = !sessionHistoryDenied(error);
            }
            if (again && !signal.aborted) timer = setTimeout(refresh, 2000);
          }
          timer = setTimeout(refresh, 2000);
          return () => {
            stop.abort();
            clearTimeout(timer);
          };
        }, [authority, member]);
        const { history, retry } = useSidebarHistory(
          member,
          authority,
          reopenMember,
          { onDenied: forget, retryDelays: teamRetryDelay },
        );
        return (
          <div className={css.transcript} data-team-conversation="">
            {member && stopTaskInDrawer && stopStatus !== 'finished' && (
              <header className={css.stopToolbar}>
                {stopStatus === 'failed' && (
                  <span role="alert">停止失败，请重试。</span>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  tone="danger"
                  startIcon={<IconStopFillRegular size={14} />}
                  disabled={stopStatus === 'stopping'}
                  onClick={() => void stopTask(member.source, stopTaskInDrawer)}
                >
                  {stopStatus === 'stopping' ? '正在停止…' : '停止生成'}
                </Button>
              </header>
            )}
            {target === null || history?.phase === 'denied' ? (
              <ConversationStatus>{withdrawnText}</ConversationStatus>
            ) : target === 'read-failed' ? (
              <ConversationStatus retry={retryRoster}>
                {unavailableText}
              </ConversationStatus>
            ) : history?.phase === 'recovering' ? (
              <ConversationStatus retry={retry}>
                {unavailableText}
              </ConversationStatus>
            ) : history?.phase === 'open' ? (
              <Conversation
                {...slots}
                reference={history.reference}
                retry={retry}
              />
            ) : (
              <ConversationStatus loading>{loadingText}</ConversationStatus>
            )}
          </div>
        );
      },
    ),
  );
  ctx.slots.inject('allrice.team.conversation', () =>
    ctx.slots.register(
      { name: 'allrice.team.conversation' },
      EmbeddedConversation,
    ),
  );
  ctx.slots.inject('conversation.composer', () =>
    ctx.slots.register(
      {
        name: 'conversation.composer',
        priority: -300,
        select: ({ sessionId }) =>
          sessionId &&
          sessionId !== selection.getSnapshot()?.root.target.nativeSessionId &&
          ctx.sessions.retainInfo(sessionId).getSnapshot().retainedBy
            .allriceTeamConversation
            ? {}
            : null,
      },
      () => (
        <p className={css.readOnly} role="status">
          只读会话
        </p>
      ),
    ),
  );

  return {
    canStop,
    currentTeam: (source: EmployeeAccountActiveRoot) =>
      selected() === source ? teams.get(source)?.board : undefined,
    teamDenied: (source: EmployeeAccountActiveRoot) =>
      teams.get(source)?.denied === true,
    canCancelTask(source: EmployeeAccountActiveRoot, task: Task) {
      if (
        task.state !== 'running' &&
        (task.state !== 'queued' || !port.loginSessionId)
      )
        return false;
      const current = currentTask(
        source,
        task.nativeSessionId,
        task.id,
        task.state,
        true,
      );
      return !!current && sameMember(current, task);
    },
    stopStatus: teamStopStatus,
    cancelTask,
    readTeam,
    readTeamForOpen,
    focusRetainedInline(
      source: EmployeeAccountActiveRoot,
      receipt: Pick<
        Task,
        'id' | 'threadId' | 'workspaceId' | 'employeeInstanceId'
      >,
      authorization: AbortSignal,
    ) {
      const lead = source.root.target;
      const state = teams.get(source);
      const target = state?.tabs.get(receipt.threadId);
      const history =
        target && target !== 'read-failed' ? histories.get(target) : undefined;
      if (
        selected() !== source ||
        ctx.sidebarRight.mounted.getSnapshot() !== lead.nativeSessionId ||
        !target ||
        target === 'read-failed' ||
        target.taskGrant?.id !== receipt.id ||
        target.taskGrant.signal !== authorization ||
        authorization.aborted ||
        target.member.workspaceId !== receipt.workspaceId ||
        target.member.employeeInstanceId !== receipt.employeeInstanceId ||
        !history ||
        history.stop.signal.aborted ||
        history.reference.binding.session.getSnapshot().openState !== 'open'
      )
        return false;
      ctx.sidebarRight.openResource(
        resourcePrefix + lead.threadId + '/' + receipt.threadId,
        { kind: tabKind, preferNewPane: false },
      );
      return true;
    },
    beginInlineOpen(
      source: EmployeeAccountActiveRoot,
      threadId: string,
      caller: AbortSignal,
    ) {
      const lead = source.root.target;
      const sessionId = lead.nativeSessionId as SessionReference['sessionId'];
      const current = () =>
        currentRoot(sessionId) === source &&
        ctx.sidebarRight.mounted.getSnapshot() === sessionId;
      if (!current() || caller.aborted || threadId === lead.threadId) return;
      const state = teamFor(source);
      state.openings.get(threadId)?.abort();
      const stop = new AbortController();
      const signal = AbortSignal.any([
        caller,
        source.signal,
        state.stop.signal,
        lifetime,
        stop.signal,
      ]);
      const address = resourcePrefix + lead.threadId + '/' + threadId;
      function finish(close: boolean) {
        if (state.openings.get(threadId) !== stop) return;
        state.openings.delete(threadId);
        signal.removeEventListener('abort', cancel);
        offSelection();
        offMounted();
        if (close) {
          for (const tab of ctx.sidebarRight.openTabs.getSnapshot()) {
            if (
              tab.sessionId !== sessionId ||
              tab.kind !== tabKind ||
              tab.contentId !== address
            )
              continue;
            state.tabs.set(threadId, null);
            ctx.sidebarRight.closeIn(sessionId, tab.tabId);
          }
        }
        publish();
      }
      const cancel = () => finish(true);
      const abortIfMoved = () => {
        if (!current()) stop.abort();
      };
      const offSelection = selection.subscribe(abortIfMoved);
      const offMounted = ctx.sidebarRight.mounted.subscribe(abortIfMoved);
      state.openings.set(threadId, stop);
      const previous = state.tabs.get(threadId);
      state.tabs.delete(threadId);
      if (previous && previous !== 'read-failed') previous.stop.abort();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        signal.throwIfAborted();
        ctx.sidebarRight.openResource(address, {
          kind: tabKind,
          preferNewPane: false,
        });
        publish();
      } catch (error) {
        stop.abort();
        throw error;
      }
      return {
        signal,
        close: () => stop.abort(),
        commit(task: Task, authorization?: AbortSignal) {
          if (
            signal.aborted ||
            authorization?.aborted ||
            !current() ||
            selected() !== source ||
            task.threadId !== threadId ||
            !state.roster?.some((row) => sameMember(row, lead))
          )
            return false;
          const verified = state.board?.tasks.find(
            (row) => row.id === task.id && sameMember(row, task),
          );
          if (
            !verified ||
            (task.workspaceId === lead.workspaceId &&
              !findRoot(verified, state))
          )
            return false;
          remember(
            source,
            verified,
            authorization && { id: verified.id, signal: authorization },
          );
          finish(false);
          return true;
        },
      };
    },
    subscribe,
    grantGeneration,
    subscribeDirectory: port.subscribeDirectory,
    getDirectory: port.getDirectory,
    observeGrant(source: EmployeeAccountActiveRoot, epoch: string) {
      const grant = grantFor(source);
      const previous = grant.epoch;
      if (epoch === previous || grant.retired.has(epoch)) return;
      grant.epoch = epoch;
      if (previous !== undefined) {
        grant.retired.add(previous);
        withdrawTeam(source);
      }
    },
    releaseForMain(source: EmployeeAccountActiveRoot, nativeSessionId: string) {
      for (const target of teams.get(source)?.tabs.values() ?? []) {
        if (
          target &&
          target !== 'read-failed' &&
          target.member.nativeSessionId === nativeSessionId
        )
          forget(target, false);
      }
    },
    canOpen(member: Member) {
      const current = selected();
      return (
        !!current &&
        !!teams.get(current)?.roster?.some((row) => sameMember(row, member)) &&
        (member.workspaceId !== current.root.target.workspaceId ||
          !!findRoot(member, teams.get(current)) ||
          !!directoryReader?.canCoverTarget?.(member))
      );
    },
    async open(member: Member) {
      const current = selected();
      if (
        !current ||
        ctx.sidebarRight.mounted.getSnapshot() !==
          current.root.target.nativeSessionId
      )
        return;
      const state = teams.get(current);
      const verified = state?.roster?.find((row) => sameMember(row, member));
      if (!verified) return;
      let root = findRoot(verified, state);
      if (verified.workspaceId === current.root.target.workspaceId && !root) {
        if (!state || !directoryReader?.canCoverTarget?.(verified)) return;
        const scoped = AbortSignal.any([
          current.signal,
          state.stop.signal,
          lifetime,
        ]);
        await directoryReader.coverTarget?.(verified, scoped).catch(() => {});
        root = findRoot(verified, state);
        if (
          scoped.aborted ||
          !root ||
          selected() !== current ||
          ctx.sidebarRight.mounted.getSnapshot() !==
            current.root.target.nativeSessionId ||
          !state.roster?.some((row) => sameMember(row, verified))
        )
          return;
      }
      if (root === current.root) {
        const binding = ctx.sessions.binding(
          root.target.nativeSessionId as SessionReference['sessionId'],
        );
        if (binding) ctx.get('conversation')?.input.for(binding.ctx)?.focus();
        return;
      }
      remember(current, verified);
      ctx.sidebarRight.openResource(
        resourcePrefix + current.root.target.threadId + '/' + member.threadId,
        { kind: tabKind, preferNewPane: false },
      );
    },
  };
}

const childTab = 'allrice-subagent-history';
type ChildHistory = {
  source: EmployeeAccountActiveRoot;
  child: SessionReference['sessionId'];
  parent: string;
};

function childTarget(
  contentId: string,
  source: EmployeeAccountActiveRoot,
): ChildHistory | undefined {
  const url = URL.canParse(contentId) ? new URL(contentId) : undefined;
  if (url?.protocol !== 'dsh-resource:' || url.hostname !== childTab) return;
  const parent = url.searchParams.get('parent');
  const encoded = url.pathname.split('/')[2];
  if (!encoded || !parent || url.pathname !== '/session/' + encoded) return;
  try {
    const child = decodeURIComponent(encoded);
    if (child.length > 256 || parent.length > 256) return;
    return { source, child: child as SessionReference['sessionId'], parent };
  } catch {
    return;
  }
}

/** Keep the native child conversation slot and address contract. The visible
 * occurrence owns the replaceable reference, including recovery after EOF. */
export function bindEmployeeChildHistory(
  ctx: Context,
  selection: EmployeeAccountSelection,
) {
  ctx.effect(() =>
    ctx.sidebarRightTabs.register({
      id: childTab,
      kind: childTab,
      title: () => '子智能体',
      canOpen(address) {
        const source = selection.getSnapshot();
        return !!source && Boolean(childTarget(address, source));
      },
    }),
  );
  ctx.slots.inject('allrice.child.conversation', () =>
    ctx.slots.register(
      { name: 'allrice.child.conversation' },
      EmbeddedConversation,
    ),
  );
  const deniedChildren = new WeakMap<EmployeeAccountActiveRoot, Set<string>>();
  const childObservers = new Set<() => void>();
  const keyFor = ({ parent, child }: ChildHistory) => parent + '/' + child;
  const isDenied = (target: ChildHistory) =>
    deniedChildren.get(target.source)?.has(keyFor(target)) === true;
  function denyChild(target: ChildHistory) {
    if (isDenied(target)) return;
    let keys = deniedChildren.get(target.source);
    if (!keys) deniedChildren.set(target.source, (keys = new Set()));
    keys.add(keyFor(target));
    for (const listener of childObservers) listener();
  }
  const subscribeChild = (listener: () => void) => {
    childObservers.add(listener);
    const off = [
      selection.subscribe(listener),
      ctx.sessions.list.subscribe(listener),
      ctx.workspaces.list.subscribe(listener),
    ];
    return () => {
      childObservers.delete(listener);
      for (const stop of off) stop();
    };
  };
  function childAddress(target: ChildHistory) {
    const archived = ctx.workspaces.list.getSnapshot().archivedSessionIds;
    if (isDenied(target) || archived.includes(target.child)) return 'denied';
    const address = ctx.sessions.subagentAddress(target.child);
    if (!address) return;
    if (address.parentSessionId !== target.parent) return 'denied';
    const root = target.source.root.target.nativeSessionId;
    const seen = new Set([target.child]);
    let next = address.parentSessionId;
    while (next !== root) {
      if (seen.has(next) || archived.includes(next)) return 'denied';
      seen.add(next);
      const ancestor = ctx.sessions.subagentAddress(next);
      if (!ancestor) return;
      next = ancestor.parentSessionId;
    }
    return archived.some((id) => id === root) ? 'denied' : address;
  }
  function watchChild(
    target: ChildHistory,
    signal: AbortSignal,
    withdraw: () => void,
  ) {
    const inspect = () => {
      const address = childAddress(target);
      if (
        address === 'denied' ||
        (!address && ctx.sessions.list.getSnapshot().phase === 'ready')
      )
        withdraw();
    };
    const off = subscribeChild(inspect);
    signal.addEventListener('abort', off, { once: true });
    inspect();
  }
  ctx.slots.inject('sidebar.right.pane.tab.title', () =>
    ctx.slots.register(
      { name: 'sidebar.right.pane.tab.title', key: childTab, priority: -200 },
      ({ useTabInfo }: PropsRuntime<'sidebar.right.pane.tab.title'>) => {
        const { tab } = useTabInfo();
        const title = useSyncExternalStore(subscribeChild, () => {
          const source = selection.getSnapshot();
          const target =
            source &&
            !source.signal.aborted &&
            childTarget(tab.contentId, source);
          const address = target && childAddress(target);
          return address && address !== 'denied'
            ? childTaskTitle(tab.contentId, ctx.sessions.list.getSnapshot())
            : '子智能体';
        });
        return <span title={title}>{title}</span>;
      },
    ),
  );
  async function reopenChild(
    target: ChildHistory,
    signal: AbortSignal,
    recovering: boolean,
  ) {
    if (recovering || !ctx.sessions.subagentAddress(target.child))
      await ctx.sessions.refresh();
    signal.throwIfAborted();
    if (selection.getSnapshot() !== target.source)
      throw new DOMException('Selection changed', 'AbortError');
    const address = childAddress(target);
    if (address === 'denied')
      throw new DOMException('Child history withdrawn', 'NotAllowedError');
    if (!address) throw Error('Child catalog unavailable');
    const reference = ctx.sessions.retain(address, {
      source: 'allriceChildHistory',
      facets: { conversation: true },
      signal,
    });
    const release = () => reference.release();
    if (signal.aborted) release();
    else signal.addEventListener('abort', release, { once: true });
    return reference;
  }
  ctx.slots.inject('sidebar.right.pane.tab', () =>
    ctx.slots.register(
      {
        name: 'sidebar.right.pane.tab',
        key: childTab,
        priority: -100,
        children: {
          'allrice.child.conversation': { kind: 'single', scope: 'session' },
        },
      },
      function ChildHistoryTab({
        useTabInfo,
        SessionProvider,
        renderSlot,
      }: PropsRuntime<'sidebar.right.pane.tab'> &
        PropsRenderSlots<'allrice.child.conversation'>) {
        const { tab } = useTabInfo();
        const source = useSyncExternalStore(
          selection.subscribe,
          selection.getSnapshot,
        );
        const target = useMemo(
          () => (source && childTarget(tab.contentId, source)) || undefined,
          [source, tab.contentId],
        );
        const authority = useMemo(
          () =>
            target && tab.visible
              ? AbortSignal.any([target.source.signal, tab.signal])
              : noHistory,
          [target, tab.signal, tab.visible, tab.navigation.revision],
        );
        const denied = useSyncExternalStore(subscribeChild, () =>
          target ? childAddress(target) === 'denied' : false,
        );
        const { history, retry } = useSidebarHistory(
          denied ? undefined : target,
          authority,
          reopenChild,
          { onDenied: denyChild, watchAuthority: watchChild },
        );
        return (
          <div className={css.transcript} data-sidebar-chat="">
            {denied || history?.phase === 'denied' ? (
              <ConversationStatus>{withdrawnText}</ConversationStatus>
            ) : history?.phase === 'recovering' ? (
              <ConversationStatus retry={retry}>
                {unavailableText}
              </ConversationStatus>
            ) : history?.phase === 'open' ? (
              <SessionProvider session={history.reference}>
                {renderSlot('allrice.child.conversation', {})}
              </SessionProvider>
            ) : (
              <ConversationStatus loading>{loadingText}</ConversationStatus>
            )}
          </div>
        );
      },
    ),
  );
}
