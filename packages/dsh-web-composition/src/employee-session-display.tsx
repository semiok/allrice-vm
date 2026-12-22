import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import {
  IconCloseOutlineRegular,
  IconWarningTriangleOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { dEntryNewSessionTitle, UuidSchema } from '@allrice/contracts';
import { Button, StatusNotice, ToolFlowStatus } from '@allrice/ui/workbench';
import { employeeChoice } from '../../../apps/web/app/chatflow/employee-instances';
import type { AccountWorkbenchRoot } from '../../../apps/web/lib/d-entry/account-workbench';
import type {
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';
import {
  noProgressStopText,
  useNoProgressStop,
} from './employee-sidebar-history';
import css from './employee-session-display.module.css';

type NativeId = Parameters<Context['sessions']['binding']>[0];

function NoProgressNotice() {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return (
    <StatusNotice
      tone="warning"
      className={css.stopNotice}
      data-allrice-no-progress-stop=""
    >
      <IconWarningTriangleOutlineRegular size={16} aria-hidden />
      <span>{noProgressStopText}</span>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        aria-label="关闭停止提示"
        onClick={() => setDismissed(true)}
      >
        <IconCloseOutlineRegular size={16} aria-hidden />
      </Button>
    </StatusNotice>
  );
}

export function FirstPromptDisplay({
  phase,
  children,
}: {
  phase: 'checking' | 'accepted' | 'failed' | 'rejected';
  children: React.ReactNode;
}) {
  return (
    <div data-allrice-first-prompt={phase} className={css.firstPrompt}>
      {children}
    </div>
  );
}

export function bindEmployeeSessionDisplay(
  ctx: Context,
  port: EmployeeAccountWorkbenchPort,
  selection: EmployeeAccountSelection,
  reopen: (root: AccountWorkbenchRoot) => void,
) {
  // The rc.2 right sidebar logs every rejection of its independently owned
  // opening reference. Releasing that reference on navigation is expected.
  ctx.effect(() => {
    const previous = console.error;
    const report = (...args: unknown[]) => {
      const [message, reason] = args;
      const released =
        args.length === 2 &&
        message === 'Sidebar Session opening failed:' &&
        reason instanceof Error &&
        /^Session reference "([^"]+)" is released$/.exec(reason.message)?.[1];
      if (
        released &&
        ctx.uiSession.adapter.current.getSnapshot().key !== released
      )
        return;
      previous.apply(console, args);
    };
    console.error = report;
    return () => {
      if (console.error === report) console.error = previous;
    };
  }, 'allrice: sidebar opening diagnostics');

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
        const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
        const noProgressStop = useNoProgressStop(
          root && ctx.sessions.binding(sessionId),
        );
        if (!root) return null;
        const scroll = anchor?.closest('[data-conversation-scroll]');
        const flow = scroll?.querySelector(
          '[data-chat-flow]:not([data-chat-flow] [data-chat-flow])',
        );
        const failed = session.openState === 'error';
        return (
          <>
            <span hidden ref={setAnchor} />
            {!failed && noProgressStop !== undefined && (
              <NoProgressNotice key={sessionId + ':' + noProgressStop} />
            )}
            {failed &&
              flow &&
              createPortal(
                <ToolFlowStatus as="div" className={css.openNotice}>
                  暂时无法打开会话
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => reopen(root)}
                  >
                    重试
                  </Button>
                </ToolFlowStatus>,
                flow,
              )}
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
      function DisplayTitle({
        sessionId,
        useSession,
      }: PropsRuntime<typeof titleSlot>) {
        const opening = useSession(
          (session) => session.openState === 'loading' && !session.blank,
        );
        const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
        useLayoutEffect(() => {
          const conversation = anchor?.closest(
            '[data-slot="main.conversation"]',
          );
          const className = css.historyOpening;
          if (!opening || !conversation || !className) return;
          conversation.classList.add(className);
          return () => conversation.classList.remove(className);
        }, [anchor, opening]);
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
  function safeTitle(nativeId: string, blank: boolean) {
    const directory = port.getDirectory();
    const root = directory?.roots.find(
      ({ target, signal }) =>
        target.nativeSessionId === nativeId && !signal.aborted,
    );
    if (directory && root) {
      const title = directory.workspace.sessions
        .find(({ id }) => id === root.target.threadId)
        ?.title.trim();
      if (
        title &&
        (!blank || title !== dEntryNewSessionTitle) &&
        !UuidSchema.safeParse(title).success &&
        title !== nativeId
      )
        return title;
      const employee = employeeChoice(
        directory.workspace,
        root.target.employeeInstanceId,
      );
      const name = employee?.currentVersion.manifest.name;
      if (name && !UuidSchema.safeParse(name).success && name !== nativeId)
        return name;
    }
    return '会话';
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
      const blank =
        ctx.sessions.list.getSnapshot().byId[nativeId]?.blank === true;
      const leaves = crumb.childElementCount
        ? Array.from(crumb.children)
        : [crumb];
      for (const leaf of leaves) {
        if (!leaf.matches('span, button') || leaf.childElementCount) continue;
        const label = leaf.textContent?.trim();
        if (
          label &&
          ((blank && label === dEntryNewSessionTitle) ||
            label === sanitized.get(leaf) ||
            label === nativeId ||
            UuidSchema.safeParse(label).success)
        ) {
          const title = safeTitle(nativeId, blank);
          sanitized.set(leaf, title);
          if (title !== label) leaf.textContent = title;
        } else sanitized.delete(leaf);
      }
    }
  }
}
