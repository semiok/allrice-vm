import { readFile, readdir, readlink } from 'node:fs/promises';

function disappeared(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT' ||
    (error as NodeJS.ErrnoException).code === 'ESRCH';
}

export function parseLinuxProcessStat(raw: string, pid: number) {
  const boundary = raw.lastIndexOf(') ');
  const fields = raw.slice(boundary + 2).trim().split(/\s+/);
  const [state, parent] = fields;
  const start = fields[19];
  if (!raw.startsWith(pid + ' (') || boundary < 0 || !state ||
      !/^\d+$/.test(parent ?? '') || !/^\d+$/.test(start ?? ''))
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
      const status = await read(base + '/status');
      const uid = Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]);
      if (!Number.isInteger(uid)) throw Error('LINUX_PROCESS_UID_UNKNOWN');
      if (!options.allUsers && uid !== self) continue;
      const before = parseLinuxProcessStat(await read(base + '/stat'), pid);
      const live = before.state !== 'Z' && before.state !== 'X';
      const argv = live ? (await read(base + '/cmdline')).split('\0').slice(0, -1) : [];
      const environment = options.environment && live && argv.length
        ? (await read(base + '/environ')).split('\0')
        : undefined;
      const executable = argv.length && !options.allUsers ? await readlink(base + '/exe') : undefined;
      const cgroup = await read(base + '/cgroup');
      const after = parseLinuxProcessStat(await read(base + '/stat'), pid);
      if (before.start !== after.start || before.parent !== after.parent)
        throw Error('LINUX_PROCESS_IDENTITY_CHANGED');
      result.push({ pid, uid, live, parent: after.parent, start: after.start, argv, environment, executable, cgroup });
    } catch (error) {
      if (!disappeared(error)) throw error;
      // A missing exe of a still-live process is unknown, even with hidepid.
      if (await read(base + '/stat').then(() => true, (cause) => {
        if (!disappeared(cause)) throw cause;
        return false;
      })) throw Error('LINUX_PROCESS_IDENTITY_UNKNOWN');
    }
  }
  if (!(await read('/proc/sys/kernel/random/boot_id')).includes(boot.trim()) ||
      !result.some(({ pid }) => pid === process.pid))
    throw Error('LINUX_PROCESS_SCOPE_UNKNOWN');
  return result;
}
