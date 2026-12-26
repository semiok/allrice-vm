import { spawn, type ChildProcess } from 'node:child_process';
import { addAbortListener } from 'node:events';
import {
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statfsSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import process from 'node:process';
import type { Duplex, Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { linuxEmployeeSeccomp } from './linux-employee-seccomp.ts';
import type { PersonVmBinding } from './contract.ts';
import {
  checkLinuxEmployeeSources,
  denyLinuxEmployee,
  LINUX_EMPLOYEE_GUEST,
  type LinuxEmployeeRuntimeSeal,
  linuxAccountAttachmentView,
  LinuxEmployeeAuditJoinUnconfirmed,
  openLinuxEmployeeBwrap,
  type LinuxEmployeeLayout,
  pinLinuxEmployeeWorkspace,
} from './linux-employee-layout.ts';

type View = 'shared' | 'capabilities';
type ReadView = 'workspace' | 'account-employees' | View;
type Files = 'native-file' | 'attachment' | 'delivery';

/** Requests carry no employee identity, host path, environment or FDs. */
export type LinuxEmployeeRequest =
  | Readonly<{ entry: 'shell'; command: string; readOnly?: boolean }>
  | Readonly<{ entry: 'pty'; readOnly?: boolean }>
  | Readonly<{ entry: 'mcp'; path: string }>
  | Readonly<{ entry: Files; view: ReadView; path: string }>
  | Readonly<{ entry: 'native-list'; path: string }>
  | Readonly<{
      entry: 'native-preview';
      path: string;
      mode: 'stat' | 'bytes' | 'whole' | 'text';
      offset: number;
      length: number;
    }>
  | Readonly<{
      entry: 'native-search';
      view: ReadView;
      text: string;
    }>;

/** Trusted layer supplies one authorized, immutable byte snapshot per file. */
export type LinuxEmployeeViewFile = Readonly<{
  binding: PersonVmBinding;
  employeeId: string;
  revoked: AbortSignal;
  view: View;
  path: string;
  bytes: Uint8Array;
}>;

export type LinuxEmployeeAuthority = Readonly<{
  binding: PersonVmBinding;
  layout: LinuxEmployeeLayout;
  accountAttachments?: true;
  /** Current account roster, supplied by the trusted authority for this operation. */
  peerEmployeeIds?: readonly string[];
  /** The issuing owner revokes this on lease, employee or publication ACL changes. */
  revoked: AbortSignal;
  assertCurrent(
    request: LinuxEmployeeRequest,
    signal: AbortSignal,
  ): Promise<void>;
  readViews(
    request: LinuxEmployeeRequest,
    signal: AbortSignal,
  ): Promise<readonly LinuxEmployeeViewFile[]>;
}>;

const limits = {
  snapshotBytes: 64 * 1024 * 1024,
  files: 64,
  path: 512,
  arg: 64 * 1024,
};
const bootMs = 8_000;
const joinMs = 8_000;

function childPath(relative: string) {
  if (
    typeof relative !== 'string' ||
    !relative ||
    relative.length > limits.path ||
    relative
      .split('/')
      .some(
        (segment) =>
          !segment ||
          segment === '.' ||
          segment === '..' ||
          [...segment].some(
            (byte) => byte.charCodeAt(0) < 32 || byte.charCodeAt(0) === 127,
          ),
      )
  )
    denyLinuxEmployee('invalid relative path');
  return relative;
}

function boundedArg(value: string) {
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    Buffer.byteLength(value) > limits.arg
  )
    denyLinuxEmployee('invalid execution argument');
  return value;
}

function viewRoot(view: ReadView, cwd: string) {
  switch (view) {
    case 'workspace':
      return cwd;
    case 'account-employees':
      return LINUX_EMPLOYEE_GUEST.employees;
    case 'shared':
      return LINUX_EMPLOYEE_GUEST.shared;
    case 'capabilities':
      return LINUX_EMPLOYEE_GUEST.capabilities;
    default:
      return denyLinuxEmployee('unsupported file view');
  }
}

const requestFields = {
  shell: ['entry', 'command', 'readOnly'],
  pty: ['entry', 'readOnly'],
  mcp: ['entry', 'path'],
  'native-file': ['entry', 'view', 'path'],
  'native-list': ['entry', 'path'],
  'native-preview': ['entry', 'path', 'mode', 'offset', 'length'],
  'native-search': ['entry', 'view', 'text'],
  attachment: ['entry', 'view', 'path'],
  delivery: ['entry', 'view', 'path'],
} satisfies Record<LinuxEmployeeRequest['entry'], readonly string[]>;

function checkedRequest(request: LinuxEmployeeRequest) {
  const operation = Object.freeze({ ...request });
  if (
    !Object.hasOwn(requestFields, operation.entry) ||
    Object.keys(operation).some(
      (key) => !requestFields[operation.entry].includes(key),
    )
  )
    denyLinuxEmployee('unsupported execution request');
  switch (operation.entry) {
    case 'shell':
      boundedArg(operation.command);
      break;
    case 'pty':
      break;
    case 'mcp':
      childPath(operation.path);
      break;
    case 'native-list':
      if (operation.path !== '') childPath(operation.path);
      break;
    case 'native-preview':
      childPath(operation.path);
      if (
        !['stat', 'bytes', 'whole', 'text'].includes(operation.mode) ||
        !Number.isSafeInteger(operation.offset) ||
        !Number.isSafeInteger(operation.length) ||
        !Number.isSafeInteger(operation.offset + operation.length) ||
        operation.offset < (operation.mode === 'text' ? 1 : 0) ||
        operation.length < 1 ||
        operation.length > (operation.mode === 'text' ? 5000 : 32 * 1024 * 1024)
      )
        denyLinuxEmployee('invalid native preview window');
      break;
    case 'native-search':
      viewRoot(operation.view, '');
      boundedArg(operation.text);
      break;
    default:
      viewRoot(operation.view, '');
      childPath(operation.path);
  }
  if ('readOnly' in operation && typeof operation.readOnly !== 'boolean')
    denyLinuxEmployee('invalid write policy');
  return operation;
}

function command(
  request: LinuxEmployeeRequest,
  cwd: string,
  files: ReadonlySet<string>,
) {
  switch (request.entry) {
    case 'shell':
      return [
        '/bin/bash',
        '--noprofile',
        '--norc',
        '-c',
        boundedArg(request.command),
      ];
    case 'pty':
      // script allocates its PTY only after entering the private /dev/pts.
      return [
        '/usr/bin/script',
        '-qefc',
        'exec /bin/bash --noprofile --norc',
        '/dev/null',
      ];
    case 'mcp': {
      const target =
        viewRoot('capabilities', cwd) + '/' + childPath(request.path);
      if (!files.has(target) || !target.endsWith('.mjs'))
        denyLinuxEmployee('stdio MCP module has no capability grant');
      return [LINUX_EMPLOYEE_GUEST.node, target];
    }
    case 'native-list':
      return [
        LINUX_EMPLOYEE_GUEST.node,
        '-e',
        listWorkspaceDirectory,
        '--',
        cwd,
        request.path === '' ? '' : childPath(request.path),
      ];
    case 'native-preview':
      return [
        LINUX_EMPLOYEE_GUEST.node,
        '-e',
        readFileInView,
        '--',
        LINUX_EMPLOYEE_GUEST.employees,
        childPath(request.path),
        request.mode,
        String(request.offset),
        String(request.length),
      ];
    case 'native-file':
    case 'attachment':
    case 'delivery':
      return [
        LINUX_EMPLOYEE_GUEST.node,
        '-e',
        readFileInView,
        '--',
        viewRoot(request.view, cwd),
        childPath(request.path),
      ];
    case 'native-search':
      return [
        '/usr/bin/grep',
        '-rlnF',
        '-e',
        boundedArg(request.text),
        '--',
        viewRoot(request.view, cwd),
      ];
    default:
      return denyLinuxEmployee('unsupported execution entry');
  }
}

/** Fixed Guest code. Every component is opened relative to a pinned directory
 * FD. A symlink replacement can't redirect an already opened parent. */
const readFileInView = String.raw`
(() => {
const fs = require('node:fs');
try {
  const [root, relative, mode, rawOffset, rawLength] = process.argv.slice(1);
  const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants;
  const flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
  const open = fs.openSync;
  let dir = open(root, flags | O_DIRECTORY);
  const segments = relative.split('/');
  const leaf = segments.pop();
  for (const segment of segments) {
    const child = open('/proc/self/fd/' + dir + '/' + segment, flags | O_DIRECTORY);
    fs.closeSync(dir);
    dir = child;
  }
  const file = open('/proc/self/fd/' + dir + '/' + leaf, flags);
  fs.closeSync(dir);
  if (mode) {
    const stat = fs.fstatSync(file, { bigint: true });
    const versionOf = (value) =>
      [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':');
    if (!stat.isFile() || stat.nlink !== 1n)
      throw Object.assign(Error('unsupported file'), { code: 'PREVIEW_KIND', kind: stat.isDirectory() ? 'directory' : 'other' });
    if (stat.size > BigInt(Number.MAX_SAFE_INTEGER))
      throw Object.assign(Error('file too large'), { code: 'PREVIEW_LIMIT', limit: Number.MAX_SAFE_INTEGER });
    const bytes = Number(stat.size);
    const offset = Number(rawOffset);
    const length = Number(rawLength);
    const max = 2 * 1024 * 1024;
    const version = versionOf(stat);
    let output = Buffer.alloc(0);
    let eof = true;
    let lines = 0;
    if (mode === 'bytes' || mode === 'whole') {
      if (mode === 'whole' && bytes > length)
        throw Object.assign(Error('file too large'), { code: 'PREVIEW_LIMIT', limit: length });
      const count = Math.min(Math.max(0, bytes - offset), length);
      output = Buffer.alloc(count);
      for (let used = 0; used < count;) {
        const size = fs.readSync(file, output, used, count - used, offset + used);
        if (!size) throw Error('preview source changed');
        used += size;
      }
      eof = offset + count >= bytes;
    } else if (mode === 'text') {
      const chunk = Buffer.alloc(64 * 1024);
      const parts = [];
      let line = 1;
      let size = 0;
      let lineHasBytes = false;
      for (let cursor = 0; cursor < bytes && lines < length;) {
        const take = Math.min(bytes - cursor, chunk.length);
        const read = fs.readSync(file, chunk, 0, take, cursor);
        if (!read) throw Error('preview source changed');
        cursor += read;
        for (let start = 0; start < read && lines < length;) {
          const newline = chunk.indexOf(10, start);
          const ends = newline >= 0 && newline < read;
          const finish = ends ? newline + 1 : read;
          if (line >= offset) {
            size += finish - start;
            if (size > max + 1) throw Object.assign(Error('text page too large'), { code: 'PREVIEW_LIMIT', limit: max });
            parts.push(Buffer.from(chunk.subarray(start, finish)));
            if (ends) {
              lines++;
              eof = cursor - read + finish >= bytes;
            } else lineHasBytes = true;
          }
          if (ends) {
            line++;
            lineHasBytes = false;
          }
          start = finish;
        }
      }
      if (lineHasBytes) { lines++; eof = true; }
      output = Buffer.concat(parts, size);
      if (output.at(-1) === 10) output = output.subarray(0, -1);
      if (output.length > max) throw Object.assign(Error('text page too large'), { code: 'PREVIEW_LIMIT', limit: max });
    }
    const after = fs.fstatSync(file, { bigint: true });
    if (after.nlink !== 1n || versionOf(after) !== version) throw Error('preview source changed');
    fs.closeSync(file);
    process.stdout.write(JSON.stringify({ bytes, version, eof, lines }) + '\n');
    process.stdout.write(output);
    return;
  }
  const stat = fs.fstatSync(file);
  const limit = 50 * 1024 * 1024;
  if (!stat.isFile() || stat.nlink > 1 || stat.size > limit)
    throw Error('unsupported file');
  const bytes = Buffer.alloc(stat.size + 1);
  let used = 0;
  while (used < bytes.length) {
    const count = fs.readSync(file, bytes, used, bytes.length - used, null);
    if (!count) break;
    used += count;
  }
  fs.closeSync(file);
  if (used !== stat.size) throw Error('file size changed');
  process.stdout.write(bytes.subarray(0, used));
} catch (error) {
  if (process.argv[3]) {
    let failure;
    if (error.code === 'PREVIEW_LIMIT') failure = { error: 'too-large', limit: error.limit };
    if (error.code === 'PREVIEW_KIND' || error.code === 'ELOOP')
      failure = { error: 'not-regular-file', kind: error.kind ?? 'symlink' };
    if (failure) {
      process.stdout.write(JSON.stringify(failure) + '\n');
      return;
    }
  }
  process.stderr.write('LINUX_EMPLOYEE_FILE_DENIED\n');
  process.exitCode = 1;
}
})();
`;

// The sidebar lists the Session's own mounted workspace. As with the file
// reader, an opened ancestor is held by FD and symlinks are not traversed.
const listWorkspaceDirectory = String.raw`
const fs = require('node:fs');
const [cwd, relative] = process.argv.slice(1);
const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY, O_NONBLOCK } = fs.constants;
const flags = O_DIRECTORY | O_NOFOLLOW | O_RDONLY | O_NONBLOCK;
function openDir(path) {
  try {
    return fs.openSync(path, flags);
  } catch (error) {
    if (error.code === 'ENOTDIR' || error.code === 'ELOOP') {
      const node = fs.lstatSync(path, { throwIfNoEntry: false });
      if (!node) error.code = 'ENOENT';
      else error.kind = node.isFile() ? 'file' : node.isSymbolicLink() ? 'symlink' : 'other';
    }
    throw error;
  }
}
try {
  let parent = openDir(cwd);
  for (const segment of relative ? relative.split('/') : []) {
    const child = openDir('/proc/self/fd/' + parent + '/' + segment);
    fs.closeSync(parent);
    parent = child;
  }
  const directory = fs.opendirSync('/proc/self/fd/' + parent);
  const entries = [];
  let truncated = false;
  try {
    for (let entry; (entry = directory.readSync()) !== null;) {
      const limit = 512;
      if (entries.length === limit) {
        truncated = true;
        if (entry.name >= entries[limit - 1].name) continue;
        entries.pop();
      }
      let start = 0;
      let end = entries.length;
      while (start < end) {
        const middle = start + ((end - start) >> 1);
        if (entry.name < entries[middle].name) end = middle;
        else start = middle + 1;
      }
      const type = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other';
      entries.splice(start, 0, { name: entry.name, type });
    }
  } finally {
    directory.closeSync();
    fs.closeSync(parent);
  }
  process.stdout.write(JSON.stringify({ path: relative, entries, truncated }));
} catch (error) {
  if (error.code === 'ENOENT') process.stdout.write(JSON.stringify({ error: 'not-found' }));
  else if (error.code === 'ENOTDIR' || error.code === 'ELOOP')
    process.stdout.write(JSON.stringify({ error: 'not-directory', kind: error.kind ?? 'other' }));
  else throw error;
}
`;

// Exact one-byte start permit. Without it the sandbox exits on EOF, including
// a crash between spawn and the outer owner recording the namespace witness.
const launchInView = String.raw`
const { closeSync, readFileSync, readlinkSync, readSync, statSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const [uid, identity, ...argv] = process.argv.slice(1);
for (const fd of [4, 5]) {
  try {
    const source = readlinkSync('/proc/self/fd/' + fd);
    if (source.endsWith('/sandbox-bin/bwrap') ||
        source.startsWith('/run/allrice/view-')) closeSync(fd);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
const cwd = process.cwd();
const stat = statSync(cwd, { bigint: true });
const mounted = readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n');
if (stat.dev + ':' + stat.ino !== identity ||
    mounted.some(line => line.split(' ')[4]?.startsWith(cwd + '/')))
  process.exit(75);
const permit = Buffer.alloc(1);
if (process.getuid() !== Number(uid) || process.getgid() !== Number(uid) ||
    readSync(0, permit, 0, 1, null) !== 1 || permit[0] !== 1)
  process.exit(75);
if (process.getgroups().some(group => group !== Number(uid))) process.exit(75);
process.umask(0o077);
const status = spawnSync(argv[0], argv.slice(1), { stdio: 'inherit' });
if (status.error) process.stderr.write('LINUX_EMPLOYEE_EXEC_UNAVAILABLE\n');
process.exitCode = status.status ?? 75;
`;

function openSnapshot(directory: string, index: number, bytes: Uint8Array) {
  const staged = directory + '/' + index;
  writeFileSync(staged, bytes, { flag: 'wx', mode: 0o400 });
  const fd = openSync(staged, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    unlinkSync(staged);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function withViewFiles<T>(
  snapshots: readonly LinuxEmployeeViewFile[],
  use: (args: string[], fds: number[], paths: ReadonlySet<string>) => T,
) {
  if (snapshots.length > limits.files) denyLinuxEmployee('too many view files');
  const paths = new Set<string>();
  const args: string[] = [];
  const fds: number[] = [];
  const directory = mkdtempSync(LINUX_EMPLOYEE_GUEST.run + '/view-');
  let staged = true;
  try {
    fds.push(openSnapshot(directory, 0, linuxEmployeeSeccomp(process.arch)));
    let total = 0;
    for (const { view, path, bytes } of snapshots) {
      if (view !== 'shared' && view !== 'capabilities')
        denyLinuxEmployee('unsupported snapshot destination');
      const target = viewRoot(view, '') + '/' + childPath(path);
      if (
        !(bytes instanceof Uint8Array) ||
        (total += bytes.byteLength) > limits.snapshotBytes ||
        [...paths].some(
          (existing) =>
            target === existing ||
            target.startsWith(existing + '/') ||
            existing.startsWith(target + '/'),
        )
      )
        denyLinuxEmployee('invalid snapshot');
      paths.add(target);
      args.push(
        '--perms',
        '0444',
        '--ro-bind-data',
        String(5 + fds.length),
        target,
      );
      fds.push(openSnapshot(directory, fds.length, bytes));
    }
    rmSync(directory, { recursive: true });
    staged = false;
    return use(args, fds, paths);
  } finally {
    for (const fd of fds) closeSync(fd);
    if (staged) rmSync(directory, { recursive: true, force: true });
  }
}

async function readNamespacePid(info: Duplex, signal: AbortSignal) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  const stop = () => info.destroy();
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    for await (const chunk of info) {
      if ((bytes += chunk.length) > 8_192)
        denyLinuxEmployee('oversize namespace receipt');
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    const pid: unknown = JSON.parse(Buffer.concat(chunks).toString())[
      'child-pid'
    ];
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1)
      denyLinuxEmployee('invalid namespace receipt');
    return pid;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

function pinNamespace(pid: number, parent: number | undefined) {
  const fd = openSync(
    '/proc/' + pid,
    constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const status = readFileSync('/proc/self/fd/' + fd + '/status', 'utf8');
    const levels = /^NSpid:\s+(\d+)\s+1$/m.exec(status);
    if (
      !levels ||
      Number(levels[1]) !== pid ||
      Number(/^PPid:\s+(\d+)$/m.exec(status)?.[1]) !== parent
    )
      denyLinuxEmployee('namespace init does not belong to this launcher');
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

async function joinNamespace(fd: number) {
  const signal = AbortSignal.timeout(joinMs);
  for (;;) {
    try {
      const status = readFileSync('/proc/self/fd/' + fd + '/status', 'utf8');
      if (/^State:\s+[ZX]\s/m.test(status)) return;
    } catch (error) {
      if (
        ['ENOENT', 'ESRCH'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        return;
      throw error;
    }
    await delay(20, undefined, { signal });
  }
}

export type LinuxEmployeeExecution = Readonly<{
  /** The confirmed namespace leader, available once start returns. */
  pid?: number;
  stdin: Writable;
  stdout: AsyncIterable<Buffer>;
  stderr: AsyncIterable<Buffer>;
  /** Completes only after the namespace is gone, or rejects on uncertain join. */
  done: Promise<
    Readonly<{
      code: number | null;
      signal: NodeJS.Signals | null;
      revoked: boolean;
    }>
  >;
  assertCurrent(): Promise<void>;
  resize?(rows: number, columns: number): Promise<void>;
  cancelAndWait(): Promise<void>;
}>;

class IsolatedSpawnFailed extends Error {}
class UnprovenLauncher extends Error {}

function connectExecution(
  child: ChildProcess,
  signal: AbortSignal,
  pty: boolean,
  assertCurrent: () => Promise<void>,
) {
  let namespace: number | undefined;
  let namespacePid: number | undefined;
  let spawnError: Error | undefined;
  child.on('error', (error) => {
    spawnError = error;
  });
  const [stdin, stdout, stderr, info] = child.stdio ?? [];
  if (!stdin || !stdout || !stderr || !info) {
    if (child.pid === undefined)
      throw new IsolatedSpawnFailed('LINUX_EMPLOYEE_LAUNCH_FAILED');
    child.kill('SIGKILL');
    throw new UnprovenLauncher('LINUX_EMPLOYEE_NAMESPACE_JOIN_UNCONFIRMED');
  }
  const input = stdin as Writable;
  let cancelExpired!: () => void;
  const cancelDeadline = new Promise<never>((_, reject) => {
    cancelExpired = () =>
      reject(Error('LINUX_EMPLOYEE_CANCEL_JOIN_UNCONFIRMED'));
  });
  const terminalLife = new AbortController();
  let resizeFlight: Promise<void> | undefined;
  let requestedSize: [rows: number, columns: number] | undefined;
  let stopTimer: NodeJS.Timeout | undefined;
  let settled = false;
  const terminate = () => {
    child.kill('SIGKILL');
    input.destroy();
    (stdout as Readable).destroy();
    (stderr as Readable).destroy();
  };
  const stop = () => {
    if (settled) return;
    terminalLife.abort();
    stopTimer ??= setTimeout(() => {
      terminate();
      cancelExpired();
    }, joinMs).unref();
    // Keep the gate closed and wait for the exact namespace receipt before
    // killing a healthy starting launcher. No client has the input stream yet.
    if (namespace !== undefined) terminate();
  };
  input.on('error', () => {
    // A normal exit can close stdin before stdout and stderr have drained.
    // Dispatch writes still surface EPIPE through their write callback.
  });
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });
  const closed = new Promise<Awaited<LinuxEmployeeExecution['done']>>(
    (resolve) => {
      child.once('close', (code, signal) =>
        resolve({ code, signal, revoked: false }),
      );
    },
  );
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  const ready = readNamespacePid(
    info as Duplex,
    AbortSignal.timeout(bootMs),
  ).then((pid) => {
    namespace = pinNamespace(pid, child.pid);
    namespacePid = pid;
    if (stopTimer) terminate();
  });
  void ready.catch(() => undefined);
  const joined = (async () => {
    try {
      await exited;
      terminalLife.abort();
      if (spawnError && child.pid === undefined)
        throw new IsolatedSpawnFailed('LINUX_EMPLOYEE_LAUNCH_FAILED', {
          cause: spawnError,
        });
      await ready.catch((cause: unknown) => {
        throw new Error('LINUX_EMPLOYEE_NAMESPACE_JOIN_UNCONFIRMED', { cause });
      });
      if (namespace !== undefined) await joinNamespace(namespace);
      const deadline = new AbortController();
      try {
        const exit = await Promise.race([
          Promise.all([closed, resizeFlight?.catch(() => undefined)]).then(
            ([exit]) => exit,
          ),
          delay(joinMs, undefined, { signal: deadline.signal }).then(() => {
            throw Error('LINUX_EMPLOYEE_STREAM_JOIN_UNCONFIRMED');
          }),
        ]);
        return { ...exit, revoked: signal.aborted };
      } finally {
        deadline.abort();
      }
    } finally {
      if (namespace !== undefined) {
        closeSync(namespace);
        namespace = undefined;
      }
      if (stopTimer) clearTimeout(stopTimer);
      settled = true;
      signal.removeEventListener('abort', stop);
    }
  })();
  const done = Promise.race([joined, cancelDeadline]);
  void done.catch(() => undefined);
  function output(stream: Readable): AsyncIterable<Buffer> {
    return Object.freeze({
      async *[Symbol.asyncIterator]() {
        signal.throwIfAborted();
        try {
          for await (const chunk of stream) {
            signal.throwIfAborted();
            yield chunk as Buffer;
          }
        } catch (error) {
          signal.throwIfAborted();
          throw error;
        }
        signal.throwIfAborted();
      },
    });
  }
  async function resizeTerminal(rows: number, columns: number) {
    const active = AbortSignal.any([
      signal,
      terminalLife.signal,
      AbortSignal.timeout(bootMs),
    ]);
    await waitForOperation(assertCurrent, active);
    for (;;) {
      active.throwIfAborted();
      if (namespace === undefined)
        denyLinuxEmployee('PTY namespace is unavailable');
      const device = '/proc/self/fd/' + namespace + '/root/dev/pts/0';
      let fd: number;
      try {
        fd = openSync(
          device,
          constants.O_RDONLY |
            constants.O_NOFOLLOW |
            constants.O_NONBLOCK |
            constants.O_NOCTTY,
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await delay(20, undefined, { signal: active });
        continue;
      }
      try {
        // script owns the first PTY of a fresh devpts instance. Check the
        // held device before allowing the fixed ioctl command to touch it.
        if (
          !fstatSync(fd).isCharacterDevice() ||
          statfsSync('/proc/self/fd/' + fd).type !== 0x1cd1
        )
          denyLinuxEmployee('untrusted PTY device');
        await new Promise<void>((resolve, reject) => {
          const resize = spawn(
            '/usr/bin/stty',
            ['rows', String(rows), 'cols', String(columns)],
            {
              cwd: '/',
              env: { NODE_ENV: 'production' },
              signal: AbortSignal.any([active, AbortSignal.timeout(2_000)]),
              killSignal: 'SIGKILL',
              stdio: [fd, 'ignore', 'ignore'],
            },
          );
          let failure: Error | undefined;
          resize.once('error', (error) => {
            failure = error;
          });
          resize.once('close', (code) => {
            if (failure) reject(failure);
            else if (code !== 0)
              reject(Error('LINUX_EMPLOYEE_PTY_RESIZE_FAILED'));
            else resolve();
          });
        });
        return;
      } finally {
        closeSync(fd);
      }
    }
  }
  async function resize(rows: number, columns: number) {
    if (
      ![rows, columns].every(
        (size) => Number.isInteger(size) && size > 0 && size <= 65_535,
      )
    )
      denyLinuxEmployee('invalid terminal dimensions');
    requestedSize = [rows, columns];
    resizeFlight ??= (async () => {
      try {
        while (requestedSize) {
          const size = requestedSize;
          requestedSize = undefined;
          await resizeTerminal(...size);
        }
      } finally {
        requestedSize = undefined;
        resizeFlight = undefined;
      }
    })();
    return resizeFlight;
  }
  const execution: LinuxEmployeeExecution = Object.freeze({
    get pid() {
      if (namespacePid === undefined)
        denyLinuxEmployee('namespace leader was not confirmed');
      return namespacePid;
    },
    stdin: input,
    stdout: output(stdout as Readable),
    stderr: output(stderr as Readable),
    done,
    assertCurrent,
    ...(pty ? { resize } : {}),
    async cancelAndWait() {
      stop();
      await done;
    },
  });
  return { ready, execution };
}

async function waitForOperation<T>(
  run: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  const aborted = new Promise<never>((_, reject) => {
    subscription = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    const operation = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return run();
    });
    return await Promise.race([aborted, operation]);
  } finally {
    subscription?.[Symbol.dispose]();
  }
}

/** A8 installs this broker in the trusted Guest process. DSH adapters must
 * forward the named entry here or leave that provider unavailable. The stock
 * subprocess, file providers and MCP transports are never fallback paths. */
export function createLinuxEmployeeIsolation(
  authority: LinuxEmployeeAuthority,
  seal: LinuxEmployeeRuntimeSeal,
) {
  const layout = Object.freeze({ ...authority.layout });
  const sealed = Object.freeze({ ...seal });
  const binding = Object.freeze({ ...authority.binding });
  const lifetime = new AbortController();
  const running = new Set<Promise<unknown>>();
  const pins = new Map<
    'read' | 'execution',
    ReturnType<typeof pinLinuxEmployeeWorkspace>
  >();
  let uncertain: unknown;
  let close: Promise<void> | undefined;

  function track(execution: LinuxEmployeeExecution) {
    running.add(execution.done);
    void execution.done.then(
      () => {
        running.delete(execution.done);
      },
      (error: unknown) => {
        if (!(error instanceof IsolatedSpawnFailed)) {
          uncertain = error;
          lifetime.abort(error);
        }
        running.delete(execution.done);
      },
    );
  }

  async function start(request: LinuxEmployeeRequest, caller: AbortSignal) {
    const admission = AbortSignal.any([
      caller,
      lifetime.signal,
      authority.revoked,
    ]);
    admission.throwIfAborted();
    if (uncertain) denyLinuxEmployee('a preceding namespace did not join');
    // Snapshot untrusted values before consulting the trusted owner.
    const operation = checkedRequest(request);
    const accountView = layout.previousAccountUid !== undefined;
    if (
      (operation.entry === 'native-preview' ||
        ('view' in operation && operation.view === 'account-employees')) &&
      !accountView
    )
      denyLinuxEmployee('missing account workspace view');
    await waitForOperation(
      () => authority.assertCurrent(operation, admission),
      admission,
    );
    const snapshots = await waitForOperation(
      () => authority.readViews(operation, admission),
      admission,
    );
    if (snapshots.length > limits.files)
      denyLinuxEmployee('too many view files');
    const views = snapshots.map((view) => {
      const issued = view.binding;
      if (
        view.employeeId !== layout.employeeId ||
        issued.vmId !== binding.vmId ||
        issued.instanceId !== binding.instanceId ||
        issued.personId !== binding.personId ||
        issued.organizationId !== binding.organizationId ||
        issued.leaseEpoch !== binding.leaseEpoch
      )
        denyLinuxEmployee(
          'view grant belongs to a different employee or lease',
        );
      return Object.freeze({ ...view });
    });
    const signal = AbortSignal.any([
      admission,
      ...views.map(({ revoked }) => revoked),
    ]);
    await waitForOperation(
      () => authority.assertCurrent(operation, signal),
      signal,
    );
    signal.throwIfAborted();
    const sources = checkLinuxEmployeeSources(layout, sealed);
    const pinMode =
      operation.entry === 'native-list' || operation.entry === 'native-preview'
        ? 'read'
        : 'execution';
    let audit = pins.get(pinMode);
    if (!audit) {
      const started = pinLinuxEmployeeWorkspace(
        sources.cwd,
        layout.uid,
        AbortSignal.any([lifetime.signal, authority.revoked]),
        pinMode === 'read',
      );
      pins.set(pinMode, started);
      void started.catch((error: unknown) => {
        if (error instanceof LinuxEmployeeAuditJoinUnconfirmed) {
          uncertain = error;
          lifetime.abort(error);
        }
        if (pins.get(pinMode) === started) pins.delete(pinMode);
      });
      audit = started;
    }
    const pinned = await waitForOperation(() => audit, signal);
    signal.throwIfAborted();
    const { cwd, peers, identity, artifact, runtime } =
      checkLinuxEmployeeSources(layout, sealed, authority.peerEmployeeIds);
    if (pinned.identity !== identity)
      denyLinuxEmployee('workspace root changed during the lease');
    const attachments = authority.accountAttachments
      ? await waitForOperation(linuxAccountAttachmentView, signal)
      : undefined;
    signal.throwIfAborted();
    const { ready, execution } = withViewFiles(views, (mounts, fds, paths) => {
      const write =
        (operation.entry === 'shell' || operation.entry === 'pty') &&
        !operation.readOnly;
      const args = [
        '--unshare-user',
        '--disable-userns',
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-uts',
        '--unshare-net',
        '--cap-drop',
        'ALL',
        '--die-with-parent',
        '--new-session',
        '--clearenv',
        '--setenv',
        'PATH',
        '/usr/bin:/bin:/usr/local/bin',
        '--setenv',
        'HOME',
        '/tmp',
        '--setenv',
        'TMPDIR',
        '/tmp',
        '--setenv',
        'LC_ALL',
        'C',
        '--setenv',
        'TERM',
        operation.entry === 'pty' ? 'xterm-256color' : 'dumb',
        ...runtime,
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--perms',
        '0700',
        '--tmpfs',
        '/tmp',
        '--dir',
        LINUX_EMPLOYEE_GUEST.shared,
        '--dir',
        LINUX_EMPLOYEE_GUEST.capabilities,
        // Only the fixed employee directory tree is shared. Never mount
        // /work or the backing tree that contains the Host's private state.
        ...peers.flatMap((peer) => ['--ro-bind', peer, peer]),
        write ? '--bind' : '--ro-bind',
        cwd,
        cwd,
        ...mounts,
        ...(attachments ? ['--ro-bind', attachments, attachments] : []),
        '--remount-ro',
        '/',
        '--chdir',
        cwd,
        '--info-fd',
        '3',
        '--seccomp',
        '5',
        '--',
        LINUX_EMPLOYEE_GUEST.node,
        '-e',
        launchInView,
        '--',
        String(layout.uid),
        identity,
        ...command(operation, cwd, paths),
      ];
      const executable = openLinuxEmployeeBwrap(artifact, sealed.bwrapSha256);
      try {
        const opened = connectExecution(
          spawn(
            '/usr/bin/setpriv',
            ['--no-new-privs', '--', '/proc/self/fd/4', ...args],
            {
              cwd: '/',
              env: { NODE_ENV: 'production' },
              uid: layout.uid,
              gid: layout.uid,
              stdio: ['pipe', 'pipe', 'pipe', 'pipe', executable, ...fds],
            },
          ),
          signal,
          operation.entry === 'pty',
          async () => {
            signal.throwIfAborted();
            await waitForOperation(
              () => authority.assertCurrent(operation, signal),
              signal,
            );
            signal.throwIfAborted();
          },
        );
        track(opened.execution);
        return opened;
      } catch (error) {
        if (error instanceof UnprovenLauncher) {
          uncertain = error;
          lifetime.abort(error);
        }
        throw error;
      } finally {
        closeSync(executable);
      }
    });
    try {
      await ready;
      await waitForOperation(
        () => authority.assertCurrent(operation, signal),
        signal,
      );
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        execution.stdin.write(Buffer.from([1]), (error) =>
          error ? reject(error) : resolve(),
        );
      });
      return execution;
    } catch (error) {
      await execution.cancelAndWait();
      throw error;
    }
  }

  return Object.freeze({
    binding,
    start,
    close() {
      lifetime.abort();
      return (close ??= (async () => {
        await Promise.allSettled(running);
        for (const audit of pins.values()) {
          const pinned = await audit.catch(() => undefined);
          await pinned?.root.close();
        }
        if (uncertain) throw uncertain;
      })());
    },
  });
}
