import { randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { TLSSocket } from 'node:tls';
import postgres from 'postgres';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
} from './linked-abort-signal.ts';

type Read<T> = (tx: postgres.TransactionSql, active: AbortSignal) => Promise<T>;
type ReadOperation<T> =
  | { read: Read<T>; options?: PostgresShortReadOptions }
  | { project: (sql: postgres.ISql) => PromiseLike<T> };
export type PostgresShortReadOptions =
  | { repeatableRead?: true; publication?: never }
  | { publication: true; repeatableRead?: never };
export type PostgresStartupFence = Readonly<{
  endpoint: string;
  clientPort?: number;
  applicationName?: string;
  dialedAt: number;
}>;
export type PostgresReaderStartup = {
  opening(): (witness?: string, retired?: true) => void;
  server(sql: postgres.Sql): Promise<string>;
  preserve?(confirmed: string): void;
  recover?(
    fence: PostgresStartupFence,
    confirmed?: string,
    signal?: AbortSignal,
  ): Promise<boolean>;
};
export const postgresStartupObservationTimeoutMs = 3_000;

type ClientOptions = postgres.Sql['options'];
type EndpointOptions = Pick<ClientOptions, 'host' | 'port' | 'path'>;
type ClientHook = 'onclose' | 'onparameter';
type DedicatedOptions = Omit<ClientOptions, ClientHook> &
  Partial<Pick<ClientOptions, ClientHook>>;
type ClientLimits = {
  max: number;
  lockTimeoutMs: number;
  statementTimeoutMs: number;
};

// Keep the Simple Query limits statically visible to the GET row-lock audit.
const lockTimeout = '500';
const statementTimeout = '3000';
const transactionTimeout = '4000';
const idleTransactionTimeout = '800';
const idleSessionTimeout = '4000';
const rejectedEndpointIdleTimeout = '200';
const shortReadTimeoutMs = 5_000;
const transactionTimeoutMs = Number(transactionTimeout);
const idleTransactionTimeoutMs = Number(idleTransactionTimeout);
const idleSessionTimeoutMs = Number(idleSessionTimeout);
const rejectedEndpointIdleTimeoutMs = Number(rejectedEndpointIdleTimeout);
const serverCloseMarginMs = 100;
// An idle timeout can fire before PostgreSQL removes the idle backend from
// pg_stat_activity.
const idleBackendExitMarginMs = 250;
const retainedProofIdleMs = 3_500;
const projectionReceiptGraceMs = Number(lockTimeout) + serverCloseMarginMs;
const admissionReceiptGraceMs = 750;
const shortReadQueueLimit = 32;
const startupRecoveryIntervalMs = 4_000;
const postgresTextOid = 25;

function idleTimeoutFromStartupOptions(options: string) {
  // PostgreSQL startup options split on unescaped whitespace. Pass all
  // options through unchanged and read only the GUC that needs a bound.
  const args = options
    .match(/(?:\\[\s\S]|[^\\ \t\r\n\f\v])+/g)
    ?.map((word) => word.replace(/\\([\s\S])/g, '$1'));
  let idleTimeout: string | undefined;
  if (!args) return idleTimeout;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const setting =
      arg === '-c'
        ? args[++index]
        : arg.startsWith('-c') || arg.startsWith('--')
          ? arg.slice(2)
          : undefined;
    if (!setting) continue;
    const equal = setting.indexOf('=');
    if (
      equal !== -1 &&
      setting.slice(0, equal).replaceAll('-', '_').toLowerCase() ===
        'idle_session_timeout'
    )
      idleTimeout = setting.slice(equal + 1);
  }
  return idleTimeout;
}

function nearestEven(value: number) {
  const lower = Math.floor(value);
  return value - lower === 0.5 && lower % 2 === 0 ? lower : Math.round(value);
}

function startupTimeoutMagnitude(value: string) {
  const hexFloat = value.match(/^0x([\da-f]+)\.([\da-f]*)(?:p([+-]?\d+))?$/i);
  if (hexFloat) {
    const whole = hexFloat[1]!;
    const digits = whole + hexFloat[2]!;
    const significant = digits.replace(/^0+/, '');
    if (significant === '') return 0;
    // Remove leading zeros before applying the exponent. The separate
    // significand and exponent can overflow even when the value fits.
    // Fifteen hex digits retain at least 57 significant bits even when
    // the first digit is 1. Keep the rounding bit and any nonzero tail.
    const prefix = significant.slice(0, 15);
    const precision = /[1-9a-f]/i.test(significant.slice(15))
      ? prefix + '1'
      : prefix;
    const leading = digits.length - significant.length;
    const exponent =
      Number(hexFloat[3] ?? 0) +
      4 * (whole.length - leading - precision.length);
    return Number(BigInt(`0x${precision}`)) * 2 ** exponent;
  }
  return /^0[0-7]+$/.test(value) ? Number.parseInt(value, 8) : Number(value);
}

