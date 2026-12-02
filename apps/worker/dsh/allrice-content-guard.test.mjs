/* global Response */
import { expect, it, vi } from 'vitest';
import {
  installContentGuard,
  installModelFetchAuthority,
} from './allrice-content-guard.mjs';

it('rechecks each HTTP attempt inside a single DSH stream and leaves unrelated requests alone', async () => {
  const send = vi.fn(async () => new Response('ok'));
  vi.stubGlobal('fetch', send);
  try {
    const scope = installModelFetchAuthority();
    const ctx = { on: vi.fn() };
    let allowed = true;
    const check = vi.fn(async () => ({ allowed }));
    installContentGuard(ctx, check, scope);

    const [hook, run] = ctx.on.mock.calls[0];
    expect(hook).toBe('llm/stream');
    const stream = run({ sessionId: 'exact-session' }, async function* () {
      yield await (await globalThis.fetch('https://model.test/first')).text();
      yield await (
        await globalThis.fetch('https://model.test/fallback')
      ).text();
    });
    expect(await stream.next()).toEqual({ done: false, value: 'ok' });
    allowed = false;
    await expect(stream.next()).rejects.toThrow(
      'employee_content_dispatch_unavailable',
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(3);

    await globalThis.fetch('https://unrelated.test');
    expect(send).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenCalledTimes(3);
  } finally {
    vi.unstubAllGlobals();
  }
});
