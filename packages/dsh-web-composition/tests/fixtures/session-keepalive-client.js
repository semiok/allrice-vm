/* global document, window, performance, requestAnimationFrame, MutationObserver, HTMLElement */
window.__ModuleLoader__.load({
  id: '@allrice/composition-test-fixture',
  factory: () => ({
    inject: [
      'sessions',
      'allriceEmployeeAccountSelection',
      'allriceEmployeeSessionKeepalive',
    ],
    apply(ctx) {
      ctx.effect(() => {
        const { ids } = window.__sessionKeepaliveFixture;
        const snapshots = () =>
          ids.flatMap((id, index) => {
            const root = window.__ALLRICE_ACCOUNT_WORKBENCH__
              .getDirectory()
              .roots.find(({ target }) => target.nativeSessionId === id);
            return root && ctx.allriceEmployeeSessionKeepalive.hasSnapshot(root)
              ? [index]
              : [];
          });
        let paint;
        let hot;
        let temporaryView;
        let previewPaints;
        window.__sessionKeepalive = {
          snapshots,
          refreshCatalog: () => ctx.sessions.refresh(),
          retained: (id) =>
            ctx.sessions.retainInfo(id).getSnapshot().retainedBy,
          live: () =>
            ids.flatMap((id, index) =>
              ctx.sessions.retainInfo(id).getSnapshot().retainedBy.mainView
                ? [index]
                : [],
            ),
          setCapacity(value) {
            ctx.allriceEmployeeSessionKeepalive.setCapacity(value);
            return snapshots();
          },
          measureNextClick(text) {
            paint = new Promise((resolve) => {
              document.addEventListener(
                'click',
                () => {
                  const started = performance.now();
                  const sample = () => {
                    const visible = [
                      ...document.querySelectorAll(
                        '[data-chat-flow], [data-allrice-session-snapshot]',
                      ),
                    ].some(
                      (flow) =>
                        flow.getClientRects().length &&
                        flow.textContent.includes(text),
                    );
                    if (visible) resolve(performance.now() - started);
                    else requestAnimationFrame(sample);
                  };
                  requestAnimationFrame(sample);
                },
                { capture: true, once: true },
              );
            });
          },
          paint: () => paint,
          async holdOpen(id) {
            hot = ctx.sessions.retain(id, { source: 'composition-test' });
            await hot.ready;
            previewPaints = 0;
            temporaryView = new MutationObserver((changes) => {
              for (const { addedNodes } of changes)
                for (const node of addedNodes)
                  if (
                    node instanceof HTMLElement &&
                    (node.matches('[data-allrice-session-snapshot]') ||
                      node.querySelector('[data-allrice-session-snapshot]'))
                  )
                    previewPaints++;
            });
          },
          watchHotSelection() {
            temporaryView.observe(document.body, {
              childList: true,
              subtree: true,
            });
          },
          releaseHotSelection() {
            temporaryView.disconnect();
            temporaryView = undefined;
            hot.release();
            hot = undefined;
            return previewPaints;
          },
        };
        return () => {
          temporaryView?.disconnect();
          hot?.release();
          delete window.__sessionKeepalive;
        };
      });
    },
  }),
});
