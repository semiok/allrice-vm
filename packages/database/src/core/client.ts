import { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { UuidSchema } from '@allrice/contracts';
import { types as pgTypes } from 'pg';
import postgres from 'postgres';
import {
  createDedicatedPostgresClient,
  createPostgresShortReadPool,
  postgresShortReadEndpointKeys,
  type PersonVmSqlFactory,
  type PostgresReaderStartup,
  type PostgresShortReadOptions,
  type PostgresStartupFence,
} from '@allrice/person-vm';
import {
  createAccountPgReaderCustody,
  createShortReadStartupRecovery,
  type WithRetirementProbe,
} from './account-pg-reader-custody.ts';
import { openPostgresNotifications } from './notification-client.ts';

type Database = ReturnType<PersonVmSqlFactory>;
type OrdinaryPendingQuery = postgres.PendingQuery<postgres.Row[]> & {
  handler: (query: OrdinaryPendingQuery) => void;
  state: unknown;
  cancelled: boolean | null;
  reject(error: unknown): void;
};

type OrdinaryPoolLifetime = {
  pending: Set<(reason: unknown) => void>;
  closed?: Error;
};

const ordinaryReadSignals = new AsyncLocalStorage<readonly AbortSignal[]>();
let ordinaryPoolLifetime: OrdinaryPoolLifetime | undefined;

/** Applies queue cancellation to tagged and unsafe reads in this scope. */
export async function withQueuedDatabaseRead<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
): Promise<T> {
  const scope = new AbortController();
  const signals = [
    ...new Set([
      ...(ordinaryReadSignals.getStore() ?? []),
      signal,
      scope.signal,
    ]),
  ];
  try {
    for (const source of signals) source.throwIfAborted();
    const result = await ordinaryReadSignals.run(signals, read);
    for (const source of signals) source.throwIfAborted();
    return result;
  } finally {
    scope.abort(Error('DATABASE_ORDINARY_READ_SCOPE_CLOSED'));
  }
}

function queueCancellableQuery(
  result: unknown,
  signals: readonly AbortSignal[],
  pool: OrdinaryPoolLifetime,
) {
  if (!(result instanceof Promise)) return result;
  const query = result as OrdinaryPendingQuery;
  // postgres.js 3.4.9 constructs lazy queries. Its handler is the first
  // admission to the pool, and state is set before the query can be written.
  const state = Object.getOwnPropertyDescriptor(query, 'state');
  if (
    typeof query.handler !== 'function' ||
    !state?.configurable ||
    state.value !== null
  )
    throw Error('DATABASE_ORDINARY_QUERY_UNSUPPORTED');
  query.handler = new Proxy(query.handler, {
    apply(handler, receiver, args) {
      query.handler = handler;
      const aborted = signals.find((signal) => signal.aborted);
      if (aborted || pool.closed) {
        query.reject(aborted ? aborted.reason : pool.closed);
        return;
      }
      const cancel = (reason: unknown) => {
        if (query.state !== null) return;
        detach();
        query.reject(reason);
        void query.cancel();
      };
      const listeners = signals.map((signal) =>
        addAbortListener(signal, () => cancel(signal.reason)),
      );
      const detach = () => {
        pool.pending.delete(cancel);
        for (const listener of listeners) listener[Symbol.dispose]();
        listeners.length = 0;
      };
      pool.pending.add(cancel);
      void query.then(detach, detach);
      Object.defineProperty(query, 'state', {
        configurable: true,
        enumerable: true,
        get: () => null,
        set(value: unknown) {
          Object.defineProperty(query, 'state', {
            configurable: true,
            enumerable: true,
            writable: true,
            value,
          });
          detach();
          // Another abort listener can release a connection synchronously.
          // Check the source again before postgres.js constructs the SQL.
          const stopped = signals.find((signal) => signal.aborted);
          if (stopped || pool.closed) {
            query.cancelled = true;
            query.reject(stopped ? stopped.reason : pool.closed);
          }
        },
      });
      return Reflect.apply(handler, receiver, args);
    },
  });
  return query;
}

const unwrappedDatabases = new WeakMap<object, Database>();

function isProcessDatabase(database: ReturnType<typeof postgres>): boolean {
  return (
    client !== undefined &&
    (database === client || unwrappedDatabases.get(database) === client)
  );
}

