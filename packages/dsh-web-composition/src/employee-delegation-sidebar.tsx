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

function LoadingConversation() {
  return (
    <p role="status">
      <StateDot state="ongoing" /> 正在读取会话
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
  const { openState } = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.getSnapshot(),
  );
  useEffect(() => {
    if (openState === 'error') unavailable();
  }, [openState, unavailable]);
  if (openState === 'error') return <p role="status">暂时无法读取这段会话。</p>;
  if (openState !== 'open') return <LoadingConversation />;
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
) {
  const opened = new WeakMap<
    EmployeeAccountActiveRoot,
    Map<string, ConversationTab>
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
      tabs.delete(target.member.threadId);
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
  const selected = () => {
    const current = selection.getSnapshot();
    const state = dock.getSnapshot();
    return !lifetime.aborted &&
      current &&
      !current.signal.aborted &&
      state.root === current &&
      (state.granted || isTeamSession(current.root.target.threadId))
      ? current
      : null;
  };

  function resolve(address: string) {
    if (!address.startsWith(resourcePrefix)) return;
    const [owner, threadId, extra] = address
      .slice(resourcePrefix.length)
      .split('/');
    const current = selected();
    if (
      !current ||
      owner !== current.root.target.threadId ||
      !threadId ||
      threadId === owner ||
      extra !== undefined
    )
      return;
    const target = opened.get(current)?.get(threadId);
    if (!target || (target.root && target.root !== findRoot(target.member)))
      return;
    return target;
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

  ctx.effect(() =>
    ctx.sidebarRightTabs.register({
      id: tabKind,
      kind: tabKind,
      keepMounted: true,
      canOpen: (address) => !!resolve(address),
      // The DSH layout persists this fallback. Keep business data in the
      // live title seat, with the same lifetime as the tab's contents.
      title: () => '协作会话',
    }),
  );
  ctx.slots.inject('sidebar.right.pane.tab.title', () =>
    ctx.slots.register(
      { name: 'sidebar.right.pane.tab.title', key: tabKind },
      function DelegationTabTitle({
        useTabInfo,
      }: PropsRuntime<'sidebar.right.pane.tab.title'>) {
        const { tab } = useTabInfo();
        return useSyncExternalStore(
          subscribe,
          () => resolve(tab.contentId)?.label ?? '协作会话',
        );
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
        ...slots
      }: PropsRuntime<'sidebar.right.pane.tab'> &
        PropsRenderSlots<'allrice.team.conversation'>) {
        const { tab } = useTabInfo();
        const target = useSyncExternalStore(subscribe, () =>
          resolve(tab.contentId),
        );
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

        if (!target) return <p role="status">暂时无法查看这段会话。</p>;
        return (
          <div className={css.transcript} data-team-conversation="">
            {held?.target === target && !held.signal.aborted ? (
              <Conversation
                {...slots}
                reference={held.reference}
                unavailable={held.unavailable}
              />
            ) : (
              <LoadingConversation />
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
        if (target.member.nativeSessionId === nativeSessionId) forget(target);
      }
    },
    update(source: EmployeeAccountActiveRoot, team: DEntryDelegationTeam) {
      const current = opened.get(source);
      if (!current) return;
      const members = new Map(
        [team.lead, ...team.tasks].map((member) => [member.threadId, member]),
      );
      for (const target of current.values()) {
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
      const tabs = opened.get(current) ?? new Map<string, ConversationTab>();
      opened.set(current, tabs);
      const existing = tabs.get(member.threadId);
      if (!existing || existing.root !== root) {
        if (existing) forget(existing);
        const label = member.employeeName;
        const labels = new Set([...tabs.values()].map((tab) => tab.label));
        let unique = label;
        for (let index = 2; labels.has(unique); index++)
          unique = label + ' · ' + index;
        tabs.set(member.threadId, {
          member,
          root,
          source: current,
          label: unique,
          stop: new AbortController(),
        });
        publish();
      }
      ctx.sidebarRight.openResource(
        resourcePrefix + current.root.target.threadId + '/' + member.threadId,
        { kind: tabKind, preferNewPane: false },
      );
    },
  };
}
