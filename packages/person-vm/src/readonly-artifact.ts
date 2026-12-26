import { deploymentProfile } from '@allrice/contracts/deployment';
import { constants, type BigIntStats } from 'node:fs';
import {
  lstat,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  DSH_INSTALLED_DISTRIBUTION,
  PERSON_VM_INDUSTRY_ARTIFACT_ID_PATTERN,
  PERSON_VM_INDUSTRY_VOLUME_MOUNT_ROOTS,
  PersonVmLaunchMemoryMiBSchema,
  PLATFORM_PERSON_VM_MEMORY_MAX_MIB,
  type PersonVmIndustryVolumeRole,
} from '@allrice/contracts';
import {
  PersonVmAccountAttestationFailed,
  PersonVmError,
  type PersonVmBinding,
} from './contract.ts';
import type {
  PersonVmDiskIdentity,
  PersonVmDiskPort,
  VerifiedDiskImage,
} from './encrypted-disk.ts';
import { createLinkedAbortSignal } from './linked-abort-signal.ts';
import { LINUX_EMPLOYEE_GUEST } from './linux-employee-layout.ts';
import { resignSystemDiskPending } from './resign-system-disk.ts';

/** Expected hashes come from the trusted publisher receipt, never this file's contents. */
export type ReadonlyDshDirectory = Readonly<{
  descriptorPath: string;
  hostDirectory: string;
  guestDirectory: string;
  artifactSha256: string;
  manifestSha256: string;
  sealedManifestSha256: string;
  treeSha256: string;
}>;
export type ReadonlyDshRuntimeDisk = Readonly<{
  diskPath: string;
  diskSha256: string;
  candidatePath: string;
  candidateSha256: string;
  provision: 'disk' | 'directory';
}>;
export type ReadonlyCommandMemoryDirectory = Readonly<{
  hostDirectory: string;
  guestDirectory: string;
  sha256: string;
}>;
export type ReadOnlyVolume = Readonly<{
  artifactId: string;
  digest: string;
  guestMount: string;
  kind: 'disk';
  format: 'raw';
  fsType: 'ext4';
  mode: 'ro';
  role?: PersonVmIndustryVolumeRole;
}>;
export type PersonVmLaunchProfile = Readonly<{
  imageRef: string;
  imageDigest: string;
  platform: 'linux/arm64';
  memoryMiB: number;
  readOnlyVolumes: readonly ReadOnlyVolume[];
}>;
type ResolvedReadOnlyVolume = Readonly<ReadOnlyVolume & { hostPath: string }>;
type WorkDiskIdentity = Readonly<{
  hostPath: string;
  device: string;
  inode: string;
  accountImage: PersonVmDiskIdentity;
  accountImageReceipt?: VerifiedDiskImage;
}>;
export type PersonVmWorkDiskReceipt = Readonly<{
  binding: PersonVmBinding;
  disk: WorkDiskIdentity;
}>;
/** Opaque handle bound to an active withIssuedPersonVmWorkDisk transaction.
 * Automatically invalidated when the enclosing transaction exits. */
export type PersonVmWorkDiskCustody = Readonly<{
  binding: PersonVmBinding;
}>;
export type PersonVmWorkDiskOwner = Readonly<{
  disk: Pick<PersonVmDiskPort, 'inspect' | 'inspectAttachedMount'> &
    Required<Pick<PersonVmDiskPort, 'inspectMount'>>;
  provisionFresh?(
    binding: PersonVmBinding,
    mount: string,
    signal: AbortSignal,
  ): Promise<void>;
  /** Verify the current account/instance/lease. Keep the attached disk and its
   * reserved image path stable until the operation has joined. */
  withCurrent<T>(
    binding: PersonVmBinding,
    signal: AbortSignal,
    operation: (
      active: AbortSignal,
      assertCurrent: () => Promise<void>,
    ) => Promise<T>,
  ): Promise<T>;
}>;
type SealedLaunch = Readonly<
  Omit<PersonVmLaunchProfile, 'readOnlyVolumes'> & {
    readOnlyVolumes: readonly ResolvedReadOnlyVolume[];
    mountProbe: Readonly<{ hostPath: string; sha256: string }>;
    workDisk?: WorkDiskIdentity;
  }
>;

type VerifiedReadonlyVolume = Readonly<{ hostPath: string; identity: string }>;
const launchVolumeIdentities = new WeakMap<
  SealedLaunch,
  readonly VerifiedReadonlyVolume[]
>();

/** Compare the assembled set again at handoff, without hashing under custody. */
export async function assertResolvedReadonlyVolumes(
  launch: SealedLaunch,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const volumes = launchVolumeIdentities.get(launch);
  if (!volumes) invalid();
  try {
    const checked = await Promise.allSettled(
      volumes.map(async ({ hostPath, identity }) => {
        if (diskIdentity(await lstat(hostPath, { bigint: true })) !== identity)
          invalid();
      }),
    );
    if (checked.some((file) => file.status === 'rejected')) invalid();
  } finally {
    signal.throwIfAborted();
  }
}

export const INDUSTRY_VM_MEMORY_MIB = PLATFORM_PERSON_VM_MEMORY_MAX_MIB;
const INDUSTRY_VOLUME_ROOTS = Object.freeze(
  Object.values(PERSON_VM_INDUSTRY_VOLUME_MOUNT_ROOTS),
);
export function industryVolumeGuestMount(
  role: PersonVmIndustryVolumeRole,
  artifactId: string,
) {
  if (
    typeof artifactId !== 'string' ||
    !PERSON_VM_INDUSTRY_ARTIFACT_ID_PATTERN.test(artifactId) ||
    (role !== 'env' && role !== 'data')
  )
    invalid();
  return `${PERSON_VM_INDUSTRY_VOLUME_MOUNT_ROOTS[role]}/${artifactId}`;
}
const PROTECTED_GUEST_PATHS = [
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/home',
  '/lib',
  '/lib64',
  '/opt/allrice',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/sys',
  '/tmp',
  '/usr',
  '/var',
  '/work',
];

