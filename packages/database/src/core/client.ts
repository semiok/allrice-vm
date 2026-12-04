import { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { types as pgTypes } from 'pg';
import postgres from 'postgres';
import type { PersonVmSqlFactory } from '@allrice/person-vm';
import { openPostgresNotifications } from './notification-client.ts';

type Database = ReturnType<PersonVmSqlFactory>;
type ShortRead = NonNullable<Database['shortRead']>;
let client: Database | undefined;
let shortReads:
  | {
      binding: ReturnType<typeof shortReadBinding>;
      pool: ReturnType<typeof createShortReadPool>;
    }
  | undefined;
let diagnostics: ReturnType<typeof postgres> | undefined;
let closingDatabase: Promise<void> | undefined;
const closeHooks = new Set<() => Promise<void>>();
const borrowedReads = new WeakMap<Database, Set<Promise<unknown>>>();
const shortReadLimits = {
  max: 1,
  lockTimeoutMs: 500,
  statementTimeoutMs: 3000,
};
const shortReadTimeoutMs = 5_000;
const shortReadQueueLimit = 32;
const int4ArrayOid = 1007;

export function registerDatabaseCloseHook(hook: () => Promise<void>) {
  closeHooks.add(hook);
  return () => closeHooks.delete(hook);
}

function shortReadBinding(databaseUrl: string, database: Database) {
  const {
    host,
    port,
    path,
    database: name,
    user,
    pass,
    ssl,
    target_session_attrs,
    connection,
  } = database.options;
  // postgres.js can fill omitted connection fields from PG environment values.
  return {
    databaseUrl,
    host: [...host],
    port: [...port],
    path,
    name,
    user,
    pass,
    ssl,
    target_session_attrs,
    connection: { ...connection },
  };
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
    const binding = shortReadBinding(databaseUrl, database);
    shortReads = { binding, pool: createShortReadPool(database) };
    const shortRead: ShortRead = (signal, read) => {
      const current = shortReads;
      // A retained VM store can follow an explicit reopen of the same
      // database. It must never follow a different connection configuration.
      if (
        closingDatabase ||
        !current ||
        (current.binding !== binding &&
          !isDeepStrictEqual(current.binding, binding))
      )
        return Promise.reject(Error('DATABASE_SHORT_READS_CLOSED'));
      return current.pool.read(signal, read);
    };
    client = Object.assign(database, { shortRead });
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
  return withShortReadDeadline([signal], (active) =>
    readFromBorrowedPool(source, active, read),
  );
}

function shortReadPoolBusy() {
  return Object.assign(Error('DATABASE_SHORT_READ_POOL_BUSY'), {
    code: '53300',
  });
}

function withShortReadDeadline<T>(
  signals: AbortSignal[],
  run: (active: AbortSignal) => Promise<T>,
) {
  const deadline = AbortSignal.timeout(shortReadTimeoutMs);
  const active = AbortSignal.any([...signals, deadline]);
  return run(active).catch((error: unknown) => {
    // Long-lived VM observers already retry a transient database timeout.
    // Keep the caller's own abort reason intact.
    if (deadline.aborted && error === deadline.reason)
      throw Object.assign(
        Error('DATABASE_SHORT_READ_DEADLINE', { cause: error }),
        { code: 'CONNECT_TIMEOUT' },
      );
    throw error;
  });
}

async function readFromBorrowedPool<T>(
  source: Database,
  active: AbortSignal,
  read: (tx: postgres.TransactionSql, active: AbortSignal) => Promise<T>,
): Promise<T> {
  active.throwIfAborted();
  let pending = borrowedReads.get(source);
  if (!pending) {
    pending = new Set();
    borrowedReads.set(source, pending);
  }
  if (pending.size >= source.options.max + shortReadQueueLimit)
    throw shortReadPoolBusy();

  let work: Promise<{ value: T }> | undefined;
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(active.reason);
    active.addEventListener('abort', abort, { once: true });
  });
  try {
    const transaction = source.begin('read only', async (tx) => {
      // The borrowed driver has no cancellable BEGIN handle. A late checkout
      // rolls back without entering the caller or closing the shared pool.
      active.throwIfAborted();
      await setShortReadTimeouts(tx);
      active.throwIfAborted();
      work = (async () => ({ value: await read(tx, active) }))();
      return work;
    });
    pending.add(transaction);
    const settled = () => pending.delete(transaction);
    // Detached checkouts count against the bound until the driver joins.
    void transaction.then(settled, settled);
    const result = await Promise.race([transaction, cancelled]);
    active.throwIfAborted();
    return result.value;
  } finally {
    active.removeEventListener('abort', abort);
    await work?.catch(() => {});
  }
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

class ShortReadTargetMismatch extends Error {
  readonly code = '08001';
  constructor() {
    super('DATABASE_SHORT_READ_TARGET_MISMATCH');
  }
}

