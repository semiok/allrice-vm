import { AsyncLocalStorage } from 'node:async_hooks';
import { URL } from 'node:url';
import { relayBrandMediaPost } from './allrice-brand-media-relay.mjs';

// The provider can perform a second HTTP request within a single llm/stream.
// Install before boot, but authorize only requests inside the model scope.
export function installModelFetchAuthority() {
  const scope = new AsyncLocalStorage();
  const fetch = globalThis.fetch;
  globalThis.fetch = async (request, init) => {
    const approved = scope.getStore();
    if (approved) {
      const url = new URL(request.url ?? request.href ?? request);
      // Native credential refresh and Files metadata reads do not carry
      // model context. All other payload sends use the fenced Worker port.
      if (
        url.href !== 'https://auth.openai.com/oauth/token' &&
        !['GET', 'HEAD', 'DELETE'].includes(
          (init?.method ?? request?.method ?? 'GET').toUpperCase(),
        )
      ) {
        if (!approved.relay) throw Error('BRAND_MEDIA_SEND_DENIED');
        return relayBrandMediaPost(approved.relay, request, init);
      }
    }
    return fetch(request, init);
  };
  return scope;
}

// The public DSH middleware also covers native compaction and model retries.
export function installContentGuard(
  ctx,
  bridge,
  modelFetchAuthority,
  relayForRun,
) {
  return ctx.on('llm/stream', async function* (options, next) {
    const check = async (signal) => {
      if (!options.sessionId)
        throw Error('employee_content_dispatch_unavailable');
      options.signal?.throwIfAborted();
      signal?.throwIfAborted();
      const receipt = await bridge(
        { nativeSessionId: options.sessionId },
        signal,
      );
      if (receipt?.allowed !== true)
        throw Error('employee_content_dispatch_unavailable');
      signal?.throwIfAborted();
      options.signal?.throwIfAborted();
    };
    await check(options.signal);
    if (!modelFetchAuthority) {
      yield* next();
      return;
    }
    const authority = { relay: relayForRun?.() };
    const steps = modelFetchAuthority.run(authority, () =>
      next()[Symbol.asyncIterator](),
    );
    try {
      for (;;) {
        const step = await modelFetchAuthority.run(authority, () =>
          steps.next(),
        );
        if (step.done) return;
        yield step.value;
      }
    } finally {
      await modelFetchAuthority.run(authority, () => steps.return?.());
    }
  });
}
