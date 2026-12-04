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
    | 'getDirectory'
    | 'subscribeDirectory'
    | 'principal'
    | 'readDelegationTeam'
    | 'retainTeamHistory'
  >,
  selection: EmployeeAccountSelection,
  dock: EmployeeTeamTaskDock,
  isTeamSession: (threadId: string) => boolean,
  lifetime: AbortSignal,
) {
  const opened = new WeakMap<
    EmployeeAccountActiveRoot,
    Map<string, ConversationTab | null>
  >();
  const restoring = new WeakMap<
    EmployeeAccountActiveRoot,
    Promise<DEntryDelegationTeam>
  >();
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
    const tabs = opened.get(target.source);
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
    const target = opened.get(current)?.get(threadId);
    if (target?.root && target.root !== findRoot(target.member)) return null;
    return target;
  }

  function tabsFor(source: EmployeeAccountActiveRoot) {
    const existing = opened.get(source);
    if (existing) return existing;
    const tabs = new Map<string, ConversationTab | null>();
    opened.set(source, tabs);
    return tabs;
  }

  function remember(source: EmployeeAccountActiveRoot, member: Member) {
    const tabs = tabsFor(source);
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

  function readForRestore(source: EmployeeAccountActiveRoot) {
    const existing = restoring.get(source);
    if (existing) return existing;
    const pending = port
      .readDelegationTeam?.(
        source.root.target,
        AbortSignal.any([source.signal, lifetime]),
      )
      ?.finally(() => restoring.delete(source));
    if (pending) restoring.set(source, pending);
    return pending;
  }

  async function restore(
    source: EmployeeAccountActiveRoot,
    threadId: string,
    tabSignal: AbortSignal,
  ) {
    const tabs = tabsFor(source);
    if (tabs.has(threadId) || tabSignal.aborted) return;
    // rc.2 keeps the address in the source session's layout. The address is
    // a lookup hint. Read the team again to establish the new Host selection's
    // history scope before retaining any member or displaying their name.
    const team = await readForRestore(source)?.catch(() => undefined);
    if (tabSignal.aborted || selected() !== source || tabs.has(threadId))
      return;
    const members = team ? [team.lead, ...team.tasks] : [];
    const parent = source.root.target;
    const ownsTeam = members.some(
      (member) =>
        member.threadId === parent.threadId &&
        member.nativeSessionId === parent.nativeSessionId &&
        member.workspaceId === parent.workspaceId &&
        member.employeeInstanceId === parent.employeeInstanceId,
    );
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
    const source = useSyncExternalStore(subscribe, () => selected(sessionId));
    const { contentId, signal, visible, actions } = tab;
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
          const closed = () => forget(target);
          tab.signal.addEventListener('abort', closed, { once: true });
          if (known) {
            try {
              const blocks = ctx.get('conversation')?.blocks;
              if (!blocks) throw Error('Native conversation unavailable');
              const block = { reason: '只读会话' };
              const blockStore = blocks.storeFor(id);
              if (!blockStore.getSnapshot()) blocks.set(id, block);
              // The rc.2 composer takeover keeps its fallback mounted.
              // Block that fallback before it attaches a file drop handler.
              signal.addEventListener(
                'abort',
                () => {
                  if (blockStore.getSnapshot() === block)
                    blocks.set(id, undefined);
                },
                { once: true },
              );
              port.retainTeamHistory?.(target.source.root.target, id, signal);
              const reference = ctx.sessions.retain(id, {
                source: 'allriceTeamConversation',
                signal,
              });
              signal.addEventListener('abort', () => reference.release(), {
                once: true,
              });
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
          return () => {
            tab.signal.removeEventListener('abort', closed);
            stop.abort();
          };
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
    releaseForMain(source: EmployeeAccountActiveRoot, nativeSessionId: string) {
      for (const target of opened.get(source)?.values() ?? []) {
        if (target?.member.nativeSessionId === nativeSessionId) forget(target);
      }
    },
    update(source: EmployeeAccountActiveRoot, team: DEntryDelegationTeam) {
      const current = opened.get(source);
      if (!current) return;
      const members = new Map(
        [team.lead, ...team.tasks].map((member) => [member.threadId, member]),
      );
      for (const target of current.values()) {
        if (!target) continue;
        const member = members.get(target.member.threadId);
        if (
          !member ||
          member.nativeSessionId !== target.member.nativeSessionId ||
          member.workspaceId !== target.member.workspaceId ||
          member.employeeInstanceId !== target.member.employeeInstanceId
        )
          forget(target);
      }
    },
    canOpen(member: Member) {
      const current = selected();
      return (
        !!current &&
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
      const root = findRoot(member);
      if (member.workspaceId === current.root.target.workspaceId && !root)
        return;
      if (root === current.root) {
        const binding = ctx.sessions.binding(
          root.target.nativeSessionId as SessionReference['sessionId'],
        );
        if (binding) ctx.get('conversation')?.input.for(binding.ctx)?.focus();
        return;
      }
      remember(current, member);
      ctx.sidebarRight.openResource(
        resourcePrefix + current.root.target.threadId + '/' + member.threadId,
        { kind: tabKind, preferNewPane: false },
      );
    },
  };
}