function openShortReadConnection(
  options: Database['options'],
  slot: { nextHost: number; dials: number },
) {
  const { host, port, path, ssl, target_session_attrs: target } = options;
  const multiHost = !path && port.length > 1;
  const dialTimeoutMs = Math.max(
    1,
    Math.floor(shortReadTimeoutMs / port.length),
  );
  let socket: ShortReadSocket | undefined;
  let verifiedSocket: ShortReadSocket | undefined;
  const lifetime = new AbortController();
  const readerOptions = {
    ...options,
    // This socket factory owns endpoint rotation. A second host in the
    // driver's configuration would suppress a final socket factory error.
    host: [host[slot.nextHost]!],
    port: [port[slot.nextHost]!],
    // Authority reads use scalars and JSON. postgres.js does not join its
    // internal array and server-role discovery when a cold reader is closed.
    fetch_types: false,
    parsers: {
      ...options.parsers,
      // Retained VM rows can still expose gateway_ports as int4[].
      [int4ArrayOid]:
        options.parsers[int4ArrayOid] ?? pgTypes.getTypeParser(int4ArrayOid),
    },
    target_session_attrs: undefined,
    socket: async () => {
      // Fast refusals get one additional attempt per configured TCP endpoint.
      for (let remaining = multiHost ? 2 * port.length : 1; ; remaining--) {
        await socket?.whenClosed;
        lifetime.signal.throwIfAborted();
        const hostname = host[slot.nextHost]!;
        const serverPort = port[slot.nextHost]!;
        // Keep the next endpoint even when this checkout retires the client.
        slot.nextHost = (slot.nextHost + 1) % port.length;
        slot.dials++;
        const raw = new ShortReadSocket();
        if (!path)
          Object.assign(raw, { host: hostname, port: serverPort, ssl });
        socket = raw;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await new Promise<void>((resolve, reject) => {
            raw.once('connect', resolve);
            raw.once('error', reject);
            void raw.whenClosed.then(() =>
              reject(Error('DATABASE_SHORT_READ_SOCKET_CLOSED')),
            );
            if (multiHost)
              timer = setTimeout(
                () => reject(Error('DATABASE_SHORT_READ_DIAL_TIMEOUT')),
                dialTimeoutMs,
              ).unref();
            raw.connect(path ? { path } : { host: hostname, port: serverPort });
          });
          lifetime.signal.throwIfAborted();
          return raw;
        } catch (error) {
          raw.destroy();
          if (remaining === 1) throw error;
          await delay(remaining <= port.length ? 100 : 25, undefined, {
            signal: lifetime.signal,
            ref: false,
          });
        } finally {
          clearTimeout(timer);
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
    async assertTarget(
      tx: postgres.TransactionSql,
      active: AbortSignal,
      allowPrimary: boolean,
    ) {
      const current = socket;
      if (!target) return;
      if (!current) throw new ShortReadTargetMismatch();
      if (verifiedSocket === current) return;
      const [state] = await tx<{ standby: boolean; read_only: string }[]>`
        select pg_catalog.pg_is_in_recovery() as standby,
          pg_catalog.current_setting('default_transaction_read_only') as read_only
      `;
      active.throwIfAborted();
      if (!state || current !== socket) throw new ShortReadTargetMismatch();
      // This transaction is explicitly read-only. The session default and
      // recovery mode determine what an unrestricted transaction allows.
      const standby = state.standby;
      const readOnly = standby || state.read_only === 'on';
      const admitted = {
        'read-write': !readOnly,
        'read-only': readOnly,
        primary: !standby,
        standby,
        'prefer-standby': standby || allowPrimary,
      };
      if (!admitted[target]) throw new ShortReadTargetMismatch();
      verifiedSocket = current;
    },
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
    nextHost: number;
    dials: number;
    connection?: ReturnType<typeof openShortReadConnection>;
    ending?: Promise<void>;
  };
  const slots: Slot[] = Array.from({ length: 4 }, () => ({
    nextHost: 0,
    dials: 0,
  }));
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
    if (waiting.size >= shortReadQueueLimit) throw shortReadPoolBusy();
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
      const attempts = options.path ? 1 : options.port.length;
      const initialDials = slot.dials;
      for (let attempt = 1; ; attempt++) {
        try {
          return await readAtSlot(
            slot,
            active,
            read,
            // Failed dials also exhaust the preference for a standby.
            () => attempt === attempts || slot.dials - initialDials >= attempts,
          );
        } catch (error) {
          if (
            !(error instanceof ShortReadTargetMismatch) ||
            attempt === attempts
          )
            throw error;
          await retire(slot);
          slot.connection = undefined;
          slot.ending = undefined;
        }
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

  async function readAtSlot<T>(
    slot: Slot,
    active: AbortSignal,
    read: (tx: postgres.TransactionSql, active: AbortSignal) => Promise<T>,
    allowPrimary: () => boolean,
  ) {
    active.throwIfAborted();
    const connection = (slot.connection ??= openShortReadConnection(
      options,
      slot,
    ));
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
      const transaction = connection.sql.begin('read only', (tx) => {
        active.throwIfAborted();
        work = (async () => {
          await connection.assertTarget(tx, active, allowPrimary());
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
      // queue. A role mismatch must also retire the physical endpoint.
      if (!work || error instanceof ShortReadTargetMismatch) retire(slot);
      active.throwIfAborted();
      throw error;
    } finally {
      active.removeEventListener('abort', abort);
      // Join any callback that outlives the driver's connection rejection.
      await work?.catch(() => {});
    }
  }

  const read: ShortRead = (signal, read) => {
    if (closingDatabase)
      return Promise.reject(Error('DATABASE_SHORT_READS_CLOSED'));
    const task = withShortReadDeadline([signal, stopped.signal], (active) =>
      run(active, read),
    );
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
  const readers = shortReads?.pool.close();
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
