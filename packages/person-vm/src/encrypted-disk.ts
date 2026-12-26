import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
} from 'node:fs/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PersonVmError } from './contract.ts';
import {
  DiskStorageVolume,
  matchesDiskFile,
  matchesStockManifest,
  readDiskManifest,
  readStockFileReceipts,
  type DiskManifest,
  type StorageVolume,
  type VolumeFileReceipt,
} from './disk-file-identity.ts';
import {
  DiskPoolLedger,
  missing,
  privatePersonVmDirectory,
  syncDiskPoolDirectory,
  systemPathNormalizer,
} from './disk-pool-ledger.ts';
import { hostEnvironment, runCommand, type CommandRunner } from './process.ts';
import {
  apfsDiskPlatform,
  luksXfsDiskPlatform,
  type EncryptedDiskPlatform,
  type MountedEncryptedImage,
} from './encrypted-disk-platform.ts';
import { ACCOUNT_WORK_DISK_NAME } from './readonly-artifact.ts';

export type PersonDisk = Readonly<{ vmId: string; tier: 'warm' | 'cold' }>;
type EraseOptions = Readonly<{
  identitySha256: string | null;
  beforeErase(mount: string): Promise<void>;
}>;
type StockDeletionProof = Readonly<{
  image: PersonVmDiskIdentity;
  manifest: NonNullable<Awaited<ReturnType<typeof readDiskManifest>>>;
  key: PersonVmDiskIdentity;
  imageVolumeUuid: string;
  keyVolumeUuid: string;
}>;
export type PersonVmDiskInspection =
  | Readonly<{ state: 'absent' | 'unknown' }>
  | Readonly<{ state: 'ready'; disk: PersonDisk; identitySha256?: string }>;
export type PersonVmDiskIdentity = Readonly<{ device: string; inode: string }>;
export type VerifiedDiskImage = VolumeFileReceipt & { legacyDevice?: string };
type MountState =
  | Readonly<{ state: 'unknown' }>
  | Readonly<{ state: 'absent' }>
  | Readonly<{ state: 'attached'; mount: string }>;
type PersonVmMountInspection =
  | Readonly<{ state: 'unknown' }>
  | (Exclude<MountState, { state: 'unknown' }> &
      Readonly<{
        image: PersonVmDiskIdentity;
        imageReceipt?: VerifiedDiskImage;
      }>);
export type PersonVmAttachedMountInspection =
  | Readonly<{ state: 'unknown' }>
  | (Exclude<MountState, { state: 'unknown' }> &
      Readonly<{
        disk: PersonDisk;
        image: PersonVmDiskIdentity;
        imageReceipt?: VerifiedDiskImage;
      }>);
export type PersonVmAttachedMountExpected =
  | Readonly<{
      tier?: PersonDisk['tier'];
      image?: PersonVmDiskIdentity;
      acrossTier?: undefined;
    }>
  | Readonly<{
      tier?: PersonDisk['tier'];
      image: PersonVmDiskIdentity;
      acrossTier: true;
    }>;
export type ReleaseMountOperation<T> = (
  mount: string,
  image: PersonVmDiskIdentity,
  receipt: VerifiedDiskImage,
) => Promise<T>;

export interface PersonVmDiskPort {
  /** Host-only non-destructive reconciliation of this vmId's two storage locations. */
  inspect(vmId: string, signal: AbortSignal): Promise<PersonVmDiskInspection>;
  /** Independently confirm a previously retired VM's disk, key and mount are absent. */
  confirmAbsence?(vmId: string, signal: AbortSignal): Promise<boolean>;
  /** Formal Host references that need an owner before allocating new storage. */
  listFormalDiskIds?(signal: AbortSignal): Promise<string[]>;
  inspectDeletionTarget?(
    vmId: string,
    signal: AbortSignal,
    erasingIdentity?: string,
  ): Promise<PersonVmDiskInspection>;
  verifyDeletionDetached?(
    disk: PersonDisk,
    signal: AbortSignal,
  ): Promise<string>;
  inspectMount?(
    disk: PersonDisk,
    signal: AbortSignal,
    expected?: Readonly<{ image: PersonVmDiskIdentity; acrossTier?: true }>,
  ): Promise<PersonVmMountInspection>;
  inspectAttachedMount?(
    vmId: string,
    signal: AbortSignal,
    expected?: PersonVmAttachedMountExpected,
  ): Promise<PersonVmAttachedMountInspection>;
  /** Returns the creation identity only when this call formatted a new image. */
  create(
    disk: PersonDisk,
    signal: AbortSignal,
    beforeKeyWrite?: () => Promise<void>,
  ): Promise<PersonVmDiskIdentity | void>;
  attach(
    disk: PersonDisk,
    signal: AbortSignal,
    beforeDispatch?: () => void,
    beforeReceiptUpgrade?: () => Promise<void>,
  ): Promise<string>;
  verifyAttachedMount?(
    disk: PersonDisk,
    signal: AbortSignal,
  ): Promise<string | null>;
  detach(
    disk: PersonDisk,
    signal: AbortSignal,
    onDetached?: (mount: string) => Promise<void>,
    options?: Readonly<{ skipWorkDiskRecovery?: boolean }>,
  ): Promise<void>;
  move(
    disk: PersonDisk,
    tier: PersonDisk['tier'],
    signal: AbortSignal,
  ): Promise<PersonDisk>;
  delete(
    disk: PersonDisk,
    signal: AbortSignal,
    erase?: EraseOptions,
  ): Promise<void>;
}
export interface PersonVmKeyStore {
  readOrCreate(
    vmId: string,
    beforeWrite?: () => Promise<void>,
  ): Promise<Buffer>;
  read(vmId: string, links?: 1n | 2n): Promise<Buffer>;
  delete(vmId: string): Promise<void>;
  confirmAbsence?(vmId: string): Promise<boolean>;
  listDiskIds?(signal: AbortSignal): Promise<string[]>;
}

function checkedId(vmId: string) {
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      vmId,
    )
  ) {
    throw new PersonVmError('PROVIDER_FAILED');
  }
  return vmId;
}
export async function privateDirectory(path: string) {
  if (!isAbsolute(path)) throw new PersonVmError('PROVIDER_FAILED');
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new PersonVmError('PROVIDER_FAILED');
  await chmod(path, 0o700);
}

async function privateFileIds(
  path: string,
  suffix: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const directory = await privatePersonVmDirectory(path);
  if (!directory) return [];
  const ids: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.name.endsWith(suffix)) continue;
    if (!entry.isFile()) throw new PersonVmError('CLEANUP_INCOMPLETE');
    ids.push(checkedId(entry.name.slice(0, -suffix.length)));
  }
  signal.throwIfAborted();
  return ids;
}

