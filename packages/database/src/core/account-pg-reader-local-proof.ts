import { execFile } from 'node:child_process';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { readLinuxProcesses } from '@allrice/person-vm';
import { promisify } from 'node:util';

async function osRead(file: string, args: string[], signal: AbortSignal) {
  const { stdout, stderr } = await promisify(execFile)(file, args, {
    env: { LC_ALL: 'C', NODE_ENV: 'production' },
    signal,
    timeout: 1_500,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (stderr) throw Error('ACCOUNT_PG_READER_LOCAL_PROOF_UNAVAILABLE');
  return stdout.trim().split('\n');
}

async function processes(signal: AbortSignal, environment = false) {
  if (process.platform === 'linux')
    return (await readLinuxProcesses(signal, {
      environment, allUsers: !environment,
    })).map(({ pid, parent, uid, live, argv, environment: owner }) => ({
      pid, parent, uid, live,
      command: environment
        ? [...argv, ...(owner ?? []).filter((entry) => entry.startsWith('ALLRICE_ACCOUNT_PG_READER_OWNER='))].join(' ')
        : argv[0]?.split('/').at(-1) ?? '',
    }));
  const rows = await osRead(
    '/bin/ps',
    [
      environment ? '-axEww' : '-axww',
      '-o',
      environment
        ? 'pid=,ppid=,uid=,state=,command='
        : 'pid=,ppid=,uid=,state=,ucomm=',
    ],
    signal,
  );
  return rows.map((row) => {
    const fields = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(row);
    if (!fields) throw Error('ACCOUNT_PG_READER_LOCAL_PROOF_UNAVAILABLE');
    return {
      pid: Number(fields[1]),
      parent: Number(fields[2]),
      uid: Number(fields[3]),
      live: !fields[4]!.startsWith('Z'),
      command: fields[5]!.trimEnd(),
    };
  });
}

/** V1 predates process receipts. M1 launches export the owner before exec.
 * Require a census that can see this same launch environment and its UID. */
export async function legacyReaderOwnerExited(
  owner: string,
  signal: AbortSignal,
) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return 'unknown';
  const marker = `ALLRICE_ACCOUNT_PG_READER_OWNER=${owner}`;
  const rows = await processes(signal, true);
  const sameOwner = (command: string) =>
    command.toLowerCase().split(/\s+/).includes(marker.toLowerCase());
  const self = rows.find((row) => row.pid === process.pid);
  if (!self || !sameOwner(self.command) || self.uid !== process.getuid?.())
    return 'unknown';
  const workerEntry =
    /(?:^|\s)(?:\S+\/)?apps\/worker\/(?:dist\/index\.js|src\/index\.ts)(?:\s|$)/;
  // The release loader supplies the same owner environment to Web. Only
  // the exact managed Web entrypoint is disjoint from reader custody.
  const webEntry =
    /^(?:\S+\/)?node(?:js)?\s+\S*\/apps\/web\/server\.mjs(?:\s|$)/;
  const parents = new Map(rows.map(({ pid, parent }) => [pid, parent]));
  function currentWorkerTree(pid: number) {
    let current = pid;
    for (let depth = 0; current && depth < rows.length; depth++) {
      if (current === process.pid) return true;
      current = parents.get(current) ?? 0;
    }
    return false;
  }
  return rows.some(
    (row) =>
      row.pid !== self.pid &&
      row.uid === self.uid &&
      row.live &&
      !webEntry.test(row.command) &&
      ((sameOwner(row.command) &&
        (workerEntry.test(row.command) || !currentWorkerTree(row.pid))) ||
        (!/\bALLRICE_ACCOUNT_PG_READER_OWNER=[0-9a-f-]{36}(?:\s|$)/i.test(
          row.command,
        ) &&
          workerEntry.test(row.command))),
  )
    ? 'active'
    : 'exited';
}

/** The witness backend must have authenticated on a fresh direct connection
 * after the old dialers closed. M1 accepts completed loopback connections in
 * queue order, so the postmaster has already accepted any earlier startup.
 * The process census includes children still invisible in pg_stat_activity. */
export async function sampleLocalPostmaster(
  port: number,
  backendPid: number,
  signal: AbortSignal,
) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return;
  const rows = await processes(signal);
  const parent = rows.find(({ pid }) => pid === backendPid)?.parent;
  if (
    !parent ||
    !rows.some(
      ({ pid, uid, command, live }) =>
        pid === parent &&
        (process.platform === 'linux' || uid === process.getuid?.()) &&
        command === 'postgres' &&
        live,
    )
  )
    return;
  if (process.platform === 'linux') {
    try {
      const tables = await Promise.all(['/proc/net/tcp', '/proc/net/tcp6'].map((path) =>
        readFile(path, { encoding: 'utf8', signal }),
      ));
      const inodes = tables.flatMap((table) => {
        if (!table.includes('local_address')) throw Error('PG_LISTENERS_UNKNOWN');
        return table.split('\n').slice(1).flatMap((line) => {
          const fields = line.trim().split(/\s+/);
          return fields[3] === '0A' && Number.parseInt(fields[1]?.split(':')[1] ?? '', 16) === port
            ? [`socket:[${fields[9]}]`] : [];
        });
      });
      const directory = `/proc/${parent}/fd`;
      const descriptors = await readdir(directory);
      const owned = new Set(await Promise.all(descriptors.map((fd) => readlink(directory + '/' + fd))));
      if (!inodes.length || inodes.some((inode) => !owned.has(inode))) return;
    } catch {
      signal.throwIfAborted();
      return;
    }
  } else {
    const listen = await osRead(
      '/usr/sbin/lsof',
      ['-nP', '-Fp', `-iTCP:${port}`, '-sTCP:LISTEN'],
      signal,
    );
    const owners = listen.filter((line) => /^p\d+$/.test(line));
    if (owners.length !== 1 || owners[0] !== `p${parent}`) return;
  }
  return {
    parent,
    children: rows
      .filter((row) => row.parent === parent && row.live)
      .map(({ pid }) => pid),
  };
}

export async function childrenExited(
  parent: number,
  pids: readonly number[],
  signal: AbortSignal,
) {
  return (
    !pids.length ||
    !(await processes(signal)).some(
      (row) => row.live && row.parent === parent && pids.includes(row.pid),
    )
  );
}
