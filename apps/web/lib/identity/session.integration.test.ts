import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { signalFromNodeResponse } from 'next/dist/server/web/spec-extension/adapters/next-request.js';
import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';
import {
  closeDatabase,
  createSession,
  ensureBootstrapPortalPrincipal,
  getDatabase,
  hashOpaqueToken,
  pingDatabase,
  revokeSession,
} from '@allrice/database';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { GET as session } from '../../app/api/v1/auth/session/route';

const requestCookies = new AsyncLocalStorage<NextRequest['cookies']>();
vi.mock('next/headers', () => ({
  cookies: async () => requestCookies.getStore(),
}));

const integration =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;
type Reservation = Awaited<
  ReturnType<ReturnType<typeof getDatabase>['reserve']>
>;

integration('Web session reads on the ordinary PostgreSQL pool', () => {
  it('drops the disconnected login read before a saturated Web connection is free', async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownDatabase: true });
    const held = new Set<Reservation>();
    const entered = new Set<string>();
    const settled = new Map<string, number>();
    const disconnected = new Set<string>();
    const server = createServer((incoming, outgoing) => {
      const label = incoming.headers['x-probe'] as string;
      const signal = signalFromNodeResponse(outgoing);
      signal.addEventListener('abort', () => disconnected.add(label), {
        once: true,
      });
      const headers = new Headers({
        host: incoming.headers.host ?? '',
        cookie: incoming.headers.cookie ?? '',
        'x-allrice-organization-id':
          (incoming.headers['x-allrice-organization-id'] as string) ?? '',
        'x-allrice-workspace-id':
          (incoming.headers['x-allrice-workspace-id'] as string) ?? '',
      });
      for (const name of [
        'x-allrice-settings-scope',
        'x-allrice-expected-session-id',
        'x-allrice-expected-viewer-id',
      ]) {
        const value = incoming.headers[name];
        if (typeof value === 'string') headers.set(name, value);
      }
      const request = new NextRequest(
        new URL(incoming.url ?? '/', `http://${incoming.headers.host}`),
        { headers, signal },
      );
      entered.add(label);
      void requestCookies.run(request.cookies, async () => {
        try {
          const result = await session(request);
          settled.set(label, result.status);
          if (!outgoing.destroyed) {
            outgoing.writeHead(result.status, {
              'content-type': 'application/json',
            });
            outgoing.end(await result.text());
          }
        } catch {
          settled.set(label, 500);
          outgoing.destroy();
        }
      });
    });

    try {
      if (!fixture.databaseUrl) throw Error('Dedicated test database required');
      vi.stubEnv('DATABASE_URL', fixture.databaseUrl);
      vi.stubEnv('ALLRICE_SERVICE_ROLE', 'web');
      vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', '0');
      vi.stubEnv('ALLRICE_LOCAL_PORTAL', 'unified');
      const pool = getDatabase();
      expect(pool.options.max).toBe(5);
      const seedReader = async () => {
        const slug = `web-${randomUUID()}`;
        const account = await ensureBootstrapPortalPrincipal({
          organizationSlug: slug,
          organizationName: slug,
          workspaceSlug: 'default',
          workspaceName: 'Default',
          email: `${slug}@example.test`,
          displayName: slug,
          role: 'member',
        });
        const login = await createSession(account.user.id);
        return { account, login };
      };
      const abandoned = await seedReader();
      const live = await seedReader();
      const reads = [abandoned, live].map(({ account, login }) => ({
        tokenHash: hashOpaqueToken(login.token),
        bindings: new Set([account.user.id, account.workspaceId]),
        tokenSql: 0,
        sql: 0,
      }));
      let emptyQueries = 0;
      pool.options.debug = (_connection, statement, parameters) => {
        if (!statement.trim()) emptyQueries++;
        if (!/^\s*select\b/iu.test(statement)) return;
        for (const read of reads) {
          const readsToken = parameters.includes(read.tokenHash);
          if (readsToken && statement.includes('from allrice_sessions'))
            read.tokenSql++;
          if (
            readsToken ||
            parameters.some((value) => read.bindings.has(String(value)))
          )
            read.sql++;
        }
      };
      const borrowAll = async () => {
        const sessions = await Promise.all(
          Array.from({ length: 5 }, async () => {
            const connection = await pool.reserve();
            held.add(connection);
            const [row] = await connection<{ pid: number }[]>`
              select pg_backend_pid() as pid
            `;
            return { connection, pid: row!.pid };
          }),
        );
        expect(new Set(sessions.map(({ pid }) => pid)).size).toBe(5);
        return sessions;
      };
      const release = (connection: Reservation) => {
        held.delete(connection);
        connection.release();
      };
      const occupants = await borrowAll();
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string')
        throw Error('HTTP port missing');
      const url = `http://127.0.0.1:${address.port}/api/v1/auth/session`;
      const send = (
        label: string,
        { account, login }: typeof live,
        signal: AbortSignal,
        extraHeaders?: Record<string, string>,
      ) =>
        fetch(url, {
          signal,
          headers: {
            'x-probe': label,
            cookie: `allrice_session=${login.token}`,
            'x-allrice-organization-id': account.organizationId,
            'x-allrice-workspace-id': account.workspaceId,
            ...extraHeaders,
          },
        });
      const stop = new AbortController();
      const abandonedClient = send('abandoned', abandoned, stop.signal).catch(
        (error: unknown) => error,
      );
      const survived = send('live', live, AbortSignal.timeout(5_000));
      void survived.catch(() => {});
      await expect.poll(() => entered.size).toBe(2);
      expect(reads.map(({ sql }) => sql)).toEqual([0, 0]);
      stop.abort();
      expect(await abandonedClient).toMatchObject({ name: 'AbortError' });
      await expect.poll(() => disconnected.has('abandoned')).toBe(true);
      // Let the handler observe the real socket close before granting capacity.
      await delay(60);
      const cancelledBeforeRelease = settled.get('abandoned') === 499;
      const liveWasQueued = !settled.has('live');

      const releasedAt = performance.now();
      release(occupants[0]!.connection);
      const response = await survived;
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        context: {
          sessionId: live.login.id,
          actor: { id: live.account.user.id },
          workspaceId: live.account.workspaceId,
        },
      });
      const releaseToLiveMs = Number(
        (performance.now() - releasedAt).toFixed(2),
      );
      await expect.poll(() => settled.size).toBe(2);
      const tokenSql = reads.map((read) => read.tokenSql);
      const sql = reads.map((read) => read.sql);
      const wrongScope = await send(
        'wrong-scope',
        { ...live, account: { ...live.account, workspaceId: randomUUID() } },
        AbortSignal.timeout(5_000),
      );
      expect(wrongScope.status).toBe(403);
      await wrongScope.body?.cancel();
      const scopedMatch = await send(
        'scoped-match',
        live,
        AbortSignal.timeout(5_000),
        {
          'x-allrice-settings-scope': '1',
          'x-allrice-expected-session-id': live.login.id,
          'x-allrice-expected-viewer-id': live.account.user.id,
        },
      );
      expect(scopedMatch.status).toBe(200);
      expect(await scopedMatch.json()).toMatchObject({
        context: {
          sessionId: live.login.id,
          actor: { id: live.account.user.id },
          workspaceId: live.account.workspaceId,
        },
      });
      const scopedStaleSession = await send(
        'scoped-stale-session',
        live,
        AbortSignal.timeout(5_000),
        {
          'x-allrice-settings-scope': '1',
          'x-allrice-expected-session-id': randomUUID(),
          'x-allrice-expected-viewer-id': live.account.user.id,
        },
      );
      expect(scopedStaleSession.status).toBe(401);
      await scopedStaleSession.body?.cancel();
      const scopedWrongViewer = await send(
        'scoped-wrong-viewer',
        live,
        AbortSignal.timeout(5_000),
        {
          'x-allrice-settings-scope': '1',
          'x-allrice-expected-session-id': live.login.id,
          'x-allrice-expected-viewer-id': randomUUID(),
        },
      );
      expect(scopedWrongViewer.status).toBe(401);
      await scopedWrongViewer.body?.cancel();
      const scopedWrongWorkspace = await send(
        'scoped-wrong-workspace',
        { ...live, account: { ...live.account, workspaceId: randomUUID() } },
        AbortSignal.timeout(5_000),
        {
          'x-allrice-settings-scope': '1',
          'x-allrice-expected-session-id': live.login.id,
          'x-allrice-expected-viewer-id': live.account.user.id,
        },
      );
      expect(scopedWrongWorkspace.status).toBe(401);
      await scopedWrongWorkspace.body?.cancel();
      const refill = await pool.reserve();
      held.add(refill);
      const stopScoped = new AbortController();
      const scopedAbandoned = send(
        'scoped-abandoned',
        abandoned,
        stopScoped.signal,
        {
          'x-allrice-settings-scope': '1',
          'x-allrice-expected-session-id': abandoned.login.id,
          'x-allrice-expected-viewer-id': abandoned.account.user.id,
        },
      ).catch((error: unknown) => error);
      await expect.poll(() => entered.has('scoped-abandoned')).toBe(true);
      stopScoped.abort();
      expect(await scopedAbandoned).toMatchObject({ name: 'AbortError' });
      await expect.poll(() => disconnected.has('scoped-abandoned')).toBe(true);
      await expect.poll(() => settled.get('scoped-abandoned')).toBe(499);
      expect(reads[0]!.sql).toBe(0);
      expect(reads[0]!.tokenSql).toBe(0);
      release(refill);
      await revokeSession(live.login.token);
      const revoked = await send('revoked', live, AbortSignal.timeout(5_000));
      expect(revoked.status).toBe(401);
      await revoked.body?.cancel();
      for (const connection of held) release(connection);
      await pingDatabase();
      expect(reads[0]!.sql).toBe(0);
      expect(reads[0]!.tokenSql).toBe(0);
      const reused = await borrowAll();
      const originalPids = occupants.map(({ pid }) => pid);
      const reusedPids = reused.map(({ pid }) => pid);
      expect(reusedPids).toEqual(expect.arrayContaining(originalPids));
      for (const connection of held) release(connection);
      await closeDatabase();
      const open = async () => {
        const [row] = await fixture.db<{ count: number }[]>`
          select count(*)::int as count from pg_stat_activity
          where datname=current_database() and application_name='allrice-app'
        `;
        return row!.count;
      };
      await expect.poll(open).toBe(0);
      console.info('W2_E_WEB_POOL', {
        occupied: originalPids.length,
        cancelledBeforeRelease,
        liveWasQueued,
        tokenSql,
        sql,
        emptyQueries,
        liveStatus: response.status,
        releaseToLiveMs,
        reused: reusedPids.length,
        openAfterClose: await open(),
      });
      expect(tokenSql).toEqual([0, 1]);
      expect(sql).toEqual([0, 3]);
      expect(emptyQueries).toBe(0);
      expect(cancelledBeforeRelease).toBe(true);
      expect(liveWasQueued).toBe(true);
    } finally {
      for (const connection of held) connection.release();
      server.closeAllConnections();
      try {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await closeDatabase();
      } finally {
        vi.unstubAllEnvs();
        await fixture.close();
      }
    }
  }, 30_000);
});
