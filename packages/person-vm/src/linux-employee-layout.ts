import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  chownSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { posix as path } from 'node:path';
import process from 'node:process';

export const LINUX_EMPLOYEE_GUEST = Object.freeze({
  employees: '/work/employees',
  shared: '/work/shared',
  capabilities: '/work/capabilities',
  private: '/var/lib/allrice/host-private',
  privateBacking: '/work/.allrice-host-private',
  run: '/run/allrice',
  node: '/usr/local/bin/node',
});

export function denyLinuxEmployee(reason: string): never {
  throw new Error('LINUX_EMPLOYEE_ISOLATION_DENIED: ' + reason);
}

const inside = (root: string, candidate: string) =>
  candidate === root || candidate.startsWith(root + '/');

type Mount = Readonly<{
  target: string;
  root: string;
  device: string;
  ro: boolean;
}>;

export function linuxEmployeeMounts(): readonly Mount[] {
  return readFileSync('/proc/self/mountinfo', 'utf8')
    .trim()
    .split('\n')
    .map((line) => {
      const [, , device, root, target, options] = line.split(' ');
      if (!device || !root || !target || !options || !line.includes(' - '))
        denyLinuxEmployee('mount table');
      const decode = (value: string) =>
        value.replace(/\\([0-7]{3})/g, (_, octal: string) =>
          String.fromCharCode(parseInt(octal, 8)),
        );
      return {
        target: decode(target),
        root: decode(root),
        device,
        ro: options.split(',').includes('ro'),
      };
    });
}

export function noLinuxEmployeeMountsBelow(
  mounts: readonly Mount[],
  root: string,
) {
  if (mounts.some(({ target }) => inside(root, target)))
    denyLinuxEmployee('unexpected mount at ' + root);
}

function requireDirectory(directory: string, uid: number, modeMask: number) {
  const stat = lstatSync(directory);
  if (
    !stat.isDirectory() ||
    stat.uid !== uid ||
    stat.gid !== uid ||
    stat.mode & modeMask ||
    realpathSync(directory) !== directory
  )
    denyLinuxEmployee('untrusted directory ' + directory);
  return stat;
}