function overlaps(a: string, b: string) {
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

export function checkedPersonVmLaunchProfile(
  profile: PersonVmLaunchProfile,
): PersonVmLaunchProfile {
  const { imageRef, imageDigest, platform, memoryMiB, readOnlyVolumes } =
    profile;
  if (
    !/^sha256:[a-f0-9]{64}$/.test(imageDigest) ||
    !/^[^@\s]+@sha256:[a-f0-9]{64}$/.test(imageRef) ||
    !imageRef.endsWith('@' + imageDigest) ||
    platform !== 'linux/arm64' ||
    !PersonVmLaunchMemoryMiBSchema.safeParse(memoryMiB).success
  )
    invalid();
  const paths = [...PROTECTED_GUEST_PATHS];
  const sources = new Set<string>();
  const volumes = readOnlyVolumes.map((volume) => {
    const {
      artifactId,
      digest: sha256,
      guestMount,
      kind,
      format,
      fsType,
      mode,
      role,
    } = volume;
    const source = artifactId + '/' + sha256;
    if (
      sources.has(source) ||
      typeof artifactId !== 'string' ||
      !PERSON_VM_INDUSTRY_ARTIFACT_ID_PATTERN.test(artifactId) ||
      !digest(sha256) ||
      (role !== undefined
        ? guestMount !== industryVolumeGuestMount(role, artifactId)
        : INDUSTRY_VOLUME_ROOTS.some((root) => overlaps(guestMount, root))) ||
      !/^\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(
        guestMount,
      ) ||
      paths.some((path) => overlaps(guestMount, path)) ||
      kind !== 'disk' ||
      format !== 'raw' ||
      fsType !== 'ext4' ||
      mode !== 'ro'
    )
      invalid();
    paths.push(guestMount);
    sources.add(source);
    return Object.freeze({
      artifactId,
      digest: sha256,
      guestMount,
      kind,
      format,
      fsType,
      mode,
      ...(role !== undefined && { role }),
    });
  });
  volumes.sort((a, b) => a.guestMount.localeCompare(b.guestMount, 'en'));
  return Object.freeze({
    imageRef,
    imageDigest,
    platform,
    memoryMiB,
    readOnlyVolumes: Object.freeze(volumes),
  });
}

/** Original OCI bytes issued by the Host artifact publisher. */
export type LaunchImageProof = Readonly<{
  manifestJson: string;
  configJson: string;
}>;

export function assertLaunchImagePlatform(
  profile: PersonVmLaunchProfile,
  proof: LaunchImageProof | undefined,
) {
  if (
    !proof ||
    typeof proof.manifestJson !== 'string' ||
    typeof proof.configJson !== 'string'
  )
    invalid();
  try {
    const manifest = object(JSON.parse(proof.manifestJson));
    const config = object(JSON.parse(proof.configJson));
    const descriptor = object(manifest.config);
    if (
      manifest.schemaVersion !== 2 ||
      'sha256:' + hash(Buffer.from(proof.manifestJson)) !==
        profile.imageDigest ||
      'sha256:' + hash(Buffer.from(proof.configJson)) !== descriptor.digest ||
      config.os !== 'linux' ||
      config.architecture !== 'arm64' ||
      profile.platform !== 'linux/arm64'
    )
      invalid();
  } catch {
    invalid();
  }
}

const GUEST_MOUNT_PROBE_DIRECTORY = '/opt/allrice/readonly-volume-probe';
const WORK_DISK_TARGET = '/work';
export const ACCOUNT_WORK_DISK_NAME = 'work-4.1.ext4';
export const readNamespaceGuestMounts = String.raw`
const fs = require('node:fs');
const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8');
const visible = process.argv.slice(1).map(target => {
  const fd = fs.openSync(target, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8');
    const id = /^mnt_id:\s*([0-9]+)$/m.exec(info)?.[1];
    if (!id) throw Error('mount identity missing');
    return id + ' ' + target;
  } finally { fs.closeSync(fd); }
});
process.stdout.write(mounts + '---allrice-block-devices---\n---allrice-visible-mounts---\n' + visible.join('\n'));
`;

export const READONLY_GUEST_MOUNT_PROBE =
  GUEST_MOUNT_PROBE_DIRECTORY + '/mount-proof';

/** Resolve selected artifacts only inside the Host publisher's content store. */
export type ReadonlyVolumeTiming =
  | {
      phase: 'readonlyVolumeHash';
      durationMs: number;
      bytes: number;
      cache: 'hit' | 'shared' | 'read';
    }
  | { phase: 'workDiskReceipt'; durationMs: number };

/** Bound physical reads across profiles, including when startup prewarm and
 * foreground preparation overlap. Each waiter still checks its own file. */
function createReadonlyDiskHashCache() {
  const verified = new Map<string, string>();
  const inFlight = new Map<
    string,
    {
      promise: Promise<void>;
      controller: AbortController;
      waiters: number;
      bytes: number;
    }
  >();
  const active = new Set<Promise<void>>();

  async function waitForRead(task: Promise<void>, signal: AbortSignal) {
    signal.throwIfAborted();
    let cancel!: () => void;
    try {
      await new Promise<void>((resolve, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        void task.then(resolve, reject);
      });
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  async function hashDisk(
    path: string,
    sha256: string,
    identity: string,
    flight: { controller: AbortController; bytes: number },
  ) {
    const { signal } = flight.controller;
    while (active.size >= 2) await waitForRead(Promise.race(active), signal);
    signal.throwIfAborted();
    const read = (async () => {
      const fd = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        if (diskIdentity(await fd.stat({ bigint: true })) !== identity)
          invalid();
        const checksum = createHash('sha256');
        for await (const chunk of fd.createReadStream({
          autoClose: false,
          signal,
        })) {
          checksum.update(chunk);
          flight.bytes += chunk.length;
        }
        if (checksum.digest('hex') !== sha256)
          throw new PersonVmAccountAttestationFailed();
        if (
          diskIdentity(await fd.stat({ bigint: true })) !== identity ||
          diskIdentity(await lstat(path, { bigint: true })) !== identity
        )
          invalid();
        signal.throwIfAborted();
        verified.set(path, JSON.stringify([sha256, identity]));
      } finally {
        await fd.close();
      }
    })();
    const settled = read.then(
      () => {},
      () => {},
    );
    active.add(settled);
    try {
      await read;
    } finally {
      active.delete(settled);
    }
  }

  return async function verifyDisk(
    path: string,
    sha256: string,
    signal: AbortSignal,
    observe?: (sample: ReadonlyVolumeTiming) => void,
    expectedSize?: bigint,
  ) {
    signal.throwIfAborted();
    const before = await lstat(path, { bigint: true });
    const identity = diskIdentity(before);
    if (expectedSize !== undefined && expectedSize !== before.size)
      throw new PersonVmAccountAttestationFailed();
    const key = JSON.stringify([path, sha256, identity]);
    const started = performance.now();
    let cache: 'hit' | 'shared' | 'read' = 'hit';
    let physicalRead: { bytes: number } | undefined;
    try {
      // Within a resolver, the digest is part of the path. The runtime
      // verifier can use the same path with a new publisher digest.
      if (verified.get(path) !== JSON.stringify([sha256, identity])) {
        let flight = inFlight.get(key);
        while (flight?.controller.signal.aborted) {
          await waitForRead(
            flight.promise.catch(() => {}),
            signal,
          );
          flight = inFlight.get(key);
        }
        if (!flight) {
          const controller = new AbortController();
          const progress = { controller, bytes: 0 };
          const promise = hashDisk(path, sha256, identity, progress);
          const created = Object.assign(progress, { promise, waiters: 0 });
          inFlight.set(key, created);
          const clear = () => {
            if (inFlight.get(key) === created) inFlight.delete(key);
          };
          void promise.then(clear, clear);
          flight = created;
          physicalRead = created;
          cache = 'read';
        } else cache = 'shared';
        const task = flight;
        task.waiters++;
        try {
          await waitForRead(task.promise, signal);
        } finally {
          if (--task.waiters === 0 && inFlight.get(key) === task) {
            task.controller.abort();
            await task.promise.catch(() => {});
          }
        }
      }
      const fd = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        if (
          diskIdentity(await fd.stat({ bigint: true })) !== identity ||
          diskIdentity(await lstat(path, { bigint: true })) !== identity
        )
          invalid();
        signal.throwIfAborted();
      } finally {
        await fd.close();
      }
    } finally {
      observe?.({
        phase: 'readonlyVolumeHash',
        durationMs: performance.now() - started,
        cache,
        bytes: physicalRead?.bytes ?? 0,
      });
    }
    return identity;
  };
}

export function createReadonlyVolumeResolver(
  root: string,
  probeSha256: string,
  industryRoot = root,
) {
  if (
    !digest(probeSha256) ||
    !isAbsolute(root) ||
    resolve(root) !== root ||
    root === '/' ||
    /[:,\0\s]/.test(root) ||
    !isAbsolute(industryRoot) ||
    resolve(industryRoot) !== industryRoot ||
    industryRoot === '/' ||
    /[:,\0\s]/.test(industryRoot)
  )
    invalid();
  const verifyDisk = createReadonlyDiskHashCache();
  async function resolveDisk(
    artifactRoot: string,
    artifactId: string,
    sha256: string,
    signal: AbortSignal,
    observe?: (sample: ReadonlyVolumeTiming) => void,
  ) {
    signal.throwIfAborted();
    const artifact = join(artifactRoot, artifactId);
    const directory = join(artifact, sha256);
    const hostPath = join(directory, 'volume.ext4');
    await publishedDirectory(artifact);
    await publishedDirectory(directory);
    const identity = await verifyDisk(hostPath, sha256, signal, observe);
    return { hostPath, identity };
  }

  return async (
    profile: PersonVmLaunchProfile,
    signal: AbortSignal,
    work?:
      | Readonly<{
          receipt: PersonVmWorkDiskReceipt;
          binding: PersonVmBinding;
        }>
      | Readonly<{
          custody: PersonVmWorkDiskCustody;
          binding: PersonVmBinding;
          owner: PersonVmWorkDiskOwner;
          mount: string;
        }>,
    observe?: (sample: ReadonlyVolumeTiming) => void,
  ): Promise<SealedLaunch> => {
    try {
      profile = checkedPersonVmLaunchProfile(profile);
      await publishedDirectory(root);
      if (industryRoot !== root && profile.readOnlyVolumes.length)
        await publishedDirectory(industryRoot);
      // Only the Host release builder supplies this digest. The sealed raw
      // control image contains the statically linked readonly-mount-probe.
      const requested = [
        resolveDisk(root, '.mount-probe', probeSha256, signal, observe),
        ...profile.readOnlyVolumes.map((volume) =>
          resolveDisk(
            industryRoot,
            volume.artifactId,
            volume.digest,
            signal,
            observe,
          ),
        ),
      ] as const;
      // Drain the actual reads before leaving this operation's timing scope.
      const [probe, ...volumes] = await Promise.allSettled(requested);
      if (probe.status === 'rejected') throw probe.reason;
      const verified = volumes.map((volume) => {
        if (volume.status === 'rejected') throw volume.reason;
        return volume.value;
      });
      const readOnlyVolumes = profile.readOnlyVolumes.map((volume, index) =>
        Object.freeze({ ...volume, hostPath: verified[index]!.hostPath }),
      );
      const workStarted = performance.now();
      const workDisk =
        work &&
        (await (
          'custody' in work
            ? verifyWorkDiskCustody(
                work.custody,
                work.binding,
                work.owner,
                work.mount,
                signal,
              )
            : verifyWorkDisk(work.receipt, work.binding, signal)
        ).finally(() =>
          observe?.({
            phase: 'workDiskReceipt',
            durationMs: performance.now() - workStarted,
          }),
        ));
      const launch = Object.freeze({
        ...profile,
        mountProbe: Object.freeze({
          hostPath: probe.value.hostPath,
          sha256: probeSha256,
        }),
        readOnlyVolumes: Object.freeze(readOnlyVolumes),
        ...(workDisk && { workDisk }),
      });
      launchVolumeIdentities.set(launch, [probe.value, ...verified]);
      await assertResolvedReadonlyVolumes(launch, signal);
      return launch;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof PersonVmAccountAttestationFailed) throw error;
      invalid();
    }
  };
}

export const COMMAND_MEMORY_CONTROL_FILES = Object.freeze([
  'bash-env.sh',
  'command-observer.cjs',
  'dsh-command-memory.mjs',
  'initialize.cjs',
  'launch-dsh.sh',
  'sample.cjs',
] as const);
export const COMMAND_MEMORY_STATE_ROOT = '/run/allrice-command-memory';
const BASE =
  'docker.io/library/node@sha256:ac64809a8efb131e69ba488389d48cabac18d0256faf8348d39636db85cda903';
const LEGACY_BASE =
  'docker.io/library/node@sha256:af0bb4bf5b7318e3269417a7684a9e116c3c22eaf05382578b0d0d33de597ad2';
type ReadonlyDshRelease = Readonly<{
  dshVersion: string;
  image: string;
  rejectsNode: (seal: { nodeVersion?: unknown }) => boolean;
}>;
const readonlyDshReleases: readonly ReadonlyDshRelease[] = [
  {
    dshVersion: '0.2.1-rc.2',
    image: LEGACY_BASE,
    rejectsNode: ({ nodeVersion }) => nodeVersion !== '22.23.2',
  },
  {
    dshVersion: '0.3.0-rc.4',
    image: BASE,
    // The upgrade precheck audits the installed release's Node pin here.
    rejectsNode: (source) => source.nodeVersion !== '24.22.3',
  },
];
const retainedNodeImageUpgrades: ReadonlyArray<{
  previous: string;
  next: string;
  before: string;
  after: string;
}> = [
  {
    previous: LEGACY_BASE,
    next: BASE,
    before: '22.23.2',
    after: '24.22.3',
  },
];

