/* global window */
window.__ModuleLoader__.load({
  id: '@allrice/composition-test-fixture',
  factory: () => ({
    inject: ['uiSession', 'theme', 'remote', 'remote.schedule'],
    apply(ctx) {
      const publishPending = ctx.uiSession.registerPendingInteraction(() => 1);
      let clear;
      window.__sidebarStatusFixture = {
        pending(sessionId, kind) {
          clear?.();
          clear = kind
            ? publishPending({ sessionId, kind, key: kind }, async () => {})
            : undefined;
        },
        async deleteSchedule(sessionId, id) {
          const result = await ctx.remote.schedule.delete({ sessionId, id });
          return result.ok && result.value.deleted;
        },
        theme: (mode) => ctx.theme.setTheme(mode),
      };
      ctx.effect(() => () => {
        clear?.();
        delete window.__sidebarStatusFixture;
      });
    },
  }),
});
