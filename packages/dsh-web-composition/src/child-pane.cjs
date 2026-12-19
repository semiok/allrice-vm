/* global exports, window, URL, URLSearchParams, queueMicrotask */
/**
 * MET-278: native child catalog/body; only navigation, read-only presentation and
 * live title change. The authenticated Host must enforce MET-271 separately.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {typeof import('react')} React
 */
exports.registerChildPane = function registerChildPane(ctx, React) {
  /** @param {import('@deepseek-ai/dsh-subagent/client').SubagentAddress} address */
  const open = (address) => {
    const query = new URLSearchParams({
      parent: address.parentSessionId,
      mode: address.mode,
    });
    const kind =
      typeof window !== 'undefined' && window.__ALLRICE_ACCOUNT_WORKBENCH__
        ? 'allrice-subagent-history'
        : 'subagentchat';
    ctx.sidebarRight.openResource(
      `dsh-resource://${kind}/session/${encodeURIComponent(address.childSessionId)}?${query}`,
      { kind, preferNewPane: false },
    );
  };

  // The activity row body calls the public workspace navigation directly.
  // Route a discovered child through the same live, read-only sidebar owner.
  ctx.inject(['uiWorkspace', 'sessions'], (scope) => {
    const workspace = scope.uiWorkspace;
    const original = Object.getOwnPropertyDescriptor(workspace, 'openSession');
    const enter = workspace.openSession;
    const routed = (/** @type {Parameters<typeof enter>[0]} */ target) => {
      const id = typeof target === 'string' ? target : target.childSessionId;
      const address = scope.sessions.subagentAddress(id);
      if (address) open(address);
      else if (typeof target === 'string') return enter.call(workspace, target);
    };
    Object.defineProperty(workspace, 'openSession', {
      configurable: true,
      writable: true,
      value: routed,
    });
    scope.effect(() => () => {
      if (
        Object.getOwnPropertyDescriptor(workspace, 'openSession')?.value !==
        routed
      )
        return;
      if (original) Object.defineProperty(workspace, 'openSession', original);
      else Reflect.deleteProperty(workspace, 'openSession');
    });
  });

  // Preserve DSH's lineage and activity components, routing their navigation
  // through the same read-only child pane as direct employee links.
  const navigationSlots = /** @type {const} */ ([
    'conversation.session.header.lineage',
    'conversation.session.panel.activity.item.actions',
    'shell.overlay',
  ]);
  for (const name of navigationSlots) {
    ctx.slots.inject(name, () => {
      let active = true;
      let queued = false;
      /** @type {ReturnType<typeof ctx.slots.entries>[number] | undefined} */
      let source;
      /** @type {(() => void) | undefined} */
      let remove;
      const id =
        name === 'shell.overlay'
          ? 'subagent.session-drop'
          : 'allrice-subagent-history-navigation';
      const wrapPriority = -300;
      const reconcile = () => {
        queued = false;
        if (!active) return;
        const native = ctx.slots
          .entries(name)
          .find(
            (entry) =>
              entry.locale === 'subagent' &&
              (name === 'shell.overlay'
                ? entry.options.id === id &&
                  entry.options.priority !== wrapPriority
                : entry.options.id !== id),
          );
        if (native === source) return;
        source = native;
        remove?.();
        remove = undefined;
        if (!native || typeof native.inject !== 'function') return;
        const nativeInject = native.inject;
        const options = {
          name,
          ...native.options,
          id,
          priority: wrapPriority,
          locale: native.locale,
          inject: (/** @type {unknown[]} */ ...args) => {
            const navigation = Reflect.apply(nativeInject, undefined, args);
            if (name === 'shell.overlay') {
              return {
                ...navigation,
                openAside(
                  /** @type {Parameters<typeof ctx.sessions.subagentAddress>[0]} */ id,
                  /** @type {string | undefined} */ paneId,
                ) {
                  const address = ctx.sessions.subagentAddress(id);
                  if (address) return open(address);
                  const summary = ctx.sessions.list.getSnapshot().byId[id];
                  if (
                    summary &&
                    !summary.parentId &&
                    summary.origin !== 'subagent'
                  )
                    navigation.openAside(id, paneId);
                },
              };
            }
            return {
              ...navigation,
              ...('openChild' in navigation && { openChild: open }),
              openChildAside: open,
            };
          },
        };
        // The registry stores heterogeneous entries. Reuse this entry's
        // component with the options from the same slot and locale.
        remove = Reflect.apply(ctx.slots.register, ctx.slots, [
          options,
          native.component,
        ]);
      };
      const schedule = () => {
        if (queued || !active) return;
        queued = true;
        queueMicrotask(reconcile);
      };
      const off = ctx.on('slots/changed', (key) => {
        if (key === name) schedule();
      });
      schedule();
      return () => {
        active = false;
        off();
        remove?.();
      };
    });
  }

  ctx.slots.inject('conversation.composer', () =>
    ctx.slots.register(
      {
        name: 'conversation.composer',
        priority: -200,
        select: (owner) =>
          owner.session?.subagent ? { readOnly: true } : null,
      },
      () =>
        React.createElement(
          'div',
          {
            'data-child-readonly': '',
            role: 'status',
          },
          '只读会话 · 由主员工安排后续工作',
        ),
    ),
  );

  ctx.slots.inject('sidebar.right.pane.tab.title', () =>
    ctx.slots.register(
      {
        name: 'sidebar.right.pane.tab.title',
        key: '@deepseek-ai/dsh-client-ui-subagent',
        priority: -200,
      },
      ({ useTabInfo, useSessions }) => {
        const { tab } = useTabInfo();
        const title = useSessions((snapshot) =>
          exports.childTaskTitle(tab.contentId, snapshot),
        );
        return React.createElement('span', { title }, title);
      },
    ),
  );
};

/**
 * A title is presentation, never an authorization fact. Unavailable or malformed
 * addresses use a human label, not the native internal id fallback.
 * @param {string} address
 * @param {import('@deepseek-ai/dsh-api-session-controller/client').SessionListState} snapshot
 */
exports.childTaskTitle = function childTaskTitle(address, snapshot) {
  try {
    const url = new URL(address);
    if (
      url.protocol !== 'dsh-resource:' ||
      !['subagentchat', 'allrice-subagent-history'].includes(url.hostname)
    )
      return '子智能体';
    const childId =
      /** @type {import('@deepseek-ai/dsh-subagent/client').SubagentAddress['childSessionId']} */ (
        decodeURIComponent(url.pathname.split('/').pop() || '')
      );
    const parentId =
      /** @type {import('@deepseek-ai/dsh-subagent/client').SubagentAddress['parentSessionId']} */ (
        url.searchParams.get('parent') || ''
      );
    const summary = snapshot.byId[childId];
    const catalog =
      snapshot.projectionsBySession[parentId]?.values?.subagentCatalog;
    return (
      summary?.projectionValues?.subagent?.label ||
      catalog?.find((entry) => entry.id === childId)?.label ||
      summary?.title ||
      '子智能体'
    );
  } catch {
    return '子智能体';
  }
};
