import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { NextRequest } from 'next/server';
import { expect, vi } from 'vitest';
import { POST } from '../app/api/v1/memories/check/route';
import * as buildIdentity from '../../../packages/database/src/service-build-identity.ts';

// Only supply the request-local Next cookie carrier. The route authenticates
// the opaque session against the same isolated PG schema as the rc.2 owner.
const requests = new AsyncLocalStorage<NextRequest>();
vi.mock('next/headers', () => ({
  cookies: async () => requests.getStore()!.cookies,
}));

export async function startReceiptServer() {
  const path = '/api/v1/memories/check';
  const server = createServer((incoming, outgoing) => {
    void (async () => {
      if (incoming.url !== path || incoming.method !== 'POST')
        throw Error('Unexpected receipt request');
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const request = new NextRequest(origin + path, {
        method: 'POST',
        headers: incoming.headers as Record<string, string>,
        body: Buffer.concat(chunks),
      });
      const response = await requests.run(request, () => POST(request));
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    })().catch((error) => outgoing.destroy(error));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('No HTTP listener');
  const origin = 'http://127.0.0.1:' + addr.port;
  return {
    async check(
      login: { token: string; id: string },
      organizationId: string,
      workspaceId: string,
      instanceId: string,
      reference: string,
    ) {
      expect(vi.isMockFunction(buildIdentity.readServiceBuildIdentity)).toBe(
        false,
      );
      expect(await buildIdentity.readServiceBuildIdentity('worker')).toBeNull();
      const response = await fetch(origin + path, {
        method: 'POST',
        headers: {
          origin,
          cookie: 'allrice_session=' + login.token,
          'x-allrice-organization-id': organizationId,
          'x-allrice-workspace-id': workspaceId,
          'x-allrice-expected-session-id': login.id,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ workspaceId, instanceId, reference }),
        signal: AbortSignal.timeout(5000),
      });
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      return { status: response.status, body: await response.json() };
    },
    async close() {
      const closed = once(server, 'close');
      server.close();
      await closed;
    },
  };
}