/** Only directed, reviewed base migrations can replace a retained system disk. */
export function retainedNodeImageUpgrade(
  previous: unknown,
  next: unknown,
  upgrades = retainedNodeImageUpgrades,
) {
  const edge = upgrades.find(
    (entry) => entry.previous === previous && entry.next === next,
  );
  if (edge) return { before: edge.before, after: edge.after };
}

function matchesReadonlyDshRelease(
  releases: readonly ReadonlyDshRelease[],
  dshVersion: string,
  image: string,
  seal: { nodeVersion?: unknown },
) {
  return releases.some(
    (release) =>
      release.dshVersion === dshVersion &&
      release.image === image &&
      !release.rejectsNode(seal),
  );
}
const MANIFEST_BYTES = 16832328;
const SANDBOX_BIN_DIRECTORY = 'sandbox-bin';
const SANDBOX_BWRAP_PATH = SANDBOX_BIN_DIRECTORY + '/bwrap';
const BUBBLEWRAP_PACKAGE_SHA256 =
  'd044ba1d7961d835669035fcd1e11121f1dc960a1a2e1c6489a93ea44e083557';
const hash = (v: Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
function invalid(): never {
  throw new PersonVmError('PROVIDER_FAILED');
}
function object(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) invalid();
  return v as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, expected: string[]) {
  if (Object.keys(value).sort().join('\0') !== [...expected].sort().join('\0'))
    invalid();
}
function owned(s: BigIntStats) {
  if (!process.getuid || s.uid !== BigInt(process.getuid())) invalid();
}
function publishedOwner(stat: BigIntStats) {
  if (stat.uid !== 0n || deploymentProfile() === 'dev') owned(stat);
}
function mode(s: BigIntStats) {
  return Number(s.mode & 0o7777n);
}

const issuedWorkDisks = new WeakMap<
  PersonVmWorkDiskReceipt,
  Readonly<{ owner: PersonVmWorkDiskOwner; mount: string }>
>();
const activeWorkDiskCustody = new WeakMap<
  PersonVmWorkDiskCustody,
  Readonly<{
    owner: PersonVmWorkDiskOwner;
    binding: PersonVmBinding;
    mount: string;
    disk: WorkDiskIdentity;
    active: AbortSignal;
    assertCurrent: () => Promise<void>;
    alive: () => boolean;
  }>
>();

async function assertSameLinuxMount(directory: number, file: number) {
  const ids = await Promise.all(
    [directory, file].map(async (fd) => {
      const info = await readFile(`/proc/self/fdinfo/${fd}`, 'utf8');
      return /^mnt_id:\s*([1-9]\d*)$/m.exec(info)?.[1];
    }),
  );
  if (!ids[0] || ids[0] !== ids[1]) invalid();
}

async function workDiskIdentity(
  owner: PersonVmWorkDiskOwner,
  binding: PersonVmBinding,
  mount: string,
  signal: AbortSignal,
): Promise<WorkDiskIdentity> {
  signal.throwIfAborted();
  const attached = owner.disk.inspectAttachedMount
    ? await owner.disk.inspectAttachedMount(binding.vmId, signal)
    : await (async () => {
        const provisioned = await owner.disk.inspect(binding.vmId, signal);
        if (
          provisioned.state !== 'ready' ||
          provisioned.disk.vmId !== binding.vmId
        )
          invalid();
        const mounted = await owner.disk.inspectMount(provisioned.disk, signal);
        return mounted.state === 'unknown'
          ? mounted
          : { ...mounted, disk: provisioned.disk };
      })();
  if (
    attached.state !== 'attached' ||
    attached.disk.vmId !== binding.vmId ||
    attached.mount !== mount
  )
    invalid();
  const { device, inode } = attached.image;
  if (
    !/^\d+$/.test(device) ||
    !/^\d+$/.test(inode) ||
    (attached.imageReceipt && attached.imageReceipt.inode !== inode)
  )
    invalid();
  return Object.freeze({
    ...(await readPersonVmWorkDiskFile(mount, signal)),
    accountImage: Object.freeze({ device, inode }),
    ...(attached.imageReceipt && {
      accountImageReceipt: attached.imageReceipt,
    }),
  });
}

/** Measure the same private file for a running lease or an offline read-only
 * mount. The caller owns and verifies the surrounding mount custody. */
export async function readPersonVmWorkDiskFile(
  mount: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const hostPath = join(mount, ACCOUNT_WORK_DISK_NAME);
  if (
    !isAbsolute(hostPath) ||
    /[:,\0\s]/.test(hostPath) ||
    (await realpath(hostPath)) !== hostPath
  )
    invalid();
  const directory = await open(
    mount,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const file = await open(
      hostPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const opened = await file.stat({ bigint: true });
      const named = await lstat(hostPath, { bigint: true });
      const volume = await directory.stat({ bigint: true });
      owned(opened);
      if (
        opened.dev !== volume.dev ||
        !opened.isFile() ||
        opened.nlink !== 1n ||
        mode(opened) !== 0o600 ||
        named.dev !== opened.dev ||
        named.ino !== opened.ino ||
        named.nlink !== 1n
      )
        invalid();
      if (process.platform === 'linux')
        await assertSameLinuxMount(directory.fd, file.fd);
      signal.throwIfAborted();
      return Object.freeze({
        hostPath,
        device: String(opened.dev),
        inode: String(opened.ino),
      });
    } finally {
      await file.close();
    }
  } finally {
    await directory.close();
  }
}

/** Issue only for the reserved image on the provider's exact mounted
 * account disk, while the account lease is held by its owner. */
export async function issuePersonVmWorkDisk(
  owner: PersonVmWorkDiskOwner,
  binding: PersonVmBinding,
  mount: string,
  signal: AbortSignal,
): Promise<PersonVmWorkDiskReceipt> {
  const scope = Object.freeze({ ...binding });
  return owner.withCurrent(scope, signal, async (active, assertCurrent) => {
    const disk = await workDiskIdentity(owner, scope, mount, active);
    await assertCurrent();
    const receipt = Object.freeze({ binding: scope, disk });
    issuedWorkDisks.set(receipt, { owner, mount });
    return receipt;
  });
}

/** Hold a single work-disk custody transaction across artifact verification and
 * live guest probing, binding an unforgeable handle that expires on exit. */
