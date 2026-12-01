/* global window */
window.__ModuleLoader__.load({
  id: '@allrice/composition-test-fixture',
  factory: (require) => ({
    inject: [
      'slots',
      'layout',
      'uiWorkspace',
      'sessions',
      'remote',
      'sidebarRight',
    ],
    apply(ctx) {
      const React = require('react');
      const key = 'stage-a-contract';
      ctx.effect(() => {
        const fixture = {
          hasSession: (sessionId) =>
            ctx.sessions.list.getSnapshot().byId[sessionId] !== undefined,
          openSession: (sessionId) => ctx.uiWorkspace.openSession(sessionId),
          async files(sessionId) {
            const listing = await ctx.remote.workspaceFiles.list(
              sessionId,
              '.',
            );
            const read = await ctx.remote.workspaceFiles.read(
              sessionId,
              'contract-note.md',
              {},
            );
            return { listing, read };
          },
          preview(sessionId) {
            ctx.sidebarRight.openResourceIn(
              sessionId,
              `dsh-resource://file/session/${sessionId}/contract-note.md`,
            );
          },
          async terminal(sessionId) {
            const id = 'stage-a-contract-pty';
            const native = ctx.remote.terminal;
            const result = await native.create(sessionId, {
              id,
              cols: 80,
              rows: 24,
            });
            if (!result.ok) throw Error(result.error.code);
            const attach = native.attach(sessionId, id);
            // The marker must come from command output, even if the PTY echoes its input.
            let output = '';
            try {
              for await (const frame of attach) {
                if (frame.type === 'snapshot' && frame.writable) {
                  attach.send({
                    type: 'write',
                    sequence: 1,
                    data: 'ls; echo stage-a-terminal-""output\r',
                  });
                }
                if (frame.type === 'output') output += frame.data;
                if (
                  output.includes('contract-note.md') &&
                  output.includes('stage-a-terminal-output')
                )
                  return true;
              }
              return false;
            } finally {
              attach.dispose();
              await native.close(sessionId, id);
            }
          },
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