function queueCancellableDatabase(
  database: Database,
  signals: readonly AbortSignal[],
  pool: OrdinaryPoolLifetime,
): Database {
  const apply = (
    sql: (...args: never[]) => unknown,
    receiver: unknown,
    args: unknown[],
  ) => {
    for (const signal of signals) signal.throwIfAborted();
    if (pool.closed) throw pool.closed;
    return queueCancellableQuery(
      Reflect.apply(sql, receiver, args),
      signals,
      pool,
    );
  };
  const proxy = new Proxy<Database>(database, {
    apply,
    get(sql, property, receiver) {
      if (property === 'unsafe')
        return new Proxy<Database['unsafe']>(sql.unsafe, { apply });
      return Reflect.get(sql, property, receiver);
    },
  });
  unwrappedDatabases.set(proxy, database);
  return proxy;
}

type ShortRead = NonNullable<Database['shortRead']>;
const readerKinds = [
  'shortRead',
  'admission-binding',
  'account-dedicated',
] as const;
type ReaderKind = (typeof readerKinds)[number];
type AccountReader = Exclude<ReaderKind, 'shortRead'>;
type ReaderPool = ReturnType<typeof createPostgresShortReadPool>;
type ReaderPools = { shortRead: ReaderPool } & Partial<
  Record<AccountReader, ReaderPool>
>;
let client: Database | undefined;
let shortReads:
  | {
      binding: ReturnType<typeof shortReadBinding>;
      endpoints: ReadonlySet<string>;
      pools: ReaderPools;
      custody?: ReturnType<typeof createAccountPgReaderCustody>;
    }
  | undefined;
type DiagnosticsDatabaseOwner = {
  url: string;
  sql: ReturnType<typeof postgres>;
  closing?: Promise<void>;
};
let diagnostics: DiagnosticsDatabaseOwner | undefined;
let diagnosticsWriter:
  | {
      drain<T>(
        run: () => Promise<T>,
        retirePool: () => Promise<void>,
      ): Promise<T>;
      ownsDatabase: (url: string) => boolean;
    }
  | undefined;
const closingFixtureDiagnostics = new Set<string>();
let retiredFixtureDiagnosticsUrl: string | undefined;
let closingDatabase: Promise<void> | undefined;
const closeHooks = new Set<() => Promise<void>>();
const injectedReaders = new WeakMap<Database, ReaderPool>();
let unfinishedGeneralStartups: readonly PostgresStartupFence[] = [];
const proofArrayTypes = [
  [pgTypes.builtins.INT4, 1007],
  [pgTypes.builtins.TEXT, 1009],
  [pgTypes.builtins.UUID, 2951],
] as const;

/** All Workers sharing these database credentials use one deployment roster.
 * Unlisted Workers have zero pooled capacity. The deployment owns exclusive
 * custody of each reader owner and drains its predecessor before reassignment. */
export function accountPgReaderBudget(
  owner: string | undefined,
  roster: string | undefined,
): Readonly<Record<AccountReader, number>> {
  if (!owner || !roster)
    return { 'admission-binding': 0, 'account-dedicated': 0 };
  const workers = roster.split(',').map((value) => value.trim().toLowerCase());
  if (
    workers.length > 4 ||
    new Set(workers).size !== workers.length ||
    workers.some((id) => !UuidSchema.safeParse(id).success)
  )
    throw Error('ACCOUNT_PG_READER_ROSTER_INVALID');
  const index = workers.sort().indexOf(owner.toLowerCase());
  if (index < 0) return { 'admission-binding': 0, 'account-dedicated': 0 };
  return {
    'admission-binding':
      Math.floor(4 / workers.length) + Number(index < 4 % workers.length),
    'account-dedicated': Number(index === 0),
  };
}

