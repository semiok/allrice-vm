import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { URLSearchParams } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sidebarBrowserViewerReplaced } from '@allrice/contracts';
import { createSidebarBrowserGateway } from './sidebar-browser.mjs';

const fixture = vi.hoisted(() => ({
  tenant: '',
  fence: 3,
  revoke: undefined,
  observed: 0,
  expiresAt: Infinity,
  observe: undefined,
}));
vi.mock('@allrice/contracts', async (original) => ({
  ...(await original()),
  sidebarBrowserHeartbeatMs: 75,
}));
vi.mock('@allrice/database', () => {
  const throughCommit = () => fixture.observe?.() ?? Promise.resolve();
  return {
    readAuthenticatedStreamSession: async (_token, scope) =>
      scope.organizationId === fixture.tenant
        ? {
            context: {
              ...scope,
              sessionId: 'login',
              actor: { type: 'user', id: 'owner' },
            },
            expiresAt: new Date(fixture.expiresAt),
          }
        : null,
    requireDEntryNativeIdentity: async (_context, selection) => selection,
    readDEntrySidebarBrowser: async (_identity, _login, target) =>
      target.fence === fixture.fence ? { watch: {} } : null,
    subscribeDEntryScopedChanges: async (
      _identity,
      _login,
      _signal,
      changed,
    ) => {
      fixture.revoke = changed;
      return { close() {}, throughCommit };
    },
  };
});

const listening = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};
const closeServer = (server) => new Promise((resolve) => server.close(resolve));

describe('sidebar browser Web host transport', () => {
  afterEach(() => vi.unstubAllEnvs());
  it(
    'proves tenant, fence, authority withdrawal, and both session deadlines',
    { timeout: 12_000 },
    async () => {
      vi.stubEnv('ALLRICE_SIDEBAR_BROWSER_ENABLED', '1');
      fixture.tenant = randomUUID();
      fixture.expiresAt = Date.now() + 60_000;
      const workerHttp = createServer();
      const carrier = new WebSocketServer({ server: workerHttp });
      const upstream = await listening(workerHttp);
      vi.stubEnv('ALLRICE_WORKER_INTERNAL_URL', `http://127.0.0.1:${upstream}`);
      const portalMethods = [];
      let portalDeadline;
      const web = createServer((request, response) => {
        portalMethods.push(request.method);
        if (portalDeadline) {
          response.setHeader('x-allrice-sidebar-portal-subject', 'owner');
          response.setHeader(
            'x-allrice-sidebar-portal-deadline',
            portalDeadline,
          );
        }
        response.writeHead(204).end();
      });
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
        peer.on('message', (payload) => {
          const message = JSON.parse(payload.toString());
          if (message.kind === 'input') {
            peer.send(
              JSON.stringify({
                kind: 'ack',
                seq: message.seq,
                unrecognized: 'protected fixture marker',
              }),
            );
            return;
          }
          const bytes = Buffer.from([0, 0, 0, fixture.fence, 0xff, 0xd8]);
          peer.send(bytes);
          if (message.kind === 'both')
            peer.send(JSON.stringify({ kind: 'state', view: 'protected' }));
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
      function connect(
        patch = {},
        origin = `http://127.0.0.1:${port}`,
        options = {},
      ) {
        const query = new URLSearchParams({ ...settings, ...patch });
        return new WebSocket(
          `ws://127.0.0.1:${port}/api/v1/d-entry/sidebar-browser?${query}`,
          {
            ...options,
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
        const pendingScreen = Promise.withResolvers();
        const releaseScreen = Promise.withResolvers();
        fixture.observe = async () => {
          pendingScreen.resolve();
          await releaseScreen.promise;
        };
        try {
          socket.send(JSON.stringify({ kind: 'both' }));
          await pendingScreen.promise;
          for (let seq = 1; seq <= 72; seq++) {
            const received = once(socket, 'message');
            socket.send(JSON.stringify({ kind: 'input', seq }));
            const [reply, binary] = await received;
            expect(binary).toBe(false);
            expect(JSON.parse(reply.toString())).toEqual({ kind: 'ack', seq });
          }
          const disconnected = once(socket, 'close');
          fixture.revoke();
          await disconnected;
          expect(socket.readyState).toBe(WebSocket.CLOSED);
        } finally {
          releaseScreen.resolve();
          fixture.observe = undefined;
        }

        const replaced = connect();
        const workerConnection = once(carrier, 'connection');
        await once(replaced, 'open');
        const [workerPeer] = await workerConnection;
        const replacedClose = once(replaced, 'close');
        workerPeer.close(sidebarBrowserViewerReplaced);
        expect((await replacedClose)[0]).toBe(sidebarBrowserViewerReplaced);

        const halfOpen = connect({}, undefined, { autoPong: false });
        const halfOpenClose = once(halfOpen, 'close');
        await once(halfOpen, 'open');
        await once(halfOpen, 'ping');
        expect((await halfOpenClose)[0]).toBe(1006);

        // Both peers send protected output concurrently under one feed. The
        // two handshake witnesses are separate from the one egress witness.
        const pair = [connect(), connect({ id: randomUUID() })];
        await Promise.all(pair.map((peer) => once(peer, 'open')));
        let witnesses = 0;
        fixture.observe = async () => {
          witnesses++;
        };
        const replies = pair.map((peer) => once(peer, 'message'));
        for (const peer of pair) peer.send(JSON.stringify({ kind: 'ready' }));
        await Promise.all(replies);
        expect(witnesses).toBe(1);
        for (const peer of pair) peer.terminate();
        fixture.observe = undefined;

        for (const expiry of ['login', 'portal']) {
          const deadline = Date.now() + 1200;
          fixture.expiresAt =
            expiry === 'login' ? deadline : Date.now() + 60_000;
          portalDeadline = expiry === 'portal' ? deadline : undefined;
          const expiring = connect();
          const expired = once(expiring, 'close');
          const protectedMessages = [];
          expiring.on('message', (data) => protectedMessages.push(data));
          await once(expiring, 'open');
          const queued = Promise.withResolvers();
          const release = Promise.withResolvers();
          fixture.observe = async () => {
            queued.resolve();
            await release.promise;
          };
          try {
            expiring.send(JSON.stringify({ kind: 'both' }));
            await queued.promise;
            expect((await expired)[0]).toBe(1006);
            expect(Date.now()).toBeGreaterThanOrEqual(deadline);
            expect(protectedMessages).toEqual([]);
          } finally {
            release.resolve();
            fixture.observe = undefined;
            expiring.terminate();
          }
        }
        expect(portalMethods).toEqual(Array(9).fill('HEAD'));
      } finally {
        await gateway.close();
        for (const socket of carrier.clients) socket.terminate();
        carrier.close();
        await Promise.all([closeServer(web), closeServer(workerHttp)]);
      }
    },
  );
});
