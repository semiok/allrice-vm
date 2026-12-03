/* global window */
window.__ModuleLoader__.load({
  id: '@allrice/composition-test-fixture',
  factory: () => ({
    inject: [
      'sessions',
      'workspaces',
      'theme',
      'allriceEmployeeAccountSelection',
    ],
    apply(ctx) {
      const { target, workbench, events, directoryListeners } =
        window.__delegationNavigation;
      const selection = ctx.allriceEmployeeAccountSelection;
      let cold = { sessions: false, workspaces: false };
      const observedWaiters = new Set();

      // Hold the two catalog projections back independently of HTTP select.
      // The Host, native UI and tool card still run in the installed profile.
      function holdCatalog(store, name, hideTarget) {
        const read = store.getSnapshot.bind(store);
        const subscribe = store.subscribe.bind(store);
        const listeners = new Set();
        let original;
        let projected;
        store.getSnapshot = () => {
          const snapshot = read();
          if (!cold[name]) return snapshot;
          if (original !== snapshot) {
            original = snapshot;
            projected = hideTarget(snapshot);
          }
          return projected;
        };
        store.subscribe = (listener) => {
          const off = subscribe(listener);
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
            off();
          };
        };
        return listeners;
      }
      const sessions = holdCatalog(
        ctx.sessions.list,
        'sessions',
        (snapshot) => {
          const byId = { ...snapshot.byId };
          delete byId[target.nativeSessionId];
          return {
            ...snapshot,
            byId,
            ids: snapshot.ids.filter((id) => id !== target.nativeSessionId),
          };
        },
      );
      const workspaces = holdCatalog(
        ctx.workspaces.list,
        'workspaces',
        (snapshot) => ({
          ...snapshot,
          items: snapshot.items.filter(
            (workspace) => workspace.workspaceId !== target.nativeWorkspaceId,
          ),
        }),
      );

      const off = selection.subscribe(() => {
        const selected = selection.getSnapshot();
        if (selected?.root.target.threadId !== target.threadId) return;
        off();
        events.push('committed');
        // Exercise #224 at the earliest actual publication of B's selection.
        void workbench.antCollab(target, undefined, selected.signal).then(
          () => events.push('team:ok'),
          (error) => events.push(String(error)),
        );
      });
      Object.assign(window.__delegationNavigation, {
        setTheme(mode) {
          ctx.theme.setTheme(mode);
        },
        setCold(value) {
          cold = value;
          for (const listener of new Set([...sessions, ...workspaces]))
            listener();
        },
        inspect() {
          // Remember the shared navigation callback while pending so we can
          // detect a leak even if only one of its subscriptions remains.
          for (const listener of directoryListeners)
            if (sessions.has(listener) && workspaces.has(listener))
              observedWaiters.add(listener);
          const count = (listeners) =>
            [...observedWaiters].filter((listener) => listeners.has(listener))
              .length;
          return {
            rootKnown: workbench
              .getDirectory()
              ?.roots.some(
                ({ target: root }) => root.threadId === target.threadId,
              ),
            nativeSession: ctx.sessions.list
              .getSnapshot()
              .ids.includes(target.nativeSessionId),
            nativeWorkspace: ctx.workspaces.list
              .getSnapshot()
              .items.some(
                (row) =>
                  row.workspaceId === target.nativeWorkspaceId &&
                  row.sessionIds.includes(target.nativeSessionId),
              ),
            selected: selection.getSnapshot()?.root.target.threadId ?? null,
            waiters: {
              sessions: count(sessions),
              workspaces: count(workspaces),
              directory: count(directoryListeners),
            },
          };
        },
      });
      return off;
    },
  }),
});
