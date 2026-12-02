/* global Request, Response */
import { request as connect } from 'node:http';
import { Readable } from 'node:stream';

export async function relayBrandMediaPost(relay, input, init) {
  const request = new Request(input, init);
  if (request.method !== 'POST' || !request.body)
    throw Error('BRAND_MEDIA_POST_REQUIRED');
  const upstream = await new Promise((resolve, reject) => {
    const local = connect(
      {
        socketPath: relay.socketPath,
        method: 'POST',
        path: '/',
        headers: {
          ...Object.fromEntries(request.headers),
          'x-allrice-provider-target': request.url,
          'x-allrice-provider-token': relay.token,
        },
        signal: request.signal,
      },
      resolve,
    );
    local.once('error', reject);
    const body = Readable.fromWeb(request.body);
    body.once('error', (error) => local.destroy(error));
    local.once('close', () => body.destroy());
    body.pipe(local);
  });
  const denied = upstream.headers['x-allrice-send-denied'];
  if (denied) {
    upstream.resume();
    throw Error(
      denied === 'before-send'
        ? 'BRAND_MEDIA_SEND_DENIED'
        : 'BRAND_MEDIA_SEND_UNKNOWN',
    );
  }
  const status = upstream.statusCode;
  const headers = Object.entries(upstream.headers).flatMap(([name, value]) =>
    (Array.isArray(value) ? value : [value])
      .filter((v) => v !== undefined)
      .map((v) => [name, v]),
  );
  return new Response(
    [204, 205, 304].includes(status) ? null : Readable.toWeb(upstream),
    { status, headers },
  );
}
