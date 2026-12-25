import { AsyncLocalStorage } from 'node:async_hooks';
import { URL } from 'node:url';

const sends = new AsyncLocalStorage();

/** The native adapter may rebuild an image request or retry inside one stream.
 * Check every model payload, without owning the Provider's retry or upload. */
export function installMcpModelSendFence() {
  const fetch = globalThis.fetch;
  globalThis.fetch = async (request, init) => {
    const verify = sends.getStore();
    if (verify) {
      const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
      const url = new URL(request?.url ?? request?.href ?? request);
      if (
        !['GET', 'HEAD', 'DELETE'].includes(method) &&
        url.href !== 'https://auth.openai.com/oauth/token' &&
        !url.pathname.endsWith('/files')
      ) {
        const signal = init?.signal ?? request?.signal;
        signal?.throwIfAborted();
        const validUntil = await verify();
        signal?.throwIfAborted();
        if (!Number.isSafeInteger(validUntil) || validUntil <= Date.now())
          throw Error('MCP_MODEL_AUTHORITY_EXPIRED');
      }
    }
    return fetch(request, init);
  };
}

export async function* withMcpModelSendFence(open, verify) {
  const source = sends.run(verify, () => open()[Symbol.asyncIterator]());
  try {
    for (;;) {
      const result = await sends.run(verify, () => source.next());
      if (result.done) return;
      yield result.value;
    }
  } finally {
    await sends.run(verify, () => source.return?.());
  }
}