function boundedStartupTimeout(value: string, maximum: number) {
  const parts = value
    .trim()
    .match(
      /^([+-]?)(0[xX][0-9a-fA-F]+(?:\.[0-9a-fA-F]*(?:[pP][+-]?\d+)?)?|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(us|ms|s|min|h|d)?$/,
    );
  if (!parts) return maximum;
  const [, sign, amount, unit] = parts;
  const milliseconds = {
    d: 86_400_000,
    h: 3_600_000,
    min: 60_000,
    s: 1000,
    ms: 1,
    us: 0.001,
  };
  const unitMs = milliseconds[(unit ?? 'ms') as keyof typeof milliseconds];
  // PostgreSQL first rounds fractional values to the next smaller unit.
  const nextUnitMs =
    unit && Object.values(milliseconds).find((scale) => scale < unitMs);
  const scaled =
    (sign === '-' ? -1 : 1) * startupTimeoutMagnitude(amount!) * unitMs;
  const ms = nearestEven(
    nextUnitMs ? nearestEven(scaled / nextUnitMs) * nextUnitMs : scaled,
  );
  return Number.isInteger(ms) && ms > 0 && ms <= maximum ? ms : maximum;
}

function dedicatedStartupSettings(source: ClientOptions['connection']) {
  const settings = { ...source };
  let explicit = idleTimeoutFromStartupOptions(String(source.options ?? ''));
  for (const name of Object.keys(settings)) {
    if (name.toLowerCase() !== 'idle_session_timeout') continue;
    // Startup GUC names are case insensitive. The driver omits falsey values.
    const value = settings[name];
    if (value) explicit = String(value);
    delete settings[name];
  }
  // A dedicated connection has no reusable slot to fence after a lost
  // startup. Bound it in the startup packet, then apply any stricter
  // database/login-role setting before opening the read transaction.
  return {
    ...settings,
    idle_session_timeout: boundedStartupTimeout(
      explicit ?? '0',
      idleSessionTimeoutMs,
    ),
  };
}

function endpointStartupBudget(endpoints: number) {
  return Math.max(1, Math.floor((shortReadTimeoutMs - 250) / (endpoints + 1)));
}

export function postgresShortReadEndpointKeys(options: EndpointOptions) {
  if (options.path) return [options.path];
  return options.host.map((host, index) =>
    JSON.stringify([host.toLowerCase(), options.port[index]]),
  );
}

// postgres.js accepts its parsed options as input at runtime. The public
// constructor type narrows the host/port fields to their unparsed forms.
export function createDedicatedPostgresClient(
  options: DedicatedOptions,
  limits?: ClientLimits,
  arrayTypeMap?: Readonly<Record<number, number>>,
) {
  const shared: unknown = Reflect.get(options, 'shared');
  if (
    !shared ||
    typeof shared !== 'object' ||
    !('typeArrayMap' in shared) ||
    !shared.typeArrayMap ||
    typeof shared.typeArrayMap !== 'object'
  )
    throw new Error('unsupported_postgres_options');
  return postgres({
    ...options,
    max: limits?.max ?? 1,
    ...(limits && {
      connection: {
        ...options.connection,
        lock_timeout: limits.lockTimeoutMs,
        statement_timeout: limits.statementTimeoutMs,
      },
    }),
    // A caller-owned lease can span non-SQL work until its owner calls end().
    idle_timeout: 0,
    shared: {
      retries: 0,
      typeArrayMap: { ...arrayTypeMap, ...shared.typeArrayMap },
    },
    parameters: {},
    parsers: { ...options.parsers },
    serializers: { ...options.serializers },
  } as unknown as NonNullable<Parameters<typeof postgres>[1]>);
}

function shortReadPoolBusy() {
  return Object.assign(Error('DATABASE_SHORT_READ_POOL_BUSY'), {
    code: '53300',
  });
}

export function postgresShortReadErrorCode(error: unknown) {
  if (!(error instanceof Error)) return;
  const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
  switch (code) {
    case 'DATABASE_SHORT_READ_WAIT_TIMEOUT':
    case 'DATABASE_SHORT_READ_DEADLINE':
    case 'DATABASE_SHORT_READ_STARTUP_TIMEOUT':
    case 'DATABASE_SHORT_READ_CAPACITY_UNAVAILABLE':
      return code as string;
    case '53300':
      if (error.message === 'DATABASE_SHORT_READ_POOL_BUSY')
        return error.message;
  }
}

function withShortReadDeadline<T>(
  signals: AbortSignal[],
  run: (active: AbortSignal) => Promise<T>,
  deadlineCode = () => 'DATABASE_SHORT_READ_DEADLINE',
) {
  const timeout = new DOMException(
    'The operation was aborted due to timeout',
    'TimeoutError',
  );
  return withLinkedAbortSignal(
    signals,
    async (active) => {
      try {
        return await run(active);
      } catch (error) {
        if (error === timeout) {
          const code = deadlineCode();
          throw Object.assign(Error(code, { cause: error }), { code });
        }
        throw error;
      }
    },
    { timeoutMs: shortReadTimeoutMs, timeoutReason: timeout },
  );
}

async function joinDialWhileActive(ending: Promise<void>, active: AbortSignal) {
  active.throwIfAborted();
  let cancel!: () => void;
  const abort = new Promise<never>((_, reject) => {
    cancel = () => reject(active.reason);
    active.addEventListener('abort', cancel, { once: true });
  });
  try {
    await Promise.race([ending, abort]);
  } finally {
    active.removeEventListener('abort', cancel);
  }
}

async function dedicatedIdleLimit(sql: postgres.Sql) {
  const [inherited] = await sql`
    select pg_catalog.split_part(entry, '=', 2)
    from pg_catalog.pg_db_role_setting
    cross join lateral pg_catalog.unnest(setconfig) as config(entry)
    where pg_catalog.split_part(entry, '=', 1) = 'idle_session_timeout'
      and setrole in (0, (select oid from pg_catalog.pg_roles where rolname = session_user))
      and setdatabase in (0, (select oid from pg_catalog.pg_database where datname = pg_catalog.current_database()))
    order by setrole desc, setdatabase desc
    limit 1
  `
    .simple()
    .raw();
  return boundedStartupTimeout(
    inherited?.[0]?.toString() ?? '0',
    idleSessionTimeoutMs,
  );
}

async function applyDedicatedIdleLimit(sql: postgres.Sql, timeoutMs: number) {
  // This dedicated client owns a copy of the codecs. Bind the internal
  // setting as plain text and restore the caller's codec before reading.
  const serializers = sql.options.serializers;
  const serializeText = serializers[postgresTextOid];
  delete serializers[postgresTextOid];
  try {
    await sql`
      select pg_catalog.set_config(
        'idle_session_timeout', ${sql.typed(String(timeoutMs), postgresTextOid)}, false
      )
    `.raw();
  } finally {
    if (serializeText) serializers[postgresTextOid] = serializeText;
  }
}

async function capReadTimeouts(sql: postgres.Sql) {
  // PostgreSQL resolves connection options and role defaults before this query.
  // pg_settings reports these timeouts in milliseconds, with zero disabled.
  // Send one Simple Query message. With extended Parse/Describe/Flush,
  // PostgreSQL could enter an implicit transaction before Bind/Execute.
  const settings = await sql
    .unsafe(
      `
    with capped as materialized (
      select settings.name,
        least(coalesce(nullif(settings.setting::integer, 0), limits.ms), limits.ms) as ms
      from pg_catalog.pg_show_all_settings() as settings
      join (values
        ('lock_timeout', ${lockTimeout}::integer),
        ('statement_timeout', ${statementTimeout}::integer),
        ('transaction_timeout', ${transactionTimeout}::integer),
        ('idle_in_transaction_session_timeout', ${idleTransactionTimeout}::integer),
        ('idle_session_timeout', ${idleSessionTimeout}::integer),
        ('client_connection_check_interval', 100)
      ) as limits(name, ms) on limits.name = settings.name
    ), lifetime as (
      select ms from capped where name = 'transaction_timeout' and ms > 1
    )
    select capped.name, pg_catalog.set_config(
      capped.name,
      (case when capped.name = 'idle_in_transaction_session_timeout'
        then least(capped.ms, lifetime.ms - 1)
        else capped.ms end)::text,
      false
    )
    from capped cross join lifetime
  `,
    )
    .simple()
    .raw();
  // PostgreSQL suppresses the idle-in-transaction timer at or above the
  // transaction lifetime, even when a statement has aborted the transaction.
  if (settings.length !== 6)
    throw Error('DATABASE_SHORT_READ_TIMEOUTS_UNAVAILABLE');
  return boundedStartupTimeout(
    settings
      .find(([name]) => name!.toString() === 'idle_session_timeout')![1]!
      .toString(),
    idleSessionTimeoutMs,
  );
}

function trackSocket(handle: Socket) {
  const emit = handle.emit;
  const closed = new Promise<void>((resolve) => {
    if (handle.closed) resolve();
    // postgres.js removes the raw listeners when it wraps TLS.
    handle.emit = function (event: string | symbol, ...args: unknown[]) {
      if (event === 'close') resolve();
      return Reflect.apply(emit, this, [event, ...args]) as boolean;
    };
  });
  return { handle, closed };
}

class ShortReadTargetMismatch extends Error {
  readonly code = '08001';
  constructor(readonly fallbackPrimary = false) {
    super('DATABASE_SHORT_READ_TARGET_MISMATCH');
  }
}

class ShortReadStartupTimeout extends Error {
  readonly code = 'DATABASE_SHORT_READ_STARTUP_TIMEOUT';
  constructor() {
    super('DATABASE_SHORT_READ_STARTUP_TIMEOUT');
  }
}

class ShortReadEndpointFailure extends Error {
  constructor(readonly failure: unknown) {
    super('DATABASE_SHORT_READ_ENDPOINT_FAILED', { cause: failure });
  }
}

function openShortReadConnection(
  options: ClientOptions,
  endpoint: number,
  {
    arrayTypeMap,
    dedicated = false,
    capStartupIdle = dedicated,
    readerStartup,
    recoverBackend = readerStartup?.recover,
    observeAfterMs,
  }: {
    arrayTypeMap?: Readonly<Record<number, number>>;
    dedicated?: boolean;
    capStartupIdle?: boolean;
    readerStartup?: PostgresReaderStartup;
    recoverBackend?: PostgresReaderStartup['recover'];
    observeAfterMs?: number;
  } = {},
) {
  const {
    host,
    port,
    path,
    ssl,
    target_session_attrs: target,
    connect_timeout: connectTimeout,
  } = options;
  const hostname = host[endpoint]!;
  const serverPort = port[endpoint]!;
  // An ordinary startup can be observed even through a proxy that rewrites
  // the source port. Keep the marker until the timeout baseline is confirmed.
  const applicationName =
    recoverBackend && !readerStartup ? `allrice-sr-${randomUUID()}` : undefined;
  const startupSettings = capStartupIdle
    ? dedicatedStartupSettings(options.connection)
    : options.connection;
  const dial = Reflect.get(options, 'socket') as
    ((options: ClientOptions) => Socket | Promise<Socket>) | undefined;
  let socket: ReturnType<typeof trackSocket> | undefined;
  let pendingDial: Promise<Socket> | undefined;
  let connected = false;
  let clientPort: number | undefined;
  let dialedAt = 0;
  let confirmedStartup: string | undefined;
  let peerUnconfirmed = false;
  let startupReceipt: ReturnType<PostgresReaderStartup['opening']> | undefined;
  let authenticated = false;
  let verified = false;
  const lifetime = new AbortController();
  const transform = {
    ...options.transform,
    column: { ...options.transform.column },
    row: { ...options.transform.row },
  };
  // This socket is checked out exclusively while its internal queries run.
  // postgres.js applies row and column transforms even to raw results.
  async function withoutResultTransforms<T>(query: () => PromiseLike<T>) {
    transform.column.from = undefined;
    transform.row.from = undefined;
    try {
      return await query();
    } finally {
      transform.column.from = options.transform.column.from;
      transform.row.from = options.transform.row.from;
    }
  }
  const readerOptions = {
    ...options,
    // The pool owns startup and observation deadlines. Keep the driver's
    // timer from destroying a reached backend before it can be identified.
    ...(applicationName &&
      observeAfterMs !== undefined &&
      connectTimeout > 0 &&
      connectTimeout * 1_000 >= observeAfterMs && {
        connect_timeout: Math.max(
          connectTimeout,
          Math.ceil(
            (observeAfterMs +
              postgresStartupObservationTimeoutMs +
              serverCloseMarginMs) /
              1_000,
          ),
        ),
      }),
    // This socket factory owns endpoint rotation. A second host in the
    // driver's configuration would suppress a final socket factory error.
    host: [hostname],
    port: [serverPort],
    connection: applicationName
      ? {
          ...startupSettings,
          application_name: applicationName,
          'allrice.short_read_application_name':
            options.connection.application_name,
        }
      : startupSettings,
    // Authority reads use scalars and JSON. postgres.js does not join its
    // internal array and server-role discovery when a cold reader is closed.
    fetch_types: false,
    target_session_attrs: undefined,
    transform,
    onclose: undefined,
    onparameter: () => {
      authenticated = true;
    },
    onnotify: undefined,
    socket: async (runtimeOptions: ClientOptions) => {
      await socket?.closed;
      lifetime.signal.throwIfAborted();
      // On disconnect the pool selects the next endpoint. A driver retry
      // must not silently reconnect the same session under this transaction.
      if (socket || startupReceipt)
        throw Object.assign(Error('DATABASE_SHORT_READ_SOCKET_CLOSED'), {
          code: 'CONNECTION_CLOSED',
        });
      startupReceipt = readerStartup?.opening();
      dialedAt = Date.now();
      peerUnconfirmed = !!dial;
      if (dial)
        pendingDial = Promise.resolve(
          dial.call(runtimeOptions, runtimeOptions),
        );
      let raw: Socket;
      try {
        raw = pendingDial ? await pendingDial : new Socket();
      } catch (error) {
        pendingDial = undefined;
        throw error;
      }
      socket = trackSocket(raw);
      pendingDial = undefined;
      if (lifetime.signal.aborted) {
        // A custom factory can resolve after the checkout is already closed.
        await closeSocket();
        lifetime.signal.throwIfAborted();
      }
      if (!path) {
        Object.assign(raw, {
          host: Reflect.get(raw, 'host') ?? hostname,
          port: Reflect.get(raw, 'port') ?? serverPort,
          ssl,
        });
      }
      if (!dial)
        await new Promise<void>((resolve, reject) => {
          raw.once('connect', resolve);
          raw.once('error', reject);
          void socket?.closed.then(() =>
            reject(
              Object.assign(Error('DATABASE_SHORT_READ_SOCKET_CLOSED'), {
                code: 'CONNECTION_CLOSED',
              }),
            ),
          );
          raw.connect(path ? { path } : { host: hostname, port: serverPort });
        });
      lifetime.signal.throwIfAborted();
      // With the built-in factory, postgres.js can send StartupMessage only
      // after this handoff. A closed TCP dial before this point owns no PG
      // session. Custom factories can already have forwarded upstream work.
      connected = true;
      peerUnconfirmed = true;
      if (!dial) clientPort = raw.localPort;
      return raw;
    },
  };
  const sql = createDedicatedPostgresClient(
    readerOptions,
    undefined,
    arrayTypeMap,
  );
  async function closeSocket() {
    const handle = socket?.handle;
    if (handle && !handle.destroyed) {
      if (
        !path &&
        !(handle instanceof TLSSocket) &&
        !handle.pending &&
        handle.remoteAddress
      )
        handle.resetAndDestroy();
      else handle.destroy();
    }
    await socket?.closed;
  }
  function completeStartup(witness?: string, retired?: true) {
    if (retired) startupReceipt?.(witness, retired);
    else startupReceipt?.(witness);
    startupReceipt = undefined;
  }

  return {
    get closed() {
      return socket?.handle.destroyed === true;
    },
    get dialing() {
      return pendingDial !== undefined;
    },
    get connected() {
      return connected;
    },
    get peerUnconfirmed() {
      return peerUnconfirmed;
    },
    get authenticated() {
      return authenticated;
    },
    get startupPending() {
      return startupReceipt !== undefined;
    },
    startupFence(endpoint: string): PostgresStartupFence {
      return { endpoint, clientPort, dialedAt, applicationName };
    },
    recoverStartup(fence: PostgresStartupFence, signal: AbortSignal) {
      if (!recoverBackend) return;
      return async () => {
        if (!(await recoverBackend(fence, confirmedStartup, signal)))
          return false;
        completeStartup(confirmedStartup, true);
        return true;
      };
    },
    preserveUnconfirmedStartup() {
      if (startupReceipt && confirmedStartup)
        readerStartup?.preserve?.(confirmedStartup);
    },
    idleTimeoutMs: undefined as number | undefined,
    sql,
    initialized: false,
    capTimeouts() {
      return withoutResultTransforms(async () => {
        const timeout = await capReadTimeouts(sql);
        if (!capStartupIdle) return timeout;
        const inherited = await dedicatedIdleLimit(sql);
        if (inherited >= timeout) return timeout;
        await applyDedicatedIdleLimit(sql, inherited);
        return inherited;
      });
    },
    async confirmReaderStartup() {
      if (readerStartup) {
        confirmedStartup = await withoutResultTransforms(() =>
          readerStartup.server(sql),
        );
        completeStartup(confirmedStartup);
      }
    },
    initializeReadMode(readWrite: boolean) {
      const mode = readWrite ? sql`'off'` : sql`'on'`;
      // Supply the label as a StartupMessage setting. An extended query with a
      // cold Bind parameter would require an extra Describe round trip.
      return withoutResultTransforms(() =>
        applicationName
          ? sql`
              select pg_catalog.set_config('default_transaction_read_only', ${mode}, false),
                pg_catalog.set_config('application_name',
                  pg_catalog.current_setting('allrice.short_read_application_name'), false)
            `
              .simple()
              .raw()
          : sql`
              select pg_catalog.set_config('default_transaction_read_only', ${mode}, false)
            `
              .simple()
              .raw(),
      );
    },
    async assertTarget(
      tx: postgres.ISql,
      active: AbortSignal,
      allowPrimary: boolean,
    ) {
      if (!target || verified) return;
      const [state] = await withoutResultTransforms(() =>
        tx`
          select pg_catalog.pg_is_in_recovery(),
            pg_catalog.current_setting('default_transaction_read_only')
        `.raw(),
      );
      active.throwIfAborted();
      const [recovery, defaultReadOnly] = (state ?? []).map((cell) =>
        cell.toString('utf8'),
      );
      // Role admission uses wire values regardless of the client's column
      // or value transforms.
      if (
        (recovery !== 't' && recovery !== 'f') ||
        (defaultReadOnly !== 'on' && defaultReadOnly !== 'off')
      )
        throw new ShortReadTargetMismatch();
      // Check the endpoint's original read-only default before overriding it.
      const standby = recovery === 't';
      const readOnly = standby || defaultReadOnly === 'on';
      const admitted = {
        'read-write': !readOnly,
        'read-only': readOnly,
        primary: !standby,
        standby,
        'prefer-standby': standby || allowPrimary,
      };
      if (!admitted[target])
        throw new ShortReadTargetMismatch(target === 'prefer-standby');
      verified = true;
    },
    async close(graceful: boolean) {
      lifetime.abort(Error('DATABASE_SHORT_READS_CLOSED'));
      // The socket wrapper retires a late handoff. A pooled reader must
      // quarantine its slot until then. A dedicated read has no reusable slot.
      if (!dedicated && pendingDial) await pendingDial.catch(() => {});
      if (graceful && (ssl || socket?.handle instanceof TLSSocket)) {
        try {
          // A healthy TLS stream may still be writing its Terminate record.
          await sql.end({ timeout: 0.1 });
        } finally {
          await closeSocket();
        }
      } else {
        await Promise.all([sql.end({ timeout: 0 }), closeSocket()]);
      }
      if (!peerUnconfirmed) completeStartup();
    },
  };
}

async function readAtDedicatedEndpoint<T>(
  options: ClientOptions,
  endpoint: number,
  active: AbortSignal,
  read: Read<T>,
  allowPrimary: boolean,
  startupTimeout?: number,
) {
  active.throwIfAborted();
  const connection = openShortReadConnection(options, endpoint, {
    dedicated: true,
  });
  const startup = new AbortController();
  using endpointLink = createLinkedAbortSignal([active, startup.signal]);
  const endpointActive = endpointLink.signal;
  const timer =
    startupTimeout === undefined
      ? undefined
      : setTimeout(
          () => startup.abort(new ShortReadStartupTimeout()),
          startupTimeout,
        ).unref();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(endpointActive.reason);
    endpointActive.addEventListener('abort', abort, { once: true });
  });
  let started = false;
  let work: Promise<{ value: T }> | undefined;
  try {
    const transaction = (async () => {
      // Install server deadlines before sending BEGIN, including when a proxy
      // forwards BEGIN but never relays its acknowledgment or our disconnect.
      await connection.capTimeouts();
      endpointActive.throwIfAborted();
      return connection.sql.begin('read only', (tx) => {
        work = (async () => {
          endpointActive.throwIfAborted();
          await connection.assertTarget(tx, endpointActive, allowPrimary);
          endpointActive.throwIfAborted();
          clearTimeout(timer);
          started = true;
          return { value: await read(tx, active) };
        })();
        return work;
      });
    })();
    const result = await Promise.race([transaction, cancelled]);
    active.throwIfAborted();
    return result.value;
  } catch (error) {
    active.throwIfAborted();
    if (!started) throw new ShortReadEndpointFailure(error);
    throw error;
  } finally {
    clearTimeout(timer);
    endpointActive.removeEventListener('abort', abort);
    try {
      await connection.close(!endpointActive.aborted);
    } finally {
      await work?.catch(() => {});
    }
  }
}

