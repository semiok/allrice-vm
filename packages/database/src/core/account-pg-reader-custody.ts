import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  createLinkedAbortSignal,
  postgresStartupObservationTimeoutMs,
  type PostgresStartupFence,
} from '@allrice/person-vm';
import type postgres from 'postgres';
import {
  childrenExited,
  legacyReaderOwnerExited,
  sampleLocalPostmaster,
} from './account-pg-reader-local-proof.ts';

const predecessorUnconfirmed = 'ACCOUNT_PG_READER_PREDECESSOR_UNCONFIRMED';
const predecessorActive = 'ACCOUNT_PG_READER_PREDECESSOR_ACTIVE';

function custodyError(
  code: typeof predecessorActive | typeof predecessorUnconfirmed,
) {
  return Object.assign(new Error(code), { code });
}

type Backend = { pid: number; started: string };
type StartupWitness = Backend & {
  server: string;
  principal: string;
  retired: Backend[];
};

type Receipt = {
  version: 1 | 2;
  scope: string;
  opening: number;
  servers: string[];
  origin?: string;
  principal?: string;
  backends?: Backend[];
  pendingBackends?: Backend[];
};

type Proof = {
  server: string;
  pid: number;
  direct: boolean;
  postmaster_started_ms: number;
  principal: string;
  same_principal: boolean;
  retired: boolean;
  unregistered: number[];
  tagged: Backend | null;
};

type CheckRetirement = <Rows extends postgres.Row[]>(
  signal: AbortSignal,
  query: (sql: postgres.ISql) => postgres.PendingQuery<Rows>,
) => PromiseLike<readonly Rows[number][]>;
export type WithRetirementProbe = <T>(
  signal: AbortSignal,
  check: (query: CheckRetirement) => Promise<T>,
) => Promise<T>;

