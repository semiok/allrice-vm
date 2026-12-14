import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { URLSearchParams } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSidebarBrowserGateway } from './sidebar-browser.mjs';

const fixture = vi.hoisted(() => ({
  tenant: '',
  fence: 3,
  revoke: undefined,
  observed: 0,
}));
vi.mock('@allrice/database', () => ({
  authenticateSession: async (_token, scope) =>
    scope.organizationId === fixture.tenant ? { sessionId: 'login' } : null,
  requireDEntryNativeIdentity: async (_context, selection) => selection,
  readDEntrySidebarBrowser: async (_identity, _login, target) =>
    target.fence === fixture.fence ? { watch: {} } : null,
  subscribeDEntryScopedChanges: async (_identity, _login, _signal, changed) => {
    fixture.revoke = changed;
    return { close() {}, async throughCommit() {} };
  },
}));

const listening = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};
const closeServer = (server) => new Promise((resolve) => server.close(resolve));

describe('sidebar browser Web host transport', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('proves tenant and fence and cuts off a live viewer on authority withdrawal', async () => {
    vi.stubEnv('ALLRICE_SIDEBAR_BROWSER_ENABLED', '1');
    fixture.tenant = randomUUID();
    const workerHttp = createServer();
    const carrier = new WebSocketServer({ server: workerHttp });
    const upstream = await listening(workerHttp);
    vi.stubEnv('ALLRICE_WORKER_INTERNAL_URL', `http://127.0.0.1:${upstream}`);
    const web = createServer((_request, response) => response.end('{}'));
    const port = await listening(web);
    const gateway = createSidebarBrowserGateway({
      port,
      browserSession: () => 'synthetic-login-token',
    });
    web.on(
      'upgrade',
      (req, socket, head) => void gateway.upgrade(req, socket, head),
    );
    carrier.on('connection', (peer, req) => {
      fixture.observed++;
      expect(req.headers.authorization).toBe('Bearer synthetic-login-token');
      peer.on('message', () => {
        const bytes = Buffer.from([0, 0, 0, fixture.fence, 0xff, 0xd8]);
        peer.send(bytes);
      });
    });
    const settings = {
      organizationId: fixture.tenant,
      workspaceId: randomUUID(),
      employeeInstanceId: randomUUID(),
      threadId: randomUUID(),
      id: randomUUID(),
      fence: String(fixture.fence),
    };
    function connect(patch = {}, origin = `http://127.0.0.1:${port}`) {
      const query = new URLSearchParams({ ...settings, ...patch });
      return new WebSocket(
        `ws://127.0.0.1:${port}/api/v1/d-entry/sidebar-browser?${query}`,
        {
          origin,
          headers: { cookie: 'allrice_session=synthetic-login-token' },
        },
      );
    }
    try {
      for (const invalid of [
        () => connect({}, 'https://not-the-workbench.test'),
        () => connect({ organizationId: randomUUID() }),
        () => connect({ fence: '2' }),
      ]) {
        const socket = invalid();
        await new Promise((resolve, reject) => {
          socket.once('error', resolve);
          socket.once('open', () => reject(Error('invalid peer accepted')));
        });
      }
      expect(fixture.observed).toBe(0);
      const socket = connect();
      await once(socket, 'open');
      socket.send(JSON.stringify({ kind: 'ready' }));
      const [frame, binary] = await once(socket, 'message');
      expect(binary).toBe(true);
      expect(frame.readUInt32BE()).toBe(fixture.fence);
      const disconnected = once(socket, 'close');
      fixture.revoke();
      await disconnected;
      expect(socket.readyState).toBe(WebSocket.CLOSED);
    } finally {
      await gateway.close();
      for (const socket of carrier.clients) socket.terminate();
      carrier.close();
      await Promise.all([closeServer(web), closeServer(workerHttp)]);
    }
  });
});
