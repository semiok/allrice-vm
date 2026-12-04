import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import {
  openBrandMediaRelay,
  type BrandMediaRelay,
} from './brand-media-egress.js';

it.each(['account login', 'provider grant'])(
  'refuses an expired %s before any HTTP bytes are sent',
  async (expired) => {
    const receivedRequest = vi.fn();
    const provider = createServer(receivedRequest);
    let accepted = false;
    provider.on('connection', () => {
      accepted = true;
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const target = `http://127.0.0.1:${(provider.address() as { port: number }).port}/image`;
    const assertCurrent = vi.fn(() => {
      expect(accepted).toBe(true);
      if (expired === 'account login')
        throw Error('fixture authorization expired');
    });
    const relay = await openBrandMediaRelay(
      [target],
      (send) => send(assertCurrent),
      undefined,
      { once: true },
    );
    try {
      const received = await new Promise<[number | undefined, unknown]>(
        (resolve, reject) => {
          const local = request(
            {
              socketPath: relay.descriptor.socketPath,
              method: 'POST',
              path: '/',
              headers: {
                'x-allrice-provider-target': target,
                'x-allrice-provider-token': relay.descriptor.token,
                ...(expired === 'provider grant' && {
                  authorization: `Bearer fixture.${Buffer.from(JSON.stringify({ exp: 1 })).toString('base64url')}.fixture`,
                }),
              },
            },
            (response) => {
              response.on('end', () =>
                resolve([
                  response.statusCode,
                  response.headers['x-allrice-send-denied'],
                ]),
              );
              response.resume();
            },
          );
          local.on('error', reject);
          local.end('{"prompt":"synthetic image"}');
        },
      );
      expect(received).toEqual([403, 'before-send']);
      expect(accepted).toBe(true);
      expect(assertCurrent).toHaveBeenCalledTimes(
        expired === 'account login' ? 1 : 0,
      );
      expect(receivedRequest).not.toHaveBeenCalled();
    } finally {
      await relay.close();
      provider.closeAllConnections();
      await new Promise<void>((done) => provider.close(() => done()));
    }
  },
);

it('writes an authorized POST under the send guard, releases before response, and denies the next POST', async () => {
  let finishResponse!: () => void;
  const responseReady = new Promise<void>((resolve) => {
    finishResponse = resolve;
  });
  const provider = vi.fn();
  const upstream = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    provider(request.url, Buffer.concat(chunks).toString());
    await responseReady;
    response.end('synthetic answer');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const endpoint = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/model`;
  let authorized = true;
  let leftGuard = false;
  const relay = await openBrandMediaRelay([endpoint], async (send) => {
    if (!authorized) throw Error('revoked');
    await send();
    leftGuard = true;
  });
  const path = new URL(
    '../../dsh/allrice-brand-media-relay.mjs',
    import.meta.url,
  ).href;
  const { relayBrandMediaPost } = (await import(path)) as {
    relayBrandMediaPost(
      relay: BrandMediaRelay,
      endpoint: string,
      init: RequestInit,
    ): Promise<Response>;
  };
  const options = { method: 'POST', body: 'synthetic request' };
  try {
    const result = relayBrandMediaPost(relay.descriptor, endpoint, options);
    void result.catch(() => {});
    await expect.poll(() => leftGuard).toBe(true);
    authorized = false;
    await expect(
      relayBrandMediaPost(relay.descriptor, endpoint, options),
    ).rejects.toThrow('BRAND_MEDIA_SEND_DENIED');
    finishResponse();
    expect(await (await result).text()).toBe('synthetic answer');
    expect(provider).toHaveBeenCalledExactlyOnceWith('/model', options.body);
  } finally {
    finishResponse();
    await relay.close();
    upstream.closeAllConnections();
    await new Promise<void>((done) => upstream.close(() => done()));
  }
});

it('holds the guard until a partially written request is closed, then fences further sends', async () => {
  const arrived = vi.fn();
  const provider = createServer((incoming) => {
    incoming.on('error', () => {});
    incoming.once('data', arrived);
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const endpoint = `http://127.0.0.1:${(provider.address() as { port: number }).port}/model`;
  const completed = vi.fn();
  const closed = vi.fn();
  const relay = await openBrandMediaRelay([endpoint], async (send) => {
    try {
      await send();
      completed();
    } finally {
      closed();
    }
  });
  const local = request({
    socketPath: relay.descriptor.socketPath,
    method: 'POST',
    path: '/',
    headers: {
      'x-allrice-provider-target': endpoint,
      'x-allrice-provider-token': relay.descriptor.token,
    },
  });
  const localClosed = new Promise<void>((resolve) =>
    local.once('close', resolve),
  );
  local.on('error', () => local.destroy());
  try {
    local.write('synthetic partial request');
    await expect.poll(() => arrived.mock.calls.length).toBe(1);
    expect(closed).not.toHaveBeenCalled();
    local.destroy();
    await localClosed;
    await expect.poll(() => closed.mock.calls.length).toBe(1);
    expect(completed).not.toHaveBeenCalled();
    const response = await new Promise<number | undefined>(
      (resolve, reject) => {
        const next = request(
          {
            socketPath: relay.descriptor.socketPath,
            method: 'POST',
            path: '/',
            headers: {
              'x-allrice-provider-target': endpoint,
              'x-allrice-provider-token': relay.descriptor.token,
            },
          },
          (result) => {
            result.resume();
            resolve(result.statusCode);
          },
        );
        next.once('error', reject);
        next.end('must stay local');
      },
    );
    expect(response).toBe(403);
    expect(arrived).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
  } finally {
    local.destroy();
    await relay.close();
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
  }
});