export function readDedicatedPostgresProjection<T>(
  options: ClientOptions,
  signal: AbortSignal,
  read: Read<T>,
) {
  const endpoints = options.path ? 1 : options.port.length;
  const attempts =
    options.target_session_attrs === 'prefer-standby'
      ? endpoints * 2
      : endpoints;
  const startupTimeout =
    endpoints > 1 ? endpointStartupBudget(attempts) : undefined;
  return withShortReadDeadline([signal], async (active) => {
    const primaries: number[] = [];
    let failure: unknown;
    // An endpoint owns its socket until retirement. Only an unstarted
    // projection can advance to the next independently qualified endpoint.
    for (let endpoint = 0; endpoint < endpoints; endpoint++) {
      try {
        return await readAtDedicatedEndpoint(
          options,
          endpoint,
          active,
          read,
          endpoints === 1,
          startupTimeout,
        );
      } catch (error) {
        if (!(error instanceof ShortReadEndpointFailure)) throw error;
        failure = error.failure;
        if (
          failure instanceof ShortReadTargetMismatch &&
          failure.fallbackPrimary
        )
          primaries.push(endpoint);
      }
    }
    for (const primary of primaries) {
      try {
        return await readAtDedicatedEndpoint(
          options,
          primary,
          active,
          read,
          true,
          startupTimeout,
        );
      } catch (error) {
        if (!(error instanceof ShortReadEndpointFailure)) throw error;
        failure = error.failure;
      }
    }
    throw failure;
  });
}

