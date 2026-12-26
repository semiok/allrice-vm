/* global Request */
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { URL, URLSearchParams } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  accountDisabledSocketCode,
  sidebarBrowserViewerReplaced,
} from '@allrice/contracts';
import { createSidebarBrowserGateway } from './sidebar-browser.mjs';
import { HEAD } from '../app/api/v1/d-entry/sidebar-browser/route.ts';
import { resolvePortal } from '../lib/portal/config.ts';
import {
  createPortalSession,
  portalSessionCookieName,
} from '../lib/portal/session.ts';

const fixture = vi.hoisted(() => ({
  tenant: '',
  fence: 3,
  revoke: undefined,
  observed: 0,
  expiresAt: Infinity,
  observe: undefined,
  accountKind: undefined,
  publish: undefined,
  pendingTarget: undefined,
  frozenLogin: undefined,
  loginSessionId: '9f60f147-c09c-49da-8d5f-934bd7fc6c08',
  denialBatches: [],
}));
vi.mock('@allrice/contracts', async (original) => ({
  ...(await original()),
  sidebarBrowserHeartbeatMs: 75,
}));
vi.mock('@allrice/database', async (original) => {
  const throughCommit = () => fixture.observe?.() ?? Promise.resolve();
  return {
    ...(await original()),
    browserControlEnabled: () => true,
    readAccountDisabledLogin: async () => fixture.frozenLogin,
    readAccountDisabledLogins: async (logins) => {
      fixture.denialBatches.push(logins);
      return new Set(
        logins
          .map(({ loginSessionId }) => loginSessionId)
          .filter((id) => id === fixture.frozenLogin),
      );
    },
    publishDEntrySidebarFrames: async (frames, _signal, enqueue) => {
      const current =
        fixture.publish?.(frames) ??
        new Set(frames.map(({ loginSessionId }) => loginSessionId));
      const allowed = new Set(),
        pending = new Set();
      for (const [index, { id, loginSessionId }] of frames.entries()) {
        if (!current.has(loginSessionId)) continue;
        (id === fixture.pendingTarget ? pending : allowed).add(index);
      }
      enqueue(current, { allowed, pending }, () => {});
    },
    readAuthenticatedStreamSession: async (_token, scope, kind) => {
      fixture.accountKind = kind;
      return scope.organizationId === fixture.tenant
        ? {
            context: {
              ...scope,
              sessionId: fixture.loginSessionId,
              actor: { type: 'user', id: 'owner' },
            },
            expiresAt: new Date(fixture.expiresAt),
          }
        : null;
    },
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
  afterEach(() => {
    fixture.publish = fixture.frozenLogin = undefined;
    fixture.pendingTarget = undefined;
    vi.unstubAllEnvs();
  });

  it.each([
    ['allrice.bplabs.xyz', 'employee'],
    ['allrice-admin.bplabs.xyz', 'platform_admin'],
    ['allrice-snow.bplabs.xyz', 'employee'],
  ])(
    'keeps portal authentication on the original %s host',
    async (host, kind) => {
      vi.stubEnv('ALLRICE_SIDEBAR_BROWSER_ENABLED', '1');
      vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', '1');
      vi.stubEnv(
        'ALLRICE_PORTAL_SESSION_SECRET',
        'synthetic-sidebar-test-secret'.repeat(2),
      );
      vi.stubEnv('ALLRICE_LOCAL_PORTAL', 'unified');
      fixture.tenant = randomUUID();
      fixture.expiresAt = Date.now() + 60_000;
      fixture.accountKind = undefined;
      fixture.observe = undefined;
      const workerHttp = createServer();
      const carrier = new WebSocketServer({ server: workerHttp });
      const upstream = await listening(workerHttp);
      vi.stubEnv('ALLRICE_WORKER_INTERNAL_URL', `http://127.0.0.1:${upstream}`);
      const received = [];
      const web = createServer((request, response) => {
        received.push({ host: request.headers.host, method: request.method });
        const access = HEAD(
          new Request(new URL(request.url, 'http://127.0.0.1'), {
            method: request.method,
            headers: {
              host: request.headers.host,
              cookie: request.headers.cookie,
            },
          }),
        );
        response
          .writeHead(access.status, Object.fromEntries(access.headers))
          .end();
      });
      const port = await listening(web);
      const gateway = createSidebarBrowserGateway({
        port,
        browserSession: () => 'synthetic-login',
      });
      web.on(
        'upgrade',
        (request, socket, head) => void gateway.upgrade(request, socket, head),
      );
      const workspaceId = randomUUID();
      const query = new URLSearchParams({
        organizationId: fixture.tenant,
        workspaceId,
        employeeInstanceId: randomUUID(),
        threadId: randomUUID(),
        id: randomUUID(),
        fence: String(fixture.fence),
      });
      const open = (portalCookie) =>
        new WebSocket(
          `ws://127.0.0.1:${port}/api/v1/d-entry/sidebar-browser?${query}`,
          {
            origin: `https://${host}`,
            headers: {
              host,
              cookie: `allrice_session=synthetic-login${portalCookie ? `; ${portalSessionCookieName}=${portalCookie}` : ''}`,
            },
          },
        );
      const portal = resolvePortal(host);
      try {
        if (portal) {
          const denied = open();
          await new Promise((resolve, reject) => {
            denied.once('error', resolve);
            denied.once('open', () =>
              reject(Error('Restricted portal opened without its session')),
            );
          });
          expect(fixture.accountKind).toBeUndefined();
          expect(carrier.clients.size).toBe(0);
        }
        const cookie =
          portal &&
          createPortalSession({
            portal,
            subject: 'owner',
            organizationId: fixture.tenant,
            workspaceId,
          }).value;
        const socket = open(cookie);
        await once(socket, 'open');
        expect(fixture.accountKind).toBe(kind);
        expect(received).toEqual(
          Array(portal ? 2 : 1).fill({ host, method: 'HEAD' }),
        );
        const closed = once(socket, 'close');
        socket.terminate();
        await closed;
      } finally {
        await gateway.close();
        for (const socket of carrier.clients) socket.terminate();
        carrier.close();
        await Promise.all([closeServer(web), closeServer(workerHttp)]);
      }
    },
  );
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
                ...(message.input?.type === 'zoom' && {
                  viewport: { width: 390, height: 780, viewportRevision: 2 },
                }),
                unrecognized: 'protected fixture marker',
              }),
            );
            return;
          }
          const bytes = Buffer.from([
            0,
            0,
            0,
            fixture.fence,
            0,
            0,
            0,
            1,
            0xff,
            0xd8,
          ]);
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
        expect(frame.readUInt32BE(4)).toBe(1);
        const zoom = once(socket, 'message');
        socket.send(
          JSON.stringify({
            kind: 'input',
            seq: 1,
            input: { type: 'zoom', scale: 1.25 },
            viewportRevision: 1,
          }),
        );
        const [zoomAck, zoomBinary] = await zoom;
        expect(zoomBinary).toBe(false);
        expect(JSON.parse(zoomAck.toString())).toMatchObject({
          kind: 'ack',
          seq: 1,
          viewport: { width: 390, height: 780, viewportRevision: 2 },
        });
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

        const frozen = connect();
        await once(frozen, 'open');
        const queued = Promise.withResolvers();
        const allowEgress = Promise.withResolvers();
        fixture.observe = async () => {
          queued.resolve();
          await allowEgress.promise;
        };
        const deliveredAfterFreeze = [];
        frozen.on('message', (message) => deliveredAfterFreeze.push(message));
        try {
          frozen.send(JSON.stringify({ kind: 'both' }));
          await queued.promise;
          fixture.frozenLogin = fixture.loginSessionId;
          fixture.publish = () => new Set();
          const closed = once(frozen, 'close');
          allowEgress.resolve();
          const [code, reason] = await closed;
          expect(code).toBe(accountDisabledSocketCode);
          expect(reason.toString()).toBe(fixture.frozenLogin);
          expect(deliveredAfterFreeze).toEqual([]);
        } finally {
          fixture.publish = fixture.frozenLogin = fixture.observe = undefined;
          allowEgress.resolve();
        }

        const interrupted = connect();
        const frozenWorker = once(carrier, 'connection');
        await once(interrupted, 'open');
        const [frozenPeer] = await frozenWorker;
        fixture.frozenLogin = fixture.loginSessionId;
        const interruptedClose = once(interrupted, 'close');
        // Worker sees the freeze first and terminates before Web's listener.
        frozenPeer.terminate();
        const [freezeCode, freezeLogin] = await interruptedClose;
        expect(freezeCode).toBe(accountDisabledSocketCode);
        expect(freezeLogin.toString()).toBe(fixture.loginSessionId);
        fixture.frozenLogin = undefined;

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
        try {
          fixture.pendingTarget = settings.id;
          const receivedWhilePending = [];
          pair[0].on('message', (value) => receivedWhilePending.push(value));
          const unaffected = once(pair[1], 'message');
          pair[0].send(JSON.stringify({ kind: 'both' }));
          pair[1].send(JSON.stringify({ kind: 'ready' }));
          expect((await unaffected)[1]).toBe(true);
          expect(receivedWhilePending).toEqual([]);
          expect(pair[0].readyState).toBe(WebSocket.OPEN);
          const unwound = once(pair[0], 'message');
          fixture.pendingTarget = undefined;
          expect(JSON.parse((await unwound)[0].toString())).toEqual({
            kind: 'state',
            view: 'protected',
          });

          fixture.frozenLogin = fixture.loginSessionId;
          fixture.publish = () => new Set();
          fixture.denialBatches.length = 0;
          const closes = pair.map((peer) => once(peer, 'close'));
          for (const peer of pair) peer.send(JSON.stringify({ kind: 'ready' }));
          expect((await Promise.all(closes)).map(([code]) => code)).toEqual([
            accountDisabledSocketCode,
            accountDisabledSocketCode,
          ]);
          expect(fixture.denialBatches).toEqual([
            [
              {
                loginSessionId: fixture.loginSessionId,
                personId: 'owner',
              },
            ],
          ]);
        } finally {
          for (const peer of pair) peer.terminate();
          fixture.publish = fixture.frozenLogin = fixture.observe = undefined;
          fixture.pendingTarget = undefined;
        }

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
        expect(portalMethods).toEqual(Array(11).fill('HEAD'));
      } finally {
        await gateway.close();
        for (const socket of carrier.clients) socket.terminate();
        carrier.close();
        await Promise.all([closeServer(web), closeServer(workerHttp)]);
      }
    },
  );
});
