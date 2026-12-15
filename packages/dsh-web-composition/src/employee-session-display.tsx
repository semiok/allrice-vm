import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import { UuidSchema } from '@allrice/contracts';
import {
  Button,
  ToolFlowStatus,
  UserMessageBubble,
} from '@allrice/ui/workbench';
import { employeeChoice } from '../../../apps/web/app/chatflow/employee-instances';
import type { AccountWorkbenchRoot } from '../../../apps/web/lib/d-entry/account-workbench';
import type { beginAccountViewTiming } from '../../../apps/web/lib/d-entry/account-workbench-timing';
import type {
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';
import type {
  bindEmployeeSessionKeepalive,
  SessionDisplaySnapshot,
} from './employee-session-keepalive';
import css from './employee-session-display.module.css';
import { AssistantMarkdown } from '../../../apps/web/app/chatflow/assistant-markdown';

type ViewState = {
  measure?: ReturnType<typeof beginAccountViewTiming>;
  scrollFromEnd: number;
};
type NativeId = Parameters<Context['sessions']['binding']>[0];

export function SessionDisplayTail({
  snapshot,
  children,
}: {
  snapshot?: SessionDisplaySnapshot;
  children?: React.ReactNode;
}) {
  return (
    <div
      className={`${css.snapshot} ${css.snapshotTail}`}
      data-allrice-session-snapshot=""
      aria-label={snapshot ? '最近消息' : undefined}
    >
      {children}
      {snapshot?.messages.map(({ seq, role, text }) =>
        role === 'user' ? (
          <UserMessageBubble
            key={seq}
            className={css.snapshotBubble}
            data-role={role}
          >
            {text}
          </UserMessageBubble>
        ) : (
          <div key={seq} data-role={role}>
            <AssistantMarkdown text={text} allowRemoteImages={false} />
          </div>
        ),
      )}
    </div>
  );
}

export function PendingSessionHistory({
  title,
  snapshot,
}: {
  title?: string;
  snapshot?: SessionDisplaySnapshot;
}) {
  return (
    <section className={css.historyPanel}>
      {title && <h1 className={css.historyTitle}>{title}</h1>}
      {snapshot ? (
        <div className={css.historyScroll}>
          <SessionDisplayTail snapshot={snapshot} />
        </div>
      ) : (
        <ToolFlowStatus as="div" className={css.historyLoading}>
          载入历史...
        </ToolFlowStatus>
      )}
    </section>
  );
}

export function FirstPromptDisplay({
  phase,
  children,
}: {
  phase: 'checking' | 'accepted' | 'failed';
  children: React.ReactNode;
}) {
  return (
    <div
      data-allrice-first-prompt={phase}
      className={
        phase === 'checking'
          ? `${css.snapshot} ${css.firstPromptCheck}`
          : css.snapshot
      }
    >
      {children}
    </div>
  );
}

export function bindEmployeeSessionDisplay(
  ctx: Context,
  port: EmployeeAccountWorkbenchPort,
  selection: EmployeeAccountSelection,
  cache: ReturnType<typeof bindEmployeeSessionKeepalive>,
  getViewState: () => ViewState,
  reopen: (root: AccountWorkbenchRoot) => void,
) {
  ctx.slots.inject('conversation.input.dock', () =>
    ctx.slots.register(
      { name: 'conversation.input.dock', id: 'allrice-session-display' },
      function SessionDisplay({
        sessionId,
        session,
      }: PropsRuntime<'conversation.input.dock'>) {
        const active = useSyncExternalStore(
          selection.subscribe,
          selection.getSnapshot,
        );
        const root =
          active?.root.target.nativeSessionId === sessionId
            ? active.root
            : undefined;
        const state = session.openState;
        const snapshot = useSyncExternalStore(cache.subscribe, () =>
          root && state !== 'open' ? cache.get(root) : undefined,
        );
        const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
        const scroll = anchor?.closest<HTMLElement>(
          '[data-conversation-scroll]',
        );
        useLayoutEffect(() => {
          const scopeClass = css.snapshotScroll;
          if (!root || !snapshot || !scroll || !scopeClass) return;
          scroll.classList.add(scopeClass);
          scroll.scrollTop = Math.max(
            0,
            scroll.scrollHeight - scroll.clientHeight - snapshot.scrollFromEnd,
          );
          getViewState().measure?.('preview');
          return () => scroll.classList.remove(scopeClass);
        }, [root, snapshot, scroll]);
        useLayoutEffect(() => {
          if (!root || !scroll || state !== 'open') return;
          const view = getViewState();
          const fromEnd = cache.get(root)?.scrollFromEnd;
          const restore = fromEnd
            ? requestAnimationFrame(() => {
                if (selection.getSnapshot()?.root === root) {
                  scroll.scrollTop = Math.max(
                    0,
                    scroll.scrollHeight - scroll.clientHeight - fromEnd,
                  );
                }
              })
            : undefined;
          const onScroll = () => {
            view.scrollFromEnd = Math.max(
              0,
              scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop,
            );
          };
          scroll.addEventListener('scroll', onScroll, { passive: true });
          return () => {
            scroll.removeEventListener('scroll', onScroll);
            if (restore !== undefined) cancelAnimationFrame(restore);
          };
        }, [root, scroll, state]);

        if (!root) return null;
        const failed = state === 'error';
        const flow =
          failed && !snapshot
            ? scroll?.querySelector<HTMLElement>(
                '[data-chat-flow]:not([data-chat-flow] [data-chat-flow])',
              )
            : undefined;
        const notice = failed && (
          <ToolFlowStatus as="div" className={css.openNotice}>
            暂时无法打开会话。
            <Button size="sm" variant="outline" onClick={() => reopen(root)}>
              重试
            </Button>
          </ToolFlowStatus>
        );
        return (
          <>
            <span hidden ref={setAnchor} />
            {scroll &&
              (snapshot || failed) &&
              (flow
                ? createPortal(notice, flow)
                : createPortal(
                    <SessionDisplayTail snapshot={snapshot}>
                      {notice}
                    </SessionDisplayTail>,
                    scroll,
                  ))}
          </>
        );
      },
    ),
  );

  // The rc.2 header has a lineage slot but its ancestor crumb renders the
  // derived cwd basename directly. Adjust those text leaves before paint.
  // The native header keeps its controls, title store, and rename behavior.
  const titleSlot = 'conversation.session.header.actions';
  ctx.slots.inject(titleSlot, () =>
    ctx.slots.register(
      { name: titleSlot, id: 'allrice-session-display-title' },
      function DisplayTitle({ sessionId }: PropsRuntime<typeof titleSlot>) {
        const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
        useLayoutEffect(() => {
          const nav = anchor
            ?.closest('[data-slot="conversation.session.header"]')
            ?.querySelector('nav');
          if (!nav) return;
          const sanitized = new WeakMap<Element, string>();
          const check = () => clean(nav, sessionId, sanitized);
          const observer = new MutationObserver(check);
          observer.observe(nav, {
            subtree: true,
            childList: true,
            characterData: true,
          });
          const off = port.subscribeDirectory(check);
          check();
          return () => {
            observer.disconnect();
            off();
          };
        }, [anchor, sessionId]);
        return <span hidden ref={setAnchor} />;
      },
    ),
  );
  function safeTitle(nativeId: string) {
    const directory = port.getDirectory();
    const root = directory?.roots.find(
      ({ target, signal }) =>
        target.nativeSessionId === nativeId && !signal.aborted,
    );
    if (directory && root) {
      const title = directory.workspace.sessions
        .find(({ id }) => id === root.target.threadId)
        ?.title.trim();
      if (title && !UuidSchema.safeParse(title).success && title !== nativeId)
        return title;
      const employee = employeeChoice(
        directory.workspace,
        root.target.employeeInstanceId,
      );
      const name = employee?.currentVersion.manifest.name;
      if (name && !UuidSchema.safeParse(name).success && name !== nativeId)
        return name;
    }
    return '新建对话';
  }
  function clean(
    nav: Element,
    id: NativeId,
    sanitized: WeakMap<Element, string>,
  ) {
    const ancestry: NativeId[] = [];
    const seen = new Set<NativeId>();
    let cursor: NativeId | undefined = id;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      ancestry.unshift(cursor);
      cursor = ctx.sessions.subagentAddress(cursor)?.parentSessionId;
    }
    const crumbs = Array.from(nav.children);
    for (const [index, crumb] of crumbs.entries()) {
      const nativeId = ancestry.at(index - crumbs.length);
      if (!nativeId) continue;
      const leaves = crumb.childElementCount
        ? Array.from(crumb.children)
        : [crumb];
      for (const leaf of leaves) {
        if (!leaf.matches('span, button') || leaf.childElementCount) continue;
        const label = leaf.textContent?.trim();
        if (
          label &&
          (label === sanitized.get(leaf) ||
            label === nativeId ||
            UuidSchema.safeParse(label).success)
        ) {
          const title = safeTitle(nativeId);
          sanitized.set(leaf, title);
          if (title !== label) leaf.textContent = title;
        } else sanitized.delete(leaf);
      }
    }
  }
}
