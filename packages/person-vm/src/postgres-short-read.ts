import { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { TLSSocket } from 'node:tls';
import postgres from 'postgres';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
} from './linked-abort-signal.ts';

type Read<T> = (tx: postgres.TransactionSql, active: AbortSignal) => Promise<T>;
export type PostgresShortReadOptions =
  | { repeatableRead?: true; publication?: never }
  | { publication: true; repeatableRead?: never };
export type PostgresStartupFence = string;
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

const lockTimeoutMs = 500;
const statementTimeoutMs = 3_000;
const shortReadTimeoutMs = 5_000;
const transactionTimeoutMs = 4_000;
const idleTransactionTimeoutMs = 800;
const idleSessionTimeoutMs = 4_000;
const serverCloseMarginMs = 100;
const shortReadQueueLimit = 32;
const serverLifetime = {
  transaction_timeout: transactionTimeoutMs,
  idle_in_transaction_session_timeout: idleTransactionTimeoutMs,
  idle_session_timeout: idleSessionTimeoutMs,
};

function idleTimeoutFromStartupOptions(options: string) {
  // PostgreSQL startup options split on unescaped whitespace. Only inspect
  // this one GUC; pass all options through to PostgreSQL unchanged.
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

function boundedStartupIdleTimeout(value: string) {
  const parts = value
    .trim()
    .match(
      /^([+-]?)(0[xX][0-9a-fA-F]+(?:\.[0-9a-fA-F]*(?:[pP][+-]?\d+)?)?|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(us|ms|s|min|h|d)?$/,
    );
  if (!parts) return idleSessionTimeoutMs;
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
  return Number.isInteger(ms) && ms > 0 && ms <= idleSessionTimeoutMs
    ? ms
    : idleSessionTimeoutMs;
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
  // Send a single bound even before the first SQL message reaches the server.
  return {
    ...settings,
    idle_session_timeout: boundedStartupIdleTimeout(explicit ?? '0'),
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

function withShortReadDeadline<T>(
  signals: AbortSignal[],
  run: (active: AbortSignal) => Promise<T>,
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
        // Only the local deadline is classified as a transient database timeout.
        if (error === timeout)
          throw Object.assign(
            Error('DATABASE_SHORT_READ_DEADLINE', { cause: error }),
            { code: 'CONNECT_TIMEOUT' },
          );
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

async function capReadTimeouts(
  sql: postgres.Sql | postgres.TransactionSql,
  local: boolean,
) {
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
        ('lock_timeout', ${lockTimeoutMs}::integer),
        ('statement_timeout', ${statementTimeoutMs}::integer),
        ('transaction_timeout', ${transactionTimeoutMs}::integer),
        ('idle_in_transaction_session_timeout', ${idleTransactionTimeoutMs}::integer),
        ('idle_session_timeout', ${idleSessionTimeoutMs}::integer),
        ('client_connection_check_interval', 100)
      ) as limits(name, ms) on limits.name = settings.name
    ), lifetime as (
      select ms from capped where name = 'transaction_timeout' and ms > 1
    )
    select pg_catalog.set_config(
      capped.name,
      (case when capped.name = 'idle_in_transaction_session_timeout'
        then least(capped.ms, lifetime.ms - 1)
        else capped.ms end)::text,
      ${local ? 'true' : 'false'}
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
  readonly code = 'CONNECT_TIMEOUT';
  constructor() {
    super('DATABASE_SHORT_READ_ENDPOINT_TIMEOUT');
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
  }: {
    arrayTypeMap?: Readonly<Record<number, number>>;
    dedicated?: boolean;
  } = {},
) {
  const { host, port, path, ssl, target_session_attrs: target } = options;
  const hostname = host[endpoint]!;
  const serverPort = port[endpoint]!;
  const dial = Reflect.get(options, 'socket') as
    ((options: ClientOptions) => Socket | Promise<Socket>) | undefined;
  let socket: ReturnType<typeof trackSocket> | undefined;
  let pendingDial: Promise<Socket> | undefined;
  let connected = false;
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
    // This socket factory owns endpoint rotation. A second host in the
    // driver's configuration would suppress a final socket factory error.
    host: [hostname],
    port: [serverPort],
    connection: dedicated
      ? dedicatedStartupSettings(options.connection)
      : { ...options.connection, ...serverLifetime },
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
      if (socket)
        throw Object.assign(Error('DATABASE_SHORT_READ_SOCKET_CLOSED'), {
          code: 'CONNECTION_CLOSED',
        });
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
      connected = true;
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
    get authenticated() {
      return authenticated;
    },
    sql,
    capTimeouts(
      client: postgres.Sql | postgres.TransactionSql,
      local: boolean,
    ) {
      return withoutResultTransforms(() => capReadTimeouts(client, local));
    },
    async assertTarget(
      tx: postgres.TransactionSql,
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
      // This transaction is explicitly read-only. The session default and
      // recovery mode determine what an unrestricted transaction allows.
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
      await connection.capTimeouts(connection.sql, false);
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
  }: {
    max: number;
    retain: boolean;
    arrayTypeMap?: Readonly<Record<number, number>>;
    startupFences?: readonly PostgresStartupFence[];
  },
) {
  type Slot = {
    nextHost: number;
    endpoint?: number;
    connection?: ReturnType<typeof openShortReadConnection>;
    ending?: Promise<void>;
    fencedUntil?: number;
    startupUnconfirmed?: PostgresStartupFence;
    fenceTimer?: ReturnType<typeof setTimeout>;
  };
  const slots: Slot[] = Array.from({ length: max }, (_, index) => ({
    nextHost: 0,
    startupUnconfirmed: startupFences[index],
  }));
  const idle: Slot[] = [];
  const waiting = new Set<(slot: Slot) => void>();
  const pending = new Set<Promise<unknown>>();
  const stopped = new AbortController();
  let closing: Promise<void> | undefined;
  const defaultEndpointConfig = endpointConfig(source, startupFences);

  function endpointConfig(
    client: ClientOptions,
    previous: readonly PostgresStartupFence[] = [],
  ) {
    const options = {
      ...client,
      connection: {
        ...client.connection,
        application_name: `${client.connection.application_name}-short-read`,
      },
    };
    const endpoints = options.path ? 1 : options.port.length;
    const startupTimeout = endpointStartupBudget(endpoints);
    return {
      options,
      endpoints,
      startupTimeout,
      endpointKeys: postgresShortReadEndpointKeys(options),
      fencedEndpoints: new Set(previous),
    };
  }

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
    if (stopped.signal.aborted || slot.startupUnconfirmed !== undefined) return;
    const remaining = (slot.fencedUntil ?? 0) - performance.now();
    if (remaining > 0) {
      slot.fenceTimer = setTimeout(() => {
        slot.fenceTimer = undefined;
        release(slot);
      }, Math.ceil(remaining)).unref();
      return;
    }
    slot.fencedUntil = undefined;
    const next = waiting.values().next().value;
    if (next) {
      waiting.delete(next);
      next(slot);
    } else idle.push(slot);
  }

  function retire(slot: Slot, graceful = false) {
    if (!slot.connection) return;
    slot.ending ??= slot.connection.close(graceful);
    void slot.ending.catch(() => {});
    return slot.ending;
  }

  function clear(slot: Slot) {
    slot.connection = undefined;
    slot.ending = undefined;
    slot.endpoint = undefined;
  }

  async function run<T>(
    active: AbortSignal,
    read: Read<T>,
    config: ReturnType<typeof endpointConfig>,
    request?: PostgresShortReadOptions,
  ): Promise<T> {
    let slot = await acquire(active);
    const { endpoints } = config;
    try {
      if (slot.connection?.closed) {
        await retire(slot);
        clear(slot);
      }
      // A connection can rotate just as BEGIN is dispatched. Retry only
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
            read,
            endpoints === 1 || attempt > endpoints,
            config,
            request,
            tried,
            attempt > endpoints ? primary : undefined,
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
          if (slot.connection?.dialing && ending)
            await joinDialWhileActive(ending, active);
          else await ending;
          if (slot.fencedUntil || slot.startupUnconfirmed !== undefined) {
            // A timed-out, authenticated transaction still owns its slot.
            // Use a separate idle slot for failover if capacity permits.
            const spare = idle.pop();
            if (!spare) throw error.failure;
            const nextHost = slot.nextHost;
            clear(slot);
            release(slot);
            slot = spare;
            if (!slot.connection) slot.nextHost = nextHost;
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
        const finish = async () => {
          await retire(slot, true);
          clear(slot);
          release(slot);
        };
        if (slot.connection?.dialing) void finish().catch(() => {});
        else await finish();
      } else release(slot);
    }
  }

  async function readAtSlot<T>(
    slot: Slot,
    active: AbortSignal,
    read: Read<T>,
    allowPrimary: boolean,
    {
      options,
      endpoints,
      startupTimeout,
      fencedEndpoints,
      endpointKeys,
    }: ReturnType<typeof endpointConfig>,
    request: PostgresShortReadOptions | undefined,
    tried: Set<number>,
    preferredPrimary: number | undefined,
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
      });
      slot.nextHost = (slot.nextHost + 1) % endpoints;
    }
    const connection = slot.connection;
    const endpoint = slot.endpoint!;
    tried.add(endpoint);
    let started = false;
    let finalizing = false;
    let transactionUntil: number | undefined;
    let work: Promise<{ value: T }> | undefined;
    let abort!: () => void;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    function retireUnconfirmed() {
      if (
        connection.connected &&
        !slot.fencedUntil &&
        slot.startupUnconfirmed === undefined
      ) {
        const now = performance.now();
        if (!connection.authenticated) {
          // Startup may still be waiting on a server catalog lock before
          // our server-side deadlines apply. Local close proves no expiry.
          slot.startupUnconfirmed = endpointKeys[endpoint]!;
          fencedEndpoints.add(slot.startupUnconfirmed);
        } else if (transactionUntil === undefined) {
          // A buffered BEGIN can open a transaction near the end of idle.
          slot.fencedUntil =
            now +
            idleSessionTimeoutMs +
            transactionTimeoutMs +
            serverCloseMarginMs;
        } else {
          // COMMIT and ROLLBACK can begin a new idle window on the server
          // before the client receives any confirmation.
          const abortedUntil = transactionUntil + idleTransactionTimeoutMs;
          const until = finalizing
            ? Math.max(now, abortedUntil) + idleSessionTimeoutMs
            : abortedUntil;
          slot.fencedUntil = until + serverCloseMarginMs;
        }
      }
      retire(slot);
    }
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => {
        reject(active.reason);
        retireUnconfirmed();
      };
      active.addEventListener('abort', abort, { once: true });
      if (endpoints > 1)
        startupTimer = setTimeout(() => {
          reject(new ShortReadStartupTimeout());
          retireUnconfirmed();
        }, startupTimeout).unref();
    });
    try {
      // A publication may take SELECT FOR SHARE locks. It still owns the
      // same bounded, cancellable slot and never makes application writes.
      const mode = request?.publication
        ? 'isolation level read committed read write'
        : request?.repeatableRead
          ? 'isolation level repeatable read read only'
          : 'read only';
      const transaction = connection.sql.begin(mode, (tx) => {
        active.throwIfAborted();
        transactionUntil = performance.now() + transactionTimeoutMs;
        work = (async () => {
          try {
            await connection.capTimeouts(tx, true);
            await connection.assertTarget(tx, active, allowPrimary);
            active.throwIfAborted();
            if (slot.ending) throw new ShortReadStartupTimeout();
            clearTimeout(startupTimer);
            started = true;
            return { value: await read(tx, active) };
          } finally {
            finalizing = true;
          }
        })();
        return work;
      });
      const result = await Promise.race([transaction, cancelled]);
      active.throwIfAborted();
      fencedEndpoints.delete(endpointKeys[endpoint]!);
      return result.value;
    } catch (error) {
      const transportLost =
        error instanceof Error &&
        'code' in error &&
        [
          'CONNECT_TIMEOUT',
          'CONNECTION_CLOSED',
          'ECONNRESET',
          'EPIPE',
        ].includes(String(error.code));
      if (transportLost || (connection.closed && connection.authenticated))
        retireUnconfirmed();
      else if (!started) retire(slot);
      active.throwIfAborted();
      // Each endpoint independently authenticates and validates its TLS
      // peer. Failover ends once any caller SQL has been dispatched.
      if (!started) throw new ShortReadEndpointFailure(error);
      throw error;
    } finally {
      clearTimeout(startupTimer);
      active.removeEventListener('abort', abort);
      // Join any callback that outlives the driver's connection rejection.
      await work?.catch(() => {});
    }
  }

  function read<T>(
    signal: AbortSignal,
    read: Read<T>,
    replacement?: ClientOptions,
    request?: PostgresShortReadOptions,
  ) {
    if (replacement && retain) throw Error('DATABASE_SHORT_READ_BINDING_FIXED');
    const config = replacement
      ? endpointConfig(replacement)
      : defaultEndpointConfig;
    const task = withShortReadDeadline([signal, stopped.signal], (active) =>
      run(active, read, config, request),
    );
    pending.add(task);
    const settled = () => pending.delete(task);
    void task.then(settled, settled);
    return task;
  }
  slots.forEach(release);
  return {
    read,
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
      for (const slot of slots) clearTimeout(slot.fenceTimer);
      return (closing ??= Promise.allSettled([...pending]).then(async () => {
        await Promise.all(slots.map((slot) => retire(slot, true)));
        // Join authenticated backends. Unconfirmed startup holds are carried
        // by the process database into a later open of the same endpoints.
        const remaining = Math.max(
          0,
          ...slots
            .filter((slot) => slot.startupUnconfirmed === undefined)
            .map((slot) => (slot.fencedUntil ?? 0) - performance.now()),
        );
        if (remaining > 0) await delay(Math.ceil(remaining));
      }));
    },
  };
}
