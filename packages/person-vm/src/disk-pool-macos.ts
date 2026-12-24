import {
  createAccountWorkDiskProvisioner,
  type AccountWorkDiskSeed,
  type AccountWorkDiskTemplate,
} from './account-work-disk.ts';
import { constants } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  statfs,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  constants as zlibConstants,
  deflateRawSync,
  inflateRawSync,
} from 'node:zlib';
import { PersonVmError, type PersonVmBinding } from './contract.ts';
import {
  DiskStorageVolume,
  DiskVolumeUnavailable,
  matchesDiskFile,
  matchesStockManifest,
  readDiskManifest,
  readStockFileReceipts,
  type DiskFileReceipt,
  type DiskManifest,
  type StorageVolume,
} from './disk-file-identity.ts';
import {
  DiskPoolLedger,
  missing,
  privatePersonVmDirectory,
  publishDiskPoolRecord,
  syncDiskPoolDirectory,
  type DiskPoolSlot,
} from './disk-pool-ledger.ts';
import {
  DiskPoolBudgetExceeded,
  DiskPoolInventoryMismatch,
  sameDiskPoolOwner,
  type DiskPoolClaim,
  type DiskPoolPlatform,
  type DiskPoolSeed,
  type DiskPoolStock,
  type PreparedDiskPoolStock,
} from './disk-pool-platform.ts';
import {
  ApfsPersonVmDisk,
  type EncryptedPersonVmDisk,
  type EncryptedPersonVmDiskOptions,
  FilePersonVmKeyStore,
  privateDirectory,
  type PersonDisk,
  type PersonVmDiskIdentity,
} from './encrypted-disk.ts';
import {
  checkedPublicImageCache,
  hasPendingPublicCacheRefresh,
  isCapacityWriteError,
  isValidPublicImageCacheSeed,
  publicImageCacheBytes,
  refreshSeededPublicImageCache,
  PublicImageCacheBudgetExceeded,
  seedPublicImageCache,
  type PublicImageCache,
  type PublicImageCacheSeed,
  type PublicImageCacheSeedDirectory,
  type PublicImageCacheSeedFile,
} from './image-cache.ts';
import { runCommand, type CommandRunner } from './process.ts';

/** Offline stock proof sealed in DiskPoolLedger (Cold-Start Wave 2 PR6).
 *
 * Approval basis: User explicit approval on 2026-12-10 ("A / 干都干了，那就干到底")
 * after Wave 1 (61b8b4a9) Dev real-machine benchmark measured cacheVerify mean
 * 5,864 ms (> 2 s threshold).
 *
 * `cache` stores a lossless compact deflate-raw+base64url encoding of
 * PublicImageCacheSeed so StockProof stays well within DiskPoolLedger's
 * 4,096-char proof budget (real 11-file Dev OCI cache encodes to ~2,075 chars).
 * Residual risk: silent bit rot or offline raw-block tampering that preserves
 * all filesystem metadata cannot be detected by fstat receipts; any receipt
 * absence, decode failure, or attribute mismatch fails closed to full SHA-256. */
type StockProof = Readonly<{
  work?: AccountWorkDiskSeed;
  cache?: string;
  image: DiskFileReceipt;
  key: DiskFileReceipt;
}>;
type FileIdentity = PersonVmDiskIdentity &
  Readonly<{ links: bigint; bytes: bigint }>;
type StockVolumes = Readonly<{ image: StorageVolume; key: StorageVolume }>;

// Must match DiskPoolLedger's proof string limit (validText(entry.proof, 4096)).
const MAX_STOCK_PROOF_CHARS = 4096;
const MAX_INFLATED_CACHE_SEED_BYTES = 64 * 1024;

const roundBytes = (bytes: bigint, block: bigint) =>
  ((bytes + block - 1n) / block) * block;

function invalid(): never {
  throw new PersonVmError('CLEANUP_INCOMPLETE');
}
const warm = (vmId: string): PersonDisk => ({ vmId, tier: 'warm' });
type StockStorageOptions = Readonly<{
  root: string;
  keyRoot: string;
  capacityGiB: number;
  runner?: CommandRunner;
  createDisk?: (options: EncryptedPersonVmDiskOptions) => EncryptedPersonVmDisk;
}>;
function makeDisk(
  options: StockStorageOptions,
  input: EncryptedPersonVmDiskOptions,
) {
  return options.createDisk?.(input) ?? new ApfsPersonVmDisk(input);
}
function stockStorage(options: StockStorageOptions) {
  const root = join(options.root, '.preprovision-images');
  const keyRoot = join(options.keyRoot, '.preprovision-keys');
  const keys = new FilePersonVmKeyStore(keyRoot);
  const disk = makeDisk(options, {
    root,
    keys,
    capacityGiB: options.capacityGiB,
    ...(options.runner && { runner: options.runner }),
  });
  return { root, keyRoot, keys, disk };
}

