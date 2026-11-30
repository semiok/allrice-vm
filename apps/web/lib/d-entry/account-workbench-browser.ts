import { DEntryPageUnarySchema } from '@allrice/contracts';
import type { EmployeeAccountWorkbenchPort } from '../../../../packages/dsh-web-composition/src/employee-account-workbench';
import type { AccountDocumentTransport } from './account-workbench-transport';
import { createAccountDirectory } from './account-workbench-directory';
import {
  accountFramePrefix,
  accountFrameSchema,
  accountSelectReceiptSchema,
  type AccountBootstrap,
} from './account-workbench-wire';
import { profileBundleReference } from './profile-browser';
import {
  findPublicProfileBundle,
  type publicProfileBundles,
} from './public-profile-bundles';
import {
  downloadProfileResource,
  profileDownloadLimits,
  sealedProfileBundleFetch,
} from './profile-download';
import type { z } from 'zod';

const controls = '/api/v1/d-entry/account/';
type ReleasedAssets = {
  root: string;
  bundles: z.infer<typeof publicProfileBundles>;
};

export function createAccountWorkbenchBrowser(
  bootstrap: AccountBootstrap,
  loginSessionId: string,
  assets: ReleasedAssets,
) {
  const owner = new AbortController();
  const { signal } = owner;
  const directory = createAccountDirectory(bootstrap, signal);
  const { accountId, profile } = bootstrap;
  const { organizationId, viewerId, workspaceId } =
    bootstrap.directory.workspace;
  const headers = {
    'content-type': 'application/json',
    'x-allrice-organization-id': organizationId,
    'x-allrice-workspace-id': workspaceId,
    'x-allrice-expected-viewer-id': viewerId,
  };
  let socket: WebSocket | undefined;
  let closed: Promise<void> | undefined;

  function cancel() {
    owner.abort();
    socket?.close();
  }

  async function request(
    path: 'select' | 'rpc' | 'bundle',
    fields: Record<string, unknown>,
    caller?: AbortSignal | null,
  ) {
    const active = caller ? AbortSignal.any([signal, caller]) : signal;
    active.throwIfAborted();
    const reply = await fetch(controls + path, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers,
      signal: active,
      body: JSON.stringify({ accountId, ...fields }),
    });
    // A forbidden operation is distinct from a withdrawn account. The Host
    // sends the withdrawn account receipt on the account socket.
    if (reply.status === 401 || reply.status === 410) cancel();
    active.throwIfAborted();
    return reply;
  }

  const openThread: EmployeeAccountWorkbenchPort['openThread'] = async (
    selection,
    options,
  ) => {
    if (!directory.isWorkspace(selection)) throw Error('Workspace unavailable');
    const reply = await request(
      'select',
      {
        selection,
        ...(options.create && { operationId: crypto.randomUUID() }),
      },
      options.signal,
    );
    if (!reply.ok) throw Error('Session unavailable');
    const receipt = accountSelectReceiptSchema.parse(await reply.json());
    signal.throwIfAborted();
    directory.publish(receipt.directory);
    options.signal.throwIfAborted();
    return receipt.threadId;
  };
  const workbench: EmployeeAccountWorkbenchPort = {
    ...directory,
    signal,
    initial: bootstrap.initial,
    loginSessionId,
    sidebar: {
      createEmployee: {
        workspace: { organizationId, workspaceId, viewerId },
        headers,
        onCreated(instance) {
          if (
            signal.aborted ||
            instance.organizationId !== organizationId ||
            instance.workspaceId !== workspaceId ||
            instance.ownerId !== viewerId
          )
            return;
          // Re-entering the accepted employee is a business selection.
          // The document's Cordis owner resolves it using the existing socket.
          window.dispatchEvent(
            new CustomEvent('allrice-account-navigate', {
              detail: { workspaceId, employeeInstanceId: instance.id },
            }),
          );
        },
      },
      management: {
        scopeId: accountId,
        headers,
        lifetime: signal,
        onSessionChanged: refreshDirectory,
        onEmployeeChanged: refreshDirectory,
      },
      openEmployeeSettings() {},
    },
    openThread,
    onSelectionCommitted(selection) {
      const url = new URL(location.href);
      url.search = new URLSearchParams(
        Object.entries(selection).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ).toString();
      history.replaceState(history.state, '', url);
    },
  };

  function refreshDirectory() {
    // The account Host publishes side effects on its live projection.
    // Sidebar writes retain their existing HTTP owner and write receipts.
  }

  const profileTransport: AccountDocumentTransport = {
    transport: {
      fetch(input, init) {
        const endpoint =
          typeof input === 'string' && input.startsWith('api/')
            ? DEntryPageUnarySchema.safeParse(input.slice(4))
            : undefined;
        if (
          !endpoint?.success ||
          init.method !== 'POST' ||
          typeof init.body !== 'string'
        )
          return Promise.resolve(new Response(null, { status: 403 }));
        return request(
          'rpc',
          { endpoint: endpoint.data, envelope: init.body },
          init.signal,
        );
      },
      createWebSocket(input) {
        signal.throwIfAborted();
        const expected = new URL('api/remote.mux', document.baseURI);
        expected.protocol = expected.protocol === 'https:' ? 'wss:' : 'ws:';
        if (
          new URL(input).href !== expected.href ||
          (socket && socket.readyState !== WebSocket.CLOSED)
        )
          throw Error('Account connection unavailable');
        const url = new URL('/api/v1/d-entry/account-mux', location.origin);
        url.protocol = expected.protocol;
        url.search = new URLSearchParams({
          accountId,
          organizationId,
          workspaceId,
        }).toString();
        const connecting = new WebSocket(url);
        socket = connecting;
        connecting.addEventListener('message', (event) => {
          if (
            typeof event.data !== 'string' ||
            !event.data.startsWith(accountFramePrefix)
          )
            return;
          event.stopImmediatePropagation();
          if (signal.aborted) return;
          try {
            const frame = accountFrameSchema.parse(
              JSON.parse(event.data.slice(accountFramePrefix.length)),
            );
            if (frame.type === 'revoked') cancel();
            else directory.publish(frame.directory);
          } catch {
            cancel();
          }
        });
        closed = new Promise<void>((resolve) => {
          connecting.addEventListener(
            'close',
            (event) => {
              if (event.code === 4401 || event.code === 4403) cancel();
              resolve();
            },
            { once: true },
          );
        });
        return connecting;
      },
      async loadBundle(reference) {
        signal.throwIfAborted();
        const entry = profileBundleReference(profile.graph, reference);
        if (!entry) throw Error('Native bundle was not published');
        const sealed = findPublicProfileBundle(assets, entry);
        const bytes = sealed
          ? await downloadProfileResource(
              sealed.url,
              signal,
              sealedProfileBundleFetch,
              profileDownloadLimits,
              (body) => new Response(body).arrayBuffer(),
            ).then((bytes) =>
              sealed.assemble ? sealed.assemble(bytes) : bytes,
            )
          : await request('bundle', { reference, revision: entry.rev }).then(
              (reply) => {
                if (!reply.ok) throw Error('Native bundle unavailable');
                return reply.arrayBuffer();
              },
            );
        signal.throwIfAborted();
        const script = document.createElement('script');
        script.textContent = new TextDecoder('utf-8', { fatal: true }).decode(
          bytes,
        );
        let failed = false;
        const check = (event: ErrorEvent) => {
          if (event.isTrusted && document.currentScript === script)
            failed = true;
        };
        window.addEventListener('error', check);
        try {
          document.head.append(script);
          if (failed) throw Error('Native bundle execution failed');
        } finally {
          script.remove();
          window.removeEventListener('error', check);
        }
      },
    },
    bootstrap(active) {
      active.throwIfAborted();
      return Promise.resolve(profile.injections);
    },
    cancel,
    async close() {
      cancel();
      await closed;
    },
  };
  return { workbench, profileTransport };
}
