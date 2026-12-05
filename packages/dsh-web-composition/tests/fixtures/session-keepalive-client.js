/* global document, window, MutationObserver, performance, requestAnimationFrame */
window.__ModuleLoader__.load({
  id: '@allrice/composition-test-fixture',
  factory: () => ({
    inject: [
      'sessions',
      'uiWorkspace',
      'allriceEmployeeAccountSelection',
      'allriceEmployeeSessionKeepalive',
    ],
    apply(ctx) {
      ctx.effect(() => {
        const selection = ctx.uiWorkspace.selection;
        const ids = window.__sessionKeepaliveFixture.ids;
        let arrivals;
        let loading;
        let paint;
        let offHandoff;
        let previousAuthority;
        const off = selection.subscribe(() => {
          const id = selection.getSnapshot().sessionId;
          if (arrivals && id) {
            arrivals.push(
              ctx.sessions.binding(id)?.session.getSnapshot().openState,
            );
          }
        });
        const observer = new MutationObserver((mutations) => {
          if (loading === undefined) return;
          const hint = /^\s*(?:载入历史…|Loading history…)\s*$/;
          for (const mutation of mutations) {
            if (mutation.type === 'characterData') {
              if (hint.test(mutation.target.textContent ?? '')) loading++;
            } else {
              for (const node of mutation.addedNodes) {
                if (hint.test(node.textContent ?? '')) loading++;
              }
            }
          }
        });
        observer.observe(document.body, {
          childList: true,
          characterData: true,
          subtree: true,
        });
        window.__sessionKeepalive = {
          revokeDuringHandoff(from, to) {
            const view = ctx.allriceEmployeeAccountSelection.getSnapshot();
            if (view?.root.target.nativeSessionId !== ids[from])
              throw Error('Unexpected source view');
            previousAuthority = view.signal;
            const retain = ctx.sessions.retainInfo(ids[from]);
            offHandoff?.();
            offHandoff = retain.subscribe(() => {
              if (!retain.getSnapshot().retainedBy.allriceSessionKeepalive)
                return;
              offHandoff();
              window.__sessionKeepaliveFixture.revoke(to);
            });
          },
          previousViewRetired: () => previousAuthority?.aborted === true,
          kept: () =>
            ids.flatMap((id, i) =>
              ctx.sessions.retainInfo(id).getSnapshot().retainedBy
                .allriceSessionKeepalive
                ? [i]
                : [],
            ),
          setCapacity(value) {
            ctx.allriceEmployeeSessionKeepalive.setCapacity(value);
            return this.kept();
          },
          startWarmTrace() {
            arrivals = [];
            loading = 0;
          },
          takeWarmTrace() {
            const trace = { arrivals, loading };
            arrivals = undefined;
            loading = undefined;
            return trace;
          },
          measureNextClick(text) {
            paint = new Promise((resolve) => {
              document.addEventListener(
                'click',
                () => {
                  const started = performance.now();
                  const sample = () => {
                    const visible = [
                      ...document.querySelectorAll('[data-chat-flow]'),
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
        };
        return () => {
          off();
          offHandoff?.();
          observer.disconnect();
          delete window.__sessionKeepalive;
        };
      });
    },
  }),
});