function encodePublicImageCacheSeed(seed: PublicImageCacheSeed): string {
  const payload = {
    v: seed.version,
    i: seed.image,
    m: seed.manifestSha256,
    r: [
      seed.root.dev,
      seed.root.ino,
      seed.root.ctimeNs,
      seed.root.uid,
      seed.root.mode,
    ],
    d: seed.directories.map((dir) => [
      dir.relPath,
      dir.dev,
      dir.ino,
      dir.ctimeNs,
      dir.uid,
      dir.mode,
    ]),
    f: seed.files.map((file) => [
      file.relPath,
      file.dev,
      file.ino,
      file.size,
      file.mtimeNs,
      file.ctimeNs,
      file.uid,
      file.mode,
      file.sha256,
    ]),
  };
  return deflateRawSync(Buffer.from(JSON.stringify(payload), 'utf8'), {
    level: zlibConstants.Z_BEST_COMPRESSION,
  }).toString('base64url');
}

function decodePublicImageCacheSeed(
  encoded: string,
): PublicImageCacheSeed | null {
  if (
    typeof encoded !== 'string' ||
    encoded.length === 0 ||
    encoded.length > MAX_STOCK_PROOF_CHARS ||
    !/^[A-Za-z0-9_-]+$/.test(encoded)
  )
    return null;
  try {
    const raw = inflateRawSync(Buffer.from(encoded, 'base64url'), {
      maxOutputLength: MAX_INFLATED_CACHE_SEED_BYTES,
    });
    const parsed = JSON.parse(raw.toString('utf8')) as {
      v?: unknown;
      i?: unknown;
      m?: unknown;
      r?: unknown;
      d?: unknown;
      f?: unknown;
    } | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      !Array.isArray(parsed.r) ||
      parsed.r.length !== 5 ||
      !Array.isArray(parsed.d) ||
      !Array.isArray(parsed.f)
    )
      return null;
    const root: PublicImageCacheSeedDirectory = Object.freeze({
      relPath: '.',
      dev: parsed.r[0] as string,
      ino: parsed.r[1] as string,
      ctimeNs: parsed.r[2] as string,
      uid: parsed.r[3] as number,
      mode: parsed.r[4] as number,
    });
    const directories: PublicImageCacheSeedDirectory[] = [];
    for (const row of parsed.d) {
      if (!Array.isArray(row) || row.length !== 6) return null;
      directories.push(
        Object.freeze({
          relPath: row[0] as string,
          dev: row[1] as string,
          ino: row[2] as string,
          ctimeNs: row[3] as string,
          uid: row[4] as number,
          mode: row[5] as number,
        }),
      );
    }
    const files: PublicImageCacheSeedFile[] = [];
    for (const row of parsed.f) {
      if (!Array.isArray(row) || row.length !== 9) return null;
      files.push(
        Object.freeze({
          relPath: row[0] as string,
          dev: row[1] as string,
          ino: row[2] as string,
          size: row[3] as string,
          mtimeNs: row[4] as string,
          ctimeNs: row[5] as string,
          uid: row[6] as number,
          mode: row[7] as number,
          sha256: row[8] as string,
        }),
      );
    }
    const candidate: PublicImageCacheSeed = Object.freeze({
      version: parsed.v as 1,
      image: parsed.i as string,
      manifestSha256: parsed.m as string,
      root,
      directories: Object.freeze(directories),
      files: Object.freeze(files),
    });
    return isValidPublicImageCacheSeed(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function checkedStockProof(value: string) {
  let proof: StockProof;
  try {
    proof = JSON.parse(value) as StockProof;
  } catch {
    return invalid();
  }
  readStockFileReceipts(proof);
  if (proof.cache !== undefined && typeof proof.cache !== 'string') invalid();
  return proof;
}
async function identity(
  path: string,
  strict = true,
): Promise<FileIdentity | null> {
  const stat = await lstat(path, { bigint: true }).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return null;
  });
  if (!stat) return null;
  if (
    !stat.isFile() ||
    stat.uid !== BigInt(process.getuid!()) ||
    (strict && (stat.mode & 0o7777n) !== 0o600n)
  )
    invalid();
  return {
    device: String(stat.dev),
    inode: String(stat.ino),
    links: stat.nlink,
    bytes: stat.blocks * 512n,
  };
}
async function directory(path: string) {
  let stat = await lstat(path, { bigint: true }).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return null;
  });
  if (!stat) {
    let base = dirname(path);
    while (true) {
      const resolved = await realpath(base).catch((error: unknown) => {
        if (!missing(error)) throw error;
        return null;
      });
      if (resolved) {
        if (resolved !== base) invalid();
        break;
      }
      base = dirname(base);
    }
    await mkdir(path, { recursive: true, mode: 0o700 });
    for (let parent = dirname(path); ; parent = dirname(parent)) {
      await syncDiskPoolDirectory(parent);
      if (parent === base) break;
    }
    stat = await lstat(path, { bigint: true });
  }
  if (
    !stat.isDirectory() ||
    stat.uid !== BigInt(process.getuid!()) ||
    (stat.mode & 0o7777n) !== 0o700n ||
    (await realpath(path)) !== path
  )
    invalid();
  return stat.dev;
}
async function syncFile(path: string) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    await file.sync();
  } finally {
    await file.close();
  }
  await syncDiskPoolDirectory(dirname(path));
}
function placement(
  before: FileIdentity | null,
  after: FileIdentity | null,
  expected: DiskFileReceipt,
  volume: StorageVolume,
) {
  const count = before && after ? 2n : 1n;
  if (
    (!before && !after) ||
    [before, after].some(
      (entry) =>
        entry &&
        (!matchesDiskFile(entry, expected, volume) || entry.links !== count),
    )
  )
    invalid();
  return before ? (after ? 'linked' : 'stock') : 'formal';
}