export function withIssuedPersonVmWorkDisk<T>(
  owner: PersonVmWorkDiskOwner,
  binding: PersonVmBinding,
  mount: string,
  signal: AbortSignal,
  operation: (
    custody: PersonVmWorkDiskCustody,
    active: AbortSignal,
    assertCurrent: () => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  const scope = Object.freeze({ ...binding });
  return owner.withCurrent(scope, signal, async (active, assertCurrent) => {
    const scopeEnded = new AbortController();
    using link = createLinkedAbortSignal([active, scopeEnded.signal]);
    const scoped = link.signal;
    const disk = await workDiskIdentity(owner, scope, mount, scoped);
    await assertCurrent();
    scoped.throwIfAborted();
    let closed = false;
    const custody: PersonVmWorkDiskCustody = Object.freeze({
      binding: scope,
    });
    activeWorkDiskCustody.set(custody, {
      owner,
      binding: scope,
      mount,
      disk,
      active: scoped,
      assertCurrent,
      alive: () => !closed && !scoped.aborted,
    });
    try {
      return await operation(custody, scoped, assertCurrent);
    } finally {
      closed = true;
      activeWorkDiskCustody.delete(custody);
      scopeEnded.abort(new PersonVmError('LEASE_LOST'));
    }
  });
}

async function verifyWorkDiskCustody(
  custody: PersonVmWorkDiskCustody,
  binding: PersonVmBinding,
  owner: PersonVmWorkDiskOwner,
  mount: string,
  signal: AbortSignal,
): Promise<WorkDiskIdentity> {
  const proof = activeWorkDiskCustody.get(custody);
  if (
    !proof ||
    !proof.alive() ||
    proof.owner !== owner ||
    proof.mount !== mount ||
    !isDeepStrictEqual(proof.binding, binding) ||
    !isDeepStrictEqual(custody.binding, binding)
  )
    invalid();
  signal.throwIfAborted();
  proof.active.throwIfAborted();
  await proof.assertCurrent();
  signal.throwIfAborted();
  proof.active.throwIfAborted();
  if (!proof.alive() || activeWorkDiskCustody.get(custody) !== proof) invalid();
  return proof.disk;
}

async function verifyWorkDisk(
  receipt: PersonVmWorkDiskReceipt,
  binding: PersonVmBinding,
  signal: AbortSignal,
) {
  const proof = issuedWorkDisks.get(receipt);
  if (!proof || !isDeepStrictEqual(receipt.binding, binding)) invalid();
  await withVerifiedPersonVmWorkDisk(
    proof.owner,
    binding,
    proof.mount,
    receipt.disk,
    signal,
    async () => {},
  );
  return receipt.disk;
}

export function withVerifiedPersonVmWorkDisk<T>(
  owner: PersonVmWorkDiskOwner,
  binding: PersonVmBinding,
  mount: string,
  disk: WorkDiskIdentity,
  signal: AbortSignal,
  operation: (
    active: AbortSignal,
    assertCurrent: () => Promise<void>,
  ) => Promise<T>,
) {
  return owner.withCurrent(binding, signal, async (active, assertCurrent) => {
    if (
      !isDeepStrictEqual(
        await workDiskIdentity(owner, binding, mount, active),
        disk,
      )
    )
      invalid();
    await assertCurrent();
    active.throwIfAborted();
    return operation(active, assertCurrent);
  });
}
export function checkedReadonlyDshDirectory(
  value: ReadonlyDshDirectory,
): ReadonlyDshDirectory {
  if (
    !value ||
    ![
      value.artifactSha256,
      value.manifestSha256,
      value.sealedManifestSha256,
      value.treeSha256,
    ].every(digest) ||
    ![value.hostDirectory, value.descriptorPath, value.guestDirectory].every(
      (p) =>
        typeof p === 'string' &&
        isAbsolute(p) &&
        resolve(p) === p &&
        !p.includes(':') &&
        !p.includes('\0'),
    ) ||
    basename(value.hostDirectory) !== 'public' ||
    basename(dirname(value.hostDirectory)) !== value.artifactSha256 ||
    value.descriptorPath !==
      join(dirname(value.hostDirectory), 'descriptor.json') ||
    value.guestDirectory !== `/opt/allrice/dsh/${value.artifactSha256}`
  )
    invalid();
  return Object.freeze({
    descriptorPath: value.descriptorPath,
    hostDirectory: value.hostDirectory,
    guestDirectory: value.guestDirectory,
    artifactSha256: value.artifactSha256,
    manifestSha256: value.manifestSha256,
    sealedManifestSha256: value.sealedManifestSha256,
    treeSha256: value.treeSha256,
  });
}
export function checkedReadonlyCommandMemoryDirectory(
  value: ReadonlyCommandMemoryDirectory,
): ReadonlyCommandMemoryDirectory {
  if (
    !value ||
    !digest(value.sha256) ||
    typeof value.hostDirectory !== 'string' ||
    !isAbsolute(value.hostDirectory) ||
    resolve(value.hostDirectory) !== value.hostDirectory ||
    /[:\0]/.test(value.hostDirectory) ||
    basename(value.hostDirectory) !== value.sha256 ||
    value.guestDirectory !== `/opt/allrice/command-memory/${value.sha256}`
  )
    invalid();
  return Object.freeze({
    hostDirectory: value.hostDirectory,
    guestDirectory: value.guestDirectory,
    sha256: value.sha256,
  });
}
export function hashCommandMemoryControlFiles(
  files: ReadonlyMap<(typeof COMMAND_MEMORY_CONTROL_FILES)[number], Uint8Array>,
) {
  return hash(
    Buffer.from(
      JSON.stringify(
        COMMAND_MEMORY_CONTROL_FILES.map((file) => [
          file,
          hash(files.get(file) ?? invalid()),
        ]),
      ),
    ),
  );
}
export function checkedReadonlyDshRuntimeDisk(
  value: ReadonlyDshRuntimeDisk,
): ReadonlyDshRuntimeDisk {
  const { diskPath, diskSha256, candidatePath, candidateSha256, provision } =
    value;
  if (
    !digest(diskSha256) ||
    !digest(candidateSha256) ||
    typeof diskPath !== 'string' ||
    !isAbsolute(diskPath) ||
    resolve(diskPath) !== diskPath ||
    /[:\0]/.test(diskPath) ||
    basename(diskPath) !== 'runtime.ext4' ||
    basename(dirname(diskPath)) !== diskSha256 ||
    candidatePath !== join(dirname(diskPath), 'candidate.json') ||
    !['directory', 'disk'].includes(provision)
  )
    invalid();
  return Object.freeze({
    diskPath,
    diskSha256,
    candidatePath,
    candidateSha256,
    provision,
  });
}

function diskIdentity(stat: BigIntStats) {
  publishedOwner(stat);
  if (!stat.isFile() || mode(stat) !== 0o444 || stat.nlink !== 1n) invalid();
  return [
    stat.dev,
    stat.ino,
    stat.size,
    stat.mtimeNs,
    stat.ctimeNs,
    stat.birthtimeNs,
  ].join(':');
}

/** Recheck the sealed file's identity at each use. Hash its bytes once per
 * immutable file identity, so retained starts avoid reading the whole disk. */
export function createReadonlyDshDiskVerifier(
  dshVersion: string = DSH_INSTALLED_DISTRIBUTION.version,
  releases = readonlyDshReleases,
) {
  const verifyDisk = createReadonlyDiskHashCache();
  return async function verify(
    disk: ReadonlyDshRuntimeDisk,
    directory: ReadonlyDshDirectory,
    image: string,
    signal: AbortSignal,
  ) {
    try {
      await publishedDirectory(dirname(disk.diskPath));
      const bytes = await metadataFile(
        disk.candidatePath,
        MANIFEST_BYTES,
        signal,
        0o444,
      );
      if (hash(bytes) !== disk.candidateSha256)
        throw new PersonVmAccountAttestationFailed();
      const receipt = object(JSON.parse(bytes.toString('utf8')));
      const source = object(receipt.source);
      const imageDisk = object(receipt.disk);
      const abi = object(receipt.abi);
      if (
        receipt.schemaVersion !== 1 ||
        receipt.platform !== 'linux/arm64' ||
        !matchesReadonlyDshRelease(releases, dshVersion, image, source) ||
        source.baseImage !== image ||
        source.dshVersion !== dshVersion ||
        source.artifactSha256 !== directory.artifactSha256 ||
        source.manifestSha256 !== directory.manifestSha256 ||
        source.descriptorSha256 !== directory.sealedManifestSha256 ||
        source.treeSha256 !== directory.treeSha256 ||
        source.bubblewrapVersion !== '0.8.0-2+deb12u1' ||
        source.bubblewrapDebSha256 !== BUBBLEWRAP_PACKAGE_SHA256 ||
        !digest(source.bubblewrapElfSha256) ||
        source.cli !== 'node_modules/@deepseek-ai/dsh/lib/bin.js' ||
        !digest(receipt.cliSha256) ||
        !digest(receipt.lockSha256) ||
        receipt.guestDirectory !== directory.guestDirectory ||
        source.lock !== 'package-lock.json' ||
        imageDisk.format !== 'raw/ext4' ||
        imageDisk.e2fsprogs !== '1.47.4' ||
        imageDisk.sha256 !== disk.diskSha256 ||
        typeof imageDisk.bytes !== 'number' ||
        !Number.isSafeInteger(imageDisk.bytes) ||
        imageDisk.bytes <= 0 ||
        ![SANDBOX_BWRAP_PATH, 'usr/local/bin/node'].every((name) => {
          const entry = object(abi[name]);
          return (
            entry.interpreter === '/lib/ld-linux-aarch64.so.1' &&
            Array.isArray(entry.needed) &&
            entry.needed.every((lib) => typeof lib === 'string')
          );
        })
      )
        invalid();
      await verifyDisk(
        disk.diskPath,
        disk.diskSha256,
        signal,
        undefined,
        BigInt(imageDisk.bytes),
      );
      return {
        descriptorSha256: directory.sealedManifestSha256,
        dshVersion: source.dshVersion,
        sandboxSha256: source.bubblewrapElfSha256,
        cliSha256: receipt.cliSha256,
      };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof PersonVmAccountAttestationFailed) throw error;
      invalid();
    }
  };
}

async function publishedDirectory(path: string) {
  const s = await lstat(path, { bigint: true });
  publishedOwner(s);
  if (!s.isDirectory() || mode(s) & 0o022 || (await realpath(path)) !== path)
    invalid();
}
async function metadataFile(
  path: string,
  limit: number,
  signal: AbortSignal,
  expectedMode = 0o600,
) {
  signal.throwIfAborted();
  const fd = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const s = await fd.stat({ bigint: true });
    if (expectedMode === 0o444 || expectedMode === 0o555) publishedOwner(s);
    else owned(s);
    if (
      !s.isFile() ||
      s.nlink !== 1n ||
      mode(s) !== expectedMode ||
      s.size <= 0 ||
      s.size > BigInt(limit)
    )
      throw new PersonVmAccountAttestationFailed();
    const bytes = await fd.readFile({ signal });
    if (bytes.length > limit) throw new PersonVmAccountAttestationFailed();
    return bytes;
  } finally {
    await fd.close();
  }
}

function parseReadonlyReference(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch (cause) {
    throw new PersonVmAccountAttestationFailed(cause);
  }
}

export async function verifyReadonlyCommandMemoryDirectory(
  value: ReadonlyCommandMemoryDirectory,
  signal: AbortSignal,
) {
  const c = checkedReadonlyCommandMemoryDirectory(value);
  try {
    await publishedDirectory(dirname(c.hostDirectory));
    await publishedDirectory(c.hostDirectory);
    const names = (await readdir(c.hostDirectory)).sort();
    if (names.join('\0') !== COMMAND_MEMORY_CONTROL_FILES.join('\0')) invalid();
    const files = new Map<
      (typeof COMMAND_MEMORY_CONTROL_FILES)[number],
      Uint8Array
    >();
    for (const name of COMMAND_MEMORY_CONTROL_FILES)
      files.set(
        name,
        await metadataFile(
          join(c.hostDirectory, name),
          MANIFEST_BYTES,
          signal,
          name === 'launch-dsh.sh' ? 0o555 : 0o444,
        ),
      );
    if (hashCommandMemoryControlFiles(files) !== c.sha256)
      throw new PersonVmAccountAttestationFailed();
    signal.throwIfAborted();
  } catch (error) {
    if (error instanceof PersonVmAccountAttestationFailed) throw error;
    invalid();
  }
}

/** The sandbox executable is the only payload leaf read during verification.
 * The artifact publisher owns the full tree and the Debian provenance checks. */
