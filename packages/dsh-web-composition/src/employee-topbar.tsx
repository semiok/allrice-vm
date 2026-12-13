import { createPortal } from 'react-dom';
import {
  Button,
  IconChevronLeftOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { Context } from '@deepseek-ai/cordis';
import {
  useSyncExternalStore,
  type ComponentType,
  type ReactElement,
} from 'react';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { ExpandButtonProps } from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import type {
  HostObservable,
  PropsRuntime,
  StoredEntry,
  StoreHandle,
} from '@deepseek-ai/dsh-client-ui-slots';
import {
  EmployeePanelsHeader,
  type EmployeePanelsBinding,
} from './employee-panels';
import {
  ConversationScrollToBottomPortal,
  type ScrollToBottomSnapshot,
  type ScrollToBottomStore,
} from './employee-scroll-to-bottom';
import css from './employee-panels.module.css';
import mobileCss from './employee-mobile-shell.module.css';

// StoredEntry deliberately erases its store's generic types. Recover only the
// public component's contract while retaining the identical native handle.
type CornerState = Parameters<Parameters<ExpandButtonProps['useStore']>[0]>[0];
type CornerStore = StoreHandle<
  CornerState,
  {
    [K in keyof ExpandButtonProps['actions']]: (
      draft: CornerState,
      ...args: Parameters<ExpandButtonProps['actions'][K]>
    ) => void;
  }
>;

type CornerInjected = {
  hooks: {
    shortcuts: HostObservable<
      Parameters<Parameters<ExpandButtonProps['useShortcuts']>[0]>[0]
    >;
  };
};

type PanelsBindingSource = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => EmployeePanelsBinding | undefined;
};

const emptyBindingSource: PanelsBindingSource = {
  subscribe: () => () => undefined,
  getSnapshot: () => undefined,
};

function BlankCornerEntries({
  ctx,
  props,
  native,
  panels,
}: {
  ctx: Context;
  props: ExpandButtonProps;
  native: ReactElement;
  panels: PanelsBindingSource;
}) {
  const sessionBlank = props.useSession(
    (value) =>
      value === undefined ||
      (value.blank && !value.running && !value.promptAttempted),
  );
  const conversationBlank = props.useConversation(
    (value) => value === undefined || value.activeTargets.size === 0,
  );
  const binding = useSyncExternalStore(
    panels.subscribe,
    panels.getSnapshot,
    panels.getSnapshot,
  );
  const blank = sessionBlank && conversationBlank;
  if (!blank || !binding) return native;
  return (
    <div className={css.blankCorner}>
      <EmployeePanelsHeader
        {...(props as unknown as PropsRuntime<'conversation.session.header.actions'>)}
        ctx={ctx}
        binding={binding}
      />
      {native}
    </div>
  );
}

// The public layout controller exposes panelInfo, not the frame's layoutInfo.
// Follow the same session store selector as the native ExpandButton.
function MobileConversationReturn({
  ctx,
  sessionId,
  useStore,
}: Pick<ExpandButtonProps, 'sessionId' | 'useStore'> & { ctx: Context }) {
  const expanded = useStore(
    (state) => state.bySession[sessionId]?.layout.expanded ?? false,
  );
  const { mounted } = ctx.sidebarRight;
  const current = useSyncExternalStore(mounted.subscribe, mounted.getSnapshot);
  if (!expanded || current !== sessionId) return null;
  return createPortal(
    <Button
      type="button"
      size="sm"
      variant="ghost"
      className={mobileCss.conversationReturn}
      onClick={() => {
        if (
          mounted.getSnapshot() !== sessionId ||
          !ctx.sidebarRight.isExpanded()
        )
          return;
        ctx.sidebarRight.toggleExpanded();
        // Wait for the native expand button to remount. Don't open the keyboard.
        requestAnimationFrame(() => {
          if (
            mounted.getSnapshot() !== sessionId ||
            ctx.sidebarRight.isExpanded()
          )
            return;
          const controls = document.querySelectorAll<HTMLElement>(
            '[data-conversation-header-corner] [data-sidebar-right-expand]',
          );
          Array.from(controls)
            .find((el) => el.getClientRects().length)
            ?.focus({ preventScroll: true });
        });
      }}
    >
      <IconChevronLeftOutlineRegular size={16} />
      返回对话
    </Button>,
    document.body,
  );
}

