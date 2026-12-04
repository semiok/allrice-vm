import { once } from 'node:events';
import { createConnection, createServer, Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import postgres, { type TransactionSql } from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertRuntimeFixtureDatabase } from '../runtime-fixture-database.ts';
import {
  closeDatabase,
  createDedicatedDatabase,
  getDatabase,
  withDatabaseShortRead,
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
) {
  const first = deferred<string>();
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = createConnection({
      host: url.hostname,
      port: Number(url.port),
    });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    }
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.once('close', () => upstream.destroy());
    upstream.once('close', () => client.destroy());
    upstream.pipe(client);

    let frames = Buffer.alloc(0);
    let startup = true;
    let paused = false;
    client.on('data', (data) => {
      if (paused) return;
      frames = Buffer.concat([frames, data]);
      // Forward authentication and queries until the matching SQL statement.
      for (;;) {
        const header = startup ? 0 : 1;
        if (frames.length < header + 4) return;
        const end = header + frames.readUInt32BE(header);
        if (frames.length < end) return;
        const frame = frames.subarray(0, end);
        frames = frames.subarray(end);
        const kind = startup ? 0 : frame[0];
        startup = false;
        if (kind === 0x51 || kind === 0x50) {
          const start = kind === 0x51 ? 5 : frame.indexOf(0, 5) + 1;
          const statement = frame.toString(
            'utf8',
            start,
            frame.indexOf(0, start),
          );
          if (matches(statement)) {
            paused = true;
            first.resolve(statement);
            return;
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
    statement: first.promise,
    async close() {
      const closed = once(server, 'close');
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

suite('short reads on real PostgreSQL', () => {
  afterEach(async () => {
    try {
      await closeDatabase();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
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
      expect(statement.toLowerCase()).toBe('begin read only');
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

  it('decodes legacy VM integer arrays without a startup discovery query', async () => {
    vi.stubEnv('DATABASE_URL', fixtureUrl().href);
    await expect(
      withDatabaseShortRead(
        new AbortController().signal,
        async (tx) => tx`select array[7201, 7202]::int4[] as gateway_ports`,
      ),
    ).resolves.toEqual([{ gateway_ports: [7201, 7202] }]);
  });

  it('joins a cancelled server-role check after PostgreSQL startup', async () => {
    const url = fixtureUrl();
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

  it('cancels a queued read on a borrowed pool without interrupting its current borrower', async () => {
    const source = postgres(fixtureUrl().href, { max: 1 });
    const cancelled = Error('quit while waiting for the borrowed connection');
    const callback = vi.fn(readOnlyProbe);
    try {
      const held = await source.reserve();
      try {
        const [original] = await held`select pg_backend_pid() as pid`;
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

  it('cancels borrowed transaction setup before any caller query', async () => {
    const proxy = await pauseStatement(fixtureUrl(), (sql) =>
      sql.includes("set_config('statement_timeout'"),
    );
    const source = postgres(proxy.endpoint.href, { max: 1 });
    const caller = new AbortController();
    const cancelled = Error('quit during borrowed transaction setup');
    const callback = vi.fn(readOnlyProbe);
    const read = withDatabaseShortRead(caller.signal, callback, source);
    const outcome = read.catch((error: unknown) => error);
    try {
      await Promise.race([
        proxy.statement,
        outcome.then(() => {
          throw Error('Reader stopped before setting transaction limits');
        }),
      ]);
      caller.abort(cancelled);
      await expect(
        Promise.race([outcome, delay(1_500, 'still waiting', { ref: false })]),
      ).resolves.toBe(cancelled);
      expect(callback).not.toHaveBeenCalled();
    } finally {
      try {
        await source.end({ timeout: 0 });
      } finally {
        await proxy.close();
      }
    }
  }, 12_000);

  it('reuses a retained read port only after the same database is reopened', async () => {
    const url = fixtureUrl();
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
});