async function verifiedSandboxSha256(
  directory: ReadonlyDshDirectory,
  value: unknown,
  signal: AbortSignal,
) {
  const backend = object(value);
  keys(backend, [
    'kind',
    'path',
    'mode',
    'architecture',
    'packageVersion',
    'packageSha256',
    'sha256',
  ]);
  if (
    backend.kind !== 'bubblewrap' ||
    backend.path !== SANDBOX_BWRAP_PATH ||
    backend.mode !== 0o555 ||
    backend.architecture !== 'arm64' ||
    backend.packageVersion !== '0.8.0-2+deb12u1' ||
    backend.packageSha256 !== BUBBLEWRAP_PACKAGE_SHA256 ||
    !digest(backend.sha256)
  )
    invalid();

  const hostBin = join(directory.hostDirectory, SANDBOX_BIN_DIRECTORY);
  await publishedDirectory(hostBin);
  if (
    mode(await lstat(hostBin, { bigint: true })) !== 0o555 ||
    (await readdir(hostBin)).join('\0') !== 'bwrap'
  )
    invalid();
  const executable = await metadataFile(
    join(directory.hostDirectory, SANDBOX_BWRAP_PATH),
    128 * 1024,
    signal,
    0o555,
  );
  if (hash(executable) !== backend.sha256)
    throw new PersonVmAccountAttestationFailed();
  return backend.sha256;
}

/** M1 and its sole publisher are trusted. Compare sealed bytes and the tree
 * version to host config. Older descriptors have no bundled sandbox backend. */
export async function verifyReadonlyDshDirectory(
  input: ReadonlyDshDirectory,
  image: string,
  signal: AbortSignal,
  dshVersion: string = DSH_INSTALLED_DISTRIBUTION.version,
  releases = readonlyDshReleases,
) {
  try {
    const c = checkedReadonlyDshDirectory(input);
    await publishedDirectory(c.hostDirectory);
    await publishedDirectory(dirname(c.hostDirectory));
    const bytes = await metadataFile(
      c.descriptorPath,
      MANIFEST_BYTES,
      signal,
      0o444,
    );
    const sealedHash = hash(bytes);
    if (sealedHash !== c.sealedManifestSha256)
      throw new PersonVmAccountAttestationFailed();
    const descriptor = object(JSON.parse(bytes.toString('utf8')));
    if (
      !matchesReadonlyDshRelease(releases, dshVersion, image, descriptor) ||
      descriptor.kind !== 'allrice-dsh-readonly-directory-v2' ||
      descriptor.baseImage !== image ||
      descriptor.hostDirectory !== c.hostDirectory ||
      descriptor.guestDirectory !== c.guestDirectory ||
      descriptor.artifactSha256 !== c.artifactSha256 ||
      descriptor.manifestSha256 !== c.manifestSha256 ||
      descriptor.treeSha256 !== c.treeSha256 ||
      descriptor.dshVersion !== dshVersion ||
      !digest(descriptor.publisherSha256) ||
      !digest(descriptor.gateSha256)
    )
      invalid();
    const sandboxSha256 = Object.hasOwn(descriptor, 'sandboxBackend')
      ? await verifiedSandboxSha256(c, descriptor.sandboxBackend, signal)
      : undefined;
    signal.throwIfAborted();
    return {
      descriptorSha256: sealedHash,
      sandboxSha256,
      dshVersion: descriptor.dshVersion,
    };
  } catch (error) {
    if (error instanceof PersonVmAccountAttestationFailed) throw error;
    invalid();
  }
}

// The provisioning choice applies only if this VM has no persisted artifact
// reference. An existing VM keeps its original layout through policy changes.
export async function selectedReadonlyRuntimeDisk(
  home: string,
  disk: ReadonlyDshRuntimeDisk | undefined,
  create: boolean,
  signal: AbortSignal,
) {
  if (!disk) return;
  try {
    const data = await metadataFile(
      join(home, 'allrice-readonly-dsh.json'),
      MANIFEST_BYTES,
      signal,
    );
    const saved = object(parseReadonlyReference(data));
    return Object.hasOwn(saved, 'runtimeDiskSha256') ? disk : undefined;
  } catch (error) {
    if (create && (error as NodeJS.ErrnoException).code === 'ENOENT')
      return disk.provision === 'disk' ? disk : undefined;
    signal.throwIfAborted();
    if (error instanceof PersonVmAccountAttestationFailed) throw error;
    invalid();
  }
}

export const READONLY_ARTIFACT_REFERENCE = 'allrice-readonly-dsh.json';

function readonlyArtifactFields(
  directory: ReadonlyDshDirectory | undefined,
  descriptorSha256: string | undefined,
  controls: ReadonlyCommandMemoryDirectory | undefined,
  disk: ReadonlyDshRuntimeDisk | undefined,
) {
  return {
    ...directory,
    ...(directory && { descriptorSha256 }),
    ...(controls && { commandMemorySha256: controls.sha256 }),
    ...(disk && {
      runtimeDiskPath: disk.diskPath,
      runtimeDiskSha256: disk.diskSha256,
      runtimeCandidatePath: disk.candidatePath,
      runtimeCandidateSha256: disk.candidateSha256,
    }),
  };
}

type ReadonlyVmScope = Pick<
  PersonVmBinding,
  'vmId' | 'personId' | 'organizationId'
>;
export type SavedWorkDisk = Readonly<{
  hostPath: string;
  inode: string;
  accountImage:
    PersonVmDiskIdentity | Pick<VerifiedDiskImage, 'volumeUuid' | 'inode'>;
}>;

export type ResignTransition =
  'industry-enable' | 'industry-disable' | 'restore-rebind';

type RestoreLayout = Readonly<{
  diskRoot: string;
  descriptorPath: string;
  dshDirectory: string;
  controlsHost: string;
  artifactRoot: string;
  industryRoot: string;
  runtimeDisk?: { diskPath: string; candidatePath: string };
  artifactProof?: Readonly<{
    descriptorSha256: string;
    descriptorContent: string;
    candidateSha256?: string;
    candidateContent?: string;
  }>;
}>;

function readonlyContent(raw: unknown) {
  const { launch, ...reference } = object(raw);
  for (const key of [
    'hostDirectory',
    'descriptorPath',
    'runtimeDiskPath',
    'runtimeCandidatePath',
    'sealedManifestSha256',
    'descriptorSha256',
    'runtimeCandidateSha256',
  ])
    delete reference[key];
  const { workDisk, mountProbe, readOnlyVolumes, ...resources } =
    object(launch);
  if (!Array.isArray(readOnlyVolumes) || !workDisk) invalid();
  const probe = { ...object(mountProbe) };
  delete probe.hostPath;
  return {
    ...reference,
    launch: {
      ...resources,
      mountProbe: probe,
      readOnlyVolumes: readOnlyVolumes.map((volume) => {
        const content = { ...object(volume) };
        delete content.hostPath;
        return content;
      }),
    },
  };
}

export function assertResignTransition(
  transition: ResignTransition,
  previous: unknown,
  replacement: unknown,
) {
  const {
    version: oldVersion,
    launch: oldLaunch,
    ...oldScope
  } = object(previous);
  const {
    version: newVersion,
    launch: newLaunch,
    ...newScope
  } = object(replacement);
  if (transition === 'restore-rebind') {
    if (
      ![3, 4].includes(Number(oldVersion)) ||
      (oldScope.descriptorPath === newScope.descriptorPath &&
        (oldScope.descriptorSha256 !== newScope.descriptorSha256 ||
          oldScope.sealedManifestSha256 !== newScope.sealedManifestSha256)) ||
      (oldScope.descriptorPath === newScope.descriptorPath &&
        oldScope.runtimeCandidatePath === newScope.runtimeCandidatePath &&
        oldScope.runtimeCandidateSha256 !== newScope.runtimeCandidateSha256) ||
      !isDeepStrictEqual(
        readonlyContent(previous),
        readonlyContent(replacement),
      )
    )
      invalid();
    return;
  }
  if (
    !isDeepStrictEqual(oldScope, newScope) ||
    ![3, 4].includes(Number(oldVersion)) ||
    ![3, 4].includes(Number(newVersion))
  )
    invalid();
  const {
    memoryMiB: oldMemory,
    readOnlyVolumes: oldVolumes,
    workDisk: oldWork,
    ...oldRuntime
  } = object(oldLaunch);
  const {
    memoryMiB: newMemory,
    readOnlyVolumes: newVolumes,
    workDisk: newWork,
    ...newRuntime
  } = object(newLaunch);
  if (
    !isDeepStrictEqual(oldRuntime, newRuntime) ||
    !Array.isArray(oldVolumes) ||
    !Array.isArray(newVolumes)
  )
    invalid();
  const unchanged = (volumes: unknown[]) =>
    volumes.filter((volume) => object(volume).role === undefined);
  const enabling = transition === 'industry-enable';
  if (enabling && oldVersion === 4 && newVersion === 4) {
    if (
      oldMemory === newMemory ||
      newVolumes.length === unchanged(newVolumes).length ||
      !isDeepStrictEqual(oldVolumes, newVolumes) ||
      !isDeepStrictEqual(oldWork, newWork)
    )
      invalid();
    return;
  }
  if (
    oldVersion !== (enabling ? 3 : 4) ||
    newVersion !== (enabling ? 4 : 3) ||
    !isDeepStrictEqual(oldWork, newWork) ||
    !isDeepStrictEqual(unchanged(oldVolumes), unchanged(newVolumes)) ||
    (enabling
      ? newVolumes.length <= oldVolumes.length ||
        oldVolumes.length !== unchanged(oldVolumes).length
      : oldVolumes.length <= newVolumes.length ||
        newVolumes.length !== unchanged(newVolumes).length)
  )
    invalid();
}

/** Prepare a relocation only from a separately verified snapshot mapping.
 * Both physical paths are operator evidence, never values from a guest or a request. */
