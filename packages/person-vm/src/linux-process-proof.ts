import { readFile, readdir, readlink } from 'node:fs/promises';

function disappeared(error: unknown) {
  return (
    (error as NodeJS.ErrnoException).code === 'ENOENT' ||
    (error as NodeJS.ErrnoException).code === 'ESRCH'
  );
}

function linuxUids(status: string) {
  const row =
    /^Uid:[^\S\n]+(\d+)[^\S\n]+(\d+)[^\S\n]+(\d+)[^\S\n]+(\d+)[^\S\n]*$/m.exec(
      status,
    );
  if (!row) throw Error('LINUX_PROCESS_UID_UNKNOWN');
  return row.slice(1).map(Number);
}

function isStorageSudo(argv: readonly string[]) {
  const [binary, noninteractive, ...tail] = argv;
  const command = tail[0] === '--' ? tail.slice(1) : tail;
  return (
    ['sudo', '/usr/bin/sudo', '/bin/sudo'].includes(binary ?? '') &&
    noninteractive === '-n' &&
    command[0] === '/usr/local/libexec/allrice-storage-linux' &&
    command
      .slice(1)
      .every(
        (arg) =>
          !arg.endsWith('/apps/worker/dist/index.js') &&
          !arg.endsWith('/apps/worker/src/index.ts'),
      )
  );
}

export function parseLinuxProcessStat(raw: string, pid: number) {
  const boundary = raw.lastIndexOf(') ');
  const fields = raw
    .slice(boundary + 2)
    .trim()
    .split(/\s+/);
  const [state, parent] = fields;
  const start = fields[19];
  if (
    !raw.startsWith(pid + ' (') ||
    boundary < 0 ||
    !state ||
    !/^\d+$/.test(parent ?? '') ||
    !/^\d+$/.test(start ?? '')
  )
    throw Error('LINUX_PROCESS_IDENTITY_UNKNOWN');
  return { state, parent: Number(parent), start: start! };
}

export async function readLinuxProcesses(
  signal: AbortSignal,
  options: { environment?: boolean; allUsers?: boolean } = {},
) {
  const self = process.getuid?.();
  if (self === undefined) throw Error('LINUX_PROCESS_IDENTITY_UNKNOWN');
  const read = (path: string) => readFile(path, { encoding: 'utf8', signal });
  const boot = await read('/proc/sys/kernel/random/boot_id');
  const result = [];
  for (const name of await readdir('/proc')) {
    signal.throwIfAborted();
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const base = '/proc/' + name;
    try {
      const uids = linuxUids(await read(base + '/status'));
      const uid = uids[0]!;
      if (!options.allUsers && !uids.includes(self)) continue;
      const before = parseLinuxProcessStat(await read(base + '/stat'), pid);
      const live = before.state !== 'Z' && before.state !== 'X';
      const argv = live
        ? (await read(base + '/cmdline')).split('\0').slice(0, -1)
        : [];
      const privilegedStorage =
        !options.allUsers &&
        uid === self &&
        // sudo may temporarily restore the caller's effective UID while
        // keeping its saved root UID and protected procfs entries.
        uids.slice(1).some((id) => id === 0) &&
        self !== 0 &&
        isStorageSudo(argv);
      const environment =
        options.environment && live && argv.length && !privilegedStorage
          ? (await read(base + '/environ')).split('\0')
          : undefined;
      const executable =
        argv.length && !options.allUsers && !privilegedStorage
          ? await readlink(base + '/exe')
          : undefined;
      const cgroup = await read(base + '/cgroup');
      const after = parseLinuxProcessStat(await read(base + '/stat'), pid);
      if (
        before.start !== after.start ||
        before.parent !== after.parent ||
        linuxUids(await read(base + '/status')).some((id, i) => id !== uids[i])
      )
        throw Error('LINUX_PROCESS_IDENTITY_CHANGED');
      result.push({
        pid,
        uid,
        live,
        parent: after.parent,
        start: after.start,
        argv,
        environment,
        executable,
        cgroup,
      });
    } catch (error) {
      if (!disappeared(error)) throw error;
      // A missing exe of a still-live process is unknown, even with hidepid.
      if (
        await read(base + '/stat').then(
          () => true,
          (cause) => {
            if (!disappeared(cause)) throw cause;
            return false;
          },
        )
      )
        throw Error('LINUX_PROCESS_IDENTITY_UNKNOWN');
    }
  }
  if (
    !(await read('/proc/sys/kernel/random/boot_id')).includes(boot.trim()) ||
    !result.some(({ pid }) => pid === process.pid)
  )
    throw Error('LINUX_PROCESS_SCOPE_UNKNOWN');
  return result;
}
