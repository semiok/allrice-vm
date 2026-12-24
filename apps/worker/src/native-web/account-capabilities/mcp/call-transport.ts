import { AsyncLocalStorage } from 'node:async_hooks';
import { accountMcpCallHeader, accountMcpScopeHeader } from './wire.js';

export { accountMcpCallHeader, accountMcpScopeHeader };

type NativeCall = {
  endpoint: string;
  scope: string;
  tool: string;
  proof: string;
  signal: AbortSignal;
  sent: boolean;
  receive?(response: Response): Promise<Response>;
};

/**
 * DSH rc.4 uses the platform fetch for non-OAuth Streamable HTTP, with
 * immutable headers for the server instance. Bind the authenticated native
 * invocation to that one fetch without changing the client or loader.
 */
export function installAccountMcpTransport(endpoint: URL) {
  const active = new AsyncLocalStorage<NativeCall>();
  const endpointHref = endpoint.href;
  const platformFetch = globalThis.fetch;
  const fetch: typeof globalThis.fetch = async (resource, init) => {
    const href =
      typeof resource === 'string'
        ? resource
        : resource instanceof URL
          ? resource.href
          : resource.url;
    if (href !== endpointHref) return platformFetch(resource, init);

    const headers = new Headers(init?.headers);
    if (!headers.has(accountMcpScopeHeader))
      return platformFetch(resource, init);
    headers.delete(accountMcpCallHeader);
    let receive: NativeCall['receive'];
    if (init?.method === 'POST') {
      if (typeof init.body !== 'string') throw Error('MCP_CALL_UNAVAILABLE');
      const rpc = JSON.parse(init.body) as {
        method?: unknown;
        params?: { name?: unknown };
      };
      if (rpc?.method === 'tools/call') {
        const call = active.getStore();
        if (
          !call ||
          call.sent ||
          call.endpoint !== href ||
          call.scope !== headers.get(accountMcpScopeHeader) ||
          call.tool !== rpc.params?.name
        )
          throw Error('MCP_CALL_UNAVAILABLE');
        call.signal.throwIfAborted();
        call.sent = true;
        receive = call.receive;
        headers.set(accountMcpCallHeader, call.proof);
        init = {
          ...init,
          signal: AbortSignal.any([
            call.signal,
            ...(init.signal ? [init.signal] : []),
          ]),
        };
      }
    }
    const response = platformFetch(resource, {
      ...init,
      headers,
      redirect: 'error',
    });
    return receive ? response.then(receive) : response;
  };
  globalThis.fetch = fetch;
  return {
    call<T>(
      input: Omit<NativeCall, 'sent' | 'endpoint'>,
      dispatch: () => Promise<T>,
    ) {
      return active.run(
        { ...input, endpoint: endpointHref, sent: false },
        dispatch,
      );
    },
    dispose() {
      if (globalThis.fetch === fetch) globalThis.fetch = platformFetch;
    },
  };
}
