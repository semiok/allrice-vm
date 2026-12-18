/* global window */
window.__ModuleLoader__.load({
  id: '@allrice/composition-test-fixture',
  factory: (require) => ({
    inject: [
      'layout',
      'theme',
      'sessions',
      'sidebarRight',
      'allriceEmployeeAccountSelection',
      'allriceEmployeePluginCarrier',
    ],
    apply(ctx) {
      const React = require('react');
      const carrier = ctx.allriceEmployeePluginCarrier;
      const selection = ctx.allriceEmployeeAccountSelection;
      const reads = [];
      const settled = [];
      const moduleId = 'f0-fixture';
      let revokeModule;
      const remove = carrier.register({
        moduleId,
        async observeGrant(_target, opening, revoke) {
          opening.throwIfAborted();
          revokeModule = revoke;
        },
        Panel({ queries }) {
          const [data, setData] = React.useState();
          React.useEffect(() => {
            if (!queries) return;
            const visible = {
              resource: 'visible',
              read: async () => '当前受权业务资料',
            };
            void queries.fetch(visible).then(setData, () => {});
            void queries
              .fetch({
                resource: 'pending',
                read(signal) {
                  const response = Promise.withResolvers();
                  reads.push({ signal, release: response.resolve });
                  return response.promise;
                },
              })
              .then(
                (value) => settled.push(value),
                () => settled.push('aborted'),
              );
          }, [queries]);
          return React.createElement(
            'p',
            { 'data-f0-query-content': '' },
            data,
          );
        },
      });
      const startup = window.__f0Startup;
      if (startup) {
        const sessions = ctx.sessions;
        const retain = sessions.retain;
        sessions.retain = function (target, options) {
          const reference = retain.call(this, target, options);
          if (
            target !== startup.id ||
            options.source !== 'allriceAccountOpening'
          )
            return reference;
          startup.attempts.push(target);
          if (startup.failure === 'timeout-once' && startup.attempts.length > 1)
            return reference;
          const reason = startup.failure.startsWith('timeout')
            ? new DOMException('Fixture history timeout', 'TimeoutError')
            : { code: startup.failure };
          return {
            ready: reference.ready.then((binding) => ({
              ...binding,
              session: {
                getSnapshot() {
                  return {
                    ...binding.session.getSnapshot(),
                    openState: 'error',
                    openError: reason,
                  };
                },
              },
            })),
            release: () => reference.release(),
          };
        };
      }
      ctx.effect(() => {
        window.__f0 = {
          openReadScope: () => carrier.open(moduleId),
          selection: () => ({
            native: ctx.sidebarRight.mounted.getSnapshot(),
            thread: selection.getSnapshot()?.root.target.threadId,
          }),
          promptNative: (id, text) =>
            ctx.sessions
              .binding(id)
              .session.prompt([{ type: 'text', text }], 'queue'),
          renameNative: (id, title) =>
            ctx.sessions.binding(id).session.rename(title),
          nativeTitle: (id) => ctx.sessions.list.getSnapshot().byId[id]?.title,
          retainCount: (id) =>
            ctx.sessions.retainInfo(id).getSnapshot().referenceCount,
          createNativeBlank(workspaceId) {
            return ctx.sessions.create({ workspaceId });
          },
          failHistoryOnce(id) {
            const sessions = ctx.sessions;
            const retain = sessions.retain;
            sessions.retain = function (target, options) {
              const reference = retain.call(this, target, options);
              if (target !== id || options.source !== 'allriceAccountOpening')
                return reference;
              sessions.retain = retain;
              return {
                ready: Promise.reject(
                  new window.DOMException(
                    'Fixture history timeout',
                    'TimeoutError',
                  ),
                ),
                release: () => reference.release(),
              };
            };
          },
          queryStatus: () => ({
            pending: reads.length,
            aborted: reads.filter((read) => read.signal.aborted).length,
            settled: [...settled],
          }),
          releaseLate: () =>
            reads.forEach((read) => read.release('迟到业务资料')),
          withdrawModule: () => revokeModule(),
          theme: (mode) => ctx.theme.setTheme(mode),
          closePanel: () => ctx.layout.selectPanel(null),
        };
        return () => {
          remove();
          delete window.__f0;
        };
      });
    },
  }),
});
