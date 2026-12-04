import {
  type ComponentType,
  createContext,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client';
import type {
  ComposerAttachmentsProps,
  ConversationViewsProps,
} from '@deepseek-ai/dsh-client-ui-conversation/client';
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives';
import type { SidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import type {
  PropsRenderFactories,
  PropsRenderSlots,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots';
import type { DEntryDelegationTeam } from '@allrice/contracts';
import {
  findAccountWorkbenchRoot,
  type AccountWorkbenchRoot,
} from '../../../apps/web/lib/d-entry/account-workbench';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';
import type { EmployeeTeamTaskDock } from './employee-ant-collab';
import css from './employee-delegation-team.module.css';

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    allriceTeamConversation: unknown;
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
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
const unavailableText = '暂时无法查看这段会话。';
export const EmployeeDelegationReadOnly = createContext(false);

type Member = DEntryDelegationTeam['lead'];
type ConversationTab = {
  member: Member;
  root: AccountWorkbenchRoot | undefined;
  source: EmployeeAccountActiveRoot;
  label: string;
  stop: AbortController;
};
type SourceTeam = {
  tabs: Map<string, ConversationTab | null>;
  roster?: readonly Member[];
  reading?: Promise<DEntryDelegationTeam>;
};
type TeamHistory = {
  reference: SessionReference;
  stop: AbortController;
  readers: number;
};
type HeldConversation = {
  target: ConversationTab;
  signal: AbortSignal;
  reference: SessionReference;
  unavailable(): void;
};

function ConversationStatus({
  children,
  loading = false,
}: {
  children: string;
  loading?: boolean;
}) {
  return (
    <p className={css.conversationStatus} role="status">
      {loading && <StateDot state="ongoing" />}
      <span>{children}</span>
    </p>
  );
}

function Conversation({
  reference,
  SessionProvider,
  renderSlot,
  unavailable,
}: PropsRenderSlots<'allrice.team.conversation'> & {
  reference: SessionReference;
  unavailable(): void;
}) {
  const session = reference.binding.session;
  const { openState, blank, removed, running } = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.getSnapshot(),
  );
  const failed = removed || openState === 'error';
  useEffect(() => {
    if (failed) unavailable();
  }, [failed, unavailable]);
  if (failed) return <ConversationStatus>{unavailableText}</ConversationStatus>;
  if (openState !== 'open')
    return <ConversationStatus loading>{loadingText}</ConversationStatus>;
  if (blank && !running)
    return <ConversationStatus>这段会话还没有消息。</ConversationStatus>;
  return (
    <EmployeeDelegationReadOnly.Provider value={true}>
      <SessionProvider session={reference}>
        {renderSlot('allrice.team.conversation', {})}
      </SessionProvider>
    </EmployeeDelegationReadOnly.Provider>
  );
}

function ChatView({ renderSlot }: ConversationViewsProps) {
  return renderSlot('conversation.session', { view: 'chat' });
}

function EmbeddedConversation({ renderFactorySlot }: PropsRenderFactories) {
  return renderFactorySlot(
    'conversation.content',
    { variant: 'embedded', phase: 'active', hero: false },
    { slots: { views: ChatView } },
  );
}

export function bindEmployeeDelegationSidebar(
  ctx: Context,
  port: Pick<
    EmployeeAccountWorkbenchPort,
    'getDirectory' | 'subscribeDirectory' | 'principal' | 'retainTeamHistory'
  >,
  selection: EmployeeAccountSelection,
  dock: EmployeeTeamTaskDock,
  isTeamSession: (threadId: string) => boolean,
  lifetime: AbortSignal,
  read: NonNullable<EmployeeAccountWorkbenchPort['readDelegationTeam']>,
) {
  const teams = new WeakMap<EmployeeAccountActiveRoot, SourceTeam>();
  const histories = new WeakMap<ConversationTab, TeamHistory>();
  const attachments = 'conversation.input.attachments';
  const attachmentEntry = () =>
    ctx.slots
      .entries(attachments)
      .find(
        (entry) =>
          (entry.options.priority ?? 0) === 0 &&
          typeof entry.component === 'function' &&
          entry.locale === 'conversation' &&
          !entry.store &&
          !entry.inject &&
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
        const NativeAttachments =
          entry.component as ComponentType<ComposerAttachmentsProps>;
        return <NativeAttachments {...props} />;
      },
    ),
  );

  const observers = new Set<() => void>();
  const publish = () => observers.forEach((listener) => listener());

  function forget(target: ConversationTab) {
    const tabs = teams.get(target.source)?.tabs;
    if (tabs?.get(target.member.threadId) === target) {
      tabs.set(target.member.threadId, null);
      target.stop.abort();
      publish();
    }
  }

  const findRoot = (member: Member) => {
    const root = findAccountWorkbenchRoot(
      port.principal,
      port.getDirectory(),
      member,
    );
    return root?.target.nativeSessionId === member.nativeSessionId
      ? root
      : undefined;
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
      (state.granted || isTeamSession(current.root.target.threadId))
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
    if (!hasTeam(current)) {
      const state = dock.getSnapshot();
      return state.root !== current || state.busy ? undefined : null;
    }
    const target = teams.get(current)?.tabs.get(threadId);
    if (target?.root && target.root !== findRoot(target.member)) return null;
    return target;
  }

  function teamFor(source: EmployeeAccountActiveRoot) {
    const existing = teams.get(source);
    if (existing) return existing;
    const team: SourceTeam = { tabs: new Map() };
    teams.set(source, team);
    return team;
  }

  function remember(source: EmployeeAccountActiveRoot, member: Member) {
    const { tabs } = teamFor(source);
    const root = findRoot(member);
    const existing = tabs.get(member.threadId);
    if (existing && existing.root === root) return;
    if (existing) forget(existing);
    if (member.workspaceId === source.root.target.workspaceId && !root) {
      tabs.set(member.threadId, null);
    } else {
      const labels = new Set([...tabs.values()].map((tab) => tab?.label));
      let label = member.employeeName;
      for (let index = 2; labels.has(label); index++)
        label = member.employeeName + ' · ' + index;
      tabs.set(member.threadId, {
        member,
        root,
        source,
        label,
        stop: new AbortController(),
      });
    }
    publish();
  }

  function sameMember(row: Member, member: Omit<Member, 'employeeName'>) {
    return (
      row.threadId === member.threadId &&
      row.nativeSessionId === member.nativeSessionId &&
      row.workspaceId === member.workspaceId &&
      row.employeeInstanceId === member.employeeInstanceId
    );
  }

  function readTeam(source: EmployeeAccountActiveRoot) {
    const state = teamFor(source);
    if (state.reading) return state.reading;
    const signal = AbortSignal.any([source.signal, lifetime]);
    // The menu and restored tabs use one in-flight roster per selection.
    // A slower restoration cannot replace a newer menu roster.
    const pending = read(source.root.target, signal)
      .then((team) => {
        signal.throwIfAborted();
        if (selected() !== source) throw Error('Team unavailable');
        state.roster = [team.lead, ...team.tasks];
        for (const target of state.tabs.values()) {
          if (
            target &&
            !state.roster.some((row) => sameMember(row, target.member))
          )
            forget(target);
        }
        return team;
      })
      .finally(() => {
        state.reading = undefined;
      });
    state.reading = pending;
    return pending;
  }

  async function restore(
    source: EmployeeAccountActiveRoot,
    threadId: string,
    tabSignal: AbortSignal,
  ) {
    const { tabs } = teamFor(source);
    if (tabs.has(threadId) || tabSignal.aborted) return;
    // rc.2 keeps the address in the source session's layout. The address is
    // a lookup hint. Read the team again to establish the new Host selection's
    // history scope before retaining any member or displaying their name.
    const team = await readTeam(source).catch(() => undefined);
    if (tabSignal.aborted || selected() !== source || tabs.has(threadId))
      return;
    const members = team ? [team.lead, ...team.tasks] : [];
    const parent = source.root.target;
    const ownsTeam = members.some((member) => sameMember(member, parent));
    const member =
      ownsTeam &&
      members.find(
        (row) =>
          row.threadId === threadId &&
          row.nativeSessionId !== parent.nativeSessionId,
      );
    if (member) remember(source, member);
    else {
      tabs.set(threadId, null);
      publish();
    }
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
    const { contentId, signal, visible, actions } = tab;
    const source = useSyncExternalStore(subscribe, () => {
      const current = currentRoot(sessionId);
      // A tab from a different source is invalid even without a team grant.
      return current && (!memberThread(contentId, current) || hasTeam(current))
        ? current
        : null;
    });
    const target = useSyncExternalStore(subscribe, () =>
      resolve(contentId, sessionId),
    );
    useEffect(() => {
      if (!source || !visible || signal.aborted) return;
      const threadId = memberThread(contentId, source);
      if (!threadId) actions.close();
      else if (target === undefined) void restore(source, threadId, signal);
    }, [source, contentId, signal, visible, actions, target]);
    return target;
  }

  ctx.effect(() =>
    ctx.sidebarRight.openTabs.subscribe(() => {
      const current = currentRoot();
      const state = current && teams.get(current);
      if (!current || !state?.tabs.size) return;
      const { nativeSessionId, threadId } = current.root.target;
      const remaining = new Set(
        ctx.sidebarRight.openTabs
          .getSnapshot()
          .filter(
            (tab) => tab.sessionId === nativeSessionId && tab.kind === tabKind,
          )
          .map((tab) => tab.contentId),
      );
      for (const [id, target] of state.tabs) {
        if (remaining.has(resourcePrefix + threadId + '/' + id)) continue;
        state.tabs.delete(id);
        target?.stop.abort();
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
      port.retainTeamHistory?.(target.source.root.target, id, stop.signal);
      const reference = ctx.sessions.retain(id, {
        source: 'allriceTeamConversation',
        signal: stop.signal,
      });
      stop.signal.addEventListener('abort', () => reference.release(), {
        once: true,
      });
      const history: TeamHistory = { reference, stop, readers: 0 };
      histories.set(target, history);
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
    signal.addEventListener(
      'abort',
      () => {
        if (--history.readers !== 0) return;
        histories.delete(target);
        history.stop.abort();
      },
      { once: true },
    );
    return history.reference;
  }

  ctx.effect(() =>
    ctx.sidebarRightTabs.register({
      id: tabKind,
      kind: tabKind,
      keepMounted: true,
      canOpen: (address) => !!resolve(address),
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
        if (target === undefined) return loadingText;
        return target?.label ?? fallbackTitle;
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
        const id = target?.member.nativeSessionId as
          SessionReference['sessionId'] | undefined;
        const known = useSyncExternalStore(
          (listener) => ctx.sessions.list.subscribe(listener),
          () =>
            id !== undefined &&
            ctx.sessions.list.getSnapshot().ids.includes(id),
        );
        const [held, setHeld] = useState<HeldConversation | null>(null);
        useEffect(() => {
          if (!target || !id) return;
          const stop = new AbortController();
          const signal = AbortSignal.any([
            stop.signal,
            tab.signal,
            target.stop.signal,
            target.source.signal,
            ...(target.root ? [target.root.signal] : []),
            lifetime,
          ]);
          if (signal.aborted) return;
          if (known) {
            try {
              const reference = holdHistory(target, id, signal);
              setHeld({
                target,
                signal,
                reference,
                unavailable() {
                  forget(target);
                  stop.abort();
                },
              });
            } catch {
              forget(target);
              stop.abort();
            }
          } else {
            void ctx.sessions
              .refresh()
              .then(() => {
                // The first refresh can join an older request that started
                // before the delegated session was published.
                if (
                  !signal.aborted &&
                  !ctx.sessions.list.getSnapshot().ids.includes(id)
                )
                  return ctx.sessions.refresh();
              })
              .then(() => {
                if (
                  !signal.aborted &&
                  !ctx.sessions.list.getSnapshot().ids.includes(id)
                )
                  forget(target);
              })
              .catch(() => {
                if (!signal.aborted) forget(target);
              });
          }
          return () => stop.abort();
        }, [target, id, known, tab.signal, tab.navigation.revision]);

        return (
          <div className={css.transcript} data-team-conversation="">
            {target === null ? (
              <ConversationStatus>{unavailableText}</ConversationStatus>
            ) : held && held.target === target && !held.signal.aborted ? (
              <Conversation
                {...slots}
                reference={held.reference}
                unavailable={held.unavailable}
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
    readTeam,
    releaseForMain(source: EmployeeAccountActiveRoot, nativeSessionId: string) {
      for (const target of teams.get(source)?.tabs.values() ?? []) {
        if (target?.member.nativeSessionId === nativeSessionId) forget(target);
      }
    },
    canOpen(member: Member) {
      const current = selected();
      return (
        !!current &&
        !!teams.get(current)?.roster?.some((row) => sameMember(row, member)) &&
        (member.workspaceId !== current.root.target.workspaceId ||
          !!findRoot(member))
      );
    },
    open(member: Member) {
      const current = selected();
      if (
        !current ||
        ctx.sidebarRight.mounted.getSnapshot() !==
          current.root.target.nativeSessionId
      )
        return;
      const verified = teams
        .get(current)
        ?.roster?.find((row) => sameMember(row, member));
      if (!verified) return;
      const root = findRoot(verified);
      if (verified.workspaceId === current.root.target.workspaceId && !root)
        return;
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