async function verifyAnonymousStock(
  disk: EncryptedPersonVmDisk,
  keys: FilePersonVmKeyStore,
  ref: string,
  volumes: StockVolumes,
  signal: AbortSignal,
  proof?: StockProof,
) {
  const stock = warm(ref);
  const paths = disk.poolFiles(stock);
  const keyPath = keys.filePath(ref);
  const image = await identity(paths.image);
  const key = await identity(keyPath);
  const manifest = await readDiskManifest(
    paths.manifest,
    volumes.image.device,
    {
      singleLink: true,
    },
  );
  const receipt = manifest?.receipt;
  if (
    !receipt ||
    receipt.vmId !== ref ||
    receipt.poolClaimId !== undefined ||
    receipt.poolSource !== undefined ||
    receipt.erasingKey !== undefined ||
    !image ||
    image.links !== 1n ||
    !matchesDiskFile(image, receipt, volumes.image) ||
    !key ||
    key.links !== 1n ||
    key.device !== volumes.key.device ||
    (proof &&
      (!matchesStockManifest(receipt, proof.image) ||
        !matchesDiskFile(key, proof.key, volumes.key))) ||
    (await identity(disk.poolFiles({ ...stock, tier: 'cold' }).image))
  )
    invalid();
  try {
    await disk.verifyOffline(stock, signal);
    await disk.verifyImageKey(stock, signal);
  } catch {
    signal.throwIfAborted();
    invalid();
  }
  // Recheck both files after the external commands. A changed pathname or
  // link count cannot vouch for the bytes the verifier just read.
  const imageAfter = await identity(paths.image);
  const keyAfter = await identity(keyPath);
  if (
    !imageAfter ||
    imageAfter.links !== 1n ||
    !matchesDiskFile(imageAfter, receipt, volumes.image) ||
    !keyAfter ||
    keyAfter.links !== 1n ||
    !matchesDiskFile(keyAfter, key, volumes.key)
  )
    invalid();
  if (
    !isDeepStrictEqual(
      manifest,
      await readDiskManifest(paths.manifest, volumes.image.device, {
        singleLink: true,
      }),
    )
  )
    invalid();
  return { manifest, receipt, image, key };
}

function bindingFiles(
  claim: DiskPoolClaim,
  stockDisk: EncryptedPersonVmDisk,
  stockKeys: FilePersonVmKeyStore,
  formalDisk: EncryptedPersonVmDisk,
  formalKeys: FilePersonVmKeyStore,
  volumes: StockVolumes,
) {
  const proof = checkedStockProof(claim.proof);
  const stock = warm(claim.ref);
  const formal = warm(claim.intent.owner.vmId);
  const from = {
    ...stockDisk.poolFiles(stock),
    key: stockKeys.filePath(stock.vmId),
  };
  const to = {
    ...formalDisk.poolFiles(formal),
    key: formalKeys.filePath(formal.vmId),
  };

  async function read() {
    if (
      (await identity(
        formalDisk.poolFiles({ ...formal, tier: 'cold' }).image,
      )) ||
      (await identity(stockDisk.poolFiles({ ...stock, tier: 'cold' }).image))
    )
      invalid();
    const image = placement(
      await identity(from.image),
      await identity(to.image),
      proof.image,
      volumes.image,
    );
    const key = placement(
      await identity(from.key),
      await identity(to.key),
      proof.key,
      volumes.key,
    );
    const oldFile = await readDiskManifest(
      from.manifest,
      volumes.image.device,
      { singleLink: true },
    );
    const currentFile = await readDiskManifest(
      to.manifest,
      volumes.image.device,
    );
    const old = oldFile?.receipt;
    const current = currentFile?.receipt;
    const allFormal = image === 'formal' && key === 'formal';
    if (
      (old &&
        (old.vmId !== stock.vmId ||
          old.poolClaimId !== undefined ||
          old.poolSource !== undefined ||
          old.erasingKey !== undefined ||
          !matchesStockManifest(old, proof.image))) ||
      (current &&
        (current.vmId !== formal.vmId ||
          current.poolClaimId !== claim.intent.id ||
          current.poolSource !== claim.source ||
          current.erasingKey !== undefined ||
          !matchesStockManifest(current, proof.image, true) ||
          (current.volumeUuid !== undefined &&
            current.volumeUuid !== volumes.image.volumeUuid) ||
          !allFormal ||
          old)) ||
      (!old && !allFormal) ||
      (image === 'stock' && key !== 'stock') ||
      (image === 'linked' && key === 'formal') ||
      (image === 'formal' && key === 'stock')
    )
      invalid();
    return { image, key, old: oldFile, current: currentFile };
  }

  async function offline(signal: AbortSignal) {
    await stockDisk.verifyOffline(stock, signal);
    await formalDisk.verifyOffline(formal, signal);
  }

  async function verify(signal: AbortSignal) {
    await offline(signal);
    const state = await read();
    const links = state.key === 'linked' ? 2n : 1n;
    if (state.image === 'formal')
      await formalDisk.verifyImageKey(formal, signal, links);
    else await stockDisk.verifyImageKey(stock, signal, links);
    if (!isDeepStrictEqual(state, await read())) invalid();
    return state;
  }

  return {
    from,
    to,
    formal,
    proof,
    volumeUuid: volumes.image.volumeUuid,
    read,
    offline,
    verify,
  };
}

