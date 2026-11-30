/* global window */
window.__ModuleLoader__.load({
  id: '@allrice/composition-test-fixture',
  factory: (require) => ({
    inject: ['slots', 'layout'],
    apply(ctx) {
      const React = require('react');
      const key = 'stage-a-contract';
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