export function rebindRestoredReadonlyReference(
  previous: unknown,
  mapping: Readonly<{
    original: SavedWorkDisk;
    restored: SavedWorkDisk;
    layouts?: { original: RestoreLayout; restored: RestoreLayout };
  }>,
) {
  const saved = object(previous);
  const launch = object(saved.launch);
  if (!isDeepStrictEqual(launch.workDisk, mapping.original)) invalid();
  const next = { ...saved, launch: { ...launch, workDisk: mapping.restored } };
  const layouts = mapping.layouts;
  if (layouts) {
    const move = (
      raw: unknown,
      original: string | undefined,
      restored: string | undefined,
    ) => {
      if (
        !original ||
        !restored ||
        raw !== original ||
        [original, restored].some(
          (path) =>
            !isAbsolute(path) || resolve(path) !== path || /[,:\0]/.test(path),
        )
      )
        invalid();
      return restored;
    };
    const { original, restored } = layouts;
    const before = original.artifactProof;
    const after = restored.artifactProof;
    const disk = Object.hasOwn(saved, 'runtimeDiskSha256');
    if (before || after) {
      if (
        !before ||
        !after ||
        before.descriptorContent !== after.descriptorContent ||
        saved.sealedManifestSha256 !== before.descriptorSha256 ||
        saved.descriptorSha256 !== before.descriptorSha256 ||
        (disk &&
          (!before.candidateContent ||
            before.candidateContent !== after.candidateContent ||
            !digest(after.candidateSha256) ||
            saved.runtimeCandidateSha256 !== before.candidateSha256))
      )
        invalid();
      Object.assign(next, {
        sealedManifestSha256: after.descriptorSha256,
        descriptorSha256: after.descriptorSha256,
        ...(disk && { runtimeCandidateSha256: after.candidateSha256 }),
      });
    }
    move(
      mapping.original.hostPath,
      join(
        original.diskRoot,
        'mounts',
        String(saved.vmId),
        ACCOUNT_WORK_DISK_NAME,
      ),
      mapping.restored.hostPath,
    );
    if (
      mapping.restored.hostPath !==
      join(
        restored.diskRoot,
        'mounts',
        String(saved.vmId),
        ACCOUNT_WORK_DISK_NAME,
      )
    )
      invalid();
    const probe = object(launch.mountProbe);
    if (!digest(probe.sha256) || !Array.isArray(launch.readOnlyVolumes))
      invalid();
    const probePath = (root: string) =>
      join(root, '.mount-probe', String(probe.sha256), 'volume.ext4');
    const volumes = launch.readOnlyVolumes.map((raw) => {
      const volume = object(raw);
      const { artifactId, digest: checksum } = volume;
      if (
        typeof artifactId !== 'string' ||
        !PERSON_VM_INDUSTRY_ARTIFACT_ID_PATTERN.test(artifactId) ||
        !digest(checksum)
      )
        invalid();
      const path = (root: string) =>
        join(root, artifactId, String(checksum), 'volume.ext4');
      return {
        ...volume,
        hostPath: move(
          volume.hostPath,
          path(original.industryRoot),
          path(restored.industryRoot),
        ),
      };
    });
    Object.assign(next, {
      hostDirectory: move(
        saved.hostDirectory,
        original.dshDirectory,
        restored.dshDirectory,
      ),
      descriptorPath: move(
        saved.descriptorPath,
        original.descriptorPath,
        restored.descriptorPath,
      ),
      ...(Object.hasOwn(saved, 'runtimeDiskSha256') && {
        runtimeDiskPath: move(
          saved.runtimeDiskPath,
          original.runtimeDisk?.diskPath,
          restored.runtimeDisk?.diskPath,
        ),
        runtimeCandidatePath: move(
          saved.runtimeCandidatePath,
          original.runtimeDisk?.candidatePath,
          restored.runtimeDisk?.candidatePath,
        ),
      }),
    });
    Object.assign(next.launch, {
      mountProbe: {
        ...probe,
        hostPath: move(
          probe.hostPath,
          probePath(original.artifactRoot),
          probePath(restored.artifactRoot),
        ),
      },
      readOnlyVolumes: volumes,
    });
  }
  assertResignTransition('restore-rebind', previous, next);
  return next;
}

function expectedReadonlyArtifactReference(
  binding: ReadonlyVmScope,
  directory: ReadonlyDshDirectory | undefined,
  descriptorSha256: string | undefined,
  controls: ReadonlyCommandMemoryDirectory | undefined,
  disk: ReadonlyDshRuntimeDisk | undefined,
  launch: SealedLaunch | undefined,
  savedWork: SavedWorkDisk | undefined,
) {
  const industry =
    launch &&
    (launch.memoryMiB > PLATFORM_PERSON_VM_MEMORY_MAX_MIB ||
      launch.readOnlyVolumes.some((volume) => volume.role !== undefined));
  return {
    version: industry ? 4 : launch ? 3 : 2,
    vmId: binding.vmId,
    personId: binding.personId,
    ...readonlyArtifactFields(
      directory,
      descriptorSha256,
      undefined,
      undefined,
    ),
    ...(launch && {
      organizationId: binding.organizationId,
      launch: { ...launch, ...(savedWork && { workDisk: savedWork }) },
    }),
    ...readonlyArtifactFields(undefined, undefined, controls, disk),
  };
}

function assertReadonlyArtifactReferenceMatches(
  saved: unknown,
  expected: ReturnType<typeof expectedReadonlyArtifactReference>,
  legacyDevice?: string,
) {
  if (isDeepStrictEqual(saved, expected)) return;
  const work = expected.launch?.workDisk;
  if (
    legacyDevice !== undefined &&
    work &&
    isDeepStrictEqual(saved, {
      ...expected,
      launch: {
        ...expected.launch,
        workDisk: {
          ...work,
          accountImage: {
            device: legacyDevice,
            inode: work.accountImage.inode,
          },
        },
      },
    })
  )
    return;
  throw new PersonVmAccountAttestationFailed();
}

/** Verify the same immutable VM reference used at Guest
 * start without provisioning, repairing, or starting a VM. */
export function createRetainedGuestArtifactVerifier(config: {
  image: string;
  dshVersion?: string;
  directory: ReadonlyDshDirectory;
  disk?: ReadonlyDshRuntimeDisk;
  controls?: ReadonlyCommandMemoryDirectory;
  launch?: {
    artifactRoot: string;
    probeSha256: string;
    industryArtifactRoot?: string;
    resolveProfile(organizationId: string): PersonVmLaunchProfile;
  };
}) {
  const directory = checkedReadonlyDshDirectory(config.directory);
  const disk = config.disk && checkedReadonlyDshRuntimeDisk(config.disk);
  const controls =
    config.controls && checkedReadonlyCommandMemoryDirectory(config.controls);
  const verifyDisk = createReadonlyDshDiskVerifier(config.dshVersion);
  const resolveVolumes =
    config.launch &&
    createReadonlyVolumeResolver(
      config.launch.artifactRoot,
      config.launch.probeSha256,
      config.launch.industryArtifactRoot,
    );
  type Work = { reference: SavedWorkDisk; legacyDevice?: string };
  async function resolveReference(
    raw: unknown,
    binding: ReadonlyVmScope,
    signal: AbortSignal,
    work?: Work,
    switchToDisk = false,
  ) {
    const saved = object(raw);
    const retainedDisk =
      switchToDisk || Object.hasOwn(saved, 'runtimeDiskSha256')
        ? (disk ?? invalid())
        : undefined;
    const launch =
      work &&
      resolveVolumes &&
      config.launch &&
      (await resolveVolumes(
        config.launch.resolveProfile(binding.organizationId),
        signal,
      ));
    if (work && !launch) invalid();
    if (controls) await verifyReadonlyCommandMemoryDirectory(controls, signal);
    const verified = retainedDisk
      ? await verifyDisk(retainedDisk, directory, config.image, signal)
      : await verifyReadonlyDshDirectory(
          directory,
          config.image,
          signal,
          config.dshVersion,
        );
    return {
      saved,
      verified,
      expected: expectedReadonlyArtifactReference(
        binding,
        directory,
        verified.descriptorSha256,
        controls,
        retainedDisk,
        launch,
        work?.reference,
      ),
    };
  }
  async function verify(
    raw: unknown,
    binding: ReadonlyVmScope,
    signal: AbortSignal,
    work?: Work,
  ) {
    const { saved, expected, verified } = await resolveReference(
      raw,
      binding,
      signal,
      work,
    );
    assertReadonlyArtifactReferenceMatches(saved, expected, work?.legacyDevice);
    return verified;
  }
  return Object.assign(verify, {
    /** Only a stopped industry-disable transition may discard these retired
     * attachments. Verify their exact published descriptors without opening
     * an old media path, then verify the retained platform launch normally. */
    async verifyRetiringIndustry(
      raw: unknown,
      binding: ReadonlyVmScope,
      signal: AbortSignal,
      work: Work,
      retired: readonly ReadOnlyVolume[],
    ) {
      const saved = object(raw);
      const launch = object(saved.launch);
      if (
        saved.version !== 4 ||
        !Array.isArray(launch.readOnlyVolumes) ||
        !retired.length
      )
        invalid();
      const expected = new Map(
        retired.map((volume) => [volume.artifactId, volume]),
      );
      const retained = launch.readOnlyVolumes.filter((value) => {
        const volume = object(value);
        if (volume.role === undefined) return true;
        const { hostPath, ...content } = volume;
        const published = expected.get(String(content.artifactId));
        if (
          !published ||
          !isDeepStrictEqual(content, published) ||
          typeof hostPath !== 'string' ||
          !isAbsolute(hostPath) ||
          resolve(hostPath) !== hostPath ||
          /[:,\0\s]/.test(hostPath) ||
          !hostPath.endsWith(
            '/' + join(published.artifactId, published.digest, 'volume.ext4'),
          )
        )
          invalid();
        expected.delete(published.artifactId);
        return false;
      });
      if (expected.size) invalid();
      const base = {
        ...saved,
        launch: { ...launch, readOnlyVolumes: retained },
      };
      const { expected: reference, verified } = await resolveReference(
        base,
        binding,
        signal,
        work,
      );
      // The retained tier may itself be v4 above the platform memory cap.
      // Only strip the retiring volume role from this comparison.
      assertReadonlyArtifactReferenceMatches(
        { ...base, version: reference.version },
        reference,
        work.legacyDevice,
      );
      return verified;
    },
    /** Derive a stopped replacement from sealed Host inputs and keep the exact
     * work disk. The approved base upgrade requires the sealed runtime disk. */
    async prepareReplacement(
      raw: unknown,
      binding: ReadonlyVmScope,
      signal: AbortSignal,
      work?: Work,
      transition?: Exclude<ResignTransition, 'restore-rebind'>,
    ) {
      const previous = object(raw);
      const baseUpgrade =
        work &&
        retainedNodeImageUpgrade(
          object(previous.launch).imageRef,
          config.image,
        );
      if (baseUpgrade && (transition || disk?.provision !== 'disk')) invalid();
      const { saved, expected } = await resolveReference(
        raw,
        binding,
        signal,
        work,
        Boolean(baseUpgrade),
      );
      // Validate every configured candidate transport before writing a seal.
      // A retained VM still uses the transport recorded in its original seal.
      if (baseUpgrade || Object.hasOwn(saved, 'runtimeDiskSha256')) {
        await verifyReadonlyDshDirectory(
          directory,
          config.image,
          signal,
          config.dshVersion,
        );
      } else if (disk) {
        await verifyDisk(disk, directory, config.image, signal);
      }
      if (
        saved.vmId !== binding.vmId ||
        saved.personId !== binding.personId ||
        (work
          ? saved.organizationId !== binding.organizationId
          : saved.organizationId !== undefined || saved.launch !== undefined)
      )
        invalid();
      if (!work) {
        if (transition) invalid();
        return expected;
      }
      const old = object(saved.launch);
      const next = expected.launch ?? invalid();
      const oldWork = old.workDisk;
      const backing = work.reference.accountImage;
      if (
        !isDeepStrictEqual(oldWork, work.reference) &&
        (work.legacyDevice === undefined ||
          !isDeepStrictEqual(oldWork, {
            ...work.reference,
            accountImage: { device: work.legacyDevice, inode: backing.inode },
          }))
      )
        invalid();
      if (transition) {
        const replacement = {
          ...expected,
          launch: { ...next, workDisk: oldWork as SavedWorkDisk },
        };
        assertResignTransition(transition, saved, replacement);
        return replacement;
      }
      if (
        (baseUpgrade
          ? old.imageDigest !== String(old.imageRef).split('@')[1]
          : old.imageRef !== next.imageRef ||
            old.imageDigest !== next.imageDigest) ||
        old.platform !== next.platform ||
        old.memoryMiB !== next.memoryMiB ||
        saved.version !== expected.version
      )
        invalid();
      return {
        ...expected,
        launch: { ...next, workDisk: oldWork as SavedWorkDisk },
      };
    },
  });
}

