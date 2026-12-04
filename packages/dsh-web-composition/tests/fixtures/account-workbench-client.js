/* global document, window, performance */
window.__ModuleLoader__.load({
  id: '@allrice/composition-test-fixture',
  factory: (require) => ({
    inject: [
      'slots',
      'layout',
      'theme',
      'allriceEmployeeSidebar',
      'sessions',
      'uiSession',
      'workspaces',
      'sidebarRight',
      'connection',
      'conversation',
    ],
    apply(ctx) {
      const React = require('react');
      const sidebar = ctx.allriceEmployeeSidebar;
      const id = 'a6-verified-main-slot';
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id, label: 'A6 主区验收' },
          () => null,
        ),
      );
      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: id }, () =>
          React.createElement(
            'button',
            { onClick: () => ctx.layout.selectPanel(null) },
            '返回原生对话',
          ),
        ),
      );
      ctx.effect(() => {
        const selections = [];
        const publishPending = ctx.uiSession.registerPendingInteraction(
          () => 1,
        );
        let clearPending;
        const visibleInput = () => {
          const mounted = ctx.sidebarRight.mounted.getSnapshot();
          const binding = mounted && ctx.sessions.binding(mounted);
          if (!binding) throw Error('Could not resolve the visible composer');
          return ctx.conversation.input.for(binding.ctx);
        };
        const off = sidebar.subscribe(() => {
          const activeId = sidebar.getSnapshot()?.tree.activeId;
          if (activeId && activeId !== selections.at(-1)?.threadId)
            selections.push({ threadId: activeId, at: performance.now() });
        });
        window.__a6Observed = {
          selections,
          inspect: () => ({
            workspaces: ctx.workspaces.list.getSnapshot().items,
            sessions: ctx.sessions.list
              .getSnapshot()
              .ids.map((id) => [id, ctx.sessions.retainInfo(id).getSnapshot()]),
            active: ctx.sidebarRight.mounted.getSnapshot(),
            account: ctx.get('allriceEmployeeAccountSelection')?.getSnapshot()
              ?.root.target.threadId,
            panels: !!ctx.get('allriceEmployeePanels'),
          }),
          generation: () => ctx.connection.generation.getSnapshot()?.id ?? null,
          setTheme: (mode) => ctx.theme.setTheme(mode),
          setSidebarPending(sessionId, kind) {
            clearPending?.();
            clearPending = kind
              ? publishPending({ sessionId, kind, key: kind }, async () => {})
              : undefined;
          },
          async deleteSidebarSchedule(sessionId, id) {
            const result = await ctx.remote.schedule.delete({ sessionId, id });
            return result.ok && result.value.deleted;
          },
          clearDraft: () => visibleInput().setDraft(''),
          seedDraftReference(label) {
            const input = visibleInput();
            const { draft, draftRev } = input.state.getSnapshot();
            const end = draft.length;
            return input.insertReference(
              {
                source: 'account-fixture',
                ref: 'guide-existing-reference',
                appearance: 'session',
                label,
                clipboardText: '@' + label,
              },
              { start: end, end, draftRev },
            );
          },
          openMain: () => ctx.layout.selectPanel(id),
          openFiles() {
            const target = ctx.sidebarRight.commandTarget(
              document.activeElement,
            );
            if (!target) throw Error('Could not resolve visible Session');
            ctx.sidebarRight.openTabFromTarget('files', target);
          },
          openTerminal() {
            const target = ctx.sidebarRight.commandTarget(
              document.activeElement,
            );
            if (!target) throw Error('Could not resolve visible Session');
            ctx.sidebarRight.openTabFromTarget('terminal', target);
          },
          cancelNavigation: () => {
            ctx.layout.beginNavigation();
          },
          nextSelectionRpc(probeRpc = true) {
            const selection = ctx.get('allriceEmployeeAccountSelection');
            const port = window.__ALLRICE_ACCOUNT_WORKBENCH__;
            if (!selection || !port?.antCollab)
              throw Error('Account selection fixture is missing');
            const previous = selection.getSnapshot()?.root.target.threadId;
            return new Promise((resolve) => {
              const off = selection.subscribe(() => {
                const current = selection.getSnapshot();
                if (!current || current.root.target.threadId === previous)
                  return;
                off();
                const { target } = current.root;
                const result = {
                  threadId: target.threadId,
                  nativeSessionId: target.nativeSessionId,
                  urlThreadId: new window.URL(
                    window.location.href,
                  ).searchParams.get('threadId'),
                };
                if (!probeRpc) {
                  resolve({ ...result, outcome: 'committed' });
                  return;
                }
                // Start the production RPC inside the notification itself.
                port.antCollab(target, undefined, current.signal).then(
                  () => resolve({ ...result, outcome: 'ok' }),
                  (error) => resolve({ ...result, outcome: String(error) }),
                );
              });
            });
          },
        };
        return () => {
          clearPending?.();
          off();
          delete window.__a6Observed;
        };
      });
    },
  }),
});