async function readWorkDiskSuperblock(path: string) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return null;
  });
  if (!file) return null;
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || Number(info.uid) !== process.getuid?.())
      throw new Error('Invalid work disk file');
    if (info.size < 2048n) return null;
    const superblock = Buffer.alloc(128);
    const { bytesRead } = await file.read(
      superblock,
      0,
      superblock.length,
      1024,
    );
    if (bytesRead !== superblock.length)
      throw new Error('Short read of work disk superblock');
    if (superblock.readUInt16LE(0x38) !== 0xef53) return null;
    return {
      device: info.dev,
      inode: info.ino,
      clean: superblock.readUInt16LE(0x3a) === 0x0001,
      needsRecovery: (superblock.readUInt32LE(0x60) & 0x0004) !== 0,
    };
  } finally {
    await file.close();
  }
}

async function findE2fsck() {
  for (const path of [
    '/opt/homebrew/opt/e2fsprogs/sbin/e2fsck',
    '/usr/local/opt/e2fsprogs/sbin/e2fsck',
    '/sbin/e2fsck',
    '/usr/sbin/e2fsck',
  ]) {
    if (
      await access(path, constants.X_OK).then(
        () => true,
        () => false,
      )
    )
      return path;
  }
  throw new Error('e2fsck unavailable');
}

/** Dedicated host directory only. Never use a DSH plugin storageDir or guest path. */
export class FilePersonVmKeyStore implements PersonVmKeyStore {
  private volume?: DiskStorageVolume;

