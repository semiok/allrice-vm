/* global window */
window.__ModuleLoader__.load({
  id: '@allrice/composition-test-fixture',
  factory: (require) => ({
    inject: [
      'sessions',
      'workspaces',
      'uiWorkspace',
      'sidebarRight',
      'theme',
      'slots',
      'allriceEmployeeAccountSelection',
      'allriceWorkbenchQueries',
    ],
    apply(ctx) {
      const { target, workbench, events, directoryListeners, roster } =
        window.__delegationNavigation;
      const selection = ctx.allriceEmployeeAccountSelection;
      if (window.__delegationNavigation.trackHeader) {
        const React = require('react');
        const { Button } = require('@deepseek-ai/dsh-client-ui-primitives');
        const name = 'conversation.session.header.utilities';
        // The fixture omits the independent business panels. Put native
        // buttons at the same order as the production panel contribution.
        ctx.slots.inject(name, () =>
          ctx.slots.register(
            { name, id: 'fixture-panel-entries', order: 20 },
            () =>
              ['交付成果', '企业资料'].map((label) =>
                React.createElement(
                  Button,
                  {
                    key: label,
                    'aria-label': label,
                    size: 'sm',
                    variant: 'ghost',
                  },
                  label,
                ),
              ),
          ),
        );
      }
      let cold = { sessions: false, workspaces: false };
      const observedWaiters = new Set();
      let sidebarSession;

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
        if (roster) return;
        const selected = selection.getSnapshot();
        if (selected?.root.target.threadId !== target.threadId) return;
        off();
        events.push('committed');
        // Exercise #224 at the earliest actual publication of B's selection.
        void workbench.readTeamAccess(target, selected.signal).then(
          () => events.push('team:ok'),
          (error) => events.push(String(error)),
        );
      });
      Object.assign(window.__delegationNavigation, {
        setWorkspaceAccess(allowed) {
          const { document } = ctx.allriceWorkbenchQueries;
          const { workspaceId } = workbench.getDirectory().workspace;
          const scope = { workspaceId };
          if (allowed) document.clearDenied(scope);
          else document.denyScope('workspace', scope);
        },
        attachments() {
          return ctx.slots
            .entries('conversation.input.attachments')
            .map((entry) => ({
              name:
                typeof entry.component === 'function'
                  ? entry.component.name
                  : '',
              registrant: entry.registrant,
              locale: entry.locale,
              options: entry.options,
            }));
        },
        retained(id) {
          return ctx.sessions.retainInfo(id).getSnapshot().referenceCount;
        },
        isSessionOpen(id) {
          return (
            ctx.sessions.binding(id)?.session.getSnapshot().openState === 'open'
          );
        },
        duplicateColleagueTab() {
          const tab = ctx.sidebarRight.active();
          if (tab?.kind !== 'allrice-team-conversation')
            throw Error('No colleague tab to duplicate');
          ctx.sidebarRight.openResource(tab.contentId, {
            kind: tab.kind,
            revealIfOpened: false,
            preferNewPane: false,
          });
          return tab.id;
        },
        failNextPromotion() {
          const workspace = ctx.uiWorkspace;
          const open = workspace.openSession;
          workspace.openSession = function (id) {
            if (id === target.nativeSessionId) {
              workspace.openSession = open;
              throw Error('Test native open failure');
            }
            return open.call(workspace, id);
          };
        },
        captureSidebarSession() {
          sidebarSession = ctx.sessions.binding(
            target.nativeSessionId,
          )?.session;
          if (!sidebarSession) throw Error('Missing retained sidebar session');
        },
        replacedSidebarSession() {
          const current = ctx.sessions.binding(target.nativeSessionId)?.session;
          return !!current && current !== sidebarSession;
        },
        refreshNativeCatalog: () => ctx.sessions.refresh(),
        refreshDirectory() {
          workbench.sidebar.management.onSessionChanged();
        },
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
