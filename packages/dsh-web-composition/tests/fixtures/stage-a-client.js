/* global window */
window.__ModuleLoader__.load({
  id: '@allrice/composition-test-fixture',
  factory: (require) => ({
    inject: ['slots', 'layout', 'uiWorkspace', 'sessions'],
    apply(ctx) {
      const React = require('react');
      const key = 'stage-a-contract';
      ctx.effect(() => {
        const fixture = {
          hasSession: (sessionId) =>
            ctx.sessions.list.getSnapshot().byId[sessionId] !== undefined,
          openSession: (sessionId) => ctx.uiWorkspace.openSession(sessionId),
        };
        window.__allriceStageAContract = fixture;
        return () => {
          if (window.__allriceStageAContract === fixture)
            delete window.__allriceStageAContract;
        };
      });
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: key,
            label: 'Stage A contract panel',
          },
          () => React.createElement('span', { 'aria-hidden': true }, 'A'),
        ),
      );
      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key }, () =>
          React.createElement(
            'button',
            {
              onClick: () => ctx.layout.selectPanel(null),
            },
            'Stage A return to conversation',
          ),
        ),
      );
    },
  }),
});