/** APFS images and keys move by preserving their inodes. The normal VM
 * manifest is published last, after the temporary key reference is gone. */
export class FilePersonVmDiskPool implements DiskPoolPlatform {
  readonly source: string;
  private readonly stockRoot: string;
  private readonly stockKeyRoot: string;
  private readonly stockKeys: FilePersonVmKeyStore;
  private readonly stockDisk: EncryptedPersonVmDisk;
  private readonly imageVolume: DiskStorageVolume;
  private readonly keyVolume: DiskStorageVolume;
  private readonly imageCache: PublicImageCache;
  private readonly ledger: DiskPoolLedger;
  private workSeedBytes?: bigint;
  private readonly accountWork?: ReturnType<
    typeof createAccountWorkDiskProvisioner
  >;

  constructor(
    private readonly options: Readonly<{
      root: string;
      keyRoot: string;
      capacityGiB: number;
      disk: EncryptedPersonVmDisk;
      keys: FilePersonVmKeyStore;
      image: string;
      imageCache: PublicImageCache;
      workTemplate?: AccountWorkDiskTemplate;
      runner?: CommandRunner;
      createDisk?: StockStorageOptions['createDisk'];
    }>,
  ) {
    const stock = stockStorage(options);
    this.stockRoot = stock.root;
    this.ledger = new DiskPoolLedger(options.root);
    this.stockKeyRoot = stock.keyRoot;
    this.stockKeys = stock.keys;
    this.stockDisk = stock.disk;
    this.imageVolume = new DiskStorageVolume(options.root, options.runner);
    this.keyVolume = new DiskStorageVolume(options.keyRoot, options.runner);
    this.imageCache = checkedPublicImageCache(
      options.imageCache,
      options.image,
    );
    const template = options.workTemplate;
    if (template)
      this.accountWork = createAccountWorkDiskProvisioner(
        this.stockDisk,
        template,
        options.capacityGiB * 1024 ** 3,
      );
    this.source =
      `${options.image} ${this.imageCache.manifestSha256}` +
      (template ? ` work:${template.sha256}` : '');
  }

  /** Observe only anonymous files, including after preprovision is disabled. */
  static async verifyStockInventory(
    options: StockStorageOptions,
    slots: readonly DiskPoolSlot[],
    signal: AbortSignal,
  ) {
    const { root, keyRoot, disk, keys } = stockStorage(options);
    await privatePersonVmDirectory(root);
    const images = new Set<string>();
    const manifests = new Set<string>();
    const keyNames = new Set<string>();
    for (const { entry } of slots) {
      if (
        entry?.state !== 'ready' &&
        entry?.state !== 'claiming' &&
        entry?.state !== 'claim-quarantined'
      )
        continue;
      const { image, manifest } = disk.poolFiles(warm(entry.ref));
      images.add(basename(image));
      manifests.add(basename(manifest));
      keyNames.add(basename(keys.filePath(entry.ref)));
    }
    for (const [path, expected] of [
      [join(root, 'warm'), images],
      [join(root, 'cold'), new Set<string>()],
      [join(root, 'manifests'), manifests],
      [keyRoot, keyNames],
    ] as const) {
      signal.throwIfAborted();
      const directory = await privatePersonVmDirectory(path);
      if (
        directory &&
        (await readdir(directory, { withFileTypes: true })).some(
          (entry) => !entry.isFile() || !expected.has(entry.name),
        )
      )
        return false;
    }
    if (images.size) {
      try {
        const volumes = {
          image: await new DiskStorageVolume(options.root, options.runner).read(
            signal,
          ),
          key: await new DiskStorageVolume(
            options.keyRoot,
            options.runner,
          ).read(signal),
        };
        if (
          String((await lstat(root, { bigint: true })).dev) !==
            volumes.image.device ||
          String((await lstat(keyRoot, { bigint: true })).dev) !==
            volumes.key.device
        )
          return false;
        const formalKeys = new FilePersonVmKeyStore(options.keyRoot);
        const formalDisk = makeDisk(options, {
          ...options,
          keys: formalKeys,
        });
        for (const { entry } of slots) {
          if (entry?.state === 'ready')
            await verifyAnonymousStock(
              disk,
              keys,
              entry.ref,
              volumes,
              signal,
              checkedStockProof(entry.proof),
            );
          if (
            entry?.state === 'claiming' ||
            entry?.state === 'claim-quarantined'
          )
            await bindingFiles(
              entry,
              disk,
              keys,
              formalDisk,
              formalKeys,
              volumes,
            ).verify(signal);
        }
      } catch {
        signal.throwIfAborted();
        return false;
      }
    }
    signal.throwIfAborted();
    return true;
  }

