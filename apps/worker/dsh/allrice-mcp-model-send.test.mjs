/* global fetch, Response */
import { afterEach, expect, it, vi } from 'vitest';
import {
  installMcpModelSendFence,
  withMcpModelSendFence,
} from './allrice-mcp-model-send.mjs';

afterEach(() => vi.unstubAllGlobals());

it('denies a Provider resend after revocation during one native stream', async () => {
  const sent = vi.fn(async () => new Response('synthetic'));
  vi.stubGlobal('fetch', sent);
  installMcpModelSendFence();
  let allowed = true;
  const verify = vi.fn(async () => {
    if (!allowed) throw Error('MCP_MODEL_AUTHORITY_CHANGED');
  });
  const model = 'https://model.example.test/v1/messages';
  const payload = { method: 'POST', body: '{"system":"synthetic metadata"}' };
  const stream = withMcpModelSendFence(async function* () {
    // A native image preparation or refresh does not contain the model prompt.
    await fetch('https://model.example.test/v1/files', { method: 'POST' });
    yield await fetch(model, payload);
    yield await fetch(model, payload);
  }, verify);

  expect((await stream.next()).done).toBe(false);
  expect(verify).toHaveBeenCalledTimes(1);
  allowed = false;
  await expect(stream.next()).rejects.toThrow('MCP_MODEL_AUTHORITY_CHANGED');
  expect(verify).toHaveBeenCalledTimes(2);
  expect(sent).toHaveBeenCalledTimes(2);
  expect(sent).toHaveBeenLastCalledWith(model, payload);
});