function serializeProofArray(
  value: unknown,
  serialize: (value: unknown) => unknown,
  undefinedValue: unknown,
): string {
  if (!Array.isArray(value)) return String(value);
  const cells = value.map((cell: unknown) => {
    if (Array.isArray(cell))
      return serializeProofArray(cell, serialize, undefinedValue);
    if (cell === undefined) cell = undefinedValue;
    if (cell === undefined) throw Error('UNDEFINED_VALUE');
    if (cell === null) return 'NULL';
    const escaped = String(serialize(cell)).replace(/[\\"]/g, '\\$&');
    return `"${escaped}"`;
  });
  return `{${cells.join(',')}}`;
}

function withColdRetirementProbe(
  options: Parameters<typeof createDedicatedPostgresClient>[0],
): WithRetirementProbe {
  return async (signal, verify) => {
    signal.throwIfAborted();
    // This observer must work even with all of the reader slots fenced.
    const sql = createDedicatedPostgresClient(options, {
      max: 1,
      lockTimeoutMs: 500,
      statementTimeoutMs: 1_500,
    });
    const close = () => sql.end({ timeout: 0 });
    const abort = addAbortListener(signal, () => void close().catch(() => {}));
    try {
      return await verify(async (active, query) => {
        active.throwIfAborted();
        return query(sql);
      });
    } finally {
      abort[Symbol.dispose]();
      await close();
    }
  };
}

function shortReadStartupRecovery(options: Database['options']) {
  const endpoints = postgresShortReadEndpointKeys(options);
  // Recovery SQL uses its own wire codecs and ignores caller transforms.
  const parsers = Object.fromEntries(
    ([16, 23, 114, 701, 1007] as const).map((oid) => [
      oid,
      pgTypes.getTypeParser(oid as Parameters<typeof pgTypes.getTypeParser>[0]),
    ]),
  );
  return createShortReadStartupRecovery(options, (endpoint) => {
    const index = endpoints.indexOf(endpoint);
    if (index === -1) return;
    const observerOptions = {
      ...options,
      host: [options.host[index]!],
      port: [options.port[index]!],
      fetch_types: false,
      target_session_attrs: undefined,
      parsers,
      serializers: {},
      transform: {
        column: { from: undefined, to: undefined },
        row: { from: undefined, to: undefined },
        value: { from: undefined, to: undefined },
        undefined: undefined,
      },
      onclose: undefined,
      onparameter: undefined,
      onnotify: undefined,
      connection: {
        ...options.connection,
        application_name: 'allrice-short-read-observer',
        idle_session_timeout: 1_500,
        search_path: 'pg_catalog',
      },
    };
    return withColdRetirementProbe(observerOptions);
  });
}

function createShortReadPool(
  source: Database,
  {
    retain = true,
    startupFences,
    purpose,
    max = retain ? 4 : Math.min(4, source.options.max),
    owner,
    readerStartup,
  }: {
    retain?: boolean;
    startupFences?: readonly PostgresStartupFence[];
    purpose?: AccountReader;
    max?: number;
    owner?: string;
    readerStartup?: PostgresReaderStartup;
  } = {},
) {
  const options = source.options;
  const parsers = { ...options.parsers };
  const serializers = { ...options.serializers };
  const arrayTypeMap: Record<number, number> = {};
  // Cold proof connections skip postgres.js catalog discovery. Seed the
  // builtin arrays used by VM ports, model selection and employee proofs.
  for (const [element, array] of proofArrayTypes) {
    arrayTypeMap[element] = array;
    parsers[array] ??= pgTypes.getTypeParser(
      array as Parameters<typeof pgTypes.getTypeParser>[0],
    );
    serializers[array] ??= (value: unknown) =>
      serializeProofArray(
        value,
        serializers[element] ?? String,
        options.transform.undefined,
      );
  }
  return createPostgresShortReadPool(
    {
      ...options,
      parsers,
      serializers,
      ...(owner && {
        connection: {
          ...options.connection,
          application_name: `allrice-${owner.toLowerCase()}`,
        },
      }),
    },
    {
      max,
      retain,
      arrayTypeMap,
      startupFences,
      purpose,
      readerStartup,
      ...(!purpose && shortReadStartupRecovery(options)),
    },
  );
}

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
    sslNegotiation: Reflect.get(database.options, 'sslnegotiation') as unknown,
    target_session_attrs,
    connection: { ...connection },
  };
}

export function getDatabase(): Database {
  return withCurrentQueuedReads(getProcessDatabase());
}

function withCurrentQueuedReads(database: Database): Database {
  const signals = ordinaryReadSignals.getStore();
  if (!signals) return database;
  if (closingDatabase) throw Error('DATABASE_ORDINARY_READS_CLOSED');
  const pool = (ordinaryPoolLifetime ??= { pending: new Set() });
  return queueCancellableDatabase(database, signals, pool);
}

