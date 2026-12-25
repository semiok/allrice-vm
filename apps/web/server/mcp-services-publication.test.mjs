import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { createServer, get } from 'node:http';
import { deferMcpServicesHttpReply } from '@allrice/database/mcp-services';
import { expect, it } from 'vitest';
import { handleMcpServicesHttpPublication } from './mcp-services-publication.mjs';

it('publishes HTML through ServerResponse only after admission and drops a disconnected response', async () => {
  const scenario = () => ({
    started: Promise.withResolvers(),
    release: Promise.withResolvers(),
    settled: Promise.withResolvers(),
    closed: Promise.withResolvers(),
    writes: 0,
  });
  const admitted = scenario();
  const abandoned = scenario();
  const body = '<html><p>Fixture authorization receipt</p></html>';
  const csp = "default-src 'none'";
  const server = createServer((request, response) => {
    const exchange = request.url.endsWith('?abandon') ? abandoned : admitted;
    const end = response.end.bind(response);
    response.end = (...args) => {
      exchange.writes++;
      return end(...args);
    };
    response.once('close', exchange.closed.resolve);
    return handleMcpServicesHttpPublication(request, response, () => {
      const deferred = deferMcpServicesHttpReply(async (send) => {
        await exchange.release.promise;
        send({
          status: 202,
          body,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': csp,
          },
        });
        exchange.settled.resolve();
      });
      response.writeHead(200, {
        'content-type': 'application/json',
        'content-length': '0',
      });
      response.flushHeaders();
      response.end();
      exchange.started.resolve({ deferred, headersSent: response.headersSent });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/api/v1/mcp/oauth/feishu/callback`;
  const kept = get(url);
  let dropped;
  try {
    const incoming = once(kept, 'response');
    expect(await admitted.started.promise).toEqual({
      deferred: true,
      headersSent: false,
    });
    expect(admitted.writes).toBe(0);
    admitted.release.resolve();
    const [reply] = await incoming;
    const chunks = [];
    for await (const chunk of reply) chunks.push(chunk);
    expect(reply.statusCode).toBe(202);
    expect(reply.headers).toMatchObject({
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': csp,
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
    });
    expect(Buffer.concat(chunks).toString()).toBe(body);
    expect(admitted.writes).toBe(1);

    dropped = get(`${url}?abandon`);
    const disconnected = once(dropped, 'error');
    expect(await abandoned.started.promise).toEqual({
      deferred: true,
      headersSent: false,
    });
    dropped.destroy();
    await abandoned.closed.promise;
    expect((await disconnected)[0]).toMatchObject({ code: 'ECONNRESET' });
    abandoned.release.resolve();
    await abandoned.settled.promise;
    expect(abandoned.writes).toBe(0);
  } finally {
    admitted.release.resolve();
    abandoned.release.resolve();
    kept.destroy();
    dropped?.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