  constructor(private readonly root: string) {}
  filePath(id: string) {
    return join(this.root, `${checkedId(id)}.key`);
  }
  async readOrCreate(id: string, beforeWrite?: () => Promise<void>) {
    await privateDirectory(this.root);
    const value = randomBytes(48).toString('hex');
    if (beforeWrite) await beforeWrite();
    try {
      const file = await open(
        this.filePath(id),
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await file.writeFile(value);
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return this.read(id);
  }
  async read(id: string, links: 1n | 2n = 1n) {
    const root = await privatePersonVmDirectory(this.root);
    if (!root) throw new PersonVmError('PROVIDER_FAILED');
    const directory = await lstat(root, { bigint: true });
    const file = await open(
      this.filePath(id),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat({ bigint: true });
      if (
        !directory.isDirectory() ||
        !stat.isFile() ||
        stat.dev !== directory.dev ||
        stat.uid !== directory.uid ||
        stat.nlink !== links ||
        (stat.mode & 0o7777n) !== 0o600n ||
        stat.size !== 96n
      )
        throw new PersonVmError('PROVIDER_FAILED');
      return Buffer.from(await file.readFile());
    } finally {
      await file.close();
    }
  }
  async delete(id: string) {
    await rm(this.filePath(id), { force: true });
  }
  async fileIdentity(id: string, signal: AbortSignal, run: CommandRunner) {
    const info = await lstat(this.filePath(id), { bigint: true }).catch(
      (error: unknown) => {
        if (!missing(error)) throw error;
        return null;
      },
    );
    if (!info) return null;
    const volume = await this.storageVolume(signal, run);
    if (
      !info.isFile() ||
      info.nlink !== 1n ||
      String(info.dev) !== volume.device ||
      info.uid !== BigInt(process.getuid!()) ||
      (info.mode & 0o7777n) !== 0o600n ||
      info.size !== 96n
    )
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    return { volume, inode: String(info.ino) };
  }
  storageVolume(signal: AbortSignal, run: CommandRunner) {
    this.volume ??= new DiskStorageVolume(this.root, run);
    return this.volume.read(signal);
  }
  async confirmAbsence(id: string) {
    const root = await privatePersonVmDirectory(this.root);
    if (!root) return false;
    try {
      await lstat(join(root, basename(this.filePath(id))));
      return false;
    } catch (error) {
      if (!missing(error)) throw error;
    }
    await syncDiskPoolDirectory(root);
    return true;
  }
  listDiskIds(signal: AbortSignal) {
    return privateFileIds(this.root, '.key', signal);
  }
}

export type EncryptedPersonVmDiskOptions = {
  root: string;
  keys: PersonVmKeyStore;
  capacityGiB: number;
  runner?: CommandRunner;
};

/** Common manifests, custody, work-disk recovery, tiering and stock rebinding. */
export class EncryptedPersonVmDisk implements PersonVmDiskPort {
  private readonly run: CommandRunner;
  private readonly volume: DiskStorageVolume;
  private readonly ledger: DiskPoolLedger;
  constructor(
    private readonly options: EncryptedPersonVmDiskOptions,
    private readonly platform: EncryptedDiskPlatform,
  ) {
    this.run = options.runner ?? runCommand;
    this.volume = new DiskStorageVolume(options.root, this.run);
    this.ledger = new DiskPoolLedger(options.root);
    if (!Number.isSafeInteger(options.capacityGiB) || options.capacityGiB <= 0)
      throw new PersonVmError('PROVIDER_FAILED');
  }
  get allocationBandBytes() {
    return this.platform.allocationBandBytes;
  }
  imagePath(disk: PersonDisk) {
    return this.image(disk);
  }
  private image(disk: PersonDisk) {
    return join(
      this.options.root,
      disk.tier,
      `${checkedId(disk.vmId)}${this.platform.suffix}`,
    );
  }
  private mount(disk: PersonDisk) {
    return join(this.options.root, 'mounts', checkedId(disk.vmId));
  }
  private manifest(vmId: string) {
    return join(this.options.root, 'manifests', `${checkedId(vmId)}.json`);
  }
  /** Trusted adapter only. Transferring ownership requires these exact paths. */
  poolFiles(disk: PersonDisk) {
    return { image: this.image(disk), manifest: this.manifest(disk.vmId) };
  }
  verifyStorageVolume(signal: AbortSignal) {
    return this.volume.read(signal);
  }
  private async info(
    signal: AbortSignal,
    canonical: ReturnType<typeof systemPathNormalizer>,
  ): Promise<{ images: MountedEncryptedImage[] }> {
    const images = await this.platform.images(signal);
    if (Array.isArray(images)) {
      for (const image of images) {
        signal.throwIfAborted();
        if (typeof image?.['image-path'] === 'string')
          image['image-path'] = await canonical(image['image-path']);
        if (Array.isArray(image?.['system-entities'])) {
          for (const entity of image['system-entities']) {
            const point = entity?.['mount-point'];
            if (typeof point === 'string')
              entity['mount-point'] = await canonical(point);
          }
        }
      }
    }
    return { images };
  }
  private async mountState(
    disk: PersonDisk,
    signal: AbortSignal,
    previous?: PersonDisk,
    mount = this.mount(disk),
  ): Promise<MountState> {
    const canonical = systemPathNormalizer();
    const image = await canonical(this.image(disk));
    const oldImage = previous && (await canonical(this.image(previous)));
    const canonicalMount = await canonical(mount);
    const { images } = await this.info(signal, canonical);
    signal.throwIfAborted();
    if (!Array.isArray(images)) return { state: 'unknown' };
    const matches = images.filter(
      (entry) =>
        entry['image-path'] === image ||
        (oldImage !== undefined && entry['image-path'] === oldImage) ||
        entry['system-entities']?.some(
          (entity) => entity['mount-point'] === canonicalMount,
        ),
    );
    if (!matches.length) return { state: 'absent' };
    if (
      matches.length !== 1 ||
      matches[0]?.['image-path'] !== image ||
      matches[0]['system-entities']?.filter(
        (entity) => entity['mount-point'] === canonicalMount,
      ).length !== 1
    )
      return { state: 'unknown' };
    return { state: 'attached', mount };
  }
  private async isAttached(disk: PersonDisk, signal: AbortSignal) {
    const match = await this.mountState(disk, signal);
    if (match.state === 'unknown')
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    return match.state === 'attached';
  }
  private async withKey<T>(
    disk: PersonDisk,
    create: boolean,
    fn: (key: Buffer) => Promise<T>,
    beforeKeyWrite?: () => Promise<void>,
    links: 1n | 2n = 1n,
  ) {
    const key = await (create
      ? this.options.keys.readOrCreate(disk.vmId, beforeKeyWrite)
      : this.options.keys.read(disk.vmId, links));
    const input = Buffer.concat([key, Buffer.from([0])]);
    try {
      return await fn(input);
    } finally {
      key.fill(0);
      input.fill(0);
    }
  }
  async verifyImageKey(
    disk: PersonDisk,
    signal: AbortSignal,
    keyLinks: 1n | 2n = 1n,
  ) {
    await this.withKey(
      disk,
      false,
      (key) => this.platform.verifyKey(this.image(disk), key, signal),
      undefined,
      keyLinks,
    );
  }

  /** Pool entries may not have a live device or an occupied mount point. */
  async verifyOffline(disk: PersonDisk, signal: AbortSignal) {
    const canonical = systemPathNormalizer();
    const image = await canonical(this.image(disk));
    const mount = await canonical(this.mount(disk));
    const actual = await stat(image, { bigint: true }).catch(
      (error: unknown) => {
        if (missing(error)) return null;
        throw error;
      },
    );
    const observe = async (disappeared?: string) => {
      const state = await this.info(signal, canonical);
      if (
        !Array.isArray(state.images) ||
        state.images.some(
          (entry) =>
            !entry ||
            typeof entry['image-path'] !== 'string' ||
            entry['image-path'] === image ||
            entry['image-path'] === disappeared ||
            !Array.isArray(entry['system-entities']) ||
            entry['system-entities'].some(
              (entity) => !entity || entity['mount-point'] === mount,
            ),
        )
      )
        throw new PersonVmError('CLEANUP_INCOMPLETE');
      if (!actual) return;
      for (const item of state.images) {
        signal.throwIfAborted();
        const path = item['image-path'];
        if (!isAbsolute(path)) throw new PersonVmError('CLEANUP_INCOMPLETE');
        let candidate;
        try {
          candidate = await stat(path, { bigint: true });
        } catch (error) {
          if (missing(error)) return path;
          throw error;
        }
        if (candidate.dev === actual.dev && candidate.ino === actual.ino)
          throw new PersonVmError('CLEANUP_INCOMPLETE');
      }
    };
    const disappeared = await observe();
    // A vanished path is harmless only when a fresh device inventory no
    // longer reports that attachment and still proves the target offline.
    if (disappeared && (await observe(disappeared)))
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    const root = await lstat(this.options.root);
    const mounted = await lstat(mount).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (mounted && (!mounted.isDirectory() || mounted.dev !== root.dev))
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    signal.throwIfAborted();
  }
  async inspect(
    vmId: string,
    signal: AbortSignal,
  ): Promise<PersonVmDiskInspection> {
    await this.prepareDirectories(signal);
    const observed = await this.inspectExisting(vmId, signal);
    return observed.state === 'ready'
      ? { state: 'ready', disk: observed.disk }
      : observed;
  }
  private async prepareDirectories(signal: AbortSignal) {
    signal.throwIfAborted();
    for (const directory of ['', 'warm', 'cold', 'manifests'])
      await privateDirectory(join(this.options.root, directory));
  }
  async listFormalDiskIds(signal: AbortSignal) {
    const root = await privatePersonVmDirectory(this.options.root);
    const ids = new Set(await this.options.keys.listDiskIds?.(signal));
    if (!root) return [...ids];
    for (const [dir, suffix] of [
      ['warm', this.platform.suffix],
      ['cold', this.platform.suffix],
      ['manifests', '.json'],
    ] as const) {
      for (const id of await privateFileIds(join(root, dir), suffix, signal))
        ids.add(id);
    }
    return [...ids];
  }
  async confirmAbsence(vmId: string, signal: AbortSignal) {
    // An absent image/manifest pair alone can still leave an attached device
    // or an old key. Validate the original root before accepting absence.
    const root = await privatePersonVmDirectory(this.options.root);
    if (!root) return false;
    if ((await this.inspectExisting(vmId, signal)).state !== 'absent')
      return false;
    for (const tier of ['warm', 'cold'] as const)
      await this.verifyOffline({ vmId, tier }, signal);
    if (!(await this.options.keys.confirmAbsence?.(vmId))) return false;
    for (const dir of ['warm', 'cold', 'manifests'])
      await syncDiskPoolDirectory(join(root, dir));
    signal.throwIfAborted();
    return true;
  }
  async inspectDeletionTarget(
    vmId: string,
    signal: AbortSignal,
    erasingIdentity?: string,
  ): Promise<PersonVmDiskInspection> {
    const observed = await this.inspectExisting(
      vmId,
      signal,
      true,
      erasingIdentity,
    );
    if (observed.state !== 'ready') return observed;
    return {
      state: 'ready',
      disk: observed.disk,
      ...(observed.identitySha256 && {
        identitySha256: observed.identitySha256,
      }),
    };
  }
  private async imageIdentity(disk: PersonDisk, device: string) {
    const path = this.image(disk);
    const parent = await privatePersonVmDirectory(dirname(path));
    if (!parent) return null;
    if (String((await lstat(parent, { bigint: true })).dev) !== device)
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    const stat = await lstat(path, { bigint: true }).catch((error: unknown) => {
      if (!missing(error)) throw error;
      return null;
    });
    if (!stat) return null;
    if (
      !stat.isFile() ||
      stat.uid !== BigInt(process.getuid!()) ||
      (stat.mode & 0o7777n) !== 0o600n ||
      stat.nlink !== 1n ||
      String(stat.dev) !== device
    )
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    return Object.freeze({ device, inode: String(stat.ino) });
  }

  private keyIdentity(vmId: string, signal: AbortSignal) {
    if (!(this.options.keys instanceof FilePersonVmKeyStore))
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    return this.options.keys.fileIdentity(vmId, signal, this.run);
  }

  private async verifyBoundStock(
    receipt: DiskManifest,
    hasImage: boolean,
    signal: AbortSignal,
  ) {
    if (receipt.poolClaimId === undefined) return;
    const claim = (await this.ledger.read(signal)).bound.get(receipt.vmId);
    if (
      !claim ||
      claim.intent.id !== receipt.poolClaimId ||
      claim.source !== receipt.poolSource
    )
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    const proof = readStockFileReceipts(JSON.parse(claim.proof));
    const key = await this.keyIdentity(receipt.vmId, signal);
    if (
      !matchesStockManifest(receipt, proof.image, true) ||
      (key
        ? !matchesDiskFile(
            { device: key.volume.device, inode: key.inode },
            proof.key,
            key.volume,
          )
        : hasImage)
    )
      throw new PersonVmError('CLEANUP_INCOMPLETE');
  }
  private async inspectExisting(
    vmId: string,
    signal: AbortSignal,
    includeIdentity = false,
    erasingIdentity?: string,
  ): Promise<
    | Readonly<{ state: 'absent' | 'unknown' }>
    | Readonly<{
        state: 'ready';
        disk: PersonDisk;
        image: PersonVmDiskIdentity;
        imageReceipt: VerifiedDiskImage;
        identitySha256?: string;
        legacyUpgrade?: {
          receipt: DiskManifest & { version: 1 };
          volumeUuid: string;
        };
      }>
  > {
    signal.throwIfAborted();
    try {
      const root = await privatePersonVmDirectory(this.options.root);
      if (!root) return { state: 'absent' };
      const rootStat = await lstat(root, { bigint: true });
      if (!rootStat.isDirectory()) return { state: 'unknown' };
      const device = String(rootStat.dev);
      const warm = await this.imageIdentity({ vmId, tier: 'warm' }, device);
      const cold = await this.imageIdentity({ vmId, tier: 'cold' }, device);
      const image = warm ?? cold;
      const receipt = (await readDiskManifest(this.manifest(vmId), device))
        ?.receipt;
      if (!receipt) return { state: image ? 'unknown' : 'absent' };
      if (receipt.vmId !== vmId || (warm && cold)) return { state: 'unknown' };

      const volume = await this.volume.read(signal);
      if (
        volume.device !== device ||
        (receipt.volumeUuid && receipt.volumeUuid !== volume.volumeUuid)
      )
        return { state: 'unknown' };
      await this.verifyBoundStock(receipt, !!image, signal);
      const legacyDevice = receipt.device ?? receipt.legacyDevice;
      const identitySha256 = () => {
        // Keep existing deletion reviews and in-flight erasures valid after
        // upgrading the same receipt. The live volume was checked above.
        return createHash('sha256')
          .update(
            JSON.stringify([
              legacyDevice === undefined ? 2 : 1,
              vmId,
              legacyDevice ?? receipt.volumeUuid,
              receipt.inode,
            ]),
          )
          .digest('hex');
      };
      if (!image) {
        if (erasingIdentity !== identitySha256()) return { state: 'unknown' };
        const key = await this.keyIdentity(vmId, signal);
        if (key && !this.matchesErasingKey(receipt, key))
          return { state: 'unknown' };
        if (
          !key &&
          receipt.erasingKey &&
          this.options.keys instanceof FilePersonVmKeyStore &&
          (await this.options.keys.storageVolume(signal, this.run))
            .volumeUuid !== receipt.erasingKey.volumeUuid
        )
          return { state: 'unknown' };
        return { state: 'absent' };
      }
      if (receipt.erasingKey !== undefined) {
        if (erasingIdentity !== identitySha256()) return { state: 'unknown' };
        const key = await this.keyIdentity(vmId, signal);
        if (!key || !this.matchesErasingKey(receipt, key))
          return { state: 'unknown' };
      }
      if (!matchesDiskFile(image, receipt, volume)) return { state: 'unknown' };

      const disk: PersonDisk = { vmId, tier: warm ? 'warm' : 'cold' };
      const legacyUpgrade =
        receipt.version === 1 && receipt.device !== device
          ? { receipt, volumeUuid: volume.volumeUuid }
          : undefined;
      if (legacyUpgrade) await this.verifyOffline(disk, signal);
      await this.verifyImageKey(disk, signal);
      if (!isDeepStrictEqual(image, await this.imageIdentity(disk, device)))
        return { state: 'unknown' };
      return {
        state: 'ready',
        disk,
        image,
        imageReceipt: Object.freeze({
          volumeUuid: volume.volumeUuid,
          inode: image.inode,
          ...(legacyDevice !== undefined && { legacyDevice }),
        }),
        ...(legacyUpgrade && { legacyUpgrade }),
        ...(includeIdentity && { identitySha256: identitySha256() }),
      };
    } catch (error) {
      if (signal.aborted) throw error;
      return { state: 'unknown' };
    }
  }

  /** An observation only, under the disk's physical lease. */
  async inspectMount(
    disk: PersonDisk,
    signal: AbortSignal,
    expected?: Readonly<{ image: PersonVmDiskIdentity; acrossTier?: true }>,
  ): Promise<PersonVmMountInspection> {
    const observed = await this.inspectExisting(disk.vmId, signal);
    if (
      observed.state !== 'ready' ||
      (observed.disk.tier !== disk.tier && !expected?.acrossTier) ||
      (expected &&
        (observed.image.device !== expected.image.device ||
          observed.image.inode !== expected.image.inode))
    )
      return { state: 'unknown' };
    const mounted = await this.mountState(observed.disk, signal, disk);
    return mounted.state === 'unknown'
      ? mounted
      : {
          ...mounted,
          image: observed.image,
          imageReceipt: observed.imageReceipt,
        };
  }
  /** Single-pass root check, container key/tier inspection, and mount state.
   * Equivalent to inspect() + inspectMount() without double hdiutil imageinfo. */
  async inspectAttachedMount(
    vmId: string,
    signal: AbortSignal,
    expected?: PersonVmAttachedMountExpected,
  ): Promise<PersonVmAttachedMountInspection> {
    await this.prepareDirectories(signal);
    const observed = await this.inspectExisting(vmId, signal);
    if (
      observed.state !== 'ready' ||
      observed.disk.vmId !== vmId ||
      (expected?.tier !== undefined &&
        observed.disk.tier !== expected.tier &&
        !expected.acrossTier) ||
      (expected?.image !== undefined &&
        (observed.image.device !== expected.image.device ||
          observed.image.inode !== expected.image.inode))
    )
      return { state: 'unknown' };
    const previous =
      expected?.tier !== undefined
        ? { vmId, tier: expected.tier }
        : observed.disk;
    const mounted = await this.mountState(observed.disk, signal, previous);
    return mounted.state === 'unknown'
      ? mounted
      : {
          ...mounted,
          disk: observed.disk,
          image: observed.image,
          imageReceipt: observed.imageReceipt,
        };
  }
  async verifyAttachedMount(disk: PersonDisk, signal: AbortSignal) {
    const match = await this.inspectMount(disk, signal);
    return match.state === 'attached' ? match.mount : null;
  }

  /** Inspect the original offline image without changing its formal mount or
   * upgrading any disk record. The release lock and drained VM fence are held
   * by the caller. Never detach someone else's mount. */
  withReleaseReadOnlyMount<T>(
    disk: PersonDisk,
    signal: AbortSignal,
    inspect: ReleaseMountOperation<T>,
    options?: { assertResignStopped: () => Promise<void> },
  ) {
    return this.withReleaseMount(disk, signal, inspect, options);
  }

  async inspectWorkDiskObject(
    disk: PersonDisk,
    input: {
      journalPath: readonly string[];
      assertStopped: () => Promise<void>;
      signal: AbortSignal;
    },
  ) {
    const { journalPath, assertStopped, signal } = input;
    const filename = journalPath.at(-1);
    if (
      !filename ||
      journalPath.length > 8 ||
      journalPath.some(
        (name) =>
          name === '.' ||
          name === '..' ||
          !/^[A-Za-z0-9_.%+@~-]{1,255}$/.test(name),
      ) ||
      !(filename.endsWith('.jsonl') || filename.endsWith('.jsonl.zstd'))
    )
      throw new PersonVmError('PROVIDER_FAILED');
    await assertStopped();
    return this.withReleaseReadOnlyMount(disk, signal, async (mount) => {
      const work = join(mount, ACCOUNT_WORK_DISK_NAME);
      const before = await readWorkDiskSuperblock(work);
      if (!before?.clean || before.needsRecovery)
        throw new PersonVmError('CLEANUP_INCOMPLETE');
      const executable = join(dirname(await findE2fsck()), 'debugfs');
      const exec = promisify(execFile);
      const read = async (command: string, finalPath?: string) => {
        const { stdout, stderr } = await exec(
          executable,
          ['-R', command, work],
          {
            signal,
            maxBuffer: 1024 * 1024,
            env: {
              ...hostEnvironment(this.options.root),
              NODE_ENV: 'production',
            },
            encoding: 'buffer',
          },
        );
        const report =
          /^debugfs [0-9.]+ \([^\r\n]*\)(?:\r?\n([\s\S]+))?$/u.exec(
            stderr.toString().trimEnd(),
          );
        if (!report) throw new PersonVmError('CLEANUP_INCOMPLETE');
        if (report[1]) {
          // Only a missing final file permits the caller to try the other
          // native journal format. Missing parents and disk errors fail closed.
          // r1-exempt(external-text): Match the fixed e2fsprogs debugfs com_err text under LANG=C.UTF-8.
          if (
            finalPath !== undefined &&
            stdout.length === 0 &&
            report[1] === finalPath + ': File not found by ext2_lookup'
          )
            throw new PersonVmError('NOT_FOUND');
          throw new PersonVmError('CLEANUP_INCOMPLETE');
        }
        return stdout;
      };
      const names = [
        '.allrice-host-private',
        'dsh',
        'sessions',
        ...journalPath,
      ];
      let path = '';
      for (const [index, name] of names.entries()) {
        path += '/' + name;
        const final = index === names.length - 1;
        const metadata = (
          await read('stat ' + path, final ? path : undefined)
        ).toString();
        const type = /Type:\s+(\w+)/.exec(metadata)?.[1];
        if (type !== (final ? 'regular' : 'directory'))
          throw new PersonVmError('CLEANUP_INCOMPLETE');
      }
      const value = await read('cat ' + path);
      if (!isDeepStrictEqual(before, await readWorkDiskSuperblock(work)))
        throw new PersonVmError('CLEANUP_INCOMPLETE');
      await assertStopped();
      signal.throwIfAborted();
      return value;
    });
  }

  /** Only the stopped release owner may use this mount point. The operation
   * ID lets that same owner recover an attachment after a lost process. */
  withResignMount<T>(
    disk: PersonDisk,
    operationId: string,
    writable: boolean,
    signal: AbortSignal,
    inspect: ReleaseMountOperation<T>,
  ) {
    const mount = this.resignMount(disk, operationId);
    return this.withReleaseMount(disk, signal, inspect, {
      managed: { mount, writable },
    });
  }

  private resignMount(disk: PersonDisk, operationId: string) {
    return join(
      this.options.root,
      `.resign-${checkedId(operationId)}-${checkedId(disk.vmId)}`,
    );
  }

  private async recoverReleaseMount(
    disk: PersonDisk,
    mount: string,
    signal: AbortSignal,
  ) {
    const state = await this.mountState(disk, signal, undefined, mount);
    if (state.state === 'attached') {
      // Only the exact image at this operation's private point is ours.
      await this.platform.detach(this.image(disk), mount, signal);
    } else if (state.state !== 'absent') {
      if (!this.platform.detachResidue)
        throw new PersonVmError('CLEANUP_INCOMPLETE');
      await this.platform.detachResidue(this.image(disk), mount, signal);
    }
    await this.verifyOffline(disk, signal);
  }

  private async recoverStoppedResignMount(
    disk: PersonDisk,
    imageIdentity: PersonVmDiskIdentity,
    signal: AbortSignal,
    assertStopped: () => Promise<void>,
  ) {
    const canonical = systemPathNormalizer();
    const image = await canonical(this.image(disk));
    const root = await canonical(this.options.root);
    const { images } = await this.info(signal, canonical);
    const attached =
      Array.isArray(images) &&
      images.filter((entry) => entry?.['image-path'] === image);
    if (
      !attached ||
      attached.length !== 1 ||
      !Array.isArray(attached[0]?.['system-entities'])
    )
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    const points = attached[0]['system-entities'].flatMap((entry) =>
      entry?.['mount-point'] ? [entry['mount-point']] : [],
    );
    const suffix = '-' + checkedId(disk.vmId);
    const operation = (name: string) =>
      name.startsWith('.resign-') &&
      name.endsWith(suffix) &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
        name.slice('.resign-'.length, -suffix.length),
      );
    // With no mounted filesystem, a unique private point must still identify
    // the interrupted attachment. An ordinary VM mount is never recoverable here.
    const mounts = points.length
      ? points.filter(
          (point) => dirname(point) === root && operation(basename(point)),
        )
      : (await readdir(root)).filter(operation).map((name) => join(root, name));
    const [mount] = mounts;
    if (
      points.length > 1 ||
      mounts.length !== 1 ||
      !mount ||
      (!points.length && (await privatePersonVmDirectory(mount)) !== mount)
    )
      throw new PersonVmError('CLEANUP_INCOMPLETE');

    await assertStopped();
    signal.throwIfAborted();
    if (
      !isDeepStrictEqual(
        imageIdentity,
        await this.imageIdentity(disk, imageIdentity.device),
      )
    )
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    await this.recoverReleaseMount(disk, mount, signal);
    if (
      (await privatePersonVmDirectory(mount)) !== mount ||
      (await lstat(mount, { bigint: true })).dev.toString() !==
        imageIdentity.device
    )
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    await rmdir(mount);
  }

  private async withReleaseMount<T>(
    disk: PersonDisk,
    signal: AbortSignal,
    inspect: ReleaseMountOperation<T>,
    {
      managed,
      restore,
      assertResignStopped,
    }: {
      managed?: { mount: string; writable: boolean };
      restore?: {
        disk: PersonDisk;
        image: PersonVmDiskIdentity;
        imageReceipt: VerifiedDiskImage;
      };
      assertResignStopped?: () => Promise<void>;
    } = {},
  ) {
    const observed = restore
      ? { state: 'ready' as const, ...restore }
      : await this.inspectExisting(disk.vmId, signal);
    if (observed.state !== 'ready' || observed.disk.tier !== disk.tier)
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    let mount: string;
    if (managed) {
      mount = managed.mount;
      await this.recoverReleaseMount(disk, mount, signal);
      const existing = await privatePersonVmDirectory(mount);
      if (!existing) await mkdir(mount, { mode: 0o700 });
      if (
        (await privatePersonVmDirectory(mount)) !== mount ||
        (await readdir(mount)).length ||
        (await lstat(mount, { bigint: true })).dev.toString() !==
          observed.image.device
      )
        throw new PersonVmError('CLEANUP_INCOMPLETE');
    } else {
      try {
        await this.verifyOffline(disk, signal);
      } catch (error) {
        if (
          !assertResignStopped ||
          !(error instanceof PersonVmError) ||
          error.code !== 'CLEANUP_INCOMPLETE'
        )
          throw error;
        await this.recoverStoppedResignMount(
          disk,
          observed.image,
          signal,
          assertResignStopped,
        );
      }
      mount = await realpath(
        await mkdtemp(
          join(
            this.platform.maintenanceMountInDiskRoot
              ? this.options.root
              : tmpdir(),
            'allrice-release-disk-',
          ),
        ),
      );
    }
    const detach = async () => {
      const cleanup = AbortSignal.timeout(20_000);
      const mounted = await this.mountState(disk, cleanup, undefined, mount);
      if (mounted.state === 'attached')
        await this.platform.detach(this.image(disk), mount, cleanup);
      else if (mounted.state === 'unknown')
        await this.platform.detachResidue?.(this.image(disk), mount, cleanup);
      if (
        (await this.mountState(disk, cleanup, undefined, mount)).state !==
        'absent'
      )
        throw new PersonVmError('CLEANUP_INCOMPLETE');
      await rmdir(mount);
    };
    let inspectionFailure: { cause: unknown } | undefined;
    try {
      await this.withKey(disk, false, async (key) => {
        if (
          (await this.mountState(disk, signal, undefined, mount)).state !==
            'absent' ||
          !isDeepStrictEqual(
            observed.image,
            await this.imageIdentity(disk, observed.image.device),
          )
        )
          throw new PersonVmError('CLEANUP_INCOMPLETE');
        await this.platform.attach(
          this.image(disk),
          mount,
          managed?.writable === true,
          key,
          signal,
        );
      });
      if (
        (await this.mountState(disk, signal, undefined, mount)).state !==
        'attached'
      )
        throw new PersonVmError('CLEANUP_INCOMPLETE');
      return await inspect(mount, observed.image, observed.imageReceipt);
    } catch (cause) {
      inspectionFailure = { cause };
      throw cause;
    } finally {
      await detach().catch((cleanupFailure) => {
        if (!inspectionFailure) throw cleanupFailure;
        throw new PersonVmError('CLEANUP_INCOMPLETE', {
          cause: new AggregateError([inspectionFailure.cause, cleanupFailure]),
        });
      });
    }
  }
  async create(
    disk: PersonDisk,
    signal: AbortSignal,
    beforeKeyWrite?: () => Promise<void>,
  ) {
    await privateDirectory(this.options.root);
    await privateDirectory(join(this.options.root, disk.tier));
    const existing = await this.inspect(disk.vmId, signal);
    if (existing.state === 'ready') return;
    if (existing.state !== 'absent') throw new PersonVmError('PROVIDER_FAILED');
    const volume = await this.volume.read(signal);
    await this.withKey(
      disk,
      true,
      (key) =>
        this.platform.create(
          this.image(disk),
          disk.vmId,
          this.options.capacityGiB,
          key,
          signal,
        ),
      async () => {
        await beforeKeyWrite?.();
        signal.throwIfAborted();
      },
    );
    await chmod(this.image(disk), 0o600);
    const identity = await this.imageIdentity(disk, volume.device);
    if (!identity) throw new PersonVmError('PROVIDER_FAILED');
    const receipt = await open(
      this.manifest(disk.vmId),
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await receipt.writeFile(
        JSON.stringify({
          version: 2,
          vmId: disk.vmId,
          volumeUuid: volume.volumeUuid,
          inode: identity.inode,
        } satisfies DiskManifest),
      );
      await receipt.sync();
    } finally {
      await receipt.close();
    }
    return identity;
  }
  /** An isolated restore uses the authenticated original manifest to map
   * to the restored image/key. An ordinary attach never takes this path. */
  async planRestoreIdentity(
    disk: PersonDisk,
    signal: AbortSignal,
    operationId: string,
    prior?: {
      original: DiskManifest;
      imageReceipt: VolumeFileReceipt;
      keyReceipt: VolumeFileReceipt;
    },
  ) {
    const path = this.manifest(disk.vmId);
    const mount = this.resignMount(disk, operationId);
    const volume = await this.volume.read(signal);
    const seen = await readDiskManifest(path, volume.device);
    const original = prior?.original ?? seen?.receipt;
    if (original?.vmId !== disk.vmId || original.erasingKey || !seen)
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    const identity = await this.imageIdentity(disk, volume.device);
    const other = await this.imageIdentity(
      {
        ...disk,
        tier: disk.tier === 'warm' ? 'cold' : 'warm',
      },
      volume.device,
    );
    const key = await this.keyIdentity(disk.vmId, signal);
    if (!identity || other || !key)
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    const imageReceipt = {
      volumeUuid: volume.volumeUuid,
      inode: identity.inode,
    };
    const keyReceipt = { volumeUuid: key.volume.volumeUuid, inode: key.inode };
    const next: DiskManifest = {
      vmId: disk.vmId,
      version: 2,
      ...imageReceipt,
      ...(original.poolClaimId && {
        poolClaimId: original.poolClaimId,
        poolSource: original.poolSource,
      }),
    };
    const rebound = isDeepStrictEqual(seen.receipt, next);
    if (
      (!isDeepStrictEqual(seen.receipt, original) && !rebound) ||
      (prior &&
        (!isDeepStrictEqual(prior.imageReceipt, imageReceipt) ||
          !isDeepStrictEqual(prior.keyReceipt, keyReceipt)))
    )
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    await this.recoverReleaseMount(disk, mount, signal);
    const check = async () => {
      await this.verifyOffline(disk, signal);
      await this.verifyImageKey(disk, signal);
      if (
        !isDeepStrictEqual(seen, await readDiskManifest(path, volume.device)) ||
        !isDeepStrictEqual(
          identity,
          await this.imageIdentity(disk, volume.device),
        ) ||
        !isDeepStrictEqual(key, await this.keyIdentity(disk.vmId, signal))
      )
        throw new PersonVmError('CLEANUP_INCOMPLETE');
    };
    await check();
    return {
      original,
      imageReceipt,
      keyReceipt,
      rebound,
      withOriginalMount: <T>(inspect: ReleaseMountOperation<T>) =>
        this.withReleaseMount(disk, signal, inspect, {
          managed: { mount, writable: false },
          restore: { disk, image: identity, imageReceipt },
        }),
      apply: async () => {
        if (rebound) {
          await check();
          await syncDiskPoolDirectory(dirname(path));
        } else await this.replaceManifest(path, next, signal, check);
      },
    };
  }

  private async upgradeLegacyManifest(
    disk: PersonDisk,
    image: PersonVmDiskIdentity,
    legacy: DiskManifest & { version: 1 },
    volumeUuid: string,
    signal: AbortSignal,
    assertCurrent?: () => Promise<void>,
  ) {
    // The physical lease covers the upgrade and attach. Keep observations
    // read-only and publish the stable receipt before the first writable mount.
    const path = this.manifest(disk.vmId);
    const previous = await readDiskManifest(path, image.device);
    if (!isDeepStrictEqual(legacy, previous?.receipt))
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    const { device: legacyDevice, ...receipt } = legacy;
    await assertCurrent?.();
    await this.replaceManifest(
      path,
      { ...receipt, version: 2, volumeUuid, legacyDevice },
      signal,
      async () => {
        const current = await this.volume.read(signal);
        if (
          current.device !== image.device ||
          current.volumeUuid !== volumeUuid ||
          !isDeepStrictEqual(
            previous,
            await readDiskManifest(path, current.device),
          ) ||
          !isDeepStrictEqual(
            image,
            await this.imageIdentity(disk, current.device),
          )
        )
          throw new PersonVmError('CLEANUP_INCOMPLETE');
        await assertCurrent?.();
      },
    );
  }

  private async replaceManifest(
    path: string,
    receipt: DiskManifest,
    signal: AbortSignal,
    beforeReplace: () => Promise<void>,
  ) {
    signal.throwIfAborted();
    const staging = join(dirname(path), `.stage-${randomUUID()}`);
    const file = await open(staging, 'wx', 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(receipt));
        await file.sync();
      } finally {
        await file.close();
      }
      await beforeReplace();
      signal.throwIfAborted();
      await rename(staging, path);
      await syncDiskPoolDirectory(dirname(path));
    } finally {
      await rm(staging, { force: true });
    }
  }
  async attach(
    disk: PersonDisk,
    signal: AbortSignal,
    beforeDispatch?: () => void,
    beforeReceiptUpgrade?: () => Promise<void>,
  ) {
    await this.prepareDirectories(signal);
    const inspected = await this.inspectExisting(disk.vmId, signal);
    if (inspected.state !== 'ready' || inspected.disk.tier !== disk.tier)
      throw new PersonVmError('PROVIDER_FAILED');
    if (inspected.legacyUpgrade) {
      const { receipt, volumeUuid } = inspected.legacyUpgrade;
      await this.upgradeLegacyManifest(
        disk,
        inspected.image,
        receipt,
        volumeUuid,
        signal,
        beforeReceiptUpgrade,
      );
    }
    if (!(await this.isAttached(disk, signal))) {
      await privateDirectory(this.mount(disk));
      await this.withKey(disk, false, async (key) => {
        if (await this.isAttached(disk, signal)) return;
        if (
          !isDeepStrictEqual(
            inspected.image,
            await this.imageIdentity(disk, inspected.image.device),
          )
        )
          throw new PersonVmError('CLEANUP_INCOMPLETE');
        signal.throwIfAborted();
        beforeDispatch?.();
        await this.platform.attach(
          this.image(disk),
          this.mount(disk),
          true,
          key,
          signal,
        );
      });
    }
    if (!(await this.isAttached(disk, signal)))
      throw new PersonVmError('PROVIDER_FAILED');
    return this.mount(disk);
  }
  async verifyDeletionDetached(disk: PersonDisk, signal: AbortSignal) {
    for (const tier of ['warm', 'cold'] as const)
      await this.verifyOffline({ vmId: disk.vmId, tier }, signal);
    return this.mount(disk);
  }
  private async replayWorkDiskJournal(mount: string, signal: AbortSignal) {
    const path = join(mount, ACCOUNT_WORK_DISK_NAME);
    try {
      const before = await readWorkDiskSuperblock(path);
      if (!before) return;
      if (!before.needsRecovery) {
        if (!before.clean)
          throw new Error('Unclean work disk without journal recovery');
        return;
      }
      // The caller has joined the guest and still owns the lifecycle lease.
      await this.run({
        executable: await findE2fsck(),
        args: ['-p', path],
        env: hostEnvironment(this.options.root),
        signal,
        additionalSuccessExitCodes: [1],
      });
      const after = await readWorkDiskSuperblock(path);
      signal.throwIfAborted();
      if (
        !after?.clean ||
        after.needsRecovery ||
        after.device !== before.device ||
        after.inode !== before.inode
      )
        throw new Error('Work disk recovery could not be verified');
    } catch (cause) {
      throw new PersonVmError('CLEANUP_INCOMPLETE', { cause });
    }
  }
  async detach(
    disk: PersonDisk,
    signal: AbortSignal,
    onDetached?: (mount: string) => Promise<void>,
    options?: Readonly<{ skipWorkDiskRecovery?: boolean }>,
  ) {
    const mount = this.mount(disk);
    const state = await this.mountState(disk, signal);
    if (state.state === 'attached') {
      if (!options?.skipWorkDiskRecovery)
        await this.replayWorkDiskJournal(mount, signal);
      await this.platform.detach(this.image(disk), mount, signal);
    } else if (state.state === 'unknown') {
      if (!this.platform.detachResidue)
        throw new PersonVmError('CLEANUP_INCOMPLETE');
      await this.platform.detachResidue(this.image(disk), mount, signal);
    }
    if (await this.isAttached(disk, signal))
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    if (onDetached)
      await onDetached(await this.verifyDeletionDetached(disk, signal));
  }
  async move(disk: PersonDisk, tier: PersonDisk['tier'], signal: AbortSignal) {
    signal.throwIfAborted();
    const inspected = await this.inspect(disk.vmId, signal);
    if (inspected.state !== 'ready') throw new PersonVmError('PROVIDER_FAILED');
    const actual = inspected.disk;
    if (await this.isAttached(actual, signal))
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    const next = { vmId: disk.vmId, tier };
    if (tier !== actual.tier) {
      await privateDirectory(join(this.options.root, tier));
      try {
        await lstat(this.image(next));
        throw new PersonVmError('PROVIDER_FAILED');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      await rename(this.image(actual), this.image(next));
    }
    return next;
  }
  private matchesErasingKey(
    receipt: DiskManifest,
    key: { volume: StorageVolume; inode: string },
  ) {
    return (
      receipt.erasingKey?.volumeUuid === key.volume.volumeUuid &&
      receipt.erasingKey.inode === key.inode
    );
  }

  async delete(
    disk: PersonDisk,
    signal: AbortSignal,
    erase?: EraseOptions,
    stock?: StockDeletionProof,
  ) {
    if (!erase) await this.prepareDirectories(signal);
    const path = this.manifest(disk.vmId);
    const root = await privatePersonVmDirectory(this.options.root);
    const device = root && String((await lstat(root, { bigint: true })).dev);
    const readManifest = () =>
      device ? readDiskManifest(path, device) : Promise.resolve(null);
    let manifest = await readManifest();
    const key = await this.keyIdentity(disk.vmId, signal);
    const inspected = await this.inspectExisting(
      disk.vmId,
      signal,
      Boolean(erase),
      erase?.identitySha256 ?? undefined,
    );
    if (inspected.state === 'unknown')
      throw new PersonVmError('PROVIDER_FAILED');
    if (
      erase &&
      inspected.state === 'ready' &&
      (inspected.identitySha256 !== erase.identitySha256 ||
        inspected.disk.tier !== disk.tier)
    )
      throw new PersonVmError('LEASE_LOST');
    if (
      stock &&
      (inspected.state !== 'ready' ||
        !isDeepStrictEqual(inspected.image, stock.image) ||
        inspected.imageReceipt.volumeUuid !== stock.imageVolumeUuid ||
        !isDeepStrictEqual(manifest, stock.manifest) ||
        key?.volume.device !== stock.key.device ||
        key.inode !== stock.key.inode ||
        key.volume.volumeUuid !== stock.keyVolumeUuid)
    )
      throw new PersonVmError('LEASE_LOST');
    if (
      inspected.state === 'absent' &&
      key &&
      erase?.identitySha256 &&
      (!manifest || !this.matchesErasingKey(manifest.receipt, key))
    )
      throw new PersonVmError('LEASE_LOST');
    const actual = inspected.state === 'ready' ? inspected.disk : disk;
    if (erase) {
      const mount = await this.verifyDeletionDetached(disk, signal);
      await erase.beforeErase(mount);
      try {
        await rmdir(mount);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    } else if (await this.isAttached(actual, signal)) {
      throw new PersonVmError('CLEANUP_INCOMPLETE');
    }
    const assertFiles = async () => {
      if (
        !isDeepStrictEqual(key, await this.keyIdentity(disk.vmId, signal)) ||
        !isDeepStrictEqual(manifest, await readManifest())
      )
        throw new PersonVmError('LEASE_LOST');
    };
    const assertImage = async (image: PersonVmDiskIdentity) => {
      if (
        !isDeepStrictEqual(
          image,
          await this.imageIdentity(actual, image.device),
        )
      )
        throw new PersonVmError('LEASE_LOST');
    };
    await assertFiles();
    if (inspected.state === 'ready') {
      if (!manifest || !key) throw new PersonVmError('LEASE_LOST');
      if (erase && manifest.receipt.erasingKey === undefined) {
        const { device: savedDevice, ...original } = manifest.receipt;
        const receipt = {
          ...original,
          version: 2,
          volumeUuid: inspected.imageReceipt.volumeUuid,
          ...(savedDevice !== undefined && { legacyDevice: savedDevice }),
          erasingKey: { volumeUuid: key.volume.volumeUuid, inode: key.inode },
        } satisfies DiskManifest;
        await this.replaceManifest(path, receipt, signal, async () => {
          await assertFiles();
          await assertImage(inspected.image);
        });
        manifest = await readManifest();
        if (!manifest || !isDeepStrictEqual(receipt, manifest.receipt))
          throw new PersonVmError('LEASE_LOST');
      }
      if (erase && !this.matchesErasingKey(manifest.receipt, key))
        throw new PersonVmError('LEASE_LOST');
      await assertImage(inspected.image);
      await assertFiles();
      signal.throwIfAborted();
      await rm(this.image(actual), { force: true });
      await syncDiskPoolDirectory(dirname(this.image(actual)));
    }
    // Never erase the completion receipt/key while either owned image remains,
    // including when the caller's persisted tier lagged a committed rename.
    for (const tier of ['warm', 'cold'] as const) {
      try {
        await lstat(this.image({ vmId: disk.vmId, tier }));
        throw new PersonVmError('CLEANUP_INCOMPLETE');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    await assertFiles();
    if (key) {
      signal.throwIfAborted();
      await this.options.keys.delete(disk.vmId);
      if (!(await this.options.keys.confirmAbsence?.(disk.vmId)))
        throw new PersonVmError('CLEANUP_INCOMPLETE');
    }
    if (
      !isDeepStrictEqual(manifest, await readManifest()) ||
      (await this.keyIdentity(disk.vmId, signal))
    )
      throw new PersonVmError('LEASE_LOST');
    signal.throwIfAborted();
    if (manifest) await rm(path, { force: true });
  }
}

export class ApfsPersonVmDisk extends EncryptedPersonVmDisk {
  constructor(options: EncryptedPersonVmDiskOptions) {
    super(options, apfsDiskPlatform(options.root, options.runner));
  }
}

export class LuksPersonVmDisk extends EncryptedPersonVmDisk {
  constructor(options: EncryptedPersonVmDiskOptions) {
    super(options, luksXfsDiskPlatform(options.root, options.runner));
  }
}
