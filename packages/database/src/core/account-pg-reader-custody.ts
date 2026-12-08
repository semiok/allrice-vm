import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';

const predecessorUnconfirmed = 'ACCOUNT_PG_READER_PREDECESSOR_UNCONFIRMED';
const predecessorActive = 'ACCOUNT_PG_READER_PREDECESSOR_ACTIVE';
const recordSchema = 1;

type Receipt = {
  version: typeof recordSchema;
  scope: string;
  opening: number;
  servers: string[];
};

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

/** The deployment owns exclusive custody of each roster slot. This receipt
 * carries retirement evidence across process restarts of that owner. */
export function createAccountPgReaderCustody(
  root: string,
  owner: string,
  binding: {
    endpoints: readonly string[];
    database: string;
    user: string;
    roster: string;
  },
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
  let receipt: Receipt | undefined;
  let activating: Promise<void> | undefined;

  function persist(next: Receipt) {
    if (mkdirSync(directory, { recursive: true, mode: 0o700 }))
      flushDirectory(root);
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
      previous?.version !== recordSchema ||
      previous.scope !== scope ||
      previous.opening !== 0 ||
      !Array.isArray(previous.servers) ||
      previous.servers.some((server) => typeof server !== 'string' || !server)
    )
      throw Error(predecessorUnconfirmed);
    return previous.servers;
  }

  type CheckRetirement = (
    signal: AbortSignal,
    query: (sql: postgres.ISql) => postgres.PendingQuery<
      {
        same_server: boolean;
        retired: boolean;
      }[]
    >,
  ) => PromiseLike<readonly { same_server: boolean; retired: boolean }[]>;

  async function activate(checkRetirement: CheckRetirement) {
    const servers = previousReceipt();
    if (servers?.length) {
      // A probe on a different backend server cannot certify retirement.
      if (servers.length !== 1) throw Error(predecessorUnconfirmed);
      const [result] = await checkRetirement(
        stopped.signal,
        (sql) => sql`
        select ${postgresServer(sql)} = ${servers[0]!} as same_server,
          not exists (
            select from pg_catalog.pg_stat_activity
            where datname = current_database() and usename = session_user
              and application_name in (${admission}, ${dedicated})
          ) as retired
      `,
      );
      if (!result?.same_server) throw Error(predecessorUnconfirmed);
      if (!result.retired) throw Error(predecessorActive);
    }
    stopped.signal.throwIfAborted();
    persist({ version: recordSchema, scope, opening: 0, servers: [] });
  }

  return {
    async ready(signal: AbortSignal, checkRetirement: CheckRetirement) {
      signal.throwIfAborted();
      stopped.signal.throwIfAborted();
      if (receipt) return;
      activating ??= activate(checkRetirement).finally(() => {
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
      if (!receipt) throw Error(predecessorUnconfirmed);
      persist({ ...receipt, opening: receipt.opening + 1 });
      return (server?: string) => {
        if (!receipt) throw Error(predecessorUnconfirmed);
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
        throw Error(predecessorUnconfirmed);
      return row.server;
    },
    async close(retired: boolean) {
      stopped.abort(Error('DATABASE_SHORT_READS_CLOSED'));
      await activating?.catch(() => {});
      if (retired && receipt?.opening === 0) rmSync(path);
    },
  };
}
