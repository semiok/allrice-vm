import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { deferMcpServicesHttpReply } from '@allrice/database/mcp-services';
import { expect, it } from 'vitest';
import { handleMcpServicesHttpPublication } from './mcp-services-publication.mjs';

const receipts = '/api/v1/me/mcp-services/feishu/receipts';
const receipt = `${receipts}/c34698b2-45c6-4bc6-849e-ce24e5e7b4c6`;

it.each([
  ['GET', '/api/v1/mcp/oauth/feishu/callback'],
  [
    'GET',
    '/api/v1/admin/organizations/391fc62f-0174-407c-9ff2-9fbf493614f7/feishu-app',
  ],
  ['GET', receipts],
  ['GET', receipt],
  ['POST', receipt],
])(
  '%s %s waits for admission and drops a disconnected response',
  verifyPublication,
);

async function verifyPublication(method, path) {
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
      exchange.started.resolve({
        deferred,
        headersSent: response.headersSent,
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}${path}`;
  const sendRequest = (url) => request(url, { method }).end();
  const kept = sendRequest(url);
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

    dropped = sendRequest(`${url}?abandon`);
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
}
