import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type postgresType from '../../packages/database/node_modules/postgres/types/index.d.ts';
import { check, tracePattern } from './contracts.ts';
import type { Probe } from './contracts.ts';
import { cleanEnv, exec, freePort, launch } from './sandbox.ts';

const requireDatabase = createRequire(
  new URL('../../packages/database/package.json', import.meta.url),
);
const postgres = requireDatabase('postgres') as typeof postgresType;

export type CommitMark = {
  stage: string;
  atEpochMs: number;
  backendPid: number;
  claim?: string;
};

export type A4Observation = {
  commits: CommitMark[];
  state: string;
  claims: number;
  enqueueToClaimMs?: number;
  enqueueToFirstClaimMs?: number;
};

export function dispatchClaim<
  T extends { stage: string; claimId: string | null },
>(rows: T[]) {
  const accepted = rows.findLastIndex(
    ({ stage }) => stage === 'a4.native_receipt_commit',
  );
  if (accepted < 0 || !rows[accepted]?.claimId) return;
  const claimId = rows[accepted].claimId;
  const armed = rows
    .slice(0, accepted)
    .findLastIndex(
      (row) => row.stage === 'a4.arm_commit' && row.claimId === claimId,
    );
  if (armed >= 0)
    return rows
      .slice(0, armed)
      .findLast(
        (row) => row.stage === 'a4.claim_commit' && row.claimId === claimId,
      );
}

export type ConnectionWindow = {
  before: number;
  opened: number;
  closed: number;
  after: number;
  physical: number;
  peak: number;
};

type ConnectionEvent = { session: string; opened: boolean };

function connectionEvents(text: string, database: string) {
  const events: ConnectionEvent[] = [];
  for (const line of text.split('\n')) {
    const [session, pid, db, app, , message] = line.split('|');
    if (
      db !== database ||
      app === 'bench-observer' ||
      message?.endsWith(' application_name=bench-observer') ||
      !session ||
      !/^\d+$/u.test(pid ?? '')
    )
      continue;
    if (message?.startsWith('LOG:  connection authorized:'))
      events.push({ session, opened: true });
    if (message?.startsWith('LOG:  disconnection:'))
      events.push({ session, opened: false });
  }
  return events;
}

export function connectionWindow(
  beforeLog: string,
  afterLog: string,
  database: string,
): ConnectionWindow {
  check(afterLog.startsWith(beforeLog), 'pg-connection-log-rotation');
  const active = new Set<string>();
  const apply = ({ session, opened }: ConnectionEvent) =>
    opened ? active.add(session) : active.delete(session);
  for (const event of connectionEvents(beforeLog, database)) apply(event);
  const before = active.size;
  const physical = new Set(active);
  let opened = 0,
    closed = 0,
    peak = before;
  for (const event of connectionEvents(
    afterLog.slice(beforeLog.length),
    database,
  )) {
    if (event.opened) {
      check(!physical.has(event.session), 'pg-connection-id-reused');
      physical.add(event.session);
      opened++;
    } else if (active.has(event.session)) closed++;
    apply(event);
    peak = Math.max(peak, active.size);
  }
  return {
    before,
    opened,
    closed,
    after: active.size,
    physical: physical.size,
    peak,
  };
}