function flushDirectory(path: string) {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function postgresServer(sql: postgres.ISql) {
  return sql`pg_catalog.json_build_array(
    pg_catalog.inet_server_addr()::text,
    pg_catalog.current_setting('port'),
    extract(epoch from pg_catalog.pg_postmaster_start_time())
  )::text`;
}

function loginPrincipal(sql: postgres.ISql) {
  return sql`pg_catalog.json_build_array(
    (select oid from pg_catalog.pg_database where datname=current_database()),
    (select oid from pg_catalog.pg_roles where rolname=session_user)
  )::text`;
}

function isRestartedPostmaster(origin: string, proof: Proof) {
  // A single direct loopback listener is exclusive to one local postmaster.
  // Through a proxy or a multi-host DSN, a different start time can instead
  // mean the probe reached another server while the old one is still alive.
  if (!proof.direct || origin === proof.server) return false;
  const old = JSON.parse(origin) as unknown;
  const current = JSON.parse(proof.server) as unknown;
  return (
    Array.isArray(old) &&
    Array.isArray(current) &&
    old.length === 3 &&
    current.length === 3 &&
    old[0] === current[0] &&
    old[1] === current[1] &&
    typeof old[2] === 'number' &&
    Number.isFinite(old[2]) &&
    old[2] > 0 &&
    typeof current[2] === 'number' &&
    current[2] > old[2]
  );
}

function backendStart(sql: postgres.ISql) {
  return sql`extract(epoch from backend_start)::text`;
}

const sameBackend = (left: Backend, right: Backend) =>
  left.pid === right.pid && left.started === right.started;

function isBackend(value: unknown): value is Backend {
  return (
    !!value &&
    typeof value === 'object' &&
    'pid' in value &&
    Number.isSafeInteger(value.pid) &&
    Number(value.pid) > 0 &&
    'started' in value &&
    typeof value.started === 'string' &&
    /^\d+\.\d+$/.test(value.started)
  );
}

type RetirementTarget = {
  children?: readonly number[];
  clientPort?: number;
  backends?: readonly Backend[];
  applications?: readonly [string, string];
  applicationName?: string;
};

async function readRetirementProof(
  query: CheckRetirement,
  active: AbortSignal,
  { database, user, port }: { database: string; user: string; port?: number },
  {
    children = [],
    clientPort,
    backends = [],
    applications,
    applicationName,
  }: RetirementTarget,
) {
  const [proof] = await query<Proof[]>(
    active,
    (sql) => sql`
      select ${postgresServer(sql)} as server,
        pg_catalog.pg_backend_pid() as pid,
        (extract(epoch from pg_catalog.pg_postmaster_start_time())*1000)::float8 as postmaster_started_ms,
        ${loginPrincipal(sql)} as principal,
        current_database()=${database} and session_user=${user} as same_principal,
        (host(inet_server_addr())='127.0.0.1' and inet_server_port()=${port ?? 0}) is true as direct,
        not exists (
          select from pg_catalog.pg_stat_activity a
          where a.application_name in (
            ${applications?.[0] ?? null}, ${applications?.[1] ?? null}, ${applicationName ?? null}
          )
            or (a.client_addr='127.0.0.1' and a.client_port=${clientPort ?? null})
            or exists (select from pg_catalog.jsonb_to_recordset(${JSON.stringify(backends)}::text::jsonb)
              as prior(pid int, started text)
              where a.pid=prior.pid
                and (a.backend_start is null or ${backendStart(sql)}=prior.started))
        ) as retired,
        array(select child::int from pg_catalog.jsonb_array_elements_text(${JSON.stringify(children)}::text::jsonb) as child
          where not exists (
            select from pg_catalog.pg_stat_activity a
            where a.pid=child::int and (
              (a.backend_type not in ('client backend','walsender') and a.datname is null)
              or (a.datname is not null and a.usename is not null and
                (a.datname<>current_database() or a.usename<>session_user or a.application_name<>''))
            )
          )
        ) as unregistered,
        (select pg_catalog.json_build_object('pid', pid, 'started', ${backendStart(sql)})
          from pg_catalog.pg_stat_activity
          where application_name=${applicationName ?? null} and pid<>pg_backend_pid()
            and datname=current_database() and usename=session_user
            and backend_type='client backend') as tagged
    `,
  );
  if (!proof?.server || !proof.same_principal)
    throw custodyError(predecessorUnconfirmed);
  return proof;
}

async function proveLocalRetirement(
  proof: Proof,
  port: number | undefined,
  active: AbortSignal,
  finish: (children: readonly number[]) => Promise<Proof>,
) {
  if (!port || !proof.direct) throw custodyError(predecessorUnconfirmed);
  const local = await sampleLocalPostmaster(port, proof.pid, active);
  if (!local) throw custodyError(predecessorUnconfirmed);
  const final = await finish(local.children);
  if (
    !final.direct ||
    final.server !== proof.server ||
    final.principal !== proof.principal
  )
    throw custodyError(predecessorUnconfirmed);
  if (!final.retired) throw custodyError(predecessorActive);
  if (!(await childrenExited(local, final.unregistered, active)))
    throw custodyError(predecessorUnconfirmed);
}

// A process close/reopen carries the same fence. Keep its observed identity
// for as long as that fence exists, with no roster entry or on-disk receipt.
const observedStartups = new WeakMap<
  PostgresStartupFence,
  Backend & Pick<Proof, 'server' | 'principal' | 'direct'>
>();

export function createShortReadStartupRecovery(
  binding: { database: string; user: string },
  withEndpointProbe: (endpoint: string) => WithRetirementProbe | undefined,
) {
  // At most one independent observer is live for this reader pool.
  let inspecting = Promise.resolve();
  async function inspect(
    fence: PostgresStartupFence,
    signal: AbortSignal | undefined,
    observeOnly: boolean,
  ) {
    const probe = withEndpointProbe(fence.endpoint);
    if (!probe || signal?.aborted) return false;
    const port =
      Number(/^\["127\.0\.0\.1",(\d+)\]$/.exec(fence.endpoint)?.[1]) ||
      undefined;
    using link = createLinkedAbortSignal(signal ? [signal] : [], {
      timeoutMs: postgresStartupObservationTimeoutMs,
    });
    const active = link.signal;
    function localPostmaster(proof: Proof) {
      if (fence.clientPort && port && proof.direct)
        return sampleLocalPostmaster(port, proof.pid, active).catch(
          () => undefined,
        );
    }
    const recovery = inspecting
      .then(async () => {
        active.throwIfAborted();
        return probe(active, async (query) => {
          const prior = observedStartups.get(fence);
          if (observeOnly && prior) return true;
          const target = prior
            ? { backends: [prior], applicationName: fence.applicationName }
            : {
                clientPort: fence.clientPort,
                applicationName: fence.applicationName,
              };
          const read = (children?: readonly number[]) =>
            readRetirementProof(
              query,
              active,
              { ...binding, port },
              {
                ...target,
                children,
              },
            );
          const proof = await read();
          if (prior)
            return (
              prior.principal === proof.principal &&
              proof.retired &&
              (prior.server === proof.server ||
                (prior.direct &&
                  isRestartedPostmaster(prior.server, proof) &&
                  !!(await localPostmaster(proof))))
            );
          if (isBackend(proof.tagged)) {
            const witness = {
              ...proof.tagged,
              server: proof.server,
              principal: proof.principal,
              direct: false,
            };
            observedStartups.set(fence, witness);
            // Verify the local listener on both sides of a restart. A
            // forwarded localhost connection can also report a loopback address.
            witness.direct = !!(await localPostmaster(proof));
            return observeOnly;
          }
          // Absence from pg_stat_activity alone does not prove that an
          // out-of-process listener has finished forwarding startup.
          if (
            observeOnly ||
            !fence.clientPort ||
            !proof.direct ||
            !proof.retired ||
            proof.postmaster_started_ms >= fence.dialedAt
          )
            return false;
          await proveLocalRetirement(proof, port, active, read);
          return true;
        });
      })
      .catch(() => false);
    inspecting = recovery.then(() => {});
    return await recovery;
  }
  return {
    observeBackend(fence: PostgresStartupFence, signal: AbortSignal) {
      return inspect(fence, signal, true);
    },
    recoverBackend(
      fence: PostgresStartupFence,
      _confirmed?: string,
      signal?: AbortSignal,
    ) {
      return inspect(fence, signal, false);
    },
  };
}

async function lockOwner(path: string, signal: AbortSignal) {
  const fd = openSync(path, 'a', 0o600);
  try {
    // flock belongs to the open file description inherited at fd 0. Node
    // holds it across the helper's exit and the kernel releases it on crash.
    const darwin = process.platform === 'darwin';
    const args = darwin
      ? [
          '-I',
          '-c',
          'import fcntl,sys\ntry: fcntl.flock(0,fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept BlockingIOError: sys.exit(75)',
        ]
      : ['-n', '-E', '75', '0'];
    await new Promise<void>((resolve, reject) => {
      const file = darwin ? '/usr/bin/python3' : '/usr/bin/flock';
      // execFile cannot pass an inherited FD. No arguments or environment
      // from the database connection go to the helper.
      const child = spawn(file, args, {
        signal,
        timeout: 1_500,
        stdio: [fd, 'ignore', 'ignore'],
        env: { NODE_ENV: 'production' },
      });
      child.once('error', reject);
      child.once('close', (code) =>
        code === 0
          ? resolve()
          : reject(
              custodyError(
                code === 75 ? predecessorActive : predecessorUnconfirmed,
              ),
            ),
      );
    });
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Exclusive local custody of the deployment's roster slot. Remote or
 * proxied endpoints with an unconfirmed dial require upstream evidence. */
export function createAccountPgReaderCustody(
  root: string,
  owner: string,
  binding: {
    endpoints: readonly string[];
    database: string;
    user: string;
    roster: string;
  },
  withRetirementProbe: WithRetirementProbe,
) {
  const directory = join(root, '.account-pg-readers');
  const path = join(directory, `${owner}.json`);
  const temporary = `${path}.${process.pid}.tmp`;
  const scope = createHash('sha256')
    .update(JSON.stringify(binding))
    .digest('hex');
  const admission = `allrice-${owner}-admission-binding`;
  const dedicated = `allrice-${owner}-account-dedicated`;
  const stopped = new AbortController();
  const [endpoint] = binding.endpoints;
  const port =
    binding.endpoints.length === 1 && endpoint
      ? Number(/^\["127\.0\.0\.1",(\d+)\]$/.exec(endpoint)?.[1]) || undefined
      : undefined;
  let receipt: Receipt | undefined;
  let lock: number | undefined;
  let activating: Promise<void> | undefined;
  let inspecting = false;

  function persist(next: Receipt) {
    try {
      writeFileSync(temporary, JSON.stringify(next), {
        mode: 0o600,
        flush: true,
      });
      renameSync(temporary, path);
      flushDirectory(directory);
      receipt = next;
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  function previousReceipt() {
    let source: string;
    try {
      source = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const previous = JSON.parse(source) as Partial<Receipt> | null;
    if (
      (previous?.version !== 1 && previous?.version !== 2) ||
      previous.scope !== scope ||
      typeof previous.opening !== 'number' ||
      !Number.isSafeInteger(previous.opening) ||
      previous.opening < 0 ||
      !Array.isArray(previous.servers) ||
      previous.servers.some(
        (server) => typeof server !== 'string' || !server,
      ) ||
      (previous.origin !== undefined && typeof previous.origin !== 'string') ||
      (previous.version === 2 &&
        (!Array.isArray(previous.backends) ||
          !previous.backends.every(isBackend) ||
          !previous.origin ||
          !previous.principal ||
          !Array.isArray(previous.pendingBackends) ||
          previous.pendingBackends.length > previous.opening ||
          !previous.pendingBackends.every(isBackend) ||
          new Set(
            previous.pendingBackends.map(
              ({ pid, started }) => `${pid}:${started}`,
            ),
          ).size !== previous.pendingBackends.length))
    )
      throw custodyError(predecessorUnconfirmed);
    return { source, previous: previous as Receipt };
  }

  function readProof(
    query: CheckRetirement,
    active: AbortSignal,
    {
      named = true,
      ...target
    }: Omit<RetirementTarget, 'applications'> & { named?: boolean } = {},
  ) {
    return readRetirementProof(
      query,
      active,
      { ...binding, port },
      {
        ...target,
        applications: named ? [admission, dedicated] : undefined,
      },
    );
  }

  async function proveLegacyPrincipal(
    query: CheckRetirement,
    active: AbortSignal,
  ) {
    // V1 did not store OIDs. Identify the unchanged bootstrap login tuple
    // and the original default-tablespace database directory. A
    // directory created since this custody first existed is a replacement.
    const [original] = await query<
      { database_oid: number; data_dir: string }[]
    >(
      active,
      (sql) => sql`
        select d.oid::int as database_oid,
          current_setting('data_directory') as data_dir
        from pg_catalog.pg_database d, pg_catalog.pg_authid r
        where d.datname=current_database() and d.dattablespace=1663
          and r.rolname=session_user and r.oid=10 and r.xmin='1'::xid
      `,
    );
    if (!original || !isAbsolute(original.data_dir))
      throw custodyError(predecessorUnconfirmed);
    const dbBorn = statSync(
      join(original.data_dir, 'base', String(original.database_oid)),
    ).birthtimeMs;
    const custodyBorn = statSync(directory).birthtimeMs;
    if (dbBorn <= 0 || custodyBorn <= 0 || dbBorn >= custodyBorn)
      throw custodyError(predecessorUnconfirmed);
  }

  function proveLocalStartupRetirement(
    proof: Proof,
    query: CheckRetirement,
    active: AbortSignal,
    target: Parameters<typeof readProof>[2] = {},
  ) {
    return proveLocalRetirement(proof, port, active, (children) =>
      readProof(query, active, { ...target, children }),
    );
  }

  async function assertLegacyExited(signal: AbortSignal) {
    const state = await legacyReaderOwnerExited(owner, signal);
    if (state !== 'exited')
      throw custodyError(
        state === 'active' ? predecessorActive : predecessorUnconfirmed,
      );
  }

  async function activate() {
    const active = AbortSignal.any([
      stopped.signal,
      AbortSignal.timeout(7_000),
    ]);
    if (mkdirSync(directory, { recursive: true, mode: 0o700 }))
      flushDirectory(root);
    lock ??= await lockOwner(`${path}.lock`, active);
    const old = previousReceipt();
    if (old?.previous.version === 1) await assertLegacyExited(active);
    // Save the PG generation before the first opening, even if its receipt
    // never returns. A pending predecessor needs a fresh authenticated probe
    // across the local accept queue; a reused reader cannot be that witness.
    const proof = await withRetirementProbe(active, async (probe) => {
      const previous = old?.previous;
      const target = {
        backends: [
          ...(previous?.backends ?? []),
          ...(previous?.pendingBackends ?? []),
        ],
      };
      const unresolved =
        (previous?.opening ?? 0) > (previous?.pendingBackends?.length ?? 0);
      const observed = await readProof(probe, active, target);
      const servers = [
        ...(previous?.servers ?? []),
        ...(previous?.origin ? [previous.origin] : []),
      ];
      if (previous?.version === 2 && previous.principal !== observed.principal)
        throw custodyError(predecessorUnconfirmed);
      const restarted =
        previous?.version === 2 &&
        previous.origin !== undefined &&
        servers.every((server) => server === previous.origin) &&
        isRestartedPostmaster(previous.origin, observed);
      if (!restarted && servers.some((server) => server !== observed.server))
        throw custodyError(predecessorUnconfirmed);
      if (!observed.retired) throw custodyError(predecessorActive);
      // An opening on the original local postmaster still owns startup
      // custody. Only a later postmaster can retire that incomplete ledger.
      // A fully identified backend on another transport retains the existing
      // exact retirement path, without inferring anything about unknown dials.
      if (
        previous?.version === 2 &&
        previous.opening > 0 &&
        !restarted &&
        (observed.direct || unresolved)
      )
        throw custodyError(predecessorUnconfirmed);
      // Old backends, including unresolved handshakes, cannot outlive a
      // replaced local postmaster. Same-generation handshakes still need
      // the listener and child-process census below.
      if (!restarted && previous && (unresolved || previous.version === 1)) {
        if (!servers.length && previous.opening)
          throw custodyError(predecessorUnconfirmed);
        await proveLocalStartupRetirement(observed, probe, active, target);
        if (previous.version === 1) await proveLegacyPrincipal(probe, active);
      }
      return observed;
    });
    if (old) {
      const { previous } = old;
      if (previous.version === 1) await assertLegacyExited(active);
      active.throwIfAborted();
      if (readFileSync(path, 'utf8') !== old.source)
        throw custodyError(predecessorUnconfirmed);
      // Preserve the exact old bytes before atomically replacing the live
      // pointer. A crash before replacement leaves the old receipt in force.
      linkSync(path, `${path}.retired-${randomUUID()}`);
      flushDirectory(directory);
    }
    active.throwIfAborted();
    persist({
      version: 2,
      scope,
      opening: 0,
      servers: [],
      origin: proof.server,
      principal: proof.principal,
      backends: [],
      pendingBackends: [],
    });
  }

  async function ready(signal: AbortSignal) {
    signal.throwIfAborted();
    stopped.signal.throwIfAborted();
    if (receipt) return;
    activating ??= activate()
      .catch((error: unknown) => {
        const code = (error as { code?: string } | undefined)?.code;
        if (
          code === predecessorActive ||
          code?.startsWith('DATABASE_SHORT_READ_') ||
          [
            'CONNECT_TIMEOUT',
            'CONNECTION_CLOSED',
            'ECONNREFUSED',
            'ECONNRESET',
            'ENOTFOUND',
            'EAI_AGAIN',
            'ETIMEDOUT',
          ].includes(code ?? '')
        )
          throw error;
        throw custodyError(predecessorUnconfirmed);
      })
      .finally(() => {
        activating = undefined;
      });
    let abort!: ReturnType<typeof addAbortListener>;
    const cancelled = new Promise<never>((_, reject) => {
      abort = addAbortListener(signal, () => reject(signal.reason));
    });
    try {
      await Promise.race([activating, cancelled]);
      signal.throwIfAborted();
    } finally {
      abort[Symbol.dispose]();
    }
  }

  return {
    ready,
    preserve(confirmed: string) {
      const witness = JSON.parse(confirmed) as StartupWitness;
      const current = receipt;
      if (
        !current?.pendingBackends ||
        witness.server !== current.origin ||
        witness.principal !== current.principal
      )
        throw custodyError(predecessorUnconfirmed);
      if (
        current.pendingBackends.some((backend) => sameBackend(backend, witness))
      )
        return;
      if (current.pendingBackends.length >= current.opening)
        throw custodyError(predecessorUnconfirmed);
      const { pid, started } = witness;
      persist({
        ...current,
        pendingBackends: [...current.pendingBackends, { pid, started }],
      });
    },
    opening() {
      if (!receipt) throw custodyError(predecessorUnconfirmed);
      persist({ ...receipt, opening: receipt.opening + 1 });
      return (proof?: string, retired?: true) => {
        if (
          !receipt?.backends ||
          !receipt.pendingBackends ||
          receipt.opening < 1
        )
          throw custodyError(predecessorUnconfirmed);
        const witness = proof
          ? (JSON.parse(proof) as StartupWitness)
          : undefined;
        if (
          witness &&
          (witness.server !== receipt.origin ||
            witness.principal !== receipt.principal)
        )
          throw custodyError(predecessorUnconfirmed);
        const backends = witness
          ? receipt.backends.filter(
              (backend) =>
                !witness.retired.some((retired) =>
                  sameBackend(backend, retired),
                ),
            )
          : receipt.backends;
        if (witness && !retired)
          backends.push({ pid: witness.pid, started: witness.started });
        persist({
          ...receipt,
          opening: receipt.opening - 1,
          backends,
          pendingBackends: receipt.pendingBackends.filter(
            (backend) => !witness || !sameBackend(backend, witness),
          ),
          servers: witness ? [witness.server] : receipt.servers,
        });
      };
    },
    async server(sql: postgres.Sql) {
      const current = receipt;
      if (!current?.backends) throw custodyError(predecessorUnconfirmed);
      const checked = current.backends;
      const [row] = await sql<
        (Backend & {
          server: string;
          principal: string;
          application: string;
          retired: Backend[];
        })[]
      >`
        select ${postgresServer(sql)} as server, ${loginPrincipal(sql)} as principal,
          pid, ${backendStart(sql)} as started,
          current_setting('application_name') as application,
          coalesce((
            select pg_catalog.json_agg(prior)
            from pg_catalog.jsonb_to_recordset(${JSON.stringify(checked)}::text::jsonb)
              as prior(pid int, started text)
            where not exists (select from pg_catalog.pg_stat_activity
              where pid=prior.pid
                and (backend_start is null or ${backendStart(sql)}=prior.started))
          ), '[]'::json) as retired
        from pg_catalog.pg_stat_activity where pid=pg_backend_pid()
          and current_database()=${binding.database} and session_user=${binding.user}
      `;
      if (
        !row ||
        !isBackend(row) ||
        row.server !== current.origin ||
        row.principal !== current.principal ||
        (row.application !== admission && row.application !== dedicated)
      )
        throw custodyError(predecessorUnconfirmed);
      const { server, principal, pid, started, retired } = row;
      return JSON.stringify({ server, principal, pid, started, retired });
    },
    async recover(
      fence: PostgresStartupFence,
      confirmed?: string,
      signal?: AbortSignal,
    ) {
      if (
        inspecting ||
        stopped.signal.aborted ||
        signal?.aborted ||
        (!confirmed &&
          (!fence.clientPort ||
            !port ||
            !['darwin', 'linux'].includes(process.platform)))
      )
        return false;
      using link = createLinkedAbortSignal(
        signal ? [stopped.signal, signal] : [stopped.signal],
        { timeoutMs: 3_000 },
      );
      const active = link.signal;
      inspecting = true;
      try {
        if (!receipt) await ready(active);
        const current = receipt;
        if (!current) return false;
        const witness = confirmed
          ? (JSON.parse(confirmed) as StartupWitness)
          : undefined;
        const target = witness
          ? {
              named: false,
              backends: [{ pid: witness.pid, started: witness.started }],
            }
          : { named: false, clientPort: fence.clientPort };
        return await withRetirementProbe(active, async (query) => {
          const proof = await readProof(query, active, target);
          if (
            !proof.retired ||
            proof.server !== current.origin ||
            proof.principal !== current.principal
          )
            return false;
          if (witness)
            return (
              witness.server === proof.server &&
              witness.principal === proof.principal
            );
          // Verify the original configured listener existed before this dial.
          // Only an exact direct port + accept/child census prove exit.
          if (proof.postmaster_started_ms >= fence.dialedAt) return false;
          await proveLocalStartupRetirement(proof, query, active, target);
          return true;
        });
      } catch {
        return false;
      } finally {
        inspecting = false;
      }
    },
    async close(retired: boolean) {
      stopped.abort(Error('DATABASE_SHORT_READS_CLOSED'));
      await activating?.catch(() => {});
      try {
        const current = receipt;
        if (retired && current?.opening === 0) {
          // A proxy may keep and rename a backend after our socket closes.
          // Keep the durable records until the original PG sees those PIDs gone.
          const signal = AbortSignal.timeout(3_000);
          const cleared = await withRetirementProbe(signal, async (query) => {
            const proof = await readProof(query, signal, {
              backends: current.backends,
            });
            return (
              proof.retired &&
              proof.server === current.origin &&
              proof.principal === current.principal
            );
          }).catch(() => false);
          if (cleared) {
            rmSync(path);
            flushDirectory(directory);
          }
        }
      } finally {
        if (lock !== undefined) closeSync(lock);
      }
    },
  };
}
