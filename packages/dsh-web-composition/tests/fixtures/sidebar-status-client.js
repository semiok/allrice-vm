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
        async schedule(sessionId) {
          const result = await ctx.remote.schedule.create({
            title: '后台定时失败验收',
            prompt: '检查后台失败状态',
            timing: { kind: 'after', after_seconds: 1 },
            target: { kind: 'session', sessionId },
          });
          return result.ok;
        },
        async deleteSchedule(id) {
          const result = await ctx.remote.schedule.edit({
            id,
            action: 'delete',
          });
          return result.ok && result.value.deleted === true;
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
