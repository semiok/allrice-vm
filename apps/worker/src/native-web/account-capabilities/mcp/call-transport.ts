import { AsyncLocalStorage } from 'node:async_hooks';
import {
  accountMcpCallKey,
  accountMcpScopeHeader,
  type AccountMcpCall,
} from './wire.js';

type NativeCall = {
  endpoint: string;
  scope: string;
  tool: string;
  proof: AccountMcpCall;
  signal: AbortSignal;
  sent: boolean;
  onSend(): void;
  receive(response: Response): Promise<Response>;
};

const active = new AsyncLocalStorage<NativeCall>();
const endpoints = new Map<string, number>();
let installation:
  | { fetch: typeof globalThis.fetch; preceding: typeof globalThis.fetch }
  | undefined;

/**
 * DSH rc.4 captures the platform fetch when creating its HTTP transport.
 * A single process adapter binds the public invocation to the standard MCP
 * request metadata. Unrelated endpoints and non-call traffic pass through.
 */
export function installAccountMcpTransport(endpoint: URL) {
  const href = endpoint.href;
  endpoints.set(href, (endpoints.get(href) ?? 0) + 1);
  if (!installation) {
    const preceding = globalThis.fetch;
    const fetch: typeof globalThis.fetch = async (resource, init) => {
      const url =
        typeof resource === 'string'
          ? resource
          : resource instanceof URL
            ? resource.href
            : resource.url;
      if (!endpoints.has(url) || init?.method !== 'POST')
        return preceding(resource, init);
      const scope = new Headers(init.headers).get(accountMcpScopeHeader);
      if (!scope) return preceding(resource, init);
      if (typeof init.body !== 'string') throw Error('MCP_CALL_UNAVAILABLE');
      const rpc = JSON.parse(init.body) as {
        method?: string;
        params?: { name?: string; _meta?: Record<string, unknown> };
      };
      if (rpc?.method !== 'tools/call') return preceding(resource, init);
      const call = active.getStore();
      if (
        !call ||
        call.sent ||
        call.endpoint !== url ||
        call.scope !== scope ||
        call.tool !== rpc.params?.name
      )
        throw Error('MCP_CALL_UNAVAILABLE');
      call.signal.throwIfAborted();
      call.sent = true;
      call.onSend();
      rpc.params._meta = {
        ...rpc.params._meta,
        [accountMcpCallKey]: call.proof,
      };
      return call.receive(
        await preceding(resource, {
          ...init,
          body: JSON.stringify(rpc),
          redirect: 'error',
          signal: AbortSignal.any([
            call.signal,
            ...(init.signal ? [init.signal] : []),
          ]),
        }),
      );
    };
    installation = { fetch, preceding };
    globalThis.fetch = fetch;
  }
  let disposed = false;
  return {
    call<T>(
      input: Omit<NativeCall, 'sent' | 'endpoint'>,
      dispatch: () => Promise<T>,
    ) {
      if (disposed) throw Error('MCP_CALL_UNAVAILABLE');
      return active.run({ ...input, endpoint: href, sent: false }, dispatch);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      const count = endpoints.get(href) ?? 1;
      if (count > 1) endpoints.set(href, count - 1);
      else endpoints.delete(href);
      if (installation && !endpoints.size) {
        if (globalThis.fetch === installation.fetch)
          globalThis.fetch = installation.preceding;
        installation = undefined;
      }
    },
  };
}
