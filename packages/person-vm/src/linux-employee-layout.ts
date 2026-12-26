import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fchownSync,
  chownSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { posix as path } from 'node:path';
import process from 'node:process';

export const LINUX_EMPLOYEE_GUEST = Object.freeze({
  employees: '/work/employees',
  shared: '/work/shared',
  capabilities: '/work/capabilities',
  accountAttachments: '/work/.allrice-account-attachments',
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

export type LinuxEmployeeMount = Readonly<{
  target: string;
  root: string;
  device: string;
  ro: boolean;
  format: string;
  source: string;
  superRo: boolean;
  noexec: boolean;
  nosuid: boolean;
  nodev: boolean;
  superNoexec: boolean;
}>;
type Mount = LinuxEmployeeMount;

export function parseLinuxEmployeeMounts(mountinfo: string): readonly Mount[] {
  const trimmed = mountinfo.trim();
  if (!trimmed) denyLinuxEmployee('mount table');
  return trimmed.split('\n').map((line) => {
    const parts = line.split(' - ');
    if (parts.length !== 2) denyLinuxEmployee('mount table');
    const [local, backing] = parts;
    const [, , device, root, target, options] = local!.split(' ');
    const [format, source, superOptions] = backing!.split(' ');
    if (
      !device ||
      !root ||
      !target ||
      !options ||
      !format ||
      !source ||
      !superOptions
    )
      denyLinuxEmployee('mount table');
    const decode = (value: string) =>
      value.replace(/\\([0-7]{3})/g, (_, octal: string) =>
        String.fromCharCode(parseInt(octal, 8)),
      );
    const localFlags = options.split(',');
    const superFlags = superOptions.split(',');
    return {
      target: decode(target),
      root: decode(root),
      device,
      ro: localFlags.includes('ro') && !localFlags.includes('rw'),
      noexec: localFlags.includes('noexec'),
      nosuid: localFlags.includes('nosuid'),
      nodev: localFlags.includes('nodev'),
      format,
      source,
      superRo: superFlags.includes('ro') && !superFlags.includes('rw'),
      superNoexec: superFlags.includes('noexec'),
    };
  });
}

export function linuxEmployeeMounts(): readonly Mount[] {
  return parseLinuxEmployeeMounts(readFileSync('/proc/self/mountinfo', 'utf8'));
}

export function noLinuxEmployeeMountsBelow(
  mounts: readonly Pick<Mount, 'target'>[],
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

/** This UID is outside the legacy per-employee range. It never owns
 * Host-private paths. Each writable mount still belongs to one workspace. */
export const linuxAccountWorkspaceUid = 199_999;

export type LinuxEmployeeLayout = Readonly<{
  employeeId: string;
  uid: number;
  /** Shared account-only view and known previous owner for a retained workspace. */
  previousAccountUid?: number;
}>;

function checkEmployeeUid(layout: LinuxEmployeeLayout) {
  const previous = layout.previousAccountUid;
  if (previous !== undefined) {
    if (
      layout.uid !== linuxAccountWorkspaceUid ||
      !Number.isSafeInteger(previous) ||
      previous < 200_000 ||
      previous > 2_147_483_647
    )
      denyLinuxEmployee('invalid shared account workspace identity');
    return;
  }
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

// This program is part of the sealed Guest module. The caller passes the
// opened workspace root, never a user path or an executable from the tree.
const auditWorkspace = String.raw`
const { fstatSync, constants } = require('node:fs');
const { lchown, lstat, open, opendir } = require('node:fs/promises');
if (process.getuid() !== 0) process.exit(14);
const uid = BigInt(process.argv[1]);
const previous = process.argv[2] === undefined ? uid : BigInt(process.argv[2]);
const device = fstatSync(3, { bigint: true }).dev;
const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

async function visit(fd, adopt = false) {
  const anchor = '/proc/self/fd/' + fd;
  const prefix = Buffer.from(anchor + '/');
  const children = await opendir(anchor, { encoding: 'buffer', bufferSize: 32 });
  for await (const child of children) {
    if (!Buffer.isBuffer(child.name)) return 13;
    const entry = Buffer.concat([prefix, child.name]);
    const item = await lstat(entry, { bigint: true });
    if (item.dev !== device || (item.uid !== uid && item.uid !== previous)) return 10;
    if (previous !== uid && item.gid !== item.uid) return 10;
    if (item.isDirectory()) {
      const directory = await open(entry, flags);
      try {
        const rejected = await visit(directory.fd, adopt);
        if (rejected) return rejected;
        if (adopt && item.uid === previous)
          await directory.chown(Number(uid), Number(uid));
      } finally {
        await directory.close();
      }
    } else if (!item.isFile() && !item.isSymbolicLink()) return 11;
    else if (item.nlink !== 1n) return 12;
    else if (adopt && item.uid === previous)
      await lchown(entry, Number(uid), Number(uid));
  }
  return 0;
}

// The private input pipe is held only by the supervisor. EOF or an input
// failure retires this scanner even if the supervisor process dies.
const parentLost = () => process.exit(14);
const adopting = process.argv[3] === 'adopt';
process.stdin.on('end', parentLost);
process.stdin.on('error', parentLost);
process.stdin.resume();
function finish(code) {
  process.exitCode = code;
  process.stdin.destroy();
}
void visit(3).then(async (code) => {
  if (code || !adopting) return code;
  return visit(3, true);
}).then(finish, () => finish(13));
`;

export class LinuxEmployeeAuditJoinUnconfirmed extends Error {}

function inspectWorkspaceTree(
  root: number,
  uid: number,
  signal: AbortSignal,
  previous = uid,
  requireExactExit = false,
) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    // The one-shot inspector owns its descriptor table and heap. Deep or wide
    // trees cannot consume the trusted Guest supervisor's descriptors.
    const inspector = spawn(
      LINUX_EMPLOYEE_GUEST.node,
      [
        '--max-old-space-size=64',
        '-e',
        auditWorkspace,
        '--',
        String(uid),
        String(previous),
        previous === uid ? 'verify' : 'adopt',
      ],
      {
        cwd: '/',
        env: { NODE_ENV: 'production' },
        stdio: ['pipe', 'ignore', 'ignore', root],
        signal,
        killSignal: 'SIGKILL',
      },
    );
    let failure: Error | undefined;
    let deadline: NodeJS.Timeout | undefined;
    inspector.on('error', (error) => {
      failure = error;
    });
    const abort = () => {
      inspector.stdin?.destroy();
      // An enrollment may be changing ownership. Only actual child exit
      // may clear its reservation, including after caller cancellation.
      if (requireExactExit) return;
      deadline = setTimeout(() => {
        reject(
          new LinuxEmployeeAuditJoinUnconfirmed(
            'LINUX_EMPLOYEE_AUDIT_JOIN_UNCONFIRMED',
          ),
        );
      }, 8_000).unref();
    };
    inspector.once('close', (code) => {
      signal.removeEventListener('abort', abort);
      if (deadline) clearTimeout(deadline);
      inspector.stdin?.destroy();
      if (failure) reject(failure);
      else if (code === 0) resolve();
      else {
        const reason =
          code === 10
            ? 'foreign workspace inode'
            : code === 11
              ? 'unsupported workspace inode'
              : code === 12
                ? 'workspace hard link is unsupported'
                : 'workspace audit could not finish';
        reject(Error('LINUX_EMPLOYEE_ISOLATION_DENIED: ' + reason));
      }
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

/** Once per broker lifetime, before any command starts, verify inode
 * ownership and link count. During the lifetime the only workspace writers
 * are this UID in the namespace and trusted byte-copy importers. */
export async function pinLinuxEmployeeWorkspace(
  cwd: string,
  uid: number,
  signal: AbortSignal,
  useEnrolledDirectory = false,
) {
  signal.throwIfAborted();
  const flags =
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const root = await open(cwd, flags);
  try {
    const stat = await root.stat({ bigint: true });
    if (
      stat.uid !== BigInt(uid) ||
      stat.gid !== BigInt(uid) ||
      stat.mode & 0o7077n
    )
      denyLinuxEmployee('pinned workspace ownership');
    const identity = stat.dev + ':' + stat.ino;
    // Account enrollment already audited ownership and link counts. The
    // directory-only primitive only reads names and unfollowed entry types.
    if (!useEnrolledDirectory || enrolledAccountRoots.get(cwd) !== identity)
      await inspectWorkspaceTree(root.fd, uid, signal);
    signal.throwIfAborted();
    return { root, identity };
  } catch (error) {
    await root.close();
    throw error;
  }
}

// Populated only by audited enrollment in this exact Guest Host process.
const enrolledAccountRoots = new Map<string, string>();

function currentEnrolledRoot(root: string) {
  const enrolled = enrolledAccountRoots.get(root);
  if (!enrolled) return false;
  const observed = lstatSync(root, { bigint: true, throwIfNoEntry: false });
  return Boolean(
    observed?.isDirectory() &&
    observed.uid === BigInt(linuxAccountWorkspaceUid) &&
    observed.gid === observed.uid &&
    !(observed.mode & 0o7077n) &&
    enrolled === observed.dev + ':' + observed.ino,
  );
}

export function enrolledLinuxAccountEmployeeIds() {
  return [...enrolledAccountRoots.keys()]
    .filter(currentEnrolledRoot)
    .map((root) => path.basename(root));
}

/** Audit before making this workspace visible to any peer. If its retained UID
 * changes, the root is converted last and a partial conversion is resumable. */
async function prepareAccountWorkspace(
  cwd: string,
  layout: LinuxEmployeeLayout,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const previous = layout.previousAccountUid;
  if (previous === undefined) {
    createDirectory(cwd, layout.uid, 0o700);
    return;
  }
  enrolledAccountRoots.delete(cwd);
  let prior = false;
  try {
    prior = lstatSync(cwd).uid === previous;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (prior) requireDirectory(cwd, previous, 0o7077);
  else createDirectory(cwd, layout.uid, 0o700);
  const root = openSync(
    cwd,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const stat = fstatSync(root, { bigint: true });
    if (
      stat.uid !== BigInt(prior ? previous : layout.uid) ||
      stat.gid !== stat.uid ||
      stat.mode & 0o7077n
    )
      denyLinuxEmployee('account workspace receipt changed');
    // Use the same asynchronously joined inspector as ordinary execution.
    await inspectWorkspaceTree(
      root,
      layout.uid,
      signal,
      prior ? previous : layout.uid,
      true,
    );
    signal.throwIfAborted();
    if (prior) fchownSync(root, layout.uid, layout.uid);
    enrolledAccountRoots.set(cwd, stat.dev + ':' + stat.ino);
  } finally {
    closeSync(root);
  }
}

/** Provision only under the person VM's exact work volume and root-owned
 * directories. Called by the trusted Guest bootstrap, outside the DSH tool
 * context. The volume and these paths are reserved for the 4.1 layout. */
export function provisionLinuxEmployeeHostLayout(
  signal: AbortSignal,
  namespace = false,
) {
  signal.throwIfAborted();
  const { mounts, work } = requireGuest();
  linuxEmployeeRuntimeMounts(mounts, namespace);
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
      env: { NODE_ENV: 'production' },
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
  signal.throwIfAborted();
}

export async function provisionLinuxEmployeeLayout(
  layout: LinuxEmployeeLayout,
  signal = new AbortController().signal,
  namespace = false,
) {
  const cwd = employeeGuestDirectory(layout.employeeId);
  provisionLinuxEmployeeHostLayout(signal, namespace);
  checkEmployeeUid(layout);
  await prepareAccountWorkspace(cwd, layout, signal);
}

// Standalone Guest closure (staged into /run/allrice-stage-a without node_modules):
// mirror @allrice/contracts industry volume roots & artifact ID pattern directly.
export const LINUX_EMPLOYEE_INDUSTRY_VOLUME_ROOTS = Object.freeze({
  env: '/opt/science',
  data: '/opt/refdata',
});
export const LINUX_EMPLOYEE_INDUSTRY_ARTIFACT_ID_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const INDUSTRY_VOLUME_ROOT_ENTRIES: readonly (readonly [
  'env' | 'data',
  string,
])[] = Object.freeze([
  ['env', LINUX_EMPLOYEE_INDUSTRY_VOLUME_ROOTS.env],
  ['data', LINUX_EMPLOYEE_INDUSTRY_VOLUME_ROOTS.data],
]);
const SEALED_VIRTIO_DISK_SOURCE =
  /^\/dev\/(?:vd[a-z]+|disk\/by-id\/virtio-[A-Za-z0-9_-]+)$/;
const SEALED_LOOP_DISK_SOURCE = /^\/dev\/loop[0-9]+$/;
export type LinuxEmployeeRuntimeSeal = Readonly<{
  runtimeDigest: string;
  bwrapSha256: string;
  namespace?: true;
}>;

/** Verify and project sealed read-only industry volumes (`/opt/science/<id>` and
 * `/opt/refdata/<id>`) into bwrap `--ro-bind` arguments. Fail closed on any
 * unsealed, writable, non-ext4, nested, duplicate, or flag-weakened mount. */
export function linuxEmployeeIndustryVolumeMounts(
  mounts: readonly Mount[],
  verifyDirectory: (directory: string) => void = (directory) => {
    requireDirectory(directory, 0, 0o7022);
  },
  namespace = false,
) {
  const checkedParents = new Set<string>();
  const seenTargets = new Set<string>();
  const seenDevices = new Set<string>();
  const reservedDevices = new Set(
    mounts
      .filter(
        ({ target }) =>
          !INDUSTRY_VOLUME_ROOT_ENTRIES.some(([, root]) =>
            inside(root, target),
          ),
      )
      .map(({ device }) => device),
  );
  const targets: string[] = [];

  for (const [role, root] of INDUSTRY_VOLUME_ROOT_ENTRIES) {
    const candidates = mounts.filter(({ target }) => inside(root, target));
    if (!candidates.length) continue;
    // Refuse mounts directly on `/opt`, `/opt/science`, or `/opt/refdata`.
    if (
      mounts.some(
        ({ target }) =>
          target !== '/' && (target === root || inside(target, root)),
      )
    )
      denyLinuxEmployee('unexpected mount above industry volume root ' + root);
    for (let parent = root; parent !== '/'; parent = path.dirname(parent)) {
      if (checkedParents.has(parent)) continue;
      verifyDirectory(parent);
      checkedParents.add(parent);
    }
    const prefix = root + '/';
    for (const mount of candidates) {
      if (!mount.target.startsWith(prefix))
        denyLinuxEmployee('invalid industry volume mount ' + mount.target);
      const artifactId = mount.target.slice(prefix.length);
      if (
        artifactId.includes('/') ||
        !LINUX_EMPLOYEE_INDUSTRY_ARTIFACT_ID_PATTERN.test(artifactId)
      )
        denyLinuxEmployee('invalid industry volume path ' + mount.target);
      if (seenTargets.has(mount.target))
        denyLinuxEmployee('duplicate industry volume mount ' + mount.target);
      const flagsValid =
        role === 'env' ? !mount.noexec && !mount.superNoexec : mount.noexec;
      if (
        mount.root !== '/' ||
        !mount.ro ||
        !mount.superRo ||
        !mount.nosuid ||
        !mount.nodev ||
        !flagsValid ||
        mount.format !== 'ext4' ||
        !(namespace ? SEALED_LOOP_DISK_SOURCE : SEALED_VIRTIO_DISK_SOURCE).test(
          mount.source,
        ) ||
        reservedDevices.has(mount.device) ||
        seenDevices.has(mount.device)
      )
        denyLinuxEmployee('unsealed industry volume mount ' + mount.target);
      verifyDirectory(mount.target);
      seenTargets.add(mount.target);
      seenDevices.add(mount.device);
      targets.push(mount.target);
    }
  }

  targets.sort((a, b) => a.localeCompare(b, 'en'));
  return targets.flatMap((target) => ['--ro-bind', target, target]);
}

/** Allow only audited system runtime paths from the Guest image. Refuse
 * recursive binds of unexpected nested mounts, including bind mount aliases. */
export function linuxEmployeeRuntimeMounts(
  mounts: readonly Mount[],
  namespace = false,
) {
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
    if (mounts.some(({ target }) => target !== '/' && inside(target, actual)))
      denyLinuxEmployee('runtime is outside the Guest image at ' + actual);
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
  args.push(...linuxEmployeeIndustryVolumeMounts(mounts, undefined, namespace));
  return args;
}

let attachmentAudit:
  { device: number; inode: number; done: Promise<void> } | undefined;

/** Audit a restored publication before exposing it to an employee. The
 * publisher can subsequently add only verified immutable files atomically.
 * The work volume and entire Host state are outside this shared view. */
export async function linuxAccountAttachmentView() {
  const root = LINUX_EMPLOYEE_GUEST.accountAttachments;
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return undefined;
  const { mounts } = requireGuest();
  noLinuxEmployeeMountsBelow(mounts, root);
  const work = lstatSync('/work');

  async function audit() {
    // Keep one advancing scan per volume even if an individual tool request
    // cancels. Async directory iteration bounds open handles and memory.
    async function checkEntry(entry: string, directory: boolean) {
      const value = await lstat(entry);
      if (
        value.uid !== 0 ||
        value.dev !== work.dev ||
        (directory
          ? !value.isDirectory() || (value.mode & 0o7777) !== 0o755
          : !value.isFile() ||
            value.nlink !== 1 ||
            (value.mode & 0o7777) !== 0o444)
      )
        denyLinuxEmployee('untrusted attachment publication');
    }
    await checkEntry(root, true);
    for await (const collection of await opendir(root)) {
      if (collection.name !== 'files')
        denyLinuxEmployee('invalid attachment collection');
      const files = path.join(root, collection.name);
      await checkEntry(files, true);
      for await (const prefix of await opendir(files)) {
        if (!/^[a-f0-9]{2}$/.test(prefix.name))
          denyLinuxEmployee('invalid attachment prefix');
        const shard = path.join(files, prefix.name);
        await checkEntry(shard, true);
        for await (const hash of await opendir(shard)) {
          if (
            !/^[a-f0-9]{64}$/.test(hash.name) ||
            !hash.name.startsWith(prefix.name)
          )
            denyLinuxEmployee('invalid attachment identity');
          const object = path.join(shard, hash.name);
          await checkEntry(object, true);
          for await (const name of await opendir(object))
            await checkEntry(path.join(object, name.name), false);
        }
      }
    }
  }

  if (
    attachmentAudit?.device !== stat.dev ||
    attachmentAudit.inode !== stat.ino
  ) {
    const current = { device: stat.dev, inode: stat.ino, done: audit() };
    attachmentAudit = current;
    void current.done.catch(() => {
      if (attachmentAudit === current) attachmentAudit = undefined;
    });
  }
  await attachmentAudit.done;
  const checked = lstatSync(root);
  if (
    checked.dev !== stat.dev ||
    checked.ino !== stat.ino ||
    checked.uid !== 0 ||
    (checked.mode & 0o7777) !== 0o755
  )
    denyLinuxEmployee('attachment publication changed');
  return root;
}

export function checkLinuxEmployeeSources(
  layout: LinuxEmployeeLayout,
  seal: LinuxEmployeeRuntimeSeal,
  peerEmployeeIds: readonly string[] = [],
) {
  const { mounts } = requireGuest();
  const cwd = employeeGuestDirectory(layout.employeeId);
  requireDirectory(LINUX_EMPLOYEE_GUEST.employees, 0, 0o7022);
  requireDirectory(LINUX_EMPLOYEE_GUEST.run, 0, 0o7077);
  requireDirectory(LINUX_EMPLOYEE_GUEST.private, 0, 0o7077);
  checkEmployeeUid(layout);
  requireDirectory(cwd, layout.uid, 0o7077);
  const workspace = lstatSync(cwd, { bigint: true });
  noLinuxEmployeeMountsBelow(mounts, LINUX_EMPLOYEE_GUEST.employees);
  const peers: string[] = [];
  if (layout.previousAccountUid !== undefined) {
    for (const id of new Set(peerEmployeeIds)) {
      if (id === layout.employeeId) continue;
      const peer = employeeGuestDirectory(id);
      if (currentEnrolledRoot(peer)) peers.push(peer);
    }
  }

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
    !sealed[0]!.ro ||
    !sealed[0]!.superRo ||
    sealed[0]!.noexec ||
    sealed[0]!.format !== 'ext4' ||
    !(seal.namespace ? SEALED_LOOP_DISK_SOURCE : /^\/dev\/vd[a-z]+$/).test(
      sealed[0]!.source,
    )
  )
    denyLinuxEmployee('unsealed bubblewrap mount');
  return {
    cwd,
    peers,
    identity: workspace.dev + ':' + workspace.ino,
    artifact: root,
    runtime: linuxEmployeeRuntimeMounts(mounts, seal.namespace),
  };
}

export function openLinuxEmployeeBwrap(root: string, sha256: string) {
  const bwrap = root + '/sandbox-bin/bwrap';
  if (realpathSync(bwrap) !== bwrap)
    denyLinuxEmployee('bubblewrap canonical path');
  const fd = openSync(
    bwrap,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== 0 ||
      stat.nlink !== 1 ||
      stat.dev !== lstatSync(root).dev ||
      (stat.mode & 0o7777) !== 0o555 ||
      stat.size <= 0 ||
      stat.size > 128 * 1024 ||
      createHash('sha256').update(readFileSync(fd)).digest('hex') !== sha256
    )
      denyLinuxEmployee('bubblewrap digest or identity');
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