function createDirectory(directory: string, uid: number, mode: number) {
  try {
    mkdirSync(directory, { mode });
    chownSync(directory, uid, uid);
    chmodSync(directory, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = requireDirectory(directory, uid, 0o7022);
  if ((stat.mode & 0o777) !== mode)
    denyLinuxEmployee('incorrect directory mode ' + directory);
  return stat;
}

function requireGuest() {
  if (process.platform !== 'linux' || process.getuid?.() !== 0)
    denyLinuxEmployee('requires root in the isolated Linux Guest');
  const mounts = linuxEmployeeMounts();
  const work = mounts.filter(({ target }) => target === '/work');
  if (work.length !== 1 || work[0]!.root !== '/' || work[0]!.ro)
    denyLinuxEmployee('missing managed writable work volume');
  requireDirectory('/work', 0, 0o7022);
  return { mounts, work: work[0]! };
}

export function employeeGuestDirectory(employeeId: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(employeeId))
    denyLinuxEmployee('employee identity');
  return LINUX_EMPLOYEE_GUEST.employees + '/' + employeeId;
}

export type LinuxEmployeeLayout = Readonly<{
  employeeId: string;
  /** Lease-stable, unique Guest identity from the trusted employee roster. */
  uid: number;
}>;

function checkEmployeeUid(layout: LinuxEmployeeLayout) {
  if (
    !Number.isSafeInteger(layout.uid) ||
    layout.uid < 200_000 ||
    layout.uid > 2_147_483_647
  )
    denyLinuxEmployee('reserved employee UID');
  for (const employee of readdirSync(LINUX_EMPLOYEE_GUEST.employees)) {
    if (
      employee !== layout.employeeId &&
      lstatSync(employeeGuestDirectory(employee)).uid === layout.uid
    )
      denyLinuxEmployee('employee UID already owns another workspace');
  }
}

/** Once per broker lifetime, before any command starts, verify that existing
 * inode links stay in this employee's view. During that lifetime the only
 * workspace writers are this UID in the namespace and trusted byte-copy
 * importers. Privileged writers must never introduce links or mount sources. */
export function verifyLinuxEmployeeWorkspace(cwd: string, uid: number) {
  const links = new Map<bigint, { seen: bigint; links: bigint }>();
  const flags =
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  function visit(dir: string, device: bigint) {
    const fd = openSync(dir, flags);
    try {
      const anchor = '/proc/self/fd/' + fd;
      for (const child of readdirSync(anchor)) {
        const entry = anchor + '/' + child;
        const stat = lstatSync(entry, { bigint: true });
        if (stat.dev !== device || stat.uid !== BigInt(uid))
          denyLinuxEmployee('foreign workspace inode');
        if (stat.isDirectory()) visit(entry, device);
        else if (stat.isFile() && stat.nlink > 1n) {
          const previous = links.get(stat.ino);
          if (previous && previous.links !== stat.nlink)
            denyLinuxEmployee('workspace link identity changed');
          links.set(stat.ino, {
            seen: (previous?.seen ?? 0n) + 1n,
            links: stat.nlink,
          });
        } else if (!stat.isFile() && !stat.isSymbolicLink())
          denyLinuxEmployee('unsupported workspace inode');
      }
    } finally {
      closeSync(fd);
    }
  }
  visit(cwd, lstatSync(cwd, { bigint: true }).dev);
  if ([...links.values()].some(({ seen, links }) => seen !== links))
    denyLinuxEmployee('workspace hard link crosses its root');
}

/** Provision only under the person VM's exact work volume and root-owned
 * directories. Called by the trusted Guest bootstrap, outside the DSH tool
 * context. The volume and these paths are reserved for the 4.1 layout. */
export function provisionLinuxEmployeeLayout(layout: LinuxEmployeeLayout) {
  const cwd = employeeGuestDirectory(layout.employeeId);
  const { mounts, work } = requireGuest();
  const {
    employees,
    shared,
    capabilities,
    private: privateRoot,
    privateBacking,
    run,
  } = LINUX_EMPLOYEE_GUEST;
  for (const directory of [
    employees,
    shared,
    capabilities,
    privateBacking,
    run,
  ])
    noLinuxEmployeeMountsBelow(mounts, directory);
  for (const directory of ['/var', '/var/lib', '/run'])
    requireDirectory(directory, 0, 0o7022);
  createDirectory('/var/lib/allrice', 0, 0o700);
  createDirectory(run, 0, 0o700);
  for (const directory of [employees, shared, capabilities])
    createDirectory(directory, 0, 0o755);

  // These subdirectories are never mounted into an execution view.
  const backing = createDirectory(privateBacking, 0, 0o700);
  for (const subdirectory of [
    'dsh',
    'agents',
    'personas',
    'credentials',
    'memory',
    'memory/raw',
  ])
    createDirectory(privateBacking + '/' + subdirectory, 0, 0o700);

  const seen = mounts.filter(({ target }) => inside(privateRoot, target));
  if (!seen.length) {
    createDirectory(privateRoot, 0, 0o700);
    execFileSync('/usr/bin/mount', ['--bind', privateBacking, privateRoot], {
      cwd: '/',
      env: {},
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
    });
  }
  const exact = linuxEmployeeMounts().filter(({ target }) =>
    inside(privateRoot, target),
  );
  const actual = requireDirectory(privateRoot, 0, 0o7077);
  if (
    exact.length !== 1 ||
    exact[0]!.target !== privateRoot ||
    exact[0]!.ro ||
    exact[0]!.root !== '/.allrice-host-private' ||
    exact[0]!.device !== work.device ||
    actual.dev !== backing.dev ||
    actual.ino !== backing.ino
  )
    denyLinuxEmployee('private mount provenance');
  checkEmployeeUid(layout);
  createDirectory(cwd, layout.uid, 0o700);
}

/** Allow only audited system runtime paths from the Guest image. Refuse
 * recursive binds of unexpected nested mounts, including bind mount aliases. */
export function linuxEmployeeRuntimeMounts(mounts: readonly Mount[]) {
  const args: string[] = [];
  const bound = new Set<string>();
  for (const systemPath of [
    '/usr/bin',
    '/usr/lib',
    '/usr/local/bin',
    '/bin',
    '/lib',
    '/lib64',
    '/lib32',
  ]) {
    noLinuxEmployeeMountsBelow(mounts, systemPath);
    let actual: string;
    try {
      actual = realpathSync(systemPath);
    } catch (error) {
      if (
        systemPath.startsWith('/lib') &&
        systemPath !== '/lib' &&
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      )
        continue;
      throw error;
    }
    if (
      actual !== systemPath &&
      !['/usr/bin', '/usr/lib', '/usr/lib64', '/usr/lib32'].includes(actual)
    )
      denyLinuxEmployee('runtime alias ' + systemPath);
    noLinuxEmployeeMountsBelow(mounts, actual);
    for (let parent = actual; parent !== '/'; parent = path.dirname(parent))
      requireDirectory(parent, 0, 0o7022);
    if (actual !== systemPath) args.push('--symlink', actual, systemPath);
    if (actual !== '/usr/local/bin' && !bound.has(actual)) {
      args.push('--ro-bind', actual, actual);
      bound.add(actual);
    }
  }

  // The local bin directory is not a grant. Only the trusted interpreter is
  // public. No Guest launchers, credentials, or other local assets are copied.
  const node = LINUX_EMPLOYEE_GUEST.node;
  const stat = lstatSync(node);
  if (
    !stat.isFile() ||
    stat.uid !== 0 ||
    stat.nlink !== 1 ||
    stat.mode & 0o7022 ||
    realpathSync(node) !== node
  )
    denyLinuxEmployee('untrusted Guest Node interpreter');
  args.push('--ro-bind', node, node);
  return args;
}

export function checkLinuxEmployeeSources(
  layout: LinuxEmployeeLayout,
  seal: Readonly<{ runtimeDigest: string; bwrapSha256: string }>,
) {
  const { mounts } = requireGuest();
  const cwd = employeeGuestDirectory(layout.employeeId);
  requireDirectory(LINUX_EMPLOYEE_GUEST.employees, 0, 0o7022);
  requireDirectory(LINUX_EMPLOYEE_GUEST.run, 0, 0o7077);
  requireDirectory(LINUX_EMPLOYEE_GUEST.private, 0, 0o7077);
  checkEmployeeUid(layout);
  const workspace = requireDirectory(cwd, layout.uid, 0o7077);
  noLinuxEmployeeMountsBelow(mounts, LINUX_EMPLOYEE_GUEST.employees);

  if (
    ![seal.runtimeDigest, seal.bwrapSha256].every((value) =>
      /^[a-f0-9]{64}$/.test(value),
    )
  )
    denyLinuxEmployee('invalid sandbox seal');
  const root = '/opt/allrice/dsh/' + seal.runtimeDigest;
  const sealed = mounts.filter(({ target }) => inside(root, target));
  if (
    sealed.length !== 1 ||
    sealed[0]!.target !== root ||
    sealed[0]!.root !== '/' ||
    !sealed[0]!.ro
  )
    denyLinuxEmployee('unsealed bubblewrap mount');
  const bwrap = root + '/sandbox-bin/bwrap';
  const stat = lstatSync(bwrap);
  if (
    !stat.isFile() ||
    stat.uid !== 0 ||
    stat.nlink !== 1 ||
    (stat.mode & 0o7777) !== 0o555 ||
    stat.size <= 0 ||
    stat.size > 128 * 1024 ||
    realpathSync(bwrap) !== bwrap ||
    createHash('sha256').update(readFileSync(bwrap)).digest('hex') !==
      seal.bwrapSha256
  )
    denyLinuxEmployee('bubblewrap digest or identity');
  return {
    cwd,
    identity: workspace.dev + ':' + workspace.ino,
    bwrap,
    runtime: linuxEmployeeRuntimeMounts(mounts),
  };
}