export function createPostgresShortReadPool(
  source: ClientOptions,
  {
    max,
    retain,
    arrayTypeMap,
    startupFences = [],
    purpose,
    readerStartup,
    recoverBackend,
    observeBackend,
  }: {
    max: number;
    retain: boolean;
    arrayTypeMap?: Readonly<Record<number, number>>;
    startupFences?: readonly PostgresStartupFence[];
    purpose?: 'admission-binding' | 'account-dedicated';
    readerStartup?: PostgresReaderStartup;
    recoverBackend?: PostgresReaderStartup['recover'];
    observeBackend?: (
      fence: PostgresStartupFence,
      signal: AbortSignal,
    ) => Promise<boolean>;
  },
) {
  type Slot = {
    nextHost: number;
    endpoint?: number;
    connection?: ReturnType<typeof openShortReadConnection>;
    ending?: Promise<void>;
    drainingProjection?: true;
    idleSince?: number;
    idleTimer?: ReturnType<typeof setTimeout>;
    fencedUntil?: number;
    startupUnconfirmed?: PostgresStartupFence;
    recoverStartup?: () => Promise<boolean>;
    preserveStartup?: () => void;
    observingStartup?: true;
    recovering?: Promise<void>;
    retryStartupAfter?: number;
    starting?: boolean;
    fenceTimer?: ReturnType<typeof setTimeout>;
  };
  const stopped = new AbortController();
  const slots: Slot[] = Array.from({ length: max }, (_, index) => {
    const fence = startupFences[index];
    return {
      nextHost: 0,
      startupUnconfirmed: fence,
      recoverStartup:
        fence && recoverBackend
          ? () => recoverBackend(fence, undefined, stopped.signal)
          : undefined,
    };
  });
  const idle: Slot[] = [];
  const waiting = new Set<(slot: Slot) => void>();
  const pending = new Set<Promise<unknown>>();
  const ownsStartup = retain || recoverBackend !== undefined;
  let closing: Promise<void> | undefined;
  const defaultEndpointConfig = endpointConfig(source, startupFences);
  type Phase = { value: 'waiting' | 'starting' | 'reading' };

  function capacity() {
    return {
      purpose: purpose ?? 'short-read',
      total: max,
      starting: slots.filter((slot) => slot.starting && !slot.ending).length,
      confirmed: slots.filter(
        (slot) =>
          slot.connection?.initialized &&
          !slot.connection.closed &&
          !slot.ending,
      ).length,
      inUse: slots.filter(
        (slot) =>
          !idle.includes(slot) &&
          !slot.starting &&
          !slot.ending &&
          !slot.fencedUntil &&
          slot.startupUnconfirmed === undefined,
      ).length,
      retiring: slots.filter((slot) => slot.ending || slot.fencedUntil).length,
      unconfirmed: slots.filter((slot) => slot.startupUnconfirmed !== undefined)
        .length,
      waiting: waiting.size,
    };
  }

  function stopIdleTimer(slot: Slot) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
  }

  function takeIdle(eligible: (slot: Slot) => boolean) {
    const index = idle.findLastIndex(eligible);
    if (index !== -1) {
      const slot = idle.splice(index, 1)[0]!;
      stopIdleTimer(slot);
      return slot;
    }
  }

  function endpointConfig(
    client: ClientOptions,
    previous: readonly PostgresStartupFence[] = [],
  ) {
    const options = {
      ...client,
      ...(purpose === 'admission-binding' && {
        target_session_attrs: 'read-write' as const,
      }),
      connection: {
        ...client.connection,
        application_name: `${client.connection.application_name}-${purpose ?? 'short-read'}`,
      },
    };
    const endpoints = options.path ? 1 : options.port.length;
    const startupTimeout =
      endpoints === 1
        ? shortReadTimeoutMs - 250
        : endpointStartupBudget(endpoints);
    return {
      options,
      endpoints,
      startupTimeout,
      endpointKeys: postgresShortReadEndpointKeys(options),
      fencedEndpoints: new Set(previous.map((fence) => fence.endpoint)),
    };
  }

  async function acquire(signal: AbortSignal): Promise<Slot> {
    signal.throwIfAborted();
    const slot = idle.pop();
    if (slot) {
      stopIdleTimer(slot);
      return slot;
    }
    // A nonretained reader only retries when there is demand.
    function retryStartups() {
      if (retain) return;
      for (const candidate of slots)
        if (
          candidate.startupUnconfirmed &&
          !candidate.connection &&
          !candidate.fenceTimer
        )
          release(candidate);
    }
    if (
      slots.every((candidate) => candidate.startupUnconfirmed !== undefined)
    ) {
      retryStartups();
      const code = 'DATABASE_SHORT_READ_CAPACITY_UNAVAILABLE';
      throw Object.assign(Error(code), { code });
    }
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
      retryStartups();
    });
  }

  function release(slot: Slot) {
    if (stopped.signal.aborted) return;
    if (slot.startupUnconfirmed !== undefined && !slot.recoverStartup) return;
    const remaining =
      Math.max(slot.fencedUntil ?? 0, slot.retryStartupAfter ?? 0) -
      performance.now();
    if (remaining > 0) {
      if (!retain && !waiting.size && slot.fencedUntil === undefined) return;
      slot.fenceTimer ??= setTimeout(() => {
        slot.fenceTimer = undefined;
        if (retain || waiting.size || slot.fencedUntil !== undefined)
          release(slot);
      }, Math.ceil(remaining)).unref();
      return;
    }
    slot.fencedUntil = undefined;
    slot.retryStartupAfter = undefined;
    if (slot.recoverStartup) {
      if (!slot.recovering)
        slot.recovering = (async () => {
          const witnessed = await slot.recoverStartup!();
          if (!witnessed) return false;
          const endpoint = slot.startupUnconfirmed?.endpoint;
          slot.recoverStartup = undefined;
          slot.preserveStartup = undefined;
          slot.startupUnconfirmed = undefined;
          if (
            endpoint &&
            !slots.some(
              (item) => item.startupUnconfirmed?.endpoint === endpoint,
            )
          )
            defaultEndpointConfig.fencedEndpoints.delete(endpoint);
          return true;
        })()
          .catch(() => false)
          .then((recovered) => {
            slot.recovering = undefined;
            if (stopped.signal.aborted) return;
            if (!recovered)
              slot.retryStartupAfter =
                performance.now() + startupRecoveryIntervalMs;
            if (recovered || retain || waiting.size) release(slot);
          });
      return;
    }
    const next = waiting.values().next().value;
    if (next) {
      waiting.delete(next);
      next(slot);
    } else {
      idle.push(slot);
      if (purpose && slot.connection)
        slot.idleTimer = setTimeout(() => {
          const index = idle.indexOf(slot);
          if (index === -1 || stopped.signal.aborted) return;
          idle.splice(index, 1);
          slot.idleTimer = undefined;
          // Terminate can close our hop while a proxy still owns the backend.
          slot.fencedUntil = idleExpiresAt(slot);
          void (async () => {
            try {
              await retire(slot, true);
            } finally {
              clear(slot);
              release(slot);
            }
          })().catch(() => {});
        }, retainedProofIdleMs).unref();
    }
  }

  function retire(slot: Slot, graceful = false) {
    if (!slot.connection) return;
    slot.ending ??= slot.connection.close(graceful);
    void slot.ending.catch(() => {});
    return slot.ending;
  }

  function clear(slot: Slot) {
    stopIdleTimer(slot);
    slot.connection = undefined;
    slot.ending = undefined;
    slot.observingStartup = undefined;
    slot.endpoint = undefined;
    slot.drainingProjection = undefined;
    slot.idleSince = undefined;
    slot.starting = undefined;
  }

  async function finish(slot: Slot) {
    try {
      await retire(slot, true);
    } finally {
      clear(slot);
      release(slot);
    }
  }

  function idleExpiresAt(slot: Slot, marginMs = idleBackendExitMarginMs) {
    return (
      (slot.idleSince ?? performance.now()) +
      slot.connection!.idleTimeoutMs! +
      marginMs
    );
  }

  async function run<T>(
    active: AbortSignal,
    operation: ReadOperation<T>,
    config: ReturnType<typeof endpointConfig>,
    phase: Phase,
  ): Promise<T> {
    let slot = await acquire(active);
    const { endpoints } = config;
    while (slot.connection?.closed) {
      // A proxy closing our TCP hop does not prove that its upstream
      // backend is gone. The last idle receipt bounds that backend's life.
      slot.fencedUntil = idleExpiresAt(slot);
      await retire(slot);
      clear(slot);
      release(slot);
      phase.value = 'waiting';
      slot = await acquire(active);
    }
    slot.idleSince = undefined;
    try {
      // A connection can rotate just as a read is dispatched. Retry only
      // before the caller's SQL runs, even on a single-endpoint database.
      const attempts = endpoints > 1 ? endpoints * 2 : slot.connection ? 2 : 1;
      const tried = new Set<number>();
      let primary: number | undefined;
      slot.nextHost %= endpoints;
      for (let attempt = 1; ; attempt++) {
        try {
          return await readAtSlot(
            slot,
            active,
            operation,
            endpoints === 1 || attempt > endpoints,
            config,
            tried,
            attempt > endpoints ? primary : undefined,
            phase,
          );
        } catch (error) {
          if (!(error instanceof ShortReadEndpointFailure)) throw error;
          if (attempt === attempts) throw error.failure;
          if (
            primary === undefined &&
            error.failure instanceof ShortReadTargetMismatch &&
            error.failure.fallbackPrimary
          )
            primary = slot.endpoint;
          const ending = retire(slot);
          if (!slot.observingStartup) {
            if (slot.connection?.dialing && ending)
              await joinDialWhileActive(ending, active);
            else await ending;
          }
          if (
            slot.fencedUntil ||
            slot.startupUnconfirmed !== undefined ||
            slot.recoverStartup
          ) {
            // A timed-out, authenticated transaction still owns its slot.
            // Use a separate idle slot for failover if capacity permits.
            const spare =
              takeIdle(
                (candidate) =>
                  candidate.endpoint !== undefined &&
                  !candidate.connection?.closed &&
                  !tried.has(candidate.endpoint),
              ) ??
              takeIdle((candidate) => !candidate.connection) ??
              takeIdle(
                (candidate) => idleExpiresAt(candidate) <= performance.now(),
              );
            if (spare) {
              const nextHost = slot.nextHost;
              // The old slot stays charged while its observer and socket
              // close are joined. Failover can spend a separate idle slot.
              if (slot.observingStartup) void finish(slot).catch(() => {});
              else {
                clear(slot);
                release(slot);
              }
              slot = spare;
              if (
                slot.connection &&
                (slot.connection.closed || tried.has(slot.endpoint!))
              ) {
                await retire(slot);
                clear(slot);
              }
              if (!slot.connection) slot.nextHost = nextHost;
              slot.idleSince = undefined;
            } else {
              if (slot.idleSince === undefined || slot.recoverStartup)
                throw error.failure;
              // A rejected endpoint confirmed its short idle limit.
              // Wait for it to expire before using this slot again.
              await delay(
                Math.max(0, Math.ceil(slot.fencedUntil! - performance.now())),
                undefined,
                { signal: active, ref: false },
              ).catch((failure: unknown) => {
                active.throwIfAborted();
                throw failure;
              });
              slot.fencedUntil = undefined;
              clear(slot);
            }
          } else clear(slot);
          if (attempt >= endpoints) {
            // A known primary precedes any second pass over silent peers.
            if (attempt === endpoints && primary !== undefined)
              slot.nextHost = primary;
            else
              await delay(100, undefined, {
                signal: active,
                ref: false,
              }).catch((failure: unknown) => {
                active.throwIfAborted();
                throw failure;
              });
          }
          if (attempt % endpoints === 0) tried.clear();
        }
      }
    } finally {
      if (!retain || slot.ending) {
        if (slot.connection?.dialing || slot.drainingProjection)
          void finish(slot).catch(() => {});
        else await finish(slot);
      } else {
        slot.idleSince = performance.now();
        release(slot);
      }
    }
  }

  async function readAtSlot<T>(
    slot: Slot,
    active: AbortSignal,
    operation: ReadOperation<T>,
    allowPrimary: boolean,
    {
      options,
      endpoints,
      startupTimeout,
      fencedEndpoints,
      endpointKeys,
    }: ReturnType<typeof endpointConfig>,
    tried: Set<number>,
    preferredPrimary: number | undefined,
    phase: Phase,
  ) {
    active.throwIfAborted();
    if (!slot.connection) {
      const candidates = Array.from(
        { length: endpoints },
        (_, offset) => (slot.nextHost + offset) % endpoints,
      ).filter((candidate) => !tried.has(candidate));
      slot.nextHost =
        (preferredPrimary !== undefined && candidates.includes(preferredPrimary)
          ? preferredPrimary
          : candidates.find(
              (candidate) => !fencedEndpoints.has(endpointKeys[candidate]!),
            )) ??
        candidates[0] ??
        slot.nextHost;
      slot.endpoint = slot.nextHost;
      slot.connection = openShortReadConnection(options, slot.nextHost, {
        arrayTypeMap,
        capStartupIdle: purpose !== undefined,
        readerStartup,
        recoverBackend,
        observeAfterMs: observeBackend ? startupTimeout : undefined,
      });
      slot.nextHost = (slot.nextHost + 1) % endpoints;
    }
    const connection = slot.connection;
    const endpoint = slot.endpoint!;
    slot.starting = !connection.initialized;
    phase.value = slot.starting ? 'starting' : 'reading';
    tried.add(endpoint);
    let started = false;
    let beginSent = false;
    let finalizing = false;
    let transactionUntil: number | undefined;
    let work: Promise<{ value: T }> | undefined;
    let callbackFailure: { error: unknown } | undefined;
    let projection: Promise<{ value: T }> | undefined;
    let projectionConfirmed = false;
    let startupExpired = false;
    let abort!: () => void;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    function fenceUnconfirmed(bindingAbortedAt?: number) {
      if (
        (purpose ? connection.peerUnconfirmed : connection.connected) &&
        !slot.fencedUntil &&
        slot.startupUnconfirmed === undefined
      ) {
        const now = performance.now();
        const idleTimeout = connection.idleTimeoutMs;
        if (idleTimeout === undefined || connection.startupPending) {
          // Reported session limits do not settle an unwritten startup
          // receipt. Only an exact backend-exit proof releases this fence.
          const fence = connection.startupFence(endpointKeys[endpoint]!);
          slot.startupUnconfirmed = fence;
          slot.recoverStartup = connection.recoverStartup(
            fence,
            stopped.signal,
          );
          slot.preserveStartup = connection.preserveUnconfirmedStartup;
          fencedEndpoints.add(fence.endpoint);
        } else if (projection) {
          // A buffered projection can start in the first idle window and
          // return to idle after its implicit transaction ends.
          const margin =
            purpose === 'admission-binding'
              ? idleBackendExitMarginMs
              : serverCloseMarginMs;
          slot.fencedUntil = projectionConfirmed
            ? now + idleTimeout + margin
            : (bindingAbortedAt ?? now) +
              idleTimeout * 2 +
              transactionTimeoutMs +
              margin;
        } else if (transactionUntil === undefined) {
          // A buffered BEGIN can start near the end of idle. The preceding
          // role probe or session SET can additionally return to idle.
          const idleWindows = beginSent ? 1 : 2;
          slot.fencedUntil =
            now +
            idleTimeout * idleWindows +
            transactionTimeoutMs +
            serverCloseMarginMs;
        } else {
          // COMMIT and ROLLBACK can begin a new idle window on the server
          // before the client receives any confirmation.
          const abortedUntil = transactionUntil + idleTransactionTimeoutMs;
          const until = finalizing
            ? Math.max(now, abortedUntil) + idleTimeout
            : abortedUntil;
          slot.fencedUntil = until + serverCloseMarginMs;
        }
      }
    }
    function retireUnconfirmed() {
      fenceUnconfirmed();
      const fence = slot.startupUnconfirmed;
      if (
        !slot.ending &&
        fence?.applicationName &&
        observeBackend &&
        !connection.closed &&
        !stopped.signal.aborted
      ) {
        // A cold probe after closing the hop could miss a backend that has
        // already exited. Only the subsequent exit check can release it.
        slot.observingStartup = true;
        slot.ending = Promise.resolve()
          .then(() => observeBackend(fence, stopped.signal))
          .catch(() => false)
          .then((observed) => {
            if (!observed)
              slot.retryStartupAfter =
                performance.now() + startupRecoveryIntervalMs;
            return connection.close(false);
          });
        void slot.ending.catch(() => {});
      } else retire(slot);
    }
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => {
        // Startup owns its handshake and receipt even after the borrower
        // has detached. Only a dispatched read follows borrower cancellation.
        if (ownsStartup && slot.starting && !stopped.signal.aborted) return;
        reject(stopped.signal.aborted ? stopped.signal.reason : active.reason);
        if (!projection) retireUnconfirmed();
      };
      active.addEventListener('abort', abort, { once: true });
      if (ownsStartup && slot.starting)
        stopped.signal.addEventListener('abort', abort, { once: true });
      if (endpoints > 1 || (ownsStartup && slot.starting))
        startupTimer = setTimeout(() => {
          startupExpired = true;
          reject(new ShortReadStartupTimeout());
          if (!projection) retireUnconfirmed();
        }, startupTimeout).unref();
    });
    function assertRunning() {
      active.throwIfAborted();
      assertStartupRunning();
    }
    function assertStartupRunning() {
      stopped.signal.throwIfAborted();
      if (startupExpired || slot.ending) throw new ShortReadStartupTimeout();
      if (!ownsStartup) active.throwIfAborted();
    }
    function drainCancelledProjection(query: Promise<{ value: T }>) {
      // The caller's abort settles immediately. The slot stays checked out
      // until the read receipt or the bounded grace period, then closes.
      slot.drainingProjection = true;
      // A binding uses one Simple Query without driver replay. Its previous
      // ReadyForQuery was already received, so waiting for a receipt cannot
      // restart the server's idle/transaction/idle lifetime.
      const bindingAbortedAt =
        purpose === 'admission-binding' ? performance.now() : undefined;
      slot.ending ??= (async () => {
        if (!projectionConfirmed && !connection.closed) {
          const grace = new AbortController();
          try {
            await Promise.race([
              query.catch(() => {}),
              delay(
                bindingAbortedAt === undefined
                  ? projectionReceiptGraceMs
                  : admissionReceiptGraceMs,
                undefined,
                { signal: grace.signal, ref: false },
              ).catch(() => {}),
            ]);
          } finally {
            grace.abort();
          }
        }
        fenceUnconfirmed(bindingAbortedAt);
        await connection.close(false);
        await query.catch(() => {});
      })();
      void slot.ending.catch(() => {});
    }
    try {
      const execute = (async () => {
        if (!connection.initialized) {
          // Inherit the login role's settings. Complete the capped session
          // baseline before opening the first transaction or running a read.
          connection.idleTimeoutMs = await connection.capTimeouts();
          assertStartupRunning();
          if (readerStartup) {
            await connection.confirmReaderStartup();
            assertStartupRunning();
          }
          await connection.assertTarget(
            connection.sql,
            ownsStartup ? stopped.signal : active,
            allowPrimary,
          );
          assertStartupRunning();
          await connection.initializeReadMode(purpose === 'admission-binding');
          connection.initialized = true;
          slot.starting = false;
          if (endpoints === 1) clearTimeout(startupTimer);
        }
        assertRunning();
        phase.value = 'reading';
        if ('project' in operation) {
          if (purpose === 'admission-binding') clearTimeout(startupTimer);
          projection = (async () => {
            try {
              const value = await operation.project(connection.sql);
              projectionConfirmed = true;
              return { value };
            } catch (error) {
              if (
                error instanceof postgres.PostgresError &&
                error.severity !== 'FATAL' &&
                error.severity !== 'PANIC'
              )
                projectionConfirmed = true;
              throw error;
            }
          })();
          return projection;
        }
        // A publication may take SELECT FOR SHARE locks in a read-write
        // transaction. All reads own the same bounded, cancellable slots.
        const mode = operation.options?.publication
          ? 'isolation level read committed read write'
          : operation.options?.repeatableRead
            ? 'isolation level repeatable read read only'
            : 'read only';
        beginSent = true;
        return connection.sql.begin(mode, (tx) => {
          assertRunning();
          transactionUntil = performance.now() + transactionTimeoutMs;
          clearTimeout(startupTimer);
          started = true;
          work = (async () => {
            try {
              return { value: await operation.read(tx, active) };
            } catch (error) {
              callbackFailure = { error };
              throw error;
            } finally {
              finalizing = true;
            }
          })();
          return work;
        });
      })();
      const result = await Promise.race([execute, cancelled]);
      active.throwIfAborted();
      fencedEndpoints.delete(endpointKeys[endpoint]!);
      return result.value;
    } catch (error) {
      if (
        ownsStartup &&
        active.aborted &&
        connection.initialized &&
        !projection &&
        !beginSent &&
        !slot.ending
      )
        throw active.reason;
      const fatal =
        error instanceof postgres.PostgresError &&
        (error.severity === 'FATAL' || error.severity === 'PANIC');
      const transportLost =
        error instanceof Error &&
        'code' in error &&
        [
          'CONNECT_TIMEOUT',
          'CONNECTION_CLOSED',
          'ECONNRESET',
          'EPIPE',
        ].includes(String(error.code));
      if (projection) {
        if (active.aborted) drainCancelledProjection(projection);
        else if (
          fatal ||
          transportLost ||
          connection.closed ||
          (purpose && !projectionConfirmed)
        )
          retireUnconfirmed();
        active.throwIfAborted();
        throw error;
      }
      if (
        !started &&
        !connection.closed &&
        !slot.ending &&
        connection.idleTimeoutMs !== undefined &&
        (error instanceof ShortReadTargetMismatch ||
          error instanceof postgres.PostgresError)
      ) {
        // The driver confirmed rejection before caller SQL. Ask the idle
        // backend to retire quickly so a failover can use the same slot.
        // Its socket may be behind a proxy that does not forward closes.
        beginSent = false;
        try {
          if (connection.idleTimeoutMs > rejectedEndpointIdleTimeoutMs) {
            await Promise.race([
              connection.sql
                .unsafe(
                  `set idle_session_timeout = ${rejectedEndpointIdleTimeout}`,
                )
                .simple(),
              cancelled,
            ]);
            assertRunning();
            connection.idleTimeoutMs = rejectedEndpointIdleTimeoutMs;
          }
          slot.idleSince = performance.now();
          slot.fencedUntil = idleExpiresAt(slot, serverCloseMarginMs);
        } catch {
          fenceUnconfirmed();
        }
      }
      if (
        fatal ||
        transportLost ||
        // postgres.js rethrows the callback error after a joined ROLLBACK.
        // A different error can come from COMMIT or ROLLBACK itself.
        (purpose &&
          started &&
          (!callbackFailure || callbackFailure.error !== error)) ||
        // A named startup can fail before or after the server confirms its
        // hard limits. Either way a reached peer needs retirement evidence.
        (purpose && !started && connection.peerUnconfirmed) ||
        (connection.authenticated &&
          (connection.closed || connection.idleTimeoutMs === undefined))
      )
        retireUnconfirmed();
      else if (!started) retire(slot);
      active.throwIfAborted();
      // Each endpoint independently authenticates and validates its TLS
      // peer. Failover ends once any caller SQL has been dispatched.
      if (!started) throw new ShortReadEndpointFailure(error);
      throw error;
    } finally {
      slot.starting = undefined;
      clearTimeout(startupTimer);
      active.removeEventListener('abort', abort);
      stopped.signal.removeEventListener('abort', abort);
      // Join any callback that outlives the driver's connection rejection.
      if (!slot.drainingProjection) await (work ?? projection)?.catch(() => {});
    }
  }

  function schedule<T>(
    signal: AbortSignal,
    operation: ReadOperation<T>,
    replacement?: ClientOptions,
  ) {
    if (replacement && retain) throw Error('DATABASE_SHORT_READ_BINDING_FIXED');
    const config = replacement
      ? endpointConfig(replacement)
      : defaultEndpointConfig;
    const phase: Phase = { value: 'waiting' };
    const task = withShortReadDeadline(
      [signal, stopped.signal],
      async (active) => {
        const owned = run(active, operation, config, phase);
        pending.add(owned);
        const settled = () => pending.delete(owned);
        void owned.then(settled, settled);
        if (!ownsStartup) return owned;
        let abort!: () => void;
        const detached = new Promise<never>((_, reject) => {
          abort = () => {
            if (phase.value === 'starting') reject(active.reason);
          };
          active.addEventListener('abort', abort, { once: true });
        });
        try {
          return await Promise.race([owned, detached]);
        } finally {
          active.removeEventListener('abort', abort);
        }
      },
      () =>
        phase.value === 'waiting'
          ? 'DATABASE_SHORT_READ_WAIT_TIMEOUT'
          : 'DATABASE_SHORT_READ_DEADLINE',
    );
    return task;
  }
  slots.forEach(release);
  return {
    capacity,
    read<T>(
      signal: AbortSignal,
      read: Read<T>,
      replacement?: ClientOptions,
      options?: PostgresShortReadOptions,
    ) {
      if (purpose === 'admission-binding')
        throw Error('DATABASE_ADMISSION_BINDING_PROJECTION_REQUIRED');
      return schedule(signal, { read, options }, replacement);
    },
    /** One side-effect-free SELECT. Multi-host readers keep their BEGIN probe. */
    project<Rows extends postgres.Row[]>(
      signal: AbortSignal,
      project: (sql: postgres.ISql) => postgres.PendingQuery<Rows>,
    ) {
      if (purpose === 'admission-binding')
        return schedule(signal, { project: (sql) => project(sql).simple() });
      if (defaultEndpointConfig.endpoints > 1)
        return schedule(signal, { read: async (tx) => project(tx) });
      return schedule(signal, { project });
    },
    unfinishedStartupFences() {
      return startupFences
        .slice(max)
        .concat(
          slots.flatMap((slot) =>
            slot.startupUnconfirmed !== undefined
              ? [slot.startupUnconfirmed]
              : [],
          ),
        );
    },
    close() {
      stopped.abort(new Error('DATABASE_SHORT_READS_CLOSED'));
      for (const slot of slots) {
        clearTimeout(slot.fenceTimer);
        stopIdleTimer(slot);
      }
      return (closing ??= Promise.allSettled([...pending]).then(async () => {
        await Promise.allSettled(slots.map((slot) => slot.recovering));
        // Closing our idle socket may still leave the upstream backend
        // alive. Keep that capacity charged across close and reopen.
        for (const slot of slots)
          if (slot.connection && slot.idleSince !== undefined)
            slot.fencedUntil = Math.max(
              slot.fencedUntil ?? 0,
              idleExpiresAt(slot),
            );
        const retired = await Promise.allSettled(
          slots.map(async (slot) => {
            await retire(slot, true);
            if (slot.startupUnconfirmed) slot.preserveStartup?.();
          }),
        );
        // Join authenticated backends. Unconfirmed startup holds are carried
        // by the process database into a later open of the same endpoints.
        const remaining = Math.max(
          0,
          ...slots
            .filter((slot) => slot.startupUnconfirmed === undefined)
            .map((slot) => (slot.fencedUntil ?? 0) - performance.now()),
        );
        if (remaining > 0) await delay(Math.ceil(remaining));
        const failure = retired.find(({ status }) => status === 'rejected');
        if (failure?.status === 'rejected') throw failure.reason;
      }));
    },
  };
}
