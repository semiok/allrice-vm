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
        <ConversationScrollToBottomPortal
          store={scrollStore}
          anchorClassName={mobileCss.scrollToBottomAnchor!}
          iconClassName={mobileCss.scrollToBottomIcon!}
        />
      </>
    );
  };
}

const SCROLL_TO_BOTTOM_SHOW_PX = 80;
const SCROLL_TO_BOTTOM_HIDE_PX = 40;
const SCROLL_TO_BOTTOM_GAP_PX = 12;
const SCROLL_TO_BOTTOM_SIZE_PX = 36;
const nativeTailAction =
  'button[aria-label="回到底部"],button[aria-label="Back to bottom"]';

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
    if (
      visualHeight > 0 &&
      (layoutHeight - visualHeight > 1 || vv.offsetTop > 0)
    ) {
      root.dataset.arViewportShrunk = '';
      root.style.setProperty('--ar-viewport-top', `${vv.offsetTop}px`);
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
    '[data-conversation-content][data-content-phase="active"]',
  );
  for (const content of candidates) {
    if (content.offsetHeight <= 0 || content.getClientRects().length === 0) {
      continue;
    }
    const scroller = content.querySelector<HTMLElement>(
      ':scope > [data-conversation-scroll]',
    );
    const seat = content.querySelector<HTMLElement>('[data-composer-seat]');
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
    visible: false,
    top: 0,
    left: 0,
    ownerId: null,
  };
  const listeners = new Set<() => void>();
  const owners: string[] = [];
  let currentContent: HTMLElement | null = null;
  let currentScroller: HTMLElement | null = null;
  let currentSeat: HTMLElement | null = null;

  const publish = (next: ScrollToBottomSnapshot) => {
    if (
      next.visible === snapshot.visible &&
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
      if (snapshot.ownerId !== owners[0]) {
        publish({ ...snapshot, ownerId: owners[0] ?? null });
      }
      return () => {
        const index = owners.indexOf(id);
        if (index >= 0) owners.splice(index, 1);
        const nextOwner = owners[0] ?? null;
        if (snapshot.ownerId !== nextOwner) {
          publish({ ...snapshot, ownerId: nextOwner });
        }
      };
    },
    scrollToBottom() {
      // Activate the mounted DSH action. It owns pending follow, history
      // cancellation and followTail, including subsequent streamed rows.
      findActiveConversation()
        ?.scroller.querySelector<HTMLButtonElement>(nativeTailAction)
        ?.click();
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

    let visible = false;
    let rafId: number | undefined;
    let resizeObserver: ResizeObserver | undefined;

    const hideButton = () => {
      visible = false;
      publish({ ...snapshot, visible: false });
    };

    const update = () => {
      rafId = undefined;
      const active = findActiveConversation();
      if (!active) {
        if (currentScroller) {
          currentScroller.removeEventListener('scroll', scheduleUpdate);
        }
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
        if (currentScroller) {
          currentScroller.removeEventListener('scroll', scheduleUpdate);
        }
        resizeObserver?.disconnect();
        currentContent = active.content;
        currentScroller = active.scroller;
        currentSeat = active.seat;
        // Reset hysteresis when switching to a different conversation scroller.
        visible = false;
        currentScroller.addEventListener('scroll', scheduleUpdate, {
          passive: true,
        });
        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(scheduleUpdate);
          resizeObserver.observe(currentContent);
          resizeObserver.observe(currentScroller);
          resizeObserver.observe(currentSeat);
        }
      }

      const distanceFromBottom =
        currentScroller.scrollHeight -
        currentScroller.scrollTop -
        currentScroller.clientHeight;
      if (visible) {
        if (distanceFromBottom <= SCROLL_TO_BOTTOM_HIDE_PX) visible = false;
      } else if (distanceFromBottom > SCROLL_TO_BOTTOM_SHOW_PX) {
        visible = true;
      }

      if (!visible || !currentScroller.querySelector(nativeTailAction)) {
        publish({ ...snapshot, visible: false });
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

      if (scrollRect.width <= 0 || top < scrollRect.top + 8) {
        publish({ ...snapshot, visible: false });
        return;
      }

      publish({
        ...snapshot,
        visible: true,
        top,
        left: centerX,
      });
    };

    const scheduleUpdate = () => {
      if (rafId !== undefined) return;
      rafId = window.requestAnimationFrame(update);
    };

    const anchorClass = mobileCss.scrollToBottomAnchor!;
    const mutationObserver = new MutationObserver((records) => {
      for (const record of records) {
        const target = record.target;
        if (
          target instanceof Element &&
          (target.classList.contains(anchorClass) ||
            target.closest(`.${anchorClass}`) !== null)
        ) {
          continue;
        }
        scheduleUpdate();
        return;
      }
    });
    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-content-phase', 'hidden', 'style', 'class'],
    });

    window.addEventListener('resize', scheduleUpdate);
    window.visualViewport?.addEventListener('resize', scheduleUpdate);
    window.visualViewport?.addEventListener('scroll', scheduleUpdate);
    scheduleUpdate();

    return () => {
      if (rafId !== undefined) window.cancelAnimationFrame(rafId);
      mutationObserver.disconnect();
      resizeObserver?.disconnect();
      currentScroller?.removeEventListener('scroll', scheduleUpdate);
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