/** Keep the shipped button, store and shortcuts; Start is a native page open. */
export function nativeStartCorner(
  ctx: Context,
  Native: ComponentType<ExpandButtonProps>,
  panels: PanelsBindingSource = emptyBindingSource,
  scrollStore?: ScrollToBottomStore,
) {
  return function StartCorner(props: ExpandButtonProps) {
    const native = (
      <Native
        {...props}
        actions={{
          ...props.actions,
          setExpanded(sessionId, expanded) {
            if (!expanded)
              return props.actions.setExpanded(sessionId, expanded);
            if (ctx.sidebarRight.mounted.getSnapshot() === sessionId)
              ctx.sidebarRight.openTab('guide');
          },
        }}
      />
    );
    if (
      typeof props.useSession !== 'function' ||
      typeof props.useConversation !== 'function'
    )
      return native;
    const corner = (
      <BlankCornerEntries
        ctx={ctx}
        props={props}
        native={native}
        panels={panels}
      />
    );
    if (!scrollStore) return corner;
    return (
      <>
        {corner}
        {typeof document !== 'undefined' && (
          <MobileConversationReturn
            ctx={ctx}
            sessionId={props.sessionId}
            useStore={props.useStore}
          />
        )}
        <ConversationScrollToBottomPortal
          store={scrollStore}
          anchorClassName={mobileCss.scrollToBottomAnchor!}
          iconClassName={mobileCss.scrollToBottomIcon!}
        />
      </>
    );
  };
}

const SCROLL_TO_BOTTOM_GAP_PX = 12;
const SCROLL_TO_BOTTOM_SIZE_PX = 36;
const mainConversation =
  '[data-phase] > [data-conversation-content]:not([data-sidebar-right-panel] *, [data-conversation-content] *)';
const outerFlow = '[data-chat-flow]:not([data-chat-flow] [data-chat-flow])';
const nativeTailAction = `div:has(> div > ${outerFlow}) + div > button[type="button"][aria-label]:only-child`;

function bindMobileViewportSync(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }
  const root = document.documentElement;
  const vv = window.visualViewport;
  if (!root || !vv) return () => {};

  let rafId: number | undefined;
  let settleTimer: number | undefined;

  const applyViewport = () => {
    rafId = undefined;
    const scale =
      typeof vv.scale === 'number' && Number.isFinite(vv.scale) ? vv.scale : 1;
    if (Math.abs(scale - 1) > 0.02) {
      delete root.dataset.arViewportShrunk;
      root.style.removeProperty('--ar-viewport-height');
      root.style.removeProperty('--ar-viewport-top');
      return;
    }
    const visualHeight = vv.height;
    const layoutHeight = window.innerHeight;
    const offset = Math.max(
      0,
      Math.min(vv.offsetTop, layoutHeight - visualHeight),
    );
    if (visualHeight > 0 && (layoutHeight - visualHeight > 1 || offset > 0)) {
      root.dataset.arViewportShrunk = '';
      root.style.setProperty('--ar-viewport-top', `${offset}px`);
      root.style.setProperty('--ar-viewport-height', `${visualHeight}px`);
    } else {
      delete root.dataset.arViewportShrunk;
      root.style.removeProperty('--ar-viewport-height');
      root.style.removeProperty('--ar-viewport-top');
    }
    if (vv.offsetTop > 0 || window.scrollY > 0) {
      window.scrollTo(0, 0);
    }
  };

  const scheduleSync = () => {
    if (rafId !== undefined) return;
    rafId = window.requestAnimationFrame(applyViewport);
  };

  const onFocusTransition = () => {
    scheduleSync();
    if (settleTimer !== undefined) window.clearTimeout(settleTimer);
    settleTimer = window.setTimeout(() => {
      settleTimer = undefined;
      applyViewport();
    }, 120);
  };

  vv.addEventListener('resize', scheduleSync);
  vv.addEventListener('scroll', scheduleSync);
  window.addEventListener('resize', scheduleSync);
  document.addEventListener('focusin', onFocusTransition);
  document.addEventListener('focusout', onFocusTransition);
  applyViewport();

  return () => {
    if (rafId !== undefined) window.cancelAnimationFrame(rafId);
    if (settleTimer !== undefined) window.clearTimeout(settleTimer);
    vv.removeEventListener('resize', scheduleSync);
    vv.removeEventListener('scroll', scheduleSync);
    window.removeEventListener('resize', scheduleSync);
    document.removeEventListener('focusin', onFocusTransition);
    document.removeEventListener('focusout', onFocusTransition);
    delete root.dataset.arViewportShrunk;
    root.style.removeProperty('--ar-viewport-height');
    root.style.removeProperty('--ar-viewport-top');
  };
}