export async function startPostgres(
  root: string,
  pgBin: string,
  runId: string,
  signal: AbortSignal,
  probe: Probe = 'heavy',
) {
  check(tracePattern.test(runId), 'pg-run-id');
  const directory = join(root, 'pg');
  const data = join(directory, 'data');
  const passwordFile = join(directory, 'password');
  const log = join(directory, 'postgres.log');
  await mkdir(directory, { mode: 0o700 });
  const env = await cleanEnv(root);
  const password = randomBytes(32).toString('hex');
  const user = 'qa_bench_' + runId.slice(0, 16);
  const database = 'bench42_' + runId;
  await writeFile(passwordFile, password + '\n', { mode: 0o600 });
  const port = await freePort();
  const connectionString =
    'postgres://' + user + ':' + password + '@127.0.0.1:' + port;
  await exec(
    join(pgBin, 'initdb'),
    [
      '-D',
      data,
      '-U',
      user,
      '-A',
      'scram-sha-256',
      '--pwfile',
      passwordFile,
      '--locale=C',
      '--encoding=UTF8',
    ],
    { env, timeout: 60_000, signal },
  );
  await appendFile(
    join(data, 'postgresql.conf'),
    [
      '',
      "listen_addresses = '127.0.0.1'",
      "unix_socket_directories = ''",
      "timezone = 'UTC'",
      "log_timezone = 'UTC'",
      'port = ' + port,
      'track_commit_timestamp = on',
      'log_connections = ' + (probe === 'heavy' ? 'on' : 'off'),
      'log_disconnections = ' + (probe === 'heavy' ? 'on' : 'off'),
      'log_lock_waits = ' + (probe === 'heavy' ? 'on' : 'off'),
      "log_line_prefix = '%c|%p|%d|%a|%m|'",
      'logging_collector = off',
      'log_statement = none',
      'log_min_error_statement = panic',
      '',
    ].join('\n'),
  );
  const server = await launch(join(pgBin, 'postgres'), ['-D', data], {
    cwd: directory,
    env,
    logPath: log,
  });
  const configure = (url: string) =>
    postgres(url, {
      max: 1,
      connect_timeout: 2,
      connection: { application_name: 'bench-observer' },
      onnotice: () => {},
    });
  const admin = configure(connectionString + '/postgres');
  const url = connectionString + '/' + database;
  let db: ReturnType<typeof postgres> | undefined;
  async function close() {
    try {
      await db?.end({ timeout: 3 });
    } finally {
      try {
        await admin.end({ timeout: 3 });
      } finally {
        try {
          // Fast shutdown joins all backends even if an owner left a connection.
          if (server.alive())
            await exec(
              join(pgBin, 'pg_ctl'),
              ['-D', data, '-m', 'fast', '-w', '-t', '15', 'stop'],
              { env, timeout: 20_000 },
            );
        } finally {
          await server.close();
        }
        check(!server.alive(), 'pg-shutdown-unconfirmed');
      }
    }
  }
  try {
    const ready = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    for (;;) {
      ready.throwIfAborted();
      check(server.alive(), 'pg-exited');
      const [row] = await admin<
        { root: string; enabled: string; version: string }[]
      >`
        select current_setting('data_directory') root,
          current_setting('track_commit_timestamp') enabled,
          current_setting('server_version_num') version`.catch(() => []);
      if (row) {
        check(
          row.root === data &&
            row.enabled === 'on' &&
            /^17\d{4}$/u.test(row.version),
          'pg-cluster-identity',
        );
        break;
      }
      await delay(75, undefined, { signal: ready });
    }
    await admin.unsafe('create database "' + database + '"');
    db = configure(url);
    const observer = db;
    const [version] = await observer<
      { server_version: string }[]
    >`show server_version`;
    return {
      url,
      version: version?.server_version ?? '17',
      async install() {
        const sql = await readFile(
          new URL('./observe-a4.sql', import.meta.url),
          'utf8',
        );
        await observer.begin((tx) => tx.unsafe(sql));
      },
      async register(personId: string, runId: string) {
        const [person] = await observer<{ id: string }[]>`
          select id from allrice_users where id=${personId} and status='active'
            and email=${'qa-bench-' + runId + '@example.invalid'}
            and (username is null or username=${'qa-bench-' + runId})`;
        check(person, 'pg-synthetic-identity-unconfirmed');
        await observer`insert into bench_42_observation.people (person_id)
          values (${person.id}) on conflict do nothing`;
      },
      async observe(
        personId: string,
        session: string,
        request: string,
      ): Promise<A4Observation | undefined> {
        return observer.begin('read only', async (tx) => {
          const [row] = await tx<{ id: string; state: string }[]>`
            select id,state from allrice_d_entry_task_queue
            where person_id=${personId} and native_session_id=${session} and request_id=${request} and source='prompt'`;
          if (!row) return;
          const rows = await tx<(CommitMark & { claimId: string | null })[]>`
            select stage, claim_id "claimId", backend_pid "backendPid",
              (1000 * extract(epoch from pg_xact_commit_timestamp(e.xmin)))::double precision "atEpochMs"
            from bench_42_observation.events e where task_id=${row.id} and person_id=${personId}
              and native_session_id=${session} and request_id=${request} order by ordinal`;
          check(
            rows.every(({ atEpochMs }) => Number.isFinite(atEpochMs)),
            'pg-commit-witness-unavailable',
          );
          const enqueued = rows.find(
            ({ stage }) => stage === 'a4.enqueue_commit',
          );
          const claims = rows.filter(
            ({ stage }) => stage === 'a4.claim_commit',
          );
          const taken = dispatchClaim(rows);
          const span = (claim?: CommitMark) => {
            if (!enqueued || !claim) return;
            check(
              claim.atEpochMs >= enqueued.atEpochMs,
              'pg-commit-clock-order',
            );
            return claim.atEpochMs - enqueued.atEpochMs;
          };
          return {
            state: row.state,
            claims:
              claims.length +
              rows.filter(({ stage }) => stage === 'a4.recovery_claim_commit')
                .length,
            enqueueToClaimMs: span(taken),
            enqueueToFirstClaimMs: span(claims[0]),
            commits: rows.map(({ stage, atEpochMs, backendPid, claimId }) => ({
              stage,
              atEpochMs,
              backendPid,
              claim: claimId
                ? createHash('sha256')
                    .update(claimId)
                    .digest('hex')
                    .slice(0, 16)
                : undefined,
            })),
          };
        });
      },
      async logSnapshot() {
        const text = await readFile(log, 'utf8');
        return text.slice(0, text.lastIndexOf('\n') + 1);
      },
      connections: (before: string, after: string) =>
        connectionWindow(before, after, database),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export type BenchPostgres = Awaited<ReturnType<typeof startPostgres>>;
