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
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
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

type Receipt = {
  version: 1 | 2;
  scope: string;
  opening: number;
  servers: string[];
  origin?: string;
  principal?: string;
};

type Proof = {
  server: string;
  pid: number;
  direct: boolean;
  principal: string;
  same_principal: boolean;
  retired: boolean;
  unregistered: number[];
};

type CheckRetirement = <Rows extends postgres.Row[]>(
  signal: AbortSignal,
  query: (sql: postgres.ISql) => postgres.PendingQuery<Rows>,
) => PromiseLike<readonly Rows[number][]>;
type WithRetirementProbe = <T>(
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
      (previous.origin !== undefined && typeof previous.origin !== 'string')
    )
      throw custodyError(predecessorUnconfirmed);
    return { source, previous: previous as Receipt };
  }

  async function readProof(
    query: CheckRetirement,
    active: AbortSignal,
    pids: readonly number[] = [],
    clientPort?: number,
  ) {
    const [proof] = await query<Proof[]>(
      active,
      (sql) => sql`
      select ${postgresServer(sql)} as server,
        pg_catalog.pg_backend_pid() as pid,
        pg_catalog.json_build_array(
          (select oid from pg_catalog.pg_database where datname=current_database()),
          (select oid from pg_catalog.pg_roles where rolname=session_user)
        )::text as principal,
        current_database()=${binding.database} and session_user=${binding.user} as same_principal,
        (host(inet_server_addr())='127.0.0.1' and inet_server_port()=${port ?? 0}) is true as direct,
        not exists (
          select from pg_catalog.pg_stat_activity
          where (${clientPort ?? null}::int is not null and client_addr='127.0.0.1'
                  and client_port=${clientPort ?? null})
            or (${clientPort ?? null}::int is null and datname=current_database()
                  and usename=session_user and application_name in (${admission}, ${dedicated}))
        ) as retired,
        array(select child from unnest(${pids.length ? [...pids] : []}::int[]) as child
          where not exists (
            select from pg_catalog.pg_stat_activity a
            where a.pid=child and (
              (a.backend_type not in ('client backend','walsender') and a.datname is null)
              or (a.datname is not null and a.usename is not null and
                (a.datname<>current_database() or a.usename<>session_user or a.application_name<>''))
            )
          )
        ) as unregistered
    `,
    );
    if (!proof?.server || !proof.same_principal)
      throw custodyError(predecessorUnconfirmed);
    return proof;
  }

  async function proveLocalRetirement(
    proof: Proof,
    query: CheckRetirement,
    active: AbortSignal,
    clientPort?: number,
  ) {
    if (!port || !proof.direct) throw custodyError(predecessorUnconfirmed);
    const local = await sampleLocalPostmaster(port, proof.pid, active);
    if (!local) throw custodyError(predecessorUnconfirmed);
    const final = await readProof(query, active, local.children, clientPort);
    if (
      !final.direct ||
      final.server !== proof.server ||
      final.principal !== proof.principal
    )
      throw custodyError(predecessorUnconfirmed);
    if (!final.retired) throw custodyError(predecessorActive);
    if (!(await childrenExited(local.parent, final.unregistered, active)))
      throw custodyError(predecessorUnconfirmed);
  }

  async function assertLegacyExited(signal: AbortSignal) {
    const state = await legacyReaderOwnerExited(owner, signal);
    if (state !== 'exited')
      throw custodyError(
        state === 'active' ? predecessorActive : predecessorUnconfirmed,
      );
  }

  async function activate(query: CheckRetirement) {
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
    const verify = async (probe: CheckRetirement) => {
      const observed = await readProof(probe, active);
      const previous = old?.previous;
      const servers = [
        ...(previous?.servers ?? []),
        ...(previous?.origin ? [previous.origin] : []),
      ];
      if (
        servers.some((server) => server !== observed.server) ||
        (previous?.version === 2 && previous.principal !== observed.principal)
      )
        throw custodyError(predecessorUnconfirmed);
      if (!observed.retired) throw custodyError(predecessorActive);
      if (previous?.opening) {
        if (!servers.length) throw custodyError(predecessorUnconfirmed);
        await proveLocalRetirement(observed, probe, active);
      }
      return observed;
    };
    const proof = old?.previous.opening
      ? await withRetirementProbe(active, verify)
      : await verify(query);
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
    });
  }

  return {
    async ready(signal: AbortSignal, checkRetirement: CheckRetirement) {
      signal.throwIfAborted();
      stopped.signal.throwIfAborted();
      if (receipt) return;
      activating ??= activate(checkRetirement)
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
    },
    opening() {
      if (!receipt) throw custodyError(predecessorUnconfirmed);
      persist({ ...receipt, opening: receipt.opening + 1 });
      return (server?: string) => {
        if (!receipt) throw custodyError(predecessorUnconfirmed);
        persist({
          ...receipt,
          opening: receipt.opening - 1,
          servers:
            server && !receipt.servers.includes(server)
              ? [...receipt.servers, server]
              : receipt.servers,
        });
      };
    },
    async server(sql: postgres.Sql) {
      const [row] = await sql<{ server: string; application: string }[]>`
        select ${postgresServer(sql)} as server,
          pg_catalog.current_setting('application_name') as application
      `;
      if (
        !row?.server ||
        (row.application !== admission && row.application !== dedicated)
      )
        throw custodyError(predecessorUnconfirmed);
      return row.server;
    },
    async recover(clientPort: number | undefined) {
      if (
        !port ||
        !clientPort ||
        !receipt?.origin ||
        inspecting ||
        process.platform !== 'darwin' ||
        stopped.signal.aborted
      )
        return false;
      const active = AbortSignal.any([
        stopped.signal,
        AbortSignal.timeout(3_000),
      ]);
      inspecting = true;
      try {
        const { origin, principal } = receipt;
        return await withRetirementProbe(active, async (query) => {
          const proof = await readProof(query, active, [], clientPort);
          if (
            !proof.retired ||
            proof.server !== origin ||
            proof.principal !== principal
          )
            return false;
          await proveLocalRetirement(proof, query, active, clientPort);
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
        if (retired && receipt?.opening === 0) {
          rmSync(path);
          flushDirectory(directory);
        }
      } finally {
        if (lock !== undefined) closeSync(lock);
      }
    },
  };
}