function getProcessDatabase() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }

  if (!client) {
    if (closingDatabase) throw Error('DATABASE_SHORT_READS_CLOSED');
    const worker = process.env.ALLRICE_SERVICE_ROLE === 'worker';
    const owner = worker
      ? process.env.ALLRICE_ACCOUNT_PG_READER_OWNER
      : undefined;
    const roster = process.env.ALLRICE_ACCOUNT_PG_READER_WORKERS;
    const budget = accountPgReaderBudget(owner, roster);
    const database = postgres(databaseUrl, {
      connect_timeout: 5,
      idle_timeout: 20,
      max: worker ? 10 : 5,
      connection: {
        application_name: worker ? 'allrice-worker' : 'allrice-app',
      },
    });
    const binding = shortReadBinding(databaseUrl, database);
    // The driver exposes false for a TCP socket even though path is typed
    // as a string. Keep unrelated TCP endpoint sets independent.
    const endpoints = new Set(postgresShortReadEndpointKeys(database.options));
    const custody =
      owner && roster && budget['admission-binding']
        ? createAccountPgReaderCustody(
            process.env.ALLRICE_STORAGE_ROOT ?? '.local/storage',
            owner.toLowerCase(),
            {
              endpoints: [...endpoints],
              database: binding.name,
              user: binding.user,
              roster: roster
                .split(',')
                .map((id) => id.trim().toLowerCase())
                .sort()
                .join(','),
            },
            withColdRetirementProbe(database.options),
          )
        : undefined;
    const pools: ReaderPools = {
      shortRead: createShortReadPool(database, {
        startupFences: unfinishedGeneralStartups.filter((fence) =>
          endpoints.has(fence.endpoint),
        ),
      }),
    };
    for (const purpose of ['admission-binding', 'account-dedicated'] as const) {
      const slots = budget[purpose];
      if (slots)
        // Named predecessors are accounted for by durable custody.
        pools[purpose] = createShortReadPool(database, {
          purpose,
          max: slots,
          owner,
          readerStartup: custody,
        });
    }
    shortReads = {
      binding,
      endpoints,
      pools,
      custody,
    };
    function currentPool() {
      const current = shortReads;
      // A retained VM store can follow an explicit reopen of the same
      // database. It must never follow a different connection configuration.
      if (
        closingDatabase ||
        !current ||
        (current.binding !== binding &&
          !isDeepStrictEqual(current.binding, binding))
      )
        throw Error('DATABASE_SHORT_READS_CLOSED');
      return current.pools.shortRead;
    }
    const read: ShortRead = async (signal, query, options) =>
      currentPool().read(signal, query, undefined, options);
    const shortRead = Object.assign(read, {
      project: async (signal, query) => currentPool().project(signal, query),
    } satisfies Pick<ShortRead, 'project'>);
    client = Object.assign(database, { shortRead });
  }

  return client;
}

export function databaseShortReadCapacity() {
  const pools = shortReads?.pools;
  return pools
    ? readerKinds.flatMap((kind) => {
        const pool = pools[kind];
        return pool ? [pool.capacity()] : [];
      })
    : [];
}

export async function initializeAccountPgReaders(signal: AbortSignal) {
  getProcessDatabase();
  const readers = shortReads;
  if (readers?.custody) await readers.custody.ready(signal);
}

async function requireAccountPgReader(
  database: Database,
  signal: AbortSignal,
  purpose: AccountReader,
) {
  const current = shortReads;
  const pool = current?.pools[purpose];
  if (
    closingDatabase ||
    !isProcessDatabase(database) ||
    !pool ||
    !current?.custody
  )
    throw Error(
      purpose === 'admission-binding'
        ? 'DATABASE_ADMISSION_BINDING_READER_CLOSED'
        : 'DATABASE_ACCOUNT_DEDICATED_READER_CLOSED',
    );
  await current.custody.ready(signal);
  return pool;
}

export async function projectPersonVmAdmissionBinding<
  Rows extends postgres.Row[],
>(
  database: Database,
  signal: AbortSignal,
  project: (sql: postgres.ISql) => postgres.PendingQuery<Rows>,
) {
  const pool = await requireAccountPgReader(
    database,
    signal,
    'admission-binding',
  );
  return pool.project(signal, project);
}

export async function withDedicatedAccountRead<T>(
  database: Database,
  signal: AbortSignal,
  read: (tx: postgres.TransactionSql, active: AbortSignal) => Promise<T>,
) {
  const pool = await requireAccountPgReader(
    database,
    signal,
    'account-dedicated',
  );
  return pool.read(signal, read);
}

/** A roster member without the dedicated allocation uses the existing
 * ordinary Host snapshot. The static allocation selects the reader. */
export function withAccountHostSnapshot<T>(
  database: Database,
  signal: AbortSignal,
  read: (tx: postgres.TransactionSql, active: AbortSignal) => Promise<T>,
) {
  const pools = shortReads?.pools;
  if (
    !closingDatabase &&
    isProcessDatabase(database) &&
    pools?.['admission-binding'] &&
    !pools['account-dedicated']
  )
    return withDatabaseShortRead(signal, read, database);
  return withDedicatedAccountRead(database, signal, read);
}