  private async layout(signal: AbortSignal) {
    const { root, keyRoot } = this.options;
    const diskDevice = await directory(root);
    const keyDevice = await directory(keyRoot);
    if (
      (await directory(this.stockRoot)) !== diskDevice ||
      (await directory(this.stockKeyRoot)) !== keyDevice
    )
      invalid();
    for (const base of [root, this.stockRoot]) {
      for (const name of ['warm', 'cold', 'manifests', 'mounts']) {
        signal.throwIfAborted();
        if ((await directory(join(base, name))) !== diskDevice) invalid();
      }
    }
    return diskDevice;
  }

  private async volumes(signal: AbortSignal): Promise<StockVolumes> {
    return {
      image: await this.imageVolume.read(signal),
      key: await this.keyVolume.read(signal),
    };
  }

  async readCapacity(
    inventory: readonly Readonly<{ ref: string; vmId?: string }>[],
    signal: AbortSignal,
  ) {
    const diskDevice = String(await this.layout(signal));
    // Resolve storage volumes before a refill can reserve or retire stock.
    await this.volumes(signal);
    await this.stockDisk.verifyStorageVolume(signal);
    const warmRoot = join(this.stockRoot, 'warm');
    const names = await readdir(warmRoot);
    const files = new Map<string, string>();
    for (const { ref, vmId } of inventory) {
      files.set(this.stockDisk.poolFiles(warm(ref)).image, ref);
      if (vmId) files.set(this.options.disk.poolFiles(warm(vmId)).image, ref);
    }
    if (names.some((name) => !files.has(join(warmRoot, name))))
      throw new DiskPoolInventoryMismatch();
    const observed = new Map<string, bigint>();
    const allocatedBytesByRef = new Map<string, bigint>();
    for (const [path, ref] of files) {
      signal.throwIfAborted();
      const file = await identity(path, false);
      if (!file) continue;
      if (file.device !== diskDevice) invalid();
      observed.set(file.inode, file.bytes);
      allocatedBytesByRef.set(ref, file.bytes);
    }
    const volume = await statfs(warmRoot, { bigint: true });
    const formal = await statfs(join(this.options.root, 'warm'), {
      bigint: true,
    });
    if (
      volume.bsize <= 0n ||
      volume.bsize !== formal.bsize ||
      volume.type !== formal.type
    )
      invalid();
    signal.throwIfAborted();
    return {
      availableBytes: volume.bavail * volume.bsize,
      allocatedBytes: [...observed.values()].reduce((a, b) => a + b, 0n),
      allocatedBytesByRef,
    };
  }

  async createEncryptedDisk(
    ref: string,
    signal: AbortSignal,
    beforeKeyWrite?: () => Promise<void>,
  ) {
    await this.layout(signal);
    const disk = warm(ref);
    const { image, manifest: receipt } = this.stockDisk.poolFiles(disk);
    if (
      (await identity(image)) ||
      (await identity(receipt)) ||
      (await identity(this.stockKeys.filePath(ref))) ||
      (await identity(
        this.stockDisk.poolFiles({ ...disk, tier: 'cold' }).image,
      ))
    )
      invalid();
    signal.throwIfAborted();
    await this.stockDisk.create(disk, signal, beforeKeyWrite);
  }

  async assertSourceFitsReserve(reserveBytes: bigint, signal: AbortSignal) {
    const seedBytes = await publicImageCacheBytes(
      this.imageCache,
      this.options.image,
      signal,
    );
    this.workSeedBytes ??= await this.accountWork?.verifyTemplate(signal);
    // Reject a budget too small for the public payload and initial image
    // growth headroom before reserving stock. Actual growth is checked
    // after formatting/mount and around every bounded copy write.
    const initialWindow =
      roundBytes(seedBytes, this.stockDisk.allocationBandBytes) +
      roundBytes(this.workSeedBytes ?? 0n, this.stockDisk.allocationBandBytes) +
      2n * this.stockDisk.allocationBandBytes;
    signal.throwIfAborted();
    if (reserveBytes < initialWindow) throw new DiskPoolBudgetExceeded();
  }

