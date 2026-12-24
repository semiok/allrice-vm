import {
  PERSON_VM_LAUNCH_MEMORY_MAX_MIB,
  PersonVmLaunchMemoryMiBSchema,
  PLATFORM_PERSON_VM_MEMORY_MAX_MIB,
  UuidSchema,
} from '@allrice/contracts';
import { constants } from 'node:fs';
import {
  lstat,
  open,
  readdir,
  readlink,
  realpath,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import {
  PersonVmAccountAttestationFailed,
  PersonVmError,
  PERSON_VM_MEMORY_MIB,
  type PersonVmBinding,
  type PersonVmEgressReceipt,
} from './contract.ts';
import type { PersonVmIdleStopDispatch } from './admission-contract.ts';
import { privateDirectory } from './encrypted-disk.ts';
import { finalizePersonVmResignSystemDisk } from './resign-switchover.ts';
import {
  checkedPublicImageCache,
  recordPublicImageCacheReceiptFallback,
  recordPublicImageCacheReceiptHit,
  seedPublicImageCache,
  tryVerifyPublicImageCacheReceipt,
  verifySeededPublicImageCacheFull,
  verifySeededPublicImageCacheWithReceipt,
  type PublicImageCache,
  type PublicImageCacheReceiptAttempt,
  type PublicImageCacheReceiptStats,
  type PublicImageCacheSeed,
  type PublicImageCacheVerifyFallbackReason,
} from './image-cache.ts';
import { hostEnvironment, runCommand, type CommandRunner } from './process.ts';
import {
  bootstrapMicrosandbox,
  microsandboxPreparedLauncher,
  microsandboxWebProbes,
  microsandboxJobControl,
  stageAccountWebFiles,
  readMicrosandboxJobExit,
  readMicrosandboxJobInspection,
  spawnMicrosandboxManagedProbe,
} from './microsandbox-bootstrap.ts';
import {
  createPersonVmCommandMemoryObserver,
  type PersonVmManagedProbePort,
} from './native-command-observer.ts';
import { createPersonVmGuestMemoryReader } from './native-resource.ts';
import {
  assertLaunchImagePlatform,
  assertNoReadonlyArtifactReference,
  assertNoUnsealedNativeMounts,
  assertReadonlyArtifactInspection,
  assertReadonlyGuestMounts,
  assertResolvedReadonlyVolumes,
  checkedPersonVmLaunchProfile,
  checkedReadonlyCommandMemoryDirectory,
  checkedReadonlyDshDirectory,
  checkedReadonlyDshRuntimeDisk,
  createReadonlyDshDiskVerifier,
  createReadonlyVolumeResolver,
  guestHasA2PrivateMount,
  issuePersonVmWorkDisk,
  readonlyArtifactMounts,
  type ReadonlyVolumeTiming,
  readonlyArtifactReference,
  READONLY_GUEST_MOUNT_PROBE,
  selectedReadonlyRuntimeDisk,
  verifyReadonlyCommandMemoryDirectory,
  verifyReadonlyDshDirectory,
  withIssuedPersonVmWorkDisk,
  withVerifiedPersonVmWorkDisk,
  type LaunchImageProof,
  type PersonVmLaunchProfile,
  type PersonVmWorkDiskCustody,
  type PersonVmWorkDiskOwner,
  type ReadonlyCommandMemoryDirectory,
  type ReadonlyDshDirectory,
  type ReadonlyDshRuntimeDisk,
} from './readonly-artifact.ts';
import { LINUX_EMPLOYEE_GUEST } from './linux-employee-layout.ts';
import type {
  PersonVmGuestBootstrapPort,
  PersonVmGuestCommand,
  PersonVmGuestLaunchDispatch,
  PersonVmMemoryGuestPlan,
  PersonVmManagedJob,
  PersonVmStartingScope,
} from './guest-bootstrap.ts';
import {
  assertWebEndpointInspection,
  assertPreparedWebEndpoints,
  commitWebUpgrade,
  prepareWebEndpoints,
  readPreparedWebEndpoints,
  readWebUpgrade,
  type PersonVmWebEndpointReceipt,
  type PersonVmWebRoster,
} from './web-endpoints.ts';
import {
  emitPersonVmStartupTiming,
  hasActivePersonVmStartupTiming,
  markPersonVmStartupTimingWrapped,
  measurePersonVmStartupTiming,
  type PersonVmStartupTimingObserver,
} from './startup-timing.ts';

type ArtifactStep =
  | ReadonlyVolumeTiming
  | {
      phase:
        | 'readonlyVolumeResolve'
        | 'runtimeDiskVerify'
        | 'artifactReference'
        | 'inspectJson'
        | 'restartMemoryReserve'
        | 'modifyMemory';
      durationMs: number;
    };
type ArtifactBranch = 'create' | 'retained' | 'restart' | 'upgrade';

function artifactStep<T>(
  observe: ((step: ArtifactStep) => void) | undefined,
  phase: ArtifactStep['phase'] &
    Exclude<ArtifactStep['phase'], 'readonlyVolumeHash'>,
  run: () => Promise<T>,
): Promise<T> {
  if (!observe) return run();
  const startedAt = performance.now();
  return run().finally(() =>
    observe({ phase, durationMs: performance.now() - startedAt }),
  );
}

// Only the proven Host process can have written this file inside the account
// private volume. Extract the session credentials in the Guest; do not return
// the profile, employee instructions, or any unrelated provider settings.
const READ_RETAINED_ACCOUNT_CONTROL = `
  const fs = require('node:fs');
  const { createHash } = require('node:crypto');
  const path = '/var/lib/allrice/host-private/dsh/native-web/owner.patch.json';
  const file = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 ||
        (stat.mode & 0o7777) !== 0o600 || stat.size > 16 * 1024 * 1024)
      process.exit(1);
    const bytes = Buffer.alloc(stat.size + 1);
    const length = fs.readSync(file, bytes, 0, bytes.length, 0);
    if (length !== stat.size || fs.fstatSync(file).ctimeMs !== stat.ctimeMs)
      process.exit(1);
    const root = JSON.parse(bytes.subarray(0, length).toString('utf8'));
    const inserts = root.flatMap(patch => patch.insert ?? []);
    const one = id => {
      const matches = inserts.filter(entry => entry.id === id);
      if (matches.length !== 1) process.exit(1);
      return matches[0].config;
    };
    const control = one('allrice-account-guest-control');
    const owner = one('allrice-native-web-owner');
    if (control.reverseOrigin !== owner.modelAdapter?.origin ||
        control.egressCapability !== owner.modelAdapter?.capability)
      process.exit(1);
    process.stdout.write(JSON.stringify({
      host: control.host,
      egressOrigin: control.reverseOrigin,
      egressDigest: createHash('sha256').update(control.egressCapability).digest('hex'),
      secret: control.secret,
      nonce: owner.nonce,
      modelAdapterId: owner.modelAdapter?.id,
      ...(control.modelSelection === true && { modelSelection: true }),
      ...(Array.isArray(owner.modelAdapter?.vocationalTools) &&
        owner.modelAdapter.vocationalTools.length > 0 && { vocationalTools: true }),
      origin: owner.baseUrl,
    }));
  } catch {
    process.exitCode = 1;
  } finally { fs.closeSync(file); }
`;

// v0.7.16 client/ipc.rs uses 12 SHA-256 bytes (24 hex chars) for the
// canonical directory; Darwin sys/un.h has sun_path[104], including NUL.
const CANONICAL_SOCKET_HASH_BYTES = 12;
const DARWIN_SOCKET_PATH_CAPACITY = 104;
const VM_ID_PATH_BYTES = 36; // Host-generated canonical UUID, kept in full.
const GUEST_WORK_DIRECTORY = '/work';

function personVmSandboxName(vmId: string, webUpgrade = false) {
  return 'allrice-' + vmId + (webUpgrade ? '-web' : '');
}

// Microsandbox v0.7.16 chooses the managed flat root through this journal.
// Only the single ordinary raw disk created by the production provider is
// eligible here. A different layout or unresolved rollover needs its own proof.
type LegacyFlatRoot = {
  schema?: unknown;
  volume_id?: unknown;
  layout?: unknown;
  device_id?: unknown;
  published_generation?: unknown;
  layers?: {
    layer_id?: unknown;
    path?: unknown;
    format?: unknown;
    integrity_root?: unknown;
  }[];
};

/** Read only the owned legacy sandbox's flat filesystem on the caller's
 * verified offline mount. The journal does not authorize arbitrary paths. */
export async function readRetainedLegacyPersonVmRootDisk(
  mount: string,
  originalMount: string,
  scope: Pick<PersonVmBinding, 'vmId' | 'personId' | 'organizationId'>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const native = join(mount, 'microsandbox');
  if ((await realpath(native)) !== native)
    throw new PersonVmAccountAttestationFailed();
  const upgrade = await readWebUpgrade(native, scope);
  if (upgrade === 'pending') throw new PersonVmAccountAttestationFailed();
  const sandbox = personVmSandboxName(
    UuidSchema.parse(scope.vmId),
    upgrade === 'complete',
  );
  const relative = join('microsandbox', 'sandboxes', sandbox);
  const root = join(mount, relative, 'rootfs.raw');
  const statePath = join(mount, relative, 'root-disk.json');
  if (
    (await realpath(root)) !== root ||
    (await realpath(statePath)) !== statePath
  )
    throw new PersonVmAccountAttestationFailed();
  const fd = await open(
    statePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const [state, raw, volume] = await Promise.all([
      fd.stat(),
      lstat(root),
      lstat(mount),
    ]);
    const owner = process.getuid?.();
    if (
      owner === undefined ||
      [state, raw].some(
        (file) =>
          !file.isFile() ||
          file.uid !== owner ||
          file.dev !== volume.dev ||
          file.nlink !== 1 ||
          (file.mode & 0o022) !== 0,
      ) ||
      (state.mode & 0o7777) !== 0o600 ||
      state.size > 64 * 1024
    )
      throw new PersonVmAccountAttestationFailed();
    const value: LegacyFlatRoot | null = JSON.parse(
      await fd.readFile({ signal, encoding: 'utf8' }),
    );
    const layer =
      Array.isArray(value?.layers) && value.layers.length === 1
        ? value.layers[0]
        : null;
    if (
      !value ||
      Object.keys(value).length !== 6 ||
      value.schema !== 'microsandbox.runtime-root-disk/1' ||
      typeof value.volume_id !== 'string' ||
      !/^vol_[a-f0-9]{32}$/.test(value.volume_id) ||
      value.layout !== 'flat-root' ||
      value.device_id !== 'vda' ||
      typeof value.published_generation !== 'number' ||
      !Number.isSafeInteger(value.published_generation) ||
      value.published_generation < 0 ||
      !layer ||
      Object.keys(layer).length !== 4 ||
      typeof layer.layer_id !== 'string' ||
      !/^layer_[a-f0-9]{32}$/.test(layer.layer_id) ||
      layer.format !== 'raw' ||
      layer.integrity_root !== null ||
      layer.path !== join(originalMount, relative, 'rootfs.raw')
    )
      throw new PersonVmAccountAttestationFailed();
    return root;
  } finally {
    await fd.close();
  }
}

type NativePaths = {
  home: string;
  config: string;
  userHome: string;
  upgrade?: PersonVmWebEndpointReceipt['upgrade'];
};

type RetainedMicrosandboxConfiguration = Readonly<{
  binary: string;
  libkrunfw: string;
  agentd: string;
  socketRoot: string;
  rootDiskGiB: number;
}>;

function configurationBytes(
  options: RetainedMicrosandboxConfiguration,
  home: string,
  target: string,
  memoryMiB: number,
) {
  return JSON.stringify({
    version: 1,
    home,
    allowed_backends: ['local'],
    paths: {
      msb: options.binary,
      libkrunfw: options.libkrunfw,
      agentd: options.agentd,
      ...Object.fromEntries(
        ['cache', 'sandboxes', 'volumes', 'snapshots', 'logs', 'secrets'].map(
          (name) => [name, join(name === 'sandboxes' ? target : home, name)],
        ),
      ),
    },
    sandbox_defaults: {
      cpus: 2,
      memory_mib: memoryMiB,
      oci: {
        root_disk: {
          kind: 'flat',
          size_mib: options.rootDiskGiB * 1024,
          clone: 'auto',
        },
      },
    },
  });
}
async function hasMicrosandboxSocketAlias(
  socketRoot: string,
  home: string,
  target: string,
) {
  try {
    const directory = await lstat(socketRoot);
    if (!directory.isDirectory() || (directory.mode & 0o777) !== 0o700)
      throw new PersonVmAccountAttestationFailed();
    const alias = await lstat(home);
    if (!alias.isSymbolicLink() || (await readlink(home)) !== target)
      throw new PersonVmAccountAttestationFailed();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}

/** Read the same configuration used for retained startup on the actual volume.
 * An offline mount may have a different host path from the saved launch path. */
export async function readRetainedMicrosandboxConfiguration(
  binding: Pick<PersonVmBinding, 'vmId' | 'organizationId' | 'personId'>,
  mount: string,
  originalMount: string,
  options: RetainedMicrosandboxConfiguration &
    Readonly<{ memoryMiB: number; restartMemoryEnabled: boolean }>,
  allowMissingSocketAlias = false,
) {
  const home = join(options.socketRoot, binding.vmId);
  const target = join(originalMount, 'microsandbox');
  const actualTarget = join(mount, 'microsandbox');
  const paths: NativePaths = {
    home,
    userHome: join(mount, 'host-home'),
    config: join(mount, 'msb-config.json'),
  };
  assertSocketHome(home);
  for (const directory of [actualTarget, paths.userHome]) {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700)
      throw new PersonVmAccountAttestationFailed();
  }
  const hasAlias = await hasMicrosandboxSocketAlias(
    options.socketRoot,
    home,
    target,
  );
  if (!hasAlias && !allowMissingSocketAlias)
    throw new PersonVmError('PROVIDER_FAILED');
  const config = await open(
    paths.config,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const expected = configurationBytes(
      options,
      home,
      target,
      options.memoryMiB,
    );
    const stat = await config.stat();
    if (
      !stat.isFile() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.size >
        Buffer.byteLength(
          configurationBytes(
            options,
            home,
            target,
            PERSON_VM_LAUNCH_MEMORY_MAX_MIB,
          ),
        )
    )
      throw new PersonVmAccountAttestationFailed();
    const saved = await config.readFile('utf8');
    if (saved !== expected) {
      // Preflight opens the retained CLI configuration read-only. For
      // unsealed VMs, a memory change takes effect under startup reservation;
      // for launch-sealed (v3/v4) VMs, tier changes still fail closed at
      // readonlyArtifactReference() so the account disk stays intact for
      // managed rebuild.
      if (!options.restartMemoryEnabled)
        throw new PersonVmAccountAttestationFailed();
      let previous: unknown;
      try {
        previous = JSON.parse(saved)?.sandbox_defaults?.memory_mib;
      } catch (cause) {
        throw new PersonVmAccountAttestationFailed(cause);
      }
      const memory = PersonVmLaunchMemoryMiBSchema.safeParse(previous);
      if (
        !memory.success ||
        saved !== configurationBytes(options, home, target, memory.data)
      )
        throw new PersonVmAccountAttestationFailed();
    }
  } finally {
    await config.close();
  }
  paths.upgrade = await readWebUpgrade(actualTarget, binding, !hasAlias);
  return { paths, hasAlias };
}

type AccountArtifactScope = {
  paths: NativePaths;
  scope: PersonVmStartingScope;
  stage: 'before-layout' | 'host-start';
};

function assertArtifactFact(
  account: AccountArtifactScope | undefined,
  verify: () => void,
) {
  try {
    verify();
  } catch (error) {
    if (
      account &&
      error instanceof PersonVmError &&
      error.code === 'PROVIDER_FAILED'
    )
      throw new PersonVmAccountAttestationFailed(error);
    throw error;
  }
}
type RestartMemoryRequest = Readonly<{
  binding: PersonVmBinding;
  memoryMiB: number;
}>;
type RestartMemoryReservation = Readonly<{
  signal: AbortSignal;
  assertCurrent(
    request: RestartMemoryRequest,
    signal: AbortSignal,
  ): Promise<void>;
  /** The capacity owner atomically rejects a revoked reservation or converts
   * it into a running charge for this exact binding. A committed charge
   * survives reservation expiry and cancellation until physical release. */
  commitRunning(
    request: RestartMemoryRequest,
    signal: AbortSignal,
  ): Promise<void>;
}>;
type NativeStartFence = Readonly<{
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
  commitRunning(): Promise<void>;
}>;
type NativeMemoryInspection = {
  name?: unknown;
  status?: unknown;
  config?: unknown;
  active_config?: unknown;
};

function matchesNativeMemory(config: unknown, memoryMiB: number) {
  const { memory_mib: memory, max_memory_mib: max } =
    (
      config as {
        resources?: { memory_mib?: unknown; max_memory_mib?: unknown };
      } | null
    )?.resources ?? {};
  if (
    typeof memory !== 'number' ||
    typeof max !== 'number' ||
    !Number.isInteger(memory) ||
    !Number.isInteger(max) ||
    memory <= 0 ||
    memory > max ||
    max > 0xffffffff
  )
    throw new PersonVmError('PROVIDER_FAILED');
  return memory === memoryMiB && max === memoryMiB;
}

function assertSocketHome(home: string) {
  const controlSocket = join(
    home,
    'run',
    'sandboxes',
    '0'.repeat(CANONICAL_SOCKET_HASH_BYTES * 2),
    'control.sock',
  );
  if (Buffer.byteLength(controlSocket) >= DARWIN_SOCKET_PATH_CAPACITY)
    throw new PersonVmError('PROVIDER_FAILED');
}

type NativeStopOptions = Readonly<{
  requireStopped: true;
  verifyPredecessorNames?: true;
  requirePresent?: true;
  beforeDispatch?: () => Promise<void>;
}>;

export interface PersonVmNativePort extends PersonVmGuestBootstrapPort {
  prepare(
    binding: PersonVmBinding,
    mount: string,
    signal: AbortSignal,
  ): Promise<void>;
  status(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<'absent' | 'stopped' | 'running' | 'unknown'>;
  readAttachedStatus?(
    binding: PersonVmBinding,
    mount: string,
    signal: AbortSignal,
    options?: Readonly<{
      requireUnambiguousName: true;
      restoreSocketAlias?: true;
    }>,
  ): ReturnType<PersonVmNativePort['status']>;
  /** Observe the original compute in an attached, retained disk without
   * preparing its config, changing its manifest or installing an owner. */
  assertRetainedStartup?(
    binding: PersonVmBinding,
    mount: string,
    signal: AbortSignal,
  ): Promise<void>;
  create(
    binding: PersonVmBinding,
    receipt: PersonVmEgressReceipt,
    signal: AbortSignal,
    web?: PersonVmWebEndpointReceipt,
  ): Promise<Readonly<{
    webChecked?: true;
    capacity?: NativeStartFence;
  }> | void>;
  prepareWebEndpoints?(
    binding: PersonVmBinding,
    roster: PersonVmWebRoster,
    signal: AbortSignal,
    options?: { runningOnly?: true; runningAccount?: true; retained?: true },
  ): Promise<PersonVmWebEndpointReceipt>;
  assertWebEndpoints?(
    receipt: PersonVmWebEndpointReceipt,
    signal: AbortSignal,
  ): Promise<void>;
  /** Guest cgroup controls only, not MSB physical RAM evidence. */
  memoryGuestReader?(
    scope: PersonVmStartingScope,
    configuration: Omit<
      Parameters<typeof createPersonVmGuestMemoryReader>[0],
      'binding' | 'probes' | 'cleanupSignal'
    >,
  ): ReturnType<typeof createPersonVmGuestMemoryReader>;
  memoryCommandObserver?(
    scope: PersonVmStartingScope,
    configuration: Omit<
      Parameters<typeof createPersonVmCommandMemoryObserver>[0],
      'binding' | 'probes' | 'native' | 'cleanupSignal'
    >,
  ): ReturnType<typeof createPersonVmCommandMemoryObserver>;
  /** True when both start operations report the physical dispatch boundary. */
  readonly observesStartDispatch?: true;
  start(
    binding: PersonVmBinding,
    signal: AbortSignal,
    onDispatch?: () => void,
  ): Promise<NativeStartFence | void>;
  /** Optional retained-start operation. It must verify both the artifact and
   * Web endpoints against the same fresh, post-start native inspection. */
  startWithWebEndpoints?(
    receipt: PersonVmWebEndpointReceipt,
    signal: AbortSignal,
    egress?: PersonVmEgressReceipt,
    onDispatch?: () => void,
    authorize?: PersonVmIdleStopDispatch,
  ): Promise<NativeStartFence | void>;
  stop(
    binding: PersonVmBinding,
    signal: AbortSignal,
    options?: NativeStopOptions,
  ): Promise<void>;
  /** Optional Host-only retirement operations. */
  stopIdle?(
    binding: PersonVmBinding,
    signal: AbortSignal,
    assertCurrent: () => Promise<void>,
    dispatch?: PersonVmIdleStopDispatch,
    options?: Readonly<{
      verifyPredecessorNames: true;
      attachedMount?: string;
    }>,
  ): Promise<void>;
  assertStopped?(binding: PersonVmBinding, signal: AbortSignal): Promise<void>;
  releaseDiskHome?(
    vmId: string,
    mount: string,
    signal: AbortSignal,
  ): Promise<void>;
  ping(binding: PersonVmBinding, signal: AbortSignal): Promise<void>;
}

export type PublicImageCacheVerifyLogEvent = Readonly<{
  event: 'cache-verify';
  cacheReceipt: 'hit' | 'fallback-full';
  reason?: PublicImageCacheVerifyFallbackReason;
  outcome: 'ok' | 'failed';
  durationMs: number;
  verifiedFiles?: number;
  receiptHitCount: number;
  receiptFallbackCount: number;
  receiptFallbackByReason?: Readonly<
    Partial<Record<PublicImageCacheVerifyFallbackReason, number>>
  >;
}>;

type MicrosandboxPersonVmOptions = {
  binary: string;
  libkrunfw: string;
  agentd: string;
  image: string;
  /** Host-selected boot specification, scoped to this organization. */
  launch?: Readonly<{
    organizationId?: string;
    profile: PersonVmLaunchProfile;
    /** Immutable, Host-sealed policy. The OCI inputs remain provider-wide. */
    resolveProfile?(organizationId: string): PersonVmLaunchProfile;
    artifactRoot: string;
    probeSha256: string;
    industryArtifactRoot?: string;
    /** Original digest-bound OCI bytes when no verified public cache is selected. */
    imageProof?: LaunchImageProof;
    /** Optional on the legacy launch path, required for the A2 account layout. */
    workDisk?: PersonVmWorkDiskOwner;
  }>;
  readonlyDshDirectory?: ReadonlyDshDirectory;
  readonlyDshRuntimeDisk?: ReadonlyDshRuntimeDisk;
  readonlyCommandMemoryDirectory?: ReadonlyCommandMemoryDirectory;
  publicImageCache?: PublicImageCache;
  finalizedJournalHighWater?: number;
  seededPublicCache?(vmId: string, signal: AbortSignal): Promise<boolean>;
  /** Read the StockProof-bound PublicImageCacheSeed under the active VM
   * startup lease and invoke `verify` inside that short lease fence before
   * returning. Fast fstat verification never runs outside the lease fence,
   * and slow full-SHA-256 fallback always runs after this hook exits. */
  readPreparedPublicImageCache?(
    binding: PersonVmBinding,
    mount: string,
    signal: AbortSignal,
    verify: (
      receipt: PublicImageCacheSeed | null | undefined,
      active: AbortSignal,
      assertCurrent: () => Promise<void>,
    ) => Promise<void>,
  ): Promise<void>;
  refreshBoundPublicCache?(
    binding: PersonVmBinding,
    mount: string,
    signal: AbortSignal,
    resumeOnly?: boolean,
  ): Promise<boolean>;
  onCacheVerify?(event: PublicImageCacheVerifyLogEvent): void;
  rootDiskGiB: number;
  socketRoot: string;
  /** Host-only platform configuration snapshot, never guest/request input. */
  memoryMiB?: number;
  /** Reserve against the physical binding. The capacity owner must keep
   * charging until it can confirm that binding is stopped or absent,
   * even if the signal aborts or the native start fails without an ACK. */
  restartMemory?: Readonly<{
    memoryMiB: number;
    reserve?(
      request: RestartMemoryRequest,
      signal: AbortSignal,
    ): Promise<RestartMemoryReservation>;
  }>;
  employeePortSlots?: number;
  runner?: CommandRunner;
  jobCleanupTimeoutMs?: number;
  onStartupTiming?: PersonVmStartupTimingObserver;
};

function checkMicrosandboxPersonVmConfiguration(
  options: MicrosandboxPersonVmOptions,
  canReserveRestartMemory: boolean,
) {
  const checkedOptions = {
    ...options,
    ...(options.launch ? { launch: Object.freeze({ ...options.launch }) } : {}),
    ...(options.restartMemory
      ? { restartMemory: Object.freeze({ ...options.restartMemory }) }
      : {}),
    ...(options.readonlyDshDirectory
      ? {
          readonlyDshDirectory: checkedReadonlyDshDirectory(
            options.readonlyDshDirectory,
          ),
        }
      : {}),
    ...(options.readonlyDshRuntimeDisk
      ? {
          readonlyDshRuntimeDisk: checkedReadonlyDshRuntimeDisk(
            options.readonlyDshRuntimeDisk,
          ),
        }
      : {}),
    ...(options.readonlyCommandMemoryDirectory
      ? {
          readonlyCommandMemoryDirectory: checkedReadonlyCommandMemoryDirectory(
            options.readonlyCommandMemoryDirectory,
          ),
        }
      : {}),
    ...(options.publicImageCache
      ? {
          publicImageCache: checkedPublicImageCache(
            options.publicImageCache,
            options.image,
          ),
        }
      : {}),
  };
  const memoryMiB =
    options.memoryMiB === undefined ? PERSON_VM_MEMORY_MIB : options.memoryMiB;
  let launch: PersonVmLaunchProfile | undefined;
  let resolveVolumes:
    ReturnType<typeof createReadonlyVolumeResolver> | undefined;
  if (options.launch) {
    launch = checkedPersonVmLaunchProfile(options.launch.profile);
    if (!checkedOptions.publicImageCache)
      assertLaunchImagePlatform(launch, options.launch.imageProof);
    resolveVolumes = createReadonlyVolumeResolver(
      options.launch.artifactRoot,
      options.launch.probeSha256,
      options.launch.industryArtifactRoot,
    );
    if (
      launch.imageRef !== options.image ||
      launch.memoryMiB !== memoryMiB ||
      (options.restartMemory &&
        options.restartMemory.memoryMiB !== launch.memoryMiB)
    )
      throw new PersonVmError('PROVIDER_FAILED');
  }
  if (
    ![
      options.binary,
      options.libkrunfw,
      options.agentd,
      options.socketRoot,
    ].every(isAbsolute) ||
    !/^.+@sha256:[a-f0-9]{64}$/.test(options.image) ||
    (options.readonlyCommandMemoryDirectory && !options.readonlyDshDirectory) ||
    (options.readonlyDshRuntimeDisk &&
      !options.readonlyCommandMemoryDirectory) ||
    !Number.isSafeInteger(memoryMiB) ||
    memoryMiB <= 0 ||
    (memoryMiB > PLATFORM_PERSON_VM_MEMORY_MAX_MIB &&
      (!launch || !canReserveRestartMemory)) ||
    !Number.isSafeInteger(memoryMiB * 1024 ** 2) ||
    !Number.isInteger(options.rootDiskGiB) ||
    options.rootDiskGiB <= 0 ||
    !Number.isFinite(options.jobCleanupTimeoutMs ?? 10000) ||
    (options.jobCleanupTimeoutMs ?? 10000) <= 0
  )
    throw new PersonVmError('PROVIDER_FAILED');
  assertSocketHome(
    join(checkedOptions.socketRoot, '0'.repeat(VM_ID_PATH_BYTES)),
  );
  return { options: checkedOptions, memoryMiB, launch, resolveVolumes };
}

/** Uses only the pinned public CLI. Does not edit Microsandbox's private DB. */
export class MicrosandboxPersonVm implements PersonVmNativePort {
  readonly observesStartDispatch = true;
  private readonly options: MicrosandboxPersonVmOptions;
  private readonly run: CommandRunner;
  private readonly memoryMiB: number;
  private readonly homes = new Map<string, NativePaths>();
  private readonly verifyRuntimeDisk = createReadonlyDshDiskVerifier();
  private readonly launch?: PersonVmLaunchProfile;
  private readonly resolveVolumes?: ReturnType<
    typeof createReadonlyVolumeResolver
  >;
  private readonly cacheReceiptStats: {
    hitCount: number;
    fallbackCount: number;
    fallbackByReason: Partial<
      Record<PublicImageCacheVerifyFallbackReason, number>
    >;
  } = {
    hitCount: 0,
    fallbackCount: 0,
    fallbackByReason: {},
  };
  /** Validate startup configuration without constructing a provider. */
  static validateConfiguration(
    options: MicrosandboxPersonVmOptions,
    canReserveRestartMemory: boolean,
  ) {
    checkMicrosandboxPersonVmConfiguration(options, canReserveRestartMemory);
  }

  constructor(options: MicrosandboxPersonVmOptions) {
    const checked = checkMicrosandboxPersonVmConfiguration(
      options,
      typeof options.restartMemory?.reserve === 'function',
    );
    this.options = checked.options;
    this.memoryMiB = checked.memoryMiB;
    this.launch = checked.launch;
    this.resolveVolumes = checked.resolveVolumes;
    this.run = options.runner ?? runCommand;
  }
  publicImageCacheReceiptStats(): PublicImageCacheReceiptStats {
    return Object.freeze({
      hitCount: this.cacheReceiptStats.hitCount,
      fallbackCount: this.cacheReceiptStats.fallbackCount,
      fallbackByReason: Object.freeze({
        ...this.cacheReceiptStats.fallbackByReason,
      }),
    });
  }
  private legacyName(binding: PersonVmBinding) {
    return personVmSandboxName(binding.vmId);
  }
  private name(binding: PersonVmBinding, paths = this.homes.get(binding.vmId)) {
    return personVmSandboxName(binding.vmId, Boolean(paths?.upgrade));
  }
  private async command(
    binding: PersonVmBinding,
    args: string[],
    signal: AbortSignal,
    readNonzeroExit = false,
  ) {
    const paths = this.homes.get(binding.vmId);
    if (!paths) throw new PersonVmError('PROVIDER_FAILED');
    return this.runWithPaths(paths, args, signal, readNonzeroExit);
  }
  private async dispatchStart(
    binding: PersonVmBinding,
    args: string[],
    signal: AbortSignal,
    onDispatch?: () => void,
    authorize?: PersonVmIdleStopDispatch,
  ) {
    const paths = this.homes.get(binding.vmId);
    if (!paths) throw new PersonVmError('PROVIDER_FAILED');
    const launch = async (active: AbortSignal) => {
      active.throwIfAborted();
      onDispatch?.();
      await this.runWithPaths(paths, args, active);
    };
    if (authorize) await authorize(signal, launch);
    else await launch(signal);
  }
  private runWithPaths(
    paths: NativePaths,
    args: string[],
    signal: AbortSignal,
    readNonzeroExit = false,
  ) {
    if (args[0] === 'exec') {
      const separator = args.indexOf('--', 2);
      if (separator !== -1 && !args.slice(2, separator).includes('--workdir')) {
        args = [
          ...args.slice(0, separator),
          '--workdir',
          GUEST_WORK_DIRECTORY,
          ...args.slice(separator),
        ];
      }
    }
    return this.run({
      executable: this.options.binary,
      args,
      signal,
      readNonzeroExit,
      env: {
        ...hostEnvironment(paths.userHome),
        MSB_HOME: paths.home,
        MSB_CONFIG_PATH: paths.config,
      },
    });
  }
  /** Requires a live operation fence; never retain an expired startup scope. */
  private managedMemoryProbes(
    scope: PersonVmStartingScope,
    cleanupTimeoutMs: number,
  ): PersonVmManagedProbePort {
    const binding = Object.freeze({ ...scope.binding });
    return {
      launch: (spec, signal) =>
        spawnMicrosandboxManagedProbe(
          {
            scope: {
              ...scope,
              binding,
              signal: AbortSignal.any([scope.signal, signal]),
            },
            name: this.name(binding),
            cleanupTimeoutMs,
            command: (args, running, nonzero) =>
              this.command(binding, args, running, nonzero),
          },
          spec,
        ),
    };
  }
  memoryGuestReader(
    scope: PersonVmStartingScope,
    configuration: Omit<
      Parameters<typeof createPersonVmGuestMemoryReader>[0],
      'binding' | 'probes' | 'cleanupSignal'
    >,
  ): ReturnType<typeof createPersonVmGuestMemoryReader> {
    const cleanupTimeoutMs = this.options.jobCleanupTimeoutMs;
    if (cleanupTimeoutMs === undefined)
      throw new PersonVmError('PROVIDER_FAILED');
    return createPersonVmGuestMemoryReader({
      ...configuration,
      binding: Object.freeze({ ...scope.binding }),
      probes: this.managedMemoryProbes(scope, cleanupTimeoutMs),
      cleanupSignal: () => AbortSignal.timeout(cleanupTimeoutMs),
    });
  }
  memoryCommandObserver(
    scope: PersonVmStartingScope,
    configuration: Omit<
      Parameters<typeof createPersonVmCommandMemoryObserver>[0],
      'binding' | 'probes' | 'native' | 'cleanupSignal'
    >,
  ): ReturnType<typeof createPersonVmCommandMemoryObserver> {
    const cleanupTimeoutMs = this.options.jobCleanupTimeoutMs;
    if (cleanupTimeoutMs === undefined)
      throw new PersonVmError('PROVIDER_FAILED');
    const binding = Object.freeze({ ...scope.binding });
    const observer = createPersonVmCommandMemoryObserver({
      ...configuration,
      binding,
      probes: this.managedMemoryProbes(scope, cleanupTimeoutMs),
      native: {
        name: this.name(binding),
        command: async (args, signal, nonzero) => {
          const running = AbortSignal.any([scope.signal, signal]);
          running.throwIfAborted();
          await scope.assertCurrent();
          running.throwIfAborted();
          const result = await this.command(binding, args, running, nonzero);
          running.throwIfAborted();
          await scope.assertCurrent();
          running.throwIfAborted();
          return result;
        },
      },
      cleanupSignal: () => AbortSignal.timeout(cleanupTimeoutMs),
    });
    return {
      observeCompletion: async (bindingInput, execution, signal) => {
        const running = AbortSignal.any([scope.signal, signal]);
        running.throwIfAborted();
        await scope.assertCurrent();
        running.throwIfAborted();
        const result = await observer.observeCompletion(
          bindingInput,
          execution,
          running,
        );
        running.throwIfAborted();
        await scope.assertCurrent();
        running.throwIfAborted();
        return result;
      },
    };
  }
  /** Warm the same verifier used by artifact() without allocating a VM. */
  async prewarmReadonlyDshRuntimeDisk(signal: AbortSignal): Promise<void> {
    const { readonlyDshRuntimeDisk, readonlyDshDirectory, image } =
      this.options;
    if (readonlyDshRuntimeDisk && readonlyDshDirectory)
      await this.verifyRuntimeDisk(
        readonlyDshRuntimeDisk,
        readonlyDshDirectory,
        image,
        signal,
      );
  }

  async prewarmReadonlyVolumes(
    signal: AbortSignal,
    organizationId?: string,
  ): Promise<void> {
    const selected =
      organizationId === undefined
        ? this.launch
        : this.launchFor(organizationId);
    if (selected) await this.resolveVolumes!(selected, signal);
  }

  private measureArtifactStartup<T>(
    branch: ArtifactBranch,
    run: (observe?: (step: ArtifactStep) => void) => Promise<T>,
  ) {
    const timing = this.options.onStartupTiming;
    if (!hasActivePersonVmStartupTiming(timing)) return run();
    const steps: ArtifactStep[] = [];
    return measurePersonVmStartupTiming(
      () => run((step) => steps.push(step)),
      (durationMs) => {
        const event = {
          phase: 'workDiskAndArtifact' as const,
          durationMs,
          artifact: { branch, steps },
        };
        return event;
      },
      timing,
    );
  }

  private async artifact(
    binding: PersonVmBinding,
    signal: AbortSignal,
    create = false,
    paths = this.homes.get(binding.vmId),
    custody?: PersonVmWorkDiskCustody,
    observe?: (step: ArtifactStep) => void,
  ) {
    const c = this.options.readonlyDshDirectory;
    const home = paths?.home;
    if (!c && !this.launch) {
      if (home) await assertNoReadonlyArtifactReference(home);
      return;
    }
    if (
      !paths ||
      !home ||
      (this.options.launch?.organizationId !== undefined &&
        this.options.launch.organizationId !== binding.organizationId)
    )
      throw new PersonVmError('PROVIDER_FAILED');
    const owner = this.options.launch?.workDisk;
    // The retained read path has verified its on-disk config even when this
    // process has not reconstructed the live home map yet.
    const selected = this.launchFor(binding.organizationId);
    const mount = dirname(paths.config);
    const work =
      selected &&
      owner &&
      (custody
        ? { custody, binding, owner, mount }
        : {
            receipt: await artifactStep(observe, 'workDiskReceipt', () =>
              issuePersonVmWorkDisk(owner, binding, mount, signal),
            ),
            binding,
          });
    const launch =
      selected &&
      (await artifactStep(observe, 'readonlyVolumeResolve', () =>
        this.resolveVolumes!(selected, signal, work || undefined, observe),
      ));
    const selectedDisk = await selectedReadonlyRuntimeDisk(
      home,
      this.options.readonlyDshRuntimeDisk,
      create,
      signal,
    );
    const replaceAbsentDisk =
      create && selectedDisk?.provision === 'directory'
        ? selectedDisk
        : undefined;
    const disk = replaceAbsentDisk ? undefined : selectedDisk;
    const artifact = !c
      ? undefined
      : await artifactStep(observe, 'runtimeDiskVerify', async () =>
          disk
            ? this.verifyRuntimeDisk(disk, c, this.options.image, signal)
            : {
                ...(await verifyReadonlyDshDirectory(
                  c,
                  this.options.image,
                  signal,
                )),
                cliSha256: undefined,
              },
        );
    const controls = this.options.readonlyCommandMemoryDirectory;
    let seal: Buffer | undefined;
    await artifactStep(observe, 'artifactReference', async () => {
      if (controls)
        await verifyReadonlyCommandMemoryDirectory(controls, signal);
      await readonlyArtifactReference(
        home,
        binding,
        c,
        create,
        signal,
        artifact?.descriptorSha256,
        controls,
        disk,
        replaceAbsentDisk,
        launch,
        (bytes) => {
          seal = bytes;
        },
      );
    });
    return {
      sandboxSha256: artifact?.sandboxSha256,
      cliSha256: artifact?.cliSha256,
      dshVersion: artifact?.dshVersion,
      seal,
      disk,
      launch,
    };
  }
  private async assertArtifact(
    binding: PersonVmBinding,
    signal: AbortSignal,
    running = true,
    web?: PersonVmWebEndpointReceipt,
    account?: AccountArtifactScope,
  ) {
    if (!this.options.readonlyDshDirectory && !this.launch && !web)
      return this.artifact(binding, signal);
    const [artifact] = await this.inspectAndAssertArtifact(
      binding,
      signal,
      running,
      web,
      account,
    );
    return artifact;
  }

  async attestRetainedDshGuest(binding: PersonVmBinding, signal: AbortSignal) {
    const artifact = await this.assertArtifact(binding, signal);
    const directory = this.options.readonlyDshDirectory;
    if (!directory || !artifact?.dshVersion)
      throw new PersonVmAccountAttestationFailed();
    return {
      dshVersion: artifact.dshVersion,
      artifactSha256: directory.artifactSha256,
    };
  }
  private async verifyLiveGuestMountsAndInspect(
    binding: PersonVmBinding,
    name: string,
    verified: NonNullable<
      Awaited<ReturnType<MicrosandboxPersonVm['artifact']>>
    >,
    active: AbortSignal,
    assertCustody: () => Promise<void>,
    paths: NativePaths | undefined,
    account?: AccountArtifactScope,
  ) {
    const c = this.options.readonlyDshDirectory;
    const mounts = readonlyArtifactMounts(
      c,
      this.options.readonlyCommandMemoryDirectory,
      verified.disk,
      verified.launch,
    );
    // Disk custody holds a shared VM row lock. Mount probes must use
    // that transaction's fence. Renewing the outer startup lease here
    // writes the same row on another connection.
    const probeAccount =
      account?.stage === 'before-layout'
        ? {
            ...account,
            scope: { ...account.scope, assertCurrent: assertCustody },
          }
        : account;
    const targets = mounts.map((mount) => mount.guest);
    if (verified.launch?.workDisk) targets.push('/');
    const verifyTwoStep = async () => {
      let report = await this.readLiveMountReport(
        binding,
        active,
        targets,
        probeAccount,
      );
      if (verified.launch?.workDisk && guestHasA2PrivateMount(report))
        report = await this.readLiveMountReport(
          binding,
          active,
          [...targets, LINUX_EMPLOYEE_GUEST.private],
          probeAccount,
        );
      if (account?.stage === 'host-start' && !guestHasA2PrivateMount(report))
        throw new PersonVmAccountAttestationFailed();
      assertArtifactFact(account, () =>
        assertReadonlyGuestMounts(report, mounts),
      );
    };
    if (account?.stage === 'host-start' && verified.launch?.workDisk) {
      let report: string | undefined;
      try {
        report = await this.readLiveMountReport(
          binding,
          active,
          [...targets, LINUX_EMPLOYEE_GUEST.private],
          probeAccount,
        );
      } catch (error) {
        active.throwIfAborted();
        // mount-proof exits non-zero (PROVIDER_FAILED) when the A2 private path
        // is missing or not a directory. Fall back ONLY on that probe failure so
        // missing A2 still reports PersonVmAccountAttestationFailed, while live
        // mount tampering or assertion errors fail closed without retrying.
        if (
          error instanceof PersonVmAccountAttestationFailed ||
          !(error instanceof PersonVmError && error.code === 'PROVIDER_FAILED')
        )
          throw error;
      }
      if (report === undefined) {
        await verifyTwoStep();
      } else {
        if (!guestHasA2PrivateMount(report))
          throw new PersonVmAccountAttestationFailed();
        assertArtifactFact(account, () =>
          assertReadonlyGuestMounts(report, mounts),
        );
      }
    } else {
      await verifyTwoStep();
    }
    const live = await this.inspectJson(binding, active, paths);
    assertArtifactFact(account, () =>
      assertReadonlyArtifactInspection(
        live,
        name,
        c,
        true,
        this.options.readonlyCommandMemoryDirectory,
        verified.disk,
        verified.launch,
      ),
    );
    return live;
  }
  private async inspectAndAssertArtifact(
    binding: PersonVmBinding,
    signal: AbortSignal,
    running: boolean,
    web?: PersonVmWebEndpointReceipt,
    account?: AccountArtifactScope,
    observe?: (step: ArtifactStep) => void,
  ) {
    const c = this.options.readonlyDshDirectory;
    const paths = account?.paths ?? this.homes.get(binding.vmId);
    const name = this.name(binding, paths);
    const owner = this.options.launch?.workDisk;
    if (running && this.launch && owner) {
      if (
        !paths ||
        !paths.home ||
        (this.options.launch?.organizationId !== undefined &&
          this.options.launch.organizationId !== binding.organizationId)
      )
        throw new PersonVmError('PROVIDER_FAILED');
      const selected = this.launchFor(binding.organizationId);
      if (!selected) throw new PersonVmError('PROVIDER_FAILED');
      // Warm static read-only volume and runtime-disk SHA-256 caches BEFORE
      // acquiring the PG FOR SHARE work-disk custody lock so a cold Worker
      // restart never hashes large ext4 volumes while holding row locks.
      await this.resolveVolumes!(selected, signal);
      if (c && this.options.readonlyDshRuntimeDisk) {
        const warmDisk = await selectedReadonlyRuntimeDisk(
          paths.home,
          this.options.readonlyDshRuntimeDisk,
          false,
          signal,
        );
        if (warmDisk)
          await this.verifyRuntimeDisk(warmDisk, c, this.options.image, signal);
      }
      const [verified, snapshot] = await withIssuedPersonVmWorkDisk(
        owner,
        binding,
        dirname(paths.config),
        signal,
        async (custody, active, assertCustody) => {
          const [artifact, inspection] = await this.inspectWithArtifact(
            binding,
            active,
            account?.paths,
            custody,
          );
          if (artifact.status === 'rejected') throw artifact.reason;
          if (inspection.status === 'rejected') throw inspection.reason;
          active.throwIfAborted();
          assertArtifactFact(account, () =>
            assertReadonlyArtifactInspection(
              inspection.value,
              name,
              c,
              true,
              this.options.readonlyCommandMemoryDirectory,
              artifact.value?.disk,
              artifact.value?.launch,
            ),
          );
          if (!artifact.value?.launch)
            throw new PersonVmError('PROVIDER_FAILED');
          const live = await this.verifyLiveGuestMountsAndInspect(
            binding,
            name,
            artifact.value,
            active,
            assertCustody,
            account?.paths,
            account,
          );
          return [artifact.value, live] as const;
        },
      );
      if (web) assertWebEndpointInspection(snapshot, name, web, true);
      return [verified, snapshot] as const;
    }
    const [artifact, inspection] = await this.inspectWithArtifact(
      binding,
      signal,
      account?.paths,
      undefined,
      observe,
    );
    if (artifact.status === 'rejected') throw artifact.reason;
    if (inspection.status === 'rejected') throw inspection.reason;
    signal.throwIfAborted();
    assertArtifactFact(account, () => {
      if (c || this.launch)
        assertReadonlyArtifactInspection(
          inspection.value,
          name,
          c,
          running,
          this.options.readonlyCommandMemoryDirectory,
          artifact.value?.disk,
          artifact.value?.launch,
        );
      else assertNoUnsealedNativeMounts(inspection.value);
    });
    let snapshot = inspection.value;
    if (running && artifact.value?.launch) {
      const verified = artifact.value;
      snapshot = await this.withWorkDisk(
        binding,
        verified,
        signal,
        (active, assertCustody) =>
          this.verifyLiveGuestMountsAndInspect(
            binding,
            name,
            verified,
            active,
            assertCustody,
            account?.paths,
            account,
          ),
        account?.paths,
      );
    }
    if (web) assertWebEndpointInspection(snapshot, name, web, true);
    return [artifact.value, snapshot] as const;
  }
  private withWorkDisk<T>(
    binding: PersonVmBinding,
    artifact: Awaited<ReturnType<MicrosandboxPersonVm['artifact']>>,
    signal: AbortSignal,
    operation: (
      active: AbortSignal,
      assertCurrent: () => Promise<void>,
    ) => Promise<T>,
    paths = this.homes.get(binding.vmId),
  ) {
    const owner = this.options.launch?.workDisk;
    const run = async (
      active: AbortSignal,
      assertCurrent: () => Promise<void>,
    ) => {
      if (artifact?.launch)
        await assertResolvedReadonlyVolumes(artifact.launch, active);
      return operation(active, assertCurrent);
    };
    if (!owner) return run(signal, async () => signal.throwIfAborted());
    const disk = artifact?.launch?.workDisk;
    if (!disk || !paths) throw new PersonVmError('PROVIDER_FAILED');
    return withVerifiedPersonVmWorkDisk(
      owner,
      binding,
      dirname(paths.config),
      disk,
      signal,
      run,
    );
  }
  private async readLiveMountReport(
    binding: PersonVmBinding,
    signal: AbortSignal,
    targets: readonly string[],
    account?: AccountArtifactScope,
  ) {
    const paths = account?.paths ?? this.homes.get(binding.vmId);
    if (!paths) throw new PersonVmError('PROVIDER_FAILED');
    const name = this.name(binding, paths);
    const cleanupTimeoutMs = this.options.jobCleanupTimeoutMs ?? 10_000;
    // The caller holds the physical lease. Detached exec only connects to a
    // running sandbox, unlike the foreground CLI which can implicitly boot it.
    const scope = account
      ? { ...account.scope, signal }
      : {
          binding,
          signal,
          assertCurrent: async () => {
            signal.throwIfAborted();
            if (
              paths !== this.homes.get(binding.vmId) ||
              name !== this.name(binding)
            )
              throw new PersonVmError('LEASE_LOST');
          },
        };
    const job = await spawnMicrosandboxManagedProbe(
      {
        scope,
        name,
        cleanupTimeoutMs,
        executionTimeoutSeconds: 10,
        command: (args, active, nonzero) =>
          this.runWithPaths(paths, args, active, nonzero),
      },
      {
        executable: READONLY_GUEST_MOUNT_PROBE,
        args: targets,
        workdir: dirname(READONLY_GUEST_MOUNT_PROBE),
      },
    );
    const exit = await job.wait(signal).catch(async (error) => {
      try {
        await job.cancelAndWait(AbortSignal.timeout(cleanupTimeoutMs));
      } catch (cleanup) {
        throw new PersonVmError('CLEANUP_INCOMPLETE', {
          cause: new AggregateError([error, cleanup]),
        });
      }
      throw error;
    });
    if (exit.exitCode !== 0 || exit.timedOut)
      throw new PersonVmError('PROVIDER_FAILED');
    return job.stdout(signal);
  }
  private async inspectJson(
    binding: PersonVmBinding,
    signal: AbortSignal,
    paths = this.homes.get(binding.vmId),
  ): Promise<unknown> {
    if (!paths) throw new PersonVmError('PROVIDER_FAILED');
    return JSON.parse(
      await this.runWithPaths(
        paths,
        ['inspect', this.name(binding, paths), '--format', 'json'],
        signal,
      ),
    );
  }
  private inspectWithArtifact(
    binding: PersonVmBinding,
    signal: AbortSignal,
    paths = this.homes.get(binding.vmId),
    custody?: PersonVmWorkDiskCustody,
    observe?: (step: ArtifactStep) => void,
  ) {
    // Join both reads even if the sealed reference rejects before the CLI.
    return Promise.allSettled([
      this.artifact(binding, signal, false, paths, custody, observe),
      artifactStep(observe, 'inspectJson', () =>
        this.inspectJson(binding, signal, paths),
      ),
    ]);
  }
  private async ensureSocketAlias(home: string, target: string) {
    await privateDirectory(this.options.socketRoot);
    if (
      !(await hasMicrosandboxSocketAlias(this.options.socketRoot, home, target))
    )
      await symlink(target, home, 'dir');
  }
  async prepare(binding: PersonVmBinding, mount: string, signal: AbortSignal) {
    const memoryMiB = this.memoryFor(binding);
    const home = join(this.options.socketRoot, binding.vmId);
    assertSocketHome(home);
    const target = join(mount, 'microsandbox');
    await privateDirectory(target);
    // Rejoin an elected cache cutover before the CLI can open its cache path.
    await this.options.refreshBoundPublicCache?.(binding, mount, signal, true);
    const userHome = join(mount, 'host-home');
    await privateDirectory(userHome);
    await this.ensureSocketAlias(home, target);
    const config = join(mount, 'msb-config.json');
    await writeFile(
      config,
      configurationBytes(this.options, home, target, memoryMiB),
      {
        mode: 0o600,
      },
    );
    this.homes.set(binding.vmId, {
      home,
      config,
      userHome,
      upgrade: await readWebUpgrade(home, binding),
    });
    const version = await this.command(binding, ['--version'], signal);
    if (!/\b0\.7\.16\b/.test(version))
      throw new PersonVmError('PROVIDER_FAILED');
  }
  private async readAttachedPaths(
    binding: PersonVmBinding,
    mount: string,
    restoreSocketAlias = false,
  ) {
    const { paths, hasAlias } = await readRetainedMicrosandboxConfiguration(
      binding,
      mount,
      mount,
      {
        ...this.options,
        memoryMiB: this.memoryFor(binding),
        restartMemoryEnabled: !!this.options.restartMemory,
      },
      restoreSocketAlias,
    );
    // On guarded retained startup only, recreate the normal short Host alias
    // after verifying the on-disk configuration and manifest. Use the same
    // public list path against the original MSB_HOME.
    if (!hasAlias)
      await this.ensureSocketAlias(paths.home, join(mount, 'microsandbox'));
    return paths;
  }
  async readAttachedStatus(
    binding: PersonVmBinding,
    mount: string,
    signal: AbortSignal,
    options?: Readonly<{
      requireUnambiguousName: true;
      restoreSocketAlias?: true;
    }>,
  ) {
    signal.throwIfAborted();
    const paths = await this.readAttachedPaths(
      binding,
      mount,
      options?.restoreSocketAlias,
    );
    const name = this.name(binding, paths);
    if (!options?.requireUnambiguousName)
      return this.namedStatus(binding, name, signal, paths);
    return (await this.predecessorStatuses(binding, paths, signal)).selected;
  }
  private async predecessorStatuses(
    binding: PersonVmBinding,
    paths: NativePaths,
    signal: AbortSignal,
  ) {
    const inventory = this.parseInventory(
      await this.runWithPaths(paths, ['list', '--format', 'json'], signal),
    );
    const name = this.name(binding, paths);
    const legacy = this.legacyName(binding);
    const alternate = name === legacy ? legacy + '-web' : legacy;
    const other = this.lifecycleState(inventory.get(alternate));
    if (
      other !== 'absent' &&
      !(paths.upgrade === 'complete' && other === 'stopped')
    )
      throw new PersonVmError('ACTIVITY_UNKNOWN');
    return {
      selected: this.lifecycleState(inventory.get(name)),
      retainedLegacy: other === 'stopped' ? legacy : undefined,
    };
  }
  /** For a fixed Host-authored read command, inside a physical lease that has
   * independently verified this already attached disk. Reopen the original
   * configuration without populating launch ownership or preparing the disk. */
  async readAttachedProbe(
    scope: PersonVmStartingScope,
    mount: string,
    commandSpec: PersonVmGuestCommand,
  ) {
    const { binding, signal } = scope;
    await scope.assertCurrent();
    signal.throwIfAborted();
    const paths = await this.readAttachedPaths(binding, mount);
    const directory = this.options.readonlyDshDirectory;
    const artifact = await this.artifact(binding, signal, false, paths);
    if (!directory || !artifact) throw new PersonVmError('PROVIDER_FAILED');
    const command = (args: string[], active: AbortSignal, nonzero?: boolean) =>
      this.runWithPaths(paths, args, active, nonzero);
    if (paths.upgrade === 'pending')
      throw new PersonVmError('WEB_ENDPOINTS_PREPARING');
    const name = this.name(binding, paths);
    if (!/\b0\.7\.16\b/.test(await command(['--version'], signal)))
      throw new PersonVmError('PROVIDER_FAILED');
    const inspect = JSON.parse(
      await command(['inspect', name, '--format', 'json'], signal),
    );
    assertReadonlyArtifactInspection(
      inspect,
      name,
      directory,
      true,
      this.options.readonlyCommandMemoryDirectory,
      artifact.disk,
      artifact.launch,
    );
    const cleanupTimeoutMs = this.options.jobCleanupTimeoutMs ?? 10_000;
    const job = await spawnMicrosandboxManagedProbe(
      { scope, name, cleanupTimeoutMs, executionTimeoutSeconds: 10, command },
      commandSpec,
    );
    let ended = false;
    try {
      const result = await job.wait(signal);
      ended = true;
      if (result.exitCode || result.timedOut)
        throw new PersonVmError('PROVIDER_FAILED');
      return await job.stdout(signal);
    } catch (error) {
      if (!ended) {
        try {
          await job.cancelAndWait(AbortSignal.timeout(cleanupTimeoutMs));
        } catch (cleanup) {
          throw new PersonVmError('CLEANUP_INCOMPLETE', {
            cause: new AggregateError([error, cleanup]),
          });
        }
      }
      throw error;
    }
  }
  private async rawStatus(
    binding: PersonVmBinding,
    signal: AbortSignal,
    paths = this.homes.get(binding.vmId),
    name = this.name(binding, paths),
  ) {
    if (!paths) throw new PersonVmError('PROVIDER_FAILED');
    const output = await this.runWithPaths(
      paths,
      ['list', '--format', 'json'],
      signal,
    );
    return this.parseInventory(output).get(name);
  }
  private async namedStatus(
    binding: PersonVmBinding,
    name: string,
    signal: AbortSignal,
    paths = this.homes.get(binding.vmId),
  ) {
    return this.lifecycleState(
      await this.rawStatus(binding, signal, paths, name),
    );
  }
  private parseInventory(output: string) {
    const rows: unknown = JSON.parse(output);
    if (!Array.isArray(rows)) throw new PersonVmError('PROVIDER_FAILED');
    const status = new Map<string, string>();
    for (const row of rows as unknown[]) {
      if (
        !row ||
        typeof row !== 'object' ||
        !('name' in row) ||
        typeof row.name !== 'string' ||
        !row.name ||
        status.has(row.name) ||
        !('status' in row) ||
        typeof row.status !== 'string' ||
        !row.status
      )
        throw new PersonVmError('ACTIVITY_UNKNOWN');
      status.set(row.name, row.status);
    }
    return status;
  }
  async status(binding: PersonVmBinding, signal: AbortSignal) {
    return this.lifecycleState(await this.rawStatus(binding, signal));
  }
  private lifecycleState(status: string | undefined) {
    if (status === undefined) return 'absent' as const;
    if (status === 'Running') return 'running' as const;
    if (status === 'Stopped' || status === 'Created' || status === 'Crashed')
      return 'stopped' as const;
    return 'unknown' as const;
  }
  private async assertRetainedState(
    binding: PersonVmBinding,
    paths: NativePaths,
    state: Awaited<ReturnType<MicrosandboxPersonVm['status']>>,
    signal: AbortSignal,
  ) {
    if (paths.upgrade === 'pending') {
      if (
        (state !== 'absent' && state !== 'stopped') ||
        (await this.namedStatus(
          binding,
          this.legacyName(binding),
          signal,
          paths,
        )) !== 'stopped'
      )
        throw new PersonVmError('WEB_ENDPOINTS_PREPARING');
    } else if (state !== 'stopped') {
      throw new PersonVmError('PROVIDER_FAILED');
    }
  }
  async assertRetainedStartup(
    binding: PersonVmBinding,
    mount: string,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    if (this.options.restartMemory) this.restartMemoryPolicy(binding);
    const paths = await this.readAttachedPaths(binding, mount, true);
    if (
      !/\b0\.7\.16\b/.test(
        await this.runWithPaths(paths, ['--version'], signal),
      )
    )
      throw new PersonVmError('PROVIDER_FAILED');
    const state = await this.namedStatus(
      binding,
      this.name(binding, paths),
      signal,
      paths,
    );
    await this.assertRetainedState(binding, paths, state, signal);
    signal.throwIfAborted();
  }
  async create(
    binding: PersonVmBinding,
    receipt: PersonVmEgressReceipt,
    signal: AbortSignal,
    web?: PersonVmWebEndpointReceipt,
  ) {
    const memoryMiB = this.memoryFor(binding);
    const paths = this.homes.get(binding.vmId);
    if (!paths) throw new PersonVmError('PROVIDER_FAILED');
    const timing = this.options.onStartupTiming;
    const artifact = await this.measureArtifactStartup(
      'create',
      async (observe) => {
        if (web) await assertPreparedWebEndpoints(paths.home, binding, web);
        if ((await this.status(binding, signal)) !== 'absent')
          throw new PersonVmError('PROVIDER_FAILED');
        const owner = this.options.launch?.workDisk;
        if (owner?.provisionFresh)
          await artifactStep(observe, 'workDiskReceipt', async () =>
            owner.provisionFresh!(binding, dirname(paths.config), signal),
          );
        return this.artifact(binding, signal, true, paths, undefined, observe);
      },
    );
    const trackCache = hasActivePersonVmStartupTiming(timing);
    const cacheStartedAt = performance.now();
    let cachePhase: 'cacheVerify' | 'cacheSeed' = 'cacheSeed';
    let cacheReceiptOutcome: 'hit' | 'fallback-full' | undefined;
    let cacheReceiptFallbackReason:
      PublicImageCacheVerifyFallbackReason | undefined;
    let cacheVerifiedFiles = 0;
    let cacheVerifySettled: 'ok' | 'failed' = 'ok';
    const recordFallback = (reason: PublicImageCacheVerifyFallbackReason) => {
      cacheReceiptOutcome = 'fallback-full';
      cacheReceiptFallbackReason = reason;
      this.cacheReceiptStats.fallbackCount += 1;
      this.cacheReceiptStats.fallbackByReason[reason] =
        (this.cacheReceiptStats.fallbackByReason[reason] ?? 0) + 1;
    };
    try {
      if (this.options.publicImageCache) {
        const hasSeed = await this.options.seededPublicCache?.(
          binding.vmId,
          signal,
        );
        const mount = dirname(paths.config);
        const nativeRoot = join(mount, 'microsandbox');
        if (hasSeed) {
          cachePhase = 'cacheVerify';
          // Cold-Start Wave 2 PR6 (user-approved 2026-12-10 after Wave 1
          // 61b8b4a9 measured cacheVerify = 5,864 ms > 2 s): verify StockProof
          // fstat receipt under the active startup lease and fail closed to
          // full SHA-256 recomputation on any mismatch. Residual risk: silent
          // bit rot or offline raw-block tampering preserving metadata requires
          // full SHA-256 to detect.
          const publicImageCache = this.options.publicImageCache;
          let inLeaseAttempt: PublicImageCacheReceiptAttempt | undefined;
          if (this.options.readPreparedPublicImageCache) {
            await this.options.readPreparedPublicImageCache(
              binding,
              mount,
              signal,
              async (boundReceipt, active, assertCurrent) => {
                inLeaseAttempt = await tryVerifyPublicImageCacheReceipt(
                  publicImageCache,
                  this.options.image,
                  nativeRoot,
                  active,
                  boundReceipt,
                );
                if (inLeaseAttempt.ok) await assertCurrent();
              },
            );
          }
          if (inLeaseAttempt?.ok) {
            recordPublicImageCacheReceiptHit();
            this.cacheReceiptStats.hitCount += 1;
            cacheReceiptOutcome = 'hit';
            cacheVerifiedFiles = inLeaseAttempt.verifiedFiles;
          } else if (inLeaseAttempt) {
            recordPublicImageCacheReceiptFallback(inLeaseAttempt.reason);
            recordFallback(inLeaseAttempt.reason);
            // Run slow full SHA-256 recomputation outside any lease DB tx.
            cacheVerifiedFiles = await verifySeededPublicImageCacheFull(
              publicImageCache,
              this.options.image,
              nativeRoot,
              signal,
            );
          } else {
            // Either readPreparedPublicImageCache is absent or a provider did
            // not invoke the in-lease verify callback; never accept an
            // un-fenced receipt hit—fail closed to full SHA-256.
            const verified = await verifySeededPublicImageCacheWithReceipt(
              publicImageCache,
              this.options.image,
              nativeRoot,
              signal,
              {
                receipt: undefined,
                onFallback: recordFallback,
              },
            );
            cacheVerifiedFiles = verified.verifiedFiles;
          }
        } else if (
          !(await this.options.refreshBoundPublicCache?.(
            binding,
            mount,
            signal,
          ))
        )
          await seedPublicImageCache(
            this.options.publicImageCache,
            this.options.image,
            nativeRoot,
            signal,
          );
      } else
        await this.command(
          binding,
          ['pull', this.options.image, '--materialize', 'flat', '--quiet'],
          signal,
        );
    } catch (error) {
      cacheVerifySettled = 'failed';
      throw error;
    } finally {
      const cacheDurationMs = Math.max(0, performance.now() - cacheStartedAt);
      if (cachePhase === 'cacheVerify' && cacheReceiptOutcome) {
        const event: PublicImageCacheVerifyLogEvent = Object.freeze({
          event: 'cache-verify' as const,
          cacheReceipt: cacheReceiptOutcome,
          ...(cacheReceiptFallbackReason && {
            reason: cacheReceiptFallbackReason,
          }),
          outcome: cacheVerifySettled,
          durationMs: Math.round(cacheDurationMs),
          ...(cacheVerifiedFiles > 0 && { verifiedFiles: cacheVerifiedFiles }),
          receiptHitCount: this.cacheReceiptStats.hitCount,
          receiptFallbackCount: this.cacheReceiptStats.fallbackCount,
          ...(this.cacheReceiptStats.fallbackCount > 0 && {
            receiptFallbackByReason: Object.freeze({
              ...this.cacheReceiptStats.fallbackByReason,
            }),
          }),
        });
        try {
          if (cacheReceiptOutcome === 'fallback-full') {
            console.warn('[person-vm.startup]', event);
          } else {
            console.info('[person-vm.startup]', event);
          }
        } catch {
          // Telemetry logging must never affect VM creation.
        }
        try {
          this.options.onCacheVerify?.(event);
        } catch {
          // Telemetry callbacks must never affect VM creation.
        }
      }
      if (trackCache) {
        emitPersonVmStartupTiming(
          {
            phase: cachePhase,
            durationMs: cacheDurationMs,
          },
          timing,
        );
      }
    }
    const args = [
      'create',
      this.options.image,
      '--name',
      this.name(binding),
      '--pull',
      'never',
      '--cpus',
      '2',
      '--max-cpus',
      '2',
      '--memory',
      `${memoryMiB}M`,
      '--max-memory',
      `${memoryMiB}M`,
      '--root-disk',
      `flat:${this.options.rootDiskGiB}G,clone=reflink`,
      '--net-default',
      'deny',
      // v0.7.16 treats --mkdir as a rootfs patch, rebuilding all OCI layers.
      // The unpatched image must boot from a directory that already exists.
      '--workdir',
      '/',
    ];
    args.push(
      ...this.mountArguments(artifact, '--mount-dir'),
      ...this.networkArguments(receipt, web),
    );
    // No native idle-timeout: detached DSH jobs may be active without touching it.
    const capacity =
      memoryMiB > PLATFORM_PERSON_VM_MEMORY_MAX_MIB
        ? await this.reserveRestartMemory(binding, signal)
        : undefined;
    await capacity?.assertCurrent();
    const active = capacity?.signal ?? signal;
    await measurePersonVmStartupTiming(
      () =>
        this.withWorkDisk(binding, artifact, active, (custody) =>
          this.command(binding, args, custody),
        ),
      (durationMs) => ({ phase: 'msbCreate', durationMs }),
      timing,
    );
    await capacity?.assertCurrent();
    await measurePersonVmStartupTiming(
      () => this.assertArtifact(binding, active, true, web),
      (durationMs) => ({ phase: 'postCreateVerify', durationMs }),
      timing,
    );
    await capacity?.assertCurrent();
    return web || capacity
      ? Object.freeze({
          ...(web && { webChecked: true as const }),
          ...(capacity && { capacity }),
        })
      : undefined;
  }
  private mountArguments(
    artifact: Awaited<ReturnType<MicrosandboxPersonVm['artifact']>>,
    directoryOption: '--mount-dir' | '--volume',
  ) {
    return readonlyArtifactMounts(
      this.options.readonlyDshDirectory,
      this.options.readonlyCommandMemoryDirectory,
      artifact?.disk,
      artifact?.launch,
    ).flatMap(({ type, host, guest, options }) => {
      const modes = [options.readonly ? 'ro' : 'rw'];
      if (options.nodev) modes.push('nodev');
      if (options.nosuid) modes.push('nosuid');
      if (options.noexec) modes.push('noexec');
      const flags = modes.join(',');
      return type === 'DiskImage'
        ? ['--mount-disk', `${host}:${guest}:format=raw,fstype=ext4,${flags}`]
        : [directoryOption, `${host}:${guest}:${flags}`];
    });
  }
  private networkArguments(
    receipt: PersonVmEgressReceipt,
    web?: PersonVmWebEndpointReceipt,
  ) {
    const args: string[] = [];
    for (const port of receipt.gatewayPorts)
      args.push('--net-rule', `allow:egress@host:tcp:${port}`);
    if (web) {
      for (const endpoint of web.slots ?? web.endpoints)
        args.push(
          '--net-rule',
          `allow:ingress@127.0.0.1/32:tcp:${endpoint.guestPort}`,
          '-p',
          `127.0.0.1:${endpoint.hostPort}:${endpoint.guestPort}`,
        );
    }
    return args;
  }

  private async ensureWorkDirectory(scope: PersonVmStartingScope) {
    const { binding, signal } = scope;
    const cleanupTimeoutMs = this.options.jobCleanupTimeoutMs ?? 10_000;
    let awaitingJobId = false;
    const job = await spawnMicrosandboxManagedProbe(
      {
        scope,
        name: this.name(binding),
        cleanupTimeoutMs,
        executionTimeoutSeconds: 10,
        command: (args, active, nonzero) => {
          awaitingJobId = args[0] === 'exec';
          return this.command(binding, args, active, nonzero);
        },
      },
      {
        executable: '/bin/mkdir',
        args: ['-p', '--', GUEST_WORK_DIRECTORY],
        workdir: '/bin',
      },
    ).catch((error: unknown) => {
      // Before an exact job ID is available, the startup owner still owns
      // rollback of the entire VM. Preserve any later exact-job cleanup error.
      if (
        awaitingJobId &&
        error instanceof PersonVmError &&
        error.code === 'CLEANUP_INCOMPLETE'
      )
        throw (
          error.cause ?? new PersonVmError('PROVIDER_FAILED', { cause: error })
        );
      throw error;
    });
    const result = await job.wait(signal).catch(async (error) => {
      try {
        await job.cancelAndWait(AbortSignal.timeout(cleanupTimeoutMs));
      } catch (cleanup) {
        throw new PersonVmError('CLEANUP_INCOMPLETE', {
          cause: new AggregateError([error, cleanup]),
        });
      }
      throw error;
    });
    if (result.exitCode !== 0 || result.timedOut)
      throw new PersonVmError('PROVIDER_FAILED');
  }
  async prepareWebEndpoints(
    binding: PersonVmBinding,
    roster: PersonVmWebRoster,
    signal: AbortSignal,
    options?: { runningOnly?: true; runningAccount?: true; retained?: true },
  ) {
    const paths = this.homes.get(binding.vmId);
    if (!paths) throw new PersonVmError('PROVIDER_FAILED');
    const state = await this.status(binding, signal);
    if (
      (options?.runningOnly || options?.runningAccount) &&
      state !== 'running'
    )
      throw new PersonVmError('RUNTIME_NOT_READY');
    if (
      options?.retained ||
      paths.upgrade === 'pending' ||
      (paths.upgrade === 'complete' && state === 'absent')
    )
      await this.assertRetainedState(binding, paths, state, signal);
    const name = this.name(binding);
    let inspection: unknown;
    const inspect = async () =>
      (inspection = JSON.parse(
        await this.command(
          binding,
          ['inspect', name, '--format', 'json'],
          signal,
        ),
      ));
    // Account employee enrollment lives in the running Host. Verify the
    // VM's unchanged physical ports using its original private receipt.
    const receipt = options?.runningAccount
      ? await readPreparedWebEndpoints(paths.home, binding)
      : await prepareWebEndpoints({
          directory: paths.home,
          binding,
          roster,
          employeePortSlots: this.options.employeePortSlots,
          state:
            state === 'absent' && paths.upgrade === 'pending'
              ? 'stopped'
              : state,
          ...(state === 'stopped' && {
            stoppedSandbox: {
              name,
              inspect,
              rebind: async (removals, additions) => {
                await this.command(
                  binding,
                  [
                    'modify',
                    name,
                    ...removals.flatMap((hostPort) => [
                      '--port-rm',
                      `127.0.0.1:${hostPort}/tcp`,
                    ]),
                    ...additions.flatMap(({ hostPort, guestPort }) => [
                      '-p',
                      `127.0.0.1:${hostPort}:${guestPort}`,
                    ]),
                    '--next-start',
                    '--format',
                    'json',
                  ],
                  signal,
                );
              },
            },
          }),
          signal,
        });
    if (
      options?.runningAccount &&
      (!receipt.slots || receipt.upgrade === 'pending')
    )
      throw new PersonVmError('WEB_ENDPOINTS_PREPARING');
    if (receipt.upgrade === 'pending') {
      paths.upgrade = receipt.upgrade;
      return receipt;
    }
    if (state !== 'absent') {
      assertWebEndpointInspection(
        inspection ?? (await inspect()),
        name,
        receipt,
        state === 'running',
      );
    }
    return receipt;
  }
  async assertWebEndpoints(
    receipt: PersonVmWebEndpointReceipt,
    signal: AbortSignal,
  ) {
    const [artifact, inspection] = await this.inspectWithArtifact(
      receipt.binding,
      signal,
    );
    if (inspection.status === 'rejected') throw inspection.reason;
    if (artifact.status === 'rejected') throw artifact.reason;
    signal.throwIfAborted();
    if (this.options.readonlyDshDirectory || this.launch)
      assertReadonlyArtifactInspection(
        inspection.value,
        this.name(receipt.binding),
        this.options.readonlyDshDirectory,
        true,
        this.options.readonlyCommandMemoryDirectory,
        artifact.value?.disk,
        artifact.value?.launch,
      );
    else assertNoUnsealedNativeMounts(inspection.value);
    assertWebEndpointInspection(
      inspection.value,
      this.name(receipt.binding),
      receipt,
      true,
    );
  }
  private async startNative(
    binding: PersonVmBinding,
    signal: AbortSignal,
    web?: PersonVmWebEndpointReceipt,
    onDispatch?: () => void,
    authorize?: PersonVmIdleStopDispatch,
  ): Promise<NativeStartFence | void> {
    const timing = this.options.onStartupTiming;
    const policy = this.options.restartMemory;
    if (policy === undefined) {
      // The default cap is also a cap: a cancelled modify may have persisted
      // a higher setting that only a start with new capacity may consume.
      const artifact = await this.measureArtifactStartup(
        'retained',
        async (observe) => {
          const [verified, raw] = await this.inspectAndAssertArtifact(
            binding,
            signal,
            false,
            undefined,
            undefined,
            observe,
          );
          const saved = raw as NativeMemoryInspection | null;
          if (
            saved?.name !== this.name(binding) ||
            typeof saved.status !== 'string' ||
            !['Stopped', 'Created', 'Crashed'].includes(saved.status) ||
            saved.active_config !== null ||
            !matchesNativeMemory(saved.config, this.memoryFor(binding))
          )
            throw new PersonVmError('PROVIDER_FAILED');
          return verified;
        },
      );
      await measurePersonVmStartupTiming(
        () =>
          this.withWorkDisk(binding, artifact, signal, (active) =>
            this.dispatchStart(
              binding,
              ['start', this.name(binding)],
              active,
              onDispatch,
              authorize,
            ),
          ),
        (durationMs) => ({ phase: 'msbStart', durationMs }),
        timing,
      );
      const started = await measurePersonVmStartupTiming(
        () => this.assertArtifact(binding, signal, true, web),
        (durationMs) => ({ phase: 'postCreateVerify', durationMs }),
        timing,
      );
      await this.releaseObsoleteSystemDisk(binding, signal, started);
      return;
    }

    const configured = this.restartMemoryPolicy(binding);
    const { memoryMiB } = configured;
    const name = this.name(binding);
    const inspect = async (
      active: AbortSignal,
      running: boolean,
      observe?: (step: ArtifactStep) => void,
    ) => {
      active.throwIfAborted();
      const [artifact, raw] = await this.inspectAndAssertArtifact(
        binding,
        active,
        running,
        running ? web : undefined,
        undefined,
        observe,
      );
      const value = raw as NativeMemoryInspection | null;
      const currentStatus = value?.status;
      if (
        value?.name !== name ||
        (running
          ? currentStatus !== 'Running'
          : (currentStatus !== 'Stopped' && currentStatus !== 'Crashed') ||
            value.active_config !== null)
      )
        throw new PersonVmError('PROVIDER_FAILED');
      return { value, artifact };
    };
    const { fence, stopped } = await this.measureArtifactStartup(
      'restart',
      async (observe) => {
        await inspect(signal, false, observe);
        const reserved = await artifactStep(
          observe,
          'restartMemoryReserve',
          () => this.reserveRestartMemory(binding, signal, configured),
        );
        const { signal: active, assertCurrent: assertCapacity } = reserved;

        await assertCapacity();
        let current = await inspect(active, false, observe);
        if (!matchesNativeMemory(current.value.config, memoryMiB)) {
          await assertCapacity();
          const result = await artifactStep(observe, 'modifyMemory', () =>
            this.command(
              binding,
              [
                'modify',
                name,
                '--memory',
                `${memoryMiB}M`,
                '--max-memory',
                `${memoryMiB}M`,
                '--next-start',
                '--format',
                'json',
              ],
              active,
            ),
          );
          active.throwIfAborted();
          const plan: {
            sandbox?: unknown;
            status?: unknown;
            policy?: unknown;
            applied?: unknown;
            conflicts?: unknown;
          } | null = JSON.parse(result);
          if (
            plan?.sandbox !== name ||
            plan.status !==
              (current.value.status === 'Crashed' ? 'crashed' : 'stopped') ||
            plan.policy !== 'next_start' ||
            plan.applied !== true ||
            !Array.isArray(plan.conflicts) ||
            plan.conflicts.length !== 0
          )
            throw new PersonVmError('PROVIDER_FAILED');
          await assertCapacity();
          current = await inspect(active, false, observe);
          if (!matchesNativeMemory(current.value.config, memoryMiB))
            throw new PersonVmError('PROVIDER_FAILED');
        }
        await assertCapacity();
        return { fence: reserved, stopped: current };
      },
    );
    const { signal: active, assertCurrent: assertCapacity } = fence;
    await measurePersonVmStartupTiming(
      () =>
        this.withWorkDisk(binding, stopped.artifact, active, (custody) =>
          this.dispatchStart(
            binding,
            ['start', name],
            custody,
            onDispatch,
            authorize,
          ),
        ),
      (durationMs) => ({ phase: 'msbStart', durationMs }),
      timing,
    );
    const started = await measurePersonVmStartupTiming(
      async () => {
        await assertCapacity();
        const { value: started, artifact } = await inspect(active, true);
        if (
          !matchesNativeMemory(started.config, memoryMiB) ||
          !matchesNativeMemory(started.active_config, memoryMiB)
        )
          throw new PersonVmError('PROVIDER_FAILED');
        await assertCapacity();
        return artifact;
      },
      (durationMs) => ({ phase: 'postCreateVerify', durationMs }),
      timing,
    );
    await this.releaseObsoleteSystemDisk(binding, active, started);
    return fence;
  }
  private async releaseObsoleteSystemDisk(
    binding: PersonVmBinding,
    signal: AbortSignal,
    artifact: Awaited<ReturnType<MicrosandboxPersonVm['artifact']>>,
  ) {
    const highWater = this.options.finalizedJournalHighWater;
    const paths = this.homes.get(binding.vmId);
    const backing = artifact?.launch?.workDisk?.accountImageReceipt;
    if (!highWater || highWater < 2 || !paths || !backing || !artifact?.seal)
      return;
    const mount = dirname(paths.config);
    const homeDir = join(mount, 'microsandbox');
    try {
      if (
        !(await readdir(homeDir)).some(
          (name) =>
            name.startsWith('.allrice-dsh-resign-') && name.endsWith('.json'),
        )
      )
        return;
      const disk = await readRetainedLegacyPersonVmRootDisk(
        mount,
        mount,
        binding,
        signal,
      );
      await finalizePersonVmResignSystemDisk(
        homeDir,
        this.name(binding),
        binding,
        disk,
        highWater,
        signal,
        {
          backing: { volumeUuid: backing.volumeUuid, inode: backing.inode },
          seal: artifact.seal,
        },
      );
    } catch {
      if (!signal.aborted)
        console.warn(
          '[person-vm] system disk backup cleanup will retry at next start',
        );
    }
  }
  private restartMemoryPolicy(binding: PersonVmBinding) {
    const policy = this.options.restartMemory;
    const { reserve } = policy ?? {};
    const memoryMiB = this.options.launch?.resolveProfile
      ? this.memoryFor(binding)
      : policy?.memoryMiB;
    if (
      typeof memoryMiB !== 'number' ||
      !PersonVmLaunchMemoryMiBSchema.safeParse(memoryMiB).success ||
      (memoryMiB > PLATFORM_PERSON_VM_MEMORY_MAX_MIB && !this.launch) ||
      typeof reserve !== 'function'
    )
      throw new PersonVmError('PROVIDER_FAILED');
    return { memoryMiB, reserve };
  }
  private async reserveRestartMemory(
    binding: PersonVmBinding,
    signal: AbortSignal,
    { memoryMiB, reserve } = this.restartMemoryPolicy(binding),
  ): Promise<NativeStartFence> {
    const request = Object.freeze({
      binding: Object.freeze({ ...binding }),
      memoryMiB,
    });
    const reservation = await reserve(request, signal);
    if (typeof reservation.commitRunning !== 'function')
      throw new PersonVmError('PROVIDER_FAILED');
    const active = AbortSignal.any([signal, reservation.signal]);
    return Object.freeze({
      signal: active,
      assertCurrent: async () => {
        active.throwIfAborted();
        await reservation.assertCurrent(request, active);
        active.throwIfAborted();
      },
      commitRunning: async () => {
        active.throwIfAborted();
        await reservation.commitRunning(request, active);
      },
    });
  }
  async start(
    binding: PersonVmBinding,
    signal: AbortSignal,
    onDispatch?: () => void,
  ) {
    return this.startNative(binding, signal, undefined, onDispatch);
  }
  async startWithWebEndpoints(
    receipt: PersonVmWebEndpointReceipt,
    signal: AbortSignal,
    egress?: PersonVmEgressReceipt,
    onDispatch?: () => void,
    authorize?: PersonVmIdleStopDispatch,
  ) {
    if (receipt.upgrade === 'pending') {
      if (!egress) throw new PersonVmError('EGRESS_UNAVAILABLE');
      return this.restoreWebUpgrade(
        receipt,
        egress,
        signal,
        onDispatch,
        authorize,
      );
    }
    return this.startNative(
      receipt.binding,
      signal,
      receipt,
      onDispatch,
      authorize,
    );
  }
  private async restoreWebUpgrade(
    web: PersonVmWebEndpointReceipt,
    egress: PersonVmEgressReceipt,
    signal: AbortSignal,
    onDispatch?: () => void,
    authorize?: PersonVmIdleStopDispatch,
  ) {
    const timing = this.options.onStartupTiming;
    const { binding } = web;
    const memoryMiB = this.memoryFor(binding);
    const memory = this.options.restartMemory
      ? this.restartMemoryPolicy(binding)
      : undefined;
    const paths = this.homes.get(binding.vmId);
    if (!paths || paths.upgrade !== 'pending' || !web.slots)
      throw new PersonVmError('WEB_ENDPOINTS_PREPARING');
    const source = this.legacyName(binding);
    const target = this.name(binding);
    if ((await this.namedStatus(binding, source, signal)) !== 'stopped')
      throw new PersonVmError('WEB_ENDPOINTS_PREPARING');
    await assertPreparedWebEndpoints(paths.home, binding, web);
    const state = await this.namedStatus(binding, target, signal);
    let capacity: NativeStartFence | void;
    if (state === 'absent') {
      const { artifact, reference, reserved } =
        await this.measureArtifactStartup('upgrade', async (observe) => {
          const verified = await this.artifact(
            binding,
            signal,
            false,
            paths,
            undefined,
            observe,
          );
          if (verified?.launch) {
            const saved: unknown = await artifactStep(
              observe,
              'inspectJson',
              async () =>
                JSON.parse(
                  await this.command(
                    binding,
                    ['inspect', source, '--format', 'json'],
                    signal,
                  ),
                ),
            );
            assertReadonlyArtifactInspection(
              saved,
              source,
              this.options.readonlyDshDirectory,
              false,
              this.options.readonlyCommandMemoryDirectory,
              verified.disk,
              verified.launch,
            );
          }
          const name = 'before-web-slots';
          const snapReference = `${source}:${name}`;
          const entries: unknown = JSON.parse(
            await this.command(
              binding,
              ['snap', 'ls', '--group', source, '--format', 'json'],
              signal,
            ),
          );
          if (!Array.isArray(entries))
            throw new PersonVmError('PROVIDER_FAILED');
          if (
            !entries.some(
              (entry) => entry?.name === name && entry?.group === source,
            )
          )
            await this.command(
              binding,
              ['snap', 'create', name, '--sandbox', source, '--integrity'],
              signal,
            );
          await this.command(
            binding,
            ['snap', 'verify', snapReference],
            signal,
          );
          const fence = memory
            ? await artifactStep(observe, 'restartMemoryReserve', () =>
                this.reserveRestartMemory(binding, signal, memory),
              )
            : undefined;
          return {
            artifact: verified,
            reference: snapReference,
            reserved: fence,
          };
        });
      capacity = reserved;
      const active = capacity?.signal ?? signal;
      await capacity?.assertCurrent();
      active.throwIfAborted();
      await measurePersonVmStartupTiming(
        () =>
          this.withWorkDisk(binding, artifact, active, (custody) =>
            this.dispatchStart(
              binding,
              [
                'restore',
                reference,
                '--name',
                target,
                '--cpus',
                '2',
                '--memory',
                `${memoryMiB}M`,
                '--net-default',
                'deny',
                ...this.mountArguments(artifact, '--volume'),
                ...this.networkArguments(egress, web),
              ],
              custody,
              onDispatch,
              authorize,
            ),
          ),
        (durationMs) => ({ phase: 'msbStart', durationMs }),
        timing,
      );
      await measurePersonVmStartupTiming(
        async () => {
          const [, raw] = await this.inspectAndAssertArtifact(
            binding,
            active,
            true,
            web,
          );
          const restored = raw as NativeMemoryInspection | null;
          if (
            restored?.name !== target ||
            restored.status !== 'Running' ||
            !matchesNativeMemory(restored.config, memoryMiB) ||
            !matchesNativeMemory(restored.active_config, memoryMiB)
          )
            throw new PersonVmError('PROVIDER_FAILED');
        },
        (durationMs) => ({ phase: 'postCreateVerify', durationMs }),
        timing,
      );
    } else if (state === 'stopped') {
      const inspection: unknown = JSON.parse(
        await this.command(
          binding,
          ['inspect', target, '--format', 'json'],
          signal,
        ),
      );
      assertWebEndpointInspection(inspection, target, web, false);
      capacity = await this.startNative(
        binding,
        signal,
        web,
        onDispatch,
        authorize,
      );
    } else throw new PersonVmError('WEB_ENDPOINTS_PREPARING');
    await capacity?.assertCurrent();
    (capacity?.signal ?? signal).throwIfAborted();
    await commitWebUpgrade(paths.home, web);
    paths.upgrade = 'complete';
    return capacity;
  }
  async stop(
    binding: PersonVmBinding,
    signal: AbortSignal,
    options?: NativeStopOptions,
  ) {
    const paths = this.homes.get(binding.vmId);
    if (options?.verifyPredecessorNames && !paths)
      throw new PersonVmError('PROVIDER_FAILED');
    const prior = options?.verifyPredecessorNames
      ? await this.predecessorStatuses(binding, paths!, signal)
      : undefined;
    const state = prior?.selected ?? (await this.status(binding, signal));
    if (options?.requirePresent && state !== 'stopped')
      throw new PersonVmError('ACTIVITY_UNKNOWN');
    if (options?.requireStopped && state !== 'stopped' && state !== 'absent')
      throw new PersonVmError('ACTIVITY_UNKNOWN');
    // An exiting runtime can publish Stopped before releasing ownership.
    // The native stop operation joins the known runtime before we detach.
    if (prior?.retainedLegacy) {
      await options?.beforeDispatch?.();
      await this.command(binding, ['stop', prior.retainedLegacy], signal);
      const retained = await this.namedStatus(
        binding,
        prior.retainedLegacy,
        signal,
      );
      if (retained !== 'stopped' && retained !== 'absent')
        throw new PersonVmError('CLEANUP_INCOMPLETE');
    }
    if (state === 'absent') return;
    await options?.beforeDispatch?.();
    await this.command(binding, ['stop', this.name(binding)], signal);
    const after = await this.status(binding, signal);
    if (after !== 'stopped' && after !== 'absent')
      throw new PersonVmError('CLEANUP_INCOMPLETE');
  }
  async stopIdle(
    binding: PersonVmBinding,
    signal: AbortSignal,
    assertCurrent: () => Promise<void>,
    dispatch?: PersonVmIdleStopDispatch,
    options?: Readonly<{
      verifyPredecessorNames: true;
      attachedMount?: string;
    }>,
  ) {
    const paths =
      options?.attachedMount === undefined
        ? this.homes.get(binding.vmId)
        : await this.readAttachedPaths(binding, options.attachedMount);
    if (!paths) throw new PersonVmError('PROVIDER_FAILED');
    const name = this.name(binding, paths);
    const stopNamed = (target: string, active: AbortSignal) =>
      this.runWithPaths(paths, ['stop', target], active);
    const prior = options
      ? await this.predecessorStatuses(binding, paths, signal)
      : undefined;
    const status =
      prior?.selected ?? (await this.namedStatus(binding, name, signal, paths));
    if (status !== 'running') throw new PersonVmError('ACTIVITY_UNKNOWN');
    // Join the stopped legacy runtime before acquiring the authorization
    // transaction for dispatch to the live Web runtime.
    if (prior?.retainedLegacy) {
      await assertCurrent();
      signal.throwIfAborted();
      await stopNamed(prior.retainedLegacy, signal);
      const state = await this.namedStatus(
        binding,
        prior.retainedLegacy,
        signal,
        paths,
      );
      if (state !== 'stopped' && state !== 'absent')
        throw new PersonVmError('CLEANUP_INCOMPLETE');
    }
    await assertCurrent();
    signal.throwIfAborted();
    let commandJoined = false;
    const stop = async (active: AbortSignal) => {
      // The native runner starts synchronously. Dispatch authority can return
      // the transaction as soon as this hands back the command's join promise.
      await stopNamed(name, active);
      commandJoined = true;
    };
    if (dispatch) {
      try {
        await dispatch(signal, stop);
      } catch (error) {
        // Closing the read-only authority transaction may fail after the
        // command joined. The physical lease still owns terminal readback.
        if (!commandJoined) throw error;
      }
      if (!commandJoined) throw new PersonVmError('ACTIVITY_UNKNOWN');
    } else await stop(signal);
    if ((await this.rawStatus(binding, signal, paths, name)) !== 'Stopped')
      throw new PersonVmError('CLEANUP_INCOMPLETE');
  }
  async assertStopped(binding: PersonVmBinding, signal: AbortSignal) {
    // Caller must already have proof that the native stop joined. This read
    // only verifies that the same stopped instance is still current.
    if ((await this.rawStatus(binding, signal)) !== 'Stopped')
      throw new PersonVmError('ACTIVITY_UNKNOWN');
    signal.throwIfAborted();
  }
  async releaseDiskHome(vmId: string, mount: string, signal: AbortSignal) {
    const home = join(this.options.socketRoot, vmId);
    assertSocketHome(home);
    signal.throwIfAborted();
    try {
      if ((await readlink(home)) !== join(mount, 'microsandbox'))
        throw new PersonVmError('CLEANUP_INCOMPLETE');
      signal.throwIfAborted();
      await unlink(home);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    signal.throwIfAborted();
    this.homes.delete(vmId);
  }
  async ping(binding: PersonVmBinding, signal: AbortSignal) {
    await this.command(binding, ['ping', this.name(binding)], signal);
    await this.inspectAndAssertArtifact(binding, signal, true);
  }
  /** The production owner checks this before publishing the account entry.
   * The mounted disk and Guest are still attested on the current VM lease. */
  requireAccountLaunchProfile(organizationId?: string): PersonVmLaunchProfile {
    const launch =
      organizationId === undefined
        ? this.launch
        : this.launchFor(organizationId);
    if (
      !launch ||
      !this.options.launch?.workDisk ||
      !this.options.readonlyDshDirectory
    )
      throw new PersonVmError('PROVIDER_FAILED');
    return launch;
  }

  private launchFor(organizationId: string) {
    const resolveProfile = this.options.launch?.resolveProfile;
    if (!resolveProfile) return this.launch;
    const profile = checkedPersonVmLaunchProfile(
      resolveProfile(organizationId),
    );
    if (
      profile.imageRef !== this.launch?.imageRef ||
      profile.imageDigest !== this.launch.imageDigest ||
      (profile.memoryMiB > PLATFORM_PERSON_VM_MEMORY_MAX_MIB &&
        typeof this.options.restartMemory?.reserve !== 'function')
    )
      throw new PersonVmError('PROVIDER_FAILED');
    return profile;
  }

  private memoryFor(binding: PersonVmBinding) {
    return this.launchFor(binding.organizationId)?.memoryMiB ?? this.memoryMiB;
  }

  /** Bind the selected profile to this compute and its inspected work and
   * readonly volumes before exposing the A2 sandbox seal. */
  async attestAccountGuest(
    scope: PersonVmStartingScope,
    profile: PersonVmLaunchProfile,
    options: {
      attachedMount: string;
      stage: 'before-layout' | 'host-start';
    },
  ) {
    return measurePersonVmStartupTiming(
      async () => {
        const configured = this.requireAccountLaunchProfile(
          scope.binding.organizationId,
        );
        if (
          JSON.stringify(checkedPersonVmLaunchProfile(profile)) !==
          JSON.stringify(configured)
        )
          throw new PersonVmAccountAttestationFailed();
        await scope.assertCurrent();
        const paths = await this.accountPaths(scope, options.attachedMount);
        const artifact = await this.assertArtifact(
          scope.binding,
          scope.signal,
          true,
          undefined,
          { scope, paths, stage: options.stage },
        );
        const guestRoot = this.options.readonlyDshDirectory?.guestDirectory;
        const runtimeDigest = guestRoot?.slice('/opt/allrice/dsh/'.length);
        if (
          !guestRoot?.startsWith('/opt/allrice/dsh/') ||
          !runtimeDigest ||
          !/^[a-f0-9]{64}$/.test(runtimeDigest) ||
          !artifact?.launch?.workDisk ||
          !artifact?.sandboxSha256
        )
          throw new PersonVmAccountAttestationFailed();
        await scope.assertCurrent();
        return {
          runtimeDigest,
          bwrapSha256: artifact.sandboxSha256,
          cliSha256: artifact.cliSha256,
          ...(artifact.dshVersion && { dshVersion: artifact.dshVersion }),
        };
      },
      (durationMs) => ({
        phase: 'attest',
        durationMs,
        stage: options.stage,
      }),
      this.options.onStartupTiming,
    );
  }

  async openAccountWebGuest(
    scope: PersonVmStartingScope,
    attachedMount: string,
    openingSignal = scope.signal,
  ) {
    const signal = AbortSignal.any([scope.signal, openingSignal]);
    const paths = await this.accountPaths({ ...scope, signal }, attachedMount);
    const { binding } = scope;
    const receipt = await readPreparedWebEndpoints(paths.home, binding);
    const name = this.name(binding, paths);
    const options = {
      scope,
      name,
      cleanupTimeoutMs: this.options.jobCleanupTimeoutMs ?? 10_000,
      command: (args: string[], active: AbortSignal, nonzero?: boolean) =>
        this.runWithPaths(paths, args, active, nonzero),
      onStartupTiming: this.options.onStartupTiming,
    };
    assertWebEndpointInspection(
      JSON.parse(
        await options.command(['inspect', name, '--format', 'json'], signal),
      ),
      name,
      receipt,
      true,
    );
    await scope.assertCurrent();
    const readRetainedAccountControl =
      this.readRetainedAccountControl.bind(this);
    return {
      receipt,
      ...microsandboxWebProbes(options),
      async readRetainedControl(active: AbortSignal): Promise<unknown> {
        await scope.assertCurrent();
        const value = await readRetainedAccountControl(
          { ...scope, signal: AbortSignal.any([scope.signal, active]) },
          attachedMount,
        );
        await scope.assertCurrent();
        if (value.length > 2048) throw new PersonVmError('PROVIDER_FAILED');
        try {
          return JSON.parse(value);
        } catch {
          throw new PersonVmError('PROVIDER_FAILED');
        }
      },
      stage: (files: PersonVmMemoryGuestPlan['files']) =>
        stageAccountWebFiles({
          ...options,
          files,
          stagingRoot: paths.userHome,
        }),
    };
  }

  async assertRetainedGuestAccess(
    scope: PersonVmStartingScope,
    mount: string,
    files: readonly Readonly<{ path: string; digest: string }>[],
  ) {
    if (!files.length || files.length > 3)
      throw new PersonVmError('EGRESS_BINDING_INVALID');
    const result = await this.readAttachedProbe(scope, mount, {
      executable: '/usr/local/bin/node',
      args: [
        '-e',
        `
        const fs = require('node:fs');
        const { createHash } = require('node:crypto');
        const digests = process.argv.slice(1).map(path => {
          const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
          try {
            const before = fs.fstatSync(fd);
            if (!before.isFile() || (before.mode & 0o7777) !== 0o600 ||
                before.nlink !== 1 || before.size > 4096) process.exit(1);
            const bytes = Buffer.alloc(before.size + 1);
            const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
            if (length !== before.size || before.ctimeMs !== fs.fstatSync(fd).ctimeMs)
              process.exit(1);
            return createHash('sha256').update(bytes.subarray(0, length)).digest('hex');
          } finally { fs.closeSync(fd); }
        });
        process.stdout.write(JSON.stringify(digests));
      `,
        ...files.map(({ path }) => path),
      ],
    });
    if (result !== JSON.stringify(files.map(({ digest }) => digest)))
      throw new PersonVmError('EGRESS_BINDING_INVALID');
    await scope.assertCurrent();
  }

  private readRetainedAccountControl(
    scope: PersonVmStartingScope,
    mount: string,
  ) {
    return this.readAttachedProbe(scope, mount, {
      executable: '/usr/local/bin/node',
      args: ['-e', READ_RETAINED_ACCOUNT_CONTROL],
    });
  }

  /** A restart uses the same attested VM, installed launcher and sandbox. */
  async launchPreparedAccountGuest(
    scope: PersonVmStartingScope,
    plan: Pick<PersonVmMemoryGuestPlan, 'launcher' | 'env'>,
    command: PersonVmGuestCommand,
    profile: PersonVmLaunchProfile,
    attachedMount: string,
    dispatch: PersonVmGuestLaunchDispatch,
  ) {
    const seal = await this.attestAccountGuest(scope, profile, {
      attachedMount,
      stage: 'host-start',
    });
    return await measurePersonVmStartupTiming(
      async () => {
        const paths = await this.accountPaths(scope, attachedMount);
        const readonly = this.options.readonlyDshDirectory;
        if (!readonly) throw new PersonVmError('PROVIDER_FAILED');
        const launch = microsandboxPreparedLauncher({
          scope,
          plan,
          name: this.name(scope.binding, paths),
          command: (args, signal, nonzero) =>
            this.runWithPaths(paths, args, signal, nonzero),
          cleanupTimeoutMs: this.options.jobCleanupTimeoutMs ?? 10_000,
          retained: 'hot-retained',
          dshSandbox: {
            guestDirectory: readonly.guestDirectory,
            sha256: seal.bwrapSha256,
            cliSha256: seal.cliSha256,
          },
        });
        return launch(command, dispatch);
      },
      (durationMs) => ({ phase: 'dispatch', durationMs }),
      this.options.onStartupTiming,
    );
  }

  private async accountPaths(
    scope: PersonVmStartingScope,
    attachedMount?: string,
  ) {
    await scope.assertCurrent();
    const paths =
      attachedMount === undefined
        ? this.homes.get(scope.binding.vmId)
        : await this.readAttachedPaths(scope.binding, attachedMount);
    if (
      !paths ||
      (await this.predecessorStatuses(scope.binding, paths, scope.signal))
        .selected !== 'running'
    )
      throw new PersonVmError('ACTIVITY_UNKNOWN');
    await scope.assertCurrent();
    return paths;
  }

  /** Recover the handle of the exact retained account Host job. */
  async attachAccountGuestJob(
    scope: PersonVmStartingScope,
    jobId: string,
    attachedMount: string,
  ): Promise<PersonVmManagedJob> {
    const state = await this.inspectAccountGuestJob(
      scope,
      jobId,
      attachedMount,
    );
    if (state.job.state !== 'running')
      throw new PersonVmError('RUNTIME_NOT_READY');
    const paths = await this.accountPaths(scope, attachedMount);
    const control = microsandboxJobControl({
      name: this.name(scope.binding, paths),
      cleanupTimeoutMs: this.options.jobCleanupTimeoutMs ?? 10_000,
      command: (args, active, nonzero) =>
        this.runWithPaths(paths, args, active, nonzero),
    });
    await scope.assertCurrent();
    return Object.freeze({
      binding: scope.binding,
      jobId,
      wait: (signal: AbortSignal) => control.nativeWait(jobId, signal),
      observeExit: (signal: AbortSignal, connectionLost: AbortSignal) =>
        control.observeExit(jobId, signal, connectionLost),
      cancelAndWait: async (signal: AbortSignal) => {
        const inspected = readMicrosandboxJobInspection(
          await this.runWithPaths(
            paths,
            [
              'inspect',
              this.name(scope.binding, paths),
              '--job',
              jobId,
              '--format',
              'json',
            ],
            signal,
          ),
          jobId,
        );
        if (inspected.runtimeBootId !== state.job.runtimeBootId)
          throw new PersonVmError('LEASE_LOST');
        return control.cancelAndWait(jobId, signal);
      },
    });
  }

  /** Observe only a durably acknowledged managed job. No new exec and no
   * treating an absent job, missing socket, or audit timeout as a join. */
  async inspectAccountGuestJob(
    scope: PersonVmStartingScope,
    jobId: string,
    attachedMount?: string,
  ) {
    if (!jobId || jobId.length > 256 || /[\s\0]/.test(jobId))
      throw new PersonVmError('PROVIDER_FAILED');
    const paths = await this.accountPaths(scope, attachedMount);
    const name = this.name(scope.binding, paths);
    const inspect = (active: AbortSignal) =>
      this.runWithPaths(
        paths,
        ['inspect', name, '--job', jobId, '--format', 'json'],
        active,
      ).then((output) => readMicrosandboxJobInspection(output, jobId));
    const job = await inspect(scope.signal);
    const joined =
      job.state === 'exited'
        ? readMicrosandboxJobExit(
            await this.runWithPaths(
              paths,
              ['wait', name, '--job', jobId, '--format', 'json'],
              scope.signal,
              true,
            ),
          )
        : null;
    await scope.assertCurrent();
    scope.signal.throwIfAborted();
    if (
      joined &&
      (job.exitCode !== joined.exitCode || job.timedOut !== joined.timedOut)
    )
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    return { job, joined };
  }

  async bootstrap(
    scope: PersonVmStartingScope,
    plan: PersonVmMemoryGuestPlan,
    employee?: Parameters<PersonVmGuestBootstrapPort['bootstrap']>[2],
  ) {
    const paths = this.homes.get(scope.binding.vmId);
    if (!paths) throw new PersonVmError('PROVIDER_FAILED');
    const readonly = this.options.readonlyDshDirectory;
    const controls = this.options.readonlyCommandMemoryDirectory;
    const timing = this.options.onStartupTiming;
    // Earlier artifacts need no added native inspection. An enabled backend
    // must come from the exact active read-only mount for this binding.
    const artifact = await measurePersonVmStartupTiming(
      async () => {
        let verified: Awaited<
          ReturnType<MicrosandboxPersonVm['assertArtifact']>
        >;
        if (controls) {
          verified = await this.assertArtifact(scope.binding, scope.signal);
        } else if (
          readonly &&
          (
            await verifyReadonlyDshDirectory(
              readonly,
              this.options.image,
              scope.signal,
            )
          ).sandboxSha256
        ) {
          verified = await this.assertArtifact(scope.binding, scope.signal);
        }
        if (employee) UuidSchema.parse(employee.employeeInstanceId);
        else await this.ensureWorkDirectory(scope);
        return verified;
      },
      (durationMs) => ({ phase: 'bootstrap', durationMs }),
      timing,
    );
    return bootstrapMicrosandbox({
      scope,
      plan,
      ...(employee && { employee }),
      name: this.name(scope.binding),
      stagingRoot: paths.userHome,
      readonlyCommandMemoryDirectory: controls?.guestDirectory,
      ...(readonly &&
        artifact?.sandboxSha256 && {
          dshSandbox: {
            guestDirectory: readonly.guestDirectory,
            sha256: artifact.sandboxSha256,
            cliSha256: artifact.cliSha256,
          },
        }),
      cleanupTimeoutMs: this.options.jobCleanupTimeoutMs ?? 10000,
      onStartupTiming: timing,
      command: async (args, signal, readNonzeroExit) => {
        // Local file staging happens before this dispatch boundary.
        if (args[0] === 'cp') await scope.assertCurrent();
        return this.command(scope.binding, args, signal, readNonzeroExit);
      },
    });
  }
  /** Trusted diagnostics only. CLI abort is not proof of guest cancellation. */
  async exec(
    binding: PersonVmBinding,
    args: readonly string[],
    signal: AbortSignal,
  ) {
    return this.command(
      binding,
      ['exec', this.name(binding), '--', ...args],
      signal,
    );
  }
}

markPersonVmStartupTimingWrapped(
  MicrosandboxPersonVm.prototype.attestAccountGuest,
);
markPersonVmStartupTimingWrapped(
  MicrosandboxPersonVm.prototype.launchPreparedAccountGuest,
);
