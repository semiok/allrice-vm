/* global CSS, document, window, requestAnimationFrame */
window.__ModuleLoader__.load({
  id: '@allrice/composition-test-fixture',
  factory: () => ({
    inject: ['sessions', 'uiSession', 'theme'],
    apply(ctx) {
      ctx.effect(() => {
        const { ids } = window.__sessionKeepaliveFixture;
        const retained = (id) =>
          ctx.sessions.retainInfo(id).getSnapshot().retainedBy;
        const sample = (id) => {
          const content = document.querySelector(
            `[data-conversation-content][data-conversation-session="${CSS.escape(id)}"]`,
          );
          if (!content?.getClientRects().length) return null;
          const header = content.parentElement.querySelector('header');
          const flow = content.querySelector('[data-chat-flow]');
          return {
            title: header?.querySelector('nav')?.innerText,
            actions: [...(header?.querySelectorAll('button') ?? [])].map(
              (node) => [
                node.getAttribute('aria-label') ?? node.title,
                [...node.querySelectorAll('svg path')].map((path) =>
                  path.getAttribute('d'),
                ),
              ],
            ),
            text: flow?.innerText,
            kinds: [
              ...(flow?.querySelectorAll('[data-chat-flow-kind]') ?? []),
            ].map((node) => node.getAttribute('data-chat-flow-kind')),
            headings: [...(flow?.querySelectorAll('h1,h2,h3') ?? [])].map(
              (node) => node.innerText,
            ),
            interactive: [...(flow?.querySelectorAll('button, a') ?? [])].map(
              (node) => [
                node.tagName,
                node.innerText,
                node.getAttribute('role'),
              ],
            ),
          };
        };
        let painted;
        window.__sessionKeepalive = {
          background: () =>
            ids.flatMap((id, index) =>
              retained(id).allriceAccountBackground ? [index] : [],
            ),
          refreshCatalog: () => ctx.sessions.refresh(),
          setTheme: (theme) => ctx.theme.setTheme(theme),
          retained,
          state: (id) => {
            const current = ctx.sessions.binding(id)?.session.getSnapshot();
            if (current)
              return { openState: current.openState, running: current.running };
          },
          live: () =>
            ids.flatMap((id, index) => (retained(id).mainView ? [index] : [])),
          sample,
          watchFirstFrame(id) {
            const before = ctx.sessions.binding(id);
            const current = ctx.uiSession.adapter.current;
            const previous = current.getSnapshot().key;
            let dropped = false;
            let missing = false;
            const info = ctx.sessions.retainInfo(id);
            const off = info.subscribe(() => {
              if (!info.getSnapshot().referenceCount) dropped = true;
            });
            painted = new Promise((resolve) => {
              const tick = () => {
                const frame = sample(id);
                if (!frame) {
                  missing ||=
                    current.getSnapshot().key !== previous || !sample(previous);
                  return requestAnimationFrame(tick);
                }
                off();
                resolve({
                  frame,
                  sameBinding: before === ctx.sessions.binding(id),
                  dropped,
                  missing,
                });
              };
              requestAnimationFrame(tick);
            });
          },
          firstFrame: () => painted,
        };
        return () => {
          delete window.__sessionKeepalive;
        };
      });
    },
  }),
});
