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
        };
        return () => {
          off();
          delete window.__a6Observed;
        };
      });
    },
  }),
});