/** One short, SQL-only transaction. Use SET LOCAL for transaction settings.
 * Pass an existing writer transaction directly. An injected client without a
 * reader port supplies configuration. */
export async function withDatabaseShortRead<T>(
  signal: AbortSignal,
  read: (tx: postgres.TransactionSql, active: AbortSignal) => Promise<T>,
  database?: Database,
  options?: PostgresShortReadOptions,
): Promise<T> {
  signal.throwIfAborted();
  const source = database ?? getDatabase();
  if (source.shortRead) return source.shortRead(signal, read, options);
  let reader = injectedReaders.get(source);
  if (!reader) {
    // A foreign pool cannot cancel exactly its queued BEGIN or close exactly
    // the stalled socket. Own the read-only connections and join their close.
    reader = createShortReadPool(source, { retain: false });
    injectedReaders.set(source, reader);
  }
  return reader.read(signal, read, undefined, options);
}

/** Owners of injected SQL clients may join their short readers on disposal. */
export function closeInjectedDatabaseShortReads(source: Database) {
  return injectedReaders.get(source)?.close();
}

/** One side-effect-free SELECT with the same deadline and capacity as a read transaction. */
export async function withDatabaseShortReadProjection<
  Rows extends postgres.Row[],
>(
  signal: AbortSignal,
  query: (sql: postgres.ISql) => postgres.PendingQuery<Rows>,
  source = getDatabase(),
) {
  signal.throwIfAborted();
  if (source.shortRead?.project) return source.shortRead.project(signal, query);
  return withDatabaseShortRead(signal, query, source);
}

export function openDatabaseNotifications(
  database: ReturnType<typeof postgres>,
  channels: readonly string[],
  receive: (channel: string, payload: string) => void,
  options: { onListen?(): void } = {},
) {
  if (!isProcessDatabase(database))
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
  const dedicated = createDedicatedPostgresClient(db.options, limits);
  // A client with its own limits must keep those limits on its reads.
  return !limits && db.shortRead
    ? Object.assign(dedicated, { shortRead: db.shortRead })
    : dedicated;
}

export async function pingDatabase() {
  await getDatabase()`select 1 as ready`;
}

/** Bounded diagnostic statements stay off the ordinary business pool. */
export function getDiagnosticsDatabase() {
  if (closingDatabase) throw Error('DATABASE_DIAGNOSTICS_CLOSED');
  const url = process.env.DATABASE_URL;
  if (!url) throw Error('DATABASE_URL is required');
  if (!threadDiagnosticDatabaseBinding() || diagnostics?.closing)
    throw Error('DATABASE_DIAGNOSTICS_CLOSED');
  if (diagnostics && diagnostics.url !== url)
    throw Error('DATABASE_DIAGNOSTICS_BINDING_CHANGED');
  diagnostics ??= {
    url,
    sql: postgres(url, {
      max: 1,
      connect_timeout: 2,
      idle_timeout: 20,
      connection: {
        application_name: 'allrice-diagnostics',
        statement_timeout: 1500,
        lock_timeout: 500,
      },
    }),
  };
  return withCurrentQueuedReads(diagnostics.sql);
}

export function threadDiagnosticDatabaseBinding() {
  const url = process.env.DATABASE_URL;
  if (retiredFixtureDiagnosticsUrl && retiredFixtureDiagnosticsUrl !== url)
    retiredFixtureDiagnosticsUrl = undefined;
  if (
    !url ||
    closingDatabase ||
    closingFixtureDiagnostics.has(url) ||
    retiredFixtureDiagnosticsUrl === url
  )
    return undefined;
  return url;
}

export function registerDiagnosticsWriter(
  writer: NonNullable<typeof diagnosticsWriter>,
) {
  diagnosticsWriter = writer;
}

async function withDiagnosticsWriterDrained<T>(
  run: () => Promise<T>,
  retirePool: () => Promise<void>,
) {
  if (diagnosticsWriter) return diagnosticsWriter.drain(run, retirePool);
  await retirePool();
  return run();
}

function closeDiagnosticsPool(owner = diagnostics) {
  if (!owner) return Promise.resolve();
  return (owner.closing ??= owner.sql
    .end({ timeout: 2 })
    .then(() => {
      if (diagnostics === owner) diagnostics = undefined;
    })
    .finally(() => {
      owner.closing = undefined;
    }));
}

