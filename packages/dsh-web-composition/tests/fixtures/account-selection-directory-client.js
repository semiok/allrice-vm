/* global window */
window.__ModuleLoader__.load({
  id: '@allrice/composition-test-fixture',
  factory: (require) => ({
    inject: [
      'layout',
      'theme',
      'sessions',
      'workspaces',
      'sidebarRight',
      'slots',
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
          catalogHas: (id) => ctx.sessions.list.getSnapshot().ids.includes(id),
          retainCount: (id) =>
            ctx.sessions.retainInfo(id).getSnapshot().referenceCount,
          retainedBy: (id) =>
            ctx.sessions.retainInfo(id).getSnapshot().retainedBy,
          createNativeBlank(workspaceId) {
            return ctx.sessions.create({ workspaceId });
          },
          async createNativeDraftReceipt(workspaceId) {
            // The native create acknowledges attachment to the requested workspace.
            const sessionId = await ctx.sessions.create({ workspaceId });
            const catalog = ctx.workspaces.list.getSnapshot();
            const workspace = catalog.items.find(
              (entry) => entry.workspaceId === workspaceId,
            );
            if (catalog.phase !== 'ready' || !workspace)
              throw Error('Fixture native draft workspace is unavailable');
            const { path, title, createdAt, updatedAt } = workspace;
            return {
              session: {
                sessionId,
                updatedAt: Date.parse(updatedAt),
                agentAvailable: true,
                blank: true,
                running: false,
              },
              workspace: { workspaceId, path, title, createdAt, updatedAt },
            };
          },
          refreshSchedules() {
            const slot = ctx.slots
              .entriesOfSlot('main')
              .find(({ options }) => options.key === 'schedules');
            if (!slot) throw Error('Native schedule slot is unavailable');
            return slot.inject().onRetry();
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
