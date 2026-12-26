import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { getEventListeners, once } from 'node:events';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createConnection, createServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  connect as connectTls,
  createSecureContext,
  TLSSocket,
} from 'node:tls';
import type { RequestContext } from '@allrice/contracts';
import {
  createPostgresShortReadPool,
  PostgresPersonVmStore,
} from '@allrice/person-vm';
import postgres, { type TransactionSql } from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDEntryAccountHostStore } from '../d-entry-account-host.ts';
import { readDEntryNativeExecution } from '../d-entry-native-execution.ts';
import {
  readCurrentWorkspaceWriteContext,
  requireCurrentWorkspaceWriteAuthority,
} from '../identity.ts';
import { assertRuntimeFixtureDatabase } from '../runtime-fixture-database.ts';
import { createRuntimeFixtureDatabase } from '../runtime.fixture.ts';
import { recordThreadDiagnostic } from '../thread-diagnostics/collector.ts';
import * as readerCustody from './account-pg-reader-custody.ts';
import {
  accountPgReaderBudget,
  closeDatabase,
  closeDiagnosticsDatabase,
  closeInjectedDatabaseShortReads,
  createDedicatedDatabase,
  getDatabase,
  getDiagnosticsDatabase,
  initializeAccountPgReaders,
  databaseShortReadCapacity,
  openDatabaseNotifications,
  pingDatabase,
  projectPersonVmAdmissionBinding,
  registerDatabaseCloseHook,
  withAccountHostSnapshot,
  withDedicatedAccountRead,
  withDatabaseShortRead,
  withQueuedDatabaseRead,
} from './client.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

function fixtureUrl() {
  const url = new URL(process.env.ALLRICE_TEST_DATABASE_URL ?? '');
  assertRuntimeFixtureDatabase(url);
  return url;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

function observeStartupBackends() {
  const applications = new Set<string>();
  const createRecovery = readerCustody.createShortReadStartupRecovery;
  vi.spyOn(readerCustody, 'createShortReadStartupRecovery').mockImplementation(
    (binding, probe) => {
      const recovery = createRecovery(binding, probe);
      return {
        ...recovery,
        async observeBackend(fence, signal) {
          const observed = await recovery.observeBackend(fence, signal);
          if (observed && fence.applicationName)
            applications.add(fence.applicationName);
          return observed;
        },
      };
    },
  );
  return applications;
}

async function unusedLoopbackPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const closed = once(server, 'close');
  server.close();
  await closed;
  if (!address || typeof address === 'string') throw Error('Missing test port');
  return address.port;
}

async function readOnlyProbe(tx: TransactionSql) {
  const [row] = await tx`
    select 1 as ready, current_setting('transaction_read_only') as mode
  `;
  return row;
}

function blackholePrimary(url: URL, primaryPort: number, onDial?: () => void) {
  const dials: string[] = [];
  const connect = Socket.prototype.connect;
  const port = Number(url.port);
  vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (
    this: Socket,
    ...args: unknown[]
  ) {
    const options = args[0];
    if (
      options &&
      typeof options === 'object' &&
      'port' in options &&
      'host' in options
    ) {
      if (options.host === 'localhost' && options.port === primaryPort) {
        // Suppress the connect and error events of only the fixture's primary.
        dials.push(options.host);
        onDial?.();
        return this;
      }
      if (options.host === url.hostname && options.port === port)
        dials.push(options.host);
    }
    return Reflect.apply(connect, this, args) as Socket;
  });
  vi.stubEnv(
    'DATABASE_URL',
    url.href.replace(`@${url.host}/`, `@localhost:${primaryPort},${url.host}/`),
  );
  return dials;
}

