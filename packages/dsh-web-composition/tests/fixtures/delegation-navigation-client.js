/* global window */
window.__ModuleLoader__.load({
  id: '@allrice/composition-test-fixture',
  factory: (require) => ({
    inject: [
      'sessions',
      'workspaces',
      'theme',
      'slots',
      'allriceEmployeeAccountSelection',
    ],
    apply(ctx) {
      const { target, workbench, events, directoryListeners, roster } =
        window.__delegationNavigation;
      if (roster) {
        const React = require('react');
        const { Button } = require('@deepseek-ai/dsh-client-ui-primitives');
        const name = 'conversation.session.header.actions';
        ctx.slots.inject(name, () => {
          const subagent = ctx.slots.register(
            { name, id: 'fixture-subagent', order: 10 },
            () =>
              React.createElement(
                Button,
                { size: 'sm', variant: 'ghost' },
                '1 个子智能体',
              ),
          );
          const employee = ctx.slots.register(
            { name, id: 'fixture-employee', order: 20 },
            () =>
              React.createElement(
                Button,
                { size: 'sm', variant: 'ghost' },
                '员工工具',
              ),
          );
          return () => {
            employee();
            subagent();
          };
        });
      }
      const selection = ctx.allriceEmployeeAccountSelection;
      let cold = { sessions: false, workspaces: false };
      const observedWaiters = new Set();

      // Hold the two catalog projections back independently of HTTP select.
      // The Host, native UI and tool card still run in the installed profile.
      function holdCatalog(store, name, hasTarget, hideTarget) {
        const read = store.getSnapshot.bind(store);
        const subscribe = store.subscribe.bind(store);
        const listeners = new Set();
        let original;
        let projected;
        let retained;
        store.getSnapshot = () => {
          const snapshot = read();
          if (!cold[name])
            return retained && !hasTarget(snapshot) ? retained : snapshot;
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
        return {
          listeners,
          hold() {
            const snapshot = read();
            if (!hasTarget(snapshot))
              throw Error('The native catalog is already cold');
            retained = snapshot;
          },
        };
      }
      const sessions = holdCatalog(
        ctx.sessions.list,
        'sessions',
        (snapshot) => snapshot.ids.includes(target.nativeSessionId),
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
        (snapshot) =>
          snapshot.items.some(
            (workspace) =>
              workspace.workspaceId === target.nativeWorkspaceId &&
              workspace.sessionIds.includes(target.nativeSessionId),
          ),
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
          // The test server controls publication. Releasing it republishes
          // the last observed target, even if native focus pruned its cache.
          if (value.sessions && !cold.sessions) sessions.hold();
          if (value.workspaces && !cold.workspaces) workspaces.hold();
          cold = value;
          for (const listener of new Set([
            ...sessions.listeners,
            ...workspaces.listeners,
          ]))
            listener();
        },
        inspect() {
          // Remember the shared navigation callback while pending so we can
          // detect a leak even if only one of its subscriptions remains.
          for (const listener of directoryListeners)
            if (
              sessions.listeners.has(listener) &&
              workspaces.listeners.has(listener)
            )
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
              sessions: count(sessions.listeners),
              workspaces: count(workspaces.listeners),
              directory: count(directoryListeners),
            },
          };
        },
      });
      return off;
    },
  }),
});