export function closeDiagnosticsDatabase() {
  return withDiagnosticsWriterDrained(
    () => Promise.resolve(),
    closeDiagnosticsPool,
  );
}

export function retireThreadDiagnosticPool(url: string) {
  return diagnostics?.url === url
    ? closeDiagnosticsPool(diagnostics)
    : Promise.resolve();
}

/** Fence the fixture's diagnostics through database and storage disposal. */
export async function withFixtureDiagnosticsDatabaseClosed<T>(
  url: string,
  dispose: (diagnosticsFailure?: unknown) => Promise<T>,
) {
  if (
    diagnostics?.url !== url &&
    process.env.DATABASE_URL !== url &&
    !diagnosticsWriter?.ownsDatabase(url)
  )
    return dispose();
  closingFixtureDiagnostics.add(url);
  try {
    let diagnosticsFailure: unknown;
    const retire = async () => {
      try {
        await retireThreadDiagnosticPool(url);
      } catch (error) {
        diagnosticsFailure = error;
      }
    };
    const cleanup = () => dispose(diagnosticsFailure);
    if (diagnosticsWriter?.ownsDatabase(url))
      return await withDiagnosticsWriterDrained(cleanup, retire);
    await retire();
    return await cleanup();
  } finally {
    if (process.env.DATABASE_URL === url) retiredFixtureDiagnosticsUrl = url;
    closingFixtureDiagnostics.delete(url);
  }
}

let observingVmLock = false;
export async function observePersonVmAdmissionLock(waitingPid: number) {
  // Drop overlapping observations instead of queuing a surge of diagnostics.
  if (observingVmLock) return;
  observingVmLock = true;
  try {
    const [wait] = await getDiagnosticsDatabase()<
      { blocking_pids: number[]; transaction_age_ms: number }[]
    >`select pg_blocking_pids(pid) as blocking_pids,
        (extract(epoch from clock_timestamp() - xact_start) * 1000)::int as transaction_age_ms
      from pg_stat_activity where pid=${waitingPid} and datname=current_database()
        and usename=session_user and state='active' and wait_event_type='Lock'
        and query='select * from person_virtual_machines where person_id=$1 for update'`;
    if (wait)
      return {
        blockingPids: wait.blocking_pids,
        transactionAgeMs: wait.transaction_age_ms,
      };
  } finally {
    observingVmLock = false;
  }
}

export function closeDatabase() {
  if (!closingDatabase) {
    const errors: unknown[] = [];
    closingDatabase = Promise.resolve()
      .then(() =>
        withDiagnosticsWriterDrained(
          () => closeDatabaseOwners(errors),
          async () => {
            try {
              await closeDiagnosticsPool();
            } catch (error) {
              errors.push(error);
            }
          },
        ),
      )
      .finally(() => {
        closingDatabase = undefined;
      });
    if (ordinaryPoolLifetime) {
      const reason = Error('DATABASE_ORDINARY_READS_CLOSED');
      ordinaryPoolLifetime.closed = reason;
      for (const cancel of ordinaryPoolLifetime.pending) cancel(reason);
    }
  }
  return closingDatabase;
}

async function closeDatabaseOwners(errors: unknown[]) {
  const database = client;
  const current = shortReads;
  const readers =
    current &&
    Promise.allSettled(readerKinds.map((kind) => current.pools[kind]?.close()));
  if (database)
    for (const hook of closeHooks) {
      try {
        await hook();
      } catch (error) {
        errors.push(error);
      }
    }
  if (current && readers) {
    const results = await readers;
    let accountReadersRetired = true;
    for (const [index, kind] of readerKinds.entries()) {
      const pool = current.pools[kind];
      if (!pool) continue;
      const result = results[index]!;
      if (result.status === 'rejected') errors.push(result.reason);
      const fences = pool.unfinishedStartupFences();
      if (
        kind !== 'shortRead' &&
        (result.status === 'rejected' || fences.length)
      )
        accountReadersRetired = false;
      if (kind === 'shortRead')
        unfinishedGeneralStartups = [
          ...unfinishedGeneralStartups.filter(
            (fence) => !current.endpoints.has(fence.endpoint),
          ),
          ...fences,
        ];
    }
    if (!accountReadersRetired)
      errors.push(Error('ACCOUNT_PG_READER_STARTUP_UNCONFIRMED'));
    try {
      await current.custody?.close(accountReadersRetired);
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    await database?.end({ timeout: 5 });
    if (client === database) {
      client = undefined;
      ordinaryPoolLifetime = undefined;
      shortReads = undefined;
    }
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Database close failed');
}
