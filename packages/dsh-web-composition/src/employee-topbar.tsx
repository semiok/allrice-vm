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
    return (
      <BlankCornerEntries
        ctx={ctx}
        props={props}
        native={native}
        panels={panels}
      />
    );
  };
}

export function apply(ctx: Context) {
  ctx.effect(() => {
    if (typeof document === 'undefined') return () => {};
    const root = document.documentElement;
    const body = document.body;
    const shell = mobileCss.workbenchShell!;
    root?.classList?.add(shell);
    body?.classList?.add(shell);
    return () => {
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
        const StartCorner = nativeStartCorner(scope, Native, panels);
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