  mountDisk(ref: string, signal: AbortSignal) {
    return this.stockDisk.attach(warm(ref), signal);
  }

  async seedPublicCache(
    ref: string,
    mount: string,
    source: string,
    {
      reserveBytes,
      minimumFreeBytes,
    }: { reserveBytes: bigint; minimumFreeBytes: bigint },
    signal: AbortSignal,
    checkpoint?: () => Promise<void>,
  ) {
    if (
      source !== this.source ||
      (await this.stockDisk.verifyAttachedMount(warm(ref), signal)) !== mount
    )
      invalid();
    const nativeRoot = join(mount, 'microsandbox');
    const { bsize } = await statfs(mount, { bigint: true });
    if (bsize <= 0n) invalid();
    const image = this.stockDisk.poolFiles(warm(ref)).image;
    const original = await identity(image);
    const outerRoot = dirname(image);
    const outerDevice = String(await directory(outerRoot));
    if (!original || original.device !== outerDevice) invalid();
    const backing = await open(
      image,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    const sample = async (nextBytes: bigint) => {
      signal.throwIfAborted();
      if (checkpoint) await checkpoint();
      await backing.sync();
      const volume = await statfs(outerRoot, { bigint: true });
      const guest = await statfs(mount, { bigint: true });
      const current = await backing.stat({ bigint: true });
      if (
        current.dev.toString() !== original.device ||
        current.ino.toString() !== original.inode ||
        current.nlink !== 1n ||
        volume.bsize <= 0n ||
        guest.bsize !== bsize
      )
        invalid();
      const availableBytes = volume.bavail * volume.bsize;
      const allocatedBytes = current.blocks * 512n;
      const chunk = roundBytes(nextBytes, bsize);
      // Include a distinct band for image/filesystem metadata and count the
      // prior guest fsync in the backing allocation before the next 16 MiB
      // stride (or exact partial tail) is written (Opus P2-3).
      const growth =
        roundBytes(chunk, this.stockDisk.allocationBandBytes) +
        this.stockDisk.allocationBandBytes;
      const fixed =
        allocatedBytes + growth > reserveBytes ||
        guest.bavail * bsize < chunk + bsize;
      if (fixed || availableBytes < minimumFreeBytes + growth)
        throw new DiskPoolBudgetExceeded(
          { availableBytes, allocatedBytes },
          { fixed },
        );
      if (checkpoint) await checkpoint();
      return reserveBytes - allocatedBytes;
    };
    try {
      const bytes = await sample(0n);
      await privateDirectory(nativeRoot);
      const cache = await seedPublicImageCache(
        this.imageCache,
        this.options.image,
        nativeRoot,
        signal,
        {
          bytes,
          blockBytes: bsize,
          ...(checkpoint && {
            async checkpoint() {
              signal.throwIfAborted();
              await checkpoint();
            },
          }),
          beforeWrite: async (chunk) => {
            await sample(chunk);
          },
        },
      );
      const work = await this.accountWork?.seedAnonymous(ref, mount, signal, {
        async checkpoint() {
          signal.throwIfAborted();
          if (checkpoint) await checkpoint();
        },
        async beforeWrite(chunk) {
          await sample(chunk);
        },
      });
      await backing.sync();
      return Object.freeze({
        cache,
        ...(work && { work }),
      }) satisfies DiskPoolSeed;
    } catch (error) {
      if (error instanceof PublicImageCacheBudgetExceeded)
        throw new DiskPoolBudgetExceeded(error.capacity, {
          cause: error,
          fixed: error.cause === undefined,
        });
      if (isCapacityWriteError(error))
        throw new DiskPoolBudgetExceeded(undefined, { cause: error });
      throw error;
    } finally {
      await backing.close();
    }
  }

  async unmountDisk(ref: string, signal: AbortSignal) {
    const disk = warm(ref);
    await this.stockDisk.detach(disk, signal);
    await this.stockDisk.verifyOffline(disk, signal);
  }

  async inspectStock(
    stock: DiskPoolStock,
    signal: AbortSignal,
    seed?: DiskPoolSeed,
  ) {
    if (stock.source !== this.source) invalid();
    const { ref } = stock;
    const paths = this.stockDisk.poolFiles(warm(ref));
    const volumes = await this.volumes(signal);
    const { receipt, key } = await verifyAnonymousStock(
      this.stockDisk,
      this.stockKeys,
      ref,
      volumes,
      signal,
    );
    if (receipt.version !== 2) invalid();
    for (const path of [
      paths.image,
      this.stockKeys.filePath(ref),
      paths.manifest,
    ])
      await syncFile(path);
    const base: StockProof = {
      image: { volumeUuid: receipt.volumeUuid, inode: receipt.inode },
      key: { volumeUuid: volumes.key.volumeUuid, inode: key.inode },
      ...(seed?.work ? { work: seed.work } : {}),
    };
    if (
      seed?.cache &&
      isValidPublicImageCacheSeed(seed.cache) &&
      seed.cache.image === this.options.image &&
      seed.cache.manifestSha256 === this.imageCache.manifestSha256
    ) {
      const withCache = JSON.stringify({
        ...base,
        cache: encodePublicImageCacheSeed(seed.cache),
      });
      if (withCache.length <= MAX_STOCK_PROOF_CHARS) return withCache;
    }
    return JSON.stringify(base);
  }

  async destroyStock(stock: PreparedDiskPoolStock, signal: AbortSignal) {
    const remove = await this.prepareStockRetirement(stock, signal);
    await remove(signal);
  }

  async prepareStockRetirement(
    stock: PreparedDiskPoolStock,
    signal: AbortSignal,
  ) {
    await this.layout(signal);
    const volumes = await this.volumes(signal);
    await this.stockDisk.verifyStorageVolume(signal);
    const keyIdentity = await this.stockKeys.fileIdentity(
      stock.ref,
      signal,
      this.options.runner ?? runCommand,
    );
    const { image, manifest, key } = await verifyAnonymousStock(
      this.stockDisk,
      this.stockKeys,
      stock.ref,
      volumes,
      signal,
      checkedStockProof(stock.proof),
    );
    if (
      !manifest ||
      !keyIdentity ||
      keyIdentity.inode !== key.inode ||
      keyIdentity.volume.volumeUuid !== volumes.key.volumeUuid
    )
      invalid();
    return async (active: AbortSignal) => {
      await this.stockDisk.delete(warm(stock.ref), active, undefined, {
        image: { device: image.device, inode: image.inode },
        manifest,
        key: { device: key.device, inode: key.inode },
        imageVolumeUuid: volumes.image.volumeUuid,
        keyVolumeUuid: volumes.key.volumeUuid,
      });
      if (!(await this.stockDisk.confirmAbsence(stock.ref, active))) invalid();
    };
  }

  /** Only the normal VM start provider consumes this readback, after the
   * Person VM owner has checked the journal and identified the disk. */
  async hasSeededPublicCache(vmId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const receipt = await this.formalManifest(vmId);
    signal.throwIfAborted();
    return (
      receipt?.vmId === vmId &&
      typeof receipt.poolClaimId === 'string' &&
      receipt.poolSource === this.source
    );
  }

  private async formalManifest(vmId: string) {
    const root = await privatePersonVmDirectory(this.options.root);
    if (!root) return null;
    return (
      await readDiskManifest(
        this.options.disk.poolFiles(warm(vmId)).manifest,
        String((await lstat(root, { bigint: true })).dev),
      )
    )?.receipt;
  }

  private async readBoundStockProof(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ) {
    const disk = warm(binding.vmId);
    const { image } = this.options.disk.poolFiles(disk);
    const receipt = await this.formalManifest(binding.vmId);
    if (!receipt?.poolClaimId) return null;
    const claim = (await this.ledger.read(signal)).bound.get(binding.vmId);
    if (
      !claim ||
      !sameDiskPoolOwner(claim.intent.owner, binding) ||
      claim.intent.id !== receipt.poolClaimId ||
      claim.source !== receipt.poolSource ||
      receipt.erasingKey !== undefined ||
      receipt.vmId !== binding.vmId
    )
      invalid();
    const proof = checkedStockProof(claim.proof);
    const volumes = await this.volumes(signal);
    const diskIdentity = await identity(image);
    const keyIdentity = await identity(
      this.options.keys.filePath(binding.vmId),
    );
    if (
      !diskIdentity ||
      !keyIdentity ||
      diskIdentity.links !== 1n ||
      keyIdentity.links !== 1n ||
      !matchesStockManifest(receipt, proof.image, true) ||
      !matchesDiskFile(diskIdentity, receipt, volumes.image) ||
      !matchesDiskFile(keyIdentity, proof.key, volumes.key)
    )
      invalid();
    signal.throwIfAborted();
    return { disk, receipt, claim, proof, image: diskIdentity };
  }

  /** The caller holds the Work disk's current startup fence. Anonymous
   * contents can skip the copy/hash only with the original bound proof. */
  async readPreparedAccountWork(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<AccountWorkDiskSeed | undefined> {
    if (!this.accountWork) return;
    const bound = await this.readBoundStockProof(binding, signal);
    return bound?.proof.work;
  }

  /** Read the bound PublicImageCacheSeed receipt using the exact same ledger,
   * owner, claimId, image/key inode (links === 1n), and attached mount checks
   * as readPreparedAccountWork/refreshBoundPublicCache. Returns `undefined`
   * when no receipt was recorded (e.g. pre-PR6 stock) and `null` if the
   * encoded receipt field cannot be decoded, so callers fail closed to full
   * SHA-256 verification. */
  async readPreparedPublicImageCache(
    binding: PersonVmBinding,
    mount: string,
    signal: AbortSignal,
  ): Promise<PublicImageCacheSeed | null | undefined> {
    const bound = await this.readBoundStockProof(binding, signal);
    if (!bound || bound.receipt.poolSource !== this.source) return undefined;
    const attached = await this.options.disk.inspectAttachedMount(
      binding.vmId,
      signal,
      { tier: 'warm', image: bound.image },
    );
    if (attached.state !== 'attached' || attached.mount !== mount) invalid();
    signal.throwIfAborted();
    if (bound.proof.cache === undefined) return undefined;
    return decodePublicImageCacheSeed(bound.proof.cache);
  }

  /** The native create caller owns the boot lease and selected attached disk. */
  async refreshBoundPublicCache(
    binding: PersonVmBinding,
    mount: string,
    signal: AbortSignal,
    resumeOnly = false,
  ) {
    signal.throwIfAborted();
    const receipt = await this.formalManifest(binding.vmId);
    if (!receipt?.poolClaimId || receipt.poolSource === this.source)
      return false;
    const nativeRoot = join(mount, 'microsandbox');
    if (
      resumeOnly &&
      !(await hasPendingPublicCacheRefresh(
        this.imageCache,
        this.options.image,
        nativeRoot,
        receipt.poolClaimId,
      ))
    )
      return false;
    const bound = await this.readBoundStockProof(binding, signal);
    if (
      !bound ||
      (await this.options.disk.verifyAttachedMount(bound.disk, signal)) !==
        mount
    )
      invalid();
    await refreshSeededPublicImageCache(
      this.imageCache,
      this.options.image,
      nativeRoot,
      bound.claim.intent.id,
      signal,
    );
    return true;
  }

  private async binding(claim: DiskPoolClaim, signal: AbortSignal) {
    await this.layout(signal);
    return bindingFiles(
      claim,
      this.stockDisk,
      this.stockKeys,
      this.options.disk,
      this.options.keys,
      await this.volumes(signal),
    );
  }

  async inspectBinding(claim: DiskPoolClaim, signal: AbortSignal) {
    try {
      const files = await this.binding(claim, signal);
      const state = await files.verify(signal);
      if (state.current) {
        // A dead writer can leave the published link visible before fsync.
        await syncFile(files.to.manifest);
        return 'bound' as const;
      }
      return 'pending' as const;
    } catch (error) {
      signal.throwIfAborted();
      // A failed read cannot issue a terminal quarantine for a durable claim.
      if (
        error instanceof DiskVolumeUnavailable ||
        (error instanceof PersonVmError && error.code === 'PROVIDER_FAILED') ||
        (error instanceof Error &&
          'code' in error &&
          [
            'EIO',
            'EAGAIN',
            'EBUSY',
            'EACCES',
            'EPERM',
            'EMFILE',
            'ENFILE',
            'ESTALE',
          ].includes(String(error.code)))
      )
        throw error;
      return 'unknown' as const;
    }
  }

  async bindDisk(
    claim: DiskPoolClaim,
    signal: AbortSignal,
    beforeManifestLink?: () => Promise<void>,
  ) {
    const files = await this.binding(claim, signal);
    await files.offline(signal);
    const state = await files.read();
    if (state.current) {
      await this.options.disk.verifyImageKey(files.formal, signal);
      if (!isDeepStrictEqual(state, await files.read())) invalid();
      return;
    }
    const { from, to } = files;
    if (state.image === 'stock') {
      signal.throwIfAborted();
      await link(from.image, to.image);
    }
    await syncDiskPoolDirectory(dirname(to.image));
    if (state.key === 'stock') {
      signal.throwIfAborted();
      await link(from.key, to.key);
    }
    await syncDiskPoolDirectory(dirname(to.key));
    await this.options.disk.verifyImageKey(
      files.formal,
      signal,
      state.key === 'formal' ? 1n : 2n,
    );
    let expected = {
      ...state,
      image: state.image === 'formal' ? 'formal' : 'linked',
      key: state.key === 'formal' ? 'formal' : 'linked',
    };
    const assertPlacement = async () => {
      if (!isDeepStrictEqual(expected, await files.read())) invalid();
    };
    for (const [part, next] of [
      ['image', 'formal'],
      ['key', 'formal'],
      ['old', null],
    ] as const) {
      await assertPlacement();
      signal.throwIfAborted();
      const path = part === 'old' ? from.manifest : from[part];
      if (expected[part] !== next) await unlink(path);
      expected = { ...expected, [part]: next };
      // Persist both a just-completed unlink and one observed on recovery.
      await syncDiskPoolDirectory(dirname(path));
    }
    await publishDiskPoolRecord(
      to.manifest,
      {
        version: 2,
        vmId: files.formal.vmId,
        volumeUuid: files.volumeUuid,
        inode: files.proof.image.inode,
        ...(files.proof.image.device === undefined
          ? {}
          : { legacyDevice: files.proof.image.device }),
        poolClaimId: claim.intent.id,
        poolSource: claim.source,
      } satisfies DiskManifest,
      {
        signal,
        async beforeLink() {
          await beforeManifestLink?.();
          await assertPlacement();
        },
      },
    );
  }
}

export { FilePersonVmDiskPool as MacosPersonVmDiskPool };
