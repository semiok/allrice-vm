import { spawn, type ChildProcess } from 'node:child_process';
import {
  closeSync,
  constants,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { Duplex, Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { PersonVmBinding } from './contract.ts';
import {
  checkLinuxEmployeeSources,
  denyLinuxEmployee,
  LINUX_EMPLOYEE_GUEST,
  type LinuxEmployeeLayout,
  verifyLinuxEmployeeWorkspace,
} from './linux-employee-layout.ts';

type View = 'shared' | 'capabilities';
type Files = 'native-file' | 'attachment' | 'delivery';

/** Requests carry no employee identity, host path, environment or FDs. */
export type LinuxEmployeeRequest =
  | Readonly<{ entry: 'shell'; command: string; readOnly?: boolean }>
  | Readonly<{ entry: 'pty'; readOnly?: boolean }>
  | Readonly<{ entry: 'mcp'; path: string }>
  | Readonly<{ entry: Files; view: 'workspace' | View; path: string }>
  | Readonly<{
      entry: 'native-search';
      view: 'workspace' | View;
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

function viewRoot(view: 'workspace' | View, cwd: string) {
  switch (view) {
    case 'workspace':
      return cwd;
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
  if ('path' in operation) childPath(operation.path);
  if ('view' in operation) viewRoot(operation.view, '');
  if ('command' in operation) boundedArg(operation.command);
  if ('text' in operation) boundedArg(operation.text);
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
const fs = require('node:fs');
try {
  const [root, relative] = process.argv.slice(1);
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
} catch {
  process.stderr.write('LINUX_EMPLOYEE_FILE_DENIED\n');
  process.exitCode = 1;
}
`;

// Exact one-byte start permit. Without it the sandbox exits on EOF, including
// a crash between spawn and the outer owner recording the namespace witness.
const launchInView = String.raw`
const { readSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const [uid, ...argv] = process.argv.slice(1);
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
  try {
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
        String(4 + fds.length),
        target,
      );
      fds.push(openSnapshot(directory, fds.length, bytes));
    }
    return use(args, fds, paths);
  } finally {
    for (const fd of fds) closeSync(fd);
    rmSync(directory, { recursive: true });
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
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  /** Completes only after the namespace is gone, or rejects on uncertain join. */
  done: Promise<
    Readonly<{ code: number | null; signal: NodeJS.Signals | null }>
  >;
  cancelAndWait(): Promise<void>;
}>;

function connectExecution(child: ChildProcess, signal: AbortSignal) {
  let namespace: number | undefined;
  let spawnError: Error | undefined;
  const [stdin, stdout, stderr, info] = child.stdio;
  if (!stdin || !stdout || !stderr || !info)
    return denyLinuxEmployee('missing isolated streams');
  const input = stdin as Writable;
  const stop = () => {
    child.kill('SIGKILL');
    input.destroy();
  };
  input.on('error', () => stop());
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });
  const closed = new Promise<Awaited<LinuxEmployeeExecution['done']>>(
    (resolve) => {
      child.once('error', (error) => {
        spawnError = error;
      });
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  const ready = readNamespacePid(
    info as Duplex,
    AbortSignal.any([signal, AbortSignal.timeout(bootMs)]),
  ).then((pid) => {
    namespace = pinNamespace(pid, child.pid);
  });
  const done = (async () => {
    try {
      await exited;
      await ready.catch(() => undefined);
      if (namespace !== undefined) await joinNamespace(namespace);
      if (spawnError) throw spawnError;
      const deadline = new AbortController();
      try {
        return await Promise.race([
          closed,
          delay(joinMs, undefined, { signal: deadline.signal }).then(() => {
            throw Error('LINUX_EMPLOYEE_STREAM_JOIN_UNCONFIRMED');
          }),
        ]);
      } finally {
        deadline.abort();
      }
    } finally {
      if (namespace !== undefined) closeSync(namespace);
      if (child.exitCode === null && child.signalCode === null) stop();
      signal.removeEventListener('abort', stop);
    }
  })();
  void done.catch(() => undefined);
  const execution: LinuxEmployeeExecution = Object.freeze({
    stdin: input,
    stdout: stdout as Readable,
    stderr: stderr as Readable,
    done,
    async cancelAndWait() {
      stop();
      await done;
    },
  });
  return { ready, execution };
}

/** A8 installs this broker in the trusted Guest process. DSH adapters must
 * forward the named entry here or leave that provider unavailable. The stock
 * subprocess, file providers and MCP transports are never fallback paths. */
export function createLinuxEmployeeIsolation(
  authority: LinuxEmployeeAuthority,
  seal: Readonly<{ runtimeDigest: string; bwrapSha256: string }>,
) {
  const layout = Object.freeze({ ...authority.layout });
  const sealed = Object.freeze({ ...seal });
  const binding = Object.freeze({ ...authority.binding });
  const lifetime = new AbortController();
  const running = new Set<Promise<unknown>>();
  let workspaceIdentity: string | undefined;
  let uncertain: unknown;
  let close: Promise<void> | undefined;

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
    await authority.assertCurrent(operation, admission);
    const snapshots = await authority.readViews(operation, admission);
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
    await authority.assertCurrent(operation, signal);
    signal.throwIfAborted();
    const { cwd, identity, bwrap, runtime } = checkLinuxEmployeeSources(
      layout,
      sealed,
    );
    if (workspaceIdentity === undefined) {
      verifyLinuxEmployeeWorkspace(cwd, layout.uid);
      workspaceIdentity = identity;
    } else if (workspaceIdentity !== identity) {
      denyLinuxEmployee('workspace root changed during the lease');
    }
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
        'dumb',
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
        write ? '--bind' : '--ro-bind',
        cwd,
        cwd,
        ...mounts,
        '--remount-ro',
        '/',
        '--chdir',
        cwd,
        '--info-fd',
        '3',
        '--',
        LINUX_EMPLOYEE_GUEST.node,
        '-e',
        launchInView,
        '--',
        String(layout.uid),
        ...command(operation, cwd, paths),
      ];
      return connectExecution(
        spawn(bwrap, args, {
          cwd: '/',
          env: {},
          uid: layout.uid,
          gid: layout.uid,
          stdio: ['pipe', 'pipe', 'pipe', 'pipe', ...fds],
        }),
        signal,
      );
    });
    running.add(execution.done);
    void execution.done.then(
      () => {
        running.delete(execution.done);
      },
      (error: unknown) => {
        uncertain = error;
        running.delete(execution.done);
      },
    );
    try {
      await ready;
      await authority.assertCurrent(operation, signal);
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
        if (uncertain) throw uncertain;
      })());
    },
  });
}
