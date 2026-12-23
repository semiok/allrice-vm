import { fileURLToPath } from 'node:url';
import { build } from '../esbuild-browser-fixture';

export async function buildF0BrowserFixture(mountBrandMedia = false) {
  const result = await build({
    bundle: true,
    write: false,
    outdir: 'f0-fixture',
    stdin: {
      resolveDir: fileURLToPath(new URL('../../../../', import.meta.url)),
      contents: `
        import './packages/dsh-web-composition/src/employee-new-session-layout.css';
        import { createAccountWorkbenchBrowser } from './apps/web/lib/d-entry/account-workbench-browser';
        import { installAccountWorkbenchDraftStorage } from './packages/dsh-web-composition/src/employee-draft-storage';
        window.installF0 = (bootstrap, prefix, loginSessionId, attested, routeNativeHistory) => {
          const { workbench, profileTransport, retire } = createAccountWorkbenchBrowser(
            bootstrap, loginSessionId, { root: '', bundles: [] }
          );
          // F0 cases without the feature exercise the ordinary workbench
          // composition. The published bundle stays identical for both cases.
          if (!${mountBrandMedia}) {
            delete workbench.openBrandMedia;
            delete workbench.brandMediaReadAuthority;
          }
          window.__ALLRICE_ACCOUNT_WORKBENCH__ = workbench;
          installAccountWorkbenchDraftStorage(workbench);
          // Send catalog reads through the same account publisher as the
          // application while the fixture's other RPCs use the stock Host.
          const stockFetch = window.fetch.bind(window);
          window.fetch = (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input, location.href);
            return url.pathname === '/api/schedule/catalog'
              ? profileTransport.transport.fetch('api/schedule/catalog', init)
              : stockFetch(input, init);
          };
          // The installed rc.2 still uses its real native WS. Supply controlled
          // account projection frames to the production browser adapter.
          const NativeSocket = window.WebSocket;
          window.WebSocket = class extends EventTarget {
            static CLOSED = 3;
            readyState = 1;
            constructor(url) {
              super();
              this.navigationTicket = new URL(url, document.baseURI).searchParams.get('brandMedia') === '1';
            }
            send() {}
            close(code = 1000) {
              if (this.readyState === 3) return;
              this.readyState = 3;
              this.dispatchEvent(new CloseEvent('close', { code }));
            }
          };
          const FixtureSocket = window.WebSocket;
          const nativeUrl = new URL('api/remote.mux', document.baseURI);
          nativeUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
          const connect = () => {
            window.WebSocket = FixtureSocket;
            try {
              return profileTransport.transport.createWebSocket(nativeUrl.href);
            } finally {
              window.WebSocket = NativeSocket;
            }
          };
          let account;
          let brandMediaConnectionId = crypto.randomUUID();
          const hostGeneration = attested ? crypto.randomUUID() : undefined;
          const frame = (value) => account.dispatchEvent(
            new MessageEvent('message', { data: prefix + JSON.stringify(value) })
          );
          const publish = (directory) => frame({
            type: 'directory', directory, hostGeneration,
            ...(account.navigationTicket !== false && { brandMediaConnectionId }),
          });
          if (routeNativeHistory && workbench.restoringOpenedThread) {
            // Keep the installed client's real journal but run it through the
            // account socket. The isolated fixture Host takes the native URL.
            window.WebSocket = class extends NativeSocket {
              constructor(url, protocols) {
                if (new URL(url, location.href).pathname !== nativeUrl.pathname) {
                  super(url, protocols);
                  return;
                }
                const Adapter = window.WebSocket;
                window.WebSocket = class extends NativeSocket {
                  constructor() { super(url, protocols); }
                };
                try {
                  account = profileTransport.transport.createWebSocket(nativeUrl.href);
                  account.addEventListener('open', () => publish(bootstrap.directory), { once: true });
                  return account;
                } finally {
                  window.WebSocket = Adapter;
                }
              }
            };
          } else {
            account = connect();
            publish(bootstrap.directory);
          }
          window.__f0Document = {
            publish,
            async prompt(body) {
              const reply = await profileTransport.transport.fetch('api/session/prompt', {
                method: 'POST', body,
              });
              return reply.status;
            },
            reconnect: (code = 1006) => account.close(code),
            admitReplacement: (directory) => {
              account = connect();
              brandMediaConnectionId = crypto.randomUUID();
              publish(directory);
            },
            startFocusCheck: () => {
              void workbench.openThread(bootstrap.initial, {
                create: false,
                signal: workbench.signal,
              }).catch(() => {});
            },
            withdraw(reason) {
              if (reason === 'revoked') frame({type: 'revoked'});
              else if (reason === 'retired') retire();
              else account.close(4401);
            },
            currentTitle: (id) => workbench.getDirectory()?.workspace.sessions
              .find(({id: threadId}) => threadId === id)?.title,
            hasAuthority: () => !workbench.signal.aborted,
            restoring: () => workbench.restoringOpenedThread,
            hasConfirmedSelection: (root) =>
              workbench.isHostSelectionCurrent?.(root) === true,
          };
        };
      `,
    },
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const css = result.outputFiles.find((file) =>
    file.path.endsWith('.css'),
  )!.text;
  return (
    result.outputFiles.find((file) => file.path.endsWith('.js'))!.text +
    `
window.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = ${JSON.stringify(css)};
      document.head.append(style);
    }, { once: true });`
  );
}