async function pauseStatement(
  url: URL,
  matches: (sql: string) => boolean = () => true,
  {
    keepUpstream = false,
    forwardStatement = false,
    holdStatement = false,
    replyToHeldStatement = false,
    hideParameterStatus = false,
    keepClient = false,
    keepIdleUpstream = false,
    startupApplication,
    holdStartup,
    startupConnections = 1,
    holdObservers = false,
  }: {
    keepUpstream?: boolean;
    forwardStatement?: boolean;
    holdStatement?: boolean;
    replyToHeldStatement?: boolean;
    hideParameterStatus?: boolean;
    keepClient?: boolean;
    keepIdleUpstream?: boolean;
    startupApplication?: string;
    holdStartup?: 'tcp' | 'parameters';
    startupConnections?: number;
    holdObservers?: boolean;
  } = {},
) {
  const first = deferred<string>();
  const released = deferred();
  const firstClientClosed = deferred();
  const resume = deferred();
  const observerStarted = deferred();
  const observersReleased = deferred();
  const accepted = vi.fn();
  const startupApplications: string[] = [];
  const sockets = new Set<Socket>();
  const pausedUpstreams = new Map<Socket, string>();
  const closeClientHops = new Set<() => void>();
  const muteUpstreamReplies = new Set<() => void>();
  let matched = 0;
  let closedPaused = 0;
  let closedObservers = 0;
  let firstUpstream: Socket | undefined;
  let selectedUpstream: Socket | undefined;
  const server = createServer((client) => {
    accepted();
    let paused = false;
    let heldForwarded = false;
    let selected = startupApplication === undefined;
    let application = '';
    const upstream = createConnection({
      host: url.hostname,
      port: Number(url.port),
    });
    if (!firstUpstream) {
      firstUpstream = upstream;
      client.once('close', () => firstClientClosed.resolve());
    }
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    }
    const closeUpstream = () => {
      if (!keepUpstream || (!paused && !keepIdleUpstream)) upstream.destroy();
    };
    client.on('error', closeUpstream);
    upstream.on('error', () => client.destroy());
    client.once('close', closeUpstream);
    const closeClientHop = () => {
      paused = true;
      client.destroy();
    };
    closeClientHops.add(closeClientHop);
    client.once('close', () => closeClientHops.delete(closeClientHop));
    upstream.once('close', () => {
      if (!paused && !keepClient) client.destroy();
    });
    const muteReplies = () => {
      upstream.unpipe(client);
      upstream.resume();
    };
    muteUpstreamReplies.add(muteReplies);
    client.once('close', () => muteUpstreamReplies.delete(muteReplies));
    const pause = (statement: string) => {
      matched++;
      paused = true;
      pausedUpstreams.set(upstream, application);
      if (!replyToHeldStatement) {
        // Keep this hop silent even when PostgreSQL later reaps the upstream.
        muteReplies();
      }
      client.once('close', () => {
        if (++closedPaused === startupConnections) released.resolve();
      });
      if (matched === startupConnections) first.resolve(statement);
    };
    if (
      (hideParameterStatus || holdStartup === 'parameters') &&
      matched < startupConnections
    ) {
      let replies = Buffer.alloc(0);
      upstream.on('data', (data) => {
        if (paused && holdStartup !== 'parameters') return;
        replies = Buffer.concat([replies, data]);
        if (paused) return;
        while (replies.length >= 5) {
          const end = 1 + replies.readUInt32BE(1);
          if (replies.length < end) return;
          const frame = replies.subarray(0, end);
          replies = replies.subarray(end);
          if (selected && matched < startupConnections && frame[0] === 0x53) {
            selectedUpstream = upstream;
            pause('ParameterStatus');
            if (holdStartup === 'parameters') {
              replies = Buffer.concat([frame, replies]);
              void resume.promise.then(() => {
                paused = false;
                if (!client.destroyed) client.write(replies);
                replies = Buffer.alloc(0);
              });
            }
            return;
          }
          client.write(frame);
        }
      });
    } else upstream.pipe(client);

    let frames = Buffer.alloc(0);
    let startup = true;
    client.on('data', (data) => {
      if (paused && !forwardStatement && !holdStatement) return;
      frames = Buffer.concat([frames, data]);
      if (paused && holdStatement && !heldForwarded) return;
      // Forward authentication and queries until the matching SQL statement.
      for (;;) {
        const header = startup ? 0 : 1;
        if (frames.length < header + 4) return;
        const end = header + frames.readUInt32BE(header);
        if (frames.length < end) return;
        const frame = frames.subarray(0, end);
        frames = frames.subarray(end);
        const kind = startup ? 0 : frame[0];
        if (startup) {
          const fields = frame.subarray(8).toString().split('\0');
          const index = fields.indexOf('application_name');
          application = index >= 0 ? fields[index + 1]! : '';
          startupApplications.push(application);
          if (application === 'allrice-short-read-observer') {
            observerStarted.resolve();
            client.once('close', () => closedObservers++);
            if (holdObservers) {
              startup = false;
              client.pause();
              void observersReleased.promise.then(() => {
                if (client.destroyed || upstream.destroyed) return;
                upstream.write(frame);
                client.resume();
              });
              return;
            }
          }
          if (startupApplication) {
            selected = application === startupApplication;
            if (selected) selectedUpstream = upstream;
          }
        }
        if (
          startup &&
          holdStartup === 'tcp' &&
          selected &&
          matched < startupConnections
        ) {
          pause('TCP connected');
          void resume.promise.then(() => {
            paused = false;
            upstream.pipe(client);
            if (!upstream.destroyed) upstream.write(frame);
          });
          startup = false;
          return;
        }
        startup = false;
        if (kind === 0x51 || kind === 0x50) {
          const start = kind === 0x51 ? 5 : frame.indexOf(0, 5) + 1;
          const statement = frame.toString(
            'utf8',
            start,
            frame.indexOf(0, start),
          );
          if (matched < startupConnections && matches(statement)) {
            pause(statement);
            if (holdStatement) {
              frames = Buffer.concat([frame, frames]);
              void resume.promise.then(() => {
                heldForwarded = true;
                if (!upstream.destroyed) upstream.write(frames);
                frames = Buffer.alloc(0);
              });
            }
            if (!forwardStatement) return;
          }
        }
        upstream.write(frame);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw Error('Missing proxy port');
  const endpoint = new URL(url);
  endpoint.port = String(address.port);
  return {
    endpoint,
    accepted,
    startupApplications,
    closedObserverCount: () => closedObservers,
    closedReaderCount: () => closedPaused,
    observerStarted: observerStarted.promise,
    releaseObservers: () => observersReleased.resolve(),
    pausedApplications: () => [...pausedUpstreams.values()],
    retirePausedUpstreams() {
      for (const socket of pausedUpstreams.keys()) socket.destroy();
    },
    statement: first.promise,
    released: released.promise,
    firstClientClosed: firstClientClosed.promise,
    forwardHeldStatement: () => resume.resolve(),
    retireFirstUpstream() {
      (selectedUpstream ?? firstUpstream)?.destroy();
    },
    queryRetainedUpstream(sql: string) {
      const upstream = selectedUpstream ?? firstUpstream;
      if (!upstream || upstream.destroyed)
        throw Error('Missing retained fixture connection');
      upstream.unpipe();
      const payload = Buffer.from(sql + '\0');
      const header = Buffer.alloc(5);
      header[0] = 0x51;
      header.writeUInt32BE(4 + payload.length, 1);
      upstream.write(Buffer.concat([header, payload]));
    },
    disconnectClients() {
      for (const close of closeClientHops) close();
    },
    muteReplies() {
      for (const mute of muteUpstreamReplies) mute();
    },
    async close() {
      const closed = once(server, 'close');
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

async function tlsPostgresProxy(
  url: URL,
  material: { key: Buffer; cert: Buffer },
) {
  const context = createSecureContext(material);
  const handoff = vi.fn();
  const accepted = vi.fn();
  const sockets = new Set<Socket>();
  const server = createServer((raw) => {
    accepted();
    sockets.add(raw);
    raw.once('close', () => sockets.delete(raw));
    raw.on('error', () => raw.destroy());
    raw.once('data', (request) => {
      if (request.length !== 8 || request.readInt32BE(4) !== 80877103) {
        raw.destroy();
        return;
      }
      raw.write('S');
      const tlsSocket = new TLSSocket(raw, {
        isServer: true,
        secureContext: context,
      });
      const upstream = createConnection({
        host: url.hostname,
        port: Number(url.port),
      });
      tlsSocket.on('error', () => upstream.destroy());
      upstream.on('error', () => tlsSocket.destroy());
      tlsSocket.once('close', () => upstream.destroy());
      upstream.once('close', () => tlsSocket.destroy());
      tlsSocket.once('data', handoff);
      tlsSocket.pipe(upstream).pipe(tlsSocket);
    });
  });
  server.listen(0, url.hostname);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing TLS port');
  return {
    port: address.port,
    accepted,
    handoff,
    async close() {
      const closed = once(server, 'close');
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

suite('diagnostics pool shutdown on PostgreSQL', () => {
  it('releases the stalled cold diagnostic connection on database close', async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownDatabase: true });
    let proxy: Awaited<ReturnType<typeof pauseStatement>> | undefined;
    try {
      if (!fixture.databaseUrl) throw Error('Isolated database required');
      proxy = await pauseStatement(
        new URL(fixture.databaseUrl),
        (sql) => sql.includes('insert into allrice_thread_diagnostics'),
        { forwardStatement: true },
      );
      vi.stubEnv('DATABASE_URL', proxy.endpoint.toString());
      recordThreadDiagnostic({
        key: randomUUID(),
        scope: { organizationId: null },
        source: 'entry',
        status: 'failed',
        code: 'AUTHENTICATION_REQUIRED',
      });
      await expect(
        Promise.race([proxy.statement, delay(5_000, '', { ref: false })]),
      ).resolves.toContain('insert into allrice_thread_diagnostics');
      const shuttingDown = Promise.all([closeDatabase(), proxy.released]);
      await expect(
        Promise.race([
          shuttingDown.then(() => true),
          delay(6_000, false, { ref: false }),
        ]),
      ).resolves.toBe(true);
      expect(proxy.accepted).toHaveBeenCalledOnce();
    } finally {
      try {
        await proxy?.close();
        await closeDatabase();
      } finally {
        vi.unstubAllEnvs();
        expect(await fixture.close()).toMatchObject({
          isolatedDatabaseRemoved: true,
        });
      }
    }
  }, 30_000);

  it('retires a stalled diagnostic INSERT and a dispatched read', async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownDatabase: true });
    let proxy: Awaited<ReturnType<typeof pauseStatement>> | undefined;
    try {
      if (!fixture.databaseUrl) throw Error('Isolated database required');
      proxy = await pauseStatement(new URL(fixture.databaseUrl), () => false);
      vi.stubEnv('DATABASE_URL', proxy.endpoint.toString());
      const point = {
        key: randomUUID(),
        scope: { organizationId: null },
        source: 'entry',
        status: 'failed',
        code: 'AUTHENTICATION_REQUIRED',
      } as const;
      const verifyInsert = (code: string) =>
        vi.waitFor(
          async () => {
            const [row] = await fixture.db`
              select count(*)::int as count from allrice_thread_diagnostics
              where code = ${code}
            `;
            expect(row?.count).toBe(1);
          },
          { timeout: 5_000 },
        );
      recordThreadDiagnostic(point);
      await verifyInsert(point.code);
      await getDiagnosticsDatabase()`select 1`;
      proxy.muteReplies();
      recordThreadDiagnostic({ ...point, code: 'ENTRY_FAILED' });
      await verifyInsert('ENTRY_FAILED');

      const signal = new AbortController();
      const statement =
        'select pg_sleep(5) as thread_diagnostics_shutdown_probe';
      const request = withQueuedDatabaseRead(signal.signal, () =>
        getDiagnosticsDatabase().unsafe(statement).simple(),
      ).then(
        () => 'fulfilled',
        () => 'rejected',
      );
      await vi.waitFor(
        async () => {
          const [row] = await fixture.db`
            select exists (
              select 1 from pg_stat_activity
              where datname = current_database()
                and application_name = 'allrice-diagnostics' and query = ${statement}
            ) as dispatched
          `;
          expect(row?.dispatched).toBe(true);
        },
        { timeout: 5_000 },
      );
      signal.abort();
      await expect(Promise.race([request, delay(50, 'pending')])).resolves.toBe(
        'pending',
      );
      await expect(
        Promise.race([
          Promise.all([
            closeDiagnosticsDatabase(),
            proxy.firstClientClosed,
          ]).then(() => true),
          delay(6_000, false, { ref: false }),
        ]),
      ).resolves.toBe(true);
      await expect(request).resolves.toBe('rejected');
      expect(proxy.accepted).toHaveBeenCalledOnce();
    } finally {
      try {
        await proxy?.close();
        await closeDatabase();
      } finally {
        vi.unstubAllEnvs();
        expect(await fixture.close()).toMatchObject({
          isolatedDatabaseRemoved: true,
        });
      }
    }
  }, 30_000);
});

suite('cancellable admission to the ordinary PostgreSQL pool', () => {
  afterEach(async () => {
    try {
      await closeDatabase();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { releaseDuringAbort: false, order: 'before release' },
    { releaseDuringAbort: true, order: 'during release' },
  ])(
    'preserves health and the transaction when the last waiter aborts $order',
    async ({ releaseDuringAbort }) => {
      vi.stubEnv('DATABASE_URL', fixtureUrl().href);
      vi.stubEnv('ALLRICE_SERVICE_ROLE', 'web');
      const pool = getDatabase();
      const held = await Promise.all(
        Array.from({ length: 4 }, () => pool.reserve()),
      );
      const entered = deferred();
      const finish = deferred();
      const transaction = pool.begin(async (tx) => {
        const [before] = await tx`select pg_backend_pid() as pid`;
        entered.resolve();
        await finish.promise;
        const [after] = await tx`select pg_backend_pid() as pid`;
        expect(after).toEqual(before);
      });
      const stop = new AbortController();
      const release = () => held.pop()!.release();
      if (releaseDuringAbort)
        stop.signal.addEventListener('abort', release, { once: true });
      const sent = vi.fn();
      const emptyQueries = vi.fn();
      const queued = deferred();
      pool.options.debug = (_connection, statement) => {
        if (!statement.trim()) emptyQueries();
        if (statement.includes('abandoned_health')) sent();
      };
      try {
        await entered.promise;
        const pending = withQueuedDatabaseRead(stop.signal, () =>
          withQueuedDatabaseRead(new AbortController().signal, async () => {
            const query = getDatabase()`select 1 as abandoned_health`.execute();
            queued.resolve();
            return query;
          }),
        );
        const rejected = expect(pending).rejects.toBeInstanceOf(DOMException);
        await queued.promise;
        expect(getEventListeners(stop.signal, 'abort')).toHaveLength(
          releaseDuringAbort ? 2 : 1,
        );
        stop.abort();
        await rejected;
        expect(getEventListeners(stop.signal, 'abort')).toHaveLength(0);
        const health = pingDatabase();
        if (!releaseDuringAbort) release();
        await health;
        expect(sent).not.toHaveBeenCalled();
        expect(emptyQueries).not.toHaveBeenCalled();
      } finally {
        held.forEach((connection) => connection.release());
        finish.resolve();
        await transaction;
      }
    },
  );

  it('uses a cold ordinary connection and fences the next read when its scope aborts', async () => {
    vi.stubEnv('DATABASE_URL', fixtureUrl().href);
    vi.stubEnv('ALLRICE_SERVICE_ROLE', 'web');
    const pool = getDatabase();
    const stop = new AbortController();
    const reason = new DOMException('test request disconnected', 'AbortError');
    const followUp = vi.fn();
    pool.options.debug = (_connection, statement) => {
      if (statement.includes('after_abort')) followUp();
    };
    await expect(
      withQueuedDatabaseRead(stop.signal, async () => {
        const read = getDatabase();
        const [row] = await read`select 1 as ready`;
        expect(row).toMatchObject({ ready: 1 });
        expect(getEventListeners(stop.signal, 'abort')).toHaveLength(0);
        stop.abort(reason);
        await read`select 1 as after_abort`;
      }),
    ).rejects.toBe(reason);
    expect(followUp).not.toHaveBeenCalled();
    await pingDatabase();
    expect(getDatabase()).toBe(pool);
  });

  it.each([
    { fetchTypes: false, label: 'disabled' },
    { fetchTypes: true, label: 'enabled' },
  ])(
    'releases a cancelled cold checkout without SQL or type discovery when fetch_types is $label',
    async ({ fetchTypes }) => {
      const url = fixtureUrl();
      const dialled = deferred();
      const resume = deferred();
      const finish = deferred();
      const sockets = new Set<Socket>();
      const proxy = createServer((client) => {
        sockets.add(client);
        client.once('close', () => sockets.delete(client));
        client.on('error', () => client.destroy());
        dialled.resolve();
        void resume.promise.then(() => {
          if (client.destroyed) return;
          const upstream = createConnection({
            host: url.hostname,
            port: Number(url.port),
          });
          sockets.add(upstream);
          upstream.once('close', () => {
            sockets.delete(upstream);
            client.destroy();
          });
          upstream.on('error', () => upstream.destroy());
          client.once('close', () => upstream.destroy());
          client.pipe(upstream).pipe(client);
        });
      });
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      let holders: Promise<unknown> | undefined;
      try {
        const address = proxy.address();
        if (!address || typeof address === 'string')
          throw Error('Proxy port missing');
        const endpoint = new URL(url);
        endpoint.port = String(address.port);
        if (!fetchTypes) endpoint.searchParams.set('fetch_types', 'false');
        endpoint.searchParams.set('sslmode', 'disable');
        vi.stubEnv('DATABASE_URL', endpoint.href);
        vi.stubEnv('ALLRICE_SERVICE_ROLE', 'web');
        const pool = getDatabase();
        expect(pool.options.fetch_types).toBe(fetchTypes);
        const statements: string[] = [];
        pool.options.debug = (_connection, statement) =>
          statements.push(statement);
        const stop = new AbortController();
        const pending = withQueuedDatabaseRead(
          stop.signal,
          async () => getDatabase()`select ${'discarded_cold_lookup'}`,
        );
        const cancelled = expect(pending).rejects.toBeInstanceOf(DOMException);
        await dialled.promise;
        stop.abort();
        await cancelled;
        resume.resolve();
        await delay(50);
        expect(statements).toEqual([]);

        const pids = new Set<number>();
        holders = Promise.all(
          Array.from({ length: 5 }, () =>
            pool.begin(async (tx) => {
              const [row] = await tx<
                { pid: number }[]
              >`select pg_backend_pid() as pid`;
              pids.add(row!.pid);
              await finish.promise;
            }),
          ),
        );
        await expect.poll(() => pids.size).toBe(5);
        expect(statements).not.toContain('select $1');
        expect(
          statements.every((statement) => statement.trim().length > 0),
        ).toBe(true);
      } finally {
        resume.resolve();
        finish.resolve();
        try {
          await holders;
          await closeDatabase();
        } finally {
          const closed = once(proxy, 'close');
          proxy.close();
          for (const socket of sockets) socket.destroy();
          await closed;
        }
      }
    },
    15_000,
  );

  it('releases all five cold slots without redialing after clean EOF before ReadyForQuery', async () => {
    const url = fixtureUrl();
    const sockets = new Set<Socket>();
    const initialClients: Socket[] = [];
    const fiveStartups = deferred();
    let dials = 0;
    let startups = 0;
    let allowUpstream = false;
    const proxy = createServer((client) => {
      const index = ++dials;
      sockets.add(client);
      client.once('close', () => sockets.delete(client));
      client.on('error', () => client.destroy());
      if (!allowUpstream && index <= 5) {
        initialClients.push(client);
        client.once('data', () => {
          if (++startups === 5) fiveStartups.resolve();
        });
        return;
      }
      const upstream = createConnection({
        host: url.hostname,
        port: Number(url.port),
      });
      sockets.add(upstream);
      upstream.once('close', () => {
        sockets.delete(upstream);
        client.destroy();
      });
      upstream.on('error', () => upstream.destroy());
      client.once('close', () => upstream.destroy());
      client.pipe(upstream).pipe(client);
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    try {
      const address = proxy.address();
      if (!address || typeof address === 'string')
        throw Error('Proxy port missing');
      const endpoint = new URL(url);
      endpoint.port = String(address.port);
      endpoint.searchParams.set('sslmode', 'disable');
      vi.stubEnv('DATABASE_URL', endpoint.href);
      vi.stubEnv('ALLRICE_SERVICE_ROLE', 'web');
      const pool = getDatabase();
      const statements: string[] = [];
      pool.options.debug = (_connection, statement) =>
        statements.push(statement);

      const controllers = Array.from(
        { length: 5 },
        () => new AbortController(),
      );
      const cold = controllers.map((controller, i) =>
        withQueuedDatabaseRead(controller.signal, () =>
          getDatabase()`select ${i} as abandoned_cold_slot`.execute(),
        ),
      );
      const coldSettled = cold.map((p) => p.catch((error: unknown) => error));
      const survivorQueued = deferred();
      const survivor = withQueuedDatabaseRead(
        AbortSignal.timeout(8_000),
        async () => {
          const query = getDatabase()`select 42 as cold_survivor`.execute();
          survivorQueued.resolve();
          return query;
        },
      );
      await Promise.all([fiveStartups.promise, survivorQueued.promise]);
      allowUpstream = true;
      for (const controller of controllers) controller.abort();
      for (const client of initialClients) {
        if (!client.destroyed) client.end();
      }
      const errors = await Promise.all(coldSettled);
      for (const error of errors) {
        expect(error).toBeInstanceOf(DOMException);
      }
      expect(await survivor).toEqual([{ cold_survivor: 42 }]);
      const dialsAfterSurvivor = dials;
      await delay(150);
      expect(dials).toBe(dialsAfterSurvivor);
      expect(dials).toBe(6);
      expect(
        statements.some((statement) =>
          statement.includes('abandoned_cold_slot'),
        ),
      ).toBe(false);
      expect(statements.every((statement) => statement.trim().length > 0)).toBe(
        true,
      );
      await pingDatabase();
    } finally {
      try {
        await closeDatabase();
      } finally {
        const closed = once(proxy, 'close');
        proxy.close();
        for (const socket of sockets) socket.destroy();
        await closed;
      }
    }
  }, 15_000);

  it('rejects a live cold query on single-host clean EOF before ReadyForQuery without redialing', async () => {
    const url = fixtureUrl();
    const sockets = new Set<Socket>();
    let dials = 0;
    const server = createServer((client) => {
      dials++;
      sockets.add(client);
      client.once('close', () => sockets.delete(client));
      client.on('error', () => client.destroy());
      client.once('data', () => client.end());
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string')
        throw Error('EOF port missing');
      const endpoint = new URL(url);
      endpoint.port = String(address.port);
      endpoint.searchParams.set('sslmode', 'disable');
      vi.stubEnv('DATABASE_URL', endpoint.href);
      vi.stubEnv('ALLRICE_SERVICE_ROLE', 'web');
      await expect(
        getDatabase()`select 1 as clean_eof_cold`,
      ).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
      await delay(150);
      expect(dials).toBe(1);
    } finally {
      try {
        await closeDatabase();
      } finally {
        const closed = once(server, 'close');
        server.close();
        for (const socket of sockets) socket.destroy();
        await closed;
      }
    }
  }, 15_000);

  it('handles ECONNRESET during default pg_type discovery without unhandled rejections', async () => {
    const url = fixtureUrl();
    const sockets = new Set<Socket>();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    let droppedTypeQuery = false;
    const proxy = createServer((client) => {
      sockets.add(client);
      client.once('close', () => sockets.delete(client));
      const upstream = createConnection({
        host: url.hostname,
        port: Number(url.port),
      });
      sockets.add(upstream);
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
      client.once('close', () => upstream.destroy());
      upstream.once('close', () => {
        sockets.delete(upstream);
        client.destroy();
      });
      upstream.pipe(client);
      client.on('data', (chunk) => {
        if (
          !droppedTypeQuery &&
          chunk.toString('utf8').includes('pg_catalog.pg_type')
        ) {
          droppedTypeQuery = true;
          client.resetAndDestroy();
          return;
        }
        if (!upstream.destroyed) upstream.write(chunk);
      });
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    try {
      const address = proxy.address();
      if (!address || typeof address === 'string')
        throw Error('Proxy port missing');
      const endpoint = new URL(url);
      endpoint.port = String(address.port);
      endpoint.searchParams.set('sslmode', 'disable');
      vi.stubEnv('DATABASE_URL', endpoint.href);
      vi.stubEnv('ALLRICE_SERVICE_ROLE', 'web');
      const pool = getDatabase();
      expect(pool.options.fetch_types).toBe(true);
      await expect(
        withQueuedDatabaseRead(
          new AbortController().signal,
          () => getDatabase()`select 1 as first_attempt`,
        ),
      ).rejects.toMatchObject({
        code: expect.stringMatching(/^(ECONNRESET|CONNECTION_CLOSED)$/u),
      });
      await delay(50);
      expect(droppedTypeQuery).toBe(true);
      expect(unhandled).toEqual([]);
      const [row] = await withQueuedDatabaseRead(
        new AbortController().signal,
        () => getDatabase()`select 7 as recovered`,
      );
      expect(row).toEqual({ recovered: 7 });
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      try {
        await closeDatabase();
      } finally {
        const closed = once(proxy, 'close');
        proxy.close();
        for (const socket of sockets) socket.destroy();
        await closed;
      }
    }
  }, 15_000);

  it('runs the surviving queued read after an occupied backend disconnects', async () => {
    const url = fixtureUrl();
    vi.stubEnv('DATABASE_URL', url.href);
    vi.stubEnv('ALLRICE_SERVICE_ROLE', 'web');
    const pool = getDatabase();
    const inspector = postgres(url.href, { max: 1 });
    const occupied = deferred<number>();
    const finish = deferred();
    const othersReady = deferred();
    let waiting = 0;
    const others = Promise.all(
      Array.from({ length: 4 }, () =>
        pool.begin(async (tx) => {
          await tx`select 1`;
          if (++waiting === 4) othersReady.resolve();
          await finish.promise;
        }),
      ),
    );
    const sent = vi.fn();
    pool.options.debug = (_connection, statement) => {
      if (statement.includes('surviving_lookup')) sent();
    };
    const read = pool.begin(async (tx) => {
      const [row] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      occupied.resolve(row!.pid);
      await tx`select pg_sleep(8)`;
    });
    const lost = read.catch((error: unknown) => error);
    try {
      const [pid] = await Promise.all([occupied.promise, othersReady.promise]);
      await expect
        .poll(async () => {
          const [state] = await inspector<{ event: string }[]>`
          select wait_event as event from pg_stat_activity where pid=${pid}
        `;
          return state?.event;
        })
        .toBe('PgSleep');
      const queued = deferred();
      const survives = withQueuedDatabaseRead(
        AbortSignal.timeout(4_000),
        async () => {
          const query = getDatabase()`select 1 as surviving_lookup`.execute();
          queued.resolve();
          return query;
        },
      );
      const delivered = survives.catch((error: unknown) => error);
      await queued.promise;
      expect(sent).not.toHaveBeenCalled();
      await inspector`select pg_terminate_backend(${pid})`;
      expect(await lost).toMatchObject({
        code: expect.stringMatching(/^(CONNECTION_CLOSED|ECONNRESET|57P01)$/u),
      });
      expect(await delivered).toEqual([{ surviving_lookup: 1 }]);
      expect(sent).toHaveBeenCalledTimes(1);
      await pingDatabase();
    } finally {
      finish.resolve();
      await Promise.all([others, inspector.end({ timeout: 1 })]);
    }
  }, 15_000);

  it('withdraws a queued read before closing the ordinary pool', async () => {
    const url = fixtureUrl();
    const application = `w2-e-close-${randomUUID()}`;
    url.searchParams.set('application_name', application);
    vi.stubEnv('DATABASE_URL', url.href);
    vi.stubEnv('ALLRICE_SERVICE_ROLE', 'web');
    const pool = getDatabase();
    const inspector = postgres(fixtureUrl().href, { max: 1 });
    const holders = await Promise.all(
      Array.from({ length: 5 }, () => pool.reserve()),
    );
    const sent = vi.fn();
    pool.options.debug = (_connection, statement) => {
      if (statement.includes('after_pool_close')) sent();
    };
    try {
      const queued = deferred();
      const query = withQueuedDatabaseRead(
        new AbortController().signal,
        async () => {
          const pending = getDatabase()`select 1 as after_pool_close`.execute();
          queued.resolve();
          return pending;
        },
      );
      const closed = expect(query).rejects.toThrow(
        'DATABASE_ORDINARY_READS_CLOSED',
      );
      await queued.promise;
      const ending = closeDatabase();
      while (holders.length) holders.pop()!.release();
      await closed;
      await ending;
      expect(sent).not.toHaveBeenCalled();
      await expect
        .poll(async () => {
          const [row] = await inspector<{ count: number }[]>`
          select count(*)::int as count from pg_stat_activity
          where application_name=${application}
        `;
          return row!.count;
        })
        .toBe(0);
    } finally {
      for (const connection of holders) connection.release();
      await inspector.end({ timeout: 1 });
    }
  }, 15_000);

  it('rejects a lazy scoped query awaited after its scope ends', async () => {
    vi.stubEnv('DATABASE_URL', fixtureUrl().href);
    vi.stubEnv('ALLRICE_SERVICE_ROLE', 'web');
    const pool = getDatabase();
    const sent = vi.fn();
    pool.options.debug = (_connection, statement) => {
      if (statement.includes('after_scope')) sent();
    };
    const { lazy } = await withQueuedDatabaseRead(
      new AbortController().signal,
      async () => ({ lazy: getDatabase().unsafe('select 1 as after_scope') }),
    );
    await expect(lazy).rejects.toThrow('DATABASE_ORDINARY_READ_SCOPE_CLOSED');
    expect(sent).not.toHaveBeenCalled();
    await pingDatabase();
  });

  it.each([
    {
      backoffSeconds: 1.5,
      abortBeforeClose: true,
      label: 'cancelled before close, backoff 1.5s',
    },
    {
      backoffSeconds: 1.5,
      abortBeforeClose: false,
      label: 'pending during close, backoff 1.5s',
    },
    {
      backoffSeconds: 7,
      abortBeforeClose: true,
      label: 'cancelled before close, backoff 7s',
    },
  ])(
    'cancels a scheduled cold redial ($label) before the ordinary pool finishes closing',
    async ({ backoffSeconds, abortBeforeClose }) => {
      const url = fixtureUrl();
      const sockets = new Set<Socket>();
      let dials = 0;
      const server = createServer((socket) => {
        dials++;
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        socket.on('error', () => socket.destroy());
        socket.once('data', () => socket.resetAndDestroy());
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const address = server.address();
        if (!address || typeof address === 'string')
          throw Error('Dial port missing');
        const endpoint = new URL(url);
        endpoint.port = String(address.port);
        endpoint.searchParams.set('sslmode', 'disable');
        endpoint.searchParams.set('backoff', String(backoffSeconds));
        vi.stubEnv('DATABASE_URL', endpoint.href);
        vi.stubEnv('ALLRICE_SERVICE_ROLE', 'web');
        const pool = getDatabase();
        const retired = deferred();
        let retiredCount = 0;
        pool.options.onclose = () => {
          if (++retiredCount === 5) retired.resolve();
        };
        const failures = await Promise.allSettled(
          Array.from({ length: 5 }, () => pool`select 1`.execute()),
        );
        expect(failures.every(({ status }) => status === 'rejected')).toBe(
          true,
        );
        await retired.promise;
        expect(dials).toBe(5);

        const beforeClose = performance.now();
        if (abortBeforeClose) {
          const stop = new AbortController();
          const queued = deferred();
          const pending = withQueuedDatabaseRead(stop.signal, async () => {
            const query = getDatabase()`select 1 as cancelled_redial`.execute();
            queued.resolve();
            return query;
          });
          const cancelled =
            expect(pending).rejects.toBeInstanceOf(DOMException);
          await queued.promise;
          stop.abort();
          await cancelled;
        } else {
          // Exercise a raw unscoped query waiting in the driver's reconnect timer.
          const pending = pool`select 1 as pending_redial`.execute();
          const closedErr = pending.catch((error: unknown) => error);
          await delay(30);
          const closeStart = performance.now();
          await closeDatabase();
          expect(performance.now() - closeStart).toBeLessThan(1_000);
          expect(await closedErr).toMatchObject({ code: 'CONNECTION_ENDED' });
          await delay(
            Math.max(
              0,
              backoffSeconds * 1_000 + 400 - (performance.now() - beforeClose),
            ),
          );
          expect(dials).toBe(5);
          vi.stubEnv('DATABASE_URL', url.href);
          await pingDatabase();
          expect(getDatabase()).not.toBe(pool);
          return;
        }
        const closeStart = performance.now();
        await closeDatabase();
        expect(performance.now() - closeStart).toBeLessThan(1_000);
        // Observe past the backoff window to confirm the timer was cancelled.
        await delay(
          Math.max(
            0,
            backoffSeconds * 1_000 + 400 - (performance.now() - beforeClose),
          ),
        );
        expect(dials).toBe(5);

        vi.stubEnv('DATABASE_URL', url.href);
        await pingDatabase();
        expect(getDatabase()).not.toBe(pool);
      } finally {
        try {
          await closeDatabase();
        } finally {
          const closed = once(server, 'close');
          server.close();
          for (const socket of sockets) socket.destroy();
          await closed;
        }
      }
    },
    20_000,
  );

  it('destroys in-flight opening and sslmode=prefer handshakes before pool end returns', async () => {
    const url = fixtureUrl();
    const sockets = new Set<Socket>();
    const sslReceived = deferred();
    let poolEnded = false;
    let bytesAfterEnd = 0;
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
      socket.on('data', (chunk) => {
        if (poolEnded) {
          bytesAfterEnd += chunk.length;
          return;
        }
        sslReceived.resolve();
        // Reply 'N' after pool.end({ timeout: 0.2 }) finishes to ensure no late StartupMessage.
        setTimeout(() => {
          if (!socket.destroyed) socket.write('N');
        }, 350);
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const origConnect = Socket.prototype.connect;
    const openingSockets: Socket[] = [];
    let openingClosed = false;
    try {
      const address = server.address();
      if (!address || typeof address === 'string')
        throw Error('Handshake port missing');
      const sslEndpoint = new URL(url);
      sslEndpoint.port = String(address.port);
      sslEndpoint.searchParams.set('sslmode', 'prefer');
      const sslPool = postgres(sslEndpoint.href, {
        max: 1,
        connect_timeout: 5,
      });
      const sslQuery = sslPool`select 1 as late_ssl`.catch(
        (error: unknown) => error,
      );
      await sslReceived.promise;
      await sslPool.end({ timeout: 0.2 });
      poolEnded = true;
      expect(await sslQuery).toMatchObject({ code: 'CONNECTION_DESTROYED' });
      await delay(450);
      expect(bytesAfterEnd).toBe(0);

      // Verify a socket still in readyState='opening' is destroyed and closed before end() returns.
      const blackholePort = await unusedLoopbackPort();
      vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (
        this: Socket,
        ...args: unknown[]
      ) {
        if (args[0] === blackholePort) {
          openingSockets.push(this);
          Object.defineProperty(this, 'readyState', {
            configurable: true,
            get() {
              return this.destroyed ? 'closed' : 'opening';
            },
          });
          this.once('close', () => {
            openingClosed = true;
          });
          return this;
        }
        return Reflect.apply(origConnect, this, args) as Socket;
      });
      const openingEndpoint = new URL(url);
      openingEndpoint.port = String(blackholePort);
      openingEndpoint.searchParams.set('sslmode', 'prefer');
      const openingPool = postgres(openingEndpoint.href, {
        max: 1,
        connect_timeout: 5,
      });
      const openingQuery = openingPool`select 1 as still_opening`.catch(
        (error: unknown) => error,
      );
      await expect.poll(() => openingSockets[0]?.readyState).toBe('opening');
      await openingPool.end({ timeout: 0.2 });
      expect(openingSockets[0]?.destroyed).toBe(true);
      expect(openingClosed).toBe(true);
      expect(await openingQuery).toMatchObject({
        code: 'CONNECTION_DESTROYED',
      });
    } finally {
      vi.restoreAllMocks();
      const closed = once(server, 'close');
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
    }
  }, 15_000);

  it('preserves retained options for independent dedicated clients after closing the ordinary pool', async () => {
    vi.stubEnv('DATABASE_URL', fixtureUrl().href);
    vi.stubEnv('ALLRICE_SERVICE_ROLE', 'web');
    const pool = getDatabase();
    const originalSocketOption: unknown = Reflect.get(pool.options, 'socket');
    const [scoped] = await withQueuedDatabaseRead(
      new AbortController().signal,
      () => getDatabase()`select 1 as scoped_ok`,
    );
    expect(scoped).toEqual({ scoped_ok: 1 });
    const retainedOptions = pool.options;
    await closeDatabase();
    expect(Reflect.get(retainedOptions, 'socket')).toBe(originalSocketOption);

    const dedicated = createDedicatedDatabase({ options: retainedOptions });
    try {
      const [row] = await dedicated`select 2 as dedicated_ok`;
      expect(row).toEqual({ dedicated_ok: 2 });
    } finally {
      await dedicated.end({ timeout: 2 });
    }
  });

  it('settles end(0) when a custom socket factory returns an already-closed socket', async () => {
    const url = fixtureUrl();
    const closedSocket = new Socket();
    closedSocket.on('error', () => {});
    const closedEvent = once(closedSocket, 'close');
    closedSocket.destroy();
    await closedEvent;
    expect(closedSocket.closed).toBe(true);

    // Case 1: already-closed socket returned while query is active, followed by end({ timeout: 0 }).
    const poolA = postgres(url.href, {
      max: 1,
      fetch_types: false,
      socket: () => Promise.resolve(closedSocket),
    } as Parameters<typeof postgres>[1]);
    const errA = await poolA`select 1 as closed_sock_a`.catch(
      (error: unknown) => error,
    );
    expect(errA).toMatchObject({ code: 'CONNECTION_CLOSED' });
    await poolA.end({ timeout: 0 });

    // Case 2: end({ timeout: 0 }) arrives while custom socket factory is still pending,
    // then the factory resolves with an already-closed socket (closedPermanently branch).
    const releaseSockB = deferred<Socket>();
    const poolB = postgres(url.href, {
      max: 1,
      fetch_types: false,
      socket: () => releaseSockB.promise,
    } as Parameters<typeof postgres>[1]);
    const pendingB = poolB`select 1 as closed_sock_b`.catch(
      (error: unknown) => error,
    );
    await delay(20);
    const endingB = poolB.end({ timeout: 0 });
    releaseSockB.resolve(closedSocket);
    await endingB;
    expect(await pendingB).toMatchObject({
      code: expect.stringMatching(
        /^(CONNECTION_CLOSED|CONNECTION_ENDED|CONNECTION_DESTROYED)$/u,
      ),
    });

    // Case 3: end({ timeout: 0 }) destroys before factory resolves with an already-closed socket
    // (discardStaleSocket branch).
    const releaseSockC = deferred<Socket>();
    const poolC = postgres(url.href, {
      max: 1,
      fetch_types: false,
      socket: () => releaseSockC.promise,
    } as Parameters<typeof postgres>[1]);
    const pendingC = poolC`select 1 as closed_sock_c`.catch(
      (error: unknown) => error,
    );
    await delay(20);
    await poolC.end({ timeout: 0 });
    expect(await pendingC).toMatchObject({ code: 'CONNECTION_DESTROYED' });
    releaseSockC.resolve(closedSocket);
    await delay(20);
  }, 10_000);

  it('retires busy connections on sql.close() and keeps unused slots reusable', async () => {
    const url = fixtureUrl();
    const pool = postgres(url.href, { max: 2, fetch_types: false });
    const closePool = () =>
      (pool as unknown as { close(): Promise<void> }).close();
    const seen: { connection: number; statement: string }[] = [];
    pool.options.debug = (connection, statement) =>
      seen.push({ connection, statement });
    try {
      // Warm only slot 1; slot 2 stays unused with socket === null.
      const [warm] = await pool`select 1 as warm_slot`;
      expect(warm).toEqual({ warm_slot: 1 });
      const firstConn = seen.at(-1)!.connection;

      // Put slot 1 onto queues.busy while sql.close() runs.
      const slow = pool`select pg_sleep(0.25), 1 as slow_one`.execute();
      await expect
        .poll(() => seen.some((entry) => entry.statement.includes('slow_one')))
        .toBe(true);
      const closing = closePool();
      // A new query after sql.close() must NOT pipeline onto the retiring busy connection.
      const afterClose = pool`select 2 as fresh_slot`.execute();
      await Promise.all([slow, closing, afterClose]);
      const freshEntry = seen.find((e) => e.statement.includes('fresh_slot'));
      expect(freshEntry).toBeDefined();
      expect(freshEntry!.connection).not.toBe(firstConn);

      // Calling sql.close() again while slots have socket === null must keep them reusable.
      await closePool();
      await closePool();
      const [reused] = await pool`select 3 as after_double_close`;
      expect(reused).toEqual({ after_double_close: 3 });
    } finally {
      await pool.end({ timeout: 2 });
    }
  }, 15_000);

  it('honors connect_timeout during default sql.end() and long-timeout sql.end()', async () => {
    const url = fixtureUrl();
    const accepted = new Set<Socket>();
    const silent = createServer((socket) => {
      accepted.add(socket);
      socket.resume();
      socket.on('close', () => accepted.delete(socket));
    });
    silent.listen(0, '127.0.0.1');
    await once(silent, 'listening');
    const address = silent.address();
    if (!address || typeof address === 'string')
      throw Error('Missing silent server port');
    const silentUrl = new URL(url.href);
    silentUrl.hostname = '127.0.0.1';
    silentUrl.port = String(address.port);

    try {
      // Case 1: default sql.end() (timeout: null) must not swallow connect_timeout.
      const poolDefault = postgres(silentUrl.href, {
        max: 1,
        connect_timeout: 0.15,
        fetch_types: false,
      });
      const startedDefault = Date.now();
      const queryDefault = poolDefault`select 1 as silent_default`
        .execute()
        .catch((error: unknown) => error);
      await expect.poll(() => accepted.size).toBe(1);
      await poolDefault.end();
      const elapsedDefault = Date.now() - startedDefault;
      expect(await queryDefault).toMatchObject({ code: 'CONNECT_TIMEOUT' });
      expect(elapsedDefault).toBeLessThan(1500);
      await expect.poll(() => accepted.size).toBe(0);

      // Case 2: sql.end({ timeout }) longer than connect_timeout must settle on CONNECT_TIMEOUT.
      const poolLong = postgres(silentUrl.href, {
        max: 1,
        connect_timeout: 0.15,
        fetch_types: false,
      });
      const startedLong = Date.now();
      const queryLong = poolLong`select 1 as silent_long`
        .execute()
        .catch((error: unknown) => error);
      await expect.poll(() => accepted.size).toBe(1);
      await poolLong.end({ timeout: 2 });
      const elapsedLong = Date.now() - startedLong;
      expect(await queryLong).toMatchObject({ code: 'CONNECT_TIMEOUT' });
      expect(elapsedLong).toBeLessThan(1200);
      await expect.poll(() => accepted.size).toBe(0);
    } finally {
      for (const socket of accepted) socket.destroy();
      const closed = once(silent, 'close');
      silent.close();
      await closed;
    }
  }, 15_000);

  it('resets multihost failover retries after cancelling a cold startup query', async () => {
    const url = fixtureUrl();
    const badPort = await unusedLoopbackPort();
    const goodSockets = new Set<Socket>();
    let goodDials = 0;
    const goodProxy = createServer((clientSocket) => {
      goodDials += 1;
      goodSockets.add(clientSocket);
      clientSocket.on('close', () => goodSockets.delete(clientSocket));
      if (goodDials === 1) {
        // Hold dial #1 in startup handshake so q1 cancels after failing over from badPort.
        return;
      }
      const upstream = createConnection({
        host: url.hostname,
        port: Number(url.port),
      });
      goodSockets.add(upstream);
      upstream.on('close', () => goodSockets.delete(upstream));
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
      clientSocket.on('error', () => upstream.destroy());
      upstream.on('error', () => clientSocket.destroy());
    });
    goodProxy.listen(0, '127.0.0.1');
    await once(goodProxy, 'listening');
    const address = goodProxy.address();
    if (!address || typeof address === 'string')
      throw Error('Missing multihost proxy port');

    const pool = postgres(url.href, {
      host: ['127.0.0.1', '127.0.0.1'],
      port: [badPort, address.port],
      max: 1,
      fetch_types: false,
    } as unknown as Parameters<typeof postgres>[1]);

    try {
      const q1 = pool`select 1 as failover_cancelled`;
      const q1Result = q1.execute().catch((error: unknown) => error);
      await expect.poll(() => goodDials).toBe(1);

      await q1.cancel();
      expect(await q1Result).toMatchObject({ code: '57014' });

      // hostIndex wrapped back to badPort (index 0); q2 must still fail over to goodProxy.
      const [q2] = await pool`select 2 as failover_recovered`;
      expect(q2).toEqual({ failover_recovered: 2 });
      expect(goodDials).toBe(2);
    } finally {
      await pool.end({ timeout: 2 });
      for (const socket of goodSockets) socket.destroy();
      const closed = once(goodProxy, 'close');
      goodProxy.close();
      await closed;
    }
  }, 15_000);

  it('settles the original query when its separate CancelRequest socket fails to open', async () => {
    const url = fixtureUrl();
    const observer = postgres(url.href, { max: 2 });
    const held = deferred();
    const release = deferred();
    const lock = randomUUID();
    let dials = 0;
    const pool = postgres(url.href, {
      max: 1,
      fetch_types: false,
      socket: async () => {
        if (++dials === 2)
          throw Error('CancelRequest fixture rejected the dial');
        const socket = createConnection({
          host: url.hostname,
          port: Number(url.port),
        });
        await once(socket, 'connect');
        return socket;
      },
    } as Parameters<typeof postgres>[1]);
    const blocking = observer.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${lock}))`;
      held.resolve();
      await release.promise;
    });
    try {
      await held.promise;
      const [backend] = await pool<
        { pid: number }[]
      >`select pg_backend_pid() pid`;
      const query = pool`select pg_advisory_xact_lock(hashtext(${lock})), 42 as value`;
      const result = query.execute();
      await expect
        .poll(
          async () =>
            (
              await observer`select wait_event_type from pg_stat_activity where pid=${backend!.pid}`
            )[0]?.wait_event_type,
        )
        .toBe('Lock');
      query.cancel();
      await expect.poll(() => dials).toBe(2);
      release.resolve();
      expect((await result)[0]).toMatchObject({ value: 42 });
      expect((await pool`select pg_backend_pid() pid`)[0]).toEqual(backend);
    } finally {
      release.resolve();
      await blocking;
      await pool.end({ timeout: 2 });
      await observer.end({ timeout: 2 });
    }
  });

  it('resolves sql.close() across cold-start cancel, backoff cancel, and custom socket failures without stale ending state', async () => {
    const url = fixtureUrl();
    const proxySockets = new Set<Socket>();
    let mode: 'hold' | 'eof' | 'forward' = 'hold';
    let proxyDials = 0;
    const proxy = createServer((clientSocket) => {
      proxyDials += 1;
      proxySockets.add(clientSocket);
      clientSocket.on('close', () => proxySockets.delete(clientSocket));
      if (mode === 'hold') return;
      if (mode === 'eof') {
        clientSocket.end();
        return;
      }
      const upstream = createConnection({
        host: url.hostname,
        port: Number(url.port),
      });
      proxySockets.add(upstream);
      upstream.on('close', () => proxySockets.delete(upstream));
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
      clientSocket.on('error', () => upstream.destroy());
      upstream.on('error', () => clientSocket.destroy());
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const address = proxy.address();
    if (!address || typeof address === 'string')
      throw Error('Missing proxy port');
    const proxyUrl = new URL(url.href);
    proxyUrl.hostname = '127.0.0.1';
    proxyUrl.port = String(address.port);

    // Subcase A: sql.close() while handshaking + cancelInitial must resolve and leave slot clean.
    const poolA = postgres(proxyUrl.href, { max: 1, fetch_types: false });
    const closePoolA = () =>
      (poolA as unknown as { close(): Promise<void> }).close();
    try {
      const q1 = poolA`select 1 as close_handshake`;
      const q1Err = q1.execute().catch((error: unknown) => error);
      await expect.poll(() => proxyDials).toBe(1);

      const closingA = closePoolA();
      await q1.cancel();
      expect(await q1Err).toMatchObject({ code: '57014' });
      await closingA;

      mode = 'forward';
      const [firstLive] = await poolA`select pg_backend_pid() as pid`;
      const [secondLive] = await poolA`select pg_backend_pid() as pid`;
      expect(secondLive?.pid).toBe(firstLive?.pid);
    } finally {
      await poolA.end({ timeout: 2 });
    }

    // Subcase B: sql.close() during reconnectTimer backoff + cancelInitial must resolve immediately.
    mode = 'eof';
    const poolB = postgres(proxyUrl.href, {
      max: 1,
      fetch_types: false,
      backoff: () => 5,
    });
    const closePoolB = () =>
      (poolB as unknown as { close(): Promise<void> }).close();
    try {
      // Trigger closedTime + 5s backoff delay with one failed startup attempt.
      const failed = await poolB`select 1 as trigger_backoff`.catch(
        (error: unknown) => error,
      );
      expect(failed).toMatchObject({ code: 'CONNECTION_CLOSED' });

      const dialsBeforeBackoff = proxyDials;
      const qBackoff = poolB`select 2 as backoff_cancel`;
      const qBackoffErr = qBackoff.execute().catch((error: unknown) => error);
      await delay(30);
      expect(proxyDials).toBe(dialsBeforeBackoff);

      const startedCloseB = Date.now();
      const closingB = closePoolB();
      await qBackoff.cancel();
      expect(await qBackoffErr).toMatchObject({ code: '57014' });
      await closingB;
      expect(Date.now() - startedCloseB).toBeLessThan(1500);
    } finally {
      await poolB.end({ timeout: 2 });
    }

    // Subcase C: sql.close() while custom options.socket() rejects or returns an already-closed socket.
    let attemptIndex = 0;
    const gateThrow = deferred<void>();
    const gateClosed = deferred<void>();
    const closedSocket = new Socket();
    closedSocket.on('error', () => {});
    const closedSocketEvent = once(closedSocket, 'close');
    closedSocket.destroy();
    await closedSocketEvent;

    const poolC = postgres(url.href, {
      max: 1,
      fetch_types: false,
      backoff: () => 0,
      socket: async () => {
        attemptIndex += 1;
        if (attemptIndex === 1) {
          await gateThrow.promise;
          throw Error('CUSTOM_SOCKET_BOOM');
        }
        if (attemptIndex === 2) {
          await gateClosed.promise;
          return closedSocket;
        }
        const live = createConnection({
          host: url.hostname,
          port: Number(url.port),
        });
        await once(live, 'connect');
        return live;
      },
    } as unknown as Parameters<typeof postgres>[1]);
    const closePoolC = () =>
      (poolC as unknown as { close(): Promise<void> }).close();
    try {
      const qThrow = poolC`select 1 as socket_throw`
        .execute()
        .catch((error: unknown) => error);
      await expect.poll(() => attemptIndex).toBe(1);
      const closingThrow = closePoolC();
      gateThrow.resolve();
      expect(await qThrow).toMatchObject({ message: 'CUSTOM_SOCKET_BOOM' });
      await closingThrow;

      const qClosed = poolC`select 2 as socket_closed`
        .execute()
        .catch((error: unknown) => error);
      await expect.poll(() => attemptIndex).toBe(2);
      const closingClosed = closePoolC();
      gateClosed.resolve();
      expect(await qClosed).toMatchObject({ code: 'CONNECTION_CLOSED' });
      await closingClosed;

      const [ok1] = await poolC`select pg_backend_pid() as pid`;
      const [ok2] = await poolC`select pg_backend_pid() as pid`;
      expect(ok2?.pid).toBe(ok1?.pid);
    } finally {
      await poolC.end({ timeout: 2 });
      for (const socket of proxySockets) socket.destroy();
      const closed = once(proxy, 'close');
      proxy.close();
      await closed;
    }
  }, 15_000);

  it('catches synchronous tls.connect errors without unhandled rejections or hanging sql.end()', async () => {
    const url = fixtureUrl();
    const serverSockets = new Set<Socket>();
    const sslServer = createServer((socket) => {
      serverSockets.add(socket);
      socket.on('close', () => serverSockets.delete(socket));
      socket.once('data', () => {
        socket.write('S');
      });
    });
    sslServer.listen(0, '127.0.0.1');
    await once(sslServer, 'listening');
    const address = sslServer.address();
    if (!address || typeof address === 'string')
      throw Error('Missing SSL test server port');
    const sslUrl = new URL(url.href);
    sslUrl.hostname = '127.0.0.1';
    sslUrl.port = String(address.port);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const pool = postgres(sslUrl.href, {
      max: 1,
      fetch_types: false,
      ssl: { cert: 'NOT-A-VALID-PEM' },
    });
    try {
      const err = await pool`select 1 as bad_tls`.catch(
        (error: unknown) => error,
      );
      expect(err).toBeInstanceOf(Error);
      const startedEnd = Date.now();
      await pool.end({ timeout: 0.5 });
      expect(Date.now() - startedEnd).toBeLessThan(450);
      await expect.poll(() => serverSockets.size).toBe(0);
      await delay(30);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      for (const socket of serverSockets) socket.destroy();
      const closed = once(sslServer, 'close');
      sslServer.close();
      await closed;
    }
  }, 15_000);

  it('bounds sql.end({ timeout }) on authenticated half-open and readOnly sockets while keeping delayed onclose', async () => {
    const url = fixtureUrl();
    const openSockets = new Set<Socket>();
    const releaseFin: (() => void)[] = [];
    const proxy = createServer({ allowHalfOpen: true }, (clientSocket) => {
      openSockets.add(clientSocket);
      clientSocket.on('close', () => openSockets.delete(clientSocket));
      const upstream = createConnection({
        host: url.hostname,
        port: Number(url.port),
        allowHalfOpen: true,
      });
      openSockets.add(upstream);
      upstream.on('close', () => openSockets.delete(upstream));
      const finGate = deferred<void>();
      releaseFin.push(() => finGate.resolve());
      let holdReplies = false;
      clientSocket.on('data', (chunk) => {
        if (chunk.includes(Buffer.from('hold_half_open'))) holdReplies = true;
        if (!upstream.destroyed) upstream.write(chunk);
      });
      upstream.on('data', (chunk) => {
        if (!holdReplies && !clientSocket.destroyed) clientSocket.write(chunk);
      });
      clientSocket.once('end', () => upstream.end());
      upstream.once('end', () => {
        void finGate.promise.then(() => {
          if (!clientSocket.destroyed) clientSocket.end();
        });
      });
      clientSocket.on('error', () => upstream.destroy());
      upstream.on('error', () => clientSocket.end());
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const address = proxy.address();
    if (!address || typeof address === 'string')
      throw Error('Missing half-open proxy port');
    const proxyUrl = new URL(url.href);
    proxyUrl.hostname = '127.0.0.1';
    proxyUrl.port = String(address.port);

    try {
      // Case 1: busy authenticated query + sql.end({ timeout: 0 }) must return immediately
      // without destroying the half-open socket, then fire onclose once peer FIN arrives.
      let oncloseA = 0;
      const poolA = postgres(proxyUrl.href, {
        max: 1,
        fetch_types: false,
        onclose: () => {
          oncloseA += 1;
        },
      });
      expect(await poolA`select 1 as warm_a`).toEqual([{ warm_a: 1 }]);
      const stalledA = poolA`select 1 as hold_half_open`
        .execute()
        .catch((error: unknown) => error);
      await delay(30);
      const tA = Date.now();
      await poolA.end({ timeout: 0 });
      expect(Date.now() - tA).toBeLessThan(350);
      expect(await stalledA).toMatchObject({ code: 'CONNECTION_DESTROYED' });
      expect(oncloseA).toBe(0);
      releaseFin.shift()?.();
      await expect.poll(() => oncloseA).toBe(1);

      // Case 2: authenticated socket half-closed via sql.close() (readyState === 'readOnly')
      // must still respect subsequent sql.end({ timeout: 0.1 }) instead of hanging.
      let oncloseB = 0;
      const poolB = postgres(proxyUrl.href, {
        max: 1,
        fetch_types: false,
        onclose: () => {
          oncloseB += 1;
        },
      });
      expect(await poolB`select 2 as warm_b`).toEqual([{ warm_b: 2 }]);
      const closingB = (poolB as unknown as { close(): Promise<void> }).close();
      await delay(30);
      const tB = Date.now();
      await poolB.end({ timeout: 0.1 });
      await closingB;
      expect(Date.now() - tB).toBeLessThan(500);
      expect(oncloseB).toBe(0);
      releaseFin.shift()?.();
      await expect.poll(() => oncloseB).toBe(1);
    } finally {
      for (const resolve of releaseFin) resolve();
      for (const socket of openSockets) socket.destroy();
      const closed = once(proxy, 'close');
      proxy.close();
      await closed;
    }
  }, 15_000);

  it('stops processing coalesced startup frames after synchronous cancelInitial without killing queued live queries', async () => {
    const url = fixtureUrl();
    let cancelled = false;
    let firstQuery: ReturnType<ReturnType<typeof postgres>> | undefined;
    const pool = postgres(url.href, {
      max: 1,
      fetch_types: false,
      onparameter() {
        if (!cancelled && firstQuery) {
          cancelled = true;
          void firstQuery.cancel();
        }
      },
    });
    try {
      firstQuery = pool`select 1 as coalesced_cancel`;
      const q1 = firstQuery.execute().catch((error: unknown) => error);
      const q2 = pool`select 2 as coalesced_live`.execute();
      expect(await q1).toMatchObject({ code: '57014' });
      expect(await q2).toEqual([{ coalesced_live: 2 }]);
    } finally {
      await pool.end({ timeout: 2 });
    }
  }, 15_000);

  it('notifies onclose when sql.end(0) interrupts an async custom socket factory and rejects foreign clients in openDatabaseNotifications when closed', async () => {
    const url = fixtureUrl();
    const gate = deferred<Socket>();
    let oncloseCount = 0;
    const pool = postgres(url.href, {
      max: 1,
      fetch_types: false,
      onclose: () => {
        oncloseCount += 1;
      },
      socket: () => gate.promise,
    } as unknown as Parameters<typeof postgres>[1]);
    const lateSocket = new Socket();
    lateSocket.on('error', () => {});
    const pending = pool`select 1 as async_socket_end`
      .execute()
      .catch((error: unknown) => error);
    await delay(20);
    await pool.end({ timeout: 0 });
    expect(await pending).toMatchObject({ code: 'CONNECTION_DESTROYED' });
    gate.resolve(lateSocket);
    await expect.poll(() => lateSocket.destroyed).toBe(true);
    await expect.poll(() => oncloseCount).toBe(1);

    // P2-2: openDatabaseNotifications must reject foreign clients even when process pool is closed (client === undefined).
    await closeDatabase();
    const foreign = postgres(url.href, { max: 1, fetch_types: false });
    try {
      expect(() =>
        openDatabaseNotifications(foreign, ['test_channel'], () => {}),
      ).toThrow('Notification connection must use the process database');
    } finally {
      await foreign.end({ timeout: 2 });
    }
  }, 15_000);
});

suite('short reads on real PostgreSQL', () => {
  afterEach(async () => {
    try {
      await closeDatabase();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  it('ends the proof before notifying borrowers and leaves inherited async work free to read', async () => {
    const source = postgres(fixtureUrl().href, { max: 1 });
    const personId = randomUUID();
    const caller = new AbortController();
    const later = deferred();
    const initialListeners = getEventListeners(caller.signal, 'abort').length;
    let proved: AbortSignal | undefined;
    let whenAborted: AbortSignal | undefined;
    try {
      const { continuing } = await PostgresPersonVmStore.withProofReadSignal(
        personId,
        caller.signal,
        async () => {
          proved = PostgresPersonVmStore.proofReadSignalFor(personId);
          expect(proved?.aborted).toBe(false);
          proved!.addEventListener(
            'abort',
            () => {
              whenAborted = PostgresPersonVmStore.proofReadSignalFor(personId);
            },
            { once: true },
          );
          expect(
            await withDatabaseShortRead(proved!, readOnlyProbe, source),
          ).toEqual({ ready: 1, mode: 'on' });
          return {
            continuing: later.promise.then(() => {
              expect(
                PostgresPersonVmStore.proofReadSignalFor(personId),
              ).toBeUndefined();
              return withDatabaseShortRead(
                caller.signal,
                readOnlyProbe,
                source,
              );
            }),
          };
        },
      );
      expect(proved?.aborted).toBe(true);
      expect(whenAborted).toBeUndefined();
      expect(getEventListeners(caller.signal, 'abort')).toHaveLength(
        initialListeners,
      );
      later.resolve();
      await expect(continuing).resolves.toEqual({ ready: 1, mode: 'on' });
    } finally {
      caller.abort();
      await source.end({ timeout: 2 });
    }
  });

  it('reaches the healthy endpoint during a checkout with a silent primary', async () => {
    const url = fixtureUrl();
    const dials = blackholePrimary(url, await unusedLoopbackPort());
    await expect(
      withDatabaseShortRead(new AbortController().signal, readOnlyProbe),
    ).resolves.toEqual({ ready: 1, mode: 'on' });
    expect(dials).toEqual(['localhost', url.hostname]);
  }, 12_000);

  it.each([
    ['disable', false],
    ['prefer', false],
    ['prefer', true],
  ] as const)(
    'reaches the healthy endpoint after a silent startup with sslmode=%s and TLS reply=%s',
    async (sslmode, respondWithTls) => {
      const url = fixtureUrl();
      const accepted = vi.fn();
      const clientHello = vi.fn();
      const sockets = new Set<Socket>();
      const socketErrors: NodeJS.ErrnoException[] = [];
      const server = createServer((socket) => {
        accepted();
        sockets.add(socket);
        socket.on('error', (error) => socketErrors.push(error));
        socket.once('close', () => sockets.delete(socket));
        if (respondWithTls)
          socket.once('data', () => {
            socket.once('data', (message) => clientHello(message[0]));
            socket.write('S');
          });
      });
      server.listen(0, url.hostname);
      await once(server, 'listening');
      try {
        const address = server.address();
        if (!address || typeof address === 'string')
          throw Error('Missing silent endpoint');
        url.searchParams.set('sslmode', sslmode);
        vi.stubEnv(
          'DATABASE_URL',
          url.href.replace(
            `@${url.host}/`,
            `@${url.hostname}:${address.port},${url.host}/`,
          ),
        );
        await expect(
          withDatabaseShortRead(new AbortController().signal, readOnlyProbe),
        ).resolves.toEqual({ ready: 1, mode: 'on' });
        expect(databaseShortReadCapacity()).toContainEqual(
          expect.objectContaining({ purpose: 'short-read', unconfirmed: 1 }),
        );
        expect(accepted.mock.calls.length).toBeLessThanOrEqual(2);
        if (respondWithTls) expect(clientHello).toHaveBeenCalledWith(0x16);
      } finally {
        const closed = once(server, 'close');
        server.close();
        for (const socket of sockets) socket.destroy();
        await closed;
      }
      expect(
        socketErrors.filter((error) => error.code !== 'ECONNRESET'),
      ).toEqual([]);
    },
    12_000,
  );

  it('keeps the next endpoint when cancellation retires a cold checkout', async () => {
    const url = fixtureUrl();
    const primary = deferred();
    const dials = blackholePrimary(url, await unusedLoopbackPort(), () =>
      primary.resolve(),
    );
    const caller = new AbortController();
    const cancelled = Error('quit during the primary dial');
    const read = withDatabaseShortRead(caller.signal, readOnlyProbe);
    const rejection = read.catch((error: unknown) => error);
    await primary.promise;
    caller.abort(cancelled);
    await expect(rejection).resolves.toBe(cancelled);

    // All four slots are exercised so the assertion also covers the slot
    // returning asynchronously after the driver joins its cancelled dial.
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        withDatabaseShortRead(new AbortController().signal, readOnlyProbe),
      ),
    );
    expect(results).toEqual(Array(4).fill({ ready: 1, mode: 'on' }));
    expect(dials.filter((host) => host === 'localhost')).toHaveLength(4);
    expect(dials.filter((host) => host === url.hostname)).toHaveLength(4);
  }, 12_000);

  it('bounds retries and retains the dial error when every endpoint refuses', async () => {
    const url = fixtureUrl();
    const first = await unusedLoopbackPort();
    const second = await unusedLoopbackPort();
    vi.stubEnv(
      'DATABASE_URL',
      url.href.replace(
        `@${url.host}/`,
        `@${url.hostname}:${first},${url.hostname}:${second}/`,
      ),
    );
    const connect = vi.spyOn(Socket.prototype, 'connect');
    await expect(
      withDatabaseShortRead(new AbortController().signal, readOnlyProbe),
    ).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(connect.mock.calls.map(([options]) => options)).toEqual([
      { host: url.hostname, port: first },
      { host: url.hostname, port: second },
      { host: url.hostname, port: first },
      { host: url.hostname, port: second },
    ]);
  }, 12_000);

  it('joins shutdown after authentication during the first owned SQL statement', async () => {
    const url = fixtureUrl();
    const proxy = await pauseStatement(url);
    vi.stubEnv('DATABASE_URL', proxy.endpoint.href);
    const callback = vi.fn(readOnlyProbe);
    const read = withDatabaseShortRead(new AbortController().signal, callback);
    const outcome = read.catch((error: unknown) => error);
    try {
      const statement = await Promise.race([
        proxy.statement,
        outcome.then(() => {
          throw Error('Reader stopped before issuing its first SQL statement');
        }),
      ]);
      await closeDatabase();
      expect(statement).toContain('pg_catalog.set_config(');
      await expect(outcome).resolves.toMatchObject({
        message: 'DATABASE_SHORT_READS_CLOSED',
      });
      expect(callback).not.toHaveBeenCalled();
    } finally {
      await proxy.close();
    }

    vi.stubEnv('DATABASE_URL', url.href);
    await expect(
      withDatabaseShortRead(new AbortController().signal, readOnlyProbe),
    ).resolves.toEqual({ ready: 1, mode: 'on' });
  }, 12_000);

  it('keeps one verified session for warm projections and restores transaction-local settings', async () => {
    const url = fixtureUrl();
    const admin = postgres(url.href, { max: 1 });
    const schema = 'vm_projection_' + randomUUID().replaceAll('-', '');
    const personId = randomUUID();
    const statements: string[] = [];
    url.searchParams.set('search_path', schema);
    url.searchParams.set('lock_timeout', '100');
    url.searchParams.set('statement_timeout', '1500');
    url.searchParams.set('transaction_timeout', '1000');
    url.searchParams.set('idle_in_transaction_session_timeout', '700');
    url.searchParams.set('target_session_attrs', 'read-write');
    const proxy = await pauseStatement(url, (statement) => {
      statements.push(statement);
      return false;
    });
    vi.stubEnv('DATABASE_URL', proxy.endpoint.href);
    const signal = new AbortController().signal;
    const db = getDatabase();
    let limits: Parameters<typeof createDedicatedDatabase>[1];
    const store = new PostgresPersonVmStore(() =>
      createDedicatedDatabase(db, limits),
    );
    const hosts = createDEntryAccountHostStore(db);
    const readSettings = (sql: postgres.ISql) =>
      sql`select pg_backend_pid() as pid,
        current_setting('lock_timeout') as lock,
        current_setting('statement_timeout') as statement,
        current_setting('transaction_timeout') as lifetime,
        current_setting('idle_in_transaction_session_timeout') as idle,
        current_setting('transaction_read_only') as mode`;
    try {
      await admin`create schema ${admin(schema)}`;
      await admin`create table ${admin(schema)}.person_virtual_machines (
        person_id uuid primary key, gateway_ports integer[], last_activity_at timestamptz default now(),
        lease_expires_at timestamptz, stopped_at timestamptz, idle_since timestamptz,
        activity_observed_at timestamptz
      )`;
      await admin`insert into ${admin(schema)}.person_virtual_machines
        (person_id, gateway_ports) values (${personId}, array[6123,6124])`;
      await admin`create table ${admin(schema)}.allrice_d_entry_account_hosts (person_id uuid primary key)`;
      const denied = Error(
        'A failed first read must not roll back initialization',
      );
      await expect(
        withDatabaseShortRead(signal, async () => {
          throw denied;
        }),
      ).rejects.toBe(denied);
      const baseline = await db.shortRead!.project!(signal, readSettings);
      expect(baseline).toMatchObject([
        {
          lock: '100ms',
          statement: '1500ms',
          lifetime: '1s',
          idle: '700ms',
          mode: 'on',
        },
      ]);
      const before = statements.length;
      await expect(store.read(personId)).resolves.toMatchObject({
        personId,
        gatewayPorts: [6123, 6124],
      });
      await expect(store.read(personId, signal)).resolves.toMatchObject({
        personId,
        gatewayPorts: [6123, 6124],
      });
      await expect(
        PostgresPersonVmStore.withProofReadSignal(personId, signal, () =>
          hosts.read(personId),
        ),
      ).resolves.toBeNull();
      expect(statements.slice(before)).toEqual([
        expect.stringContaining('from person_virtual_machines vm'),
        expect.stringContaining('from allrice_d_entry_account_hosts'),
      ]);
      await expect(
        withDatabaseShortRead(signal, async (tx) => {
          await tx`set local lock_timeout = '25ms'`;
          return readSettings(tx);
        }),
      ).resolves.toEqual([{ ...baseline[0], lock: '25ms' }]);
      await expect(
        db.shortRead!.project!(signal, readSettings),
      ).resolves.toEqual(baseline);
      await expect(
        db.shortRead!.project!(
          signal,
          (sql) =>
            sql`delete from person_virtual_machines where person_id = ${personId}`,
        ),
      ).rejects.toMatchObject({ code: '25006' });
      await expect(
        withDatabaseShortRead(
          signal,
          async (tx) =>
            tx`select person_id from person_virtual_machines for share`,
          db,
          { publication: true },
        ),
      ).resolves.toEqual([{ person_id: personId }]);
      expect(
        statements.filter((sql) => sql.includes('pg_show_all_settings')),
      ).toHaveLength(1);
      expect(proxy.accepted).toHaveBeenCalledOnce();
      // The distinct limit selects the dedicated connection even on a busy CI runner.
      limits = { max: 1, lockTimeoutMs: 25, statementTimeoutMs: 1_000 };
      await expect(store.read(personId)).resolves.toMatchObject({
        personId,
        gatewayPorts: [6123, 6124],
      });
      expect(proxy.accepted).toHaveBeenCalledTimes(2);
    } finally {
      try {
        await closeDatabase();
        await admin`drop schema if exists ${admin(schema)} cascade`;
      } finally {
        await Promise.all([admin.end({ timeout: 2 }), proxy.close()]);
      }
    }
  });

  it.each([2, 4])(
    'uses an alternate after %s warm slots lose their endpoint and lets slow SQL finish',
    async (slots) => {
      const url = fixtureUrl();
      if (slots === 4) url.searchParams.set('idle_session_timeout', '500');
      let silent = false;
      const proxy = await pauseStatement(
        url,
        (sql) => silent && sql === 'begin read only',
        { keepUpstream: true, keepClient: slots === 4 },
      );
      vi.stubEnv(
        'DATABASE_URL',
        proxy.endpoint.href.replace(
          `@${proxy.endpoint.host}/`,
          `@${proxy.endpoint.host},${url.host}/`,
        ),
      );
      const signal = new AbortController().signal;
      const project = getDatabase().shortRead!.project!;
      const observer = postgres(fixtureUrl().href, { max: 1 });
      try {
        const readPid = (sql: postgres.ISql) =>
          sql`select pg_backend_pid() as pid, pg_sleep(0.05)`;
        // Hold each warm-up read until every slot reaches the database, so an
        // early read cannot return its backend to a later warm-up read.
        const { reads } = await observer.begin(async (tx) => {
          const lock = randomUUID();
          await tx`select pg_advisory_xact_lock(hashtext(${lock}))`;
          const warmRead = (sql: postgres.ISql) => sql`
            select pg_backend_pid() as pid,
              pg_advisory_xact_lock_shared(hashtext(${lock}))
          `;
          const reads = Promise.all(
            Array.from({ length: slots }, () => project(signal, warmRead)),
          );
          void reads.catch(() => undefined);
          await expect
            .poll(
              async () => {
                const [row] = await tx`
                select count(*)::int as waiting
                from pg_locks
                where locktype = 'advisory' and not granted
                  and pg_backend_pid() = any(pg_blocking_pids(pid))
              `;
                return row?.waiting;
              },
              { timeout: 5_000 },
            )
            .toBe(slots);
          return { reads };
        });
        const primary = (await reads).map(([row]) => row!.pid);
        expect(new Set(primary).size).toBe(slots);
        expect(proxy.accepted).toHaveBeenCalledTimes(slots);
        if (slots === 4) {
          proxy.muteReplies();
          await delay(650);
        }
        silent = true;
        const read = project(AbortSignal.timeout(2_500), readPid);
        await Promise.race([
          proxy.statement,
          read.then(() => {
            throw Error('Warm endpoint did not receive the projection');
          }),
        ]);
        const [replacement] = await read;
        expect(replacement?.pid).toBeTypeOf('number');
        expect(primary).not.toContain(replacement?.pid);
        await expect(
          project(signal, (sql) => sql`select 1 as ready, pg_sleep(1.8)`),
        ).resolves.toMatchObject([{ ready: 1 }]);
      } finally {
        try {
          await proxy.close();
          await closeDatabase();
        } finally {
          await observer.end({ timeout: 2 });
        }
      }
    },
    16_000,
  );

  it('keeps a late projection charged through its execution and second idle window', async () => {
    const url = fixtureUrl();
    const proxy = await pauseStatement(
      url,
      (sql) => sql.includes('held_projection'),
      { keepUpstream: true, holdStatement: true },
    );
    const source = postgres(proxy.endpoint.href, { max: 1 });
    const admin = postgres(url.href, { max: 1 });
    const pool = createPostgresShortReadPool(source.options, {
      max: 1,
      retain: true,
    });
    const caller = new AbortController();
    const reason = Error('withdraw a projection before its proxy forwards it');
    const signal = new AbortController().signal;
    try {
      const pid = (sql: postgres.ISql) => sql`select pg_backend_pid() as pid`;
      const [original] = await pool.project(signal, pid);
      const blocked = pool.project(caller.signal, (sql) =>
        sql.unsafe('select pg_sleep(2.5) /* held_projection */').simple(),
      );
      const outcome = blocked.catch((error: unknown) => error);
      await Promise.race([
        proxy.statement,
        outcome.then(() => {
          throw Error('Proxy did not receive the projection');
        }),
      ]);
      const intercepted = performance.now();
      caller.abort(reason);
      await expect(
        Promise.race([outcome, delay(250, 'still waiting for PostgreSQL')]),
      ).resolves.toBe(reason);
      await delay(Math.max(0, intercepted + 3_000 - performance.now()));
      proxy.forwardHeldStatement();
      await vi.waitFor(async () => {
        await expect(
          admin`select wait_event from pg_stat_activity where pid=${original!.pid}`,
        ).resolves.toEqual([{ wait_event: 'PgSleep' }]);
      });
      await delay(Math.max(0, intercepted + 8_250 - performance.now()));
      await expect(
        admin`select state from pg_stat_activity where pid=${original!.pid}`,
      ).resolves.toEqual([{ state: 'idle' }]);
      const waiting = AbortSignal.timeout(500);
      await expect(pool.project(waiting, pid)).rejects.toMatchObject({
        name: 'TimeoutError',
      });
      expect(proxy.accepted).toHaveBeenCalledOnce();
    } finally {
      caller.abort(reason);
      await proxy.close();
      await Promise.all([pool.close(), source.end(), admin.end()]);
    }
  }, 16_000);

  it.each(['checkout', 'reopen after disconnect', 'close of an idle socket'])(
    'keeps the upstream idle capacity charged during %s',
    async (path) => {
      const url = fixtureUrl();
      url.searchParams.set('idle_session_timeout', '1500');
      const proxy = await pauseStatement(url, () => false, {
        keepUpstream: true,
        keepIdleUpstream: path === 'close of an idle socket',
      });
      const source = postgres(proxy.endpoint.href, { max: 1 });
      const admin = postgres(url.href, { max: 1 });
      let activeSocket: Socket | undefined;
      Reflect.set(source.options, 'socket', async () => {
        const socket = createConnection({
          host: proxy.endpoint.hostname,
          port: Number(proxy.endpoint.port),
        });
        await once(socket, 'connect');
        activeSocket = socket;
        return socket;
      });
      const pool = createPostgresShortReadPool(source.options, {
        max: 1,
        retain: true,
      });
      const readPid = (sql: postgres.ISql) =>
        sql`select pg_backend_pid() as pid`;
      const signal = new AbortController().signal;
      let next = pool;
      try {
        const [original] = await pool.project(signal, readPid);
        if (path !== 'close of an idle socket') {
          const disconnected = once(activeSocket!, 'close');
          proxy.disconnectClients();
          await disconnected;
        }
        let closed: Promise<void> | undefined;
        if (path === 'checkout') {
          await expect(
            pool.project(AbortSignal.timeout(300), readPid),
          ).rejects.toMatchObject({ name: 'TimeoutError' });
        } else {
          closed = pool.close();
          await expect(
            Promise.race([closed, delay(300, 'upstream still idle')]),
          ).resolves.toBe('upstream still idle');
        }
        expect(proxy.accepted).toHaveBeenCalledOnce();
        await expect(
          admin`select pid from pg_stat_activity where pid=${original!.pid}`,
        ).resolves.toEqual([original]);
        if (closed) {
          await closed;
          next = createPostgresShortReadPool(source.options, {
            max: 1,
            retain: true,
          });
        }
        const [replacement] = await next.project(signal, readPid);
        expect(replacement?.pid).not.toBe(original?.pid);
        await expect(
          admin`select pid from pg_stat_activity where pid=${original!.pid}`,
        ).resolves.toHaveLength(0);
      } finally {
        await proxy.close();
        await Promise.all([
          pool.close(),
          next.close(),
          source.end(),
          admin.end(),
        ]);
      }
    },
  );

  it('honors PostgreSQL login role and database lifetime defaults', async () => {
    const url = fixtureUrl();
    const admin = postgres(url.href, { max: 1 });
    const role = 'reader_' + randomUUID().replaceAll('-', '');
    const password = randomUUID().replaceAll('-', '');
    const database = decodeURIComponent(url.pathname.slice(1));
    let source: postgres.Sql | undefined;
    let pool: ReturnType<typeof createPostgresShortReadPool> | undefined;
    let proxy: Awaited<ReturnType<typeof pauseStatement>> | undefined;
    let firstStatement: string | undefined;
    try {
      await admin.unsafe(`create role "${role}" login password '${password}'`);
      await admin`alter role ${admin(role)} set transaction_timeout = '300ms'`;
      await admin`alter role ${admin(role)} in database ${admin(database)} set transaction_timeout = '500ms'`;
      await admin`alter role ${admin(role)} set idle_in_transaction_session_timeout = '230ms'`;
      await admin`alter role ${admin(role)} set idle_session_timeout = '1900ms'`;
      await admin`alter role ${admin(role)} in database ${admin(database)} set idle_session_timeout = '700ms'`;
      url.username = role;
      url.password = password;
      proxy = await pauseStatement(url, (statement) => {
        firstStatement ??= statement;
        return false;
      });
      source = postgres(proxy.endpoint.href, { max: 1 });
      pool = createPostgresShortReadPool(source.options, {
        max: 1,
        retain: true,
      });
      const signal = new AbortController().signal;
      const readSettings = (sql: postgres.ISql) =>
        sql`select current_setting('transaction_timeout') as lifetime,
            current_setting('idle_in_transaction_session_timeout') as idle_transaction,
            current_setting('idle_session_timeout') as idle_session`;
      const settings = [
        {
          lifetime: '500ms',
          idle_transaction: '230ms',
          idle_session: '700ms',
        },
      ];
      await expect(pool.project(signal, readSettings)).resolves.toEqual(
        settings,
      );
      // The dedicated reader binds its internal limit independently of
      // an injected text codec, which would otherwise disable the limit.
      source.options.serializers[25] = () => '0';
      await expect(
        PostgresPersonVmStore.readDedicatedSql(
          source.options,
          signal,
          async (tx) => readSettings(tx),
        ),
      ).resolves.toEqual(settings);
      expect(firstStatement).toContain('pg_catalog.pg_show_all_settings()');
    } finally {
      try {
        await Promise.all([pool?.close(), source?.end({ timeout: 2 })]);
        await admin`drop role if exists ${admin(role)}`;
      } finally {
        await Promise.all([admin.end({ timeout: 2 }), proxy?.close()]);
      }
    }
  });

  it.each([1, 4])(
    'falls back to the primary with %s slots after waiting for role-rejected backends',
    async (max) => {
      const url = fixtureUrl();
      const application = 'role_probe_' + randomUUID().replaceAll('-', '');
      url.searchParams.set('target_session_attrs', 'prefer-standby');
      url.searchParams.set('application_name', application);
      const proxy = await pauseStatement(url, () => false, {
        keepUpstream: true,
        keepIdleUpstream: true,
      });
      const source = postgres(
        proxy.endpoint.href.replace(
          `@${proxy.endpoint.host}/`,
          `@${proxy.endpoint.host},${url.host}/`,
        ),
        { max: 1 },
      );
      const pool = createPostgresShortReadPool(source.options, {
        max,
        retain: true,
      });
      try {
        const results = await Promise.all(
          Array.from({ length: max }, () =>
            pool.project(
              AbortSignal.timeout(3_000),
              (sql) => sql<{ readers: number }[]>`
                select count(*)::int as readers from pg_stat_activity
                where application_name=${application + '-short-read'}`,
            ),
          ),
        );
        for (const rows of results) {
          expect(rows[0]?.readers).toBeGreaterThan(0);
          expect(rows[0]?.readers).toBeLessThanOrEqual(max);
        }
        expect(proxy.accepted).toHaveBeenCalledTimes(2 * max);
      } finally {
        await proxy.close();
        await Promise.all([pool.close(), source.end()]);
      }
    },
  );

  it('encodes and decodes cold proof arrays without catalog discovery', async () => {
    vi.stubEnv('DATABASE_URL', fixtureUrl().href);
    const ids = [randomUUID(), randomUUID()];
    const labels = ['x,y', 'quoted "value"', 'back\\slash', 'NULL', null];
    await expect(
      withDatabaseShortRead(
        new AbortController().signal,
        async (tx) =>
          tx`select ${[7201, 7202]}::int4[] as ports,
              ${ids}::uuid[] as employees, ${tx.array(ids, 2950)} as explicit,
              ${labels}::text[] as models,
              ${ids[1]!}::uuid = any(${ids}::uuid[]) as admitted`,
      ),
    ).resolves.toEqual([
      {
        ports: [7201, 7202],
        employees: ids,
        explicit: ids,
        models: labels,
        admitted: true,
      },
    ]);
  });

  it('opens a repeatable read-only snapshot for scheduled authority', async () => {
    vi.stubEnv('DATABASE_URL', fixtureUrl().href);
    await expect(
      withDatabaseShortRead(
        new AbortController().signal,
        async (
          tx,
        ) => tx`select current_setting('transaction_isolation') as isolation,
          current_setting('transaction_read_only') as mode`,
        getDatabase(),
        { repeatableRead: true },
      ),
    ).resolves.toEqual([{ isolation: 'repeatable read', mode: 'on' }]);
  });

  it('joins a cancelled server-role check after PostgreSQL startup', async () => {
    const url = fixtureUrl();
    url.searchParams.set('idle_session_timeout', '500');
    const proxy = await pauseStatement(url, (sql) =>
      sql.includes('pg_is_in_recovery'),
    );
    proxy.endpoint.searchParams.set('target_session_attrs', 'read-write');
    vi.stubEnv('DATABASE_URL', proxy.endpoint.href);
    const caller = new AbortController();
    const cancelled = Error('quit during the server-role check');
    const callback = vi.fn(readOnlyProbe);
    const read = withDatabaseShortRead(caller.signal, callback);
    const outcome = read.catch((error: unknown) => error);
    try {
      const statement = await Promise.race([
        proxy.statement,
        outcome.then(() => {
          throw Error('Reader stopped before proving the server role');
        }),
      ]);
      caller.abort(cancelled);
      await expect(outcome).resolves.toBe(cancelled);
      await closeDatabase();
      expect(statement).toContain('default_transaction_read_only');
      expect(callback).not.toHaveBeenCalled();
    } finally {
      await proxy.close();
    }

    url.searchParams.set('target_session_attrs', 'read-write');
    vi.stubEnv('DATABASE_URL', url.href);
    await expect(
      withDatabaseShortRead(new AbortController().signal, readOnlyProbe),
    ).resolves.toEqual({ ready: 1, mode: 'on' });
  }, 12_000);

  it('rejects a primary before running a standby-only reader callback', async () => {
    const url = fixtureUrl();
    url.searchParams.set('target_session_attrs', 'standby');
    vi.stubEnv('DATABASE_URL', url.href);
    const callback = vi.fn(readOnlyProbe);
    await expect(
      withDatabaseShortRead(new AbortController().signal, callback),
    ).rejects.toMatchObject({ code: '08001' });
    expect(callback).not.toHaveBeenCalled();
  });

  it('uses a healthy peer when the first endpoint rejects startup at its connection limit', async () => {
    const url = fixtureUrl();
    const body = Buffer.from('SFATAL\0C53300\0Mfixture connection limit\0\0');
    const header = Buffer.alloc(5);
    header[0] = 0x45;
    header.writeInt32BE(body.length + 4, 1);
    const server = createServer((socket) => {
      socket.on('error', () => socket.destroy());
      socket.once('data', () => socket.end(Buffer.concat([header, body])));
    });
    server.listen(0, url.hostname);
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string')
        throw Error('Missing saturated endpoint');
      vi.stubEnv(
        'DATABASE_URL',
        url.href.replace(
          `@${url.host}/`,
          `@${url.hostname}:${address.port},${url.host}/`,
        ),
      );
      await expect(
        withDatabaseShortRead(new AbortController().signal, readOnlyProbe),
      ).resolves.toEqual({ ready: 1, mode: 'on' });
    } finally {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  });

  it('uses the healthy TLS endpoint after a peer certificate fails verification', async () => {
    const url = fixtureUrl();
    const temp = await mkdtemp(join(tmpdir(), 'short-read-tls-'));
    const material = async (name: string) => {
      const key = join(temp, name + '.key');
      const cert = join(temp, name + '.crt');
      execFileSync(
        '/usr/bin/openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-days',
          '1',
          '-subj',
          '/CN=localhost',
          '-keyout',
          key,
          '-out',
          cert,
        ],
        { stdio: 'ignore' },
      );
      return { key: await readFile(key), cert: await readFile(cert) };
    };
    try {
      const trusted = await material('trusted');
      const first = await tlsPostgresProxy(url, await material('unknown'));
      try {
        const healthy = await tlsPostgresProxy(url, trusted);
        try {
          const dsn = url.href.replace(
            `@${url.host}/`,
            `@localhost:${first.port},localhost:${healthy.port}/`,
          );
          const source = postgres(dsn, { ssl: { ca: trusted.cert }, max: 1 });
          try {
            await expect(
              withDatabaseShortRead(
                new AbortController().signal,
                readOnlyProbe,
                source,
              ),
            ).resolves.toEqual({ ready: 1, mode: 'on' });
            expect(first.accepted).toHaveBeenCalledOnce();
            expect(first.handoff).not.toHaveBeenCalled();
            expect(healthy.handoff).toHaveBeenCalledOnce();
            const namedSource = postgres(
              url.href.replace(`@${url.host}/`, `@localhost:${first.port}/`),
              { ssl: { ca: trusted.cert }, max: 1 },
            );
            const named = createPostgresShortReadPool(namedSource.options, {
              max: 1,
              retain: true,
              purpose: 'account-dedicated',
            });
            try {
              const read = vi.fn(readOnlyProbe);
              await expect(
                named.read(new AbortController().signal, read),
              ).rejects.toMatchObject({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
              await expect(
                named.read(AbortSignal.timeout(100), read),
              ).rejects.toMatchObject({
                code: 'DATABASE_SHORT_READ_CAPACITY_UNAVAILABLE',
              });
              expect(read).not.toHaveBeenCalled();
              expect(first.accepted).toHaveBeenCalledTimes(2);
              expect(named.unfinishedStartupFences()).toHaveLength(1);
            } finally {
              await named.close();
              await namedSource.end({ timeout: 2 });
            }
            const custom = postgres(url.href, { max: 1 });
            Reflect.set(custom.options, 'socket', async () => {
              const raw = createConnection({
                host: url.hostname,
                port: healthy.port,
              });
              await once(raw, 'connect');
              const reply = once(raw, 'data');
              const request = Buffer.alloc(8);
              request.writeInt32BE(8);
              request.writeInt32BE(80877103, 4);
              raw.write(request);
              const [response] = await reply;
              expect(response[0]).toBe(0x53);
              const socket = connectTls({
                socket: raw,
                ca: trusted.cert,
                servername: 'localhost',
              });
              await once(socket, 'secureConnect');
              return socket;
            });
            try {
              const signal = new AbortController().signal;
              for (let attempt = 0; attempt < 2; attempt++)
                await expect(
                  withDatabaseShortRead(signal, readOnlyProbe, custom),
                ).resolves.toEqual({ ready: 1, mode: 'on' });
            } finally {
              await custom.end({ timeout: 2 });
            }
          } finally {
            await source.end({ timeout: 2 });
          }
        } finally {
          await healthy.close();
        }
      } finally {
        await first.close();
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }, 12_000);

  it('falls back to a primary when the preferred standby dial is silent', async () => {
    const url = fixtureUrl();
    const silentPort = await unusedLoopbackPort();
    const dials = blackholePrimary(url, silentPort);
    url.searchParams.set('target_session_attrs', 'prefer-standby');
    vi.stubEnv(
      'DATABASE_URL',
      url.href.replace(
        `@${url.host}/`,
        `@${url.host},localhost:${silentPort}/`,
      ),
    );
    await expect(
      withDatabaseShortRead(new AbortController().signal, readOnlyProbe),
    ).resolves.toEqual({ ready: 1, mode: 'on' });
    expect(dials).toEqual([url.hostname, 'localhost', url.hostname]);
  }, 12_000);

  it('uses a known primary before retrying several silent standby endpoints', async () => {
    const url = fixtureUrl();
    const silentPort = await unusedLoopbackPort();
    const dials = blackholePrimary(url, silentPort);
    const silent = `localhost:${silentPort}`;
    url.searchParams.set('target_session_attrs', 'prefer-standby');
    vi.stubEnv(
      'DATABASE_URL',
      url.href.replace(
        `@${url.host}/`,
        `@${silent},${silent},${url.host},${silent}/`,
      ),
    );
    await expect(
      withDatabaseShortRead(new AbortController().signal, readOnlyProbe),
    ).resolves.toEqual({ ready: 1, mode: 'on' });
    expect(dials).toEqual([
      'localhost',
      'localhost',
      url.hostname,
      'localhost',
      url.hostname,
    ]);
  }, 12_000);

  it('opens a replacement on the first call after a healthy reader rotates', async () => {
    const url = fixtureUrl();
    const admin = postgres(url.href, { max: 1 });
    url.searchParams.set('max_lifetime', '1');
    vi.stubEnv('DATABASE_URL', url.href);
    const signal = new AbortController().signal;
    const pid = async (tx: TransactionSql) => {
      const [row] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      return row?.pid;
    };
    try {
      const initial = await withDatabaseShortRead(signal, pid);
      expect(initial).toBeTypeOf('number');
      await vi.waitFor(
        async () => {
          await expect(admin`select pid from pg_stat_activity
            where pid = ${initial!}`).resolves.toHaveLength(0);
        },
        { timeout: 3_000 },
      );
      const replacement = await withDatabaseShortRead(signal, pid);
      expect(replacement).toBeTypeOf('number');
      expect(replacement).not.toBe(initial);
    } finally {
      await admin.end({ timeout: 2 });
    }
  });

  it.each(['read-write', 'read-only'])(
    'checks %s against wire values before applying injected result transforms',
    async (role) => {
      const url = fixtureUrl();
      url.searchParams.set('target_session_attrs', role);
      const source = postgres(url.href, {
        connection: { default_transaction_read_only: true },
        max: 1,
        transform: {
          column: postgres.camel.column,
          row: {
            from: (row: postgres.Row) => {
              if (!('readValue' in row)) throw Error('Unexpected business row');
              return { transformed: row };
            },
          },
        },
      });
      const callback = vi.fn(
        async (tx: TransactionSql) => tx`select 1 as read_value`,
      );
      try {
        const read = withDatabaseShortRead(
          new AbortController().signal,
          callback,
          source,
        );
        if (role === 'read-write') {
          await expect(read).rejects.toMatchObject({ code: '08001' });
          expect(callback).not.toHaveBeenCalled();
        } else {
          await expect(read).resolves.toEqual([
            { transformed: { readValue: 1 } },
          ]);
          expect(callback).toHaveBeenCalledOnce();
        }
      } finally {
        await source.end({ timeout: 2 });
      }
    },
  );

  it('cancels a queued read on a borrowed pool without interrupting its current borrower', async () => {
    const onclose = vi.fn();
    const source = postgres(fixtureUrl().href, { max: 1, onclose });
    const cancelled = Error('quit while waiting for the borrowed connection');
    const callback = vi.fn(readOnlyProbe);
    try {
      const held = await source.reserve();
      try {
        const [original] = await held`select pg_backend_pid() as pid`;
        await expect(
          withDatabaseShortRead(
            new AbortController().signal,
            readOnlyProbe,
            source,
          ),
        ).resolves.toEqual({ ready: 1, mode: 'on' });
        expect(onclose).not.toHaveBeenCalled();
        const caller = new AbortController();
        const read = withDatabaseShortRead(caller.signal, callback, source);
        const outcome = read.catch((error: unknown) => error);
        caller.abort(cancelled);

        await expect(
          Promise.race([outcome, delay(1_500, 'still queued', { ref: false })]),
        ).resolves.toBe(cancelled);
        expect(callback).not.toHaveBeenCalled();
        await expect(held`select pg_backend_pid() as pid`).resolves.toEqual([
          original,
        ]);
      } finally {
        held.release();
      }
      await expect(
        withDatabaseShortRead(
          new AbortController().signal,
          readOnlyProbe,
          source,
        ),
      ).resolves.toEqual({ ready: 1, mode: 'on' });
      expect(callback).not.toHaveBeenCalled();
    } finally {
      await source.end({ timeout: 2 });
    }
  });

  it.each(['caller cancellation', 'deadline'])(
    'joins injected transaction setup after %s and preserves the original pool',
    async (reason) => {
      const proxy = await pauseStatement(fixtureUrl(), (sql) =>
        sql.includes('fixture_transaction_setup'),
      );
      const source = postgres(proxy.endpoint.href, { max: 1 });
      const caller = new AbortController();
      const queuedCaller = new AbortController();
      const cancelled = Error('quit during injected transaction setup');
      const callback = vi.fn(readOnlyProbe);
      try {
        const [original] = await source`select pg_backend_pid() as pid`;
        const read = withDatabaseShortRead(
          caller.signal,
          async (tx) => {
            await tx`set local statement_timeout = '2000ms' /* fixture_transaction_setup */`;
            return callback(tx);
          },
          source,
        );
        const outcome = read.catch((error: unknown) => error);
        await Promise.race([
          proxy.statement,
          outcome.then(() => {
            throw Error('Reader stopped before setting transaction limits');
          }),
        ]);
        const queued = withDatabaseShortRead(
          queuedCaller.signal,
          callback,
          source,
        );
        const queuedFailure = expect(queued).rejects.toBe(cancelled);
        queuedCaller.abort(cancelled);
        await queuedFailure;
        await expect(source`select pg_backend_pid() as pid`).resolves.toEqual([
          original,
        ]);

        if (reason === 'caller cancellation') {
          caller.abort(cancelled);
          await expect(
            Promise.race([
              outcome,
              delay(1_500, 'still waiting', { ref: false }),
            ]),
          ).resolves.toBe(cancelled);
        } else {
          await expect(outcome).resolves.toMatchObject({
            code: 'DATABASE_SHORT_READ_DEADLINE',
          });
        }
        await proxy.released;
        expect(callback).not.toHaveBeenCalled();
        await expect(
          withDatabaseShortRead(
            new AbortController().signal,
            readOnlyProbe,
            source,
          ),
        ).resolves.toEqual({ ready: 1, mode: 'on' });
      } finally {
        caller.abort(cancelled);
        queuedCaller.abort(cancelled);
        try {
          await source.end({ timeout: 0 });
        } finally {
          await proxy.close();
        }
      }
    },
    12_000,
  );

  it('reuses a retained read port only after the same database is reopened', async () => {
    const url = fixtureUrl();
    url.searchParams.set('idle_session_timeout', '500');
    vi.stubEnv('DATABASE_URL', url.href);
    const dedicated = createDedicatedDatabase(getDatabase());
    await dedicated.end({ timeout: 0 });
    const read = dedicated.shortRead;
    if (!read) throw Error('Missing separately owned read port');
    const signal = new AbortController().signal;
    await expect(read(signal, readOnlyProbe)).resolves.toEqual({
      ready: 1,
      mode: 'on',
    });
    await closeDatabase();
    await expect(read(signal, readOnlyProbe)).rejects.toThrow(
      'DATABASE_SHORT_READS_CLOSED',
    );
    getDatabase();
    await expect(read(signal, readOnlyProbe)).resolves.toEqual({
      ready: 1,
      mode: 'on',
    });
    await closeDatabase();
    url.searchParams.set('search_path', 'pg_catalog');
    vi.stubEnv('DATABASE_URL', url.href);
    getDatabase();
    await expect(read(signal, readOnlyProbe)).rejects.toThrow(
      'DATABASE_SHORT_READS_CLOSED',
    );
    await expect(withDatabaseShortRead(signal, readOnlyProbe)).resolves.toEqual(
      {
        ready: 1,
        mode: 'on',
      },
    );
  });

  it('reopens the database after a close hook reports an error', async () => {
    vi.stubEnv('DATABASE_URL', fixtureUrl().href);
    const signal = new AbortController().signal;
    const previous = getDatabase();
    await expect(withDatabaseShortRead(signal, readOnlyProbe)).resolves.toEqual(
      {
        ready: 1,
        mode: 'on',
      },
    );
    const failure = Error('fixture close hook failed');
    const unregister = registerDatabaseCloseHook(async () => {
      throw failure;
    });
    try {
      await expect(closeDatabase()).rejects.toBe(failure);
    } finally {
      unregister();
    }
    expect(getDatabase()).not.toBe(previous);
    await expect(previous.shortRead!(signal, readOnlyProbe)).resolves.toEqual({
      ready: 1,
      mode: 'on',
    });
  });

  it.each(['next checkout', 'database reopen'])(
    'retains an unconfirmed COMMIT backend through %s',
    async (path) => {
      const url = fixtureUrl();
      // Expose the SQL text of the business COMMIT after the bootstrap COMMIT.
      url.searchParams.set('prepare', 'false');
      let businessReadFinished = false;
      const proxy = await pauseStatement(
        url,
        (statement) => businessReadFinished && statement === 'commit',
        { keepUpstream: true, forwardStatement: true },
      );
      const admin = postgres(url.href, { max: 1 });
      const source =
        path === 'next checkout'
          ? postgres(proxy.endpoint.href, { max: 1 })
          : undefined;
      vi.stubEnv('DATABASE_URL', proxy.endpoint.href);
      const caller = new AbortController();
      const reason = Error('quit with an unconfirmed COMMIT');
      const backend = deferred<number>();
      const reading = withDatabaseShortRead(
        caller.signal,
        async (tx) => {
          const [row] = await tx<
            { pid: number }[]
          >`select pg_backend_pid() as pid`;
          backend.resolve(row!.pid);
          await tx`select pg_sleep(2)`;
          businessReadFinished = true;
        },
        source,
      ).catch((error: unknown) => error);
      try {
        await Promise.race([
          proxy.statement,
          reading.then((cause) => {
            throw Error('Reader stopped before COMMIT was intercepted', {
              cause,
            });
          }),
        ]);
        const pid = await backend.promise;
        await vi.waitFor(async () => {
          await expect(
            admin`select xact_start, state from pg_stat_activity where pid = ${pid}`,
          ).resolves.toEqual([{ xact_start: null, state: 'idle' }]);
        });
        caller.abort(reason);
        await expect(reading).resolves.toBe(reason);
        await proxy.released;
        await expect(
          admin`select pid from pg_stat_activity where pid = ${pid}`,
        ).resolves.toHaveLength(1);

        // In the retained process case the new pool must inherit the old
        // capacity boundary even though the close has joined the client.
        if (!source) await closeDatabase();
        const checkReplacement = () =>
          withDatabaseShortRead(
            new AbortController().signal,
            async (tx) => {
              const rows = await tx<{ pid: number }[]>`
                select pid from pg_stat_activity where pid = ${pid} or pid = pg_backend_pid()`;
              expect(rows).toHaveLength(1);
              expect(rows[0]!.pid).not.toBe(pid);
              return readOnlyProbe(tx);
            },
            source,
          );
        if (source)
          await expect(checkReplacement()).rejects.toMatchObject({
            code: 'DATABASE_SHORT_READ_WAIT_TIMEOUT',
          });
        await expect(checkReplacement()).resolves.toEqual({
          ready: 1,
          mode: 'on',
        });
      } finally {
        caller.abort(reason);
        await Promise.all([
          source?.end({ timeout: 2 }),
          admin.end({ timeout: 2 }),
          proxy.close(),
        ]);
      }
    },
    12_000,
  );

  it('retires a live PostgreSQL query before readmission to the same slot', async () => {
    const url = fixtureUrl();
    const source = postgres(url.href, { max: 1 });
    const caller = new AbortController();
    const backend = deferred<number>();
    const cancelled = Error('quit while PostgreSQL is running');
    const read = withDatabaseShortRead(
      caller.signal,
      async (tx) => {
        const [row] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        backend.resolve(row!.pid);
        await tx`select pg_sleep(10)`;
      },
      source,
    );
    const outcome = read.catch((error: unknown) => error);
    try {
      const pid = await Promise.race([
        backend.promise,
        outcome.then(() => {
          throw Error('Client stopped before running business SQL');
        }),
      ]);
      await vi.waitFor(async () => {
        const [row] =
          await source`select wait_event from pg_stat_activity where pid = ${pid}`;
        expect(row?.wait_event).toBe('PgSleep');
      });
      caller.abort(cancelled);
      await expect(outcome).resolves.toBe(cancelled);
      const replacement = vi.fn(readOnlyProbe);
      const queued = withDatabaseShortRead(
        new AbortController().signal,
        replacement,
        source,
      );
      void queued.catch(() => {});
      await vi.waitFor(
        async () => {
          await expect(
            source`select pid from pg_stat_activity where pid = ${pid}`,
          ).resolves.toHaveLength(0);
        },
        { timeout: 1_500 },
      );
      expect(replacement).not.toHaveBeenCalled();
      await expect(queued).resolves.toEqual({ ready: 1, mode: 'on' });
    } finally {
      caller.abort(cancelled);
      await source.end({ timeout: 2 });
    }
  }, 9_000);

  it('keeps the original writer pool available while a model Host row is blocked', async () => {
    const url = fixtureUrl();
    const admin = postgres(url.href, { max: 2 });
    const schema = 'host_short_read_' + randomUUID().replaceAll('-', '');
    const source = postgres(url.href, {
      max: 1,
      connection: { search_path: schema, application_name: schema },
    });
    const host = createDEntryAccountHostStore(source);
    const caller = new AbortController();
    const personId = randomUUID();
    const cancelled = Error('quit during a Host proof read');
    try {
      await admin`create schema ${admin(schema)}`;
      await admin`create table ${admin(schema)}.allrice_d_entry_account_hosts (person_id uuid)`;
      await admin.begin(async (tx) => {
        await tx`lock table ${tx(schema)}.allrice_d_entry_account_hosts in access exclusive mode`;
        const reading = PostgresPersonVmStore.withProofReadSignal(
          personId,
          caller.signal,
          () => host.read(personId),
        );
        const outcome = reading.catch((error: unknown) => error);
        await vi.waitFor(async () => {
          const [row] = await admin`select wait_event_type from pg_stat_activity
            where application_name = ${schema + '-short-read'}`;
          expect(row?.wait_event_type).toBe('Lock');
        });
        await expect(source`select 1 as ready`).resolves.toEqual([
          { ready: 1 },
        ]);
        caller.abort(cancelled);
        await expect(outcome).resolves.toBe(cancelled);
      });
    } finally {
      caller.abort(cancelled);
      try {
        await source.end({ timeout: 2 });
        await admin`drop schema if exists ${admin(schema)} cascade`;
      } finally {
        await admin.end({ timeout: 2 });
      }
    }
  });

  it('cancels a blocked login recheck without occupying the writer and denies a later revocation', async () => {
    const url = fixtureUrl();
    const admin = postgres(url.href, { max: 2 });
    const schema = 'login_read_' + randomUUID().replaceAll('-', '');
    const source = postgres(url.href, {
      max: 1,
      connection: { search_path: schema, application_name: schema },
    });
    const workspaceId = randomUUID();
    const context: RequestContext = {
      actor: { type: 'user', id: randomUUID() },
      organizationId: randomUUID(),
      workspaceId,
      sessionId: randomUUID(),
      requestId: randomUUID(),
      authenticatedAt: new Date().toISOString(),
      memberships: [],
    };
    const caller = new AbortController();
    const cancelled = Error('quit while checking live membership');
    const verify = (tx: TransactionSql) =>
      requireCurrentWorkspaceWriteAuthority(context, workspaceId, tx);
    try {
      await admin`create schema ${admin(schema)}`;
      await source
        .unsafe(
          `
        create table allrice_users (id uuid, status text);
        create table allrice_organizations (id uuid, archived_at timestamptz);
        create table allrice_workspaces (id uuid, organization_id uuid, archived_at timestamptz);
        create table allrice_sessions (
          id uuid, user_id uuid, created_at timestamptz,
          revoked_at timestamptz, expires_at timestamptz
        );
        create table allrice_memberships (
          id uuid, user_id uuid, organization_id uuid, workspace_id uuid, role text, active boolean
        );
      `,
        )
        .simple();
      await source`insert into allrice_users values (${context.actor.id}, 'active')`;
      await source`insert into allrice_organizations values (${context.organizationId}, null)`;
      await source`insert into allrice_workspaces values (${workspaceId}, ${context.organizationId}, null)`;
      await source`insert into allrice_sessions values (
        ${context.sessionId}, ${context.actor.id}, now(), null, now() + interval '1 hour'
      )`;
      await source`insert into allrice_memberships values (
        ${randomUUID()}, ${context.actor.id}, ${context.organizationId}, ${workspaceId}, 'member', true
      )`;
      const signal = new AbortController().signal;
      await expect(
        withDatabaseShortRead(
          signal,
          (tx) => readCurrentWorkspaceWriteContext(context, workspaceId, tx),
          source,
        ),
      ).resolves.toMatchObject({
        memberships: [{ active: true, role: 'member' }],
      });
      await admin.begin(async (tx) => {
        await tx`lock table ${tx(schema)}.allrice_memberships in access exclusive mode`;
        const read = withDatabaseShortRead(caller.signal, verify, source);
        const outcome = read.catch((error: unknown) => error);
        await vi.waitFor(async () => {
          const [row] = await admin`select wait_event_type from pg_stat_activity
            where application_name = ${schema + '-short-read'}`;
          expect(row?.wait_event_type).toBe('Lock');
        });
        await expect(
          source`select current_setting('transaction_read_only') as mode`,
        ).resolves.toEqual([{ mode: 'off' }]);
        caller.abort(cancelled);
        await expect(outcome).resolves.toBe(cancelled);
      });
      await source`update allrice_sessions set revoked_at = now() where id = ${context.sessionId}`;
      await expect(
        withDatabaseShortRead(signal, verify, source),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
    } finally {
      caller.abort(cancelled);
      try {
        await source.end({ timeout: 2 });
        await admin`drop schema if exists ${admin(schema)} cascade`;
      } finally {
        await admin.end({ timeout: 2 });
      }
    }
  }, 10_000);

  it('cancels the persisted Run proof while its event table is locked', async () => {
    const url = fixtureUrl();
    const admin = postgres(url.href, { max: 2 });
    const schema = 'run_read_' + randomUUID().replaceAll('-', '');
    const caller = new AbortController();
    const cancelled = Error('quit during persisted Run proof');
    const context: RequestContext = {
      actor: { type: 'user', id: randomUUID() },
      organizationId: randomUUID(),
      workspaceId: randomUUID(),
      sessionId: randomUUID(),
      requestId: randomUUID(),
      authenticatedAt: new Date().toISOString(),
      memberships: [],
    };
    url.searchParams.set('search_path', schema);
    url.searchParams.set('application_name', schema);
    vi.stubEnv('DATABASE_URL', url.href);
    const writer = getDatabase();
    try {
      await admin`create schema ${admin(schema)}`;
      await writer
        .unsafe(
          `
        create table allrice_runs (
          id uuid, state text, execution_spec jsonb, organization_id uuid,
          workspace_id uuid, owner_id uuid
        );
        create table allrice_run_events (
          id uuid, run_id uuid, event_type text, payload jsonb
        );
      `,
        )
        .simple();
      await admin.begin(async (tx) => {
        await tx`lock table ${tx(schema)}.allrice_run_events in access exclusive mode`;
        const reading = readDEntryNativeExecution(
          context,
          { runId: randomUUID(), executionId: randomUUID() },
          caller.signal,
        );
        const outcome = reading.catch((error: unknown) => error);
        await vi.waitFor(async () => {
          const [row] = await admin`select wait_event_type from pg_stat_activity
            where application_name = ${schema + '-short-read'}`;
          expect(row?.wait_event_type).toBe('Lock');
        });
        caller.abort(cancelled);
        await expect(outcome).resolves.toBe(cancelled);
        await expect(writer`select 1 as ready`).resolves.toEqual([
          { ready: 1 },
        ]);
      });
    } finally {
      caller.abort(cancelled);
      try {
        await closeDatabase();
        await admin`drop schema if exists ${admin(schema)} cascade`;
      } finally {
        await admin.end({ timeout: 2 });
      }
    }
  });

  it('uses the current binding of a legacy factory within a single reader slot', async () => {
    const url = fixtureUrl();
    const admin = postgres(url.href, { max: 1 });
    const first = 'vm_short_read_' + randomUUID().replaceAll('-', '');
    const next = first + '_next';
    let schema = first;
    const store = new PostgresPersonVmStore(() =>
      postgres(url.href, { max: 1, connection: { search_path: schema } }),
    );
    const signal = new AbortController().signal;
    try {
      for (const name of [first, next]) {
        await admin`create schema ${admin(name)}`;
        await admin`create table ${admin(name)}.person_virtual_machines (
          person_id uuid, gateway_ports integer[], last_activity_at timestamptz default now(),
          lease_expires_at timestamptz, stopped_at timestamptz, idle_since timestamptz,
          activity_observed_at timestamptz
        )`;
      }
      await expect(store.read(randomUUID(), signal)).resolves.toBeNull();
      await admin`drop schema ${admin(first)} cascade`;
      schema = next;
      await expect(store.read(randomUUID(), signal)).resolves.toBeNull();
      const personId = randomUUID();
      await admin`insert into ${admin(next)}.person_virtual_machines
        (person_id, gateway_ports) values (${personId}, array[6123,6124])`;
      await expect(
        PostgresPersonVmStore.withDedicatedReads(() =>
          store.read(personId, signal),
        ),
      ).resolves.toMatchObject({ gatewayPorts: [6123, 6124] });
    } finally {
      try {
        await admin`drop schema if exists ${admin(first)}, ${admin(next)} cascade`;
      } finally {
        await admin.end({ timeout: 2 });
      }
    }
  });

  it('keeps a cancelled delegated dial in its slot until its late socket closes', async () => {
    const url = fixtureUrl();
    const source = postgres(url.href, { max: 1 });
    const entered = deferred<Socket>();
    const handoff = deferred();
    const dial = vi.fn(async () => {
      const socket = createConnection({
        host: url.hostname,
        port: Number(url.port),
      });
      await once(socket, 'connect');
      if (dial.mock.calls.length === 1) {
        entered.resolve(socket);
        await handoff.promise;
      }
      return socket;
    });
    Reflect.set(source.options, 'socket', dial);
    const caller = new AbortController();
    const cancelled = Error('quit while the delegated dial is in progress');
    const first = withDatabaseShortRead(caller.signal, readOnlyProbe, source);
    const outcome = first.catch((error: unknown) => error);
    try {
      const socket = await Promise.race([
        entered.promise,
        outcome.then(() => {
          throw Error('The custom factory did not hand over its first dial');
        }),
      ]);
      const closed = once(socket, 'close');
      caller.abort(cancelled);
      await expect(outcome).resolves.toBe(cancelled);
      const next = withDatabaseShortRead(
        new AbortController().signal,
        readOnlyProbe,
        source,
      );
      void next.catch(() => {});
      await delay(50);
      expect(dial).toHaveBeenCalledOnce();
      handoff.resolve();
      await closed;
      await expect(next).resolves.toEqual({ ready: 1, mode: 'on' });
      expect(dial).toHaveBeenCalledTimes(2);
    } finally {
      handoff.resolve();
      caller.abort(cancelled);
      await source.end({ timeout: 2 });
    }
  });

  it('reaches a healthy backup after a slow delegated dial has settled', async () => {
    const url = fixtureUrl();
    const first = await unusedLoopbackPort();
    const dsn = url.href.replace(
      `@${url.host}/`,
      `@localhost:${first},${url.host}/`,
    );
    const source = postgres(dsn, { max: 1 });
    const dial = vi.fn(async (options: postgres.Sql['options']) => {
      if (options.port[0] === first) {
        await delay(1_900);
        throw Object.assign(Error('delegated dial refused'), {
          code: 'ECONNREFUSED',
        });
      }
      const socket = createConnection({
        host: options.host[0]!,
        port: options.port[0]!,
      });
      await once(socket, 'connect');
      return socket;
    });
    Reflect.set(source.options, 'socket', dial);
    try {
      await expect(
        withDatabaseShortRead(
          new AbortController().signal,
          readOnlyProbe,
          source,
        ),
      ).resolves.toEqual({ ready: 1, mode: 'on' });
      expect(dial.mock.calls.map(([options]) => options.port[0])).toEqual([
        first,
        Number(url.port),
      ]);
    } finally {
      await source.end({ timeout: 2 });
    }
  });

  it.each(['caller cancellation', 'endpoint timeout', 'backup with idle slot'])(
    'reaps a backend left idle by a proxy after %s',
    async (reason) => {
      const url = fixtureUrl();
      const application = 'short_read_' + randomUUID().replaceAll('-', '');
      const proxy = await pauseStatement(
        url,
        (sql) => sql === 'begin read only',
        {
          keepUpstream: true,
        },
      );
      const selected =
        reason === 'caller cancellation'
          ? proxy.endpoint.href
          : proxy.endpoint.href.replace(
              `@${proxy.endpoint.host}/`,
              `@${proxy.endpoint.host},${url.host}/`,
            );
      const source = postgres(selected, {
        max: reason === 'backup with idle slot' ? 2 : 1,
        connection: { application_name: application },
      });
      const admin = postgres(url.href, { max: 1 });
      const caller = new AbortController();
      const cancelled = Error(
        'quit at a proxy before BEGIN reaches the server',
      );
      const callback = vi.fn(readOnlyProbe);
      const read = withDatabaseShortRead(caller.signal, callback, source);
      const outcome = read.catch((error: unknown) => error);
      try {
        await Promise.race([
          proxy.statement,
          outcome.then(() => {
            throw Error('Reader stopped before BEGIN was intercepted');
          }),
        ]);
        const active = () => admin`select pid from pg_stat_activity
        where application_name = ${application + '-short-read'}`;
        const [original] = await active();
        expect(original?.pid).toBeTypeOf('number');
        if (reason === 'caller cancellation') {
          caller.abort(cancelled);
          await expect(outcome).resolves.toBe(cancelled);
        } else if (reason === 'endpoint timeout')
          await expect(outcome).resolves.toMatchObject({
            code: 'DATABASE_SHORT_READ_STARTUP_TIMEOUT',
          });
        else await expect(outcome).resolves.toEqual({ ready: 1, mode: 'on' });
        await proxy.released;
        await expect(active()).resolves.toHaveLength(1);
        const replace = () =>
          withDatabaseShortRead(
            new AbortController().signal,
            readOnlyProbe,
            source,
          );
        const blocked =
          reason === 'endpoint timeout'
            ? expect(replace()).rejects.toMatchObject({
                code: 'DATABASE_SHORT_READ_WAIT_TIMEOUT',
              })
            : undefined;
        await vi.waitFor(
          async () => {
            await expect(active()).resolves.not.toContainEqual(original);
          },
          { timeout: 4_800 },
        );
        expect(callback).toHaveBeenCalledTimes(
          reason === 'backup with idle slot' ? 1 : 0,
        );
        if (blocked) {
          await blocked;
          await expect(replace()).resolves.toEqual({ ready: 1, mode: 'on' });
        }
      } finally {
        caller.abort(cancelled);
        await Promise.all([
          source.end({ timeout: 2 }),
          admin.end({ timeout: 2 }),
          proxy.close(),
        ]);
      }
    },
    14_000,
  );

  it.each(['injected client', 'Web process without custody'] as const)(
    'recovers every cancelled startup slot for the %s after its backend leaves',
    async (mode) => {
      const url = fixtureUrl();
      const slotCount = 4;
      const injected = mode === 'injected client';
      const observed = observeStartupBackends();
      const proxy = await pauseStatement(url, () => false, {
        startupConnections: slotCount,
        hideParameterStatus: true,
        keepUpstream: injected,
        holdObservers: !injected,
      });
      const admin = postgres(url.href, { max: 1 });
      const injectedOptions = {
        max: slotCount,
        // A custom socket has no recorded frontend port. The observed
        // backend still has to be identified through the proxy.
        socket: () =>
          createConnection(Number(proxy.endpoint.port), '127.0.0.1'),
      };
      const source = injected
        ? postgres(proxy.endpoint.href, injectedOptions)
        : undefined;
      vi.stubEnv('DATABASE_URL', proxy.endpoint.href);
      vi.stubEnv('ALLRICE_SERVICE_ROLE', 'web');
      vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_OWNER', undefined);
      vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_WORKERS', undefined);
      const caller = new AbortController();
      const reason = Error('cancel the entire cold startup cohort');
      const work = vi.fn(readOnlyProbe);
      const opened = Array.from({ length: slotCount }, () =>
        withDatabaseShortRead(caller.signal, work, source).catch(
          (error: unknown) => error,
        ),
      );
      const drain = deferred();
      const reached = new Set<number>();
      const replacements: Promise<unknown>[] = [];
      const replacing = new AbortController();
      const unconfirmed = () =>
        databaseShortReadCapacity().find(
          ({ purpose }) => purpose === 'short-read',
        )?.unconfirmed;
      try {
        await proxy.statement;
        // The published Docker port can rewrite the upstream TCP port.
        const applications = proxy.pausedApplications();
        expect(new Set(applications).size).toBe(slotCount);
        const old = await admin<{ pid: number }[]>`
          select pid from pg_stat_activity where application_name in ${admin(applications)}
        `;
        expect(old).toHaveLength(slotCount);
        caller.abort(reason);
        await expect(Promise.all(opened)).resolves.toEqual(
          Array.from({ length: slotCount }, () => reason),
        );
        expect(work).not.toHaveBeenCalled();
        if (!source) {
          await proxy.observerStarted;
          // The pool starts observing at 4.75s. Hold the first observer
          // past the process client's 5s driver timer before allowing proof.
          await delay(600);
          expect(proxy.closedReaderCount()).toBe(0);
          expect(unconfirmed()).toBe(slotCount);
          await expect(
            withDatabaseShortRead(replacing.signal, work),
          ).rejects.toMatchObject({
            code: 'DATABASE_SHORT_READ_CAPACITY_UNAVAILABLE',
          });
          proxy.releaseObservers();
        }
        await proxy.released;
        expect(observed).toEqual(new Set(applications));
        const pids = old.map(({ pid }) => pid);
        if (source) {
          // Join the initial pre-close observations and post-close checks.
          // An injected pool with no demand won't start another check yet.
          await expect
            .poll(proxy.closedObserverCount, { timeout: 5_000 })
            .toBe(slotCount * 2);
          const observations = proxy.closedObserverCount();
          proxy.queryRetainedUpstream(
            "set application_name = 'renamed_startup'",
          );
          await vi.waitFor(async () => {
            await expect(admin`
              select pid from pg_stat_activity where application_name = 'renamed_startup'
                and pid in ${admin(pids)}
            `).resolves.toHaveLength(1);
          });
          await vi.waitFor(
            async () => {
              await expect(
                withDatabaseShortRead(replacing.signal, work, source),
              ).rejects.toMatchObject({
                code: 'DATABASE_SHORT_READ_CAPACITY_UNAVAILABLE',
              });
              expect(
                proxy.closedObserverCount() - observations,
              ).toBeGreaterThanOrEqual(slotCount);
            },
            { timeout: 8_000, interval: 100 },
          );
          proxy.retirePausedUpstreams();
        }
        expect(work).not.toHaveBeenCalled();

        await expect
          .poll(
            () =>
              admin`select pid from pg_stat_activity where pid in ${admin(pids)}`,
            { timeout: 5_000 },
          )
          .toHaveLength(0);
        if (!source)
          await expect.poll(unconfirmed, { timeout: 10_000 }).toBe(0);
        for (let slot = 0; slot < slotCount; slot++)
          replacements.push(
            vi.waitFor(
              () =>
                withDatabaseShortRead(
                  replacing.signal,
                  async (tx) => {
                    await expect(tx`
                      select pid from pg_stat_activity where pid in ${tx(pids)}
                    `).resolves.toHaveLength(0);
                    reached.add(slot);
                    await drain.promise;
                    return readOnlyProbe(tx);
                  },
                  source,
                ),
              { timeout: 10_000, interval: 100 },
            ),
          );
        void Promise.allSettled(replacements);
        await vi.waitFor(() => expect(reached.size).toBe(slotCount), {
          timeout: 10_000,
        });
        drain.resolve();
        await expect(Promise.all(replacements)).resolves.toEqual(
          Array.from({ length: slotCount }, () => ({ ready: 1, mode: 'on' })),
        );
      } finally {
        caller.abort(reason);
        replacing.abort(reason);
        drain.resolve();
        proxy.releaseObservers();
        await Promise.allSettled([...opened, ...replacements]);
        if (source) await closeInjectedDatabaseShortReads(source);
        else await closeDatabase();
        await Promise.all([
          source?.end({ timeout: 2 }),
          admin.end({ timeout: 2 }),
          proxy.close(),
        ]);
      }
    },
    24_000,
  );

  it.each(['startup', 'observation'] as const)(
    'joins cancelled injected readers promptly during %s on pool close',
    async (stage) => {
      const proxy = await pauseStatement(fixtureUrl(), () => false, {
        hideParameterStatus: true,
        startupConnections: 4,
        holdObservers: true,
      });
      const source = postgres(proxy.endpoint.href, { max: 4 });
      const caller = new AbortController();
      const reason = Error('cancel the borrowed startup');
      const work = vi.fn(readOnlyProbe);
      const reads = Array.from({ length: 4 }, () =>
        withDatabaseShortRead(caller.signal, work, source).catch(
          (error: unknown) => error,
        ),
      );
      try {
        await proxy.statement;
        caller.abort(reason);
        await expect(Promise.all(reads)).resolves.toEqual(
          Array.from({ length: 4 }, () => reason),
        );
        if (stage === 'observation') await proxy.observerStarted;
        const closing = performance.now();
        await closeInjectedDatabaseShortReads(source);
        await proxy.released;
        expect(performance.now() - closing).toBeLessThan(2_000);
        expect(proxy.closedObserverCount()).toBe(
          stage === 'observation' ? 1 : 0,
        );
        expect(work).not.toHaveBeenCalled();
      } finally {
        caller.abort(reason);
        proxy.releaseObservers();
        await closeInjectedDatabaseShortReads(source);
        await Promise.all([source.end({ timeout: 2 }), proxy.close()]);
      }
    },
    12_000,
  );

  it('leaves failed nonretained startup observation idle during cooldown', async () => {
    const proxy = await pauseStatement(fixtureUrl(), () => false, {
      hideParameterStatus: true,
      holdObservers: true,
    });
    const source = postgres(proxy.endpoint.href, { max: 1 });
    const work = vi.fn(readOnlyProbe);
    const outcome = withDatabaseShortRead(
      new AbortController().signal,
      work,
      source,
    ).catch((error: unknown) => error);
    try {
      await proxy.observerStarted;
      await proxy.released;
      await outcome;
      await expect(
        withDatabaseShortRead(new AbortController().signal, work, source),
      ).rejects.toMatchObject({
        code: 'DATABASE_SHORT_READ_CAPACITY_UNAVAILABLE',
      });
      await delay(4_100);
      expect(
        proxy.startupApplications.filter(
          (name) => name === 'allrice-short-read-observer',
        ),
      ).toHaveLength(1);
      expect(work).not.toHaveBeenCalled();
    } finally {
      proxy.releaseObservers();
      await closeInjectedDatabaseShortReads(source);
      await Promise.all([source.end({ timeout: 2 }), proxy.close()]);
    }
  }, 16_000);

  it('fails over while the old startup is observed and reclaims its slot after close', async () => {
    const url = fixtureUrl();
    const proxy = await pauseStatement(url, () => false, {
      hideParameterStatus: true,
      holdObservers: true,
    });
    vi.stubEnv(
      'DATABASE_URL',
      proxy.endpoint.href.replace(
        `@${proxy.endpoint.host}/`,
        `@${proxy.endpoint.host},${url.host}/`,
      ),
    );
    vi.stubEnv('ALLRICE_SERVICE_ROLE', 'web');
    const work = vi.fn(readOnlyProbe);
    const read = withDatabaseShortRead(new AbortController().signal, work);
    void read.catch(() => {});
    const unconfirmed = () =>
      databaseShortReadCapacity().find(
        ({ purpose }) => purpose === 'short-read',
      )?.unconfirmed;
    try {
      await proxy.observerStarted;
      await expect(read).resolves.toEqual({ ready: 1, mode: 'on' });
      expect(proxy.closedReaderCount()).toBe(0);
      expect(unconfirmed()).toBe(1);
      proxy.releaseObservers();
      await proxy.released;
      await expect.poll(unconfirmed, { timeout: 3_000 }).toBe(0);
      expect(work).toHaveBeenCalledOnce();
    } finally {
      proxy.releaseObservers();
      try {
        await closeDatabase();
      } finally {
        await proxy.close();
      }
    }
  }, 12_000);

  it('restores the configured label and read mode with custom text codecs', async () => {
    const label = "short-reader's \\ fixture";
    const source = postgres(fixtureUrl().href, {
      max: 1,
      connection: { application_name: label },
    });
    source.options.serializers[25] = () => 'changed';
    try {
      await expect(
        withDatabaseShortRead(
          new AbortController().signal,
          async (sql) => sql`select current_setting('application_name') as name,
          current_setting('transaction_read_only') as read_only`,
          source,
        ),
      ).resolves.toEqual([{ name: `${label}-short-read`, read_only: 'on' }]);
    } finally {
      await closeInjectedDatabaseShortReads(source);
      await source.end({ timeout: 2 });
    }
  });

  it.each(['startup acknowledgement', 'startup driver timeout', 'late BEGIN'])(
    'keeps the upstream capacity charged after losing %s',
    async (phase) => {
      const url = fixtureUrl();
      const app = 'short_read_' + randomUUID().replaceAll('-', '');
      const late = phase === 'late BEGIN';
      const proxy = await pauseStatement(
        url,
        (sql) => late && sql === 'begin read only',
        { keepUpstream: true, holdStatement: late, hideParameterStatus: !late },
      );
      const source = postgres(proxy.endpoint.href, {
        max: 1,
        ...(phase === 'startup driver timeout' && { connect_timeout: 1 }),
        connection: { application_name: app },
      });
      const admin = postgres(url.href, { max: 1 });
      const caller = new AbortController();
      const reason = Error('withdraw before receiving the first transaction');
      const work = vi.fn(readOnlyProbe);
      const outcome = withDatabaseShortRead(caller.signal, work, source).catch(
        (error: unknown) => error,
      );
      try {
        await Promise.race([
          proxy.statement,
          outcome.then(() => {
            throw Error(
              'Reader stopped before the fixture intercepted startup',
            );
          }),
        ]);
        const name = late
          ? app + '-short-read'
          : proxy.pausedApplications()[0]!;
        const [old] = await admin<{ pid: number; state: string }[]>`
          select pid, state from pg_stat_activity where application_name = ${name}`;
        expect(old?.state).toBe('idle');
        const pid = old!.pid;
        if (phase === 'startup driver timeout')
          await expect(outcome).resolves.toMatchObject({
            code: 'CONNECT_TIMEOUT',
          });
        else {
          caller.abort(reason);
          await expect(outcome).resolves.toBe(reason);
        }
        await proxy.released;
        expect(work).not.toHaveBeenCalled();
        const next = () =>
          withDatabaseShortRead(
            new AbortController().signal,
            async (tx) => {
              await expect(
                tx`select pid from pg_stat_activity where pid = ${pid}`,
              ).resolves.toHaveLength(0);
              return readOnlyProbe(tx);
            },
            source,
          );
        const firstTry = next().catch((error: unknown) => error);
        if (late) {
          await delay(2_800);
          proxy.forwardHeldStatement();
          await vi.waitFor(async () => {
            await expect(
              admin`select state from pg_stat_activity where pid = ${pid}`,
            ).resolves.toEqual([{ state: 'idle in transaction' }]);
          });
        }
        await expect(firstTry).resolves.toMatchObject({
          code: late
            ? 'DATABASE_SHORT_READ_WAIT_TIMEOUT'
            : 'DATABASE_SHORT_READ_CAPACITY_UNAVAILABLE',
        });
        expect(
          proxy.startupApplications.filter((name) =>
            name.startsWith('allrice-sr-'),
          ),
        ).toHaveLength(1);
        if (late)
          await expect(next()).resolves.toEqual({ ready: 1, mode: 'on' });
      } finally {
        caller.abort(reason);
        try {
          await closeInjectedDatabaseShortReads(source);
        } finally {
          await Promise.all([
            source.end({ timeout: 2 }),
            admin.end({ timeout: 2 }),
            proxy.close(),
          ]);
        }
      }
    },
    12_000,
  );

  it('preserves an unconfirmed startup slot on close and reopen', async () => {
    const url = fixtureUrl();
    const refused = `localhost:${await unusedLoopbackPort()}`;
    const proxy = await pauseStatement(url, () => false, {
      hideParameterStatus: true,
      keepUpstream: true,
    });
    const endpoint = `LOCALHOST:${proxy.endpoint.port}`;
    const dsn = (addresses: string[]) =>
      proxy.endpoint.href.replace(
        `@${proxy.endpoint.host}/`,
        `@${addresses.join(',')}/`,
      );
    vi.stubEnv('DATABASE_URL', dsn([endpoint, refused]));
    const caller = new AbortController();
    const reason = Error('withdraw during startup');
    const outcome = withDatabaseShortRead(caller.signal, readOnlyProbe).catch(
      (error: unknown) => error,
    );
    const reopened = new AbortController();
    const ready = deferred();
    const release = deferred();
    let readers = 0;
    const jobs: Promise<unknown>[] = [];
    try {
      await proxy.statement;
      caller.abort(reason);
      await expect(outcome).resolves.toBe(reason);
      await closeDatabase();
      vi.stubEnv('DATABASE_URL', dsn([refused, endpoint.toLowerCase()]));
      const work = vi.fn(async (tx: TransactionSql) => {
        const result = await readOnlyProbe(tx);
        if (++readers === 3) ready.resolve();
        await release.promise;
        return result;
      });
      for (let slot = 0; slot < 4; slot++)
        jobs.push(
          withDatabaseShortRead(reopened.signal, work).catch(
            (error: unknown) => error,
          ),
        );
      await ready.promise;
      await delay(100);
      expect(work).toHaveBeenCalledTimes(3);
      expect(
        proxy.startupApplications.filter((name) =>
          name.startsWith('allrice-sr-'),
        ),
      ).toHaveLength(4);
    } finally {
      caller.abort(reason);
      reopened.abort(reason);
      release.resolve();
      await Promise.allSettled(jobs);
      await proxy.close();
    }
  }, 12_000);

  it('retries a recovered startup endpoint when its alternate refuses TCP', async () => {
    const url = fixtureUrl();
    const backup = await unusedLoopbackPort();
    const proxy = await pauseStatement(url, () => false, {
      hideParameterStatus: true,
      keepUpstream: true,
    });
    const source = postgres(
      proxy.endpoint.href.replace(
        `@${proxy.endpoint.host}/`,
        `@${proxy.endpoint.host},localhost:${backup}/`,
      ),
      { max: 4 },
    );
    try {
      await expect(
        withDatabaseShortRead(
          new AbortController().signal,
          readOnlyProbe,
          source,
        ),
      ).resolves.toEqual({ ready: 1, mode: 'on' });
      expect(
        proxy.startupApplications.filter((name) =>
          name.startsWith('allrice-sr-'),
        ),
      ).toHaveLength(2);
    } finally {
      try {
        await closeInjectedDatabaseShortReads(source);
      } finally {
        await Promise.all([proxy.close(), source.end({ timeout: 2 })]);
      }
    }
  }, 10_000);

  it('uses its verified primary before retrying silent standbys after a cold startup loss', async () => {
    const url = fixtureUrl();
    const ports = await Promise.all(
      Array.from({ length: 3 }, unusedLoopbackPort),
    );
    const proxy = await pauseStatement(url, () => false, {
      hideParameterStatus: true,
      keepUpstream: true,
    });
    const base = new URL(proxy.endpoint.href);
    base.searchParams.set('target_session_attrs', 'prefer-standby');
    const standbys = ports.map((port) => `localhost:${port}`).join(',');
    const source = postgres(
      base.href.replace(`@${base.host}/`, `@${base.host},${standbys}/`),
      { max: 4 },
    );
    const dial = Socket.prototype.connect;
    vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (
      this: Socket,
      ...args: unknown[]
    ) {
      const first = args[0];
      if (
        first &&
        typeof first === 'object' &&
        'host' in first &&
        first.host === 'localhost' &&
        'port' in first &&
        typeof first.port === 'number' &&
        ports.includes(first.port)
      )
        return this;
      return Reflect.apply(dial, this, args) as Socket;
    });
    const caller = new AbortController();
    const reason = Error('withdraw before the primary startup is acknowledged');
    const abandoned = withDatabaseShortRead(
      caller.signal,
      readOnlyProbe,
      source,
    ).catch((error: unknown) => error);
    try {
      await proxy.statement;
      caller.abort(reason);
      await expect(abandoned).resolves.toBe(reason);
      await expect(
        withDatabaseShortRead(
          new AbortController().signal,
          readOnlyProbe,
          source,
        ),
      ).resolves.toEqual({ ready: 1, mode: 'on' });
    } finally {
      caller.abort(reason);
      try {
        await closeInjectedDatabaseShortReads(source);
      } finally {
        await Promise.all([source.end({ timeout: 2 }), proxy.close()]);
      }
    }
  }, 10_000);

  it('expires an aborted transaction while its ROLLBACK is still held', async () => {
    const url = fixtureUrl();
    const proxy = await pauseStatement(url, (sql) => sql === 'rollback', {
      keepUpstream: true,
      holdStatement: true,
    });
    const source = postgres(proxy.endpoint.href, { max: 1 });
    const admin = postgres(url.href, { max: 1 });
    const caller = new AbortController();
    const reason = Error('withdraw with ROLLBACK held');
    const backend = deferred<number>();
    const reading = withDatabaseShortRead(
      caller.signal,
      async (tx) => {
        const [row] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        backend.resolve(row!.pid);
        await tx`select 1 / 0`;
      },
      source,
    ).catch((error: unknown) => error);
    try {
      await Promise.race([
        proxy.statement,
        reading.then(() => {
          throw Error('Driver stopped before ROLLBACK');
        }),
      ]);
      const pid = await backend.promise;
      caller.abort(reason);
      await expect(reading).resolves.toBe(reason);
      await proxy.released;
      await vi.waitFor(
        async () => {
          await expect(
            admin`select pid from pg_stat_activity where pid = ${pid}`,
          ).resolves.toHaveLength(0);
        },
        { timeout: 2_000 },
      );
      proxy.forwardHeldStatement();
    } finally {
      caller.abort(reason);
      await Promise.all([
        source.end({ timeout: 2 }),
        admin.end({ timeout: 2 }),
        proxy.close(),
      ]);
    }
  }, 8_000);

  it.each(['legacy', 'shared'])(
    'cancels a %s VM store read while PostgreSQL holds a table lock',
    async (reader) => {
      const url = fixtureUrl();
      const admin = postgres(url.href, { max: 2 });
      const schema = 'short_read_' + randomUUID().replaceAll('-', '');
      const application = schema + '-short-read';
      const caller = new AbortController();
      const cancelled = Error('quit during a locked VM lookup');
      url.searchParams.set('search_path', schema);
      url.searchParams.set('application_name', schema);
      vi.stubEnv('DATABASE_URL', url.href);
      const store = new PostgresPersonVmStore(() =>
        reader === 'shared'
          ? createDedicatedDatabase(getDatabase())
          : postgres(url.href, { max: 1 }),
      );
      try {
        await admin`create schema ${admin(schema)}`;
        await admin`create table ${admin(schema)}.person_virtual_machines (
        person_id uuid, gateway_ports integer[]
      )`;
        const lock = await admin.reserve();
        try {
          await lock`begin`;
          await lock`lock table ${lock(schema)}.person_virtual_machines in access exclusive mode`;
          const read = store.read(randomUUID(), caller.signal);
          const outcome = read.catch((error: unknown) => error);
          await vi.waitFor(async () => {
            const [row] =
              await admin`select wait_event_type from pg_stat_activity
            where application_name = ${application}`;
            expect(row?.wait_event_type).toBe('Lock');
          });
          caller.abort(cancelled);
          await expect(
            Promise.race([
              outcome,
              delay(1_500, 'still blocked', { ref: false }),
            ]),
          ).resolves.toBe(cancelled);
        } finally {
          caller.abort(cancelled);
          try {
            await lock`rollback`;
          } finally {
            lock.release();
          }
        }
        await vi.waitFor(async () => {
          await expect(admin`select pid from pg_stat_activity
          where application_name = ${application}`).resolves.toHaveLength(0);
        });
      } finally {
        try {
          await admin`drop schema if exists ${admin(schema)} cascade`;
        } finally {
          await admin.end({ timeout: 2 });
        }
      }
    },
  );

  it.each([undefined, 'read-write'] as const)(
    'cancels a cold dedicated reader without detached discovery (target %s)',
    async (target) => {
      const expected = target
        ? 'select pg_catalog.pg_is_in_recovery()'
        : 'begin read only';
      const proxy = await pauseStatement(fixtureUrl(), (sql) =>
        [expected, 'pg_catalog.pg_type', 'show transaction_read_only'].some(
          (query) => sql.includes(query),
        ),
      );
      const source = postgres(proxy.endpoint.href, {
        max: 1,
        target_session_attrs: target,
      });
      const caller = new AbortController();
      const cancelled = Error('quit while starting the dedicated reader');
      const read = vi.fn(readOnlyProbe);
      const outcome = PostgresPersonVmStore.readDedicatedSql(
        source.options,
        caller.signal,
        read,
      ).catch((error: unknown) => error);
      try {
        const firstStatement = await Promise.race([
          proxy.statement,
          outcome.then(() => {
            throw Error('Dedicated reader stopped before its expected query');
          }),
        ]);
        expect(firstStatement).toContain(expected);
        caller.abort(cancelled);
        await expect(outcome).resolves.toBe(cancelled);
        await proxy.released;
        expect(proxy.accepted).toHaveBeenCalledOnce();
        expect(read).not.toHaveBeenCalled();
      } finally {
        caller.abort(cancelled);
        await Promise.all([outcome, source.end({ timeout: 0 }), proxy.close()]);
      }
    },
    12_000,
  );

  it.each([undefined, 'read-write'] as const)(
    'cancels a dedicated reader before its socket factory hands off the connection (target %s)',
    async (target) => {
      const url = fixtureUrl();
      const source = postgres(url.href, { target_session_attrs: target });
      const reached = deferred<Socket>();
      const handoff = deferred();
      let socket: Socket | undefined;
      Reflect.set(source.options, 'socket', async () => {
        socket = createConnection({
          host: url.hostname,
          port: Number(url.port),
        });
        await once(socket, 'connect');
        reached.resolve(socket);
        await handoff.promise;
        return socket;
      });
      const caller = new AbortController();
      const cancelled = Error('quit before handing off the dedicated socket');
      const read = vi.fn(readOnlyProbe);
      const outcome = PostgresPersonVmStore.readDedicatedSql(
        source.options,
        caller.signal,
        read,
      ).catch((error: unknown) => error);
      try {
        const raw = await Promise.race([
          reached.promise,
          outcome.then(() => {
            throw Error('Dedicated reader stopped before the delegated dial');
          }),
        ]);
        const closed = once(raw, 'close').then(() => 'closed');
        caller.abort(cancelled);
        await expect(
          Promise.race([
            outcome,
            delay(1_500, 'waiting for handoff', { ref: false }),
          ]),
        ).resolves.toBe(cancelled);
        handoff.resolve();
        await expect(
          Promise.race([
            closed,
            delay(1_500, 'still connected', { ref: false }),
          ]),
        ).resolves.toBe('closed');
        expect(read).not.toHaveBeenCalled();
      } finally {
        caller.abort(cancelled);
        handoff.resolve();
        socket?.destroy();
        await Promise.all([outcome, source.end({ timeout: 0 })]);
      }
    },
  );

  it.each([
    {
      target: 'read-write',
      statement: 'pg_catalog.set_config(',
      forwarded: false,
      useDefaultIdle: true,
    },
    {
      target: 'read-write',
      statement: 'pg_catalog.set_config(',
      forwarded: false,
      extraStartup: {},
    },
    {
      target: 'read-write',
      statement: 'pg_catalog.set_config(',
      forwarded: true,
      extraStartup: {},
    },
    {
      target: 'read-write',
      statement: 'pg_catalog.set_config(',
      forwarded: false,
      extraStartup: { options: '-c idle_session_timeout=0.001min' },
    },
    {
      target: 'read-write',
      statement: 'pg_catalog.set_config(',
      forwarded: false,
      extraStartup: { options: '-c idle_session_timeout=0x0.0p1024ms' },
    },
    {
      target: 'read-write',
      statement: 'pg_catalog.set_config(',
      forwarded: false,
      extraStartup: { idle_session_timeout: 6000, IDLE_SESSION_TIMEOUT: '0' },
    },
    { target: undefined, statement: 'begin read only', forwarded: false },
    { target: 'read-write', statement: 'begin read only', forwarded: false },
    { target: 'read-write', statement: 'begin read only', forwarded: true },
    {
      target: 'read-write',
      statement: 'pg_catalog.pg_is_in_recovery()',
      forwarded: false,
    },
  ] as const)(
    'tries the next dedicated endpoint after $statement stalls (target $target, forwarded $forwarded)',
    async (probe) => {
      const { target, statement, forwarded } = probe;
      const url = fixtureUrl();
      const application = 'dedicated_read_' + randomUUID().replaceAll('-', '');
      const proxy = await pauseStatement(
        url,
        (sql) => sql.includes(statement),
        {
          keepUpstream: true,
          forwardStatement: forwarded,
        },
      );
      const source = postgres(
        proxy.endpoint.href.replace(
          `@${proxy.endpoint.host}/`,
          `@${proxy.endpoint.host},${url.host}/`,
        ),
        {
          target_session_attrs: target,
          connection: {
            application_name: application,
            options: [
              ...('useDefaultIdle' in probe
                ? []
                : ['-c idle_session_timeout=0']),
              '-c idle_in_transaction_session_timeout=0',
              '-c transaction_timeout=0',
            ].join(' '),
            ...('extraStartup' in probe && probe.extraStartup),
          },
        },
      );
      const admin = postgres(url.href, { max: 1 });
      const caller = new AbortController();
      const read = vi.fn(readOnlyProbe);
      const outcome = PostgresPersonVmStore.readDedicatedSql(
        source.options,
        caller.signal,
        read,
      );
      try {
        const firstStatement = await Promise.race([proxy.statement, outcome]);
        expect(firstStatement).toContain(statement);
        const [original] = await admin`select pid from pg_stat_activity
          where application_name = ${application}`;
        expect(original?.pid).toBeTypeOf('number');
        await expect(outcome).resolves.toEqual({ ready: 1, mode: 'on' });
        await proxy.released;
        await vi.waitFor(
          async () => {
            await expect(admin`select pid from pg_stat_activity
            where application_name = ${application} and pid = ${original!.pid}`).resolves.toHaveLength(
              0,
            );
          },
          { timeout: 4_800 },
        );
        expect(proxy.accepted).toHaveBeenCalledOnce();
        expect(read).toHaveBeenCalledOnce();
      } finally {
        caller.abort();
        await Promise.allSettled([
          outcome,
          source.end({ timeout: 0 }),
          admin.end({ timeout: 0 }),
          proxy.close(),
        ]);
      }
    },
    12_000,
  );

  it('reaps a dedicated read behind a stalled rollback while preserving a stricter database timeout', async () => {
    const url = fixtureUrl();
    const admin = postgres(url.href, { max: 1 });
    const name = 'dedicated_read_' + randomUUID().replaceAll('-', '');
    try {
      await admin`create database ${admin(name)} template template0`;
      await admin`alter database ${admin(name)} set transaction_timeout = '500ms'`;
      url.pathname = '/' + name;
      const proxy = await pauseStatement(url, (sql) => sql === 'rollback', {
        keepUpstream: true,
      });
      const source = postgres(proxy.endpoint.href, {
        target_session_attrs: 'read-write',
        connection: { options: '-c idle_session_timeout=1.5s' },
      });
      const caller = new AbortController();
      const cancelled = Error('withdraw while the proxy holds ROLLBACK');
      type Settings = {
        pid: number;
        lifetime: string;
        idle_tx: string;
        idle_session: string;
      };
      const observed: { settings?: Settings } = {};
      const outcome = PostgresPersonVmStore.readDedicatedSql(
        source.options,
        caller.signal,
        async (tx) => {
          const [settings] = await tx<
            Settings[]
          >`select pg_catalog.pg_backend_pid() as pid,
            current_setting('transaction_timeout') as lifetime,
            current_setting('idle_in_transaction_session_timeout') as idle_tx,
            current_setting('idle_session_timeout') as idle_session`;
          observed.settings = settings;
          await tx`select 1 / 0`;
        },
      ).catch((error: unknown) => error);
      try {
        await Promise.race([
          proxy.statement,
          outcome.then((error) => {
            throw Error('Reader stopped before ROLLBACK', { cause: error });
          }),
        ]);
        expect(observed.settings).toMatchObject({
          lifetime: '500ms',
          idle_tx: '499ms',
          idle_session: '1500ms',
        });
        const pid = observed.settings!.pid;
        caller.abort(cancelled);
        await expect(outcome).resolves.toBe(cancelled);
        await proxy.released;
        await vi.waitFor(
          async () => {
            await expect(admin`select pid from pg_stat_activity
            where datname = ${name} and pid = ${pid}`).resolves.toHaveLength(0);
          },
          { timeout: 2_000 },
        );
      } finally {
        caller.abort(cancelled);
        await Promise.all([outcome, source.end({ timeout: 0 }), proxy.close()]);
      }
    } finally {
      try {
        await admin`drop database if exists ${admin(name)} with (force)`;
      } finally {
        await admin.end({ timeout: 0 });
      }
    }
  }, 12_000);

  it('keeps the same strict startup idle timeout as PostgreSQL at a hex rounding boundary', async () => {
    const url = fixtureUrl();
    const value = '0x1.0000000000000fp-1';
    const reference = postgres(url.href, { max: 1 });
    try {
      await expect(
        reference.begin('read only', async (tx) => {
          const [row] = await tx<{ timeout: string }[]>`
            select pg_catalog.set_config('idle_session_timeout', ${value}, true) as timeout
          `;
          return row!.timeout;
        }),
      ).resolves.toBe('1ms');
    } finally {
      await reference.end({ timeout: 0 });
    }
    const source = postgres(url.href, {
      target_session_attrs: 'read-write',
      connection: { options: `-c idle_session_timeout=${value}` },
    });

    const caller = new AbortController();
    const cancelled = Error('finish before the one-millisecond idle budget');
    const inspect = vi.fn((options: typeof source.options) => {
      caller.abort(cancelled);
      return options.connection.idle_session_timeout;
    });
    Reflect.set(source.options, 'socket', (options: typeof source.options) => {
      inspect(options);
      throw cancelled;
    });
    const read = vi.fn(readOnlyProbe);
    // Compare the actual startup parameter with PostgreSQL's interpretation
    // without a wall-clock race against a one-millisecond idle socket.
    try {
      await expect(
        PostgresPersonVmStore.readDedicatedSql(
          source.options,
          caller.signal,
          read,
        ),
      ).rejects.toBe(cancelled);
      expect(inspect).toHaveReturnedWith(1);
      expect(read).not.toHaveBeenCalled();
    } finally {
      await source.end({ timeout: 0 });
    }
  });

  it('tries each verified primary when a dedicated prefer-standby reader falls back', async () => {
    const url = fixtureUrl();
    const proxy = await pauseStatement(url, () => false);
    const first = Number(proxy.endpoint.port);
    const second = Number(url.port);
    const source = postgres(
      proxy.endpoint.href.replace(
        `@${proxy.endpoint.host}/`,
        `@${proxy.endpoint.host},${url.host}/`,
      ),
      { target_session_attrs: 'prefer-standby' },
    );
    const ports: number[] = [];
    Reflect.set(
      source.options,
      'socket',
      async (options: typeof source.options) => {
        const port = options.port[0]!;
        ports.push(port);
        if (port === first && ports.length > 1)
          throw Object.assign(Error('Fixture first primary has gone away'), {
            code: 'ECONNREFUSED',
          });
        const socket = createConnection({ host: options.host[0]!, port });
        await once(socket, 'connect');
        return socket;
      },
    );
    const read = vi.fn(readOnlyProbe);
    try {
      await expect(
        PostgresPersonVmStore.readDedicatedSql(
          source.options,
          new AbortController().signal,
          read,
        ),
      ).resolves.toEqual({ ready: 1, mode: 'on' });
      expect(ports).toEqual([first, second, first, second]);
      expect(read).toHaveBeenCalledOnce();
    } finally {
      await Promise.all([source.end({ timeout: 0 }), proxy.close()]);
    }
  });

  it.each([
    {
      connection: { lock_timeout: 100, statement_timeout: 1500 },
      lock: 100,
      statement: 1500,
    },
    {
      connection: { options: '-c lock_timeout=0.1s -c statement_timeout=1.5s' },
      lock: 100,
      statement: 1500,
    },
    {
      connection: { lock_timeout: 0, statement_timeout: 6000 },
      lock: 500,
      statement: 3000,
    },
    { connection: {}, lock: 500, statement: 3000 },
  ])(
    'preserves effective PostgreSQL timeouts of $lock ms and $statement ms in dedicated and pooled reads',
    async ({ connection, lock, statement }) => {
      const source = postgres(fixtureUrl().href, {
        target_session_attrs: 'read-write',
        connection,
      });
      try {
        const signal = new AbortController().signal;
        const read = async (tx: TransactionSql) =>
          tx`select name, setting::integer as ms from pg_catalog.pg_settings
            where name in ('lock_timeout', 'statement_timeout') order by name`;
        const timeouts = [
          { name: 'lock_timeout', ms: lock },
          { name: 'statement_timeout', ms: statement },
        ];
        await expect(
          PostgresPersonVmStore.readDedicatedSql(source.options, signal, read),
        ).resolves.toEqual(timeouts);
        await expect(
          withDatabaseShortRead(signal, read, source),
        ).resolves.toEqual(timeouts);
      } finally {
        await source.end({ timeout: 0 });
      }
    },
  );

  it.each([false, true])(
    'joins legacy reader with custom socket=%s while BEGIN is silent',
    async (custom) => {
      const proxy = await pauseStatement(
        fixtureUrl(),
        (sql) => sql === 'begin read only',
      );
      const store = new PostgresPersonVmStore(() => {
        const sql = postgres(proxy.endpoint.href, { max: 1 });
        if (custom)
          Reflect.set(sql.options, 'socket', async () => {
            const socket = createConnection({
              host: proxy.endpoint.hostname,
              port: Number(proxy.endpoint.port),
            });
            await once(socket, 'connect');
            return socket;
          });
        return sql;
      });
      const caller = new AbortController();
      const cancelled = Error('quit before BEGIN acknowledgement');
      const waiting = new AbortController();
      const outcome = store
        .read(randomUUID(), caller.signal)
        .catch((error: unknown) => error);
      try {
        await Promise.race([
          proxy.statement,
          outcome.then(() => {
            throw Error('Legacy reader stopped before BEGIN');
          }),
        ]);
        const other = store
          .read(randomUUID(), waiting.signal)
          .catch((error: unknown) => error);
        await delay(50);
        expect(proxy.accepted).toHaveBeenCalledOnce();
        waiting.abort(cancelled);
        await expect(other).resolves.toBe(cancelled);
        caller.abort(cancelled);
        await expect(outcome).resolves.toBe(cancelled);
        await expect(
          Promise.race([
            proxy.released.then(() => 'retired'),
            delay(1_500, 'still connected', { ref: false }),
          ]),
        ).resolves.toBe('retired');
      } finally {
        caller.abort(cancelled);
        waiting.abort(cancelled);
        await proxy.close();
      }
    },
  );
  it('divides four admission and one account slot over a common Worker roster', () => {
    const workers = [randomUUID(), randomUUID(), randomUUID()].sort();
    const roster = workers.toReversed().join(',');
    expect(
      workers.map((worker) => accountPgReaderBudget(worker, roster)),
    ).toEqual([
      { 'admission-binding': 2, 'account-dedicated': 1 },
      { 'admission-binding': 1, 'account-dedicated': 0 },
      { 'admission-binding': 1, 'account-dedicated': 0 },
    ]);
    expect(accountPgReaderBudget(randomUUID(), roster)).toEqual({
      'admission-binding': 0,
      'account-dedicated': 0,
    });
    expect(() =>
      accountPgReaderBudget(workers[0], `${roster},${workers[0]}`),
    ).toThrow('ACCOUNT_PG_READER_ROSTER_INVALID');
  });
  it('uses the existing Host reader for a Worker with zero dedicated RO share', async () => {
    const owners = [randomUUID(), randomUUID()].sort();
    vi.stubEnv('DATABASE_URL', fixtureUrl().href);
    vi.stubEnv('ALLRICE_SERVICE_ROLE', 'worker');
    vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_OWNER', owners[1]);
    vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_WORKERS', owners.join(','));
    const db = getDatabase();
    const read = vi.fn(readOnlyProbe);
    await expect(
      withDedicatedAccountRead(db, AbortSignal.timeout(1000), read),
    ).rejects.toThrow('DATABASE_ACCOUNT_DEDICATED_READER_CLOSED');
    expect(read).not.toHaveBeenCalled();
    const proof = async (sql: TransactionSql) => {
      const [row] = await sql`select pg_backend_pid() as pid,
        current_setting('transaction_read_only') as mode,
        current_setting('application_name') as application`;
      return row;
    };
    const signal = AbortSignal.timeout(5_000);
    const warmed = await withDatabaseShortRead(signal, proof, db);
    expect(warmed?.application).toBe('allrice-worker-short-read');
    expect(warmed?.mode).toBe('on');
    await expect(withAccountHostSnapshot(db, signal, proof)).resolves.toEqual(
      warmed,
    );
  });

  it.each([
    'before TCP',
    'TCP connected',
    'parameters returned',
    'before receipt',
  ] as const)(
    'returns a cancelled borrower and keeps the pool-owned startup at %s',
    async (stage) => {
      const name = 'met308-admission-binding';
      const proxy = await pauseStatement(fixtureUrl(), () => false, {
        startupApplication: name,
        holdStartup:
          stage === 'TCP connected'
            ? 'tcp'
            : stage === 'parameters returned'
              ? 'parameters'
              : undefined,
      });
      const blocked = deferred();
      const resume = deferred();
      const cancelled = Error('borrower cancelled');
      const signal = new AbortController();
      const source = postgres(proxy.endpoint.href, {
        connection: { application_name: 'met308' },
        ...(stage === 'before TCP' && {
          async socket() {
            blocked.resolve();
            await resume.promise;
            return createConnection(Number(proxy.endpoint.port), '127.0.0.1');
          },
        }),
      });
      const written = vi.fn();
      const opening = vi.fn(() => written);
      const pool = createPostgresShortReadPool(source.options, {
        max: 1,
        retain: true,
        purpose: 'admission-binding',
        readerStartup: {
          opening,
          async server(sql) {
            const [server] = await sql<
              { pid: number }[]
            >`select pg_backend_pid() as pid`;
            if (stage === 'before receipt') {
              blocked.resolve();
              await resume.promise;
            }
            return String(server!.pid);
          },
        },
      });
      const callerQuery = vi.fn((sql: postgres.ISql) => sql`select 1`);
      const cancelledRead = pool.project(signal.signal, callerQuery);
      void cancelledRead.catch(() => {});
      try {
        await (stage === 'TCP connected' || stage === 'parameters returned'
          ? proxy.statement
          : blocked.promise);
        expect(pool.capacity()).toMatchObject({ starting: 1, unconfirmed: 0 });
        signal.abort(cancelled);
        await expect(cancelledRead).rejects.toBe(cancelled);
        expect(callerQuery).not.toHaveBeenCalled();
        expect(written).not.toHaveBeenCalled();
        const live = pool.project(
          AbortSignal.timeout(3_000),
          (sql) => sql`select pg_backend_pid() as pid`,
        );
        resume.resolve();
        proxy.forwardHeldStatement();
        const [row] = await live;
        expect(written).toHaveBeenCalledExactlyOnceWith(String(row!.pid));
        expect(opening).toHaveBeenCalledOnce();
        expect(proxy.accepted).toHaveBeenCalledOnce();
        expect(pool.capacity()).toMatchObject({
          confirmed: 1,
          starting: 0,
          unconfirmed: 0,
        });
      } finally {
        signal.abort(cancelled);
        resume.resolve();
        proxy.forwardHeldStatement();
        await Promise.all([pool.close(), source.end(), proxy.close()]);
      }
    },
    9_000,
  );

  it('fails over a single named slot when the built-in TCP dial expires before driver handoff', async () => {
    const url = fixtureUrl();
    url.searchParams.set('idle_session_timeout', '1500');
    const blackhole = await unusedLoopbackPort();
    const dials = blackholePrimary(url, blackhole);
    const source = postgres(process.env.DATABASE_URL!);
    const opened = vi.fn();
    const complete = vi.fn();
    const read = vi.fn(readOnlyProbe);
    const pool = createPostgresShortReadPool(source.options, {
      max: 1,
      retain: true,
      purpose: 'account-dedicated',
      readerStartup: {
        opening: () => {
          opened();
          return complete;
        },
        server: async () => 'confirmed',
      },
    });
    try {
      await expect(
        pool.read(AbortSignal.timeout(4_000), read),
      ).resolves.toEqual({ ready: 1, mode: 'on' });
      expect(dials).toEqual(['localhost', url.hostname]);
      expect(opened).toHaveBeenCalledTimes(2);
      expect(complete.mock.calls).toEqual([[undefined], ['confirmed']]);
      expect(pool.capacity().unconfirmed).toBe(0);
      expect(read).toHaveBeenCalledOnce();
    } finally {
      await Promise.all([pool.close(), source.end()]);
    }
  }, 12_000);

  it.each([false, true])(
    'initializes custody around four fully fenced general slots and reclaims them, reopening=%s',
    { timeout: 24_000 },
    async (reopen) => {
      const url = fixtureUrl();
      const owner = randomUUID();
      const observed = observeStartupBackends();
      const storage = await mkdtemp(
        join(tmpdir(), 'account-reader-bootstrap-'),
      );
      const proxy = await pauseStatement(url, () => false, {
        startupConnections: 4,
        hideParameterStatus: true,
        // The original backends must remain live across custody and reopen.
        // Only the observations made before closing the reader count below.
        keepUpstream: true,
      });
      const admin = postgres(url.href, { max: 1 });
      vi.stubEnv('DATABASE_URL', proxy.endpoint.href);
      vi.stubEnv('ALLRICE_SERVICE_ROLE', 'worker');
      vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_OWNER', owner);
      vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_WORKERS', owner);
      vi.stubEnv('ALLRICE_STORAGE_ROOT', storage);
      const signal = () => AbortSignal.timeout(6_000);
      const read = vi.fn(readOnlyProbe);
      const capacity = () =>
        databaseShortReadCapacity().find(
          ({ purpose }) => purpose === 'short-read',
        )?.unconfirmed;
      try {
        const reads = Promise.allSettled(
          Array.from({ length: 4 }, () =>
            withDatabaseShortRead(signal(), read),
          ),
        );
        await proxy.statement;
        const applications = proxy.pausedApplications();
        const original = await admin<{ pid: number }[]>`
          select pid from pg_stat_activity where application_name in ${admin(applications)}
        `;
        expect(original).toHaveLength(4);
        const outcomes = await reads;
        expect(outcomes.every((result) => result.status === 'rejected')).toBe(
          true,
        );
        expect(read).not.toHaveBeenCalled();
        await proxy.released;
        expect(observed).toEqual(new Set(applications));
        expect(capacity()).toBe(4);
        if (reopen) {
          await closeDatabase();
          getDatabase();
          expect(capacity()).toBe(4);
        }
        await initializeAccountPgReaders(signal());
        await expect(
          withDatabaseShortRead(signal(), read),
        ).rejects.toMatchObject({
          code: 'DATABASE_SHORT_READ_CAPACITY_UNAVAILABLE',
        });
        expect(capacity()).toBe(4);
        const pids = original.map(({ pid }) => pid);
        proxy.retirePausedUpstreams();
        await expect
          .poll(
            () =>
              admin`select pid from pg_stat_activity where pid in ${admin(pids)}`,
            { timeout: 5_000 },
          )
          .toHaveLength(0);
        await expect.poll(capacity, { timeout: 10_000 }).toBe(0);
        await expect(withDatabaseShortRead(signal(), read)).resolves.toEqual({
          ready: 1,
          mode: 'on',
        });
        expect(read).toHaveBeenCalledOnce();
      } finally {
        try {
          await closeDatabase();
        } finally {
          await Promise.all([admin.end({ timeout: 2 }), proxy.close()]);
          await rm(storage, { recursive: true, force: true });
        }
      }
    },
  );

  const postgresBin = (() => {
    if (process.env.ALLRICE_RUN_DB_INTEGRATION !== '1') return undefined;
    try {
      const bin = execFileSync('pg_config', ['--bindir'], {
        encoding: 'utf8',
      }).trim();
      return existsSync(join(bin, 'pg_ctl')) && existsSync(join(bin, 'initdb'))
        ? bin
        : undefined;
    } catch {
      return undefined;
    }
  })();

  it.runIf(Boolean(postgresBin))(
    'retires the exact loopback reader ledger after a real postmaster restart',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'reader-postmaster-'));
      const data = join(root, 'pg');
      const storage = join(root, 'storage');
      const owner = randomUUID();
      const directory = join(storage, '.account-pg-readers');
      const receiptPath = join(directory, `${owner}.json`);
      const port = await unusedLoopbackPort();
      const url = `postgres://allrice@127.0.0.1:${port}/postgres`;
      const pg = (tool: string, ...args: string[]) =>
        execFileSync(join(postgresBin!, tool), args, {
          timeout: 12_000,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      const start = () =>
        pg('pg_ctl', 'start', '-D', data, '-l', join(root, 'pg.log'), '-w');
      const stop = () => pg('pg_ctl', 'stop', '-D', data, '-m', 'fast', '-w');
      const name = `allrice-${owner}-admission-binding`;
      const old = postgres(url, {
        max: 1,
        connection: { application_name: name },
      });
      const inspector = postgres(url, { max: 1 });
      const applicationName = `allrice-sr-${randomUUID()}`;
      const interrupted = postgres(url, {
        max: 1,
        connection: { application_name: applicationName },
      });
      const recovery = readerCustody.createShortReadStartupRecovery(
        { database: 'postgres', user: 'allrice' },
        () => async (signal, verify) => {
          const sql = postgres(url, { max: 1 });
          try {
            return await verify((active, query) => {
              active.throwIfAborted();
              return query(sql);
            });
          } finally {
            await sql.end({ timeout: 0 });
          }
        },
      );
      const probe = (db: typeof inspector) => db<
        {
          origin: string;
          principal: string;
          pid: number;
          started: string;
        }[]
      >`select
      json_build_array(inet_server_addr()::text,current_setting('port'),extract(epoch from pg_postmaster_start_time()))::text as origin,
      json_build_array((select oid from pg_database where datname=current_database()),
        (select oid from pg_roles where rolname=session_user))::text as principal,
      pid, extract(epoch from backend_start)::text as started
      from pg_stat_activity where pid=pg_backend_pid()`;
      const check = () =>
        initializeAccountPgReaders(AbortSignal.timeout(7_500));
      try {
        pg(
          'initdb',
          '-D',
          data,
          '-A',
          'trust',
          '-U',
          'allrice',
          '--no-locale',
          '--encoding=UTF8',
        );
        await writeFile(
          join(data, 'postgresql.auto.conf'),
          `listen_addresses='127.0.0.1'\nport=${port}\nunix_socket_directories=''\n`,
        );
        start();
        const [startup] = await interrupted<{ port: number }[]>`
          select inet_client_port() as port
        `;
        const fence = {
          endpoint: JSON.stringify(['127.0.0.1', port]),
          clientPort: startup!.port,
          dialedAt: Date.now(),
          applicationName,
        };
        const startupProbe = () => AbortSignal.timeout(5_000);
        await expect(
          recovery.observeBackend(fence, startupProbe()),
        ).resolves.toBe(true);
        await expect(
          recovery.recoverBackend(fence, undefined, startupProbe()),
        ).resolves.toBe(false);
        const [prior] = await probe(old);
        expect(prior?.pid).toBeGreaterThan(0);
        const { origin, principal, pid, started } = prior!;
        const scope = createHash('sha256')
          .update(
            JSON.stringify({
              endpoints: [JSON.stringify(['127.0.0.1', port])],
              database: 'postgres',
              user: 'allrice',
              roster: owner,
            }),
          )
          .digest('hex');
        const receipt = {
          version: 2,
          scope,
          origin,
          principal,
          opening: 2,
          servers: [origin],
          backends: [{ pid, started }],
          pendingBackends: [],
        };
        const original = JSON.stringify(receipt);
        await mkdir(directory, { recursive: true });
        await writeFile(receiptPath, original);
        vi.stubEnv('DATABASE_URL', url);
        vi.stubEnv('ALLRICE_SERVICE_ROLE', 'worker');
        vi.stubEnv('ALLRICE_STORAGE_ROOT', storage);
        vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_OWNER', owner);
        vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_WORKERS', owner);

        await expect(check()).rejects.toMatchObject({
          code: 'ACCOUNT_PG_READER_PREDECESSOR_ACTIVE',
        });
        expect(await readFile(receiptPath, 'utf8')).toBe(original);
        await old.end({ timeout: 1 });
        await expect
          .poll(
            () => inspector`select 1 from pg_stat_activity where pid=${pid}
            and extract(epoch from backend_start)::text=${started}`,
          )
          .toHaveLength(0);
        const samePostmaster = JSON.stringify({
          ...receipt,
          opening: 1,
          backends: [],
          pendingBackends: [{ pid, started }],
        });
        await writeFile(receiptPath, samePostmaster);
        await expect(check()).rejects.toMatchObject({
          code: 'ACCOUNT_PG_READER_PREDECESSOR_UNCONFIRMED',
        });
        expect(await readFile(receiptPath, 'utf8')).toBe(samePostmaster);
        await writeFile(receiptPath, original);
        stop();
        await expect(check()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
        expect(await readFile(receiptPath, 'utf8')).toBe(original);
        start();
        const [current] = await probe(inspector);
        expect(JSON.parse(current!.origin)[2]).toBeGreaterThan(
          JSON.parse(origin)[2],
        );
        expect(current!.principal).toBe(principal);
        await expect(
          recovery.recoverBackend(fence, undefined, startupProbe()),
        ).resolves.toBe(process.platform === 'darwin');
        await expect(inspector`select 1 from pg_stat_activity where pid=${pid}
        and extract(epoch from backend_start)::text=${started}`).resolves.toHaveLength(
          0,
        );
        await check();
        expect(JSON.parse(await readFile(receiptPath, 'utf8'))).toMatchObject({
          opening: 0,
          origin: current!.origin,
          backends: [],
          pendingBackends: [],
          servers: [],
        });
        const archives = (await readdir(directory)).filter((name) =>
          name.includes('.retired-'),
        );
        expect(archives).toHaveLength(1);
        expect(await readFile(join(directory, archives[0]!), 'utf8')).toBe(
          original,
        );
        await expect(
          withDatabaseShortRead(AbortSignal.timeout(5_000), readOnlyProbe),
        ).resolves.toEqual({ ready: 1, mode: 'on' });
        await closeDatabase();

        const future = JSON.parse(current!.origin);
        future[2] += 60;
        const rollback = JSON.stringify({
          ...receipt,
          origin: JSON.stringify(future),
          servers: [JSON.stringify(future)],
        });
        await writeFile(receiptPath, rollback);
        await expect(check()).rejects.toMatchObject({
          code: 'ACCOUNT_PG_READER_PREDECESSOR_UNCONFIRMED',
        });
        expect(await readFile(receiptPath, 'utf8')).toBe(rollback);
      } finally {
        await Promise.allSettled([
          closeDatabase(),
          old.end({ timeout: 1 }),
          inspector.end({ timeout: 1 }),
          interrupted.end({ timeout: 1 }),
        ]);
        if (existsSync(join(data, 'postmaster.pid'))) stop();
        await rm(root, { recursive: true, force: true });
      }
    },
    35_000,
  );

  it.runIf(process.platform === 'darwin').each([1, 2, 4])(
    'archives a v1 opening=%s receipt only after the exact M1 predecessor and startup queue exit',
    { tags: ['platform:macos'], timeout: 22_000 },
    async (opening) => {
      const url = fixtureUrl();
      const replacement =
        opening === 1
          ? 'allrice_test_custody_' + randomUUID().replaceAll('-', '')
          : undefined;
      const admin = replacement ? postgres(url.href, { max: 1 }) : undefined;
      if (replacement && admin) {
        await admin`create database ${admin(replacement)} template template0`;
        url.pathname = '/' + replacement;
      }
      const owner = randomUUID();
      const storage = await mkdtemp(join(tmpdir(), 'account-reader-v1-'));
      const directory = join(storage, '.account-pg-readers');
      const path = join(directory, `${owner}.json`);
      const inspector = postgres(url.href, { max: 1 });
      const [server] = await inspector<{ server: string }[]>`
        select json_build_array(inet_server_addr()::text, current_setting('port'),
          extract(epoch from pg_postmaster_start_time()))::text as server
      `;
      const scope = createHash('sha256')
        .update(
          JSON.stringify({
            endpoints: [JSON.stringify([url.hostname, Number(url.port)])],
            database: url.pathname.slice(1),
            user: url.username,
            roster: owner,
          }),
        )
        .digest('hex');
      const original = JSON.stringify({
        version: 1,
        scope,
        opening,
        servers: [server!.server],
      });
      await mkdir(directory);
      await writeFile(path, original);
      const env = {
        ...process.env,
        DATABASE_URL: url.href,
        ALLRICE_SERVICE_ROLE: 'worker',
        ALLRICE_STORAGE_ROOT: storage,
        ALLRICE_ACCOUNT_PG_READER_OWNER: owner,
        ALLRICE_ACCOUNT_PG_READER_WORKERS: owner,
      };
      const child = (source: string) =>
        spawn(
          process.execPath,
          [
            '--import',
            'tsx',
            '--input-type=module',
            '-e',
            source,
            new URL('./client.ts', import.meta.url).href,
          ],
          { env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
        );
      const former = child(`
        const { spawn } = await import('node:child_process');
        const task = spawn(process.execPath, ['--input-type=module', '-e',
          'setInterval(() => {}, 1000); process.send(process.pid);'],
          { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
        task.on('message', (pid) => process.send(pid));
      `);
      const taskReady = once(former, 'message');
      const formerExit = once(former, 'exit');
      let taskPid: number | undefined;
      const webPath = join(storage, 'apps/web/server.mjs');
      await mkdir(join(storage, 'apps/web'), { recursive: true });
      await writeFile(
        webPath,
        'process.on("message", () => {}); process.send("ready");',
      );
      const webEnv = { ...env, ALLRICE_SERVICE_ROLE: '' };
      const web = spawn(process.execPath, [webPath], {
        env: webEnv,
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      const webReady = once(web, 'message');
      const webExit = once(web, 'exit');
      const current = child(`
        const { initializeAccountPgReaders, closeDatabase } = await import(process.argv[1]);
        process.on('message', async (op) => {
          try {
            if (op === 'close') await closeDatabase();
            else await initializeAccountPgReaders(AbortSignal.timeout(7000));
            process.send('ok');
          } catch (error) {
            process.send(error.code ?? error.message);
          }
        });
        process.send('ready');
      `);
      const currentExit = once(current, 'exit');
      async function check(op = 'check') {
        const replied = once(current, 'message');
        current.send(op);
        return (await replied)[0];
      }
      const pending = new Socket();
      try {
        const [[pid]] = await Promise.all([
          taskReady,
          once(current, 'message'),
          webReady,
        ]);
        taskPid = pid as number;
        expect(await check()).toBe('ACCOUNT_PG_READER_PREDECESSOR_ACTIVE');
        expect(await readFile(path, 'utf8')).toBe(original);
        former.kill('SIGKILL');
        await formerExit;
        expect(await check()).toBe('ACCOUNT_PG_READER_PREDECESSOR_ACTIVE');
        process.kill(taskPid, 'SIGKILL');
        taskPid = undefined;
        pending.connect(Number(url.port), url.hostname);
        await once(pending, 'connect');
        // No StartupMessage yet. The postmaster child is invisible in
        // pg_stat_activity, although it can still establish a named backend.
        await expect
          .poll(() => check(), { timeout: 5_000 })
          .toBe('ACCOUNT_PG_READER_PREDECESSOR_UNCONFIRMED');
        expect(await readFile(path, 'utf8')).toBe(original);
        const closed = once(pending, 'close');
        pending.destroy();
        await closed;
        await writeFile(
          path,
          JSON.stringify({
            version: 1,
            scope,
            opening,
            servers: ['wrong-postmaster'],
          }),
        );
        expect(await check()).toBe('ACCOUNT_PG_READER_PREDECESSOR_UNCONFIRMED');
        await writeFile(path, original);
        await expect.poll(() => check(), { timeout: 5_000 }).toBe('ok');
        expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
          version: 2,
          opening: 0,
        });
        const archives = (await readdir(directory)).filter((file) =>
          file.includes('.retired-'),
        );
        expect(archives).toHaveLength(1);
        expect(await readFile(join(directory, archives[0]!), 'utf8')).toBe(
          original,
        );
        expect(await check('close')).toBe('ok');
        if (replacement && admin) {
          await inspector.end();
          await admin`drop database ${admin(replacement)}`;
          await admin`create database ${admin(replacement)} template template0`;
          await writeFile(path, original);
          expect(await check()).toBe(
            'ACCOUNT_PG_READER_PREDECESSOR_UNCONFIRMED',
          );
          expect(await readFile(path, 'utf8')).toBe(original);
        }
      } finally {
        pending.destroy();
        if (taskPid) process.kill(taskPid, 'SIGKILL');
        former.kill('SIGKILL');
        current.kill('SIGKILL');
        web.kill('SIGKILL');
        await Promise.allSettled([
          formerExit,
          currentExit,
          webExit,
          inspector.end(),
        ]);
        if (replacement && admin) {
          try {
            await admin`drop database if exists ${admin(replacement)}`;
          } finally {
            await admin.end();
          }
        }
        await rm(storage, { recursive: true, force: true });
      }
    },
  );

  it.each(['database', 'login role'] as const)(
    'refuses each named handshake after same-name replacement of the original %s',
    async (kind) => {
      const url = fixtureUrl();
      const admin = postgres(url.href, { max: 1 });
      const name = 'allrice_test_custody_' + randomUUID().replaceAll('-', '');
      const password = randomUUID();
      const owner = randomUUID();
      const storage = await mkdtemp(
        join(tmpdir(), 'account-reader-principal-'),
      );
      const receipt = join(storage, '.account-pg-readers', `${owner}.json`);
      const create = () =>
        kind === 'database'
          ? admin`create database ${admin(name)} template template0`
          : admin.unsafe(`create role "${name}" login password '${password}'`);
      const drop = () =>
        kind === 'database'
          ? admin`drop database if exists ${admin(name)}`
          : admin`drop role if exists ${admin(name)}`;
      if (kind === 'database') url.pathname = '/' + name;
      else {
        url.username = name;
        url.password = password;
      }
      const signal = () => AbortSignal.timeout(5_000);
      const projection = vi.fn(readOnlyProbe);
      try {
        await create();
        vi.stubEnv('DATABASE_URL', url.href);
        vi.stubEnv('ALLRICE_SERVICE_ROLE', 'worker');
        vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_OWNER', owner);
        vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_WORKERS', owner);
        vi.stubEnv('ALLRICE_STORAGE_ROOT', storage);
        await initializeAccountPgReaders(signal());
        const original = JSON.parse(await readFile(receipt, 'utf8'));
        await drop();
        await create();
        await expect(
          withDedicatedAccountRead(getDatabase(), signal(), projection),
        ).rejects.toMatchObject({
          code: 'ACCOUNT_PG_READER_PREDECESSOR_UNCONFIRMED',
        });
        expect(projection).not.toHaveBeenCalled();
        expect(JSON.parse(await readFile(receipt, 'utf8'))).toMatchObject({
          principal: original.principal,
          origin: original.origin,
          opening: 1,
          backends: [],
        });
      } finally {
        await closeDatabase().catch(() => {});
        try {
          await drop();
        } finally {
          await admin.end();
          await rm(storage, { recursive: true, force: true });
        }
      }
    },
    10_000,
  );

  it.runIf(process.platform === 'darwin')(
    'reclaims a lost direct startup in the same process after its backend is absent',
    { tags: ['platform:macos'], timeout: 18_000 },
    async () => {
      const url = fixtureUrl();
      const owner = randomUUID();
      const storage = await mkdtemp(join(tmpdir(), 'account-reader-runtime-'));
      vi.stubEnv('DATABASE_URL', url.href);
      vi.stubEnv('ALLRICE_SERVICE_ROLE', 'worker');
      vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_OWNER', owner);
      vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_WORKERS', owner);
      vi.stubEnv('ALLRICE_STORAGE_ROOT', storage);
      const inspector = postgres(url.href, { max: 1 });
      const socketData = deferred();
      const signal = AbortSignal.timeout(2_000);
      const project = vi.fn(readOnlyProbe);
      try {
        await initializeAccountPgReaders(signal);
        const connection = Socket.prototype.connect;
        const hideStartup = vi
          .spyOn(Socket.prototype, 'connect')
          .mockImplementationOnce(function (this: Socket, ...args) {
            const emit = this.emit;
            this.emit = function (event: string | symbol, ...data: unknown[]) {
              if (event === 'data') {
                socketData.resolve();
                return true;
              }
              return Reflect.apply(emit, this, [event, ...data]) as boolean;
            };
            return Reflect.apply(connection, this, args) as Socket;
          });
        const db = getDatabase();
        const read = withDedicatedAccountRead(
          db,
          AbortSignal.timeout(6_000),
          project,
        );
        void read.catch(() => {});
        await socketData.promise;
        hideStartup.mockRestore();
        const name = `allrice-${owner}-account-dedicated`;
        const [old] = await inspector<
          { pid: number }[]
        >`select pid from pg_stat_activity where application_name=${name}`;
        expect(old?.pid).toBeGreaterThan(0);
        const receipt = join(storage, '.account-pg-readers', owner + '.json');
        expect(JSON.parse(await readFile(receipt, 'utf8')).opening).toBe(1);
        await expect(read).rejects.toMatchObject({
          code: 'CONNECTION_CLOSED',
        });
        expect(project).not.toHaveBeenCalled();
        await expect
          .poll(
            async () => JSON.parse(await readFile(receipt, 'utf8')).opening,
            { timeout: 7_000 },
          )
          .toBe(0);
        expect(databaseShortReadCapacity()).toContainEqual(
          expect.objectContaining({
            purpose: 'account-dedicated',
            unconfirmed: 0,
            total: 1,
          }),
        );
        await expect(
          inspector`select pid from pg_stat_activity where pid=${old!.pid}`,
        ).resolves.toEqual([]);
        await expect(
          withDedicatedAccountRead(db, AbortSignal.timeout(2_000), project),
        ).resolves.toEqual({ ready: 1, mode: 'on' });
        expect(project).toHaveBeenCalledOnce();
      } finally {
        vi.restoreAllMocks();
        try {
          await closeDatabase();
        } finally {
          await inspector.end();
          await rm(storage, { recursive: true, force: true });
        }
      }
    },
  );

  it('keeps an unwritten receipt charged past the idle limit and across close/reopen of a live proxy', async () => {
    const url = fixtureUrl();
    url.searchParams.set('idle_session_timeout', '1500');
    const owner = randomUUID();
    const name = `allrice-${owner}-account-dedicated`;
    const storage = await mkdtemp(join(tmpdir(), 'account-reader-receipt-'));
    const path = join(storage, '.account-pg-readers', `${owner}.json`);
    const temporary = `${path}.${process.pid}.tmp`;
    const proxy = await pauseStatement(
      url,
      (sql) =>
        sql.includes("current_setting('application_name') as application"),
      {
        keepUpstream: true,
        keepIdleUpstream: true,
        holdStatement: true,
        replyToHeldStatement: true,
        startupApplication: name,
      },
    );
    const inspector = postgres(url.href, { max: 1 });
    const read = vi.fn(readOnlyProbe);
    const signal = () => AbortSignal.timeout(6_000);
    vi.stubEnv('DATABASE_URL', proxy.endpoint.href);
    vi.stubEnv('ALLRICE_SERVICE_ROLE', 'worker');
    vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_OWNER', owner);
    vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_WORKERS', owner);
    vi.stubEnv('ALLRICE_STORAGE_ROOT', storage);
    try {
      const first = withDedicatedAccountRead(getDatabase(), signal(), read);
      void first.catch(() => {});
      await proxy.statement;
      const [backend] = await inspector<
        { pid: number }[]
      >`select pid from pg_stat_activity where application_name=${name}`;
      expect(backend?.pid).toBeGreaterThan(0);
      await mkdir(temporary);
      proxy.forwardHeldStatement();
      await expect(first).rejects.toMatchObject({
        code: expect.stringMatching(/(?:^|_)EISDIR$/),
      });
      await rm(temporary, { recursive: true });
      const renamed = 'fixture-retained-upstream';
      proxy.queryRetainedUpstream(
        `set idle_session_timeout=0; set application_name='${renamed}'`,
      );
      const current = () =>
        inspector`select pid from pg_stat_activity where pid=${backend!.pid} and application_name=${renamed}`;
      await expect.poll(current).toEqual([{ pid: backend!.pid }]);
      // The original timer path would release after the idle/transaction
      // windows. The upstream still exists and is no longer named.
      await delay(7_500);
      expect(await current()).toEqual([{ pid: backend!.pid }]);
      await expect(
        withDedicatedAccountRead(getDatabase(), signal(), read),
      ).rejects.toMatchObject({
        code: 'DATABASE_SHORT_READ_CAPACITY_UNAVAILABLE',
      });
      const live = await readFile(path, 'utf8');
      expect(JSON.parse(live).opening).toBe(1);
      await expect(closeDatabase()).rejects.toThrow(
        'ACCOUNT_PG_READER_STARTUP_UNCONFIRMED',
      );
      const preserved = await readFile(path, 'utf8');
      expect(JSON.parse(preserved)).toMatchObject({
        opening: 1,
        pendingBackends: [{ pid: backend!.pid }],
      });
      await expect(
        withDedicatedAccountRead(getDatabase(), signal(), read),
      ).rejects.toMatchObject({ code: 'ACCOUNT_PG_READER_PREDECESSOR_ACTIVE' });
      expect(await readFile(path, 'utf8')).toBe(preserved);
      expect(read).not.toHaveBeenCalled();
      proxy.retireFirstUpstream();
      await expect.poll(current).toEqual([]);
      await expect(
        withDedicatedAccountRead(getDatabase(), signal(), read),
      ).resolves.toEqual({ ready: 1, mode: 'on' });
      expect(read).toHaveBeenCalledOnce();
      expect(JSON.parse(await readFile(path, 'utf8')).opening).toBe(0);
    } finally {
      await rm(temporary, { force: true, recursive: true });
      await proxy.close();
      await Promise.allSettled([closeDatabase(), inspector.end()]);
      await rm(storage, { recursive: true, force: true });
    }
  }, 23_000);

  it('accepts a late cancelled binding receipt before reusing the slot', async () => {
    const url = fixtureUrl();
    url.searchParams.set('idle_session_timeout', '1500');
    const proxy = await pauseStatement(
      url,
      (sql) => sql.includes('late_binding_reply'),
      {
        keepUpstream: true,
        holdStatement: true,
        replyToHeldStatement: true,
      },
    );
    const source = postgres(proxy.endpoint.href, { max: 1 });
    const pool = createPostgresShortReadPool(source.options, {
      max: 1,
      retain: true,
      purpose: 'admission-binding',
    });
    const caller = new AbortController();
    const cancelled = Error('Cancelled after sending the binding query');
    const readPid = (sql: postgres.ISql) =>
      sql<{ pid: number }[]>`select pg_backend_pid() as pid`;
    try {
      const [old] = await pool.project(AbortSignal.timeout(5_000), readPid);
      const pending = pool.project(caller.signal, (sql) =>
        sql.unsafe('select 1 /* late_binding_reply */').simple(),
      );
      const outcome = pending.catch((error: unknown) => error);
      await Promise.race([
        proxy.statement,
        outcome.then((cause) => {
          throw Error('Binding did not reach the proxy', { cause });
        }),
      ]);
      caller.abort(cancelled);
      await expect(outcome).resolves.toBe(cancelled);
      const next = pool.project(AbortSignal.timeout(5_000), readPid);
      void next.catch(() => {});
      await delay(650);
      proxy.forwardHeldStatement();
      expect(proxy.accepted).toHaveBeenCalledOnce();
      const [replacement] = await next;
      expect(replacement?.pid).toBeGreaterThan(0);
      expect(replacement?.pid).not.toBe(old?.pid);
      expect(proxy.accepted).toHaveBeenCalledTimes(2);
    } finally {
      caller.abort(cancelled);
      await proxy.close();
      await Promise.all([pool.close(), source.end()]);
    }
  }, 12_000);

  it('charges a silent binding to its existing PostgreSQL lifetime', async () => {
    const url = fixtureUrl();
    url.searchParams.set('idle_session_timeout', '150');
    const proxy = await pauseStatement(
      url,
      (sql) => sql.includes('silent_binding_reply'),
      { forwardStatement: true, keepUpstream: true },
    );
    const source = postgres(proxy.endpoint.href, { max: 1 });
    const inspector = postgres(url.href, { max: 1 });
    const pool = createPostgresShortReadPool(source.options, {
      max: 1,
      retain: true,
      purpose: 'admission-binding',
    });
    const caller = new AbortController();
    const cancelled = Error('Cancelled while PostgreSQL held the binding');
    const readPid = (sql: postgres.ISql) =>
      sql<{ pid: number }[]>`select pg_backend_pid() as pid`;
    try {
      const [old] = await pool.project(AbortSignal.timeout(5_000), readPid);
      const pending = pool.project(caller.signal, (sql) =>
        sql.unsafe('select pg_sleep(2.75) /* silent_binding_reply */').simple(),
      );
      const outcome = pending.catch((error: unknown) => error);
      await Promise.race([
        proxy.statement,
        outcome.then((cause) => {
          throw Error('Binding did not reach the proxy', { cause });
        }),
      ]);
      caller.abort(cancelled);
      await expect(outcome).resolves.toBe(cancelled);
      const successor = vi.fn(readPid);
      const next = pool.project(new AbortController().signal, successor);
      void next.catch(() => {});
      await proxy.released;
      await expect(
        inspector`select state from pg_stat_activity where pid = ${old!.pid}`,
      ).resolves.toEqual([{ state: 'active' }]);
      expect(proxy.accepted).toHaveBeenCalledOnce();
      expect(successor).not.toHaveBeenCalled();
      const [replacement] = await next;
      expect(replacement?.pid).toBeGreaterThan(0);
      expect(replacement?.pid).not.toBe(old?.pid);
      expect(proxy.accepted).toHaveBeenCalledTimes(2);
      await expect(
        inspector`select pid from pg_stat_activity where pid = ${old!.pid}`,
      ).resolves.toEqual([]);
    } finally {
      caller.abort(cancelled);
      await proxy.close();
      await Promise.all([pool.close(), source.end(), inspector.end()]);
    }
  }, 12_000);

  it.each([false, true])(
    'holds predecessor capacity through a process exit with startup unconfirmed=%s',
    async (unconfirmed) => {
      const url = fixtureUrl();
      const owner = randomUUID();
      const name = `allrice-${owner}-admission-binding`;
      const storage = await mkdtemp(join(tmpdir(), 'account-reader-custody-'));
      const proxy = await pauseStatement(url, () => false, {
        keepUpstream: true,
        keepIdleUpstream: true,
        hideParameterStatus: unconfirmed,
        startupApplication: name,
      });
      const inspector = postgres(url.href, { max: 1 });
      const env = {
        DATABASE_URL: proxy.endpoint.href,
        ALLRICE_SERVICE_ROLE: 'worker',
        ALLRICE_ACCOUNT_PG_READER_OWNER: owner,
        ALLRICE_ACCOUNT_PG_READER_WORKERS: owner,
        ALLRICE_STORAGE_ROOT: storage,
      };
      // The proxy keeps the PostgreSQL hop alive when the actual predecessor
      // process dies. The inherited storage directory is shared with its successor.
      const predecessor = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `
          const { getDatabase, projectPersonVmAdmissionBinding } = await import(process.argv[1]);
          const rows = await projectPersonVmAdmissionBinding(getDatabase(),
            new AbortController().signal, (sql) => sql.unsafe('select pg_backend_pid() as pid'));
          process.send(rows[0].pid);
          process.on('message', () => {});
        `,
          new URL('./client.ts', import.meta.url).href,
        ],
        {
          env: { ...process.env, ...env },
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        },
      );
      const exited = once(predecessor, 'exit');
      try {
        const started = unconfirmed
          ? proxy.statement
          : once(predecessor, 'message').then(([pid]) => pid as number);
        const result = await Promise.race([
          started,
          exited.then(() => {
            throw Error('Predecessor exited before the startup fixture');
          }),
        ]);
        const [backend] = await inspector<{ pid: number }[]>`
          select pid from pg_stat_activity where application_name = ${name}
        `;
        expect(backend?.pid).toBeGreaterThan(0);
        if (!unconfirmed) {
          expect(result).toBe(backend?.pid);
          proxy.queryRetainedUpstream(
            "set application_name='fixture-renamed-reader'",
          );
          await expect
            .poll(
              () =>
                inspector`select pid from pg_stat_activity where pid=${backend!.pid} and application_name='fixture-renamed-reader'`,
            )
            .toEqual([{ pid: backend!.pid }]);
        }
        predecessor.kill('SIGKILL');
        expect(await exited).toEqual([null, 'SIGKILL']);
        for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
        const successor = getDatabase();
        const project = vi.fn(
          (sql: postgres.ISql) =>
            sql<{ pid: number }[]>`select pg_backend_pid() as pid`,
        );
        const signal = AbortSignal.timeout(8_000);
        const count = proxy.accepted.mock.calls.length;
        await expect(
          projectPersonVmAdmissionBinding(successor, signal, project),
        ).rejects.toMatchObject({
          code: 'ACCOUNT_PG_READER_PREDECESSOR_ACTIVE',
        });
        expect(project).not.toHaveBeenCalled();
        expect(proxy.accepted.mock.calls.length - count).toBe(1);

        proxy.retireFirstUpstream();
        await vi.waitFor(
          async () => {
            const rows =
              await inspector`select pid from pg_stat_activity where pid = ${backend!.pid}`;
            expect(rows).toHaveLength(0);
          },
          { timeout: 5_000 },
        );
        if (unconfirmed) {
          await expect(
            projectPersonVmAdmissionBinding(successor, signal, project),
          ).rejects.toMatchObject({
            code: 'ACCOUNT_PG_READER_PREDECESSOR_UNCONFIRMED',
          });
          expect(project).not.toHaveBeenCalled();
          return;
        }
        const [current] = await projectPersonVmAdmissionBinding(
          successor,
          signal,
          project,
        );
        expect(current?.pid).toBeGreaterThan(0);
        expect(current?.pid).not.toBe(backend?.pid);
        expect(project).toHaveBeenCalledOnce();
      } finally {
        predecessor.kill('SIGKILL');
        try {
          await closeDatabase();
        } finally {
          await Promise.allSettled([
            exited,
            proxy.close(),
            inspector.end({ timeout: 2 }),
          ]);
          await rm(storage, { recursive: true, force: true });
        }
      }
    },
    20_000,
  );

  it('keeps four implicit admission reads separate from the single read-only account reader', async () => {
    const owner = randomUUID();
    const storage = await mkdtemp(join(tmpdir(), 'account-reader-limit-'));
    vi.stubEnv('DATABASE_URL', fixtureUrl().href);
    vi.stubEnv('ALLRICE_SERVICE_ROLE', 'worker');
    vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_OWNER', owner);
    vi.stubEnv('ALLRICE_ACCOUNT_PG_READER_WORKERS', owner);
    vi.stubEnv('ALLRICE_STORAGE_ROOT', storage);
    const db = getDatabase();
    const tableName = `bench_admission_${randomUUID().replaceAll('-', '')}`;
    const table = db(tableName);
    await db`create table ${table} (id integer primary key)`;
    await db`insert into ${table} values (1)`;
    const locked = deferred();
    const unlock = deferred();
    const holder = db.begin(async (tx) => {
      await tx`select id from ${table} for update`;
      locked.resolve();
      await unlock.promise;
    });
    const signal = new AbortController().signal;
    const binding = (sql: postgres.ISql) => sql`
      select id, pg_backend_pid() as pid, current_setting('transaction_read_only') as mode
      from ${table} where id=1 for share
    `;
    const requests: ReturnType<typeof projectPersonVmAdmissionBinding>[] = [];
    const caller = new AbortController();
    try {
      await locked.promise;
      for (let slot = 0; slot < 4; slot++)
        requests.push(projectPersonVmAdmissionBinding(db, signal, binding));
      const admitted = Promise.all(requests);
      void admitted.catch(() => {});
      await vi.waitFor(
        async () => {
          const [row] =
            await db`select count(*)::integer as waiting from pg_stat_activity
          where application_name like '%-admission-binding'
            and wait_event_type='Lock' and strpos(query, ${tableName})>0`;
          expect(row?.waiting).toBe(4);
        },
        { timeout: 1_500 },
      );
      const unwanted = vi.fn(binding);
      const reason = Error('admission caller cancelled in queue');
      const queued = projectPersonVmAdmissionBinding(
        db,
        caller.signal,
        unwanted,
      );
      const rejection = expect(queued).rejects.toBe(reason);
      caller.abort(reason);
      await rejection;
      expect(unwanted).not.toHaveBeenCalled();

      const accountRead = () =>
        withDedicatedAccountRead(db, signal, async (tx) => {
          const [row] = await tx`select pg_backend_pid() as pid,
          current_setting('transaction_read_only') as mode,
          extract(epoch from current_setting('idle_session_timeout')::interval)::float8 as idle_seconds`;
          return row;
        });
      const account = await accountRead();
      expect(account?.mode).toBe('on');
      expect(account?.idle_seconds).toBeGreaterThan(0);
      expect(account?.idle_seconds).toBeLessThanOrEqual(4);
      expect((await accountRead())?.pid).toBe(account?.pid);
      unlock.resolve();
      const rows = (await admitted).flat();
      expect(rows).toHaveLength(4);
      expect(rows.every((row) => row.mode === 'off' && row.id === 1)).toBe(
        true,
      );
      const used = new Set(rows.map(({ pid }) => pid));
      expect(used.size).toBe(4);
      expect(used.has(account?.pid)).toBe(false);
      const [reused] = await projectPersonVmAdmissionBinding(
        db,
        signal,
        binding,
      );
      expect(used.has(reused?.pid)).toBe(true);
    } finally {
      caller.abort();
      unlock.resolve();
      await Promise.allSettled([holder, ...requests]);
      await db`drop table ${table}`;
      try {
        await closeDatabase();
      } finally {
        await rm(storage, { recursive: true, force: true });
      }
    }
  }, 12_000);
});