function findActiveConversation(): {
  content: HTMLElement;
  scroller: HTMLElement;
  seat: HTMLElement;
} | null {
  const candidates = document.querySelectorAll<HTMLElement>(
    `${mainConversation}[data-content-phase="active"]`,
  );
  for (const content of candidates) {
    if (content.offsetHeight <= 0 || content.getClientRects().length === 0) {
      continue;
    }
    const scroller = content.querySelector<HTMLElement>(
      ':scope > [data-conversation-scroll]',
    );
    const seat = scroller?.querySelector<HTMLElement>(
      ':scope > [data-composer-seat]',
    );
    if (scroller && seat && scroller.offsetHeight > 0) {
      return { content, scroller, seat };
    }
  }
  return null;
}

function createScrollToBottomController(): {
  store: ScrollToBottomStore;
  start(): () => void;
} {
  let snapshot: ScrollToBottomSnapshot = {
    action: null,
    top: 0,
    left: 0,
    ownerId: null,
  };
  const listeners = new Set<() => void>();
  const owners: string[] = [];
  let refreshOwner: (() => void) | undefined;
  let currentContent: HTMLElement | null = null;
  let currentScroller: HTMLElement | null = null;
  let currentSeat: HTMLElement | null = null;

  const publish = (next: ScrollToBottomSnapshot) => {
    if (
      next.action === snapshot.action &&
      next.top === snapshot.top &&
      next.left === snapshot.left &&
      next.ownerId === snapshot.ownerId
    ) {
      return;
    }
    snapshot = next;
    for (const listener of listeners) listener();
  };

  const store: ScrollToBottomStore = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    claimOwner(id) {
      owners.push(id);
      refreshOwner?.();
      if (snapshot.ownerId !== owners[0]) {
        publish({ ...snapshot, ownerId: owners[0] ?? null });
      }
      return () => {
        const index = owners.indexOf(id);
        if (index >= 0) owners.splice(index, 1);
        refreshOwner?.();
        const nextOwner = owners[0] ?? null;
        if (snapshot.ownerId !== nextOwner) {
          publish({ ...snapshot, ownerId: nextOwner });
        }
      };
    },
    scrollToBottom() {
      // Activate the mounted DSH action. It owns pending follow, history
      // cancellation and followTail, including subsequent streamed rows.
      const { action } = snapshot;
      if (
        action &&
        findActiveConversation()?.scroller.querySelector(nativeTailAction) ===
          action
      )
        action.click();
    },
  };

  const start = (): (() => void) => {
    if (
      typeof window === 'undefined' ||
      typeof document === 'undefined' ||
      !document.body ||
      typeof MutationObserver === 'undefined'
    ) {
      return () => {};
    }

    let rafId: number | undefined;
    let resizeObserver: ResizeObserver | undefined;

    const hideButton = () => {
      publish({ ...snapshot, action: null });
    };

    const update = () => {
      rafId = undefined;
      const active = findActiveConversation();
      if (!active) {
        resizeObserver?.disconnect();
        currentContent = null;
        currentScroller = null;
        currentSeat = null;
        hideButton();
        return;
      }

      if (
        active.content !== currentContent ||
        active.scroller !== currentScroller ||
        active.seat !== currentSeat
      ) {
        resizeObserver?.disconnect();
        currentContent = active.content;
        currentScroller = active.scroller;
        currentSeat = active.seat;
        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(scheduleUpdate);
          resizeObserver.observe(currentContent);
          resizeObserver.observe(currentScroller);
          resizeObserver.observe(currentSeat);
        }
      }

      const action =
        currentScroller.querySelector<HTMLButtonElement>(nativeTailAction);
      if (!action) {
        hideButton();
        return;
      }

      const scrollRect = currentScroller.getBoundingClientRect();
      const seatRect = currentSeat.getBoundingClientRect();
      const queueDock =
        currentContent.querySelector<HTMLElement>('[data-queue-dock]');
      const dockRect = queueDock?.getBoundingClientRect();
      const anchorTop =
        dockRect && dockRect.height > 0
          ? Math.min(seatRect.top, dockRect.top)
          : seatRect.top;
      const top = Math.round(
        anchorTop - SCROLL_TO_BOTTOM_GAP_PX - SCROLL_TO_BOTTOM_SIZE_PX,
      );
      const centerX = Math.round(scrollRect.left + scrollRect.width / 2);

      if (
        scrollRect.width <= 0 ||
        seatRect.width <= 0 ||
        top < scrollRect.top + 8
      ) {
        hideButton();
        return;
      }

      publish({
        ...snapshot,
        action,
        top,
        left: centerX,
      });
    };

    const scheduleUpdate = () => {
      if (rafId !== undefined) return;
      rafId = window.requestAnimationFrame(update);
    };

    // Watch the conversation shell, not streamed rows or the document.
    // rc.2 places its tail action in the slot immediately after the flow root.
    const mutationObserver = new MutationObserver(() => bindConversations());
    const bindConversations = () => {
      mutationObserver.disconnect();
      for (const content of document.querySelectorAll(mainConversation)) {
        if (content.parentElement)
          mutationObserver.observe(content.parentElement, { childList: true });
        mutationObserver.observe(content, {
          attributes: true,
          attributeFilter: ['data-content-phase', 'data-conversation-session'],
          childList: true,
        });
        const scroller = content.querySelector(
          ':scope > [data-conversation-scroll]',
        );
        if (!scroller) continue;
        mutationObserver.observe(scroller, { childList: true });
        // The renderer keeps the conversation.view outlet inside viewArea
        // even while another tab has replaced ChatView. Stay on that path
        // through remounts, without observing streamed rows or the composer.
        const start =
          scroller.querySelector(outerFlow)?.parentElement ??
          scroller.querySelector('[data-slot="conversation.view"]') ??
          scroller.querySelector(':scope > [data-slot="conversation.session"]');
        for (
          let node = start;
          node && node !== scroller;
          node = node.parentElement
        )
          mutationObserver.observe(node, { childList: true });
      }
      // Hand the native action to the portal before paint. Deferring this to
      // resize's next frame briefly exposes a different click target.
      if (rafId !== undefined) window.cancelAnimationFrame(rafId);
      update();
    };
    refreshOwner = bindConversations;
    bindConversations();

    window.addEventListener('resize', scheduleUpdate);
    window.visualViewport?.addEventListener('resize', scheduleUpdate);
    window.visualViewport?.addEventListener('scroll', scheduleUpdate);

    return () => {
      if (rafId !== undefined) window.cancelAnimationFrame(rafId);
      mutationObserver.disconnect();
      resizeObserver?.disconnect();
      refreshOwner = undefined;
      currentContent = null;
      currentScroller = null;
      currentSeat = null;
      window.removeEventListener('resize', scheduleUpdate);
      window.visualViewport?.removeEventListener('resize', scheduleUpdate);
      window.visualViewport?.removeEventListener('scroll', scheduleUpdate);
      hideButton();
    };
  };

  return { store, start };
}

