import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client';
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives';
import type { ConversationViewsProps } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {
  PropsRenderFactories,
  PropsRenderSlots,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots';
import type { DEntrySelectionInput } from '@allrice/contracts';
import { employeeChoice } from '../../../apps/web/app/chatflow/employee-instances';
import {
  findAccountWorkbenchRoot,
  type AccountWorkbenchRoot,
} from '../../../apps/web/lib/d-entry/account-workbench';
import type {
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';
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

type AuthorizedTab = {
  root: AccountWorkbenchRoot;
  signal: AbortSignal;
};

function Conversation({
  reference,
  SessionProvider,
  renderSlot,
}: PropsRenderSlots<'allrice.team.conversation'> & {
  reference: SessionReference;
}) {
  const session = reference.binding.session;
  const { openState } = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.getSnapshot(),
  );
  if (openState === 'error') return <p role="status">暂时无法读取这段会话。</p>;
  if (openState !== 'open')
    return (
      <p role="status">
        <StateDot state="ongoing" /> 正在读取会话
      </p>
    );
  return (
    <SessionProvider session={reference}>
      {renderSlot('allrice.team.conversation', {})}
    </SessionProvider>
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
    'getDirectory' | 'subscribeDirectory' | 'principal'
  >,
  selection: EmployeeAccountSelection,
  lifetime: AbortSignal,
) {
  const findRoot = (target: DEntrySelectionInput) =>
    findAccountWorkbenchRoot(port.principal, port.getDirectory(), target);
  const selected = () => {
    const current = selection.getSnapshot();
    return !lifetime.aborted && current && !current.signal.aborted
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
    const target = port
      .getDirectory()
      ?.roots.find((entry) => entry.target.threadId === threadId)?.target;
    return target && findRoot(target);
  }

  const subscribe = (listener: () => void) => {
    const offSelection = selection.subscribe(listener);
    const offDirectory = port.subscribeDirectory(listener);
    return () => {
      offSelection();
      offDirectory();
    };
  };

  ctx.effect(() =>
    ctx.sidebarRightTabs.register({
      id: tabKind,
      kind: tabKind,
      canOpen: (address) => !!resolve(address),
      title(address) {
        const target = resolve(address)?.target;
        const workspace = port.getDirectory()?.workspace;
        return (
          (target && workspace
            ? employeeChoice(workspace, target.employeeInstanceId)
                ?.currentVersion.manifest.name
            : undefined) ?? '协作会话'
        );
      },
    }),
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
        const root = useSyncExternalStore(subscribe, () =>
          resolve(tab.contentId),
        );
        const [held, setHeld] = useState<
          (AuthorizedTab & { reference: SessionReference }) | null
        >(null);
        const [failed, setFailed] = useState(false);
        useEffect(() => {
          const current = selected();
          if (!root || !current) return;
          const stop = new AbortController();
          const signal = AbortSignal.any([
            stop.signal,
            tab.signal,
            root.signal,
            current.signal,
            lifetime,
          ]);
          if (signal.aborted) return;
          try {
            const reference = ctx.sessions.retain(
              root.target.nativeSessionId as SessionReference['sessionId'],
              {
                source: 'allriceTeamConversation',
                signal,
              },
            );
            signal.addEventListener('abort', () => reference.release(), {
              once: true,
            });
            setHeld({ root, signal, reference });
            setFailed(false);
          } catch {
            setFailed(true);
          }
          return () => stop.abort();
        }, [root, tab.signal]);

        if (!root || failed) return <p role="status">暂时无法查看这段会话。</p>;
        return (
          <div className={css.transcript} data-team-conversation="">
            {held?.root === root && !held.signal.aborted && (
              <Conversation {...slots} reference={held.reference} />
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
          sessionId !== selected()?.root.target.nativeSessionId &&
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
    canOpen: (target: DEntrySelectionInput) => !!findRoot(target),
    open(target: DEntrySelectionInput) {
      const current = selected();
      const root = findRoot(target);
      if (!current || !root) return;
      if (root === current.root) {
        const binding = ctx.sessions.binding(
          root.target.nativeSessionId as SessionReference['sessionId'],
        );
        if (binding) ctx.get('conversation')?.input.for(binding.ctx)?.focus();
        return;
      }
      ctx.sidebarRight.openResource(
        resourcePrefix +
          current.root.target.threadId +
          '/' +
          root.target.threadId,
        { kind: tabKind, preferNewPane: false },
      );
    },
  };
}
