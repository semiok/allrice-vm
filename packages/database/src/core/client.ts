import { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import postgres from 'postgres';
import type { PersonVmSqlFactory } from '@allrice/person-vm';
import { openPostgresNotifications } from './notification-client.ts';

type Database = ReturnType<PersonVmSqlFactory>;
type ShortRead = NonNullable<Database['shortRead']>;
let client: Database | undefined;
let shortReads: ReturnType<typeof createShortReadPool> | undefined;
let diagnostics: ReturnType<typeof postgres> | undefined;
let closingDatabase: Promise<void> | undefined;
const closeHooks = new Set<() => Promise<void>>();
const shortReadLimits = {
  max: 1,
  lockTimeoutMs: 500,
  statementTimeoutMs: 3000,
};

export function registerDatabaseCloseHook(hook: () => Promise<void>) {
  closeHooks.add(hook);
  return () => closeHooks.delete(hook);
}

export function getDatabase() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }

  if (!client) {
    if (closingDatabase) throw Error('DATABASE_SHORT_READS_CLOSED');
    const worker = process.env.ALLRICE_SERVICE_ROLE === 'worker';
    const database = postgres(databaseUrl, {
      connect_timeout: 5,
      idle_timeout: 20,
      max: worker ? 10 : 5,
      connection: {
        application_name: worker ? 'allrice-worker' : 'allrice-app',
      },
    });
    shortReads = createShortReadPool(database);
    client = Object.assign(database, { shortRead: shortReads.read });
  }

  return client;
}

/** One short, SQL-only transaction. Pass the existing tx directly when the
 * caller owns a writer fence. Explicitly injected SQL clients own their pool. */
export async function withDatabaseShortRead<T>(
  signal: AbortSignal,
  read: (tx: postgres.TransactionSql, active: AbortSignal) => Promise<T>,
  database?: Database,
): Promise<T> {
  signal.throwIfAborted();
  const source = database ?? getDatabase();
  if (source.shortRead) return source.shortRead(signal, read);
  let work: Promise<{ value: T }> | undefined;
  let result: { value: T };
  try {
    result = await source.begin('read only', (tx) => {
      work = (async () => {
        signal.throwIfAborted();
        await setShortReadTimeouts(tx);
        signal.throwIfAborted();
        return { value: await read(tx, signal) };
      })();
      return work;
    });
  } finally {
    await work?.catch(() => {});
  }
  signal.throwIfAborted();
  return result.value;
}

function setShortReadTimeouts(tx: postgres.TransactionSql) {
  return tx`select set_config('statement_timeout', ${String(shortReadLimits.statementTimeoutMs)}, true),
    set_config('lock_timeout', ${String(shortReadLimits.lockTimeoutMs)}, true)`;
}

class ShortReadSocket extends Socket {
  private markClosed!: () => void;
  readonly whenClosed = new Promise<void>((resolve) => {
    this.markClosed = resolve;
  });

  override emit(event: string | symbol, ...args: unknown[]) {
    // postgres.js removes the raw socket's listeners when it wraps TLS.
    // Observe the raw TCP close for both plaintext and TLS.
    if (event === 'close') this.markClosed();
    return super.emit(event, ...args);
  }
}

function openShortReadConnection(options: Database['options']) {
  const { host, port, path, ssl } = options;
  let socket: ShortReadSocket | undefined;
  const lifetime = new AbortController();
  let nextHost = 0;
  const readerOptions = {
    ...options,
    socket: async () => {
      // The public socket factory is responsible for TCP setup. The driver
      // still negotiates TLS, authenticates and checks target_session_attrs.
      for (;;) {
        await socket?.whenClosed;
        lifetime.signal.throwIfAborted();
        const hostname = host[nextHost]!;
        const serverPort = port[nextHost]!;
        nextHost = (nextHost + 1) % port.length;
        const raw = new ShortReadSocket();
        if (!path)
          Object.assign(raw, { host: hostname, port: serverPort, ssl });
        socket = raw;
        try {
          await new Promise<void>((resolve, reject) => {
            raw.once('connect', resolve);
            raw.once('error', reject);
            void raw.whenClosed.then(() =>
              reject(Error('DATABASE_SHORT_READ_SOCKET_CLOSED')),
            );
            raw.connect(path ? { path } : { host: hostname, port: serverPort });
          });
          lifetime.signal.throwIfAborted();
          return raw;
        } catch (error) {
          raw.destroy();
          if (path || port.length === 1) throw error;
          // As with the normal multi-host driver, try another endpoint while
          // this checkout is live. Its deadline retires the socket factory.
          await delay(25, undefined, { signal: lifetime.signal, ref: false });
        }
      }
    },
  };
  const sql = createDedicatedDatabase(
    { options: readerOptions },
    shortReadLimits,
  );
  return {
    sql,
    async close() {
      lifetime.abort(Error('DATABASE_SHORT_READS_CLOSED'));
      const end = sql.end({ timeout: 0 });
      if (socket && !socket.destroyed) {
        // A silent peer can keep a half-open connection alive after end().
        if (!path && !socket.pending) socket.resetAndDestroy();
        else socket.destroy();
      }
      await Promise.all([end, socket?.whenClosed]);
    },
  };
}