export function apply(ctx: Context) {
  const scrollController = createScrollToBottomController();
  ctx.effect(() => {
    if (typeof document === 'undefined') return () => {};
    const root = document.documentElement;
    const body = document.body;
    const shell = mobileCss.workbenchShell!;
    root?.classList?.add(shell);
    body?.classList?.add(shell);
    const stopViewport = bindMobileViewportSync();
    const stopScrollToBottom = scrollController.start();
    return () => {
      stopScrollToBottom();
      stopViewport();
      root?.classList?.remove(shell);
      body?.classList?.remove(shell);
    };
  });
  ctx.inject(['slots', 'sidebarRight'], (scope) => {
    let currentPanels: EmployeePanelsBinding | undefined;
    const listeners = new Set<() => void>();
    const notifyPanels = () => {
      for (const listener of listeners) listener();
    };
    const panels: PanelsBindingSource = {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getSnapshot: () => currentPanels,
    };
    scope.inject(['allriceEmployeePanels'], (panelScope) => {
      currentPanels = panelScope.allriceEmployeePanels;
      notifyPanels();
      panelScope.effect(() => () => {
        if (currentPanels === panelScope.allriceEmployeePanels) {
          currentPanels = undefined;
          notifyPanels();
        }
      });
    });

    const name = 'conversation.session.header.corner';
    scope.slots.inject(name, () => {
      let active = true;
      let queued = false;
      let source: StoredEntry | undefined;
      let replacement: StoredEntry | undefined;
      let remove: (() => void) | undefined;
      const reconcile = () => {
        queued = false;
        if (!active) return;
        const native = scope.slots
          .entries(name)
          .find((entry) => entry !== replacement);
        if (native === source) return;
        source = native;
        remove?.();
        remove = undefined;
        replacement = undefined;
        if (!native) return;
        if (!native.store || native.locale !== 'sidebarRight' || !native.inject)
          throw Error('Native sidebar corner contract changed');
        const Native = native.component as ComponentType<ExpandButtonProps>;
        const StartCorner = nativeStartCorner(
          scope,
          Native,
          panels,
          scrollController.store,
        );
        remove = scope.slots.register(
          {
            ...native.options,
            name,
            priority: -100,
            store: native.store as CornerStore,
            locale: native.locale,
            inject: native.inject as () => CornerInjected,
          },
          StartCorner,
        );
        replacement = scope.slots.entriesOfSlot(name)[0];
      };
      const schedule = () => {
        if (queued || !active) return;
        queued = true;
        queueMicrotask(reconcile);
      };
      const off = scope.on('slots/changed', (key) => {
        if (key === name) schedule();
      });
      schedule();
      return () => {
        active = false;
        off();
        remove?.();
      };
    });
  });
}
