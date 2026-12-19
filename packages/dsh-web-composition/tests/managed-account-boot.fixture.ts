import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './esbuild-browser-fixture';
import type { Page } from 'playwright-core';
import { employeeWebKernelOptions } from '../build-web-entry.mjs';
import { retainedBrandPublication } from './fixtures/retained-brand-publication';

export async function buildManagedAccountAssets(options?: {
  retainedBrandFixture: true;
}) {
  const kernel = await build({
    ...employeeWebKernelOptions,
    absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
    entryPoints: ['src/employee-account-entry.ts'],
    outdir: 'managed-fixture-entry',
    format: 'esm',
    ...(options?.retainedBrandFixture && {
      plugins: [
        ...(employeeWebKernelOptions.plugins ?? []),
        retainedBrandPublication,
      ],
    }),
    write: false,
  });
  return new Map(
    kernel.outputFiles.map((file) => [basename(file.path), file.contents]),
  );
}

export async function routeManagedAccountEntry(page: Page, origin: string) {
  const files = await buildManagedAccountAssets();
  const directory = '/a6-managed-test/';
  await page.route(origin + directory + '*', (route) => {
    const name = basename(new URL(route.request().url()).pathname);
    const body = files.get(name);
    if (!body) return route.abort();
    return route.fulfill({
      contentType: name.endsWith('.js')
        ? 'text/javascript'
        : name.endsWith('.css')
          ? 'text/css'
          : 'application/octet-stream',
      body: Buffer.from(body),
    });
  });
  // Keep the real Host's authenticated HTML, injections, module table,
  // stylesheet and assets. Substitute only its JavaScript entrypoint so the
  // browser exercises this checkout's packaged account AppWebEntry producer.
  await page.route(
    (url) =>
      url.origin === origin && /^\/assets\/index-[^/]+\.js$/.test(url.pathname),
    (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body: `
      import { startEmployeeAccountWebEntry } from '${directory}employee-account-entry.js';
      // Standalone DSH HTML has loaded its boot table. Its original AppFrame
      // entrypoint is fully replaced by this test; hand over the startup latch.
      await window.__DSH_BOOT_READY__?.promise;
      delete window.__DSH_BOOT_READY__;
      const style = document.createElement('link');
      style.rel = 'stylesheet';
      style.href = '${directory}employee-account-entry.css';
      document.head.append(style);
      const transport = {
        fetch: (input, init) => fetch(new URL(input, document.baseURI), init),
        createWebSocket: (url) => new WebSocket(url),
        loadBundle: (input) => new Promise((resolve, reject) => {
          const script = document.createElement('script');
          script.src = new URL(input, document.baseURI).href;
          script.onload = () => { script.remove(); resolve(); };
          script.onerror = () => { script.remove(); reject(Error('Native bundle failed')); };
          document.head.append(script);
        }),
      };
      window.__a6Runtime = startEmployeeAccountWebEntry(
        document.getElementById('root'),
        window.__a6Admission,
        {
          transport,
          bootstrap: async (signal) => {
            signal.throwIfAborted();
            return [{ kind: 'global', name: '__a6Applied', value: true }];
          },
          cancel: () => window.__a6Sockets.forEach((socket) => socket.close()),
          close: async () => {
            await window.__a6DelayClose;
            await Promise.all(window.__a6Sockets.map((socket) =>
              socket.readyState === WebSocket.CLOSED ? undefined : new Promise((resolve) => socket.addEventListener('close', resolve, { once: true }))
            ));
          },
        },
      );
    `,
      }),
  );
}
