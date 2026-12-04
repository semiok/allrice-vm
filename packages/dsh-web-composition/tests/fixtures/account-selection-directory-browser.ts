import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

export async function buildF0BrowserFixture() {
  const result = await build({
    bundle: true,
    write: false,
    outdir: 'f0-fixture',
    stdin: {
      resolveDir: fileURLToPath(new URL('../../../../', import.meta.url)),
      contents: `
        import { createAccountWorkbenchBrowser } from './apps/web/lib/d-entry/account-workbench-browser';
        window.installF0 = (bootstrap, prefix, loginSessionId) => {
          const { workbench, profileTransport, retire } = createAccountWorkbenchBrowser(
            bootstrap, loginSessionId, { root: '', bundles: [] }
          );
          window.__ALLRICE_ACCOUNT_WORKBENCH__ = workbench;
          // The installed rc.2 still uses its real native WS. Supply controlled
          // account projection frames to the production browser adapter.
          const NativeSocket = window.WebSocket;
          window.WebSocket = class extends EventTarget {
            static CLOSED = 3;
            readyState = 1;
            send() {}
            close(code = 1000) {
              if (this.readyState === 3) return;
              this.readyState = 3;
              this.dispatchEvent(new CloseEvent('close', { code }));
            }
          };
          let account;
          try {
            const nativeUrl = new URL('api/remote.mux', document.baseURI);
            nativeUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
            account = profileTransport.transport.createWebSocket(nativeUrl.href);
          } finally {
            window.WebSocket = NativeSocket;
          }
          const frame = (value) => account.dispatchEvent(
            new MessageEvent('message', { data: prefix + JSON.stringify(value) })
          );
          window.__f0Document = {
            publish: (directory) => frame({type: 'directory', directory}),
            reconnect: () => account.close(1006),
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
          };
        };
      `,
    },
  });
  return result.outputFiles.find((file) => file.path.endsWith('.js'))!.text;
}