function createShortReadPool(source: ReturnType<typeof postgres>) {
  type Slot = {
    connection?: ReturnType<typeof openShortReadConnection>;
    ending?: Promise<void>;
  };
  const slots: Slot[] = [{}, {}, {}, {}];
  const idle = [...slots];
  const waiting = new Set<(slot: Slot) => void>();
  const pending = new Set<Promise<unknown>>();
  const stopped = new AbortController();
  let closing: Promise<void> | undefined;
  const options = {
    ...source.options,
    connection: {
      ...source.options.connection,
      application_name: `${source.options.connection.application_name}-short-read`,
    },
  };

  async function acquire(signal: AbortSignal): Promise<Slot> {
    signal.throwIfAborted();
    const slot = idle.pop();
    if (slot) return slot;
    if (waiting.size >= 32)
      throw Object.assign(Error('DATABASE_SHORT_READ_POOL_BUSY'), {
        code: '53300',
      });
    return new Promise((resolve, reject) => {
      const abort = () => {
        waiting.delete(assign);
        reject(signal.reason);
      };
      const assign = (slot: Slot) => {
        signal.removeEventListener('abort', abort);
        resolve(slot);
      };
      waiting.add(assign);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  function release(slot: Slot) {
    const next = waiting.values().next().value;
    if (next) {
      waiting.delete(next);
      next(slot);
    } else idle.push(slot);
  }

  function retire(slot: Slot) {
    if (!slot.connection) return;
    slot.ending ??= slot.connection.close();
    void slot.ending.catch(() => {});
    return slot.ending;
  }

  async function run<T>(
    active: AbortSignal,
    read: (tx: postgres.TransactionSql, active: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const slot = await acquire(active);
    try {
      active.throwIfAborted();
      const { sql } = (slot.connection ??= openShortReadConnection(options));
      let work: Promise<{ value: T }> | undefined;
      let abort!: () => void;
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => {
          retire(slot);
          reject(active.reason);
        };
        active.addEventListener('abort', abort, { once: true });
      });
      try {
        const transaction = sql.begin('read only', (tx) => {
          active.throwIfAborted();
          work = (async () => {
            await setShortReadTimeouts(tx);
            active.throwIfAborted();
            return { value: await read(tx, active) };
          })();
          return work;
        });
        const result = await Promise.race([transaction, cancelled]);
        active.throwIfAborted();
        return result.value;
      } catch (error) {
        // A rejected socket factory can leave the driver in its connecting
        // queue without a socket close notification. Retire that client
        // instead of letting another checkout queue against it.
        if (!work) retire(slot);
        active.throwIfAborted();
        throw error;
      } finally {
        active.removeEventListener('abort', abort);
        // The driver may reject begin() on disconnect before its callback
        // settles. Join that callback before another read can own the slot.
        await work?.catch(() => {});
      }
    } finally {
      if (slot.ending) {
        void slot.ending.then(
          () => {
            slot.connection = undefined;
            slot.ending = undefined;
            release(slot);
          },
          () => {}, // A slot with unconfirmed retirement stays unavailable.
        );
      } else release(slot);
    }
  }

  const read: ShortRead = (signal, read) => {
    if (closingDatabase)
      return Promise.reject(Error('DATABASE_SHORT_READS_CLOSED'));
    const deadline = AbortSignal.timeout(5000);
    const active = AbortSignal.any([signal, stopped.signal, deadline]);
    const task = run(active, read).catch((error: unknown) => {
      // Long-lived VM observers already retry a transient database timeout.
      // Keep the caller's own abort reason intact.
      if (deadline.aborted && error === deadline.reason)
        throw Object.assign(
          Error('DATABASE_SHORT_READ_DEADLINE', { cause: error }),
          { code: 'CONNECT_TIMEOUT' },
        );
      throw error;
    });
    pending.add(task);
    const settled = () => pending.delete(task);
    void task.then(settled, settled);
    return task;
  };
  return {
    read,
    close() {
      stopped.abort(new Error('DATABASE_SHORT_READS_CLOSED'));
      return (closing ??= Promise.allSettled([...pending]).then(async () => {
        await Promise.all(slots.map(retire));
      }));
    },
  };
}

export function openDatabaseNotifications(
  database: ReturnType<typeof postgres>,
  channels: readonly string[],
  receive: (channel: string, payload: string) => void,
  options: { onListen?(): void } = {},
) {
  if (database !== client)
    throw Error('Notification connection must use the process database');
  const parsed = database.options;
  const { host, port, ssl, target_session_attrs, keep_alive, connection } =
    parsed;
  const password: unknown = Reflect.get(parsed, 'pass');
  if (
    host.length !== 1 ||
    !host[0] ||
    !port[0] ||
    ssl ||
    target_session_attrs ||
    (!connection.options && process.env.PGOPTIONS) ||
    process.env.PGREPLICATION ||
    typeof password !== 'string' ||
    Object.keys(connection).some(
      (key) => key !== 'application_name' && key !== 'options',
    )
  ) {
    // Keep the existing process pool as the physical owner for specialized
    // connection settings. This close only fences the subscription callback.
    let closed = false;
    const ready = (async () => {
      for (const channel of channels) {
        if (closed) return;
        await database.listen(
          channel,
          (payload) => {
            if (!closed) receive(channel, payload);
          },
          () => {
            if (!closed) options.onListen?.();
          },
        );
      }
    })();
    return {
      ready,
      close() {
        closed = true;
        return Promise.resolve();
      },
    };
  }
  return openPostgresNotifications(
    {
      host: host[0],
      port: port[0],
      database: parsed.database,
      user: parsed.user,
      password: () => password,
      ssl: false,
      sslnegotiation: 'postgres',
      options: connection.options ? String(connection.options) : undefined,
      application_name: connection.application_name,
      keepAlive: Boolean(keep_alive),
      keepAliveInitialDelayMillis: (keep_alive ?? 0) * 1000,
    },
    channels,
    receive,
    options.onListen,
  );
}

/** A caller-owned client from the trusted client's entire public configuration.
 * No connection/pool handle is borrowed. The runtime accepts ParsedOptions'
 * host/port arrays; its constructor declaration narrows those input fields. */
export function createDedicatedDatabase(
  db: Pick<Database, 'options' | 'shortRead'>,
  limits?: { max: number; lockTimeoutMs: number; statementTimeoutMs: number },
): Database {
  const shared: unknown = Reflect.get(db.options, 'shared');
  if (
    !shared ||
    typeof shared !== 'object' ||
    !('typeArrayMap' in shared) ||
    !shared.typeArrayMap ||
    typeof shared.typeArrayMap !== 'object'
  )
    throw new Error('unsupported_postgres_options');
  const dedicated = postgres({
    ...db.options,
    max: limits?.max ?? 1,
    ...(limits && {
      connection: {
        ...db.options.connection,
        lock_timeout: limits.lockTimeoutMs,
        statement_timeout: limits.statementTimeoutMs,
      },
    }),
    // A caller-owned lease can span non-SQL work until its owner calls end().
    idle_timeout: 0,
    shared: { retries: 0, typeArrayMap: { ...shared.typeArrayMap } },
    parameters: {},
    parsers: { ...db.options.parsers },
    serializers: { ...db.options.serializers },
  } as unknown as NonNullable<Parameters<typeof postgres>[1]>);
  // The dedicated client remains unopened and independently owned. Only
  // the process database's distinct reader port travels to the VM store.
  return db.shortRead
    ? Object.assign(dedicated, { shortRead: db.shortRead })
    : dedicated;
}

export async function pingDatabase() {
  await getDatabase()`select 1 as ready`;
}

/** One bounded connection keeps lock diagnostics available when the business
 * pool is occupied. It never executes tenant queries or long transactions. */
export function getDiagnosticsDatabase() {
  if (closingDatabase) throw Error('DATABASE_DIAGNOSTICS_CLOSED');
  if (!process.env.DATABASE_URL) throw Error('DATABASE_URL is required');
  diagnostics ??= postgres(process.env.DATABASE_URL, {
    max: 1,
    connect_timeout: 2,
    idle_timeout: 20,
    connection: {
      application_name: 'allrice-diagnostics',
      statement_timeout: 1500,
      lock_timeout: 500,
    },
  });
  return diagnostics;
}

export function closeDatabase() {
  return (closingDatabase ??= Promise.resolve()
    .then(closeDatabaseOwners)
    .finally(() => {
      closingDatabase = undefined;
    }));
}

async function closeDatabaseOwners() {
  const database = client;
  const readers = shortReads?.close();
  void readers?.catch(() => {});
  const errors: unknown[] = [];
  try {
    await diagnostics?.end({ timeout: 2 });
    diagnostics = undefined;
  } catch (error) {
    errors.push(error);
  }
  if (database)
    for (const hook of closeHooks) {
      try {
        await hook();
      } catch (error) {
        errors.push(error);
      }
    }
  try {
    await readers;
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Database close failed');
  await database?.end({ timeout: 5 });
  if (client === database) {
    client = undefined;
    shortReads = undefined;
  }
}
