/* global Response */
import { expect, it, vi } from 'vitest';
import {
  installContentGuard,
  installModelFetchAuthority,
} from './allrice-content-guard.mjs';

it('requires the Worker send relay for a guarded POST and leaves unrelated requests alone', async () => {
  const send = vi.fn(async () => new Response('ok'));
  vi.stubGlobal('fetch', send);
  try {
    const scope = installModelFetchAuthority();
    const ctx = { on: vi.fn() };
    const check = vi.fn(async () => ({ allowed: true }));
    installContentGuard(ctx, check, scope);

    const [hook, run] = ctx.on.mock.calls[0];
    expect(hook).toBe('llm/stream');
    const stream = run({ sessionId: 'exact-session' }, async function* () {
      yield await globalThis.fetch('https://model.test/complete', {
        method: 'POST',
        body: 'synthetic',
      });
    });
    await expect(stream.next()).rejects.toThrow('BRAND_MEDIA_SEND_DENIED');
    expect(check).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    await globalThis.fetch('https://unrelated.test');
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
