import { AsyncLocalStorage } from 'node:async_hooks';

// The provider can perform a second HTTP request within a single llm/stream.
// Install before boot, but authorize only requests inside the model scope.
export function installModelFetchAuthority() {
  const scope = new AsyncLocalStorage();
  const fetch = globalThis.fetch;
  globalThis.fetch = async (request, init) => {
    const check = scope.getStore();
    if (check) await check(init?.signal ?? request?.signal);
    return fetch(request, init);
  };
  return scope;
}

// The public DSH middleware also covers native compaction and model retries.
export function installContentGuard(ctx, bridge, modelFetchAuthority) {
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
    const steps = modelFetchAuthority.run(check, () =>
      next()[Symbol.asyncIterator](),
    );
    try {
      for (;;) {
        const step = await modelFetchAuthority.run(check, () => steps.next());
        if (step.done) return;
        yield step.value;
      }
    } finally {
      await modelFetchAuthority.run(check, () => steps.return?.());
    }
  });
}