/** An unconfigured provider may still shut down an owned sandbox. It cannot
 * bring a previously sealed sandbox to readiness without its original inputs. */
export async function assertNoReadonlyArtifactReference(home: string) {
  try {
    await lstat(join(home, READONLY_ARTIFACT_REFERENCE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  invalid();
}

/** Derived persistent VM reference, not an epoch/permission authority. */
export async function readonlyArtifactReference(
  home: string,
  binding: PersonVmBinding,
  c: ReadonlyDshDirectory | undefined,
  create: boolean,
  signal: AbortSignal,
  descriptorSha256: string | undefined,
  controls?: ReadonlyCommandMemoryDirectory,
  disk?: ReadonlyDshRuntimeDisk,
  replaceAbsentDisk?: ReadonlyDshRuntimeDisk,
  launch?: SealedLaunch,
  verified?: (bytes: Buffer) => void,
) {
  signal.throwIfAborted();
  try {
    await lstat(join(home, resignSystemDiskPending));
    invalid();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (c ? !digest(descriptorSha256) : !launch || descriptorSha256 !== undefined)
    invalid();
  const path = join(home, READONLY_ARTIFACT_REFERENCE);
  // The mounted filesystem's device number can change across detach/attach.
  // Keep it in live custody checks, and persist the stable backing identities.
  const work = launch?.workDisk;
  const backing = work?.accountImageReceipt;
  const savedWork = work
    ? {
        hostPath: work.hostPath,
        inode: work.inode,
        accountImage: backing
          ? { volumeUuid: backing.volumeUuid, inode: backing.inode }
          : work.accountImage,
      }
    : undefined;
  function reference(runtimeDisk?: ReadonlyDshRuntimeDisk) {
    return expectedReadonlyArtifactReference(
      binding,
      c,
      descriptorSha256,
      controls,
      runtimeDisk,
      launch,
      savedWork,
    );
  }
  type Reference = ReturnType<typeof reference>;
  async function check(expected: Reference) {
    const raw = await metadataFile(path, MANIFEST_BYTES, signal);
    assertReadonlyArtifactReferenceMatches(
      parseReadonlyReference(raw),
      expected,
      backing?.legacyDevice,
    );
    return raw;
  }
  async function write(
    target: string,
    value: Reference,
    allowExisting = false,
  ) {
    let fd;
    try {
      fd = await open(
        target,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
    } catch (error) {
      if (allowExisting && (error as NodeJS.ErrnoException).code === 'EEXIST')
        return false;
      throw error;
    }
    try {
      await fd.writeFile(JSON.stringify(value));
      await fd.sync();
    } finally {
      await fd.close();
    }
    return true;
  }
  async function syncHome() {
    const directory = await open(
      home,
      constants.O_RDONLY | constants.O_DIRECTORY,
    );
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
  try {
    if (replaceAbsentDisk) {
      if (!create || disk || replaceAbsentDisk.provision !== 'directory')
        invalid();
      // Create proved native absence under the VM owner. Only an exact,
      // earlier provisioning reference may be replaced before dispatch.
      await check(reference(replaceAbsentDisk));
      const stage = await mkdtemp(join(home, '.dsh-ref-'));
      try {
        const staged = join(stage, 'reference');
        await write(staged, reference());
        signal.throwIfAborted();
        await rename(staged, path);
        await syncHome();
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    } else if (create && (await write(path, reference(disk), true))) {
      await syncHome();
    }
    const bytes = await check(reference(disk));
    verified?.(bytes);
  } catch (error) {
    if (error instanceof PersonVmAccountAttestationFailed) throw error;
    invalid();
  }
}

function mountOptions(purpose: 'runtime' | 'work' | 'env' | 'data') {
  return {
    readonly: purpose !== 'work',
    noexec: purpose === 'data',
    nosuid: purpose !== 'runtime',
    nodev: purpose !== 'runtime',
  };
}

type ExpectedMount = Readonly<{
  host: string;
  guest: string;
  type: 'Bind' | 'DiskImage';
  options: Readonly<ReturnType<typeof mountOptions>>;
  executable?: true;
}>;

export function readonlyArtifactMounts(
  directory?: ReadonlyDshDirectory,
  controls?: ReadonlyCommandMemoryDirectory,
  disk?: ReadonlyDshRuntimeDisk,
  launch?: SealedLaunch,
): readonly ExpectedMount[] {
  const mounts: ExpectedMount[] = [];
  if (directory)
    mounts.push({
      host: disk?.diskPath ?? directory.hostDirectory,
      guest: directory.guestDirectory,
      type: disk ? 'DiskImage' : 'Bind',
      options: mountOptions('runtime'),
    });
  if (controls)
    mounts.push({
      host: controls.hostDirectory,
      guest: controls.guestDirectory,
      type: 'Bind',
      options: mountOptions('runtime'),
    });
  if (launch)
    mounts.push({
      host: launch.mountProbe.hostPath,
      guest: GUEST_MOUNT_PROBE_DIRECTORY,
      type: 'DiskImage',
      options: mountOptions('runtime'),
      executable: true,
    });
  const workDisk = launch?.workDisk;
  if (workDisk) {
    if (
      mounts.some(
        (mount) =>
          mount.host === workDisk.hostPath ||
          overlaps(mount.guest, WORK_DISK_TARGET),
      )
    )
      invalid();
    mounts.push({
      host: workDisk.hostPath,
      guest: WORK_DISK_TARGET,
      type: 'DiskImage',
      options: mountOptions('work'),
    });
  }
  for (const volume of launch?.readOnlyVolumes ?? []) {
    if (
      mounts.some(
        (mount) =>
          overlaps(mount.guest, volume.guestMount) ||
          mount.host === volume.hostPath,
      )
    )
      invalid();
    const purpose =
      volume.role === 'env'
        ? 'env'
        : volume.role === undefined || volume.role === 'data'
          ? 'data'
          : invalid();
    mounts.push({
      host: volume.hostPath,
      guest: volume.guestMount,
      type: 'DiskImage',
      options: mountOptions(purpose),
      ...(purpose === 'env' && { executable: true as const }),
    });
  }
  return mounts;
}

/** Derive persisted mount metadata from a checked VM reference. The command
 * controls path comes from verified Host inputs. The reference stores its digest. */
export function retainedReadonlyMounts(raw: unknown, controlsHost?: string) {
  const ref = object(raw);
  const directory = checkedReadonlyDshDirectory(
    ref as unknown as ReadonlyDshDirectory,
  );
  const controls =
    ref.commandMemorySha256 === undefined
      ? undefined
      : checkedReadonlyCommandMemoryDirectory({
          hostDirectory: controlsHost ?? invalid(),
          guestDirectory:
            '/opt/allrice/command-memory/' + ref.commandMemorySha256,
          sha256: ref.commandMemorySha256 as string,
        });
  const disk =
    ref.runtimeDiskSha256 === undefined
      ? undefined
      : checkedReadonlyDshRuntimeDisk({
          diskPath: ref.runtimeDiskPath as string,
          diskSha256: ref.runtimeDiskSha256 as string,
          candidatePath: ref.runtimeCandidatePath as string,
          candidateSha256: ref.runtimeCandidateSha256 as string,
          provision: 'disk',
        });
  const launch = ref.launch as SealedLaunch | undefined;
  return readonlyArtifactMounts(directory, controls, disk, launch).map(
    serializedReadonlyMount,
  );
}

/** A missing seal cannot turn a retained native mount into a default mount. */
export function assertNoUnsealedNativeMounts(value: unknown) {
  const snapshot = object(value);
  for (const config of [snapshot.config, snapshot.active_config]) {
    if (!config) continue;
    const mounts = object(config).mounts;
    if (mounts !== undefined && (!Array.isArray(mounts) || mounts.length !== 0))
      invalid();
  }
}

export function serializedReadonlyMount({
  type,
  host,
  guest,
  options,
}: ExpectedMount) {
  const common = { type, host, guest, options };
  return type === 'DiskImage'
    ? { ...common, format: 'Raw', fstype: 'ext4' }
    : {
        ...common,
        stat_virtualization: 'strict',
        host_permissions: 'private',
        follow_root_symlinks: false,
        quota_mib: null,
      };
}

/** Exact v0.7.16 public VolumeMount serialization for both sealed transports. */
export function assertReadonlyArtifactInspection(
  value: unknown,
  name: string,
  c: ReadonlyDshDirectory | undefined,
  running: boolean,
  controls?: ReadonlyCommandMemoryDirectory,
  disk?: ReadonlyDshRuntimeDisk,
  launch?: SealedLaunch,
) {
  const inspection = object(value);
  const expected = readonlyArtifactMounts(c, controls, disk, launch);
  if (
    inspection.name !== name ||
    (running
      ? inspection.status !== 'Running'
      : !['Stopped', 'Created', 'Crashed'].includes(
          String(inspection.status),
        )) ||
    !Array.isArray(inspection.pending_changes) ||
    inspection.pending_changes.length !== 0
  )
    invalid();

  function config(value: unknown) {
    const v = object(value);
    if (launch) {
      const image = object(object(v.image).Oci);
      const resources = object(v.resources);
      if (
        image.reference !== launch.imageRef ||
        v.manifest_digest !== launch.imageDigest ||
        resources.memory_mib !== launch.memoryMiB ||
        resources.max_memory_mib !== launch.memoryMiB
      )
        invalid();
    }
    if (!Array.isArray(v.mounts) || v.mounts.length !== expected.length)
      invalid();
    const mounts = v.mounts.map(object);
    for (const entry of expected) {
      const mount = mounts.find((candidate) => candidate.guest === entry.guest);
      if (!isDeepStrictEqual(mount, serializedReadonlyMount(entry))) invalid();
    }
  }
  config(inspection.config);
  if (running || inspection.active_config !== null)
    config(inspection.active_config);
}

// v0.7.16 identifies block devices by the guest mount tag in virtio-blk serial
// and exposes the same tag as the virtiofs source of directory mounts.
function guestMountTag(guest: string) {
  const slug = guest.replaceAll('/', '_').replace(/^_+/, '').slice(0, 11);
  const suffix = createHash('sha256').update(guest).digest('hex').slice(0, 8);
  return slug ? slug + '_' + suffix : suffix;
}

const BLOCK_DEVICE_SECTION = '---allrice-block-devices---';
const VISIBLE_MOUNT_SECTION = '---allrice-visible-mounts---';
export function guestHasA2PrivateMount(report: string) {
  return report
    .split(BLOCK_DEVICE_SECTION + '\n')[0]!
    .split('\n')
    .some((line) => line.split(' ')[4] === LINUX_EMPLOYEE_GUEST.private);
}
/** Read from the initial guest mount namespace before publishing readiness. */
export function assertReadonlyGuestMounts(
  report: string,
  expected: readonly ExpectedMount[],
  namespace = false,
) {
  const [mountinfo, blockReport, extra] = report.split(
    BLOCK_DEVICE_SECTION + '\n',
  );
  const [blockDevices, visibleMounts, extraMounts] =
    blockReport?.split(VISIBLE_MOUNT_SECTION + '\n') ?? [];
  if (
    !mountinfo ||
    blockDevices === undefined ||
    visibleMounts === undefined ||
    extra !== undefined ||
    extraMounts !== undefined
  )
    invalid();
  const visible = new Map<string, string>();
  for (const line of visibleMounts.split('\n').filter(Boolean)) {
    const match = /^(\d+) (\/[^\s]*)$/.exec(line);
    if (!match || visible.has(match[2]!)) invalid();
    visible.set(match[2]!, match[1]!);
  }
  const devices = new Map<
    string,
    { source: string; serial: string; readonly: boolean }
  >();
  for (const line of blockDevices.split('\n').filter(Boolean)) {
    const match = /^(vd[a-z]+) (\d+:\d+) ([01]) (.*)$/.exec(line);
    if (!match || devices.has(match[2]!)) invalid();
    const [, source, number, readonly, serial] = match;
    devices.set(number!, {
      source: '/dev/' + source,
      serial: serial!.trim(),
      readonly: readonly === '1',
    });
  }
  const mounts = mountinfo
    .trim()
    .split('\n')
    .map((line) => {
      const [local, filesystem] = line.split(' - ');
      const fields = local?.split(' ');
      const remote = filesystem?.split(' ');
      if (!fields?.[4] || !remote?.[1]) invalid();
      return {
        mountId: fields[0],
        guest: fields[4],
        device: fields[2] ?? '',
        root: fields[3],
        options: fields[5]?.split(',') ?? [],
        fsType: remote[0],
        source: remote[1],
        fsOptions: remote[2]?.split(',') ?? [],
      };
    });

  const targets = new Set(expected.map((mount) => mount.guest));
  const withWork = expected.some((mount) => !mount.options.readonly);
  const roots = mounts.filter((mount) => mount.guest === '/');
  const [root] = roots;
  const privateTarget = LINUX_EMPLOYEE_GUEST.private;
  const privateMounts = mounts.filter(
    (mount) =>
      mount.guest === privateTarget ||
      mount.guest.startsWith(privateTarget + '/'),
  );
  const [privateMount] = privateMounts;
  if (
    roots.length > 1 ||
    visible.size !==
      expected.length + Number(withWork) + Number(!!privateMount) ||
    (withWork &&
      (!root ||
        visible.get('/') !== root.mountId ||
        (namespace
          ? !/^\/dev\/loop[0-9]+$/.test(root.source)
          : devices.get(root.device)?.source !== root.source) ||
        root.fsType !== 'ext4' ||
        (namespace && root.root !== '/')))
  )
    invalid();
  if (privateMount) {
    const work = withWork
      ? mounts.find((mount) => mount.guest === WORK_DISK_TARGET)
      : undefined;
    // A2 creates exactly this bind after startup. It is never a second disk
    // or an alternative user-visible work path.
    if (
      !work ||
      privateMounts.length !== 1 ||
      privateMount.guest !== privateTarget ||
      visible.get(privateTarget) !== privateMount.mountId ||
      privateMount.root !==
        LINUX_EMPLOYEE_GUEST.privateBacking.slice(WORK_DISK_TARGET.length) ||
      privateMount.device !== work.device ||
      privateMount.source !== work.source ||
      privateMount.fsType !== 'ext4' ||
      !['rw', 'nodev', 'nosuid'].every((flag) =>
        privateMount.options.includes(flag),
      ) ||
      privateMount.options.includes('ro') ||
      !privateMount.fsOptions.includes('rw') ||
      privateMount.fsOptions.includes('ro') ||
      mounts.some(
        (mount) =>
          mount.guest !== '/' && privateTarget.startsWith(mount.guest + '/'),
      )
    )
      invalid();
  }
  for (const mount of mounts) {
    if (mount === privateMount || targets.has(mount.guest)) continue;
    if (mount.fsType === 'virtiofs') {
      if (mount.guest !== '/.msb' || mount.source !== 'msb_runtime') invalid();
    } else if (
      mount.guest !== '/' &&
      (devices.has(mount.device) ||
        mount.source.startsWith('/dev/vd') ||
        (namespace && /^\/dev\/loop[0-9]+$/.test(mount.source)))
    )
      invalid();
  }
  const used = new Set<string>();
  for (const { guest, type, options, executable } of expected) {
    const matching = mounts.filter(
      (mount) => mount.guest === guest || mount.guest.startsWith(guest + '/'),
    );
    const [mount] = matching;
    const access = options.readonly ? 'ro' : 'rw';
    const deniedAccess = options.readonly ? 'rw' : 'ro';
    const required = [access];
    if (options.nosuid) required.push('nosuid');
    if (options.nodev) required.push('nodev');
    if (options.noexec) required.push('noexec');
    if (
      matching.length !== 1 ||
      !mount ||
      mount.guest !== guest ||
      visible.get(guest) !== mount.mountId ||
      ((!namespace || type === 'DiskImage') && mount.root !== '/') ||
      mount.options.includes(deniedAccess) ||
      (executable &&
        (mount.options.includes('noexec') ||
          mount.fsOptions.includes('noexec'))) ||
      !required.every((option) => mount.options.includes(option))
    )
      invalid();
    const tag = guestMountTag(guest);
    if (type === 'Bind') {
      if (
        namespace
          ? !options.readonly
          : mount.fsType !== 'virtiofs' || mount.source !== tag
      )
        invalid();
      continue;
    }
    const device = devices.get(mount.device);
    if (
      mount.fsType !== 'ext4' ||
      !mount.fsOptions.includes(access) ||
      mount.fsOptions.includes(deniedAccess) ||
      (namespace
        ? !/^\/dev\/loop[0-9]+$/.test(mount.source)
        : device?.readonly !== options.readonly ||
          device.serial !== tag ||
          (mount.source !== device.source &&
            mount.source !== '/dev/disk/by-id/virtio-' + tag)) ||
      used.has(mount.device) ||
      mounts.some(
        (entry) => entry.guest === '/' && entry.device === mount.device,
      )
    )
      invalid();
    used.add(mount.device);
  }
  for (const device of devices.keys())
    if (!used.has(device) && root?.device !== device) invalid();
}
